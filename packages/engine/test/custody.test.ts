import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BoardEngine, BoardEngineError } from '../src/index.js';

const backend = { participantKey: 'codex:reader' };
function fixture(t: { after(fn: () => void): void }) {
  const engine = new BoardEngine();
  t.after(() => engine.close());
  const runId = engine.startRun({ title: 'cursor', requirement: 'board', presetId: 'quick-fix', bindCallerAs: 'backend' }, backend).run.runId;
  return { engine, runId };
}

test('jump reads preserve holes and only full coverage acknowledges a rejected handoff', t => {
  const { engine, runId } = fixture(t);
  engine.post({runId, text:'first'});
  engine.post({runId, text:'second'});
  const jump = engine.read({runId, since:2}, backend);
  assert.equal(jump.lastPulledSeq, 1);
  const handoff = {runId, text:'ready', statusTag:'done' as const, expectedStageEpoch:1};
  const rejected = engine.post({...handoff, callId:'first'}, backend);
  assert.ok(!rejected.posted && rejected.code === 'UNREAD_BOARD_UPDATES');
  assert.deepEqual(rejected.unreadPosts.map(p=>p.seq), [2]);
  engine.read({runId, since:99}, backend);
  engine.read({runId, seqs:[1]}, backend);
  const blind = engine.post({...handoff, callId:'blind'}, backend);
  assert.ok(!blind.posted && blind.code === 'UNREAD_BOARD_UPDATES');
  assert.deepEqual(blind.unreadPosts.map(p=>p.seq), [2]);
  assert.equal(JSON.stringify(engine.getRunDetail(runId)).includes(rejected.pullAckToken!), false);
  assert.equal(JSON.stringify(engine.getChangesSince(0)).includes(rejected.pullAckToken!), false);
  assert.equal(engine.post({...handoff, callId:'confirmed', pullAckToken:rejected.pullAckToken}, backend).posted,true);
});

test('completion requires epoch and id before changing custody', t => {
  const { engine, runId } = fixture(t);
  engine.post({runId,text:'unseen'});
  assert.throws(() => engine.post({runId,text:'ready',statusTag:'done',expectedStageEpoch:1},backend), {code:'CALL_ID_REQUIRED'});
  assert.equal(engine.store.getMember(runId,'backend')?.lastPulledSeq,1);
  assert.throws(() => engine.post({runId,text:'ready',statusTag:'done',callId:'missing-epoch'},backend), {code:'INVALID_ARGUMENT'});
});

test('user notes stay immutable once any recipient pulled them', t => {
  const {engine,runId} = fixture(t);
  engine.post({runId,text:'@reviewer note'});
  engine.read({runId},backend);
  assert.equal(engine.edit({runId,seq:2,text:'new wording'}).ok,false);
});

test('a participant cannot substitute another member in a real run', t => {
  const {engine,runId} = fixture(t);
  assert.throws(() => engine.read({runId,asRoleId:'reviewer'},backend));
});
test('attachment changes conflict and an omitted runId replays after completion', t => {
  const {engine, runId} = fixture(t);
  const message = {runId, text:'attachment', callId:'file', attachments:[{id:'a',kind:'file' as const,label:'first'}]};
  const first = engine.post(message, backend);
  assert.equal(first.posted,true);
  const mismatch = engine.post({...message,attachments:[]}, backend);
  assert.ok(!mismatch.posted && mismatch.code === 'IDEMPOTENCY_CONFLICT');
  const done = {text:'done',statusTag:'done' as const,callId:'handoff',expectedStageEpoch:1};
  assert.ok(engine.post(done, backend).posted);
  engine.read({runId, asRoleId:'reviewer'});
  assert.ok(engine.post({runId,asRoleId:'reviewer',text:'approved',statusTag:'approved',callId:'approve',expectedStageEpoch:2}).posted);
  const replay = engine.post(done,backend);
  assert.ok(replay.posted && replay.idempotentReplay);
});

