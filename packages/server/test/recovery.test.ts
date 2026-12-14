import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BoardEngine } from '@whiteboard/engine';
import type { ProviderCapability, RunDetail } from '@whiteboard/protocol';
import type { AgentDriver, DriverTurnCompletion, DriverTurnRequest } from '../src/drivers/types.js';
import { startWhiteboardServer } from '../src/index.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

class RecoveryDriver implements AgentDriver {
  readonly client = 'codex';
  readonly requests: DriverTurnRequest[] = [];
  readonly finish: Array<() => void> = [];
  readonly cancellations: string[] = [];
  private readonly cancel: Array<(error: Error) => void> = [];
  async listModels() { return ['mock']; }
  async detectCapabilities(): Promise<ProviderCapability> {
    return { client: 'codex', displayName: 'test', available: true, defaultModel: 'mock', models: [], atStart: true, perMessage: true };
  }
  async startSession(): Promise<string> { throw new Error('recovery must resume the bound session'); }
  async sendTurn(request: DriverTurnRequest) {
    this.requests.push(request);
    const completion = new Promise<DriverTurnCompletion>((resolve, reject) => {
      this.cancel.push(reject);
      this.finish.push(() => resolve({ turnId: `turn-${this.finish.length}`, text: 'work in progress' }));
    });
    return { completion };
  }
  async cancelTurn(sessionId: string) { this.cancellations.push(sessionId); }
  async close() { this.cancel.forEach(cancel => cancel(new Error('closed'))); }
}

class FailingRecoveryDriver implements AgentDriver {
  readonly client = 'codex';
  startAttempts = 0;
  sendAttempts = 0;
  fail = true;
  private rejectTurn?: (error: Error) => void;
  constructor(private readonly failurePoint: 'spawn' | 'send') {}
  async listModels() { return ['mock']; }
  async detectCapabilities(): Promise<ProviderCapability> {
    return { client: 'codex', displayName: 'test', available: true, defaultModel: 'mock', models: [], atStart: true, perMessage: true };
  }
  async startSession(): Promise<string> {
    this.startAttempts++;
    if (this.fail && this.failurePoint === 'spawn') throw new Error('test spawn failure');
    return 'retry-session';
  }
  async sendTurn(_request: DriverTurnRequest) {
    this.sendAttempts++;
    if (this.fail && this.failurePoint === 'send') throw new Error('test send failure');
    const completion = new Promise<DriverTurnCompletion>((_resolve, reject) => { this.rejectTurn = reject; });
    return { completion };
  }
  async close() { this.rejectTurn?.(new Error('closed')); }
}

