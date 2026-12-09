import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { BoardEngine, InMemoryDoorbellTransport } from '../src/index.js';
import type { BoardPostRequest } from '@whiteboard/protocol';

function swarm(t: TestContext) {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ transport });
  t.after(() => engine.close());
  const { run: { runId } } = engine.startRun({ presetId: 'swarm-auto', requirement: 'task' });
  const lead = 'tech-lead';
  const idle = (roleId: string) => {
    const m = engine.store.getMember(runId, roleId)!;
    engine.observeSession({ participantKey: m.participantKey!, client: m.effectiveClient,
      state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  };
  const post = (role: string, fields: Partial<BoardPostRequest> = {}) => {
    const reply = engine.post({ runId, asRoleId: role, text: 'report', ...fields });
    assert.ok(reply.posted);
    return reply;
  };
  const done = (role: string, fields: Partial<BoardPostRequest> = {}) => {
    engine.read({ runId, asRoleId: role });
    return post(role, { statusTag: 'done', expectedStageEpoch: 1, callId: 'done-' + role, ...fields });
  };
  const waves = () => engine.store.db.prepare('SELECT count(*) AS n FROM board_swarm_wait WHERE run_id=?').get(runId)!.n;
  return { runId, engine, transport, idle, post, done, waves, lead };
}

test('explicit recipients (including []) govern replies, custody, edits and completion guards', t => {
  const { runId, engine, post, lead } = swarm(t);
  const source = post('frontend');
  const empty = post('backend', { mentions: [], text: '@frontend @tech-lead reference only', replyTo: source.post.seq });
  assert.deepEqual(empty.post.mentions, []);
  assert.deepEqual(empty.doorbellTargets, []);
  const routed = post('backend', { mentions: ['reviewer'], text: '@frontend evidence', replyTo: source.post.seq });
  assert.deepEqual(routed.doorbellTargets, ['reviewer']);
  for (const role of ['frontend', lead]) {
    engine.read({ runId, asRoleId: role, seqs: [empty.post.seq, routed.post.seq] });
  }
  assert.ok(engine.edit({ runId, seq: empty.post.seq, text: '@frontend still only cited' }).ok);
  const edited = engine.edit({ runId, seq: routed.post.seq, text: '@frontend wording' });
  assert.ok(edited.ok);
  assert.deepEqual(edited.post.mentions, ['@reviewer']);
  engine.read({ runId, asRoleId: 'reviewer', seqs: [routed.post.seq] });
  assert.equal(engine.retract({ runId, seq: routed.post.seq }).ok, false);

  const forBackend = post('user', { text: '@backend user instruction' });
  const broadcast = post('user', { text: 'everyone', mentions: ['at-all'] });
  const failureKey = engine.store.getMember(runId, 'backend')!.participantKey!;
  engine.recordHostedTurnFailure(runId, 'backend', failureKey, 'failed');
  const attempt = (role: string) => engine.post({ runId, asRoleId: role, text: 'finished', statusTag: 'done',
    expectedStageEpoch: 1, callId: 'guard-' + role });
  for (const role of ['backend', 'frontend', lead]) {
    const guard = attempt(role);
    assert.ok(!guard.posted && guard.code === 'UNREAD_BOARD_UPDATES');
    const seqs = guard.unreadPosts.map(p => p.seq);
    assert.equal(seqs.includes(forBackend.post.seq), role === 'backend');
    assert.ok(seqs.includes(broadcast.post.seq));
    assert.ok(!guard.unreadPosts.some(p => p.authorRole === 'system' || p.seq === empty.post.seq || p.seq === routed.post.seq));
  }
  engine.read({ runId, asRoleId: 'frontend', seqs: [forBackend.post.seq] });
  assert.equal(engine.edit({ runId, seq: forBackend.post.seq, text: 'reword user note' }).ok, false);
});

test('waitFor binds exact roles and dispatch, coalesces responses once, and participates in idempotency', t => {
  const { runId, engine, transport, idle, post, done, waves, lead } = swarm(t);
  idle(lead);
  const fields = { mentions: ['backend-1', 'frontend'], waitFor: ['backend-1', 'frontend'], callId: 'dispatch' };
  const sent = post(lead, fields);
  assert.deepEqual(post(lead, fields), { ...sent, idempotentReplay: true });
  const conflict = engine.post({ runId, asRoleId: lead, text: 'report', ...fields, waitFor: ['frontend'] });
  assert.ok(!conflict.posted && conflict.code === 'IDEMPOTENCY_CONFLICT');
  assert.throws(() => post(lead, { ...fields, callId: 'bad', waitFor: ['backend'] }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => post('backend', { mentions: ['frontend'], waitFor: ['frontend'] }), { code: 'INVALID_ARGUMENT' });
  const stale = engine.post({ runId, asRoleId: lead, text: 'old', mentions: ['backend'], waitFor: ['backend'], expectedStageEpoch: 0 });
  assert.ok(!stale.posted && stale.code === 'STALE_STAGE');
  const wakes = () => transport.deliveries.filter(p => p.roleId === lead);
  const before = wakes().length;
  const early = done('backend-1', { replyTo: sent.post.seq });
  assert.deepEqual(early.doorbellTargets, []);
  engine.doorbell.recover();
  assert.equal(wakes().length, before);
  assert.equal(waves(), 2);
  const last = done('frontend', { replyTo: sent.post.seq, statusTag: 'approved' });
  assert.deepEqual(last.doorbellTargets, [lead]);
  engine.doorbell.recover();
  assert.equal(waves(), 0);
  assert.equal(wakes().length, before + 1);
  assert.deepEqual(wakes().at(-1)!.triggerSeqs, [early.post.seq, last.post.seq]);
});

for (const reason of ['blocked', 'changes-requested', 'question', 'user', 'failure', 'pause', 'decision', 'restart'] as const) {
  test('an active wait releases on ' + reason, t => {
    const { runId, engine, transport, post, done, waves, idle, lead } = swarm(t);
    idle(lead);
    post(lead, { mentions: ['backend', 'frontend'], waitFor: ['backend', 'frontend'] });
    const partial = done('backend', { mentions: ['investigator'] });
    assert.deepEqual(partial.doorbellTargets, ['investigator']);
    const before = transport.deliveries.filter(d => d.roleId === lead).length;
    if (reason === 'failure') {
      engine.recordHostedTurnFailure(runId, 'frontend', engine.store.getMember(runId, 'frontend')!.participantKey!, 'transport failed');
    } else if (reason === 'pause') {
      engine.updateRun(runId, { status: 'paused' });
      engine.updateRun(runId, { status: 'running' });
    } else if (reason === 'decision') {
      const card = engine.askUser({ runId, asRoleId: 'frontend', question: 'Proceed?', whyAsking: 'approval', options: [{ id: 'yes', label: 'Yes' }] });
      engine.answerCard({ decisionId: card.decisionId, selectedOptionIds: ['yes'], surface: 'hub' });
    } else if (reason === 'restart') {
      engine.restoreHostedSessions([]);
      engine.doorbell.recover();
    } else if (reason === 'user') {
      post('user', { text: '@frontend additional requirement' });
    } else if (reason === 'question') {
      post('frontend', { mentions: [lead], kind: 'note', text: 'Which scope?' });
    } else {
      post('frontend', { text: 'need triage', statusTag: reason, expectedStageEpoch: 1 });
    }
    assert.equal(waves(), 0);
    if (reason !== 'pause' && reason !== 'decision') {
      const wakes = transport.deliveries.filter(d => d.roleId === lead);
      assert.equal(wakes.length, before + 1);
      assert.ok(wakes.at(-1)!.triggerSeqs?.includes(partial.post.seq));
    }
  });
}

test('Swarm presets default to 12 autonomous turns, support updating budget to 0 or 30, and pending wakes survive reopen', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'wb-swarm-upgrade-'));
  const dbPath = path.join(dir, 'old.sqlite');
  let engine = new BoardEngine({ dbPath, transport: null });
  t.after(() => { engine.close(); rmSync(dir, { recursive: true, force: true }); });
  const started = engine.startRun({ presetId: 'swarm-auto', requirement: 'default budget' });
  const event = engine.store.listOutboxRecords({ runId: started.run.runId })[0];
  for (let i = 0; i < 2; i++) {
    engine.close();
    engine = new BoardEngine({ dbPath, transport: null });
    assert.equal(engine.store.getOutboxRecord(event.eventId)!.status, 'pending');
    assert.equal(engine.store.getRun(started.run.runId)!.maxAutonomousTurns, 12);
    assert.equal(engine.store.getWorkflowPreset('swarm-auto')!.maxAutonomousTurns, 12);
    assert.equal(engine.store.getWorkflowPreset('swarm-capability')!.maxAutonomousTurns, 12);
    assert.equal(engine.store.getWorkflowPreset('swarm-budget-12'), null);
  }
  engine.updateWorkflowPreset({ presetId: 'swarm-auto', maxAutonomousTurns: 0 });
  const unlimited = engine.startRun({ presetId: 'swarm-auto', requirement: 'unlimited' });
  assert.equal(unlimited.run.maxAutonomousTurns, 0);

  engine.updateWorkflowPreset({ presetId: 'swarm-auto', maxAutonomousTurns: 30 });
  engine.close();
  engine = new BoardEngine({ dbPath, transport: null });
  assert.equal(engine.store.getWorkflowPreset('swarm-auto')!.maxAutonomousTurns, 30);
  const thirty = engine.startRun({ presetId: 'swarm-auto', requirement: 'thirty' });
  assert.equal(thirty.run.maxAutonomousTurns, 30);
});

