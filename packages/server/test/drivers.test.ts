import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BoardEngine } from '@whiteboard/engine';
import { DEFAULT_PROVIDER_CAPABILITIES, type ClientKind, type ProviderCapability } from '@whiteboard/protocol';
import { HostAgentTransport } from '../src/drivers/host-transport.js';
import { claimInboxAttachments, storeUpload } from '../src/attachments.js';
import { WorkspaceBoardMirror } from '../src/drivers/mirror.js';
import { parseAgentTurnOutput } from '../src/drivers/receipt.js';
import type { AgentDriver, DriverSessionRequest, DriverTurnCompletion, DriverTurnRequest } from '../src/drivers/types.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

function output(body: string, receipt: object) {
  return [body, '```whiteboard-receipt', JSON.stringify(receipt), '```'].join('\n');
}

test('only a valid trailing receipt controls the turn', () => {
  const body = '解释\n```js\nlet i = 2;\n```';
  const parsed = parseAgentTurnOutput(output(body, { action: 'post', statusTag: 'done', mentions: ['@reviewer'] }).replaceAll('\n', '\r\n'));
  assert.equal(parsed.body, body.replaceAll('\n', '\r\n'));
  assert.equal(parsed.receipt.action, 'post');
  assert.ok(parsed.receipt.action === 'post' && parsed.receipt.statusTag === 'done');
  const statusOnly = parseAgentTurnOutput(output('', { statusTag: 'done' }));
  assert.ok(statusOnly.body === '' && statusOnly.receipt.action === 'post' && statusOnly.receipt.statusTag === 'done');
  const decision = { action: 'ask_user', question: '选哪一个？', whyAsking: '影响格式', options: [{ id: 'a', label: 'A' }] };
  assert.deepEqual(parseAgentTurnOutput(output(body, decision)), { body, receipt: decision });
  for (const raw of [body, output(body, decision) + '\n补充', output(body, { action: 'post', kind: 'spec' }),
    output(body, { ...decision, options: [] }), output(body, decision).replace('{"action"', '{!')]) {
    assert.deepEqual(parseAgentTurnOutput(raw), { body: raw, receipt: { action: 'post', kind: 'deliverable' } });
  }
});

async function waitUntil(predicate: () => boolean | Promise<boolean>) {
  const deadline = Date.now() + 3000;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for ' + predicate);
    await delay(5);
  }
}

test('mirror follows edits, expiry, supersede chains and active decisions without advancing custody', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-mirror-'));
  const engine = new BoardEngine({ transport: null });
  installLegacyPresets(engine);
  const mirror = new WorkspaceBoardMirror(engine);
  try {
    const info = path.join(cwd, '.git', 'info');
    await mkdir(info, { recursive: true });
    await writeFile(path.join(info, 'exclude'), '# existing');
    const { run } = engine.startRun({ title: 'mirror', requirement: 'Initial requirements', project: cwd, presetId: 'quick-fix' });
    const runId = run.runId;
    const old = engine.post({ runId, text: 'obsolete body' });
    assert.ok(old.posted);
    const newer = engine.post({ runId, text: 'retracted replacement', supersedes: old.post.seq });
    assert.ok(newer.posted && engine.retract({ runId, seq: newer.post.seq }).ok);
    engine.post({ runId, text: 'short-lived marker', ttlMs: 40 });
    const decision = engine.askUser({ runId, asRoleId: 'backend', question: 'Which format?', whyAsking: 'Storage', options: [{ id: 'a', label: 'Text file' }] });
    const { file, content } = await mirror.syncRun(runId);
    assert.equal(file, path.join(cwd, '.whiteboard', 'run-' + runId + '.md'));
    assert.match(content, /#1 · @user · spec/);
    assert.match(content, /epoch 1/);
    assert.match(content, new RegExp('活跃拍板卡 #' + decision.post.seq));
    assert.match(content, /Text file/);
    assert.doesNotMatch(content, /obsolete body|retracted replacement/);
    engine.post({ runId, text: 'live mirror update' });
    await waitUntil(async () => {
      const refreshed = await readFile(file, 'utf8');
      return refreshed.includes('live mirror update') && !refreshed.includes('short-lived marker');
    });
    assert.equal(await readFile(path.join(info, 'exclude'), 'utf8'), '# existing\n.whiteboard/\n');
    assert.equal(engine.store.getMember(runId, 'backend')!.lastPulledSeq, 0);
    await assert.rejects(readFile(path.join(cwd, '.gitignore')), { code: 'ENOENT' });
  } finally { await mirror.close(); engine.close(); await rm(cwd, { recursive: true, force: true }); }
});