for (const failurePoint of ['spawn', 'send'] as const) {
  test(`failed ${failurePoint} remains visible without automatic retry and can be retried by the user`, async () => {
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-failed-recovery-'));
    const dbPath = path.join(cwd, 'test.sqlite');
    const driver = new FailingRecoveryDriver(failurePoint);
    const before = new BoardEngine({ dbPath, transport: null, providerCapabilities: [await driver.detectCapabilities()] });
    installLegacyPresets(before);
    const { run } = before.startRun({ title: 'failed recovery', requirement: 'test', project: cwd, presetId: 'quick-fix',
      rolesOverride: { backend: { client: 'codex', model: 'mock' } } });
    before.updateRun(run.runId, { status: 'paused' });
    if (failurePoint === 'send') {
      before.store.updateMember(run.runId, 'backend', { participantKey: 'codex:existing', materialization: 'bound',
        spawnRequestId: 'owned-session', sessionState: 'idle', currentActivity: null });
    }
    before.close();
    const server = await startWhiteboardServer({ dbPath, appDataDir: path.join(path.dirname(dbPath), 'app-data'), port: 0, autoSeed: false, drivers: [driver], discoverModelsOnStart: false });
    try {
      const revision = server.engine.getLatestChangeRevision();
      const doorbellSeq = server.engine.store.getMember(run.runId, 'backend')!.doorbellSeq;
      const first = await fetch(`${server.url}/api/runs/${run.runId}/recover`, { method: 'POST' });
      assert.equal(first.status, 200);
      const expectedMessage = `test ${failurePoint} failure`;
      let detail: RunDetail | undefined;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        detail = await (await fetch(`${server.url}/api/runs/${run.runId}`)).json() as RunDetail;
        if (detail.run.canRecover && detail.members.find(member => member.roleId === 'backend')?.statusReason?.includes(expectedMessage)) break;
        await delay(20);
      }
      assert.equal(detail!.run.canRecover, true);
      assert.ok(detail!.run.interruptedReason?.includes(expectedMessage));
      assert.match(detail!.members.find(member => member.roleId === 'backend')!.statusReason!, new RegExp(expectedMessage));
      assert.equal(server.engine.store.getMember(run.runId, 'backend')!.doorbellSeq, doorbellSeq);
      assert.equal(detail!.run.autonomousWakesSinceUser, 0);
      assert.ok(server.engine.store.listOutboxRecords({ runId: run.runId }).some(record => record.status === 'failed'));
      const changes = server.engine.getChangesSince(revision);
      assert.ok(changes.some(change => change.delta.type === 'MemberUpdated' && change.delta.member.roleId === 'backend' && change.delta.member.statusReason?.includes(expectedMessage)));
      assert.ok(changes.some(change => change.delta.type === 'PostCreated' && change.delta.post.body.includes(expectedMessage)));
      await delay(2200);
      assert.equal(failurePoint === 'spawn' ? driver.startAttempts : driver.sendAttempts, 1);
      driver.fail = false;
      const retry = await fetch(`${server.url}/api/runs/${run.runId}/recover`, { method: 'POST' });
      assert.equal(retry.status, 200);
      const retryDeadline = Date.now() + 5000;
      while ((failurePoint === 'spawn' ? driver.startAttempts < 2 : driver.sendAttempts < 2) && Date.now() < retryDeadline) await delay(20);
      assert.equal(failurePoint === 'spawn' ? driver.startAttempts : driver.sendAttempts, 2);
      while (server.engine.store.getMember(run.runId, 'backend')!.sessionState !== 'working' && Date.now() < retryDeadline) await delay(20);
      const resumed = server.engine.store.getMember(run.runId, 'backend')!;
      assert.equal(driver.sendAttempts, failurePoint === 'spawn' ? 1 : 2);
      assert.equal(resumed.sessionState, 'working');
      assert.equal(resumed.statusReason, null);
      assert.equal(resumed.participantKey, failurePoint === 'spawn' ? 'codex:retry-session' : 'codex:existing');
    } finally {
      await server.close();
      await rm(cwd, { recursive: true, force: true });
    }
  });
}

