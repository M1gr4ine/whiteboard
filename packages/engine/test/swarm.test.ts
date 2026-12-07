import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BoardEngine, InMemoryDoorbellTransport } from '../src/index.js';

test('Swarm preset enrolls merged default roles and custom roles, wakes only coordinator, supports dynamic parallel dispatch, swarmPlan, auto-return, and coordinator user_gate', () => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  try {
    // Default roles merge architect into tech-lead (gemini-4-neon + xhigh) and fact-checker/qa into reviewer (read-only Codex)
    const wf = engine.listWorkflows({ includeDisabledRoles: true });
    assert.deepEqual(
      wf.roles.map(r => r.roleId),
      ['tech-lead', 'backend', 'frontend', 'reviewer', 'investigator'],
    );
    const lead = wf.roles.find(r => r.roleId === 'tech-lead');
    assert.ok(lead, 'tech-lead should be a built-in default role');
    assert.equal(lead.client, 'antigravity');
    assert.equal(lead.model, 'gemini-4-neon');
    assert.equal(lead.reasoningEffort, 'xhigh');

    const reviewer = wf.roles.find(r => r.roleId === 'reviewer');
    assert.ok(reviewer, 'reviewer should be a built-in default role');
    assert.equal(reviewer.client, 'codex');
    assert.equal(reviewer.sandboxMode, 'read-only');

    // Adding a custom enabled role is automatically picked up by swarm-auto (includeAllEnabledRoles: true)
    engine.createRoleProfile({
      roleId: 'perf-eng',
      title: '性能专家',
      responsibilities: '剖析热点与内存占用',
      client: 'antigravity',
      model: 'gemini-4-carbon',
    });

    const started = engine.startRun({
      title: 'Swarm 编排验证',
      requirement: '核查事实并优化性能',
      presetId: 'swarm-auto',
    });
    assert.equal(started.preset.mode, 'swarm');
    assert.equal(started.preset.coordinatorRoleId, 'tech-lead');
    assert.ok(started.members.some(m => m.roleId === 'reviewer'));
    assert.ok(started.members.some(m => m.roleId === 'perf-eng'));

    // Only coordinator (@tech-lead) wakes at start; all others remain standby
    assert.deepEqual(transport.spawns.map(s => s.roleId), ['tech-lead']);
    const leadKey = engine.store.getMember(started.run.runId, 'tech-lead')!.participantKey!;
    const leadCaller = { participantKey: leadKey, roleId: 'tech-lead', client: 'antigravity' as const };
    engine.read({ runId: started.run.runId }, leadCaller);
    engine.observeSession({ participantKey: leadKey, client: 'antigravity', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });

    // Coordinator publishes swarmPlan and dynamically dispatches @reviewer + @perf-eng in parallel
    const dispatchRes = engine.post({
      runId: started.run.runId,
      text: '@reviewer 请核查仓库代码事实；@perf-eng 请同步评估性能瓶颈。',
      kind: 'deliverable',
      swarmPlan: {
        goal: '核查代码事实并评估性能',
        groups: [
          { id: 'fact', title: '源码事实核查', ownerRoleIds: ['reviewer'], status: 'in_progress', summary: '核对 schema 与引擎逻辑' },
          { id: 'perf', title: '性能热点评估', ownerRoleIds: ['perf-eng'], status: 'in_progress', summary: '排查渲染与 WAL 开销' },
        ],
      },
      callId: 'swarm-dispatch-1',
    }, leadCaller);
    assert.equal(dispatchRes.posted, true);
    if (!dispatchRes.posted) throw new Error('expected posted');
    assert.deepEqual(dispatchRes.doorbellTargets.sort(), ['perf-eng', 'reviewer']);

    const afterDispatch = engine.getRunDetail(started.run.runId)!;
    assert.equal(afterDispatch.run.swarmPlan?.groups.length, 2);
    assert.equal(afterDispatch.run.swarmPlan?.groups[0].summary, '核对 schema 与引擎逻辑');

    // Worker (@reviewer) posts [done] WITHOUT mentioning @tech-lead -> does NOT close the run, auto-returns to coordinator!
    const fcKey = engine.store.getMember(started.run.runId, 'reviewer')!.participantKey!;
    const fcCaller = { participantKey: fcKey, roleId: 'reviewer', client: 'codex' as const };
    engine.read({ runId: started.run.runId }, fcCaller);
    const fcPost = engine.post({
      runId: started.run.runId,
      text: '已完成源码事实核查，未发现 schema 漂移。',
      kind: 'deliverable',
      statusTag: 'done',
      expectedStageEpoch: afterDispatch.run.stageEpoch,
      callId: 'swarm-fc-done',
    }, fcCaller);
    assert.equal(fcPost.posted, true);
    if (!fcPost.posted) throw new Error('expected posted');
    assert.equal(fcPost.stageAdvanced, undefined, 'worker done must NOT close Swarm run');
    assert.deepEqual(fcPost.doorbellTargets, ['tech-lead'], 'worker post without mentions auto-returns to coordinator');
    assert.equal(engine.getRunDetail(started.run.runId)!.run.status, 'running');

    // Coordinator receives unread update -> tries done without reading first -> UNREAD_BOARD_UPDATES guard works!
    const leadTryDone = engine.post({
      runId: started.run.runId,
      text: '准备汇总交付',
      kind: 'deliverable',
      statusTag: 'done',
      expectedStageEpoch: afterDispatch.run.stageEpoch,
      callId: 'swarm-lead-done-1',
    }, leadCaller);
    assert.equal(leadTryDone.posted, false);
    if (leadTryDone.posted || leadTryDone.code !== 'UNREAD_BOARD_UPDATES') throw new Error('expected UNREAD_BOARD_UPDATES');

    // Coordinator retries done with pullAckToken + final swarmPlan -> triggers user_gate!
    const leadDone = engine.post({
      runId: started.run.runId,
      text: '事实核查与性能评估均已收敛，可交付用户验收。',
      kind: 'deliverable',
      statusTag: 'done',
      expectedStageEpoch: afterDispatch.run.stageEpoch,
      pullAckToken: leadTryDone.pullAckToken,
      swarmPlan: {
        goal: '核查代码事实并评估性能',
        groups: [
          { id: 'fact', title: '源码事实核查', ownerRoleIds: ['reviewer'], status: 'done', summary: '核查通过' },
          { id: 'perf', title: '性能热点评估', ownerRoleIds: ['perf-eng'], status: 'done', summary: '无明显瓶颈' },
        ],
      },
      callId: 'swarm-lead-done-2',
    }, leadCaller);
    assert.equal(leadDone.posted, true);
    const waiting = engine.getRunDetail(started.run.runId)!;
    assert.equal(waiting.run.status, 'waiting_decision');
    assert.equal(waiting.activeDecisions.length, 1);

    // User clicks request-rework -> wakes ONLY coordinator (@tech-lead), NOT all 7 roles!
    engine.observeSession({ participantKey: leadKey, client: 'antigravity', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
    const rework = engine.answerCard({
      decisionId: waiting.activeDecisions[0].decisionId,
      selectedOptionIds: ['request-rework'],
      freeformText: '再补充一项日志检查',
      surface: 'hub',
      callId: 'swarm-rework-1',
    });
    assert.equal(rework.ok, true);
    if (!rework.ok) throw new Error('expected ok');
    assert.deepEqual(rework.doorbellTargets, ['tech-lead']);
    assert.equal(engine.getRunDetail(started.run.runId)!.run.status, 'running');

    // Coordinator finishes second round -> user submits freeform-only instruction on user_gate (no option clicked)
    engine.read({ runId: started.run.runId }, leadCaller);
    const secondDone = engine.post({
      runId: started.run.runId,
      text: '已补充日志检查，请再次确认。',
      kind: 'deliverable',
      statusTag: 'done',
      expectedStageEpoch: engine.getRunDetail(started.run.runId)!.run.stageEpoch,
      callId: 'swarm-lead-done-3',
    }, leadCaller);
    assert.equal(secondDone.posted, true);
    const waiting2 = engine.getRunDetail(started.run.runId)!;
    assert.equal(waiting2.run.status, 'waiting_decision');
    assert.equal(waiting2.activeDecisions.length, 1);

    engine.observeSession({ participantKey: leadKey, client: 'antigravity', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
    const freeformRework = engine.answerCard({
      decisionId: waiting2.activeDecisions[0].decisionId,
      selectedOptionIds: [],
      freeformText: '测试一下智能编排',
      surface: 'hub',
      callId: 'swarm-rework-freeform',
    });
    assert.equal(freeformRework.ok, true);
    if (!freeformRework.ok) throw new Error('expected ok');
    assert.deepEqual(freeformRework.doorbellTargets, ['tech-lead']);
    assert.equal(freeformRework.replyPost.body, `@tech-lead 已拍板 #${waiting2.activeDecisions[0].seq}：测试一下智能编排`);
    assert.equal(engine.getRunDetail(started.run.runId)!.run.status, 'running');
    assert.equal(engine.getRunDetail(started.run.runId)!.run.stageEpoch, waiting2.run.stageEpoch + 1);
  } finally {
    engine.close();
  }
});

test('Pausing (stopping) a running session cancels pending outbox doorbells, resets working members, and resuming restores running status', () => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  try {
    const started = engine.startRun({
      title: '可手动停止的测试会话',
      requirement: '测试中途停止与恢复',
      presetId: 'swarm-auto',
    });
    const runId = started.run.runId;
    const leadKey = engine.store.getMember(runId, 'tech-lead')!.participantKey!;
    engine.observeSession({
      participantKey: leadKey,
      client: 'antigravity',
      state: 'working',
      currentActivity: '正在执行长任务',
      openRequestCount: 1,
      activeSubagentCount: 0,
    });

    const stopped = engine.updateRun(runId, { status: 'paused' });
    assert.equal(stopped.run.status, 'paused');
    const memberAfterStop = engine.store.getMember(runId, 'tech-lead')!;
    assert.equal(memberAfterStop.sessionState, 'idle');
    assert.equal(memberAfterStop.currentActivity, null);
    const pendingOutbox = engine.store.db
      .prepare(`SELECT COUNT(*) AS c FROM board_doorbell_outbox WHERE run_id=? AND status IN ('pending','leased')`)
      .get(runId) as { c: number };
    assert.equal(pendingOutbox.c, 0);

    const resumed = engine.updateRun(runId, { status: 'running' });
    assert.equal(resumed.run.status, 'running');
    assert.equal(resumed.run.autonomousWakesSinceUser, 0);
  } finally {
    engine.close();
  }
});

test('User follow-up post automatically reopens a completed Swarm run and wakes coordinator or mentioned role', () => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  try {
    const started = engine.startRun({
      title: '交付后追问回归',
      requirement: '完成首轮交付后验证用户追问可重新唤醒',
      presetId: 'swarm-auto',
    });
    const runId = started.run.runId;
    const leadKey = engine.store.getMember(runId, 'tech-lead')!.participantKey!;
    const leadCaller = { participantKey: leadKey, roleId: 'tech-lead', client: 'antigravity' as const };
    engine.read({ runId }, leadCaller);
    engine.observeSession({
      participantKey: leadKey,
      client: 'antigravity',
      state: 'idle',
      openRequestCount: 0,
      activeSubagentCount: 0,
    });

    const doneRes = engine.post({
      runId,
      text: '本轮已完成汇总，请拍板交付。',
      kind: 'deliverable',
      statusTag: 'done',
      expectedStageEpoch: 1,
      callId: 'reopen-lead-done-1',
    }, leadCaller);
    assert.equal(doneRes.posted, true);
    const waiting = engine.getRunDetail(runId)!;
    assert.equal(waiting.run.status, 'waiting_decision');

    const approved = engine.answerCard({
      decisionId: waiting.activeDecisions[0].decisionId,
      selectedOptionIds: ['approve-complete'],
      surface: 'hub',
      callId: 'reopen-approve-1',
    });
    assert.equal(approved.ok, true);
    const completed = engine.getRunDetail(runId)!;
    assert.equal(completed.run.status, 'completed');
    assert.equal(completed.run.currentStageId, null);

    // Late agent post must NOT reopen a completed run
    const lateAgent = engine.post({
      runId,
      text: '滞后补充',
      kind: 'note',
    }, leadCaller);
    assert.equal(lateAgent.posted, true);
    assert.equal(engine.getRunDetail(runId)!.run.status, 'completed');

    // User follow-up question WITHOUT @mention reopens the completed run and wakes coordinator
    const deliveriesBefore = transport.deliveries.length;
    const followUp = engine.post({
      runId,
      text: '现在的 whiteboard 权限情况是什么样的？全都是无审批吗？',
      kind: 'note',
    });
    assert.equal(followUp.posted, true);
    if (!followUp.posted) throw new Error('expected posted');
    assert.deepEqual(followUp.doorbellTargets, ['tech-lead']);
    const reopened = engine.getRunDetail(runId)!;
    assert.equal(reopened.run.status, 'running');
    assert.equal(reopened.run.currentStageId, 'swarm-collab');
    assert.equal(reopened.run.stageEpoch, completed.run.stageEpoch + 1);
    assert.equal(reopened.run.stageStartedSeq, followUp.post.seq);
    assert.equal(transport.deliveries.length, deliveriesBefore + 1);
    assert.equal(transport.deliveries.at(-1)?.roleId, 'tech-lead');

    // Coordinator can complete the reopened round and trigger user_gate cleanly again
    engine.read({ runId }, leadCaller);
    const doneAgain = engine.post({
      runId,
      text: '已解答权限问题，可再次确认关闭。',
      kind: 'deliverable',
      statusTag: 'done',
      expectedStageEpoch: reopened.run.stageEpoch,
      callId: 'reopen-lead-done-2',
    }, leadCaller);
    assert.equal(doneAgain.posted, true);
    const waitingAgain = engine.getRunDetail(runId)!;
    assert.equal(waitingAgain.run.status, 'waiting_decision');
    assert.equal(waitingAgain.activeDecisions.length, 1);

    // Approve again, then verify updateRun({ status: 'running' }) also reopens a completed run
    const approved2 = engine.answerCard({
      decisionId: waitingAgain.activeDecisions[0].decisionId,
      selectedOptionIds: ['approve-complete'],
      surface: 'hub',
      callId: 'reopen-approve-2',
    });
    assert.equal(approved2.ok, true);
    assert.equal(engine.getRunDetail(runId)!.run.status, 'completed');

    const manualReopen = engine.updateRun(runId, { status: 'running' });
    assert.equal(manualReopen.run.status, 'running');
    assert.equal(manualReopen.run.currentStageId, 'swarm-collab');
  } finally {
    engine.close();
  }
});

test('Legacy SQLite database migrates merged default roles once while preserving custom roles and existing run history', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-merge-roles-'));
  const dbPath = path.join(dir, 'board.sqlite');
  let engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
  try {
    // Simulate a legacy DB that still had the 8 pre-merge builtin roles + custom role + old presets
    const db = engine.store.db;
    db.prepare(`DELETE FROM board_meta WHERE key = 'migrated_merged_default_roles_v1'`).run();
    db.prepare(`
      INSERT OR REPLACE INTO board_role_profiles (
        role_id, title, responsibilities, client, model, reasoning_effort,
        codex_launch_mode, workspace_mode, sandbox_mode, enabled, sort_order, accent_color, avatar_url, builtin
      ) VALUES
        ('tech-lead', '技术负责人 / PM', '旧负责人职责', 'claude', 'claude-opus-4-6', null, 'auto', 'shared', 'workspace-write', 1, 1, '#3B82F6', null, 1),
        ('architect', '系统架构师', '旧架构师职责', 'antigravity', 'gemini-4-neon', 'xhigh', 'auto', 'shared', 'workspace-write', 1, 2, '#6366F1', null, 1),
        ('fact-checker', '事实审查员', '旧事实审查职责', 'codex', 'gpt-6.2-astra', 'ultra', 'auto', 'shared', 'read-only', 1, 3, '#EC4899', null, 1),
        ('reviewer', '代码与架构审查', '旧代码审查职责', 'codex', 'gpt-6.2-sol', 'high', 'auto', 'shared', 'read-only', 1, 6, '#F59E0B', null, 1),
        ('qa', '测试与验收工程师', '旧测试职责', 'codex', 'gpt-6.2-sol', 'ultra', 'auto', 'shared', 'workspace-write', 1, 7, '#14B8A6', null, 1),
        ('custom-ops', '运维专家', '发布与监控', 'codex', 'gpt-6.2-astra', 'medium', 'auto', 'shared', 'workspace-write', 1, 9, null, null, 0)
    `).run();
    db.prepare(`
      UPDATE board_workflow_presets
      SET stages_json = ?
      WHERE preset_id = 'parallel-feature'
    `).run(JSON.stringify([
      { id: 'design', title: '1. 方案设计', roleIds: ['architect'], handoff: 'auto_on_done' },
      { id: 'parallel-build', title: '2. 并行开发', roleIds: ['backend', 'frontend'], handoff: 'auto_on_done' },
      { id: 'verify', title: '3. 联调验收', roleIds: ['qa'], handoff: 'user_gate' },
    ]));
    db.prepare(`
      INSERT INTO board_workflow_presets (
        preset_id, name, description, builtin, mode, coordinator_role_id, include_all_enabled_roles, max_autonomous_turns, stages_json
      ) VALUES ('custom-wf', '自定义流程', '含旧角色', 0, 'pipeline', 'architect', 0, 0, ?)
    `).run(JSON.stringify([
      { id: 's1', title: '设计', roleIds: ['architect', 'tech-lead'], handoff: 'auto_on_done' },
      { id: 's2', title: '核验', roleIds: ['fact-checker', 'reviewer', 'qa'], handoff: 'user_gate' },
    ]));
    engine.close();

    // Reopen -> migration runs once
    engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
    const wf = engine.listWorkflows({ includeDisabledRoles: true });
    assert.deepEqual(
      wf.roles.map(r => r.roleId),
      ['tech-lead', 'backend', 'frontend', 'reviewer', 'investigator', 'custom-ops'],
    );
    const lead = wf.roles.find(r => r.roleId === 'tech-lead')!;
    assert.equal(lead.title, '技术负责人 / 架构师');
    assert.equal(lead.client, 'antigravity');
    assert.equal(lead.model, 'gemini-4-neon');
    assert.equal(lead.reasoningEffort, 'xhigh');

    const reviewer = wf.roles.find(r => r.roleId === 'reviewer')!;
    assert.equal(reviewer.title, '审查与测试验收');
    assert.equal(reviewer.client, 'codex');
    assert.equal(reviewer.model, 'gpt-6.2-sol');
    assert.equal(reviewer.reasoningEffort, 'high');

    const parallel = wf.presets.find(p => p.presetId === 'parallel-feature')!;
    assert.deepEqual(parallel.stages.map(s => s.roleIds), [['tech-lead'], ['backend', 'frontend'], ['reviewer']]);

    const customWf = wf.presets.find(p => p.presetId === 'custom-wf')!;
    assert.equal(customWf.coordinatorRoleId, 'tech-lead');
    assert.deepEqual(customWf.stages.map(s => s.roleIds), [['tech-lead'], ['reviewer']]);

    // Subsequent user edits must NOT be overwritten on restart
    engine.updateRoleProfile({ roleId: 'tech-lead', model: 'gemini-4-carbon', reasoningEffort: 'high' });
    engine.close();
    engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
    const leadAfterRestart = engine.listWorkflows({ includeDisabledRoles: true }).roles.find(r => r.roleId === 'tech-lead')!;
    assert.equal(leadAfterRestart.model, 'gemini-4-carbon');
    assert.equal(leadAfterRestart.reasoningEffort, 'high');
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Swarm review/verification roles and non-coordinator changes-requested route exclusively to coordinator without waking or blocking implementers', () => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  try {
    const started = engine.startRun({
      title: '审查路由收口验证',
      requirement: '验证审查与测试建议强制先过主导人',
      presetId: 'swarm-auto',
    });
    const runId = started.run.runId;
    const leadKey = engine.store.getMember(runId, 'tech-lead')!.participantKey!;
    const leadCaller = { participantKey: leadKey, roleId: 'tech-lead', client: 'antigravity' as const };
    engine.read({ runId }, leadCaller);

    // Coordinator dispatches @backend, @reviewer, and cloned @reviewer-1
    const dispatch = engine.post({
      runId,
      text: '@backend @reviewer @reviewer-1 开始并行协作',
      kind: 'note',
    }, leadCaller);
    assert.ok(dispatch.posted);
    assert.deepEqual(dispatch.doorbellTargets.sort(), ['backend', 'reviewer', 'reviewer-1']);

    const backendKey = engine.store.getMember(runId, 'backend')!.participantKey!;
    const backendCaller = { participantKey: backendKey, roleId: 'backend', client: 'codex' as const };
    const reviewerKey = engine.store.getMember(runId, 'reviewer')!.participantKey!;
    const reviewerCaller = { participantKey: reviewerKey, roleId: 'reviewer', client: 'codex' as const };
    const reviewer1Key = engine.store.getMember(runId, 'reviewer-1')!.participantKey!;
    const reviewer1Caller = { participantKey: reviewer1Key, roleId: 'reviewer-1', client: 'codex' as const };
    engine.read({ runId }, backendCaller);
    engine.read({ runId }, reviewerCaller);
    engine.read({ runId }, reviewer1Caller);

    // Backend submits work
    const implPost = engine.post({
      runId,
      text: '后端主体已完成',
      kind: 'deliverable',
      statusTag: 'done',
      expectedStageEpoch: 1,
      callId: 'gate-impl-1',
    }, backendCaller);
    assert.ok(implPost.posted);
    engine.read({ runId }, reviewerCaller);
    engine.read({ runId }, reviewer1Caller);

    // 1) @reviewer posts [changes-requested] mentioning @frontend, @backend, and @tech-lead -> MUST route ONLY to @tech-lead!
    const reviewReject = engine.post({
      runId,
      text: '@tech-lead @frontend @backend 发现极端边界，建议返工',
      kind: 'deliverable',
      statusTag: 'changes-requested',
      mentions: ['@tech-lead', '@frontend', '@backend'],
      replyTo: implPost.post.seq,
      expectedStageEpoch: 1,
      callId: 'gate-review-reject',
    }, reviewerCaller);
    assert.ok(reviewReject.posted);
    assert.deepEqual(reviewReject.post.mentions, ['@tech-lead']);
    assert.deepEqual(reviewReject.doorbellTargets, ['tech-lead']);
    assert.equal(engine.store.getMember(runId, 'frontend')!.materialization, 'standby');

    // 2) @reviewer posts a plain note replying to @backend & mentioning @frontend -> STILL routes ONLY to @tech-lead!
    const reviewNote = engine.post({
      runId,
      text: '@frontend @backend 补充一条边缘备注',
      kind: 'note',
      replyTo: implPost.post.seq,
    }, reviewerCaller);
    assert.ok(reviewNote.posted);
    assert.deepEqual(reviewNote.post.mentions, ['@tech-lead']);
    assert.deepEqual(reviewNote.doorbellTargets, ['tech-lead']);

    // Editing @reviewer's unread note to add @frontend keeps mentions gated to @tech-lead and locks once @tech-lead pulls it
    const editedReviewNote = engine.edit({
      runId,
      seq: reviewNote.post.seq,
      text: '@frontend @backend 再加一条边缘备注',
    }, reviewerCaller);
    assert.ok(editedReviewNote.ok);
    assert.deepEqual(editedReviewNote.post.mentions, ['@tech-lead']);
    assert.equal(engine.store.getMember(runId, 'frontend')!.materialization, 'standby');

    // 3) Cloned @reviewer-1 posts [done] mentioning @frontend -> STILL routes ONLY to @tech-lead!
    const cloneDone = engine.post({
      runId,
      text: '@frontend @backend 复验记录',
      kind: 'deliverable',
      statusTag: 'done',
      mentions: ['@frontend', '@backend'],
      expectedStageEpoch: 1,
      callId: 'gate-clone-done',
    }, reviewer1Caller);
    assert.ok(cloneDone.posted);
    assert.deepEqual(cloneDone.post.mentions, ['@tech-lead']);
    assert.deepEqual(cloneDone.doorbellTargets, ['tech-lead']);

    // 4) Non-review worker (@backend) posting [changes-requested] mentioning @frontend -> ALSO routes ONLY to @tech-lead!
    const peerReject = engine.post({
      runId,
      text: '@frontend 这里契约不对请返工',
      kind: 'deliverable',
      statusTag: 'changes-requested',
      expectedStageEpoch: 1,
      callId: 'gate-peer-reject',
    }, backendCaller);
    assert.ok(peerReject.posted);
    assert.deepEqual(peerReject.post.mentions, ['@tech-lead']);
    assert.deepEqual(peerReject.doorbellTargets, ['tech-lead']);
    assert.equal(engine.store.getMember(runId, 'frontend')!.materialization, 'standby');

    // 5) Backend submitting [done] is NOT blocked by @reviewer's coordinator-gated posts mentioning @backend!
    const backendSecondDone = engine.post({
      runId,
      text: '独立子项完成',
      kind: 'deliverable',
      statusTag: 'done',
      expectedStageEpoch: 1,
      callId: 'gate-impl-2',
    }, backendCaller);
    assert.ok(backendSecondDone.posted, 'Coordinator-gated review posts must not trigger UNREAD_BOARD_UPDATES for un-dispatched implementers');

    // 6) Normal peer handoff (kind='note' from @backend to @frontend) STILL wakes @frontend directly!
    const peerNote = engine.post({
      runId,
      text: '@frontend 接口字段已就绪，可直接对接',
      kind: 'note',
    }, backendCaller);
    assert.ok(peerNote.posted);
    assert.deepEqual(peerNote.doorbellTargets, ['frontend']);
    assert.equal(engine.store.getMember(runId, 'frontend')!.materialization, 'bound');

    // 7) Once @tech-lead reads @reviewer's note, in-place edit is properly locked (ALREADY_PULLED)
    engine.read({ runId }, leadCaller);
    const lockedEdit = engine.edit({
      runId,
      seq: reviewNote.post.seq,
      text: '尝试修改已读审查帖',
    }, reviewerCaller);
    assert.ok(!lockedEdit.ok && lockedEdit.code === 'ALREADY_PULLED');
  } finally {
    engine.close();
  }
});
