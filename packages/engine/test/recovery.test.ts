import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BoardEngine, InMemoryDoorbellTransport, type DoorbellDeliveryPayload, type DoorbellTransport } from '../src/index.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

test('restart restores hosted idle sessions and delivers pending doorbells and manual retry', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-recovery-'));
  const dbPath = path.join(dir, 'board.sqlite');
  const first = new BoardEngine({ dbPath });
  installLegacyPresets(first);
  const caller = { participantKey: 'codex:host', roleId: 'backend' };
  const { run } = first.startRun({ title: 'restart', requirement: 'test', presetId: 'quick-fix', bindCallerAs: 'backend' }, caller);
  first.observeSession({ ...caller, client: 'codex', state: 'working', openRequestCount: 1, activeSubagentCount: 0, currentActivity: 'working' });
  first.post({ runId: run.runId, text: '@backend resume' });
  first.close();
  const calls: DoorbellDeliveryPayload[] = [];
  const transport: DoorbellTransport = {
    spawnSession: () => { throw new Error('unexpected spawn'); },
    enqueueDoorbell: payload => { calls.push(payload); },
  };
  const engine = new BoardEngine({ dbPath, transport });
  t.after(() => { engine.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  assert.equal(engine.getRunDetail(run.runId)!.run.canRecover, false);
  engine.restoreHostedSessions([{ runId: run.runId, roleId: 'backend', participantKey: caller.participantKey }]);
  assert.equal(engine.store.getMember(run.runId, 'backend')!.sessionState, 'idle');
  assert.equal(calls.length, 1);
  engine.retryRunMember(run.runId, 'backend');
  assert.equal(calls.length, 2);
});

test('manual recovery rejects active or duplicate requests and only queues the current coordinator', t => {
  const engine = new BoardEngine();
  t.after(() => engine.close());
  const { run } = engine.startRun({ title: 'recover', requirement: 'test', presetId: 'swarm-auto' });
  const detail = engine.getRunDetail(run.runId)!;
  assert.equal(detail.run.canRecover, false);
  engine.observeSession({ participantKey: 'sim:tech-lead', client: 'codex', state: 'working', openRequestCount: 1, activeSubagentCount: 0 });
  engine.store.updateMember(run.runId, 'tech-lead', { sessionState: 'working' });
  assert.equal(engine.getRunDetail(run.runId)!.run.canRecover, false);
  assert.throws(() => engine.recoverRun(run.runId, []), { code: 'INVALID_ARGUMENT' });
  engine.store.updateMember(run.runId, 'tech-lead', { sessionState: 'idle', statusReason: 'interrupted' });
  const old = engine.store.enqueueOutbox({ runId: run.runId, roleId: 'backend', targetSeq: 1, kind: 'doorbell', payloadText: '', nowMs: Date.now() });
  const result = engine.recoverRun(run.runId, []);
  assert.deepEqual(result.wokenRoleIds, ['tech-lead']);
  assert.equal(engine.store.getOutboxRecord(old.eventId)!.status, 'delivered');
  const pending = engine.store.listOutboxRecords({ runId: run.runId, status: 'pending' });
  assert.deepEqual(pending.map(row => row.roleId), ['tech-lead']);
  assert.equal(pending[0].countTowardAutonomousBudget, false);
  assert.match(engine.getRunDetail(run.runId)!.posts.at(-1)!.body, /interrupted/);
  assert.throws(() => engine.recoverRun(run.runId, []), { code: 'INVALID_ARGUMENT' });
  engine.updateRun(run.runId, { archived: true });
  assert.equal(engine.getRunDetail(run.runId)!.run.canRecover, false);
  assert.throws(() => engine.recoverRun(run.runId, []), { code: 'INVALID_ARGUMENT' });
});

test('recovery waits for active leases and reports paused and terminal states consistently', t => {
  let now = 1000;
  const engine = new BoardEngine({ now: () => now });
  installLegacyPresets(engine);
  t.after(() => engine.close());
  const { run } = engine.startRun({ title: 'guard', requirement: 'test', presetId: 'quick-fix', bindCallerAs: 'backend' }, { participantKey: 'codex:guard' });
  engine.updateRun(run.runId, { status: 'paused' });
  assert.equal(engine.getRunDetail(run.runId)!.run.canRecover, true);
  assert.equal(engine.getSnapshotWithRevision(run.runId).activeRunDetail!.run.canRecover, true);
  assert.equal(engine.listRuns().runs.find(item => item.runId === run.runId)!.canRecover, true);
  const event = engine.store.enqueueOutbox({ runId: run.runId, roleId: 'backend', targetSeq: 1, kind: 'doorbell', payloadText: '', nowMs: now });
  engine.store.leaseOutboxRecord(event.eventId, now + 60_000, now);
  assert.equal(engine.getRunDetail(run.runId)!.run.canRecover, false);
  assert.equal(engine.getSnapshotWithRevision(run.runId).activeRunDetail!.run.canRecover, false);
  assert.equal(engine.listRuns().runs.find(item => item.runId === run.runId)!.canRecover, false);
  const projected = () => engine.getProjection().summary.runningAutonomously.find(item => item.runId === run.runId)!.canRecover;
  assert.equal(projected(), false);
  assert.throws(() => engine.recoverRun(run.runId, ['codex:guard']), /delivery is still in flight/);
  assert.equal(engine.store.getOutboxRecord(event.eventId)!.status, 'leased');
  now += 60_000;
  assert.equal(engine.getRunDetail(run.runId)!.run.canRecover, true);
  assert.equal(projected(), true);
  const recovered = engine.recoverRun(run.runId, ['codex:guard']);
  assert.equal(recovered.run.status, 'running');
  assert.deepEqual(recovered.wokenRoleIds, ['backend']);
  assert.equal(engine.store.getOutboxRecord(event.eventId)!.status, 'delivered');
  for (const status of ['waiting_decision', 'completed', 'archived'] as const) {
    engine.store.updateRun(run.runId, { status });
    assert.equal(engine.getRunDetail(run.runId)!.run.canRecover, false);
    assert.throws(() => engine.recoverRun(run.runId, []), { code: 'INVALID_ARGUMENT' });
  }
});

test('pipeline recovery wakes only the unfinished role of the current parallel stage', t => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ transport });
  installLegacyPresets(engine);
  t.after(() => engine.close());
  const { run } = engine.startRun({ title: 'parallel recovery', requirement: 'test', presetId: 'parallel-feature', bindCallerAs: 'tech-lead' }, { participantKey: 'codex:lead' });
  const design = engine.post({ runId: run.runId, asRoleId: 'tech-lead', text: 'design done', statusTag: 'done', expectedStageEpoch: 1, callId: 'recovery-design' });
  assert.ok(design.posted && design.stageAdvanced?.toStageId === 'parallel-build');
  engine.read({ runId: run.runId, asRoleId: 'backend' });
  const backendDone = engine.post({ runId: run.runId, asRoleId: 'backend', text: 'backend done', statusTag: 'done', expectedStageEpoch: 2, callId: 'recovery-backend' });
  assert.ok(backendDone.posted);
  assert.deepEqual(backendDone.joinBarrierState?.completedRoleIds, ['backend']);
  assert.deepEqual(backendDone.joinBarrierState?.pendingRoleIds, ['frontend']);
  engine.updateRun(run.runId, { status: 'paused' });
  const frontend = engine.store.getMember(run.runId, 'frontend')!;
  assert.ok(frontend.participantKey);
  const previousDeliveries = transport.deliveries.length;
  const result = engine.recoverRun(run.runId, [frontend.participantKey]);
  assert.deepEqual(result.wokenRoleIds, ['frontend']);
  const recoveryPost = engine.getRunDetail(run.runId)!.posts.at(-1)!;
  assert.equal(recoveryPost.authorRole, 'system');
  assert.deepEqual(recoveryPost.mentions, ['@frontend']);
  assert.deepEqual(transport.deliveries.slice(previousDeliveries).map(delivery => delivery.roleId), ['frontend']);
});