class MockDriver implements AgentDriver {
  readonly client: ClientKind;
  private sequence = 0;
  appliedReasoningEffort: string | null | undefined;
  readonly startedSessions: Array<{ sessionId: string; request: DriverSessionRequest }> = [];
  readonly turns: Array<{ request: DriverTurnRequest; finish: (text: string) => void; fail: (err: Error) => void }> = [];
  constructor(client: ClientKind = 'codex') { this.client = client; }
  async listModels() { return ['mock']; }
  async detectCapabilities(): Promise<ProviderCapability> {
    return { client: this.client, displayName: 'test', available: true, defaultModel: 'mock', models: [], atStart: true, perMessage: true };
  }
  async startSession(request: DriverSessionRequest) {
    const sessionId = 'thread-' + ++this.sequence;
    this.startedSessions.push({ sessionId, request });
    return sessionId;
  }
  async sendTurn(request: DriverTurnRequest) {
    const turnId = 'turn-' + this.turns.length;
    const completion = new Promise<DriverTurnCompletion>((resolve, reject) => {
      this.turns.push({ request, finish: text => resolve({ turnId, text, tokensTotal: 123 }), fail: reject });
    });
    return { completion, appliedReasoningEffort: this.appliedReasoningEffort };
  }
  async close() { this.turns.forEach(t => t.fail(new Error('closed'))); }
  readonly cancelled: string[] = [];
  readonly released: string[] = [];
  async cancelTurn(sessionId: string) { this.cancelled.push(sessionId); }
  async releaseSession(sessionId: string) { this.released.push(sessionId); }
}

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-host-'));
  const driver = new MockDriver();
  const errors: Error[] = [];
  let host: HostAgentTransport;
  let time = Date.now();
  const engine = new BoardEngine({ platform: 'linux', now: () => time, providerCapabilities: [await driver.detectCapabilities()],
    transport: { spawnSession: p => host.spawnSession(p), enqueueDoorbell: p => host.enqueueDoorbell(p) } });
  installLegacyPresets(engine);
  host = new HostAgentTransport(engine, { drivers: [driver], onError: e => errors.push(e) });
  t.after(async () => {
    engine.doorbell.close();
    await host.close();
    engine.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const start = (title: string) => engine.startRun({ title, requirement: title, project: cwd, presetId: 'quick-fix',
    rolesOverride: { backend: { client: 'codex', model: 'mock' }, reviewer: { client: 'codex', model: 'mock' } } }).run.runId;
  return { cwd, start, host, engine, driver, errors, advance: () => { time += 10_001; } };
}

test('stopping during dispatch cancels the late worker and discards its result even after resume', async t => {
  const { start, engine, driver, host } = await fixture(t);
  let accept!: () => void;
  const accepted = new Promise<void>(resolve => { accept = resolve; });
  const send = driver.sendTurn.bind(driver);
  t.mock.method(driver, 'sendTurn', async (request: DriverTurnRequest) => {
    const handle = await send(request);
    await accepted;
    return handle;
  });
  const runId = start('stop while dispatching');
  await waitUntil(() => driver.turns.length === 1);
  engine.updateRun(runId, { status: 'paused' });
  engine.updateRun(runId, { status: 'running' });
  accept();
  driver.turns[0].finish('stale worker result');
  await waitUntil(() => !host.hasActiveTurn(runId));
  assert.deepEqual(driver.cancelled, [driver.turns[0].request.sessionId]);
  assert.ok(!engine.store.listPosts(runId).some(post => post.body === 'stale worker result'));
});

test('concurrent stop callers wait for the same cancellation and observe its failure', async t => {
  const { start, engine, driver, host, errors } = await fixture(t);
  let rejectCancel!: (error: Error) => void;
  const cancel = new Promise<void>((_resolve, reject) => { rejectCancel = reject; });
  t.mock.method(driver, 'cancelTurn', async (sessionId: string) => {
    driver.cancelled.push(sessionId);
    await cancel;
  });
  const runId = start('cancel failure');
  await waitUntil(() => driver.turns.length === 1 && engine.store.getMember(runId, 'backend')?.sessionState === 'working');
  engine.updateRun(runId, { status: 'paused' });
  const first = host.stopRun(runId);
  const second = host.stopRun(runId);
  const firstResult = assert.rejects(first, /process termination failed/);
  const secondResult = assert.rejects(second, /process termination failed/);
  let settled = false;
  void first.then(() => { settled = true; }, () => { settled = true; });
  await waitUntil(() => driver.cancelled.length === 1);
  await delay(20);
  assert.equal(settled, false);
  rejectCancel(new Error('process termination failed'));
  await Promise.all([firstResult, secondResult]);
  await assert.rejects(host.stopRun(runId), /process termination failed/);
  await waitUntil(() => errors.some(error => /process termination failed/.test(error.message)));
  driver.turns[0].fail(new Error('cancelled'));
});

test('stopping while session starts releases the late unbound session without waiting for startup', async t => {
  const { start, engine, driver, host } = await fixture(t);
  let finishStart!: () => void;
  const startGate = new Promise<void>(resolve => { finishStart = resolve; });
  const originalStart = driver.startSession.bind(driver);
  t.mock.method(driver, 'startSession', async (request: DriverSessionRequest) => {
    const id = await originalStart(request);
    await startGate;
    return id;
  });
  const runId = start('stop during startup');
  await waitUntil(() => driver.startedSessions.length === 1);
  engine.updateRun(runId, { status: 'paused' });
  await host.stopRun(runId);
  assert.deepEqual(driver.released, []);
  finishStart();
  await waitUntil(() => driver.released.length === 1);
  assert.deepEqual(driver.released, [driver.startedSessions[0].sessionId]);
  assert.equal(driver.turns.length, 0);
  await waitUntil(() => !host.hasActiveTurn(runId));
});

test('host releases the lease before inference, binds before point-read, reviews a new post once, then wakes read-only reviewer', async t => {
  const { start, engine, driver, errors, advance } = await fixture(t);
  const runId = start('Implement this');
  await engine.doorbell.drain();
  const member = () => engine.store.getMember(runId, 'backend')!;
  assert.equal(member().participantKey, 'codex:thread-1');
  await waitUntil(() => member().lastPulledSeq === 1);
  assert.equal(engine.store.listOutboxRecords({ runId })[0].status, 'delivered');
  advance();
  engine.doorbell.recover();
  assert.equal(driver.turns.length, 1);
  assert.equal(driver.turns[0].request.sandboxMode, 'workspace-write');
  engine.post({ runId, text: 'new requirement during inference' });
  driver.turns[0].finish(output('original', { action: 'post', statusTag: 'done' }));
  await waitUntil(() => driver.turns.length === 2);
  const second = driver.turns[1];
  assert.equal(second.request.sessionId, driver.turns[0].request.sessionId);
  assert.match(second.request.prompt, /new requirement during inference/);
  const token = /"pullAckToken":"([^"]+)"/.exec(second.request.prompt)![1];
  assert.equal(engine.store.getRun(runId)!.stageEpoch, 1);
  second.finish(output('reviewed requirement', { action: 'post', statusTag: 'done', pullAckToken: token }));
  await waitUntil(() => driver.turns.length === 3);
  assert.equal(member().sessionState, 'idle');
  assert.equal(member().tokensTotal, 123);
  assert.equal(member().currentActivity, null);
  const post = engine.store.listPosts(runId).find(p => p.body === 'reviewed requirement')!;
  assert.equal(post.authorKey, member().participantKey);
  assert.equal(post.callId, 'host:' + runId + ':backend:turn-1');
  assert.equal(driver.turns[2].request.sandboxMode, 'read-only');
  assert.match(driver.turns[2].request.prompt, /岗位 @reviewer/);
  assert.match(driver.turns[2].request.prompt, /reviewed requirement/);
  driver.turns[2].finish(output('all good', { action: 'post', statusTag: 'approved' }));
  await waitUntil(() => engine.store.getRun(runId)!.status === 'completed');
  assert.deepEqual(errors, []);
});

