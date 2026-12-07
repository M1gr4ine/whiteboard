import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { BoardPostRequest } from '@whiteboard/protocol';
import { BoardEngine, InMemoryDoorbellTransport } from '../src/index.js';

const caller = { client: 'codex' as const, participantKey: 'codex:original-thread' };
const externalStart = {
  requirement: 'Implement the feature', presetId: 'swarm-auto', bindCallerAs: 'tech-lead',
  bindCallerExecutionMode: 'external' as const, bindCallerModelSource: 'host_unreported' as const,
  originSurface: 'plugin:codex' as const,
};

test('a startup doorbell is only dispatched after its outer transaction commits', t => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ transport });
  t.after(() => engine.close());
  const request = { presetId: 'swarm-auto', requirement: 'start after commit',
    rolesOverride: { 'tech-lead': { client: 'codex' as const, model: null } } };
  assert.throws(() => engine.store.withWriteTransaction(() => {
    engine.startRun(request);
    throw new Error('abort attach');
  }), /abort attach/);
  assert.equal(transport.deliveries.length, 0);
  const runId = engine.store.withWriteTransaction(() => {
    const started = engine.startRun(request);
    assert.equal(transport.deliveries.length, 0);
    return started.run.runId;
  });
  assert.deepEqual(transport.spawns.map(d => [d.runId, d.roleId]), [[runId, 'tech-lead']]);
});

test('external notices wait durably without a host turn; reads only archive the covered sequences', t => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ transport });
  t.after(() => engine.close());
  const { run: { runId }, members } = engine.startRun(externalStart, caller);
  const lead = members.find(m => m.roleId === 'tech-lead')!;
  assert.equal(lead.executionMode, 'external');
  assert.equal(lead.effectiveClient, 'codex');
  assert.equal(lead.effectiveModel, null);
  assert.equal(lead.sessionState, 'idle');
  assert.equal(lead.doorbellSeq, 0);
  const notices = () => engine.store.listOutboxRecords({ runId, status: 'awaiting_external' }).map(r => r.targetSeq).sort();
  for (const text of ['first', 'second', 'third']) {
    engine.post({ runId, text: '@tech-lead ' + text, asRoleId: 'backend' });
  }
  assert.deepEqual(notices(), [2, 3, 4]);
  const beforePeek = engine.getLatestChangeRevision();
  assert.equal(engine.getSnapshotWithRevision(runId).activeRunDetail!.members.find(m => m.roleId === lead.roleId)!.awaitingExternalSeq, 4);
  assert.equal(engine.read({ runId }, { participantKey: 'user' }).pullAckToken, undefined);
  assert.deepEqual(engine.doorbell.recover(runId), []);
  assert.equal(engine.getLatestChangeRevision(), beforePeek);
  assert.equal(engine.getRunDetail(runId)!.run.canRecover, false);
  assert.equal(engine.read({ runId, seqs: [4] }, caller).lastPulledSeq, 1);
  assert.deepEqual(notices(), [2, 3]);
  assert.equal(engine.store.getMember(runId, lead.roleId)!.awaitingExternalSeq, 3);
  assert.equal(engine.read({ runId, limit: 1 }, caller).lastPulledSeq, 2);
  assert.deepEqual(notices(), [3]);
  const done = { runId, text: 'Ready', statusTag: 'done' as const, expectedStageEpoch: 1, callId: 'guard' };
  const rejection = engine.post(done, caller);
  assert.ok(!rejection.posted && rejection.code === 'UNREAD_BOARD_UPDATES' && rejection.pullAckToken);
  assert.equal(rejection.lastPulledSeq, 4);
  assert.deepEqual(notices(), []);
  const read = engine.read({ runId }, caller);
  assert.equal(read.pullAckToken, rejection.pullAckToken);
  assert.equal(read.membersStatus?.find(m => m.roleId === lead.roleId)?.executionMode, 'external');
  assert.equal(JSON.stringify(read.membersStatus).includes('Token'), false);
  const member = engine.getRunDetail(runId)!.members.find(m => m.roleId === lead.roleId)!;
  assert.equal(member.awaitingExternalSeq, null);
  assert.equal(member.doorbellSeq, 0);
  assert.equal(engine.store.getRun(runId)!.autonomousWakesSinceUser, 0);
  assert.equal(transport.deliveries.length, 0);
  const changes = engine.getChangesSince(0);
  assert.equal(changes.some(c => c.delta.type === 'DoorbellFired'), false);
  assert.equal(JSON.stringify(changes).includes(rejection.pullAckToken), false);
  assert.equal(JSON.stringify(member).includes('Token'), false);
});

