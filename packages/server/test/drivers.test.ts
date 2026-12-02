import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { BoardEngine } from '@whiteboard/engine';
import type { ProviderCapability } from '@whiteboard/protocol';
import { HostAgentTransport } from '../src/drivers/host-transport.js';
import { WorkspaceBoardMirror } from '../src/drivers/mirror.js';
import { parseAgentTurnOutput } from '../src/drivers/receipt.js';
import type { AgentDriver, DriverTurnCompletion, DriverTurnRequest } from '../src/drivers/types.js';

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
  readonly client = 'codex';
  private sequence = 0;
  readonly turns: Array<{ request: DriverTurnRequest; finish: (text: string) => void; fail: (err: Error) => void }> = [];
  async listModels() { return ['mock']; }
  async detectCapabilities(): Promise<ProviderCapability> {
    return { client: this.client, displayName: 'test', available: true, defaultModel: 'mock', models: [], atStart: true, perMessage: true };
  }
  async startSession() { return 'thread-' + ++this.sequence; }
  async sendTurn(request: DriverTurnRequest) {
    const turnId = 'turn-' + this.turns.length;
    const completion = new Promise<DriverTurnCompletion>((resolve, reject) => {
      this.turns.push({ request, finish: text => resolve({ turnId, text, tokensTotal: 123 }), fail: reject });
    });
    return { completion };
  }
  async close() { this.turns.forEach(t => t.fail(new Error('closed'))); }
}

async function fixture(t: TestContext) {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-host-'));
  const driver = new MockDriver();
  const errors: Error[] = [];
  let host: HostAgentTransport;
  let time = Date.now();
  const engine = new BoardEngine({ platform: 'linux', now: () => time, providerCapabilities: [await driver.detectCapabilities()],
    transport: { spawnSession: p => host.spawnSession(p), enqueueDoorbell: p => host.enqueueDoorbell(p) } });
  host = new HostAgentTransport(engine, { drivers: [driver], onError: e => errors.push(e) });
  t.after(async () => {
    engine.doorbell.close();
    await host.close();
    engine.close();
    await rm(cwd, { recursive: true, force: true });
  });
  const start = (title: string) => engine.startRun({ title, requirement: title, project: cwd, presetId: 'quick-fix',
    rolesOverride: { backend: { client: 'codex', model: 'mock' }, reviewer: { client: 'codex', model: 'mock' } } }).run.runId;
  return { start, host, engine, driver, errors, advance: () => { time += 10_001; } };
}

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
  driver.turns[2].finish(output('all good', { action: 'post', statusTag: 'approved' }));
  await waitUntil(() => engine.store.getRun(runId)!.status === 'completed');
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