test('subsequent wake sends only unread relevant posts and point-reads exactly those posts', async t => {
  const { start, engine, driver, errors } = await fixture(t);
  const runId = start('original user requirement');
  await waitUntil(() => engine.store.getMember(runId, 'backend')!.lastPulledSeq === 1);
  const first = driver.turns[0];
  assert.match(first.request.prompt, /岗位 @backend/);
  assert.match(first.request.prompt, /original user requirement/);

  const unrelated = engine.post({ runId, asRoleId: 'reviewer', text: 'unrelated peer note', kind: 'note' });
  const alreadyRead = engine.post({ runId, text: 'already point-read user note' });
  const mentioned = engine.post({ runId, asRoleId: 'reviewer', text: '@backend targeted update', kind: 'note' });
  assert.ok(unrelated.posted && alreadyRead.posted && mentioned.posted);
  engine.read({ runId, asRoleId: 'backend', seqs: [alreadyRead.post.seq] });
  first.finish('first turn finished');
  await waitUntil(() => driver.turns.length === 2);
  const second = driver.turns[1];
  assert.equal(second.request.sessionId, first.request.sessionId);
  assert.match(second.request.prompt, /targeted update/);
  assert.doesNotMatch(second.request.prompt, /original user requirement|unrelated peer note|already point-read user note/);
  assert.doesNotMatch(second.request.prompt, /岗位 @backend/);
  await waitUntil(() => engine.store.getMember(runId, 'backend')!.pointPulledSeqs.includes(mentioned.post.seq));
  const member = engine.store.getMember(runId, 'backend')!;
  assert.equal(member.lastPulledSeq, 1);
  assert.deepEqual(member.pointPulledSeqs, [alreadyRead.post.seq, mentioned.post.seq]);
  assert.deepEqual(errors, []);
});

test('a second unread rejection stops the loop and preserves the pending acknowledgement', async t => {
  const { start, engine, driver, errors } = await fixture(t);
  const runId = start('Change is pending');
  await waitUntil(() => engine.store.getMember(runId, 'backend')!.lastPulledSeq === 1);
  engine.post({ runId, text: 'must review' });
  const done = output('unchanged', { action: 'post', statusTag: 'done' });
  driver.turns[0].finish(done);
  await waitUntil(() => driver.turns.length === 2);
  driver.turns[1].finish(done);
  await waitUntil(() => errors.length === 1);
  assert.match(String(errors[0]), /UNREAD_BOARD_UPDATES/);
  const member = engine.store.getMember(runId, 'backend')!;
  assert.equal(member.sessionState, 'idle');
  assert.match(member.statusReason ?? '', /UNREAD_BOARD_UPDATES/);
  assert.ok(member.pendingPullAckToken);
  assert.equal(engine.store.getRun(runId)!.stageEpoch, 1);
  assert.equal(driver.turns.length, 2);
});

test('a post edited between prompt dispatch and spawn acknowledgement stays unread at its new revision', async t => {
  const { start, engine, driver } = await fixture(t);
  const send = driver.sendTurn.bind(driver);
  let runId: string;
  driver.sendTurn = async request => {
    if (!driver.turns.length) {
      assert.match(request.prompt, /first wording/);
      assert.ok(engine.edit({ runId, seq: 2, text: 'replacement wording' }).ok);
    }
    return send(request);
  };
  runId = start('Snapshot custody');
  engine.post({ runId, text: 'first wording' });
  await engine.doorbell.drain();
  await waitUntil(() => engine.store.getMember(runId, 'backend')!.lastPulledSeq === 1);
  driver.turns[0].finish(output('read initial prompt', { action: 'post', statusTag: 'done' }));
  await waitUntil(() => driver.turns.length === 2);
  assert.match(driver.turns[1].request.prompt, /replacement wording/);
  assert.doesNotMatch(driver.turns[1].request.prompt, /first wording/);
});

test('parallel native threads returning out of order keep their board identities and ask_user cards', async t => {
  const { start, engine, driver, errors } = await fixture(t);
  const a = start('Project A');
  const b = start('Project B');
  await engine.doorbell.drain();
  const [first, second] = [a, b].map(id => {
    const key = engine.store.getMember(id, 'backend')!.participantKey;
    return driver.turns.find(turn => 'codex:' + turn.request.sessionId === key)!;
  });
  second.finish(output('B context', { action: 'ask_user', question: 'B choice?', whyAsking: 'B reason', options: [{ id: 'b', label: 'B' }] }));
  first.finish('A only');
  await waitUntil(() => [a, b].every(id => engine.store.getMember(id, 'backend')!.sessionState === 'idle'));
  assert.equal(engine.getRunDetail(b)!.activeDecisions[0].spec.whyAsking, 'B context\n\nB reason');
  const post = engine.store.listPosts(a).at(-1)!;
  assert.equal(post.body, 'A only');
  assert.equal(post.authorKey, 'codex:' + first.request.sessionId);
  engine.post({ runId: a, text: 'follow up' });
  await engine.doorbell.drain();
  assert.equal(driver.turns.at(-1)!.request.sessionId, first.request.sessionId);
  assert.match(driver.turns.at(-1)!.request.prompt, /follow up/);
  assert.deepEqual(errors, []);
});