test('retract and undo update external notices; retargeting a decision reply retires its original resume', t => {
  const engine = new BoardEngine();
  t.after(() => engine.close());
  const { run: { runId } } = engine.startRun(externalStart, caller);
  const note = engine.post({ runId, text: '@tech-lead notice' }, { participantKey: 'user' });
  assert.ok(note.posted);
  const lead = () => engine.store.getMember(runId, 'tech-lead')!;
  assert.equal(lead().awaitingExternalSeq, note.post.seq);
  assert.ok(engine.retract({ runId, seq: note.post.seq }, { participantKey: 'user' }).ok);
  assert.equal(lead().awaitingExternalSeq, null);
  assert.ok(engine.undoRetract({ runId, seq: note.post.seq }).ok);
  assert.equal(lead().awaitingExternalSeq, note.post.seq);
  engine.read({ runId }, caller);
  const card = engine.askUser({ runId, question: 'Proceed?', whyAsking: 'test', options: [{ id: 'yes', label: 'Yes' }] }, caller);
  const result = engine.answerCard({ runId, seq: card.post.seq, selectedOptionIds: ['yes'], surface: 'embed' });
  assert.ok(result.ok);
  const seq = result.resolution.replySeq;
  assert.equal(lead().awaitingExternalSeq, seq);
  assert.ok(engine.edit({ runId, seq, text: '@backend please take over' }, { participantKey: 'user' }).ok);
  assert.equal(lead().awaitingExternalSeq, null);
  assert.equal(engine.store.listOutboxRecords({ runId }).find(row => row.kind === 'decision_resume' && row.targetSeq === seq)?.status, 'delivered');
});

test('external pull hints only show live leaves across wall-clock and stage expiry', t => {
  let now = 1000;
  const engine = new BoardEngine({ transport: null, now: () => now });
  t.after(() => engine.close());
  const { run } = engine.startRun(externalStart, caller);
  const post = (text: string, options: Pick<BoardPostRequest, 'supersedes' | 'ttlMs' | 'expireAfterCurrentStage'> = {}) => {
    const result = engine.post({ runId: run.runId, asRoleId: 'backend', text, ...options });
    assert.ok(result.posted);
    return result.post.seq;
  };
  const lead = () => engine.store.getMember(run.runId, 'tech-lead')!;
  const live = post('@tech-lead keep this notice');
  const first = post('@tech-lead original notice');
  const second = post('@reviewer replacement for a different recipient', { supersedes: first });
  assert.equal(lead().awaitingExternalSeq, live);
  const terminal = post('@tech-lead short-lived final replacement', { supersedes: second, ttlMs: 5 });
  now += 4;
  assert.equal(lead().awaitingExternalSeq, terminal);
  const revision = engine.getLatestChangeRevision();
  now++;
  const panel = engine.getPanelSnapshot(run.runId);
  assert.equal(panel.activeRunDetail!.members.find(m => m.roleId === 'tech-lead')!.awaitingExternalSeq, live);
  assert.equal(engine.getLatestChangeRevision(), revision, 'checking expiry is read-only');
  const cursor = lead().lastPulledSeq;
  engine.doorbell.recover(run.runId);
  assert.ok(engine.getChangesSince(revision).some(({ delta }) => delta.type === 'MemberUpdated' &&
    delta.member.roleId === 'tech-lead' && delta.member.awaitingExternalSeq === live));
  const scoped = post('@tech-lead only this stage', { expireAfterCurrentStage: true });
  assert.equal(lead().awaitingExternalSeq, scoped);
  engine.store.updateRun(run.runId, { stageEpoch: run.stageEpoch + 1 });
  assert.equal(lead().awaitingExternalSeq, live);
  engine.doorbell.recover(run.runId);
  assert.deepEqual(engine.store.listOutboxRecords({ runId: run.runId, status: 'awaiting_external' }).map(r => r.targetSeq), [live]);
  assert.equal(lead().lastPulledSeq, cursor);
  assert.equal(lead().doorbellSeq, 0);
});