test('a reply to an older dispatch does not fulfill a new wave for the same role', t => {
  const { runId, engine, post, done, waves, lead } = swarm(t);
  const old = post(lead, { mentions: ['backend'], waitFor: ['backend'] });
  const current = post(lead, { mentions: ['backend', 'frontend'], waitFor: ['backend', 'frontend'] });
  done('backend', { replyTo: old.post.seq });
  done('frontend', { replyTo: current.post.seq });
  assert.equal(waves(), 2);
  assert.equal(engine.store.db.prepare('SELECT completion_seq FROM board_swarm_wait WHERE run_id=? AND role_id=?')
    .get(runId, 'backend')!.completion_seq, null);
  const final = done('backend', { replyTo: current.post.seq, callId: 'second-backend', mentions: ['investigator'] });
  assert.deepEqual(final.doorbellTargets, ['investigator', lead]);
  assert.equal(waves(), 0);
});

test('an instruction added during a decision reaches its separate recipient when the run resumes', t => {
  const { runId, engine, transport, post, lead } = swarm(t);
  const card = engine.askUser({ runId, asRoleId: lead, question: 'Proceed?', whyAsking: 'scope', options: [{ id: 'yes', label: 'yes' }] });
  const instruction = post('user', { mentions: ['backend'], text: 'additional requirement' });
  assert.ok(!transport.deliveries.some(d => d.roleId === 'backend'));
  engine.answerCard({ decisionId: card.decisionId, selectedOptionIds: ['yes'], surface: 'hub' });
  engine.doorbell.recover(runId);
  assert.deepEqual(transport.deliveries.find(d => d.roleId === 'backend')!.triggerSeqs, [instruction.post.seq]);
});