test('a receipt without prose can finish a turn or ask a question', async t => {
  const { start, engine, driver, errors } = await fixture(t);
  const runId = start('pure receipt');
  await waitUntil(() => driver.turns.length === 1);
  driver.turns[0].finish(output('', { action: 'post', statusTag: 'done' }));
  await waitUntil(() => driver.turns.length === 2);
  assert.ok(engine.store.listPosts(runId).some(post => post.statusTag === 'done'));
  driver.turns[1].finish(output('', { action: 'ask_user', question: 'Which?', whyAsking: 'Choice', options: [{ id: 'a', label: 'A' }] }));
  await waitUntil(() => engine.getRunDetail(runId)!.activeDecisions.length === 1);
  assert.deepEqual(errors, []);
});

test('a blank completion records a visible failure and releases the member for retry', async t => {
  const { start, engine, driver, errors } = await fixture(t);
  const runId = start('blank response');
  await waitUntil(() => driver.turns.length === 1);
  driver.turns[0].finish('  \n');
  await waitUntil(() => errors.length === 1);
  const member = engine.store.getMember(runId, 'backend')!;
  assert.equal(member.sessionState, 'idle');
  assert.match(member.statusReason ?? '', /empty/i);
  assert.ok(engine.store.listPosts(runId).some(post => post.authorKey === 'system' && /empty/i.test(post.body)));
});


test('host delivers only new attachments, records summary and the applied effort', async t => {
  const { cwd, engine, driver, errors } = await fixture(t);
  const runId = 'run_123456789abc';
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const uploaded = await storeUpload(cwd, '_inbox', 'image', 'initial.png', 'image/png', png);
  const [initial] = await claimInboxAttachments(cwd, runId, [uploaded]);
  driver.appliedReasoningEffort = 'high';
  engine.startRun({ title: 'attachment test', requirement: 'Look at this', project: cwd, presetId: 'quick-fix', attachments: [initial],
    rolesOverride: { backend: { client: 'codex', model: 'mock', reasoningEffort: 'max' }, reviewer: { client: 'codex', model: 'mock' } } }, undefined, runId);
  await waitUntil(() => driver.turns.length === 1 && engine.store.getMember(runId, 'backend')?.sessionState === 'working');
  const first = driver.turns[0];
  assert.equal(first.request.reasoningEffort, 'max');
  assert.equal(engine.store.getMember(runId, 'backend')!.appliedReasoningEffort, 'high');
  assert.deepEqual(first.request.attachments, [{ kind: 'image', name: 'initial.png', path: path.join(cwd, initial.relPath!), mimeType: 'image/png', data: png.toString('base64') }]);
  first.finish(output('Full technical details', { action: 'post', kind: 'note', summary: 'Short summary' }));
  await waitUntil(() => engine.store.getMember(runId, 'backend')?.sessionState === 'idle');
  assert.equal(engine.store.listPosts(runId).find(post => post.body === 'Full technical details')?.summary, 'Short summary');

  engine.post({ runId, text: 'continue working' });
  await engine.doorbell.drain();
  await waitUntil(() => driver.turns.length === 2);
  assert.deepEqual(driver.turns[1].request.attachments, []);
  const newer = await storeUpload(cwd, runId, 'image', 'new.png', 'image/png', png);
  engine.post({ runId, text: 'new image while working', attachments: [newer] });
  driver.turns[1].finish(output('done', { action: 'post', statusTag: 'done' }));
  await waitUntil(() => driver.turns.length === 3);
  const retry = driver.turns[2];
  assert.deepEqual(retry.request.attachments?.map(item => item.name), ['new.png']);
  assert.equal(retry.request.attachments?.[0].data, png.toString('base64'));
  const token = /"pullAckToken":"([^"]+)"/.exec(retry.request.prompt)![1];
  retry.finish(output('Reviewed', { action: 'post', statusTag: 'done', summary: 'Reviewed new image', pullAckToken: token }));
  await waitUntil(() => engine.store.listPosts(runId).some(post => post.body === 'Reviewed'));
  assert.equal(engine.store.listPosts(runId).find(post => post.body === 'Reviewed')?.summary, 'Reviewed new image');
  assert.deepEqual(errors, []);
});

test('editing a post while delivery is being acknowledged redelivers its latest revision after a normal note', async t => {
  const { start, engine, driver, errors } = await fixture(t);
  const send = driver.sendTurn.bind(driver);
  let runId: string;
  driver.sendTurn = async request => {
    if (!driver.turns.length) {
      assert.match(request.prompt, /before editing/);
      assert.ok(engine.edit({ runId, seq: 2, text: 'after editing' }).ok);
    }
    return send(request);
  };
  runId = start('edit redelivery');
  const post = engine.post({ runId, text: 'before editing' });
  assert.ok(post.posted);
  await waitUntil(() => driver.turns.length === 1 && engine.store.getMember(runId, 'backend')?.sessionState === 'working');
  driver.turns[0].finish(output('ordinary note', { action: 'post', kind: 'note' }));
  await waitUntil(() => driver.turns.length === 2);
  assert.match(driver.turns[1].request.prompt, /after editing/);
  assert.doesNotMatch(driver.turns[1].request.prompt, /before editing/);
  assert.deepEqual(errors, []);
});