test('hooks update exactly one binding, preserve unspecified fields, and never dispatch a recovery', t => {
  const engine = new BoardEngine({ transport: null });
  t.after(() => engine.close());
  const first = engine.startRun({ ...externalStart, bindCallerModelSource: 'host_hook',
    rolesOverride: { 'tech-lead': { model: 'initial-model', reasoningEffort: 'medium' } } }, caller).run.runId;
  const second = engine.startRun(externalStart, caller).run.runId;
  const role = 'tech-lead';
  assert.equal(engine.store.getMember(first, role)!.effectiveModel, 'initial-model');
  assert.equal(engine.store.getMember(first, role)!.effectiveReasoningEffort, 'medium');
  const source = engine.post({ runId: first, asRoleId: 'backend', text: 'pending', mentions: [] });
  assert.ok(source.posted);
  const pending = engine.store.enqueueOutbox({ runId: first, roleId: role, targetSeq: source.post.seq, kind: 'doorbell', payloadText: '', nowMs: Date.now() });
  const before = engine.getLatestChangeRevision();
  assert.ok(engine.updateExternalMemberState(first, role, { sessionState: 'working', model: 'model-A',
    modelSource: 'host_hook', reasoningEffort: 'high', activitySummary: 'reviewing' }));
  const change = engine.getChangesSince(before).map(c => c.delta);
  assert.equal(change.length, 1);
  assert.ok(change[0].type === 'MemberUpdated');
  assert.equal(change[0].member.effectiveReasoningEffort, 'high');
  assert.ok(engine.updateExternalMemberState(first, role, { model: 'model-B', modelSource: 'host_transcript' }));
  const updated = engine.store.getMember(first, role)!;
  assert.equal(updated.effectiveModel, 'model-B');
  assert.equal(updated.currentActivity, 'reviewing');
  assert.equal(updated.sessionState, 'working');
  assert.equal(engine.store.getMember(second, role)!.modelSource, 'host_unreported');
  assert.throws(() => engine.updateExternalMemberState(first, 'backend', { model: 'wrong' }), { code: 'INVALID_ARGUMENT' });
  assert.ok(engine.updateExternalMemberState(first, role, { model: null, reasoningEffort: null, modelSource: 'host_auto' }));
  assert.equal(engine.store.getMember(first, role)!.effectiveModel, null);
  assert.equal(engine.store.getMember(first, role)!.effectiveReasoningEffort, null);
  assert.equal(engine.updateExternalMemberState(first, role, { modelSource: 'host_auto' }), false);
  engine.observeSession({ ...caller, state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  assert.equal(engine.store.getOutboxRecord(pending.eventId)!.status, 'pending');
  engine.doorbell.recover(first);
  assert.equal(engine.store.getOutboxRecord(pending.eventId)!.status, 'awaiting_external');
});

test('clones of an external coordinator spawn on the host; pause, rehydrate and recover leave the caller alone', t => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ transport });
  t.after(() => engine.close());
  const { run: { runId } } = engine.startRun(externalStart, caller);
  engine.post({ runId, text: '@tech-lead-1 take the implementation' }, caller);
  const clone = engine.store.getMember(runId, 'tech-lead-1')!;
  assert.equal(clone.executionMode, 'host');
  assert.equal(clone.modelSource, null);
  assert.deepEqual(transport.spawns.map(p => p.roleId), ['tech-lead-1']);
  engine.post({ runId, text: 'report to @tech-lead', asRoleId: clone.roleId });
  engine.updateExternalMemberState(runId, 'tech-lead', { sessionState: 'working', activitySummary: 'In caller UI' });
  engine.updateRun(runId, { status: 'paused' });
  const binding = { runId, roleId: 'tech-lead', participantKey: caller.participantKey };
  engine.restoreHostedSessions([binding]);
  assert.equal(engine.store.getMember(runId, clone.roleId)!.sessionState, 'idle');
  assert.equal(engine.getRunDetail(runId)!.run.canRecover, true);
  const recovered = engine.recoverRun(runId, [caller.participantKey, clone.participantKey!]);
  assert.deepEqual(recovered.wokenRoleIds, []);
  assert.deepEqual(recovered.resetMembers, [clone.roleId]);
  assert.equal(recovered.run.status, 'running');
  const lead = engine.store.getMember(runId, 'tech-lead')!;
  assert.equal(lead.sessionState, 'working');
  assert.equal(lead.currentActivity, 'In caller UI');
  assert.deepEqual(engine.store.listOutboxRecords({ runId, status: 'awaiting_external' }).map(r => r.targetSeq).sort(), [3, 4]);
  assert.throws(() => engine.retryRunMember(runId, 'tech-lead'), { code: 'INVALID_ARGUMENT' });
  assert.equal(engine.getRunDetail(runId)!.run.canRecover, false);
  assert.deepEqual(transport.deliveries.map(p => p.roleId), [clone.roleId]);
});

