import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { resolveHiveRoleCell, resolvePostDirectedTargets, resolvePlanSnapshot, resolvePostTaskIds, mapHiveTaskRoots, mergeHiveGroupOrder, generateAxialRingOffsets, axialToPixel } from './hiveCluster.ts';

test('workgroup association is stable with shared owners, clones and order changes', () => {
  const cells = [
    { id: 'list', roleIds: ['frontend'] },
    { id: 'scroll', roleIds: ['frontend'] },
    { id: 'e2e', roleIds: ['frontend', 'reviewer'] },
    { id: 'backend', roleIds: ['backend-1'] },
    { id: 'other', roleIds: ['backend-2'] },
  ];
  for (const order of [cells, [...cells].reverse()]) {
    assert.equal(resolveHiveRoleCell(order, 'frontend'), undefined);
    assert.equal(resolveHiveRoleCell(order, 'frontend', 'e2e')?.id, 'e2e');
    assert.equal(resolveHiveRoleCell(order, 'frontend', 'list')?.id, 'list');
    assert.equal(resolveHiveRoleCell(order, 'frontend', 'missing'), undefined);
    assert.equal(resolveHiveRoleCell(order, 'reviewer')?.id, 'e2e');
    assert.equal(resolveHiveRoleCell(order, 'backend-1')?.id, 'backend');
    assert.equal(resolveHiveRoleCell(order, 'backend-2')?.id, 'other');
  }
  const single = [cells[0]];
  assert.equal(resolveHiveRoleCell(single, 'frontend')?.id, 'list');
  assert.equal(resolveHiveRoleCell([...single, cells[1]], 'frontend', 'list')?.id, 'list');
});

test('directional associations respect mentions, reply fallback, explicit empty and broadcast', () => {
  const roles = new Set(['frontend', 'reviewer', 'backend']);
  const authors = new Map([[2, 'reviewer']]);
  const post = { seq: 4, authorRole: 'frontend', mentions: [], replyToSeq: 2 };
  assert.deepEqual(resolvePostDirectedTargets(post, roles, authors), ['reviewer']);
  assert.deepEqual(resolvePostDirectedTargets({ ...post, explicitMentions: true }, roles, authors), []);
  assert.deepEqual(resolvePostDirectedTargets({ ...post, mentions: ['@backend'] }, roles, authors), ['backend']);
  assert.deepEqual(resolvePostDirectedTargets({ ...post, mentions: ['at-all'] }, roles, authors).sort(), ['backend', 'reviewer']);
});

test('replay selects only a recorded plan snapshot at or before the frame', () => {
  const old = { groups: [{ id: 'list' }] };
  const later = { groups: [{ id: 'list' }, { id: 'e2e' }] };
  const posts = [{ seq: 9, planSnapshot: later }, { seq: 3, planSnapshot: old }, { seq: 5 }];
  assert.equal(resolvePlanSnapshot(posts, 2), undefined);
  assert.equal(resolvePlanSnapshot(posts, 8), old);
  assert.equal(resolvePlanSnapshot([...posts].reverse(), 9), later);
  assert.equal(resolvePlanSnapshot([...posts, { seq: 8, planSnapshot: later, status: 'retracted' }], 8), old);
});

test('task attribution follows explicit unambiguous ancestry and rejects missing or conflicting history', () => {
  const posts = [
    { seq: 2, taskId: 'list' }, { seq: 3, replyToSeq: 2 },
    { seq: 4, supersedesSeq: 3 }, { seq: 5, taskId: 'e2e' },
    { seq: 6, replyToSeq: 4, supersedesSeq: 5 },
    { seq: 7, replyToSeq: 100 }, { seq: 8, replyToSeq: 9 }, { seq: 9, replyToSeq: 8 },
    { seq: 10, taskId: 'scroll' }, { seq: 10, taskId: 'scroll' },
    { seq: 11, taskId: 'list' }, { seq: 11, taskId: 'e2e' },
    { seq: 12, taskId: 'old', status: 'retracted' }, { seq: 13, replyToSeq: 12 },
  ];
  for (const ordered of [posts, [...posts].reverse()]) {
    const ids = resolvePostTaskIds(ordered);
    assert.equal(ids.get(3), 'list');
    assert.equal(ids.get(4), 'list');
    for (const seq of [6, 7, 8, 9, 11, 12, 13]) assert.equal(ids.has(seq), false);
    assert.equal(ids.get(10), 'scroll');
  }
});

test('long reply chains resolve without exhausting the JavaScript stack', () => {
  const posts = [{ seq: 1, taskId: 'root' }];
  for (let seq = 2; seq <= 15000; seq++) posts.push({ seq, replyToSeq: seq - 1 });
  assert.equal(resolvePostTaskIds(posts.reverse()).get(15000), 'root');
});