test('rehydrateIdleSessions lets a completed run wake its previously bound idle agent after restart', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-rehydrate-'));
  const dbPath = path.join(cwd, 'board.sqlite');
  t.after(async () => { await rm(cwd, { recursive: true, force: true }); });

  const driver1 = new MockDriver();
  let host1!: HostAgentTransport;
  const engine1 = new BoardEngine({
    dbPath, platform: 'linux', providerCapabilities: [await driver1.detectCapabilities()],
    transport: { spawnSession: p => host1.spawnSession(p), enqueueDoorbell: p => host1.enqueueDoorbell(p) },
  });
  installLegacyPresets(engine1);
  host1 = new HostAgentTransport(engine1, { drivers: [driver1] });
  const runId = engine1.startRun({
    title: 'Restart follow-up', requirement: 'Initial task', project: cwd, presetId: 'quick-fix',
    rolesOverride: { backend: { client: 'codex', model: 'mock' }, reviewer: { client: 'codex', model: 'mock' } },
  }).run.runId;
  await waitUntil(() => driver1.turns.length === 1 && engine1.store.getMember(runId, 'backend')?.sessionState === 'working');
  driver1.turns[0].finish(output('impl done', { action: 'post', statusTag: 'done' }));
  await waitUntil(() => driver1.turns.length === 2 && engine1.store.getMember(runId, 'reviewer')?.sessionState === 'working');
  driver1.turns[1].finish(output('approved', { action: 'post', statusTag: 'approved' }));
  await waitUntil(() => engine1.store.getRun(runId)?.status === 'completed' && engine1.store.getMember(runId, 'reviewer')?.sessionState === 'idle');
  const reviewerKey = engine1.store.getMember(runId, 'reviewer')!.participantKey!;
  engine1.doorbell.close();
  await host1.close();
  engine1.close();

  // Fresh engine + host runtime simulating a Whiteboard process restart
  const driver2 = new MockDriver();
  let host2!: HostAgentTransport;
  const errors2: Error[] = [];
  const engine2 = new BoardEngine({
    dbPath, platform: 'linux', providerCapabilities: [await driver2.detectCapabilities()],
    transport: { spawnSession: p => host2.spawnSession(p), enqueueDoorbell: p => host2.enqueueDoorbell(p) },
  });
  host2 = new HostAgentTransport(engine2, { drivers: [driver2], onError: e => errors2.push(e) });
  try {
    host2.rehydrateIdleSessions();
    assert.equal(engine2.getStandaloneSessions().length, 0);
    const followUp = engine2.post({ runId, text: '@reviewer 补充说明一下权限边界' });
    assert.equal(followUp.posted, true);
    await waitUntil(() => driver2.turns.length === 1);
    assert.equal('codex:' + driver2.turns[0].request.sessionId, reviewerKey);
    assert.match(driver2.turns[0].request.prompt, /补充说明一下权限边界/);
    driver2.turns[0].finish(output('权限说明如下', { action: 'post', kind: 'note' }));
    await waitUntil(() => engine2.store.listPosts(runId).some(p => p.body === '权限说明如下'));
    assert.deepEqual(errors2, []);
  } finally {
    engine2.doorbell.close();
    await host2.close();
    engine2.close();
  }
});

test('a new post arriving during an unread review turn triggers another review when the prior pullAckToken is acknowledged', async t => {
  const { start, engine, driver, errors } = await fixture(t);
  const runId = start('Concurrent updates during review');
  await waitUntil(() => engine.store.getMember(runId, 'backend')!.lastPulledSeq === 1);

  engine.post({ runId, text: 'first concurrent update' });
  driver.turns[0].finish(output('first try', { action: 'post', statusTag: 'done' }));
  await waitUntil(() => driver.turns.length === 2);
  const token1 = /"pullAckToken":"([^"]+)"/.exec(driver.turns[1].request.prompt)![1];
  assert.match(driver.turns[1].request.prompt, /first concurrent update/);

  // A second update arrives while the agent is reviewing the first update
  engine.post({ runId, text: 'second update during review' });
  driver.turns[1].finish(output('reviewed first', { action: 'post', statusTag: 'done', pullAckToken: token1 }));
  await waitUntil(() => driver.turns.length === 3);
  const token2 = /"pullAckToken":"([^"]+)"/.exec(driver.turns[2].request.prompt)![1];
  assert.notEqual(token2, token1);
  assert.match(driver.turns[2].request.prompt, /second update during review/);
  assert.doesNotMatch(driver.turns[2].request.prompt, /first concurrent update/);

  driver.turns[2].finish(output('', { action: 'post', statusTag: 'done', reuseBody: true, pullAckToken: token2 }));
  await waitUntil(() => engine.store.listPosts(runId).some(p => p.body === 'reviewed first' && p.statusTag === 'done'));
  assert.deepEqual(errors, []);
});

test('Swarm initial prompts instruct coordinator to triage/veto review feedback and instruct reviewer to report only to coordinator', async t => {
  const { cwd, engine, driver, errors } = await fixture(t);
  engine.startRun({
    title: 'Swarm review triage prompts',
    requirement: 'Verify coordinator audit gate',
    project: cwd,
    presetId: 'swarm-auto',
    rolesOverride: {
      'tech-lead': { client: 'codex', model: 'mock' },
      backend: { client: 'codex', model: 'mock' },
      reviewer: { client: 'codex', model: 'mock', sandboxMode: 'read-only' },
    },
  });
  await waitUntil(() => driver.turns.length === 1);
  const leadPrompt = driver.turns[0].request.prompt;
  assert.match(leadPrompt, /岗位 @tech-lead/);
  assert.match(leadPrompt, /@investigator/);
  assert.match(leadPrompt, /@advisor/);
  assert.match(leadPrompt, /@reviewer/);
  assert.match(leadPrompt, /独立审核/);
  assert.match(leadPrompt, /驳回假想边界/);
  assert.match(leadPrompt, /契约已定且写集互斥才并行/);
  assert.match(leadPrompt, /不必重挂 waitFor/);

  driver.turns[0].finish(output('@backend @reviewer 派工与审查', { action: 'post', kind: 'note', mentions: ['@backend', '@reviewer'] }));
  await waitUntil(() => driver.turns.length === 3);
  const byPrompt = (pattern: RegExp) => driver.turns.slice(1).find(turn => pattern.test(turn.request.prompt))?.request.prompt ?? '';
  const reviewerPrompt = byPrompt(/岗位 @reviewer/);
  const backendPrompt = byPrompt(/岗位 @backend/);
  assert.match(reviewerPrompt, /审查\/测试只报主导人/);
  assert.match(reviewerPrompt, /主导人 @tech-lead/);
  assert.match(reviewerPrompt, /阻断项/);
  assert.match(reviewerPrompt, /非阻断备注/);
  assert.match(backendPrompt, /跨端契约假设/);
  assert.match(backendPrompt, /简短 note 同步联调方/);
  assert.deepEqual(errors, []);
});

