import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BoardEngine,
  type DoorbellDeliveryPayload,
  type DoorbellTransport,
  type SpawnResult,
} from '../src/index.js';

class ControlledTransport implements DoorbellTransport {
  calls: DoorbellDeliveryPayload[] = [];
  pending: { resolve: () => void; reject: (e: Error) => void }[] = [];
  spawnSession(_payload: DoorbellDeliveryPayload): SpawnResult {
    throw new Error('unexpected spawn');
  }
  enqueueDoorbell(payload: DoorbellDeliveryPayload): Promise<void> {
    this.calls.push(payload);
    return new Promise((resolve, reject) => this.pending.push({ resolve, reject }));
  }
}

function fixture() {
  let now = 1000;
  const transport = new ControlledTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport, now: () => now });
  const { run } = engine.startRun(
    { title: 'outbox', requirement: 'outbox test', presetId: 'quick-fix', bindCallerAs: 'backend' },
    { participantKey: 'codex:test', roleId: 'backend', client: 'codex' },
  );
  const member = engine.store.getMember(run.runId, 'backend')!;
  return { engine, transport, runId: run.runId, member, setNow: (n: number) => { now = n; } };
}

test('outbox delivery commits only after positive acknowledgement and requires verified idle', async () => {
  const { engine, transport, runId, member } = fixture();
  const target = member.doorbellSeq + 10;
  const record = engine.store.enqueueOutbox({
    eventId: 'delivery-1', runId, roleId: 'backend', targetSeq: target, kind: 'doorbell', payloadText: '', nowMs: 1000,
  });
  engine.doorbell.dispatchOutboxRecord(record);
  assert.equal(transport.calls.length, 0, 'persisted idle is not a live observation');
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  assert.equal(transport.calls.length, 1);
  assert.equal(transport.calls[0].eventId, 'delivery-1');
  assert.equal(engine.store.getOutboxRecord('delivery-1')?.status, 'leased');
  assert.equal(engine.store.getMember(runId, 'backend')?.doorbellSeq, member.doorbellSeq);
  assert.equal(engine.store.getRun(runId)?.autonomousWakesSinceUser, 0);
  transport.pending[0].resolve();
  await engine.doorbell.drain();
  assert.equal(engine.store.getOutboxRecord('delivery-1')?.status, 'delivered');
  assert.equal(engine.store.getMember(runId, 'backend')?.doorbellSeq, target);
  assert.equal(engine.store.getRun(runId)?.autonomousWakesSinceUser, 1);
  engine.close();
});

test('negative acknowledgement releases lease without advancing state and recovery retries with same event id', async () => {
  const { engine, transport, runId, member } = fixture();
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  const rec = engine.store.enqueueOutbox({
    eventId: 'retry-1', runId, roleId: 'backend', targetSeq: 7, kind: 'doorbell', payloadText: '', nowMs: 1000, countTowardAutonomousBudget: false,
  });
  engine.doorbell.dispatchOutboxRecord(rec, { countTowardAutonomousBudget: false });
  transport.pending[0].reject(new Error('offline'));
  await engine.doorbell.drain();
  assert.equal(engine.store.getOutboxRecord('retry-1')?.status, 'pending');
  assert.equal(engine.store.getMember(runId, 'backend')?.doorbellSeq, member.doorbellSeq);
  engine.doorbell.recover();
  assert.deepEqual(transport.calls.map((c) => c.eventId), ['retry-1', 'retry-1']);
  transport.pending[1].resolve();
  await engine.doorbell.drain();
  assert.equal(engine.store.getOutboxRecord('retry-1')?.status, 'delivered');
  assert.equal(engine.store.getRun(runId)?.autonomousWakesSinceUser, 0);
  engine.close();
});