test('merged workgroups and their child records remain linked to the retained group', () => {
  const groups = [
    { id: 'retained', children: [{ id: 'retained-child' }] },
    { id: 'old', mergedInto: 'retained', children: [{ id: 'old-child' }] },
  ];
  for (const items of [groups, [...groups].reverse()]) {
    const roots = mapHiveTaskRoots(items);
    assert.equal(roots.get('old'), 'retained');
    assert.equal(roots.get('old-child'), 'retained');
    assert.equal(roots.get('retained-child'), 'retained');
  }
});

test('member fallback uses the latest valid evidence without inventing task progress or replay history', async () => {
  const { createServer } = await import('vite');
  const vite = await createServer({
    root: fileURLToPath(new URL('../../../', import.meta.url)),
    configFile: false, server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { deriveThreadGroups } = await vite.ssrLoadModule('/src/components/swarm/swarmTypes.tsx');
    const m = { roleId: 'frontend', templateRoleId: null, materialization: 'bound',
      statusReason: null, sessionState: 'working', currentActivity: '执行中' };
    const lead = { ...m, roleId: 'tech-lead', sessionState: 'idle' };
    const post = (seq, statusTag, extra = {}) => ({ seq, authorRole: 'frontend', statusTag,
      body: statusTag ?? '更新', mentions: [], status: 'active', supersededBySeq: null, ...extra });
    const base = { run: { runId: 'r', status: 'running', swarmPlan: null }, preset: { mode: 'swarm', coordinatorRoleId: 'tech-lead' },
      members: [lead, m], posts: [], stages: [], activeDecisions: [] };
    const groups = (posts, member = m) => deriveThreadGroups({ ...base, posts, members: [lead, member] }, []);
    for (const posts of [[post(2, 'done'), post(3, 'blocked')], [post(3, 'blocked'), post(2, 'done')]]) {
      const [group] = groups(posts);
      assert.equal(group.status, 'blocked');
      assert.equal(group.source, 'member');
      assert.equal(group.doneCount, 0);
      assert.equal(group.totalCount, 0);
    }
    assert.equal(groups([post(2, 'done')])[0].status, 'in_progress');
    for (const status of ['paused', 'completed', 'archived']) {
      const stopped = deriveThreadGroups({ ...base, run: { ...base.run, status } }, []);
      assert.equal(stopped[0].status, 'pending', 'a stale working member cannot imply active work');
    }
    assert.equal(groups([post(2, 'done')], { ...m, sessionState: 'idle' })[0].status, 'done');
    assert.equal(groups([post(2, 'done')], { ...m, sessionState: 'idle', materialization: 'needs_attention' })[0].status, 'pending');
    assert.equal(groups([post(2, 'done')], { ...m, sessionState: 'idle', executionMode: 'external', awaitingExternalSeq: 4 })[0].status, 'pending');
    assert.equal(groups([post(2, 'done'), post(3, null)], { ...m, sessionState: 'idle' })[0].status, 'pending');
    assert.equal(groups([post(2, 'done'), post(3, 'blocked', { status: 'retracted' })],
      { ...m, sessionState: 'idle' })[0].status, 'done');
    assert.equal(groups([post(2, 'done'), post(3, 'blocked', { status: 'expired' })],
      { ...m, sessionState: 'idle' })[0].status, 'done');
    assert.deepEqual(deriveThreadGroups({ ...base, posts: [post(2, 'done')] }, [], 2), []);

    const React = (await import('react')).default;
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { SwarmOverviewTab } = await vite.ssrLoadModule('/src/components/swarm/SwarmOverviewTab.tsx');
    const runDetail = {
      ...base,
      run: { ...base.run, title: '目标', status: 'running', createdAtMs: 0, updatedAtMs: 5,
        swarmPlan: { goal: '目标', groups: [{ id: 'g', title: '计划组', status: 'pending', ownerRoleIds: ['frontend'] }] } },
      members: [{ ...lead, effectiveClient: 'codex', tokensTotal: 0 },
        { ...m, effectiveClient: 'codex', tokensTotal: 0, statusReason: '明确的阻塞原因' }],
    };
    const html = renderToStaticMarkup(React.createElement(SwarmOverviewTab, {
      runDetail, roles: [], providers: [], flightEvents: [], theme: 'dark', reducedMotion: true,
      onOpenThreadInBoard() {}, onOpenAllBoard() {}, onEditPlan: async () => {},
    }));
    assert.ok(html.includes('明确的阻塞原因'));
    assert.ok(html.indexOf('明确的阻塞原因') < html.indexOf('任务规划'));
    assert.ok(html.indexOf('明确的阻塞原因') < html.indexOf('计划组'));

    const { SwarmGraphTab } = await vite.ssrLoadModule('/src/components/swarm/SwarmGraphTab.tsx');
    const graphProps = { roles: [], flightEvents: [], theme: 'dark', reducedMotion: true };
    const fallbackDetail = { ...runDetail, run: { ...runDetail.run, swarmPlan: null },
      members: [lead, { ...m, effectiveClient: 'codex' }], posts: [post(2, 'done')] };
    const fallbackHtml = renderToStaticMarkup(React.createElement(SwarmGraphTab, { ...graphProps, runDetail: fallbackDetail }));
    assert.ok(fallbackHtml.includes('成员动态'));
    assert.ok(!fallbackHtml.includes('0/0'));
    assert.ok(!fallbackHtml.includes('1/1 已完成'));

    const snapshot = { goal: '目标', groups: [
      { id: 'g', title: '计划组', status: 'blocked', ownerRoleIds: ['frontend'],
        children: [{ id: 'sub', title: '子任务', status: 'pending', ownerRoleIds: ['frontend'], summary: '子任务说明' }] },
      { id: 'other', title: '另一工作组', status: 'pending', ownerRoleIds: ['frontend'] },
      { id: 'old', title: '旧工作组', status: 'done', ownerRoleIds: ['frontend'], mergedInto: 'g',
        children: [{ id: 'old-sub', title: '旧子任务', status: 'done', ownerRoleIds: ['frontend'] }] },
    ] };
    const planDetail = { ...runDetail, run: { ...runDetail.run, swarmPlan: snapshot },
      posts: [post(2, 'blocked', { taskId: 'g', body: '阻塞证据', createdAtMs: 2, planSnapshot: snapshot }),
        post(3, 'done', { taskId: 'sub', body: '交付证据', createdAtMs: 3 }),
        post(4, 'changes-requested', { taskId: 'sub', body: '返工证据', createdAtMs: 4 })] };
    const planHtml = renderToStaticMarkup(React.createElement(SwarmGraphTab, { ...graphProps, runDetail: planDetail,
      initialView: { mode: 'hive', seq: null, selectedCellId: 'g', speed: 1, scrollTop: 0 } }));
    assert.ok(planHtml.includes('阻塞证据'));
    assert.ok(planHtml.includes('交付证据'));
    assert.ok(planHtml.includes('返工证据'));
    assert.ok(planHtml.includes('子任务说明'));
    assert.ok(planHtml.includes('已合并的历史组：旧工作组'));
    assert.ok(planHtml.includes('旧子任务'));
    assert.ok(planHtml.includes('data-testid="swarm-hive-cell-g"'));
    assert.ok(planHtml.includes('data-testid="swarm-hive-cell-other"'));
    const replayHtml = renderToStaticMarkup(React.createElement(SwarmGraphTab, { ...graphProps, runDetail: planDetail,
      onOpenThreadInBoard() {},
      initialView: { mode: 'hive', seq: 3, selectedCellId: 'g', speed: 1, scrollTop: 0 } }));
    assert.ok(replayHtml.includes('查看看板'));
    assert.ok(replayHtml.includes('子任务说明'));
    assert.ok(replayHtml.includes('已合并的历史组：旧工作组'));
    assert.ok(replayHtml.includes('交付证据'));
    assert.ok(!replayHtml.includes('返工证据'));
    const flowHtml = renderToStaticMarkup(React.createElement(SwarmGraphTab, { ...graphProps, runDetail: planDetail,
      initialView: { mode: 'mentions', seq: null, selectedCellId: null, speed: 1, scrollTop: 0 } }));
    assert.ok(flowHtml.includes('流转画布，可滚动平移'));
    assert.ok(flowHtml.includes('放大'));
    assert.ok(flowHtml.includes('复位'));
  } finally {
    await vite.close();
  }
});

test('three groups balance around the coordinator and recorded first-plan order fixes slots', () => {
  const coords = generateAxialRingOffsets(3).map(([q, r]) => axialToPixel(q, r));
  assert.ok(Math.abs(coords.reduce((sum, point) => sum + point.x, 0)) < 1e-9);
  assert.ok(Math.abs(coords.reduce((sum, point) => sum + point.y, 0)) < 1e-9);
  const snapshots = [{ seq: 9, ids: ['b', 'a', 'c'] }, { seq: 2, ids: ['a', 'b', 'c'] }];
  assert.deepEqual(mergeHiveGroupOrder([], snapshots, ['c', 'b', 'a']), ['a', 'b', 'c']);
  assert.deepEqual(mergeHiveGroupOrder(['a', 'b', 'c'], [], ['c', 'b', 'a']), ['a', 'b', 'c']);
  assert.deepEqual(mergeHiveGroupOrder(['a', 'b', 'c'], snapshots, ['c', 'a', 'd']), ['a', 'b', 'c', 'd']);
});