test('old work cannot satisfy an unread dispatch or a pulled dispatch cited only by its predecessor', t => {
  const { runId, engine, transport, idle, post, done, waves, lead } = swarm(t);
  idle(lead);
  const leadWakes = () => transport.deliveries.filter(wake => wake.roleId === lead).length;
  const before = leadWakes();
  const old = post(lead, { mentions: ['backend'], text: 'first task' });
  engine.read({ runId, asRoleId: 'backend' });
  const gap = post(lead, { mentions: [], text: 'unrelated note' });
  const current = post(lead, { mentions: ['backend', 'frontend'], waitFor: ['backend', 'frontend'] });
  done('frontend', { replyTo: current.post.seq });
  const pending = () => engine.store.db.prepare('SELECT completion_seq FROM board_swarm_wait WHERE run_id=? AND role_id=?')
    .get(runId, 'backend')?.completion_seq;
  const stale = { runId, asRoleId: 'backend', statusTag: 'done' as const, expectedStageEpoch: 1,
    text: 'Finished #' + old.post.seq, callId: 'unread-new-dispatch' };
  const guard = engine.post(stale);
  assert.ok(!guard.posted && guard.code === 'UNREAD_BOARD_UPDATES');
  assert.ok(guard.unreadPosts.some(p => p.seq === current.post.seq));
  assert.equal(pending(), null);
  const priorResult = engine.post({ ...stale, callId: 'read-but-still-old', pullAckToken: guard.pullAckToken });
  assert.ok(priorResult.posted);
  assert.equal(leadWakes(), before);
  assert.equal(pending(), null);
  assert.equal(waves(), 2);
  const member = engine.store.getMember(runId, 'backend')!;
  assert.ok(member.lastPulledSeq < gap.post.seq && member.pointPulledSeqs.includes(current.post.seq));
  post('backend', { text: 'Compared #' + old.post.seq + ' and finished #' + current.post.seq,
    statusTag: 'done', expectedStageEpoch: 1, callId: 'accept-current' });
  assert.equal(waves(), 0);
  assert.equal(leadWakes(), before + 1);
});