test('expired lease stale success and rejection cannot finalize or release the new lease', async () => {
  const { engine, transport, runId, member, setNow } = fixture();
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  const rec = engine.store.enqueueOutbox({
    eventId: 'lease-1', runId, roleId: 'backend', targetSeq: 7, kind: 'doorbell', payloadText: '', nowMs: 1000,
  });
  engine.doorbell.dispatchOutboxRecord(rec);
  setNow(12_000);
  engine.doorbell.recover();
  assert.equal(transport.pending.length, 2);

  // Stale resolve from lease #1 must not finalize lease #2
  transport.pending[0].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(engine.store.getOutboxRecord('lease-1')?.status, 'leased');
  assert.equal(engine.store.getMember(runId, 'backend')?.doorbellSeq, member.doorbellSeq);

  // Expire lease #2, acquire lease #3, and verify stale reject from lease #2 cannot release lease #3
  setNow(25_000);
  engine.doorbell.recover();
  assert.equal(transport.pending.length, 3);
  transport.pending[1].reject(new Error('stale rejection'));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(engine.store.getOutboxRecord('lease-1')?.status, 'leased');

  transport.pending[2].resolve();
  await engine.doorbell.drain();
  assert.equal(engine.store.getOutboxRecord('lease-1')?.status, 'delivered');
  assert.equal(engine.store.getRun(runId)?.autonomousWakesSinceUser, 1);
  engine.close();
});

test('decision_resume supersedes earlier pending outbox rows so stale turn_budget rows do not double-fire or charge budget', async () => {
  const { engine, transport, runId } = fixture();
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  engine.store.updateRun(runId, { autonomousWakesSinceUser: 10 });
  const stale = engine.store.enqueueOutbox({
    eventId: 'stale-budget-row', runId, roleId: 'backend', targetSeq: 2, kind: 'doorbell', payloadText: '', nowMs: 1000, countTowardAutonomousBudget: true,
  });
  const outcome = engine.doorbell.dispatchOutboxRecord(stale);
  assert.equal(outcome.status, 'turn_budget_exceeded');
  assert.equal(engine.store.getOutboxRecord('stale-budget-row')?.status, 'pending');

  const card = engine.askUser({
    runId,
    asRoleId: 'system',
    category: 'turn_budget',
    targetRoleIds: ['backend'],
    question: 'Extend budget?',
    whyAsking: 'Reached autonomous limit',
    options: [{ id: 'extend-budget', label: 'Extend' }, { id: 'pause-run', label: 'Pause' }],
  });
  const ans = engine.answerCard({ decisionId: card.decisionId, selectedOptionIds: ['extend-budget'], surface: 'hud' });
  assert.equal(ans.ok, true);
  assert.equal(engine.store.getOutboxRecord('stale-budget-row')?.status, 'delivered');

  assert.equal(transport.calls.length, 1);
  assert.notEqual(transport.calls[0].eventId, 'stale-budget-row');
  transport.pending[0].resolve();
  await engine.doorbell.drain();

  engine.doorbell.recover();
  assert.equal(transport.calls.length, 1, 'superseded stale row must never fire after recovery');
  assert.equal(engine.store.getRun(runId)?.autonomousWakesSinceUser, 0, 'decision_resume must stay budget-exempt');
  engine.close();
});

test('unavailable provider defers outbox dispatch without invoking host transport until provider becomes available', () => {
  const { engine, transport, runId } = fixture();
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  engine.updateProviderCapabilities([
    {
      client: 'codex',
      displayName: 'Codex',
      atStart: true,
      perMessage: true,
      defaultModel: 'gpt-6.2-astra',
      available: false,
      availabilityReason: 'CLI offline',
      models: [],
    },
  ]);
  const rec = engine.store.enqueueOutbox({
    eventId: 'unavail-1', runId, roleId: 'backend', targetSeq: 9, kind: 'doorbell', payloadText: '', nowMs: 1000,
  });
  const deferred = engine.doorbell.dispatchOutboxRecord(rec);
  assert.deepEqual(deferred, { status: 'deferred', reason: 'provider_unavailable' });
  assert.equal(transport.calls.length, 0);

  engine.updateProviderCapabilities([
    {
      client: 'codex',
      displayName: 'Codex',
      atStart: true,
      perMessage: true,
      defaultModel: 'gpt-6.2-astra',
      available: true,
      models: [],
    },
  ]);
  engine.doorbell.recover();
  assert.equal(transport.calls.length, 1);
  engine.close();
});
