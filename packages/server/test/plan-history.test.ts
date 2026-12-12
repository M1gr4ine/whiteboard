import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { BoardPostSuccessResponse, BootstrapResponse, RunPage } from '@whiteboard/protocol';
import { parseAgentTurnOutput } from '../src/drivers/receipt.js';
import { WorkspaceBoardMirror } from '../src/drivers/mirror.js';
import { startWhiteboardServer } from '../src/index.js';

const task = { id: 'one', ownerRoleIds: ['frontend'], status: 'pending' as const, title: '滚动定位' };
const groups = [{ ...task, children: [{ ...task, id: 'one-a' }] }];
test('host receipts retain explicit associations and reject a partly invalid task tree', () => {
  const parse = (tasks: unknown[]) => parseAgentTurnOutput('action\n```whiteboard-receipt\n' +
    JSON.stringify({ action: 'post', taskId: 'one-a', swarmPlan: { goal: 'Goal', expectedPlanSeq: 8, changeReason: '#7', groups: tasks } }) +
    '\n```').receipt;
  const receipt = parse(groups);
  assert.ok(receipt.action === 'post');
  assert.equal(receipt.taskId, 'one-a');
  const dispatch = (expectedPlanSeq: unknown) => parseAgentTurnOutput('review\n```whiteboard-receipt\n' +
    JSON.stringify({ action: 'post', taskId: 'one-a', mentions: ['@frontend'], expectedPlanSeq }) + '\n```').receipt;
  const explicit = dispatch(42);
  assert.ok(explicit.action === 'post' && explicit.expectedPlanSeq === 42);
  assert.throws(() => dispatch('42'), /expectedPlanSeq/);
  assert.throws(() => parseAgentTurnOutput('text\n```whiteboard-receipt\n{"swarmPlan":invalid}\n```'), /receipt/);
  assert.throws(() => parseAgentTurnOutput('text\n```whiteboard-receipt\n{"pullAckToken":"private"}\n```'), /receipt/);
  assert.equal(receipt.swarmPlan?.expectedPlanSeq, 8);
  assert.deepEqual(receipt.swarmPlan?.groups, groups);
  assert.throws(() => parse([...groups, task]), /重复/);
  assert.throws(() => parse([...groups, { ...task, id: '' }]), /ID/);
});

test('HTTP and panel history keep cursors private and plan edits only notify the coordinator', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-history-'));
  const server = await startWhiteboardServer({ dbPath: path.join(root, 'board.sqlite'), appDataDir: root, port: 0, enableHostDrivers: false });
  const { engine } = server;
  const mirror = new WorkspaceBoardMirror(engine);
  t.after(async () => { await mirror.close(); await server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { run: { runId } } = engine.startRun({ presetId: 'swarm-auto', title: 'history', project: root, requirement: 'hello' });
  const lead = 'tech-lead';
  for (let i = 0; i < 57; i++) engine.post({ runId, text: 'message ' + i, kind: 'note', asRoleId: lead, mentions: [] });
  const get = async <T>(suffix: string) => {
    const response = await fetch(server.url + '/api/' + suffix);
    assert.equal(response.status, 200);
    return await response.json() as T;
  };
  const cursor = engine.store.getMember(runId, lead)!.lastPulledSeq;
  const legacy = await get<BootstrapResponse>('bootstrap?runId=' + runId);
  const boot = await get<BootstrapResponse>('bootstrap?paged=1&runId=' + runId);
  assert.equal(legacy.activeRunDetail!.posts.length, 58);
  assert.equal(boot.activeRunDetail, null);
  assert.equal(boot.activeRunPage?.detail.posts.length, 50);
  assert.deepEqual(boot.activeRunPage?.pinnedPosts.map(p => p.seq), [1]);
  const base = 'runs/' + runId;
  assert.equal((await get<RunPage>(base + '/page?beforeSeq=9')).detail.posts.length, 8);
  assert.ok((await get<RunPage>(base + '/page?aroundSeq=6&limit=4')).detail.posts.some(p => p.seq === 6));
  assert.equal((await get<RunPage>(base + '/page?all=true')).detail.posts.length, 58);
  assert.equal(engine.store.getMember(runId, lead)!.lastPulledSeq, cursor);
  const request = { groups, expectedPlanSeq: 0, reason: '#4', callId: 'test' };
  const edit = (body: object) => fetch(server.url + '/api/' + base + '/plan', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const result = await (await edit(request)).json() as BoardPostSuccessResponse;
  assert.deepEqual(result.doorbellTargets, [lead]);
  assert.equal((await (await edit(request)).json() as BoardPostSuccessResponse).post.seq, result.post.seq);
  assert.equal((await edit({ ...request, asRoleId: 'frontend' })).status, 403);
  assert.ok(!(await edit({ ...request, callId: 'stale' })).ok);
  assert.equal(engine.getPanelSnapshot(runId, true).activeRunPage?.detail.run.swarmPlan?.groups[0].id, 'one');
  const first = await mirror.syncRun(runId);
  assert.ok(first.content.includes('one-a'));
  assert.equal((await mirror.syncRun(runId)).detail, first.detail);
  fs.writeFileSync(first.file, 'outdated copy');
  await mirror.syncRun(runId);
  assert.equal(fs.readFileSync(first.file, 'utf8'), first.content);
  engine.post({ runId, text: 'newer', kind: 'note', asRoleId: lead });
  assert.notEqual((await mirror.syncRun(runId)).detail, first.detail);
});