test('profile edits, TTL expiry and a noncontiguous point-read have replayable changes', t => {
  let time = 1000;
  const engine = new BoardEngine({now:()=>time});
  t.after(()=>engine.close());
  const {run} = engine.startRun({title:'ledger',requirement:'ttl',presetId:'quick-fix',bindCallerAs:'backend'}, backend);
  engine.post({runId:run.runId,text:'expires',ttlMs:1});
  engine.post({runId:run.runId,text:'keep'});
  let cursor=engine.getLatestChangeRevision();
  engine.read({runId:run.runId,seqs:[3]},backend);
  assert.ok(engine.getChangesSince(cursor).some(c=>c.delta.type==='MemberUpdated'));
  cursor=engine.getLatestChangeRevision();
  time++;
  engine.read({runId:run.runId,seqs:[3]},backend);
  assert.ok(engine.getChangesSince(cursor).some(c=>c.delta.type==='PostEdited' && c.delta.post.status==='expired'));
  cursor=engine.getLatestChangeRevision();
  engine.updateRoleProfile({roleId:'backend', title:'Revised backend'});
  assert.ok(engine.getChangesSince(cursor).length>0);
});

test('supersedes rejects spec and decision posts; edit/retract enforce authorship and disabled-role guard', t => {
  const { engine, runId } = fixture(t);
  const note = engine.post({ runId, asRoleId: 'user', text: 'user note' });
  assert.equal(note.posted, true);
  const dec = engine.askUser({
    runId, asRoleId: 'backend', question: 'Confirm?', whyAsking: 'Test',
    options: [{ id: 'ok', label: 'OK' }],
  });

  // D2: cannot supersede #1 spec or open decision card
  for (const targetSeq of [1, dec.post.seq]) {
    assert.throws(
      () => engine.post({ runId, asRoleId: 'user', text: 'illegal supersede', supersedes: targetSeq }),
      (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
    );
  }

  // D3: backend cannot edit or retract a post authored by user
  assert.throws(
    () => engine.edit({ runId, seq: note.post.seq, text: 'hijacked' }, backend),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'NOT_AUTHOR',
  );
  assert.throws(
    () => engine.retract({ runId, seq: note.post.seq }, backend),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'NOT_AUTHOR',
  );

  // D3: edit runs disabled-role guard (qa is not enrolled in quick-fix)
  assert.throws(
    () => engine.edit({ runId, seq: note.post.seq, text: 'looping in @qa' }),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'ROLE_DISABLED_IN_WORKFLOW',
  );

  // D5: missing runId returns RUN_NOT_FOUND (404), not NOT_AUTHOR (403)
  assert.throws(
    () => engine.post({ runId: 'run_missing', text: 'hello' }, backend),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'RUN_NOT_FOUND',
  );
  assert.throws(
    () => engine.edit({ runId: 'run_missing', seq: 1, text: 'hello' }, backend),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'RUN_NOT_FOUND',
  );

  // D6: user caller cannot bind itself into board_run_members via bindCallerAs
  assert.throws(
    () => engine.startRun({ title: 'bad', requirement: 'req', bindCallerAs: 'backend' }, { participantKey: 'user', roleId: 'user' }),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'NOT_AUTHOR',
  );
});

test('undoRetract refuses to resurrect an already expired post', t => {
  let now = 10_000;
  const engine = new BoardEngine({ now: () => now });
  t.after(() => engine.close());
  const { run } = engine.startRun({ title: 'ttl undo', requirement: 'check expiry', presetId: 'quick-fix' });
  const posted = engine.post({ runId: run.runId, asRoleId: 'user', text: 'short lived', ttlMs: 1_000 });
  assert.equal(posted.posted, true);
  assert.equal(engine.retract({ runId: run.runId, seq: posted.post.seq }).ok, true);
  // Advance past 1s TTL but still inside 5s undo window
  now += 2_000;
  const undo = engine.undoRetract({ runId: run.runId, seq: posted.post.seq });
  assert.equal(undo.ok, false);
  if (!undo.ok) assert.equal(undo.code, 'UNDO_WINDOW_EXPIRED');
  assert.equal(engine.store.getPost(run.runId, posted.post.seq)?.status, 'retracted');
});
