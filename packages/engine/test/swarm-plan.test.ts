import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { test } from 'node:test';
import { BoardEngine } from '../src/engine.js';
import type { SwarmWorkGroup, BoardPostSuccessResponse, BoardPostResponse } from '@whiteboard/protocol';

function success(reply: BoardPostResponse): asserts reply is BoardPostSuccessResponse {
  assert.ok(reply.posted, JSON.stringify(reply));
}

for (const [presetId, lead, worker] of [['swarm-auto', 'tech-lead', 'frontend'], ['swarm-capability', 'neon', 'astra']]) {
  test(presetId + ' persists a task tree, versions changes and fences stale dispatches', t => {
    const engine = new BoardEngine({ dbPath: ':memory:' });
    t.after(() => engine.close());
    const caller = { participantKey: 'codex:planning', roleId: lead, client: 'codex' as const };
    const { run: { runId } } = engine.startRun({ presetId, requirement: 'Verify plan', title: 'Plan', bindCallerAs: lead }, caller);
    const clone = worker + '-1';
    const task = (id: string): SwarmWorkGroup => ({ id, title: id, ownerRoleIds: [worker], status: 'pending' });
    const groups: SwarmWorkGroup[] = [
      { ...task('list'), children: [{ ...task('row'), ownerRoleIds: [clone] }] },
      { ...task('scroll'), status: 'done' },
      ...Array.from({ length: 16 }, (_, i) => task('other-' + i)),
    ];
    const publish = { runId, text: '派工', mentions: ['@' + clone], taskId: 'row', callId: 'first',
      swarmPlan: { goal: '验收', groups } };
    const first = engine.post(publish, caller);
    success(first);
    const seq = first.post.seq;
    assert.equal(first.post.planSnapshot?.groups.length, 18);
    assert.deepEqual(first.doorbellTargets, [clone]);
    assert.deepEqual(engine.getRunDetail(runId)!.run.swarmPlan?.groups, groups);
    assert.equal(engine.getRunPage(runId)!.detail.posts.at(-1)?.taskId, 'row');
    assert.equal(engine.store.getPost(runId, seq)?.planSnapshot?.updatedBySeq, seq);
    const rev = engine.getLatestChangeRevision();
    const replay = engine.post(publish, caller);
    success(replay);
    assert.equal(replay.post.seq, seq);
    assert.equal(engine.post({ ...publish, taskId: 'scroll' }, caller).posted, false);
    for (const recipient of [worker, '@all']) {
      assert.throws(() => engine.post({ runId, text: '无版本派工', mentions: [recipient], callId: 'stale' }, caller), /expectedPlanSeq/);
    }
    const patch = { expectedPlanSeq: seq, reason: '按验收反馈合并', groups: [
      { ...groups[0], locked: true, priority: 'high' as const }, { ...groups[1], mergedInto: 'list' }, ...groups.slice(2),
    ] };
    assert.throws(() => engine.post({ runId, text: '越权', asRoleId: worker, swarmPlan: publish.swarmPlan }), /主导人/);
    assert.throws(() => engine.post({ runId, text: '缺依据', swarmPlan: { ...publish.swarmPlan,
      expectedPlanSeq: seq, groups: [...groups, task('new')] } }, caller), /依据/);
    assert.throws(() => engine.post({ runId, text: '漏历史', swarmPlan: { ...publish.swarmPlan,
      expectedPlanSeq: seq, groups: groups.slice(2) } }, caller), /历史/);
    assert.throws(() => engine.post({ runId, text: '重复', swarmPlan: { ...publish.swarmPlan,
      expectedPlanSeq: seq, groups: [...groups, groups[0]] } }, caller), /重复/);
    assert.equal(engine.getLatestChangeRevision(), rev);
    const update = engine.editSwarmPlan(runId, patch, 'edit');
    success(update);
    assert.deepEqual(update.doorbellTargets, [lead]);
    assert.equal(update.post.planSnapshot?.groups[1].status, 'done');
    const editRev = engine.getLatestChangeRevision();
    const stale = () => engine.post({ ...publish, callId: 'stale', swarmPlan: { ...publish.swarmPlan, expectedPlanSeq: seq } }, caller);
    assert.throws(stale, /规划/);
    assert.throws(() => engine.editSwarmPlan(runId, patch, 'edit-late'), /最新/);
    assert.throws(() => engine.post({ runId, text: '旧派工', taskId: 'row', mentions: [worker] }, caller), /expectedPlanSeq/);
    assert.throws(() => engine.post({ runId, text: '改锁定', swarmPlan: { ...publish.swarmPlan,
      expectedPlanSeq: update.post.seq, groups: [{ ...patch.groups[0], ownerRoleIds: [] }, ...patch.groups.slice(1)] } }, caller), /锁定/);
    assert.equal(engine.getLatestChangeRevision(), editRev);
    const replan = engine.editSwarmPlan(runId, { expectedPlanSeq: update.post.seq, reason: '重新审查' }, 'request');
    success(replan);
    assert.deepEqual(replan.doorbellTargets, [lead]);
    const retry = engine.editSwarmPlan(runId, patch, 'edit');
    success(retry);
    assert.equal(retry.post.seq, update.post.seq);
    const next = engine.post({ runId, text: '进度', swarmPlan: { ...publish.swarmPlan,
      groups: [...patch.groups.slice(1), { ...patch.groups[0], status: 'in_progress' }], expectedPlanSeq: replan.post.seq } }, caller);
    success(next);
    const history = engine.getRunDetail(runId)!.posts.filter(p => p.planSnapshot);
    assert.deepEqual(history.map(p => p.planSnapshot!.updatedBySeq), [seq, update.post.seq, replan.post.seq, next.post.seq]);
    assert.equal(history[0].planSnapshot!.groups[1].mergedInto, undefined);
    assert.equal(engine.read({ runId, seqs: [seq] }, caller).swarmPlan?.updatedBySeq, next.post.seq);
    assert.ok(engine.getChangesSince(rev).some(e => e.delta.type === 'RunUpdated' && e.delta.run.swarmPlan?.updatedBySeq === next.post.seq));
  });

  test(presetId + ' initial replan fences version zero and preserves only explicitly retained clones', t => {
    const engine = new BoardEngine({ dbPath: ':memory:' });
    t.after(() => engine.close());
    const { run: { runId } } = engine.startRun({ presetId, requirement: 'initial', title: 'First' });
    const first = engine.editSwarmPlan(runId, { expectedPlanSeq: 0, reason: '重新划分交付组' }, 'request');
    success(first);
    assert.deepEqual(first.post.planSnapshot?.groups, []);
    const group: SwarmWorkGroup = { id: 'a', title: '实现', ownerRoleIds: [worker], status: 'pending' };
    const clones = [worker + '-1', worker + '-2'];
    const assignment = { runId, asRoleId: lead, text: '派工', taskId: 'a', callId: 'assign', mentions: clones };
    const tree = { goal: '验收', groups: [group], changeReason: '根据用户要求' };
    assert.throws(() => engine.post({ ...assignment, swarmPlan: { ...tree, expectedPlanSeq: 0 } }), /规划/);
    assert.equal(engine.store.getMember(runId, clones[0]), null);
    const dispatch = engine.post({ ...assignment, swarmPlan: { ...tree, expectedPlanSeq: first.post.seq } });
    success(dispatch);
    for (const id of clones) engine.store.updateMember(runId, id, { sessionState: 'working' });
    const other = engine.post({ ...assignment, callId: 'augment', expectedPlanSeq: dispatch.post.seq });
    success(other);
    success(engine.editSwarmPlan(runId, { expectedPlanSeq: dispatch.post.seq, groups: [{ ...group,
      ownerRoleIds: [clones[1]] }], reason: '只保留第二个实例' }, 'retire'));
    assert.deepEqual(engine.store.getPost(runId, other.post.seq)?.withdrawnRoleIds, [clones[0]]);
    assert.equal(engine.store.getPost(runId, other.post.seq)?.mentions.length, 2);
  });

  test(presetId + ' reassignment retires only unpulled linked dispatches, including a sealed trigger', t => {
    const engine = new BoardEngine({ dbPath: ':memory:' });
    t.after(() => engine.close());
    const { run: { runId } } = engine.startRun({ presetId, requirement: 'ownership', title: 'Retire' });
    engine.store.updateMember(runId, worker, { sessionState: 'working' });
    const group: SwarmWorkGroup = { id: 'a', title: '实现', ownerRoleIds: [worker], status: 'in_progress' };
    const dispatch = { runId, text: '实现列表', taskId: 'a', mentions: [worker], asRoleId: lead,
      waitFor: [worker], callId: 'assign', swarmPlan: { goal: '列表', groups: [group] } };
    const response = engine.post(dispatch);
    success(response);
    const workerState = engine.store.getMember(runId, worker)!;
    const record = engine.store.listOutboxRecords({ runId }).find(row => row.roleId === worker)!;
    assert.deepEqual(engine.store.liveTriggerSeqs(record, workerState, Date.now()), [response.post.seq]);
    const other = engine.post({ runId, asRoleId: lead, text: '另一个任务', mentions: [worker], callId: 'other',
      expectedPlanSeq: response.post.seq });
    success(other);
    const reassigned = engine.editSwarmPlan(runId, { groups: [{ ...group, ownerRoleIds: [lead] }],
      expectedPlanSeq: response.post.seq, reason: '负责人变更' }, 'reassign');
    success(reassigned);
    assert.deepEqual(reassigned.doorbellTargets, [lead]);
    const post = engine.store.getPost(runId, response.post.seq)!;
    assert.deepEqual(post.withdrawnRoleIds, [worker]);
    assert.throws(() => engine.edit({ runId, seq: other.post.seq, text: '重派', asRoleId: lead,
      callId: 'obsolete', expectedPlanSeq: response.post.seq }), /expectedPlanSeq/);
    assert.equal(engine.store.getPost(runId, other.post.seq)?.body, '另一个任务');
    assert.equal(post.body, response.post.body);
    assert.deepEqual(engine.store.liveTriggerSeqs(record, workerState, Date.now()), []);
    assert.deepEqual(engine.store.liveTriggerSeqs({ ...record, triggerSeqs: [post.seq, other.post.seq] }, workerState, Date.now()), [other.post.seq]);
    assert.equal(engine.store.promptStillCurrent(runId, workerState, [response.post], Date.now()), false);
    assert.equal(engine.store.getMember(runId, worker)?.lastPulledSeq, workerState.lastPulledSeq);
    assert.equal(engine.store.prepare('SELECT COUNT(*) AS n FROM board_swarm_wait WHERE run_id=?').get(runId)?.n, 0);
    assert.ok(engine.getChangesSince(0).some(e => e.delta.type === 'PostEdited' && e.delta.post.withdrawnRoleIds?.includes(worker)));
    success(engine.post(dispatch));
    assert.equal(engine.getRunDetail(runId)!.posts.filter(p => p.taskId === 'a').length, 1);
    const ask = { runId, asRoleId: lead, taskId: 'a', question: '通过吗', whyAsking: '验收', options: [{ id: 'y', label: '通过' }] };
    assert.throws(() => engine.askUser({ ...ask, taskId: 'missing' }), /任务 ID/);
    const question = engine.askUser(ask);
    assert.equal(question.post.taskId, 'a');
    engine.answerCard({ decisionId: question.decisionId, selectedOptionIds: ['y'], surface: 'hub' });
    const reply = engine.getRunDetail(runId)!.posts.at(-1);
    assert.equal(reply?.replyToSeq, question.post.seq);
    assert.equal(reply?.taskId, 'a');
  });
}