test('explicit no_op in an unread review ends the turn, records usage and preserves the private acknowledgement', async t => {
  const { start, engine, driver, errors } = await fixture(t);
  const runId = start('quiet review');
  const member = () => engine.store.getMember(runId, 'backend')!;
  await waitUntil(() => member().lastPulledSeq === 1);
  engine.post({ runId, text: 'new instruction' });
  driver.turns[0].finish(output('first draft', { action: 'post', statusTag: 'done' }));
  await waitUntil(() => driver.turns.length === 2);
  const token = member().pendingPullAckToken;
  assert.ok(token);
  driver.turns[1].finish(output('', { action: 'no_op' }));
  await waitUntil(() => member().tokensTotal === 123 && member().sessionState === 'idle');
  assert.equal(member().pendingPullAckToken, token);
  assert.equal(engine.store.listPosts(runId).length, 2);
  assert.equal(driver.turns.length, 2);
  assert.deepEqual(errors, []);
});

test('point-read between claim and send silently retires the batch without a driver turn or a budget charge', async t => {
  const { start, host, engine, driver, errors } = await fixture(t);
  const runId = start('dispatch race');
  const member = () => engine.store.getMember(runId, 'backend')!;
  await waitUntil(() => member().lastPulledSeq === 1);
  const update = engine.post({ runId, asRoleId: 'reviewer', mentions: ['backend'], text: 'withdrawn reason' });
  assert.ok(update.posted);
  const original = host.mirror.syncRun.bind(host.mirror);
  let interleaved = false;
  host.mirror.syncRun = async id => {
    const snapshot = await original(id);
    if (!interleaved && engine.store.listOutboxRecords({ runId, status: 'leased' }).some(r => r.targetSeq === update.post.seq)) {
      interleaved = true;
      engine.read({ runId, asRoleId: 'backend', seqs: [update.post.seq] });
    }
    return snapshot;
  };
  const watermark = engine.getLatestChangeRevision();
  driver.turns[0].finish(output('', { action: 'no_op' }));
  await waitUntil(() => interleaved);
  await engine.doorbell.drain();
  assert.equal(driver.turns.length, 1);
  assert.equal(engine.store.getRun(runId)!.autonomousWakesSinceUser, 0);
  assert.equal(engine.getChangesSince(watermark).filter(d => d.delta.type === 'DoorbellFired').length, 0);
  assert.equal(engine.store.listOutboxRecords({runId}).at(-1)!.status, 'delivered');
  assert.deepEqual(errors, []);
});

test('a Pipeline handoff wakes the next stage without sending the expired transition post', async t => {
  const { start, engine, driver, errors } = await fixture(t);
  const runId = start('Review the staged work');
  await waitUntil(() => engine.store.getMember(runId, 'backend')!.lastPulledSeq === 1);
  const transition = engine.post({ runId, asRoleId: 'backend', text: 'private-to-old-stage marker',
    expireAfterCurrentStage: true, statusTag: 'done', expectedStageEpoch: 1, callId: 'stage-handoff' });
  assert.ok(transition.posted && transition.stageAdvanced?.toStageId === 'review');
  await waitUntil(() => driver.turns.length === 2);
  assert.match(driver.turns[1].request.prompt, /@reviewer/);
  assert.doesNotMatch(driver.turns[1].request.prompt, /private-to-old-stage marker/);
  await waitUntil(() => engine.store.getMember(runId, 'reviewer')!.lastPulledSeq === 1);
  assert.deepEqual(engine.store.getMember(runId, 'reviewer')!.pointPulledSeqs, []);

  driver.turns[0].finish(output('', { action: 'no_op' }));
  await waitUntil(() => engine.store.getMember(runId, 'backend')!.sessionState === 'idle');
  const rollback = engine.post({ runId, asRoleId: 'reviewer', text: 'expired-rework-marker',
    expireAfterCurrentStage: true, statusTag: 'changes-requested', expectedStageEpoch: 2, callId: 'stage-rollback' });
  assert.ok(rollback.posted && rollback.stageAdvanced?.stageEpoch === 3);
  await waitUntil(() => driver.turns.length === 3);
  assert.equal(driver.turns[2].request.sessionId, driver.turns[0].request.sessionId);
  assert.match(driver.turns[2].request.prompt, /epoch 3/);
  assert.doesNotMatch(driver.turns[2].request.prompt, /private-to-old-stage marker|expired-rework-marker/);
  assert.deepEqual(errors, []);
});

