import assert from 'node:assert/strict';
import test from 'node:test';
import { BoardEngine, InMemoryDoorbellTransport } from '../src/index.js';

test('Swarm preset enrolls fact-checker and custom roles, wakes only coordinator, supports dynamic parallel dispatch, swarmPlan, auto-return, and coordinator user_gate', () => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  try {
    // Default roles include fact-checker (read-only Codex)
    const wf = engine.listWorkflows({ includeDisabledRoles: true });
    const factChecker = wf.roles.find(r => r.roleId === 'fact-checker');
    assert.ok(factChecker, 'fact-checker should be a built-in default role');
    assert.equal(factChecker.client, 'codex');
    assert.equal(factChecker.sandboxMode, 'read-only');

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
    assert.ok(started.members.some(m => m.roleId === 'fact-checker'));
    assert.ok(started.members.some(m => m.roleId === 'perf-eng'));

    // Only coordinator (@tech-lead) wakes at start; all others remain standby
    assert.deepEqual(transport.spawns.map(s => s.roleId), ['tech-lead']);
    const leadKey = engine.store.getMember(started.run.runId, 'tech-lead')!.participantKey!;
    const leadCaller = { participantKey: leadKey, roleId: 'tech-lead', client: 'antigravity' as const };
    engine.read({ runId: started.run.runId }, leadCaller);
    engine.observeSession({ participantKey: leadKey, client: 'antigravity', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });

    // Coordinator publishes swarmPlan and dynamically dispatches @fact-checker + @perf-eng in parallel
    const dispatchRes = engine.post({
      runId: started.run.runId,
      text: '@fact-checker 请核查仓库代码事实；@perf-eng 请同步评估性能瓶颈。',
      kind: 'deliverable',
      swarmPlan: {
        goal: '核查代码事实并评估性能',
        groups: [
          { id: 'fact', title: '源码事实核查', ownerRoleIds: ['fact-checker'], status: 'in_progress', summary: '核对 schema 与引擎逻辑' },
          { id: 'perf', title: '性能热点评估', ownerRoleIds: ['perf-eng'], status: 'in_progress', summary: '排查渲染与 WAL 开销' },
        ],
      },
      callId: 'swarm-dispatch-1',
    }, leadCaller);
    assert.equal(dispatchRes.posted, true);
    if (!dispatchRes.posted) throw new Error('expected posted');
    assert.deepEqual(dispatchRes.doorbellTargets.sort(), ['fact-checker', 'perf-eng']);

    const afterDispatch = engine.getRunDetail(started.run.runId)!;
    assert.equal(afterDispatch.run.swarmPlan?.groups.length, 2);
    assert.equal(afterDispatch.run.swarmPlan?.groups[0].summary, '核对 schema 与引擎逻辑');

    // Worker (@fact-checker) posts [done] WITHOUT mentioning @tech-lead -> does NOT close the run, auto-returns to coordinator!
    const fcKey = engine.store.getMember(started.run.runId, 'fact-checker')!.participantKey!;
    const fcCaller = { participantKey: fcKey, roleId: 'fact-checker', client: 'codex' as const };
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
          { id: 'fact', title: '源码事实核查', ownerRoleIds: ['fact-checker'], status: 'done', summary: '核查通过' },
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
