import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BoardEngine } from '../src/index.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

test('expired persisted lease wakes other processes once even when the run is paused', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'whiteboard-lease-notification-'));
  const dbPath = path.join(dir, 'board.sqlite');
  let now = 1000;
  const initial = new BoardEngine({ dbPath, now: () => now, transport: null });
  installLegacyPresets(initial);
  const { run } = initial.startRun({ title: 'paused', requirement: 'lease', presetId: 'quick-fix',
    bindCallerAs: 'backend' }, { participantKey: 'codex:external' });
  initial.post({ runId: run.runId, text: 'persisted trigger', asRoleId: 'reviewer', mentions: [] });
  initial.store.updateRun(run.runId, { status: 'paused' });
  initial.store.enqueueOutbox({ eventId: 'expired-lease', runId: run.runId, roleId: 'backend', targetSeq: 2,
    kind: 'doorbell', payloadText: '', nowMs: now });
  initial.store.leaseOutboxRecord('expired-lease', 2000, now);
  initial.close();

  let deliveries = 0;
  const engine = new BoardEngine({ dbPath, now: () => now, transport: {
    spawnSession() { throw new Error('paused run must not spawn'); },
    enqueueDoorbell() { deliveries++; },
  } });
  try {
    const watermark = engine.getLatestChangeRevision();
    now = 2001;
    engine.doorbell.recover();
    assert.equal(engine.store.getOutboxRecord('expired-lease')!.status, 'pending');
    assert.equal(deliveries, 0);
    const changes = engine.getChangesSince(watermark);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].delta.type, 'RunUpdated');
    const reader = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { DatabaseSync } from 'node:sqlite';
      const db = new DatabaseSync(process.argv[1], { readOnly: true });
      const rows = db.prepare('SELECT delta_json FROM board_changes WHERE revision > ? ORDER BY revision').all(Number(process.argv[2]));
      process.stdout.write(JSON.stringify(rows.map(row => JSON.parse(row.delta_json).type)));
      db.close();
    `, dbPath, String(watermark)], { encoding: 'utf8' });
    assert.equal(reader.status, 0, reader.stderr);
    assert.deepEqual(JSON.parse(reader.stdout), ['RunUpdated']);
    const revision = engine.getLatestChangeRevision();
    engine.doorbell.recover();
    assert.equal(engine.getLatestChangeRevision(), revision);
  } finally { engine.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('lease acquisition and failed delivery publish refreshes', async () => {
  let rejectDelivery!: (error: Error) => void;
  const engine = new BoardEngine({ now: () => 1000, transport: {
    spawnSession() { throw new Error('unexpected spawn'); },
    enqueueDoorbell() { return new Promise<void>((_resolve, reject) => { rejectDelivery = reject; }); },
  } });
  installLegacyPresets(engine);
  try {
    const { run } = engine.startRun({ title: 'claim', requirement: 'lease', presetId: 'quick-fix',
      bindCallerAs: 'backend' }, { participantKey: 'codex:bound' });
    engine.post({ runId: run.runId, text: 'persisted trigger', asRoleId: 'reviewer', mentions: [] });
    engine.store.enqueueOutbox({ eventId: 'claim-lease', runId: run.runId, roleId: 'backend', targetSeq: 2,
      kind: 'doorbell', payloadText: '', nowMs: 1000 });
    const writeCount = () => engine.store.db.prepare('SELECT total_changes() AS n').get()!.n;
    const beforeIdle = writeCount();
    engine.doorbell.recover(run.runId, 'backend');
    assert.equal(writeCount(), beforeIdle, 'polling an unverified session must not write temporary leases');
    const beforeClaim = engine.getLatestChangeRevision();
    engine.observeSession({ participantKey: 'codex:bound', client: 'codex', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
    assert.equal(engine.store.getOutboxRecord('claim-lease')!.status, 'leased');
    assert.ok(engine.getChangesSince(beforeClaim).some(change => change.delta.type === 'RunUpdated'));
    const beforeFailure = engine.getLatestChangeRevision();
    rejectDelivery(new Error('delivery failed'));
    await engine.doorbell.drain();
    assert.equal(engine.store.getOutboxRecord('claim-lease')!.status, 'pending');
    assert.ok(engine.getChangesSince(beforeFailure).some(change => change.delta.type === 'RunUpdated'));
  } finally { engine.close(); }
});
