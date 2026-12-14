import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  BoardEngine,
  type DoorbellDeliveryPayload,
  type DoorbellTransport,
  type SpawnResult,
} from '../src/index.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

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
  installLegacyPresets(engine);
  const { run } = engine.startRun(
    { title: 'outbox', requirement: 'outbox test', presetId: 'quick-fix', bindCallerAs: 'backend' },
    { participantKey: 'codex:test', roleId: 'backend', client: 'codex' },
  );
  const member = engine.store.getMember(run.runId, 'backend')!;
  const source = () => {
    const reply = engine.post({ runId: run.runId, text: 'transport fixture', asRoleId: 'reviewer', mentions: [] });
    assert.ok(reply.posted);
    return reply.post.seq;
  };
  return { engine, transport, source, runId: run.runId, member, setNow: (n: number) => { now = n; } };
}

test('outbox delivery commits only after positive acknowledgement and requires verified idle', async () => {
  const { engine, transport, runId, member, source } = fixture();
  const target = source();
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
  const { engine, transport, runId, member, source } = fixture();
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  const rec = engine.store.enqueueOutbox({
    eventId: 'retry-1', runId, roleId: 'backend', targetSeq: source(), kind: 'doorbell', payloadText: '', nowMs: 1000, countTowardAutonomousBudget: false,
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

test('a failed database acknowledgement after host acceptance replays the recovery event without recording driver failure', async () => {
  const { engine, transport, runId, member, setNow } = fixture();
  try {
    engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
    const record = engine.store.enqueueOutbox({ eventId: 'recover_1234567890abcdef', runId, roleId: 'backend',
      targetSeq: 7, kind: 'manual_retry', payloadText: '', nowMs: 1000, countTowardAutonomousBudget: false });
    const markDelivered = engine.store.markOutboxDelivered.bind(engine.store);
    engine.store.markOutboxDelivered = (...args) => {
      markDelivered(...args);
      throw new Error('injected database acknowledgement failure');
    };
    engine.doorbell.dispatchOutboxRecord(record);
    transport.pending[0].resolve();
    await engine.doorbell.drain();
    engine.store.markOutboxDelivered = markDelivered;
    const afterFailure = engine.store.getOutboxRecord(record.eventId)!;
    assert.ok(afterFailure.status === 'leased' || afterFailure.status === 'pending');
    assert.equal(engine.store.getMember(runId, 'backend')!.doorbellSeq, member.doorbellSeq);
    assert.equal(engine.store.getMember(runId, 'backend')!.statusReason, null);
    assert.ok(!engine.store.listPosts(runId).some(post => post.authorRole === 'system'));

    setNow(62_000);
    engine.doorbell.recover();
    assert.deepEqual(transport.calls.map(call => call.eventId), [record.eventId, record.eventId]);
    transport.pending[1].resolve();
    await engine.doorbell.drain();
    assert.equal(engine.store.getOutboxRecord(record.eventId)!.status, 'delivered');
    assert.equal(engine.store.getMember(runId, 'backend')!.doorbellSeq, 7);
  } finally { engine.close(); }
});

test('edits queue behind in-flight delivery, do not spend budget, and reassignment retires old pending delivery', async () => {
  const { engine, transport, runId } = fixture();
  engine.store.updateMember(runId, 'reviewer', { materialization: 'bound', participantKey: 'reviewer:test' });
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  const post = engine.post({ runId, text: '@backend first' });
  assert.ok(post.posted);
  assert.equal(transport.calls.length, 1);
  assert.equal(engine.edit({ runId, seq: post.post.seq, text: '@backend second' }).ok, true);
  assert.equal(engine.edit({ runId, seq: post.post.seq, text: '@backend third' }).ok, true);
  assert.equal(transport.calls.length, 1);
  let rows = engine.store.listOutboxRecords({ runId }).filter(r => r.targetSeq === post.post.seq && r.roleId === 'backend');
  assert.equal(rows.filter(r => r.kind === 'edit_redelivery' && r.status === 'pending').length, 1);
  transport.pending[0].resolve();
  await engine.doorbell.drain();
  const budget = engine.store.getRun(runId)!.autonomousWakesSinceUser;
  engine.doorbell.recover();
  assert.equal(transport.calls.length, 2);
  transport.pending[1].resolve();
  await engine.doorbell.drain();
  assert.equal(engine.store.getRun(runId)!.autonomousWakesSinceUser, budget);

  assert.equal(engine.edit({ runId, seq: post.post.seq, text: '@backend fourth' }).ok, true);
  assert.equal(transport.calls.length, 3);
  assert.equal(engine.edit({ runId, seq: post.post.seq, text: '@backend fifth' }).ok, true);
  assert.equal(engine.edit({ runId, seq: post.post.seq, text: '@reviewer reassigned' }).ok, true);
  rows = engine.store.listOutboxRecords({ runId }).filter(r => r.targetSeq === post.post.seq && r.roleId === 'backend');
  assert.equal(rows.filter(r => r.status === 'pending').length, 0);
  transport.pending[2].resolve();
  await engine.doorbell.drain();
  engine.doorbell.recover();
  assert.equal(transport.calls.filter(c => c.roleId === 'backend').length, 3);
  assert.equal(engine.store.getRun(runId)!.autonomousWakesSinceUser, budget);
  engine.close();
});

test('expired lease stale success and rejection cannot finalize or release the new lease', async () => {
  const { engine, transport, runId, member, setNow, source } = fixture();
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  const rec = engine.store.enqueueOutbox({
    eventId: 'lease-1', runId, roleId: 'backend', targetSeq: source(), kind: 'doorbell', payloadText: '', nowMs: 1000,
  });
  engine.doorbell.dispatchOutboxRecord(rec);
  setNow(62_000);
  engine.doorbell.recover();
  assert.equal(transport.pending.length, 2);

  // Stale resolve from lease #1 must not finalize lease #2
  transport.pending[0].resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(engine.store.getOutboxRecord('lease-1')?.status, 'leased');
  assert.equal(engine.store.getMember(runId, 'backend')?.doorbellSeq, member.doorbellSeq);

  // Expire lease #2, acquire lease #3, and verify stale reject from lease #2 cannot release lease #3
  setNow(125_000);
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
  const { engine, transport, runId, source } = fixture();
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  engine.store.db.prepare('UPDATE board_runs SET max_autonomous_turns = 10 WHERE run_id = ?').run(runId);
  engine.store.updateRun(runId, { autonomousWakesSinceUser: 10 });
  const stale = engine.store.enqueueOutbox({
    eventId: 'stale-budget-row', runId, roleId: 'backend', targetSeq: source(), kind: 'doorbell', payloadText: '', nowMs: 1000, countTowardAutonomousBudget: true,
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
  const { engine, transport, runId, source } = fixture();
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
    eventId: 'unavail-1', runId, roleId: 'backend', targetSeq: source(), kind: 'doorbell', payloadText: '', nowMs: 1000,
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

test('maxAutonomousTurns = 0 (default) does not block autonomous wakes regardless of wake count', async () => {
  const { engine, transport, runId, source } = fixture();
  assert.equal(engine.store.getRun(runId)?.maxAutonomousTurns, 0);
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  engine.store.updateRun(runId, { autonomousWakesSinceUser: 50 });
  const rec = engine.store.enqueueOutbox({
    eventId: 'unlimited-1', runId, roleId: 'backend', targetSeq: source(), kind: 'doorbell', payloadText: '', nowMs: 1000, countTowardAutonomousBudget: true,
  });
  const outcome = engine.doorbell.dispatchOutboxRecord(rec);
  assert.notEqual(outcome.status, 'turn_budget_exceeded');
  assert.equal(transport.calls.length, 1);
  transport.pending[0].resolve();
  await engine.doorbell.drain();
  assert.equal(engine.store.getOutboxRecord('unlimited-1')?.status, 'delivered');
  engine.close();
});

test('in-flight Swarm specialist can submit done deliverable while run is waiting_decision, while coordinator remains gated', () => {
  const engine = new BoardEngine({ dbPath: ':memory:' });
  const { run } = engine.startRun({ title: 'swarm', requirement: 'parallel work', presetId: 'swarm-auto' });
  const fe = { participantKey: 'antigravity:fe-1', roleId: 'frontend', client: 'antigravity' as const };
  const tl = { participantKey: 'antigravity:tl-1', roleId: 'tech-lead', client: 'antigravity' as const };
  engine.store.updateMember(run.runId, 'frontend', { participantKey: fe.participantKey, materialization: 'bound', sessionState: 'working', lastPulledSeq: 1 });
  engine.store.updateMember(run.runId, 'tech-lead', { participantKey: tl.participantKey, materialization: 'bound', sessionState: 'working', lastPulledSeq: 1 });

  engine.askUser({
    runId: run.runId,
    asRoleId: 'system',
    question: 'Confirm direction?',
    whyAsking: 'Need confirmation',
    options: [{ id: 'ok', label: 'OK' }],
  });
  assert.equal(engine.store.getRun(run.runId)?.status, 'waiting_decision');
  engine.read({ runId: run.runId, since: 1 }, fe);

  const specialistResult = engine.post({
    runId: run.runId,
    text: 'Frontend finished',
    kind: 'deliverable',
    statusTag: 'done',
    expectedStageEpoch: run.stageEpoch,
    callId: 'fe-done-waiting',
  }, fe);
  assert.equal(specialistResult.posted, true);
  assert.equal(engine.store.getRun(run.runId)?.status, 'waiting_decision');

  assert.throws(() => engine.post({
    runId: run.runId,
    text: 'Lead done',
    kind: 'deliverable',
    statusTag: 'done',
    expectedStageEpoch: run.stageEpoch,
    callId: 'tl-done-waiting',
  }, tl), /Status change requires an active role in the running stage/);
  engine.close();
});

test('ordinary wakes freeze at lease and merge the next batch without losing lower live triggers', async t => {
  const { engine, runId, transport, member, setNow } = fixture();
  t.after(() => engine.close());
  const idle = () => engine.observeSession({ participantKey: member.participantKey!, client: 'codex',
    state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  idle();
  const add = (text: string, ttlMs?: number) => {
    const p = engine.post({ runId, text, ttlMs });
    assert.ok(p.posted);
    return p.post.seq;
  };
  const first = add('@backend already leased');
  const lower = add('@backend lower must survive');
  const read = add('@backend point read');
  const expired = add('@backend expired', 100);
  const replaced = add('@backend obsolete');
  const higher = add('@backend withdraw');
  const retarget = add('@backend reassigned');
  assert.ok(engine.edit({ runId, seq: retarget, text: '@user reassigned' }).ok);
  assert.ok(engine.retract({ runId, seq: higher }).ok);
  assert.ok(engine.post({ runId, text: 'replacement for humans', mentions: ['@user'], supersedes: replaced }).posted);
  engine.read({ runId, asRoleId: 'backend', seqs: [read] });
  setNow(1200);
  const rows = engine.store.listOutboxRecords({runId}).filter(r => r.roleId === 'backend');
  assert.deepEqual(rows[0].triggerSeqs, [first]);
  assert.deepEqual(rows[1].triggerSeqs, [lower, read, expired, replaced, higher, retarget]);
  assert.equal(rows[1].status, 'pending');
  transport.pending[0].resolve();
  await engine.doorbell.drain();
  idle();
  assert.deepEqual(transport.calls[1].triggerSeqs, [lower]);
  assert.equal(transport.calls[1].throughSeq, lower);
  transport.pending[1].resolve();
  await engine.doorbell.drain();
  assert.equal(engine.store.getRun(runId)!.autonomousWakesSinceUser, 0);
});

test('a fully point-read pending batch retires before checking budget or opening a decision', t => {
  const { engine, runId, transport } = fixture();
  t.after(() => engine.close());
  const targets = ['a','b'].map(text => {
    const reply = engine.post({ runId, asRoleId: 'reviewer', mentions: ['backend'], text });
    assert.ok(reply.posted);
    return reply.post.seq;
  });
  engine.store.db.prepare('UPDATE board_runs SET max_autonomous_turns=1,autonomous_wakes_since_user=1 WHERE run_id=?').run(runId);
  engine.read({ runId, asRoleId: 'backend', seqs: targets });
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  assert.equal(transport.calls.length, 0);
  assert.equal(engine.getRunDetail(runId)!.activeDecisions.length, 0);
  assert.equal(engine.store.listOutboxRecords({ runId }).at(-1)!.status, 'delivered');
  assert.equal(engine.store.getRun(runId)!.autonomousWakesSinceUser, 1);
});

test('a consumed user reason cannot exempt autonomous work, while manual retry of that batch stays free', async t => {
  const { engine, runId, transport } = fixture();
  t.after(() => engine.close());
  const user = engine.post({ runId, text: '@backend input' });
  assert.ok(user.posted);
  const work = engine.post({ runId, asRoleId: 'reviewer', text: '@backend follow up' });
  assert.ok(work.posted);
  engine.read({ runId, asRoleId: 'backend', seqs: [user.post.seq] });
  engine.store.db.prepare('UPDATE board_runs SET max_autonomous_turns=1,autonomous_wakes_since_user=1 WHERE run_id=?').run(runId);
  const pending = engine.store.listOutboxRecords({ runId, status: 'pending' })[0];
  engine.store.updateMember(runId, 'backend', { sessionState: 'idle' });
  engine.doorbell.registerHostedIdle({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  assert.equal(engine.doorbell.dispatchOutboxRecord(pending).status, 'turn_budget_exceeded');
  assert.equal(transport.calls.length, 0);
  engine.read({ runId, asRoleId: 'backend', seqs: [work.post.seq] });
  engine.retryRunMember(runId, 'backend');
  assert.equal(transport.calls.length, 1);
  transport.pending[0].resolve();
  await engine.doorbell.drain();
  assert.equal(engine.store.getRun(runId)!.autonomousWakesSinceUser, 1);
});

test('a failed lease retains its original trigger set while later work accumulates separately', async t => {
  const { engine, runId, transport } = fixture();
  t.after(() => engine.close());
  const observe = (state: 'idle' | 'working') => engine.observeSession({ participantKey: 'codex:test', client: 'codex',
    state, openRequestCount: 0, activeSubagentCount: 0 });
  observe('idle');
  const first = engine.post({ runId, text: '@backend first' });
  assert.ok(first.posted);
  observe('working');
  transport.pending[0].reject(new Error('try later'));
  await engine.doorbell.drain();
  const second = engine.post({ runId, text: '@backend received after failure' });
  assert.ok(second.posted);
  assert.deepEqual(engine.store.listOutboxRecords({ runId, status: 'pending' }).map(r => r.triggerSeqs),
    [[first.post.seq], [second.post.seq]]);
});

test('doorbell recovery uses zero idle timers and arms a one-shot timer only while a lease or TTL external notice is active', async t => {
  const { engine, runId, transport, source } = fixture();
  t.after(() => engine.close());
  assert.equal(engine.doorbell.hasScheduledRecoveryTimer(), false, 'idle engine must not hold a polling timer');
  engine.observeSession({ participantKey: 'codex:test', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  assert.equal(engine.doorbell.hasScheduledRecoveryTimer(), false);
  const rec = engine.store.enqueueOutbox({
    eventId: 'deadline-1', runId, roleId: 'backend', targetSeq: source(), kind: 'doorbell', payloadText: '', nowMs: 1000,
  });
  engine.doorbell.dispatchOutboxRecord(rec);
  assert.equal(engine.doorbell.hasScheduledRecoveryTimer(), true, 'active lease must arm one-shot expiry timer');
  transport.pending[0].resolve();
  await engine.doorbell.drain();
  assert.equal(engine.doorbell.hasScheduledRecoveryTimer(), false, 'completed delivery must disarm timer back to zero');
});

test('unavailable provider reprobes on demand once across concurrent roles and wakes them when ready', async t => {
  const spawns: DoorbellDeliveryPayload[] = [];
  let reprobeCalls = 0;
  let resolveReprobe!: (cap: import('@whiteboard/protocol').ProviderCapability) => void;
  const transport: DoorbellTransport = {
    spawnSession(payload) {
      spawns.push(payload);
      return { participantKey: `${payload.client}:${payload.roleId}-1`, initialState: 'working' };
    },
    enqueueDoorbell() {},
    reprobeProvider(client) {
      assert.equal(client, 'codex');
      reprobeCalls++;
      return new Promise(resolve => { resolveReprobe = resolve; });
    },
  };
  const engine = new BoardEngine({
    dbPath: ':memory:',
    transport,
    providerCapabilities: [
      { client: 'antigravity', displayName: 'Antigravity', atStart: true, perMessage: true, defaultModel: 'gemini-4-neon', available: true, models: [] },
      { client: 'codex', displayName: 'Codex', atStart: true, perMessage: true, defaultModel: 'gpt-6.3-astra', available: false, availabilityReason: 'Codex Windows sandbox unavailable: updateRequired', models: [] },
    ],
  });
  t.after(() => engine.close());
  const { run } = engine.startRun({
    title: 'reprobe ready',
    requirement: 'dispatch codex roles',
    presetId: 'swarm-auto',
    rolesOverride: {
      'tech-lead': { client: 'antigravity', model: 'gemini-4-neon' },
      advisor: { client: 'codex', model: 'gpt-6.3-astra' },
      backend: { client: 'codex', model: 'gpt-6.3-astra' },
    },
  });
  const lead = engine.store.getMember(run.runId, 'tech-lead')!;
  engine.observeSession({ participantKey: lead.participantKey!, client: 'antigravity', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  const dispatched = engine.post({
    runId: run.runId,
    asRoleId: 'tech-lead',
    text: 'Dispatch @advisor and @backend',
    mentions: ['@advisor', '@backend'],
  }, { participantKey: lead.participantKey!, roleId: 'tech-lead', client: 'antigravity' });
  assert.ok(dispatched.posted);
  await Promise.resolve();
  assert.equal(reprobeCalls, 1, 'concurrent roles on the same client must share one reprobe');
  assert.deepEqual(spawns.filter(s => s.client === 'codex'), []);

  resolveReprobe({ client: 'codex', displayName: 'Codex', atStart: true, perMessage: true, defaultModel: 'gpt-6.3-astra', available: true, models: [] });
  await engine.doorbell.drain();

  assert.deepEqual(spawns.filter(s => s.client === 'codex').map(s => s.roleId).sort(), ['advisor', 'backend']);
  assert.equal(engine.store.getMember(run.runId, 'advisor')!.statusReason, null);
  assert.equal(engine.store.getMember(run.runId, 'backend')!.statusReason, null);
  assert.ok(!engine.store.listPosts(run.runId).some(p => p.authorRole === 'system'));
});

test('confirmed unavailable provider reports member status, posts once, wakes swarm coordinator, and recovers on retry', async t => {
  const spawns: DoorbellDeliveryPayload[] = [];
  const wakes: DoorbellDeliveryPayload[] = [];
  let reprobeCalls = 0;
  let codexAvailable = false;
  const transport: DoorbellTransport = {
    spawnSession(payload) {
      spawns.push(payload);
      return { participantKey: `${payload.client}:${payload.roleId}-1`, initialState: 'working' };
    },
    enqueueDoorbell(payload) {
      wakes.push(payload);
    },
    async reprobeProvider(client) {
      assert.equal(client, 'codex');
      reprobeCalls++;
      return {
        client: 'codex',
        displayName: 'Codex',
        atStart: true,
        perMessage: true,
        defaultModel: 'gpt-6.3-astra',
        available: codexAvailable,
        ...(codexAvailable ? {} : { availabilityReason: 'Codex Windows sandbox unavailable: updateRequired' }),
        models: [],
      };
    },
  };
  const engine = new BoardEngine({
    dbPath: ':memory:',
    transport,
    providerCapabilities: [
      { client: 'antigravity', displayName: 'Antigravity', atStart: true, perMessage: true, defaultModel: 'gemini-4-neon', available: true, models: [] },
      { client: 'codex', displayName: 'Codex', atStart: true, perMessage: true, defaultModel: 'gpt-6.3-astra', available: false, availabilityReason: 'Codex Windows sandbox unavailable: updateRequired', models: [] },
    ],
  });
  t.after(() => engine.close());
  const { run } = engine.startRun({
    title: 'reprobe unavailable',
    requirement: 'dispatch codex roles',
    presetId: 'swarm-auto',
    rolesOverride: {
      'tech-lead': { client: 'antigravity', model: 'gemini-4-neon' },
      advisor: { client: 'codex', model: 'gpt-6.3-astra' },
      backend: { client: 'codex', model: 'gpt-6.3-astra' },
    },
  });
  const lead = engine.store.getMember(run.runId, 'tech-lead')!;
  engine.observeSession({ participantKey: lead.participantKey!, client: 'antigravity', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
  const dispatched = engine.post({
    runId: run.runId,
    asRoleId: 'tech-lead',
    text: 'Dispatch @advisor and @backend',
    mentions: ['@advisor', '@backend'],
    waitFor: ['advisor', 'backend'],
  }, { participantKey: lead.participantKey!, roleId: 'tech-lead', client: 'antigravity' });
  assert.ok(dispatched.posted);
  await engine.doorbell.drain();

  assert.equal(reprobeCalls, 1);
  assert.match(engine.store.getMember(run.runId, 'advisor')!.statusReason ?? '', /updateRequired/);
  assert.match(engine.store.getMember(run.runId, 'backend')!.statusReason ?? '', /updateRequired/);
  const systemPosts = engine.store.listPosts(run.runId).filter(p => p.authorRole === 'system');
  assert.equal(systemPosts.length, 1);
  assert.match(systemPosts[0].body, /advisor/);
  assert.match(systemPosts[0].body, /backend/);
  assert.match(systemPosts[0].body, /updateRequired/);
  assert.deepEqual(systemPosts[0].mentions, ['@user', '@tech-lead']);
  assert.equal(wakes.filter(w => w.roleId === 'tech-lead').length, 1, 'available swarm coordinator must be notified');
  assert.equal(engine.store.db.prepare('SELECT COUNT(*) AS n FROM board_swarm_wait WHERE run_id = ?').get(run.runId)!.n, 0, 'swarm wait must be released');

  // Unrelated recover must not re-probe or spam duplicate system notices
  engine.doorbell.recover();
  await engine.doorbell.drain();
  assert.equal(reprobeCalls, 1);
  assert.equal(engine.store.listPosts(run.runId).filter(p => p.authorRole === 'system').length, 1);

  // Once Codex becomes ready, user retry reprobes immediately and wakes pending Codex roles
  codexAvailable = true;
  engine.retryRunMember(run.runId, 'advisor');
  await engine.doorbell.drain();
  assert.equal(reprobeCalls, 2);
  assert.deepEqual(spawns.filter(s => s.client === 'codex').map(s => s.roleId).sort(), ['advisor', 'backend']);
  assert.equal(engine.store.getMember(run.runId, 'advisor')!.statusReason, null);
  assert.equal(engine.store.getMember(run.runId, 'backend')!.statusReason, null);
});