test('restart restores owned sessions and recovery wakes only the stage owner', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-recovery-'));
  const dbPath = path.join(cwd, 'test.sqlite');
  const driver = new RecoveryDriver();
  const options = { dbPath, platform: 'linux' as const, providerCapabilities: [await driver.detectCapabilities()] };
  const before = new BoardEngine({ ...options, transport: null });
  installLegacyPresets(before);
  const { run } = before.startRun({ title: 'recovery', requirement: 'resume work', project: cwd, presetId: 'quick-fix',
    rolesOverride: { backend: { client: 'codex', model: 'mock' }, reviewer: { client: 'codex', model: 'mock' } } });
  before.store.updateRun(run.runId, { status: 'paused', autonomousWakesSinceUser: 3 });
  before.store.updateMember(run.runId, 'backend', { participantKey: 'codex:owned', materialization: 'bound',
    spawnRequestId: 'host-spawn', sessionState: 'working', currentActivity: 'old activity' });
  before.store.updateMember(run.runId, 'reviewer', { participantKey: 'codex:external', materialization: 'bound',
    spawnRequestId: null, sessionState: 'working', currentActivity: 'external activity' });
  const clean = before.startRun({ title: 'normal idle', requirement: 'no interruption', project: cwd, presetId: 'quick-fix' }).run;
  before.store.db.prepare('DELETE FROM board_doorbell_outbox WHERE run_id = ?').run(clean.runId);
  const empty = before.startRun({ title: 'empty', requirement: 'seed', project: cwd, presetId: 'quick-fix' }).run;
  before.store.updateRun(empty.runId, { status: 'paused' });
  before.store.db.prepare('DELETE FROM board_posts WHERE run_id = ?').run(empty.runId);
  const automatic = before.startRun({ title: 'automatic', requirement: 'resume', project: cwd, presetId: 'quick-fix',
    rolesOverride: { backend: { client: 'codex', model: 'mock' } } }).run;
  before.store.db.prepare('DELETE FROM board_doorbell_outbox WHERE run_id = ?').run(automatic.runId);
  before.store.updateMember(automatic.runId, 'backend', { participantKey: 'codex:auto', materialization: 'bound',
    spawnRequestId: 'host-auto', sessionState: 'working', currentActivity: 'interrupted activity' });
  before.close();

  const server = await startWhiteboardServer({ dbPath, appDataDir: path.join(path.dirname(dbPath), 'app-data'), port: 0, autoSeed: false, drivers: [driver], discoverModelsOnStart: false });
  const { engine, url } = server;
  try {
    const cleanPosts = engine.store.listPosts(clean.runId).length;
    const refused = await fetch(`${url}/api/runs/${clean.runId}/recover`, { method: 'POST' });
    assert.ok(refused.status >= 400 && refused.status < 500);
    assert.equal(engine.store.listPosts(clean.runId).length, cleanPosts);
    const emptyResponse = await fetch(`${url}/api/runs/${empty.runId}/recover`, { method: 'POST' });
    assert.ok(emptyResponse.status >= 400 && emptyResponse.status < 500);
    assert.deepEqual(engine.store.listPosts(empty.runId), []);
    const owned = engine.store.getMember(run.runId, 'backend')!;
    const external = engine.store.getMember(run.runId, 'reviewer')!;
    assert.equal(owned.sessionState, 'idle');
    assert.equal(owned.currentActivity, null);
    assert.ok(owned.statusReason);
    assert.equal(external.sessionState, 'working');
    assert.equal(external.currentActivity, 'external activity');
    const autoMember = engine.store.getMember(automatic.runId, 'backend')!;
    assert.equal(autoMember.sessionState, 'idle');
    assert.equal(autoMember.currentActivity, null);
    assert.ok(autoMember.statusReason);
    engine.post({ runId: automatic.runId, text: '@backend continue' });
    let deadline = Date.now() + 5000;
    while (!driver.requests.length && Date.now() < deadline) await delay(10);
    assert.deepEqual(driver.requests.map(request => request.sessionId), ['auto']);
    deadline = Date.now() + 5000;
    while (engine.store.getMember(automatic.runId, 'backend')!.sessionState !== 'working' && Date.now() < deadline) await delay(10);
    assert.equal(engine.store.getMember(automatic.runId, 'backend')!.sessionState, 'working');
    driver.finish[0]();
    deadline = Date.now() + 5000;
    while (engine.store.getMember(automatic.runId, 'backend')!.sessionState !== 'idle' && Date.now() < deadline) await delay(10);
    const retry = await fetch(`${url}/api/runs/${automatic.runId}/members/backend/retry`, { method: 'POST' });
    assert.equal(retry.status, 200);
    deadline = Date.now() + 5000;
    while (driver.requests.length < 2 && Date.now() < deadline) await delay(10);
    assert.deepEqual(driver.requests.map(request => request.sessionId), ['auto', 'auto']);

    engine.store.updateMember(run.runId, 'reviewer', { sessionState: 'idle' });
    const response = await fetch(`${url}/api/runs/${run.runId}/recover`, { method: 'POST' });
    assert.equal(response.status, 200);
    const result = await response.json() as { run: { status: string; autonomousWakesSinceUser: number };
      resetMembers: string[]; wokenRoleIds: string[] };
    assert.equal(result.run.status, 'running');
    assert.equal(result.run.autonomousWakesSinceUser, 0);
    assert.deepEqual(result.wokenRoleIds, ['backend']);
    assert.ok(result.resetMembers.includes('backend'));
    assert.ok(!result.resetMembers.includes('reviewer'));
    assert.ok(engine.store.listPosts(run.runId).some(post => post.authorRole === 'system' && post.body.includes('backend')));
    deadline = Date.now() + 5000;
    while (driver.requests.length < 3 && Date.now() < deadline) await delay(10);
    assert.deepEqual(driver.requests.map(request => request.sessionId), ['auto', 'auto', 'owned']);
  } finally {
    await server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('stopping a hosted turn does not allow recovery until its cancellation settles', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-stop-recovery-'));
  const dbPath = path.join(cwd, 'test.sqlite');
  const driver = new RecoveryDriver();
  const before = new BoardEngine({ dbPath, transport: null, providerCapabilities: [await driver.detectCapabilities()] });
  installLegacyPresets(before);
  const { run } = before.startRun({ title: 'stop recovery', requirement: 'test', project: cwd, presetId: 'quick-fix',
    rolesOverride: { backend: { client: 'codex', model: 'mock' } } });
  before.store.db.prepare('DELETE FROM board_doorbell_outbox WHERE run_id = ?').run(run.runId);
  before.store.updateMember(run.runId, 'backend', { participantKey: 'codex:stopping', materialization: 'bound',
    spawnRequestId: 'host-stopping', sessionState: 'idle', currentActivity: null });
  before.close();
  const server = await startWhiteboardServer({ dbPath, appDataDir: path.join(path.dirname(dbPath), 'app-data'), port: 0, autoSeed: false, drivers: [driver], discoverModelsOnStart: false });
  const observer = new BoardEngine({ dbPath, transport: null, autoSeedIfEmpty: false });
  try {
    server.engine.post({ runId: run.runId, text: '@backend work' });
    let deadline = Date.now() + 5000;
    while ((driver.requests.length < 1 || server.engine.store.getMember(run.runId, 'backend')!.sessionState !== 'working') && Date.now() < deadline) await delay(10);
    assert.equal(driver.requests.length, 1);
    assert.equal(server.engine.store.getMember(run.runId, 'backend')!.sessionState, 'working');
    const stopped = await fetch(`${server.url}/api/runs/${run.runId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'paused' }),
    });
    assert.equal(stopped.status, 200);
    assert.deepEqual(driver.cancellations, ['stopping']);
    const during = await (await fetch(`${server.url}/api/runs/${run.runId}`)).json() as { run: { status: string; canRecover: boolean } };
    assert.equal(during.run.status, 'paused');
    assert.equal(during.run.canRecover, false);
    const postCount = server.engine.store.listPosts(run.runId).length;
    const refused = await fetch(`${server.url}/api/runs/${run.runId}/recover`, { method: 'POST' });
    assert.ok(refused.status >= 400 && refused.status < 500);
    assert.equal(server.engine.store.listPosts(run.runId).length, postCount);
    assert.equal(driver.requests.length, 1);
    assert.equal(server.engine.store.getMember(run.runId, 'backend')!.sessionState, 'idle');
    const revision = observer.getLatestChangeRevision();

    driver.finish[0]();
    deadline = Date.now() + 5000;
    while (!observer.getChangesSince(revision).some(change => change.delta.type === 'RunUpdated' && change.runId === run.runId) && Date.now() < deadline) await delay(10);
    assert.ok(observer.getChangesSince(revision).some(change => change.delta.type === 'RunUpdated' && change.runId === run.runId));
    assert.equal(server.engine.getRunDetail(run.runId)!.run.canRecover, true);
    const recovered = await fetch(`${server.url}/api/runs/${run.runId}/recover`, { method: 'POST' });
    assert.equal(recovered.status, 200);
    deadline = Date.now() + 5000;
    while (driver.requests.length < 2 && Date.now() < deadline) await delay(10);
    assert.deepEqual(driver.requests.map(request => request.sessionId), ['stopping', 'stopping']);
    observer.updateRun(run.runId, { status: 'paused' });
    deadline = Date.now() + 5000;
    while (driver.cancellations.length < 2 && Date.now() < deadline) await delay(10);
    assert.deepEqual(driver.cancellations, ['stopping', 'stopping']);
  } finally {
    observer.close();
    await server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('pause HTTP response waits for cancellation and reports termination failures', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-stop-http-'));
  const dbPath = path.join(cwd, 'test.sqlite');
  const driver = new RecoveryDriver();
  let rejectCancel!: (error: Error) => void;
  const cancellation = new Promise<void>((_resolve, reject) => { rejectCancel = reject; });
  driver.cancelTurn = async (sessionId: string) => {
    driver.cancellations.push(sessionId);
    await cancellation;
  };
  const before = new BoardEngine({ dbPath, transport: null, providerCapabilities: [await driver.detectCapabilities()] });
  installLegacyPresets(before);
  const { run } = before.startRun({ title: 'pause HTTP', requirement: 'test', project: cwd, presetId: 'quick-fix',
    rolesOverride: { backend: { client: 'codex', model: 'mock' } } });
  before.store.db.prepare('DELETE FROM board_doorbell_outbox WHERE run_id = ?').run(run.runId);
  before.store.updateMember(run.runId, 'backend', { participantKey: 'codex:stopping', materialization: 'bound',
    spawnRequestId: 'host-stopping', sessionState: 'idle', currentActivity: null });
  before.close();
  const server = await startWhiteboardServer({ dbPath, appDataDir: path.join(cwd, 'app-data'), port: 0, autoSeed: false, drivers: [driver], discoverModelsOnStart: false });
  try {
    server.engine.post({ runId: run.runId, text: '@backend work' });
    const deadline = Date.now() + 5000;
    while ((driver.requests.length < 1 || server.engine.store.getMember(run.runId, 'backend')!.sessionState !== 'working') && Date.now() < deadline) await delay(10);
    assert.equal(driver.requests.length, 1);
    const responsePromise = fetch(`${server.url}/api/runs/${run.runId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'paused' }),
    });
    let returned = false;
    void responsePromise.then(() => { returned = true; });
    while (!driver.cancellations.length && Date.now() < deadline) await delay(10);
    assert.deepEqual(driver.cancellations, ['stopping']);
    // The RPC stream may have ended while descendants are still being stopped.
    driver.finish[0]();
    await delay(30);
    assert.equal(returned, false);
    assert.equal(server.engine.getRunDetail(run.runId)!.run.canRecover, false);
    rejectCancel(new Error('process termination failed'));
    const response = await responsePromise;
    assert.equal(response.status, 500);
    const body = await response.json() as { message: string };
    assert.match(body.message, /process termination failed/);
    assert.equal(server.engine.store.getRun(run.runId)!.status, 'paused');
  } finally {
    await server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('expired lease refreshes paused recovery through HTTP SSE without another mutation', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-lease-sse-'));
  const dbPath = path.join(cwd, 'test.sqlite');
  const before = new BoardEngine({ dbPath, transport: null });
  installLegacyPresets(before);
  const { run } = before.startRun({ title: 'lease SSE', requirement: 'test', project: cwd, presetId: 'quick-fix',
    bindCallerAs: 'backend' }, { participantKey: 'codex:lease' });
  before.updateRun(run.runId, { status: 'paused' });
  before.close();
  const driver = new RecoveryDriver();
  const server = await startWhiteboardServer({ dbPath, appDataDir: path.join(path.dirname(dbPath), 'app-data'), port: 0, autoSeed: false, drivers: [driver], discoverModelsOnStart: false });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const now = Date.now();
    const leaseUntil = now + 3000;
    const record = server.engine.store.enqueueOutbox({ runId: run.runId, roleId: 'backend', targetSeq: 1,
      kind: 'manual_retry', payloadText: '', nowMs: now });
    assert.ok(server.engine.store.leaseOutboxRecord(record.eventId, leaseUntil, now));
    const initial = await (await fetch(`${server.url}/api/runs/${run.runId}`)).json() as { run: { canRecover: boolean } };
    assert.equal(initial.run.canRecover, false);
    const revision = server.engine.getLatestChangeRevision();
    const postCount = server.engine.store.listPosts(run.runId).length;
    const stream = await fetch(`${server.url}/events?since=${revision}`, { signal: controller.signal });
    assert.equal(stream.status, 200);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let event: { type: string; runId?: string; revision?: number } | undefined;
    while (!event) {
      const chunk = await reader.read();
      assert.equal(chunk.done, false);
      buffer += decoder.decode(chunk.value, { stream: true });
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame.split('\n').find(line => line.startsWith('data:'));
        if (data) {
          const candidate: { type: string; runId?: string; revision?: number } = JSON.parse(data.slice(5));
          if (candidate?.type === 'RunUpdated' && candidate.runId === run.runId) event = candidate;
        }
        end = buffer.indexOf('\n\n');
      }
    }
    assert.ok(event.revision! > revision);
    assert.ok(Date.now() >= leaseUntil);
    const after = await (await fetch(`${server.url}/api/runs/${run.runId}`)).json() as { run: { canRecover: boolean } };
    assert.equal(after.run.canRecover, true);
    assert.equal(server.engine.store.getOutboxRecord(record.eventId)!.status, 'pending');
    assert.equal(server.engine.store.listPosts(run.runId).length, postCount);
    assert.deepEqual(driver.requests, []);
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test('server reprobes stale unavailable provider on dispatch and surfaces persistent unavailability', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-provider-reprobe-'));
  const dbPath = path.join(cwd, 'test.sqlite');
  let codexReady = false;
  let probeCount = 0;
  let startedSessions = 0;
  const finishTurns: Array<() => void> = [];
  const driver: AgentDriver = {
    client: 'codex',
    async listModels() { return ['mock']; },
    async detectCapabilities(): Promise<ProviderCapability> {
      probeCount++;
      return {
        client: 'codex',
        displayName: 'Codex',
        available: codexReady,
        ...(codexReady ? {} : { availabilityReason: 'Codex Windows sandbox unavailable: updateRequired' }),
        defaultModel: 'mock',
        models: [{ id: 'mock', label: 'Mock', client: 'codex', isDefault: true }],
        atStart: true,
        perMessage: true,
      };
    },
    async startSession() {
      startedSessions++;
      return `reprobed-${startedSessions}`;
    },
    async sendTurn() {
      const completion = new Promise<DriverTurnCompletion>(resolve => {
        finishTurns.push(() => resolve({ turnId: `turn-${startedSessions}`, text: 'done' }));
      });
      return { completion };
    },
    async close() { finishTurns.forEach(fn => fn()); },
  };
  const server = await startWhiteboardServer({
    dbPath,
    appDataDir: path.join(cwd, 'app-data'),
    port: 0,
    autoSeed: false,
    drivers: [driver],
    discoverModelsOnStart: true,
  });
  try {
    installLegacyPresets(server.engine);
    let deadline = Date.now() + 5000;
    while (server.engine.listModels({ client: 'codex' }).providers[0]?.available !== false && Date.now() < deadline) {
      await delay(15);
    }
    assert.equal(server.engine.listModels({ client: 'codex' }).providers[0]?.available, false);
    const initialProbes = probeCount;

    // 1. Dispatch while Codex is still unavailable -> reprobes, reports visible error and system post
    const failedRun = server.engine.startRun({
      title: 'still unavailable',
      requirement: 'test unavailable notice',
      project: cwd,
      presetId: 'quick-fix',
      rolesOverride: { backend: { client: 'codex', model: 'mock' } },
    }).run;
    deadline = Date.now() + 5000;
    while (!server.engine.store.getMember(failedRun.runId, 'backend')?.statusReason && Date.now() < deadline) {
      await delay(15);
    }
    assert.ok(probeCount > initialProbes, 'dispatch must reprobe stale unavailable provider');
    assert.match(server.engine.store.getMember(failedRun.runId, 'backend')!.statusReason!, /updateRequired/);
    assert.ok(server.engine.store.listPosts(failedRun.runId).some(p => p.authorRole === 'system' && p.body.includes('updateRequired')));
    const failedDetail = await (await fetch(`${server.url}/api/runs/${failedRun.runId}`)).json() as RunDetail;
    assert.equal(failedDetail.run.canRecover, true);
    assert.equal(startedSessions, 0);

    // 2. Once Codex becomes ready, a new dispatch (or retry) auto-reprobes, clears availabilityReason, and spawns cleanly
    codexReady = true;
    const recoveredRun = server.engine.startRun({
      title: 'auto recovered',
      requirement: 'test auto recovery',
      project: cwd,
      presetId: 'quick-fix',
      rolesOverride: { backend: { client: 'codex', model: 'mock' } },
    }).run;
    deadline = Date.now() + 5000;
    while (startedSessions < 2 && Date.now() < deadline) {
      await delay(15);
    }
    assert.equal(startedSessions, 2, 'reprobe success must wake both the new run and the pending earlier run');
    const codexProvider = server.engine.listModels({ client: 'codex' }).providers[0]!;
    assert.equal(codexProvider.available, true);
    assert.equal(codexProvider.availabilityReason, undefined);
    assert.equal(server.engine.store.getMember(recoveredRun.runId, 'backend')!.statusReason, null);
    assert.equal(server.engine.store.getMember(failedRun.runId, 'backend')!.statusReason, null);
  } finally {
    await server.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
