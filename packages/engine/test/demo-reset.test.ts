import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BoardDeltaEvent } from '@whiteboard/protocol';
import {
  BoardEngine,
  BoardEngineError,
  DEMO_RUN_IDS,
  InMemoryDoorbellTransport,
} from '../src/index.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

function data(engine: BoardEngine, runId: string) {
  const detail = engine.getRunDetail(runId);
  if (!detail) return null;
  const { globalRevision: _revision, ...runData } = detail;
  return runData;
}

test('reset preserves real runs (including child FK), receipts and outbox while replacing demo data', () => {
  const engine = new BoardEngine({ dbPath: ':memory:', autoSeedIfEmpty: true });
  installLegacyPresets(engine);
  try {
    const demo = DEMO_RUN_IDS.AUTH_REFACTOR;
    const request = { title: 'real work', requirement: 'retain real data', presetId: 'quick-fix', callId: 'real-start' };
    const real = engine.startRun(request);
    const child = engine.startRun({
      title: 'real child', requirement: 'keep demo parent FK intact', presetId: 'quick-fix',
      parentRunId: demo, callId: 'real-child-start',
    }).run;
    engine.store.enqueueOutbox({ eventId: 'real-outbox', runId: real.run.runId, roleId: 'backend', targetSeq: 1, kind: 'doorbell', payloadText: 'real', nowMs: 1 });
    engine.store.enqueueOutbox({ eventId: 'demo-outbox', runId: demo, roleId: 'backend', targetSeq: 1, kind: 'doorbell', payloadText: 'demo', nowMs: 1 });
    engine.post({ runId: demo, asRoleId: 'user', text: 'demo temporary', kind: 'note', callId: 'demo-receipt' });
    const beforeReal = data(engine, real.run.runId);
    const beforeChild = engine.store.getRun(child.runId);
    const realOutbox = engine.store.getOutboxRecord('real-outbox');
    const events: BoardDeltaEvent[] = [];
    engine.subscribe((event) => events.push(event));

    // Passing a real runId to 'reset' must be ignored and still cleanly reset ONLY demo runs
    engine.runDemoAction('reset', real.run.runId);

    assert.deepEqual(data(engine, real.run.runId), beforeReal);
    assert.deepEqual(engine.store.getRun(child.runId), beforeChild);
    assert.equal(engine.store.getRun(child.runId)?.parentRunId, demo);
    assert.deepEqual(engine.store.getOutboxRecord('real-outbox'), realOutbox);
    assert.equal(engine.store.getOutboxRecord('demo-outbox'), null);
    assert.equal(engine.store.db.prepare('SELECT call_id FROM board_call_idempotency WHERE call_id = ?').get('demo-receipt'), undefined);
    assert.equal(engine.startRun(request).idempotentReplay, true);
    assert.equal(engine.getRunDetail(demo)?.posts.some((p) => p.body === 'demo temporary'), false);
    assert.ok(events.some((e) => e.type === 'SnapshotReset'));
    assert.deepEqual(engine.store.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    engine.close();
  }
});

test('non-reset demo actions reject an explicitly selected real run with NOT_AUTHOR', () => {
  const engine = new BoardEngine({ dbPath: ':memory:', autoSeedIfEmpty: true });
  installLegacyPresets(engine);
  try {
    const real = engine.startRun({ title: 'real work', requirement: 'must not be touched', presetId: 'quick-fix' });
    const before = data(engine, real.run.runId);
    const revision = engine.getLatestChangeRevision();
    for (const action of ['pull', 'join', 'decision', 'flight', 'timeliness'] as const) {
      assert.throws(
        () => engine.runDemoAction(action, real.run.runId),
        (err: unknown) => err instanceof BoardEngineError && err.code === 'NOT_AUTHOR',
      );
      assert.deepEqual(data(engine, real.run.runId), before);
      assert.equal(engine.getLatestChangeRevision(), revision);
    }
  } finally {
    engine.close();
  }
});

test('failed reset rolls back data, child FK, receipts, outbox, projection and events', () => {
  const engine = new BoardEngine({ dbPath: ':memory:', autoSeedIfEmpty: true });
  installLegacyPresets(engine);
  try {
    const demo = DEMO_RUN_IDS.AUTH_REFACTOR;
    const child = engine.startRun({
      title: 'real child', requirement: 'keep the parent', presetId: 'quick-fix', parentRunId: demo,
    }).run;
    engine.store.enqueueOutbox({ eventId: 'demo-outbox', runId: demo, roleId: 'backend', targetSeq: 1, kind: 'doorbell', payloadText: 'demo', nowMs: 1 });
    engine.post({ runId: demo, asRoleId: 'user', text: 'preserve on rollback', kind: 'note', callId: 'demo-receipt' });
    const beforeDemo = data(engine, demo);
    const beforeChild = engine.store.getRun(child.runId);
    const projection = structuredClone(engine.getProjection());
    const changes = engine.getChangesSince(0);
    const receipt = engine.store.db.prepare('SELECT * FROM board_call_idempotency WHERE call_id = ?').get('demo-receipt');
    const outbox = engine.store.getOutboxRecord('demo-outbox');
    const events: BoardDeltaEvent[] = [];
    engine.subscribe((event) => events.push(event));

    const insert = engine.store.insertRun;
    engine.store.insertRun = () => { throw new Error('injected reset failure'); };
    try {
      assert.throws(() => engine.runDemoAction('reset'), /injected reset failure/);
    } finally {
      engine.store.insertRun = insert;
    }

    assert.deepEqual(data(engine, demo), beforeDemo);
    assert.deepEqual(engine.store.getRun(child.runId), beforeChild);
    assert.deepEqual(engine.store.getOutboxRecord('demo-outbox'), outbox);
    assert.deepEqual(engine.store.db.prepare('SELECT * FROM board_call_idempotency WHERE call_id = ?').get('demo-receipt'), receipt);
    assert.deepEqual(engine.getChangesSince(0), changes);
    assert.deepEqual(engine.getProjection(), projection);
    assert.deepEqual(events, []);
    assert.deepEqual(engine.store.db.prepare('PRAGMA foreign_key_check').all(), []);
  } finally {
    engine.close();
  }
});

test('demo simulation never calls the configured host transport', () => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', autoSeedIfEmpty: true, transport });
  try {
    const deliveries = transport.deliveries.length;
    const spawns = transport.spawns.length;
    engine.runDemoAction('pull', DEMO_RUN_IDS.AUTH_REFACTOR);
    engine.runDemoAction('join', DEMO_RUN_IDS.AUTH_REFACTOR);
    engine.runDemoAction('flight', DEMO_RUN_IDS.AUTH_REFACTOR);
    engine.runDemoAction('timeliness', DEMO_RUN_IDS.AUTH_REFACTOR);
    engine.runDemoAction('decision', DEMO_RUN_IDS.AUTH_REFACTOR);
    engine.runDemoAction('reset');
    assert.equal(transport.deliveries.length, deliveries);
    assert.equal(transport.spawns.length, spawns);
  } finally {
    engine.close();
  }
});