test('first schema upgrade backfills only standalone production callers and preserves new hosted bindings on reopen', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-external-upgrade-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'board.sqlite');
  const request = { presetId: 'quick-fix', bindCallerAs: 'backend', requirement: 'legacy spec' };
  const old = new BoardEngine({ dbPath });
  const standalone = old.startRun(request, caller).run.runId;
  const demo = old.startRun(request, caller).run.runId;
  old.store.markDemoRun(demo);
  const spawned = old.startRun({ ...request, bindCallerAs: null }).run.runId;
  old.store.db.exec('ALTER TABLE board_run_members DROP COLUMN execution_mode; ALTER TABLE board_run_members DROP COLUMN model_source');
  old.close();
  const upgraded = new BoardEngine({ dbPath });
  assert.equal(upgraded.store.getMember(standalone, 'backend')!.executionMode, 'external');
  assert.equal(upgraded.store.getMember(demo, 'backend')!.executionMode, 'host');
  assert.equal(upgraded.store.getMember(spawned, 'backend')!.executionMode, 'host');
  upgraded.post({ runId: standalone, text: '@backend waiting across restart' });
  const host = upgraded.startRun(request, caller).run.runId;
  upgraded.close();
  const reopened = new BoardEngine({ dbPath });
  try {
    assert.equal(reopened.store.getMember(host, 'backend')!.executionMode, 'host');
    assert.equal(reopened.store.getMember(standalone, 'backend')!.executionMode, 'external');
    assert.equal(reopened.store.getMember(standalone, 'backend')!.awaitingExternalSeq, 2);
    reopened.read({ runId: standalone }, caller);
    assert.equal(reopened.store.getMember(standalone, 'backend')!.awaitingExternalSeq, null);
  } finally { reopened.close(); }
});

test('legacy start receipts replay with explicit host mode but cannot be reused for an external binding', t => {
  const engine = new BoardEngine();
  t.after(() => engine.close());
  const request = { presetId: 'quick-fix', bindCallerAs: 'backend', requirement: 'test', callId: 'legacy-call' };
  const original = engine.startRun(request, caller);
  // A stored pre-execution-mode receipt for this exact request.
  engine.store.db.prepare('UPDATE board_call_idempotency SET params_hash=? WHERE call_id=?')
    .run('3d89d3ce09da32712d9696780590fe19d79563b9df1dbfb7e6aa84fb67ab3070', request.callId);
  const replay = engine.startRun({ ...request, bindCallerExecutionMode: 'host' }, caller);
  assert.equal(replay.run.runId, original.run.runId);
  assert.equal(replay.idempotentReplay, true);
  assert.throws(() => engine.lookupStartRunIdempotency({ ...request, bindCallerExecutionMode: 'external' }, caller),
    { code: 'IDEMPOTENCY_CONFLICT' });
  const external = { ...externalStart, callId: 'plugin-call' };
  const started = engine.startRun(external, caller);
  assert.equal(engine.lookupStartRunIdempotency(external, caller)?.run.runId, started.run.runId);
  assert.throws(() => engine.startRun({ ...external, bindCallerModelSource: 'explicit' }, caller),
    { code: 'IDEMPOTENCY_CONFLICT' });
});

test('a Pipeline stage handoff remains visible to an external owner until the transition is pulled', t => {
  const engine = new BoardEngine({ transport: null });
  t.after(() => engine.close());
  const { run: { runId } } = engine.startRun({ ...externalStart, presetId: 'quick-fix', bindCallerAs: 'reviewer' }, caller);
  engine.read({ runId, asRoleId: 'backend' });
  const done = engine.post({ runId, asRoleId: 'backend', statusTag: 'done', expectedStageEpoch: 1,
    callId: 'handoff', text: 'previous stage only', expireAfterCurrentStage: true });
  assert.ok(done.posted);
  engine.doorbell.recover(runId);
  assert.equal(engine.store.getMember(runId, 'reviewer')!.awaitingExternalSeq, done.post.seq);
  const read = engine.read({ runId, seqs: [done.post.seq] }, caller);
  assert.equal(read.posts.length, 0);
  assert.equal(read.tombstones[0].seq, done.post.seq);
  assert.equal(engine.store.getMember(runId, 'reviewer')!.awaitingExternalSeq, null);
});