test('v5 reopen adds nullable associations without inventing historic plans or resetting customization', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-plan-v5-'));
  const dbPath = path.join(root, 'legacy.sqlite');
  const engine = new BoardEngine({ dbPath });
  const { run: { runId } } = engine.startRun({ presetId: 'swarm-auto', title: 'Old', requirement: 'Legacy' });
  engine.store.updateRun(runId, { swarmPlan: { goal: 'old', updatedAtMs: 1234,
    groups: [{ id: 'a', title: '保留', ownerRoleIds: ['frontend'], status: 'pending' }] } });
  engine.store.db.exec("UPDATE board_role_profiles SET title='keep' WHERE role_id='tech-lead'; DROP INDEX idx_posts_task; ALTER TABLE board_posts DROP COLUMN withdrawn_roles_json; ALTER TABLE board_posts DROP COLUMN task_id; ALTER TABLE board_posts DROP COLUMN plan_snapshot_json; PRAGMA user_version=5");
  engine.close();
  const reopened = new BoardEngine({ dbPath });
  t.after(() => { reopened.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const detail = reopened.getRunDetail(runId)!;
  assert.equal(detail.posts[0].planSnapshot, undefined);
  assert.equal(detail.run.swarmPlan?.goal, 'old');
  assert.equal(reopened.store.getRoleProfile('tech-lead')?.title, 'keep');
  assert.equal(reopened.store.db.prepare('PRAGMA user_version').get()?.user_version, 6);
  const reply = reopened.editSwarmPlan(runId, { expectedPlanSeq: 0, reason: '核实原有规划' }, 'replan');
  success(reply);
  assert.equal(reply.post.planSnapshot?.groups[0].id, 'a');
});
