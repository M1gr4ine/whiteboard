import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { BoardPostRequest } from '@whiteboard/protocol';
import { BoardEngine, InMemoryDoorbellTransport } from '../src/index.js';
import { analyzeSupersedeChains, isRelevantPostForRole } from '../src/timeliness.js';

function setup(t: TestContext) {
  const engine = new BoardEngine({ dbPath: ':memory:', transport: new InMemoryDoorbellTransport() });
  t.after(() => engine.close());
  const { run: { runId } } = engine.startRun({
    title: '返工', requirement: '验证同伴裁决', presetId: 'swarm-capability',
  });
  let call = 0;
  function send(asRoleId: string, text: string, options: Partial<BoardPostRequest> = {}) {
    const result = engine.post({ asRoleId, runId, text, expectedStageEpoch: 1, callId: 'send-' + ++call, ...options });
    assert.ok(result.posted, JSON.stringify(result));
    return result;
  }
  function review(options: Partial<BoardPostRequest> = {}) {
    return send('sol', '@astra 复查有问题', { statusTag: 'changes-requested', ...options });
  }
  return { engine, runId, send, review };
}

test('third rework in either direction is coordinator-only in storage, relevance, edit and replay', t => {
  const { engine, runId, send, review } = setup(t);
  send('neon', '@astra @sol 实现和复查');
  const first = review({ callId: 'first' });
  assert.deepEqual(first.doorbellTargets, ['astra', 'neon']);
  assert.ok(review({ callId: 'first' }).idempotentReplay);
  const reply = send('astra', '反向复查', { replyTo: first.post.seq, statusTag: 'changes-requested' });
  assert.deepEqual(reply.doorbellTargets, ['sol', 'neon']);
  send('astra', '@sol 请复核修正');
  const request = { callId: 'third', summary: '仍有竞态', replyTo: reply.post.seq };
  const third = review(request);
  assert.deepEqual(third.doorbellTargets, ['neon']);
  assert.deepEqual(third.post.mentions, ['@neon']);
  assert.equal(third.post.body, '@astra 复查有问题');
  assert.match(third.post.summary!, /裁决.*仍有竞态/);
  assert.deepEqual(review(request).post, third.post);
  assert.ok(engine.edit({ runId, seq: third.post.seq, asRoleId: 'sol', text: '更新补充说明' }).ok);
  assert.match(engine.store.getPost(runId, third.post.seq)!.summary!, /裁决.*更新补充说明/);
  const edited = engine.edit({ runId, seq: third.post.seq, asRoleId: 'sol', text: '@all 改发', mentions: ['@all'] });
  assert.ok(edited.ok);
  const analysis = analyzeSupersedeChains(engine.store.listPosts(runId));
  const post = analysis.bySeq.get(third.post.seq)!;
  assert.deepEqual(post.mentions, ['@neon']);
  const enrolled = new Set(engine.store.listMembers(runId).map(m => m.roleId));
  assert.deepEqual([...enrolled].filter(role =>
    isRelevantPostForRole(post, role, analysis, 'neon', enrolled, null, 'capability')), ['neon']);
  assert.deepEqual(review({ mentions: ['@astra', '@carbon'] }).doorbellTargets, ['neon']);
  send('neon', '@carbon 继续无关工作');
  assert.deepEqual(review().doorbellTargets, ['neon']);
  send('neon', '@astra 按裁决重做');
  assert.deepEqual(review().doorbellTargets, ['astra', 'neon']);
});

test('rework survives reopening the database and only the coordinator gets the third trigger', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-peer-rework-'));
  const dbPath = join(dir, 'board.sqlite');
  const open = () => new BoardEngine({ dbPath, transport: new InMemoryDoorbellTransport(), autoSeedIfEmpty: false });
  let engine = open();
  t.after(() => {
    engine.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { run: { runId } } = engine.startRun({ title: '恢复测试', requirement: '实现和评审', presetId: 'swarm-capability' });
  const post = (role: string, text: string) => {
    const res = engine.post({ runId, asRoleId: role, text, statusTag: role === 'sol' ? 'changes-requested' : undefined, expectedStageEpoch: 1 });
    assert.ok(res.posted);
    return res;
  };
  post('neon', '@astra @sol 分工');
  post('sol', '@astra 第一轮');
  post('sol', '@astra 第二轮');
  engine.close();
  engine = open();
  const third = post('sol', '@astra 仍未解决');
  const targets = engine.store.listOutboxRecords({ runId })
    .filter(row => (row.triggerSeqs ?? [row.targetSeq]).includes(third.post.seq))
    .map(row => row.roleId);
  assert.deepEqual(targets, ['neon']);
  post('user', '@astra 采用第二方案');
  assert.deepEqual(post('sol', '@astra 新一轮').doorbellTargets, ['astra', 'neon']);
});

test('rework separates plan tasks, member instances and threads, and honors explicit empty mentions', t => {
  const { send, review } = setup(t);
  const dispatch = send('neon', '@astra @astra-1 @sol 分工', { taskId: 'layout', swarmPlan: {
    goal: '验收', groups: ['layout', 'api'].map(id => ({ id, title: id, ownerRoleIds: ['astra'], status: 'pending' })),
  } });
  review({ taskId: 'layout' });
  const second = review({ replyTo: dispatch.post.seq });
  assert.deepEqual(second.doorbellTargets, ['astra', 'neon']);
  assert.deepEqual(review({ taskId: 'api' }).doorbellTargets, ['astra', 'neon']);
  assert.deepEqual(review({ taskId: 'layout', mentions: ['astra-1'] }).doorbellTargets, ['astra-1', 'neon']);
  assert.deepEqual(review({ replyTo: second.post.seq }).doorbellTargets, ['neon']);
  const a = send('astra', '第一条审查线索');
  const b = send('astra', '第二条审查线索');
  assert.deepEqual(review({ replyTo: a.post.seq, mentions: [] }).doorbellTargets, ['neon']);
  for (const replyTo of [a.post.seq, b.post.seq, a.post.seq, b.post.seq]) {
    assert.deepEqual(review({ replyTo }).doorbellTargets, ['astra', 'neon']);
  }
  assert.deepEqual(review({ replyTo: a.post.seq }).doorbellTargets, ['neon']);
});

test('automatic status replacement cannot evade rework limits, dead chains and approvals clear rounds', t => {
  const { engine, runId, send, review } = setup(t);
  send('neon', '@sol 验收');
  engine.read({ runId }, { roleId: 'sol', client: 'codex', participantKey: engine.store.getMember(runId, 'sol')!.participantKey! });
  review({ kind: 'status' });
  const second = review({ kind: 'status' });
  assert.deepEqual(second.doorbellTargets, ['astra', 'neon']);
  const third = review({ kind: 'status' });
  assert.deepEqual(third.doorbellTargets, ['neon']);
  assert.ok(engine.retract({ runId, asRoleId: 'sol', seq: third.post.seq }).ok);
  assert.deepEqual(review().doorbellTargets, ['astra', 'neon']);
  review();
  send('sol', '@astra 已验收', { statusTag: 'approved' });
  assert.deepEqual(review().doorbellTargets, ['astra', 'neon']);
});