test('one coordinator turn receives both wave results, including an early result with no recipients', async t => {
  const { cwd, engine, driver, errors } = await fixture(t);
  const { run: { runId } } = engine.startRun({ project: cwd, presetId: 'swarm-auto', requirement: 'Collect both reports',
    rolesOverride: { 'tech-lead': { client: 'codex', model: 'mock' }, backend: { client: 'codex', model: 'mock' },
      frontend: { client: 'codex', model: 'mock' } } });
  const member = (role: string) => engine.store.getMember(runId, role)!;
  await waitUntil(() => member('tech-lead').lastPulledSeq === 1);
  assert.match(driver.turns[0].request.prompt, /不亲自包办实现或改代码/);
  assert.match(driver.turns[0].request.prompt, /实现派对应工程师/);
  const leadSession = driver.turns[0].request.sessionId;
  const roles = ['backend', 'frontend'];
  driver.turns[0].finish(output('Collect results', { action: 'post', kind: 'note', mentions: roles, waitFor: roles }));
  await waitUntil(() => roles.every(role => member(role).lastPulledSeq === 2));
  const turn = (role: string) => driver.turns.find(d => 'codex:' + d.request.sessionId === member(role).participantKey)!;
  turn('backend').finish(output('early-result-marker', { action: 'post', statusTag: 'done', mentions: [], replyTo: 2 }));
  await waitUntil(() => member('backend').currentActivity === null && engine.store.getRun(runId)!.nextSeq === 4);
  assert.equal(driver.turns.filter(d => d.request.sessionId === leadSession).length, 1);
  engine.post({ runId, asRoleId: 'backend', text: 'unrelated-marker', mentions: [] });
  turn('frontend').finish(output('last-result-marker', { action: 'post', statusTag: 'approved', replyTo: 2 }));
  await waitUntil(() => driver.turns.some((d,i) => i > 0 && d.request.sessionId === leadSession));
  const leadTurns = driver.turns.filter(d => d.request.sessionId === leadSession);
  assert.equal(leadTurns.length, 2);
  assert.match(leadTurns[1].request.prompt, /early-result-marker/);
  assert.match(leadTurns[1].request.prompt, /last-result-marker/);
  assert.doesNotMatch(leadTurns[1].request.prompt, /unrelated-marker/);
  await waitUntil(() => member('tech-lead').pointPulledSeqs.includes(5));
  assert.equal(member('tech-lead').lastPulledSeq, 1);
  assert.deepEqual(member('tech-lead').pointPulledSeqs, [3, 5]);
  assert.deepEqual(errors, []);
});

test('Capability Swarm initial prompts show model and strengths without role wording, and deliver peer changes-requested + coordinator CC', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-cap-prompts-'));
  const codex = new MockDriver('codex');
  const agy = new MockDriver('antigravity');
  const errors: Error[] = [];
  let host!: HostAgentTransport;
  const engine = new BoardEngine({
    platform: 'linux',
    providerCapabilities: DEFAULT_PROVIDER_CAPABILITIES,
    transport: { spawnSession: p => host.spawnSession(p), enqueueDoorbell: p => host.enqueueDoorbell(p) },
  });
  host = new HostAgentTransport(engine, { drivers: [codex, agy], onError: e => errors.push(e) });
  t.after(async () => {
    engine.doorbell.close();
    await host.close();
    engine.close();
    await rm(cwd, { recursive: true, force: true });
  });

  // Add a custom capability card with model: null to verify '<client>默认' fallback
  engine.createRoleProfile({
    roleId: 'spark',
    kind: 'capability',
    title: 'Spark',
    responsibilities: '快速草拟与验证',
    client: 'antigravity',
    model: null,
  });

  // Start chat-first (empty requirement) so we can attach swarmPlan before neon's initial spawn
  const { run: { runId } } = engine.startRun({
    title: 'Capability prompt test',
    project: cwd,
    presetId: 'swarm-capability',
  });
  engine.store.updateRun(runId, {
    swarmPlan: {
      goal: '验证能力编排提示词',
      updatedAtMs: Date.now(),
      groups: [
        { id: 'g1', title: '后端核心实现', ownerRoleIds: ['astra'], status: 'in_progress' },
        { id: 'g2', title: '已完成调研', ownerRoleIds: ['terra'], status: 'done' },
      ],
    },
  });
  engine.post({ runId, kind: 'note', text: '请开始能力编排协作' });

  await waitUntil(() => agy.turns.length === 1);
  const neonPrompt = agy.turns[0].request.prompt;
  assert.match(neonPrompt, /成员 @neon（gemini-4-neon）：擅长 全局规划、需求拆解/);
  assert.match(neonPrompt, /主导人 @neon/);
  assert.match(neonPrompt, /团队成员按模型区分/);
  assert.match(neonPrompt, /点对点交接链/);
  assert.match(neonPrompt, /两轮返工/);
  assert.match(neonPrompt, /第三次 changes-requested 只发给主导人裁决/);
  assert.match(neonPrompt, /@astra gpt-6\.2-astra · 擅长：严谨实现与重构[^]*（可写\/待命）· 在做：后端核心实现/);
  assert.match(neonPrompt, /@spark antigravity默认 · 擅长：快速草拟与验证/);
  assert.match(neonPrompt, /@sol gpt-6\.2-sol · 擅长：细致审查与事实核查/);
  assert.match(neonPrompt, /@terra gpt-6\.1-terra · 擅长：大范围检索源码与文档/);
  assert.doesNotMatch(neonPrompt, /· 在做：已完成调研/);
  assert.doesNotMatch(neonPrompt, /岗位|@investigator|@advisor|@reviewer/);

  // Coordinator dispatches to writable astra and read-only sol
  agy.turns[0].finish(output('@astra 实现，@sol 审查并可直接 @astra 返工', { action: 'post', kind: 'note', mentions: ['@astra', '@sol'] }));
  await waitUntil(() => codex.turns.length === 2);
  const astraTurn = codex.turns.find(turn => turn.request.prompt.includes('成员 @astra'))!;
  const solTurn = codex.turns.find(turn => turn.request.prompt.includes('成员 @sol'))!;
  assert.ok(astraTurn && solTurn);
  assert.match(astraTurn.request.prompt, /成员 @astra（gpt-6\.2-astra）：擅长 严谨实现与重构/);
  assert.match(astraTurn.request.prompt, /主导人 @neon/);
  assert.match(astraTurn.request.prompt, /把 @ 当作唤醒门铃/);
  assert.match(astraTurn.request.prompt, /最多两轮/);
  assert.match(astraTurn.request.prompt, /第三次 changes-requested 只发给主导人裁决/);
  assert.match(astraTurn.request.prompt, /团队：[^\n]*@neon（gemini-4-neon）[^\n]*@astra（gpt-6\.2-astra）[^\n]*@spark（antigravity默认）/);
  assert.doesNotMatch(astraTurn.request.prompt, /你是只读成员/);
  assert.doesNotMatch(astraTurn.request.prompt, /岗位|@investigator|@advisor|@reviewer/);

  assert.match(solTurn.request.prompt, /成员 @sol（gpt-6\.2-sol）：擅长 细致审查与事实核查/);
  assert.match(solTurn.request.prompt, /主导人 @neon/);
  assert.match(solTurn.request.prompt, /你是只读成员：只做调研与审查，不改文件。/);
  assert.doesNotMatch(solTurn.request.prompt, /岗位|@investigator|@advisor|@reviewer/);

  // Stage B3: sol sends changes-requested to @astra -> both @astra and CC'd @neon receive the post
  astraTurn.finish(output('初版实现完成', { action: 'post', kind: 'note', mentions: [] }));
  await waitUntil(() => engine.store.getMember(runId, 'astra')?.sessionState === 'idle');
  solTurn.finish(output('边界条件缺失，请 @astra 修复', { action: 'post', statusTag: 'changes-requested', mentions: ['@astra'] }));

  await waitUntil(() => codex.turns.length === 3 && agy.turns.length === 2);
  assert.equal(codex.turns[2].request.sessionId, astraTurn.request.sessionId);
  assert.match(codex.turns[2].request.prompt, /边界条件缺失/);
  assert.match(agy.turns[1].request.prompt, /边界条件缺失/);
  assert.deepEqual(errors, []);
});

