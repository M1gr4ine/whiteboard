import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { DEFAULT_ROLE_PROFILES } from '@whiteboard/protocol';
import { BoardEngine, BoardEngineError } from '../src/index.js';
import { hashCallParams } from '../src/store.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

const backend = { participantKey: 'codex:reader' };
function fixture(t: { after(fn: () => void): void }) {
  const engine = new BoardEngine();
  installLegacyPresets(engine);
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

test('post and edit replay pre-summary idempotency records while summary changes conflict', t => {
  const { engine, runId } = fixture(t);
  const post = { runId, text: 'legacy post', callId: 'legacy-post' };
  const posted = engine.post(post);
  assert.ok(posted.posted);
  const setHash = engine.store.db.prepare('UPDATE board_call_idempotency SET params_hash = ? WHERE call_id = ?');
  setHash.run(hashCallParams({
    runId, attachments: [], text: post.text, kind: 'deliverable', statusTag: null,
    mentions: null, replyTo: null, supersedes: null, ttlMs: null,
    expireAfterCurrentStage: false, expectedStageEpoch: null, pullAckToken: null,
    swarmPlan: null, asRoleId: null,
  }), post.callId);
  const postReplay = engine.post(post);
  assert.ok(postReplay.posted && postReplay.idempotentReplay);
  const postConflict = engine.post({ ...post, summary: 'new summary' });
  assert.ok(!postConflict.posted && postConflict.code === 'IDEMPOTENCY_CONFLICT');

  const edit = { runId, seq: posted.post.seq, text: 'legacy edit', callId: 'legacy-edit' };
  const edited = engine.edit(edit);
  assert.equal(edited.ok, true);
  setHash.run(hashCallParams({ runId, seq: edit.seq, text: edit.text, asRoleId: null }), edit.callId);
  const revision = engine.getLatestChangeRevision();
  assert.deepEqual(engine.edit(edit), edited);
  assert.equal(engine.getLatestChangeRevision(), revision);
  assert.throws(() => engine.edit({ ...edit, summary: 'new summary' }), { code: 'IDEMPOTENCY_CONFLICT' });
});

test('start run idempotency lookup rejects malformed title and requirement', t => {
  const { engine } = fixture(t);
  for (const request of [
    { title: null, requirement: 'valid', callId: 'bad-title' },
    { title: 'valid', requirement: null, callId: 'bad-requirement' },
  ]) {
    assert.throws(() => engine.lookupStartRunIdempotency(request as never), { code: 'INVALID_ARGUMENT' });
  }
});

test('post preflight replays the original receipt, checks identity, and never writes on a miss', t => {
  const { engine, runId } = fixture(t);
  const request = { runId, text: 'file', callId: 'preflight-file', attachments: [{ id: 'f', kind: 'file' as const, label: 'file', path: 'old.txt' }] };
  const revision = engine.getLatestChangeRevision();
  assert.equal(engine.lookupPostIdempotency(request, backend), null);
  assert.equal(engine.getLatestChangeRevision(), revision);
  assert.equal(engine.store.db.prepare('SELECT 1 FROM board_call_idempotency WHERE call_id = ?').get(request.callId), undefined);
  const posted = engine.post(request, backend);
  assert.ok(posted.posted);
  const replay = engine.lookupPostIdempotency(request, backend);
  assert.ok(replay?.posted && replay.idempotentReplay);
  assert.equal(replay.post.seq, posted.post.seq);
  const conflict = engine.lookupPostIdempotency({ ...request, text: 'changed' }, backend);
  assert.ok(conflict && !conflict.posted && conflict.code === 'IDEMPOTENCY_CONFLICT');
  assert.throws(() => engine.lookupPostIdempotency(request, { participantKey: 'intruder' }), { code: 'NOT_AUTHOR' });

  engine.post({ runId, text: 'unread' });
  const done = { runId, text: 'done', statusTag: 'done' as const, expectedStageEpoch: 1, callId: 'private-receipt' };
  const rejected = engine.post(done, backend);
  assert.ok(!rejected.posted && rejected.code === 'UNREAD_BOARD_UPDATES');
  const privateReplay = engine.lookupPostIdempotency(done, backend);
  assert.ok(privateReplay && !privateReplay.posted && privateReplay.code === 'UNREAD_BOARD_UPDATES');
  assert.equal(privateReplay.pullAckToken, rejected.pullAckToken);
  const other = engine.lookupPostIdempotency(done, { participantKey: 'user' });
  assert.ok(other && !other.posted && other.code === 'IDEMPOTENCY_CONFLICT');
  assert.equal('pullAckToken' in other, false);
});

test('profile edits, TTL expiry and a noncontiguous point-read have replayable changes', t => {
  let time = 1000;
  const engine = new BoardEngine({now:()=>time});
  installLegacyPresets(engine);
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

  // D3: edit runs disabled-role guard (investigator is not enrolled in quick-fix)
  assert.throws(
    () => engine.edit({ runId, seq: note.post.seq, text: 'looping in @investigator' }),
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
  installLegacyPresets(engine);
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

test('undo respects the stage epoch of a stage-scoped post', t => {
  const engine = new BoardEngine({ now: () => 10_000 });
  installLegacyPresets(engine);
  t.after(() => engine.close());
  const { run } = engine.startRun({ title: 'stage undo', requirement: 'check expiry', presetId: 'quick-fix' });

  const sameStage = engine.post({ runId: run.runId, text: 'same stage', expireAfterCurrentStage: true });
  assert.ok(sameStage.posted);
  assert.equal(engine.retract({ runId: run.runId, seq: sameStage.post.seq }).ok, true);
  assert.equal(engine.undoRetract({ runId: run.runId, seq: sameStage.post.seq }).ok, true);

  const expired = engine.post({ runId: run.runId, text: 'previous stage', expireAfterCurrentStage: true });
  assert.ok(expired.posted);
  assert.equal(engine.retract({ runId: run.runId, seq: expired.post.seq }).ok, true);
  engine.store.withWriteTransaction(() => engine.store.updateRun(run.runId, { stageEpoch: run.stageEpoch + 1 }));
  const undo = engine.undoRetract({ runId: run.runId, seq: expired.post.seq });
  assert.ok(!undo.ok && undo.code === 'UNDO_WINDOW_EXPIRED');
  assert.equal(engine.store.getPost(run.runId, expired.post.seq)?.status, 'retracted');
});

test('custom role CRUD, avatar validation, builtin delete guard, and legacy DB column upgrade', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-roles-'));
  const dbPath = path.join(tmpDir, 'legacy.sqlite');
  let engine: BoardEngine | undefined;
  try {
    // Simulate pre-existing user SQLite lacking avatar_url and builtin columns
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE board_role_profiles (
        role_id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        responsibilities TEXT NOT NULL,
        client TEXT NOT NULL,
        model TEXT,
        codex_launch_mode TEXT NOT NULL DEFAULT 'auto',
        workspace_mode TEXT NOT NULL DEFAULT 'shared',
        enabled INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        accent_color TEXT
      ) WITHOUT ROWID;
      INSERT INTO board_role_profiles (role_id, title, responsibilities, client, model, sort_order)
      VALUES ('backend', '后端', '核心后端', 'codex', NULL, 3);
    `);
    raw.close();

    engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });

    // Existing seeded default must be upgraded to builtin=true with avatarUrl=null
    const upgradedBackend = engine.store.getRoleProfile('backend');
    assert.equal(upgradedBackend?.builtin, true);
    assert.equal(upgradedBackend?.avatarUrl, null);

    // Built-in role cannot be deleted
    assert.throws(
      () => engine!.deleteRoleProfile('backend'),
      (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
    );

    // Create custom role with valid base64 PNG avatar
    const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    let cursor = engine.getLatestChangeRevision();
    const created = engine.createRoleProfile({
      roleId: 'devops',
      title: '运维工程师',
      responsibilities: 'CI/CD、容器编排与可观测性',
      client: 'claude',
      model: 'claude-sonnet-4-6',
      avatarUrl: pngDataUrl,
    });
    assert.equal(created.ok, true);
    assert.equal(created.role.roleId, 'devops');
    assert.equal(created.role.builtin, false);
    assert.equal(created.role.avatarUrl, pngDataUrl);
    assert.ok(engine.getChangesSince(cursor).some((c) => c.delta.type === 'SnapshotReset'));

    // Reject duplicate, invalid, and reserved roleIds, plus invalid/oversized avatars
    for (const badId of ['devops', 'Bad Role!', 'user', 'system', 'all']) {
      assert.throws(
        () => engine!.createRoleProfile({ roleId: badId, title: 'x', responsibilities: 'y', client: 'claude' }),
        (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
      );
    }
    for (const badAvatar of ['javascript:alert(1)', 'data:image/svg+xml;base64,PHN2Zz4=', `data:image/png;base64,${'A'.repeat(512_001)}`]) {
      assert.throws(
        () => engine!.updateRoleProfile({ roleId: 'devops', avatarUrl: badAvatar }),
        (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
      );
    }

    // Update custom role title/responsibilities and clear avatarUrl via empty string / null
    const updated = engine.updateRoleProfile({
      roleId: 'devops',
      title: 'SRE / 运维',
      responsibilities: '发布自动化与告警治理',
      avatarUrl: '',
    });
    assert.equal(updated.role.title, 'SRE / 运维');
    assert.equal(updated.role.responsibilities, '发布自动化与告警治理');
    assert.equal(updated.role.avatarUrl, null);
    assert.equal(updated.role.builtin, false);

    // Delete custom role succeeds and emits SnapshotReset; deleting again fails cleanly
    cursor = engine.getLatestChangeRevision();
    const deleted = engine.deleteRoleProfile('devops');
    assert.deepEqual(deleted, { ok: true, roleId: 'devops' });
    assert.equal(engine.store.getRoleProfile('devops'), null);
    assert.ok(engine.getChangesSince(cursor).some((c) => c.delta.type === 'SnapshotReset'));
    assert.throws(
      () => engine!.deleteRoleProfile('devops'),
      (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
    );
  } finally {
    engine?.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('user_version=3 migration narrows legacy tech-lead responsibilities while preserving custom text', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-lead-mig-'));
  const legacyDb = path.join(tmpDir, 'legacy.sqlite');
  const customDb = path.join(tmpDir, 'custom.sqlite');
  const expected = DEFAULT_ROLE_PROFILES.find(r => r.roleId === 'tech-lead')!.responsibilities;
  const engines: BoardEngine[] = [];
  try {
    // 1) Legacy user_version=2 DB with old default tech-lead wording gets migrated once
    const seedLegacy = new BoardEngine({ dbPath: legacyDb, autoSeedIfEmpty: false });
    seedLegacy.store.db.prepare(
      "UPDATE board_role_profiles SET responsibilities = ? WHERE role_id = 'tech-lead'",
    ).run('需求定界、源码摸底、模块与协议架构设计、统筹各阶段节奏与最终交付把关');
    seedLegacy.store.db.exec('PRAGMA user_version = 2');
    seedLegacy.close();

    const migrated = new BoardEngine({ dbPath: legacyDb, autoSeedIfEmpty: false });
    engines.push(migrated);
    assert.equal(migrated.store.getRoleProfile('tech-lead')?.responsibilities, expected);
    assert.equal(
      Number((migrated.store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version),
      6,
    );

    // 2) Legacy user_version=2 DB with user-customized tech-lead wording is preserved untouched
    const seedCustom = new BoardEngine({ dbPath: customDb, autoSeedIfEmpty: false });
    seedCustom.store.db.prepare(
      "UPDATE board_role_profiles SET responsibilities = ? WHERE role_id = 'tech-lead'",
    ).run('自定义团队架构负责人职责');
    seedCustom.store.db.exec('PRAGMA user_version = 2');
    seedCustom.close();

    const preserved = new BoardEngine({ dbPath: customDb, autoSeedIfEmpty: false });
    engines.push(preserved);
    assert.equal(preserved.store.getRoleProfile('tech-lead')?.responsibilities, '自定义团队架构负责人职责');
  } finally {
    for (const e of engines) e.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