test('breaking a persisted wave recovers a recorded result missing from the coordinator outbox', t => {
  const { runId, engine, transport, idle, post, done, lead } = swarm(t);
  idle(lead);
  const wave = post(lead, { mentions: ['backend', 'frontend'], waitFor: ['backend', 'frontend'] });
  const early = done('backend', { replyTo: wave.post.seq, mentions: [] });
  // Earlier databases recorded the completion without creating its coordinator notice.
  engine.store.db.prepare("DELETE FROM board_doorbell_outbox WHERE run_id=? AND role_id=? AND target_seq=? AND status='pending'")
    .run(runId, lead, early.post.seq);
  const before = transport.deliveries.filter(d => d.roleId === lead).length;
  const interruption = post('frontend', { statusTag: 'blocked', mentions: [], expectedStageEpoch: 1 });
  const wakes = transport.deliveries.filter(d => d.roleId === lead);
  assert.equal(wakes.length, before + 1);
  assert.deepEqual(wakes.at(-1)!.triggerSeqs, [early.post.seq, interruption.post.seq]);
});

test('replying to main dispatch while citing a pulled addendum fulfills waitFor without hex false positives', t => {
  const { runId, engine, transport, idle, post, waves, lead } = swarm(t);
  idle(lead);
  const main = post(lead, { mentions: ['backend', 'frontend'], waitFor: ['backend', 'frontend'], text: 'main spec' });
  engine.read({ runId, asRoleId: 'backend' });
  engine.read({ runId, asRoleId: 'frontend' });
  post('user', { mentions: [lead], text: 'use fixed RMB rate' });
  const addendum = post(lead, { mentions: ['backend', 'frontend'], waitFor: ['backend', 'frontend'], text: 'add RMB label' });
  const before = transport.deliveries.filter(d => d.roleId === lead).length;

  // Guard delivers addendum; hex token containing the seq digit must not satisfy the wave on an old replyTo.
  const feGuard = engine.post({ runId, asRoleId: 'frontend', text: `done #${main.post.seq} color #${addendum.post.seq}a7b8c`,
    replyTo: main.post.seq, statusTag: 'done', expectedStageEpoch: 1, callId: 'fe-guard' });
  assert.ok(!feGuard.posted && feGuard.code === 'UNREAD_BOARD_UPDATES');
  const hexOnly = engine.post({ runId, asRoleId: 'frontend', text: `done #${main.post.seq} color #${addendum.post.seq}a7b8c`,
    replyTo: main.post.seq, statusTag: 'done', expectedStageEpoch: 1, callId: 'fe-hex', pullAckToken: feGuard.pullAckToken });
  assert.ok(hexOnly.posted);
  assert.equal(engine.store.db.prepare('SELECT completion_seq FROM board_swarm_wait WHERE run_id=? AND role_id=?')
    .get(runId, 'frontend')!.completion_seq, null);

  // Explicit citation in body/summary satisfies the pulled addendum even when replyTo still points to main.
  const feDone = engine.post({ runId, asRoleId: 'frontend', text: `Finished #${main.post.seq} and #${addendum.post.seq}`,
    summary: `已完成 #${main.post.seq} 与 #${addendum.post.seq} 交付`,
    replyTo: main.post.seq, statusTag: 'done', expectedStageEpoch: 1, callId: 'fe-done' });
  assert.ok(feDone.posted);
  assert.equal(engine.store.db.prepare('SELECT completion_seq FROM board_swarm_wait WHERE run_id=? AND role_id=?')
    .get(runId, 'frontend')!.completion_seq, feDone.post.seq);
  assert.equal(waves(), 2);

  // Backend finishes via summary citation while replying to main; wave releases with both completions.
  engine.read({ runId, asRoleId: 'backend' });
  const beDone = engine.post({ runId, asRoleId: 'backend', text: 'Backend complete',
    summary: `覆盖 #${addendum.post.seq} 汇率要求`,
    replyTo: main.post.seq, statusTag: 'done', expectedStageEpoch: 1, callId: 'be-done' });
  assert.ok(beDone.posted);
  assert.equal(waves(), 0);
  const wakes = transport.deliveries.filter(d => d.roleId === lead);
  assert.equal(wakes.length, before + 1);
  assert.deepEqual(wakes.at(-1)!.triggerSeqs, [hexOnly.post.seq, feDone.post.seq, beDone.post.seq]);
});