test('terra in capability swarm and investigator in roles swarm launch via Codex read-only sandbox', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-codex-readonly-'));
  const codex = new MockDriver('codex');
  const agy = new MockDriver('antigravity');
  const errors: Error[] = [];
  let host!: HostAgentTransport;
  const engine = new BoardEngine({
    platform: 'linux',
    providerCapabilities: DEFAULT_PROVIDER_CAPABILITIES,
    transport: { spawnSession: p => host.spawnSession(p), enqueueDoorbell: p => host.enqueueDoorbell(p) },
  });
  host = new HostAgentTransport(engine, { drivers: [codex, agy], onError: e => errors.push(e) });
  t.after(async () => {
    engine.doorbell.close();
    await host.close();
    engine.close();
    await rm(cwd, { recursive: true, force: true });
  });

  // 1) Capability swarm: @neon spawns @terra -> Codex read-only with gpt-6.1-terra
  const capRun = engine.startRun({
    title: 'Terra sandbox check',
    requirement: 'Dispatch research to terra',
    project: cwd,
    presetId: 'swarm-capability',
  }).run.runId;
  await waitUntil(() => agy.turns.length === 1);
  agy.turns[0].finish(output('@terra 请调研仓库结构', { action: 'post', kind: 'note', mentions: ['@terra'] }));
  await waitUntil(() => codex.turns.length === 1);
  const terraSession = codex.startedSessions[0];
  assert.equal(terraSession.request.sandboxMode, 'read-only');
  assert.equal(terraSession.request.model, 'gpt-6.1-terra');
  assert.equal(terraSession.request.reasoningEffort ?? null, null);
  assert.equal(codex.turns[0].request.sandboxMode, 'read-only');
  assert.equal(engine.store.getMember(capRun, 'terra')?.participantKey, `codex:${terraSession.sessionId}`);

  // 2) Roles swarm: @tech-lead spawns @investigator (gpt-6.1-terra read-only) and @advisor (gpt-6.2-astra xhigh read-only)
  const rolesRun = engine.startRun({
    title: 'Investigator & advisor sandbox check',
    requirement: 'Dispatch research to investigator and plan review to advisor',
    project: cwd,
    presetId: 'swarm-auto',
  }).run.runId;
  await waitUntil(() => agy.turns.length === 2);
  agy.turns[1].finish(output('@investigator 请摸底依赖关系，@advisor 请做方案事实核查并给建议', { action: 'post', kind: 'note', mentions: ['@investigator', '@advisor'] }));
  await waitUntil(() => codex.turns.length === 3);
  const rolesCodexTurns = codex.turns.slice(1);
  const investigatorTurn = rolesCodexTurns.find(turn => turn.request.prompt.includes('岗位 @investigator'))!;
  const advisorTurn = rolesCodexTurns.find(turn => turn.request.prompt.includes('岗位 @advisor'))!;
  assert.ok(investigatorTurn && advisorTurn);
  const investigatorSession = codex.startedSessions.find(s => s.sessionId === investigatorTurn.request.sessionId)!;
  assert.equal(investigatorSession.request.sandboxMode, 'read-only');
  assert.equal(investigatorSession.request.model, 'gpt-6.1-terra');
  assert.equal(investigatorSession.request.reasoningEffort ?? null, null);
  assert.equal(investigatorTurn.request.sandboxMode, 'read-only');
  assert.equal(engine.store.getMember(rolesRun, 'investigator')?.participantKey, `codex:${investigatorSession.sessionId}`);

  const advisorSession = codex.startedSessions.find(s => s.sessionId === advisorTurn.request.sessionId)!;
  assert.equal(advisorSession.request.sandboxMode, 'read-only');
  assert.equal(advisorSession.request.model, 'gpt-6.2-astra');
  assert.equal(advisorSession.request.reasoningEffort, 'xhigh');
  assert.equal(advisorTurn.request.sandboxMode, 'read-only');
  assert.equal(advisorTurn.request.reasoningEffort, 'xhigh');
  assert.equal(engine.store.getMember(rolesRun, 'advisor')?.participantKey, `codex:${advisorSession.sessionId}`);
  assert.equal(agy.startedSessions.length, 2, 'neither terra, investigator, nor advisor should launch via antigravity');
  assert.deepEqual(errors, []);
});
