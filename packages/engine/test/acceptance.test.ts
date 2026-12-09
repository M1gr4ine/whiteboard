import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  type BoardDeltaEvent,
  type ProviderCapability,
} from '@whiteboard/protocol';
import {
  BoardEngine,
  BoardEngineError,
  DEMO_RUN_IDS,
  InMemoryDoorbellTransport,
} from '../src/index.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

function createTestEngine(options?: {
  platform?: NodeJS.Platform;
  now?: () => number;
  dbPath?: string;
  providerCapabilities?: ProviderCapability[];
}) {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({
    dbPath: options?.dbPath ?? ':memory:',
    transport,
    platform: options?.platform ?? 'win32',
    now: options?.now,
    providerCapabilities: options?.providerCapabilities,
    autoSeedIfEmpty: false,
  });
  installLegacyPresets(engine);
  return { engine, transport };
}

describe('Whiteboard BoardEngine — Mandatory Acceptance Suite (AGENT_SPEC.md §7 + Astra Review)', () => {
  /* ------------------------------------------------------------------------ */
  /* Test 1 — Opt-In Isolation                                                */
  /* ------------------------------------------------------------------------ */
  it('Test 1 — Opt-In Isolation: standalone sessions never enter board_runs or receive doorbells', () => {
    const { engine, transport } = createTestEngine();
    const events: BoardDeltaEvent[] = [];
    engine.subscribe((e) => events.push(e));

    engine.observeSession({
      participantKey: 'claude:standalone-01',
      client: 'claude',
      model: 'claude-sonnet-4-6',
      projectName: 'agent-hud-open',
      workspaceCwd: 'f:\\Applications\\agent-hud-open',
      state: 'working',
      openRequestCount: 0,
      activeSubagentCount: 0,
      tokensTotal: 15_000,
      costMicrosUsd: 75_000,
    });
    engine.observeSession({
      participantKey: 'codex:standalone-02',
      client: 'codex',
      model: 'gpt-6.2-astra',
      projectName: 'whiteboard',
      workspaceCwd: 'f:\\Applications\\whiteboard',
      state: 'idle',
      openRequestCount: 0,
      activeSubagentCount: 0,
      tokensTotal: 32_000,
      costMicrosUsd: 160_000,
    });
    engine.observeSession({
      participantKey: 'claude:standalone-01',
      client: 'claude',
      model: 'claude-sonnet-4-6',
      projectName: 'agent-hud-open',
      workspaceCwd: 'f:\\Applications\\agent-hud-open',
      state: 'idle',
      openRequestCount: 0,
      activeSubagentCount: 0,
    });

    assert.equal(engine.store.countRuns(), 0, 'board_runs must remain empty');
    assert.equal(engine.listRuns().total, 0);
    assert.equal(transport.spawns.length, 0, 'zero spawns should occur');
    assert.equal(transport.deliveries.length, 0, 'zero doorbells should fire');
    assert.equal(events.length, 0, 'zero board delta events should emit');

    const standalone = engine.getStandaloneSessions();
    assert.equal(standalone.length, 2);
    assert.ok(standalone.every((s) => s.isolatedFromBoards === true));

    engine.close();
  });

  /* ------------------------------------------------------------------------ */
  /* Test 2 — Pull-Horizon Edit -> Retract -> Pre-[done] Guard + K1/K2 Race   */
  /* ------------------------------------------------------------------------ */
  it('Test 2 — Pull-Horizon Edit -> Retract -> Pre-[done] Guard + K1/K2 Blind-Race + IDEMPOTENCY_CONFLICT', () => {
    const { engine } = createTestEngine();

    const start = engine.startRun(
      {
        title: 'Run r1 — Pull Horizon',
        requirement: 'Build reliable pull-on-demand timeliness engine',
        presetId: 'quick-fix',
        bindCallerAs: 'backend',
        callId: 'start-r1',
      },
      { participantKey: 'codex:be-1', roleId: 'backend', client: 'codex' },
    );
    const runId = start.run.runId;

    // Idempotent startRun replay with same params
    const startReplay = engine.startRun(
      {
        title: 'Run r1 — Pull Horizon',
        requirement: 'Build reliable pull-on-demand timeliness engine',
        presetId: 'quick-fix',
        bindCallerAs: 'backend',
        callId: 'start-r1',
      },
      { participantKey: 'codex:be-1', roleId: 'backend', client: 'codex' },
    );
    assert.equal(startReplay.run.runId, runId);
    assert.equal(startReplay.idempotentReplay, true);

    // Mismatched params with same callId -> IDEMPOTENCY_CONFLICT
    assert.throws(
      () =>
        engine.startRun(
          {
            title: 'Different Title',
            requirement: 'Different requirement',
            presetId: 'quick-fix',
            bindCallerAs: 'backend',
            callId: 'start-r1',
          },
          { participantKey: 'codex:be-1', roleId: 'backend', client: 'codex' },
        ),
      (err: unknown) =>
        err instanceof BoardEngineError && err.code === 'IDEMPOTENCY_CONFLICT',
    );

    assert.equal(engine.store.getMember(runId, 'backend')?.lastPulledSeq, 1);

    // While @backend is working, @user posts #2, edits #2 in-place, posts #3, retracts #3
    const p2 = engine.post({
      runId,
      asRoleId: 'user',
      text: 'Initial user note #2',
      kind: 'note',
    });
    assert.equal(p2.posted, true);
    assert.equal(p2.post.seq, 2);
    assert.equal(p2.post.canEditInPlace, true);

    // Human GUI inspection (getRunDetail) must NEVER lock #2!
    const guiDetail = engine.getRunDetail(runId);
    assert.equal(
      guiDetail?.posts.find((p) => p.seq === 2)?.canEditInPlace,
      true,
    );

    const edit2 = engine.edit({
      runId,
      seq: 2,
      text: 'Updated user note #2 (edited before pull)',
    });
    assert.equal(edit2.ok, true);
    assert.equal(edit2.post.status, 'edited');

    const p3 = engine.post({
      runId,
      asRoleId: 'user',
      text: 'Accidental note #3 to be retracted',
      kind: 'note',
    });
    assert.equal(p3.posted, true);
    assert.equal(p3.post.seq, 3);

    const retract3 = engine.retract({ runId, seq: 3 });
    assert.equal(retract3.ok, true);

    const events: BoardDeltaEvent[] = [];
    engine.subscribe((e) => events.push(e));

    // K1: @backend calls board_post(statusTag: 'done') WITHOUT reading first
    const k1 = engine.post(
      {
        text: 'Backend finished implementation',
        kind: 'deliverable',
        statusTag: 'done',
        expectedStageEpoch: 1,
        callId: 'done-k1',
      },
      // Omit runId to also verify auto-resolution via participantKey!
      { participantKey: 'codex:be-1', client: 'codex' },
    );

    assert.equal(k1.posted, false);
    assert.equal(k1.code, 'UNREAD_BOARD_UPDATES');
    assert.equal(k1.unreadPosts.length, 1);
    assert.equal(k1.unreadPosts[0].seq, 2);
    assert.equal(
      k1.unreadPosts[0].body,
      'Updated user note #2 (edited before pull)',
    );
    assert.equal(
      k1.unreadPosts.some((p) => p.seq === 3),
      false,
      'retracted #3 must NEVER be returned',
    );
    assert.equal(k1.lastPulledSeq, 2, 'last_pulled_seq must advance to 2');
    assert.ok(k1.pullAckToken, 'UNREAD_BOARD_UPDATES must mint pullAckToken');
    assert.equal(engine.store.getMember(runId, 'backend')?.lastPulledSeq, 2);
    assert.ok(
      events.some(
        (e) =>
          e.type === 'MemberPulled' &&
          e.roleId === 'backend' &&
          e.prevLastPulledSeq === 1 &&
          e.lastPulledSeq === 2 &&
          typeof e.revision === 'number',
      ),
      'MemberPulled delta must fire with persisted board_changes revision',
    );

    // K1 retry with exact same callId -> replays cached UNREAD_BOARD_UPDATES
    const k1Replay = engine.post(
      {
        runId,
        text: 'Backend finished implementation',
        kind: 'deliverable',
        statusTag: 'done',
        expectedStageEpoch: 1,
        callId: 'done-k1',
      },
      { participantKey: 'codex:be-1', client: 'codex' },
    );
    assert.equal(k1Replay.posted, false);
    assert.equal(k1Replay.code, 'UNREAD_BOARD_UPDATES');
    assert.equal(k1Replay.idempotentReplay, true);
    assert.equal(k1Replay.pullAckToken, k1.pullAckToken);

    // Reusing 'done-k1' with different text -> IDEMPOTENCY_CONFLICT!
    const k1Conflict = engine.post(
      {
        runId,
        text: 'Tampered payload reusing K1 callId',
        kind: 'deliverable',
        statusTag: 'done',
        expectedStageEpoch: 1,
        callId: 'done-k1',
      },
      { participantKey: 'codex:be-1', client: 'codex' },
    );
    assert.equal(k1Conflict.posted, false);
    assert.equal(k1Conflict.code, 'IDEMPOTENCY_CONFLICT');

    // BLIND CONCURRENT K2 RACE:
    // Another call with NEW callId 'done-k2' that did NOT receive K1's pullAckToken
    // and did NOT call board_read MUST STILL BE BLOCKED even though last_pulled_seq == 2!
    const k2Blind = engine.post(
      {
        runId,
        text: 'Blind K2 attempting to slip past K1 rejection',
        kind: 'deliverable',
        statusTag: 'done',
        expectedStageEpoch: 1,
        callId: 'done-k2-blind',
      },
      { participantKey: 'codex:be-1', client: 'codex' },
    );
    assert.equal(k2Blind.posted, false);
    assert.equal(k2Blind.code, 'UNREAD_BOARD_UPDATES');
    assert.equal(k2Blind.unreadPosts.some((p) => p.seq === 2), true);

    // Suppose a NEW @user note #4 arrives AFTER K1 — even presenting K1's valid pullAckToken
    // MUST re-evaluate unread inside BEGIN IMMEDIATE and reject with #4 + fresh token!
    const p4 = engine.post({
      runId,
      asRoleId: 'user',
      text: 'Late breaking note #4 after K1',
      kind: 'note',
    });
    assert.equal(p4.posted, true);
    assert.equal(p4.post.seq, 4);

    const k3WithOldToken = engine.post(
      {
        runId,
        text: 'Attempt with K1 token after #4 arrived',
        kind: 'deliverable',
        statusTag: 'done',
        expectedStageEpoch: 1,
        pullAckToken: k1.pullAckToken,
        callId: 'done-k3',
      },
      { participantKey: 'codex:be-1', client: 'codex' },
    );
    assert.equal(k3WithOldToken.posted, false);
    assert.equal(k3WithOldToken.code, 'UNREAD_BOARD_UPDATES');
    assert.equal(k3WithOldToken.unreadPosts.length, 1);
    assert.equal(k3WithOldToken.unreadPosts[0].seq, 4);
    assert.ok(
      k3WithOldToken.pullAckToken &&
        k3WithOldToken.pullAckToken !== k1.pullAckToken,
      'Fresh pullAckToken must be minted when new unread arrives',
    );

    // Now retry with NEW callId 'done-k4' AND the fresh pullAckToken -> SUCCEEDS!
    const k4Success = engine.post(
      {
        runId,
        text: 'Backend incorporated #2 and #4 and completed implementation. @reviewer ready.',
        kind: 'deliverable',
        statusTag: 'done',
        expectedStageEpoch: 1,
        pullAckToken: k3WithOldToken.pullAckToken,
        callId: 'done-k4',
      },
      { participantKey: 'codex:be-1', client: 'codex' },
    );
    assert.equal(k4Success.posted, true);
    assert.equal(k4Success.post.seq, 5);
    assert.equal(k4Success.post.statusTag, 'done');
    assert.equal(
      engine.store.getMember(runId, 'backend')?.pendingPullAckToken,
      null,
      'pending_pull_ack_token must be cleared after acked commit',
    );

    engine.close();
  });

  /* ------------------------------------------------------------------------ */
  /* Test 3 — Partial Pull Supersede, Dead-Chain & Point-Read Contiguity      */
  /* ------------------------------------------------------------------------ */
  it('Test 3 — Partial Pull Supersede, Dead-Chain Rule & Point-Read #20 Not Masking #5', () => {
    const { engine } = createTestEngine();

    const start = engine.startRun(
      {
        title: 'Run r2 — Dead Chain & Point Pull',
        requirement: 'Verify partial pull supersede, dead-chain elimination, and point-pull contiguity',
        presetId: 'parallel-feature',
        bindCallerAs: 'tech-lead',
      },
      {
        participantKey: 'antigravity:lead-1',
        roleId: 'tech-lead',
        client: 'antigravity',
      },
    );
    const runId = start.run.runId;

    // Advance from Stage 1 (design) -> Stage 2 (parallel-build: [backend, frontend])
    const archDone = engine.post(
      {
        runId,
        text: 'Design complete (#2). @backend @frontend start build.',
        kind: 'deliverable',
        statusTag: 'done',
        expectedStageEpoch: 1,
        callId: 'acceptance-350',
      },
      { participantKey: 'antigravity:lead-1', client: 'antigravity' },
    );
    assert.equal(archDone.posted, true);
    assert.equal(archDone.post.seq, 2);

    // @frontend pulls only #1
    engine.read({ runId, asRoleId: 'frontend', since: 0, limit: 1 });
    assert.equal(engine.store.getMember(runId, 'frontend')?.lastPulledSeq, 1);

    // Filler #3 so target post is literally #4 matching AGENT_SPEC.md §7.3
    engine.post({
      runId,
      asRoleId: 'tech-lead',
      text: 'Note #3 before contract addendum',
      kind: 'note',
    });

    // Post #4 targeting @backend and @frontend
    const p4 = engine.post({
      runId,
      asRoleId: 'user',
      text: '@backend @frontend Contract addendum #4',
      kind: 'note',
    });
    assert.equal(p4.posted, true);
    assert.equal(p4.post.seq, 4);

    // @backend pulls through #4; @frontend remains at 1
    const beRead = engine.read({ runId, asRoleId: 'backend' });
    assert.equal(beRead.lastPulledSeq, 4);
    assert.equal(engine.store.getMember(runId, 'frontend')?.lastPulledSeq, 1);

    // Retracting #4 fails with ALREADY_PULLED
    const retract4 = engine.retract({ runId, seq: 4 });
    assert.equal(retract4.ok, false);
    assert.equal(retract4.code, 'ALREADY_PULLED');
    assert.deepEqual(retract4.pulledByRoleIds, ['backend']);

    // Post #5 superseding #4
    const p5 = engine.post({
      runId,
      asRoleId: 'user',
      text: '@backend @frontend Superseding addendum #5',
      kind: 'note',
      supersedes: 4,
    });
    assert.equal(p5.posted, true);
    assert.equal(p5.post.seq, 5);

    // Conditional supersede guard: attempting to branch a second supersede off already-superseded #4 MUST fail!
    assert.throws(
      () =>
        engine.post({
          runId,
          asRoleId: 'user',
          text: 'Illegal branching supersede off #4',
          kind: 'note',
          supersedes: 4,
        }),
      (err: unknown) =>
        err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
    );

    // Retract #5 before @frontend reads -> ENTIRE chain 4 -> 5 is dead!
    const retract5 = engine.retract({ runId, seq: 5 });
    assert.equal(retract5.ok, true);

    const feRead = engine.read({ runId, asRoleId: 'frontend', since: 1 });
    const returnedSeqs = feRead.posts.map((p) => p.seq);
    assert.equal(returnedSeqs.includes(4), false, 'NEVER resurrect #4');
    assert.equal(returnedSeqs.includes(5), false, 'NEVER return retracted #5');

    // Verify point-read #20 does NOT mask unread #7!
    const runPoint = engine.startRun({
      title: 'Point-Read Contiguity Run',
      requirement: 'Ensure point reading #20 never jumps last_pulled_seq across #5',
      presetId: 'quick-fix',
      bindCallerAs: 'backend',
    }, { participantKey: 'codex:be-point', roleId: 'backend', client: 'codex' });
    const prId = runPoint.run.runId;

    // Create posts #2..#20, with an important @user note at #5 and #20
    for (let seq = 2; seq <= 20; seq++) {
      if (seq === 5) {
        engine.post({
          runId: prId,
          asRoleId: 'user',
          text: '@backend Critical requirement at #5!',
          kind: 'note',
        });
      } else if (seq === 20) {
        engine.post({
          runId: prId,
          asRoleId: 'user',
          text: '@backend Footer note at #20',
          kind: 'note',
        });
      } else {
        engine.post({
          runId: prId,
          asRoleId: 'backend',
          text: `Self note #${seq}`,
          kind: 'note',
        });
      }
    }

    // @backend point-reads ONLY #20 while last_pulled_seq == 1
    const ptRead = engine.read({ runId: prId, asRoleId: 'backend', seqs: [20] });
    assert.equal(ptRead.posts.length, 1);
    assert.equal(ptRead.posts[0].seq, 20);
    assert.equal(
      engine.store.getMember(prId, 'backend')?.lastPulledSeq,
      1,
      'Point-reading #20 MUST NOT jump last_pulled_seq across #5!',
    );
    assert.deepEqual(
      engine.store.getMember(prId, 'backend')?.pointPulledSeqs,
      [20],
    );

    // Attempting [done] MUST still be blocked by unread #5 (and NOT include already-point-read #20)
    const blockedBy5 = engine.post({
      runId: prId,
      asRoleId: 'backend',
      text: 'Trying to finish without reading #5',
      kind: 'deliverable',
      statusTag: 'done',
      expectedStageEpoch: 1,
      callId: 'acceptance-479',
    });
    assert.equal(blockedBy5.posted, false);
    assert.equal(blockedBy5.code, 'UNREAD_BOARD_UPDATES');
    assert.deepEqual(
      blockedBy5.unreadPosts.map((p) => p.seq),
      [5],
      '#5 must still block [done] while point-read #20 is excluded',
    );

    assert.equal(engine.store.getMember(prId, 'backend')?.lastPulledSeq, 1);
    engine.read({runId: prId, asRoleId:'backend', seqs:[2,3,4]});
    // Contiguous prefix merge test: point-reading [6, 7] when last_pulled_seq == 5 merges cleanly to 7!
    engine.read({ runId: prId, asRoleId: 'backend', seqs: [6, 7] });
    assert.equal(engine.store.getMember(prId, 'backend')?.lastPulledSeq, 7);
    assert.deepEqual(
      engine.store.getMember(prId, 'backend')?.pointPulledSeqs,
      [20],
    );

    engine.close();
  });

  /* ------------------------------------------------------------------------ */
  /* Test 4 — Parallel Join Barrier, Stage Epoch Rollback & Atomic Decision   */
  /* ------------------------------------------------------------------------ */
  it('Test 4 — Parallel Join Barrier, Stage Epoch Rollback, Atomic Decision Race & Outbox', async () => {
    const { engine, transport } = createTestEngine();

    const start = engine.startRun(
      {
        title: 'Run r3 — Join Barrier & Decision Race',
        requirement: 'Test parallel stage [backend, frontend] -> reviewer and atomic decision race',
        presetId: 'parallel-feature',
        bindCallerAs: 'tech-lead',
      },
      {
        participantKey: 'antigravity:lead-race',
        roleId: 'tech-lead',
        client: 'antigravity',
      },
    );
    const runId = start.run.runId;
    assert.equal(start.run.stageEpoch, 1);

    // Advance from Stage 1 (design, epoch 1) -> Stage 2 (parallel-build, epoch 2)
    const archDone = engine.post(
      {
        runId,
        text: 'Design signed off. Moving to parallel implementation.',
        kind: 'deliverable',
        statusTag: 'done',
        expectedStageEpoch: 1,
        callId: 'acceptance-528',
      },
      { participantKey: 'antigravity:lead-race', client: 'antigravity' },
    );
    assert.equal(archDone.posted, true);
    assert.equal(archDone.stageAdvanced?.toStageId, 'parallel-build');
    assert.equal(archDone.stageAdvanced?.stageEpoch, 2);
    assert.equal(engine.store.getRun(runId)?.stageStartedSeq, archDone.post.seq);

    // @backend and @frontend spawned; @reviewer MUST STILL BE standby!
    assert.equal(engine.store.getMember(runId, 'backend')?.materialization, 'bound');
    assert.equal(engine.store.getMember(runId, 'frontend')?.materialization, 'bound');
    assert.equal(engine.store.getMember(runId, 'reviewer')?.materialization, 'standby');

    // Post a stage-scoped TTL note in Stage 2 (epoch 2) to verify rollback NEVER resurrects it!
    const stageScopedNote = engine.post({
      runId,
      asRoleId: 'user',
      text: '@backend @frontend Stage 2 epoch-2 ephemeral hint',
      kind: 'note',
      expireAfterCurrentStage: true,
    });
    assert.equal(stageScopedNote.posted, true);
    assert.equal(stageScopedNote.post.expireAfterStageEpoch, 2);

    // Both @backend and @frontend pull context
    const beRead2 = engine.read({ runId, asRoleId: 'backend' });
    const feRead2 = engine.read({ runId, asRoleId: 'frontend' });
    assert.equal(beRead2.stageEpoch, 2);
    assert.equal(feRead2.stageEpoch, 2);

    const spawnsBeforeBackendDone = transport.spawns.length;

    // @backend posts [done] targeting @reviewer (before @frontend finishes)
    const beDone = engine.post({
      runId,
      asRoleId: 'backend',
      text: 'Backend API complete. @reviewer will be notified once frontend joins.',
      kind: 'deliverable',
      statusTag: 'done',
      callId: 'acceptance-567',
      expectedStageEpoch: 2,
    });
    assert.equal(beDone.posted, true);
    assert.equal(beDone.stageAdvanced, undefined);
    assert.equal(beDone.joinBarrierState?.isUnlocked, false);
    assert.equal(beDone.joinBarrierState?.stageEpoch, 2);
    assert.deepEqual(beDone.joinBarrierState?.completedRoleIds, ['backend']);
    assert.deepEqual(beDone.joinBarrierState?.pendingRoleIds, ['frontend']);
    assert.equal(engine.store.getMember(runId, 'reviewer')?.materialization, 'standby');
    assert.equal(transport.spawns.length, spawnsBeforeBackendDone);

    // Peer non-interference: @frontend posts [done] WITHOUT reading @backend's post!
    const feDone = engine.post({
      runId,
      asRoleId: 'frontend',
      text: 'Frontend UI complete and aligned.',
      kind: 'deliverable',
      statusTag: 'done',
      callId: 'acceptance-585',
      expectedStageEpoch: 2,
    });
    assert.equal(feDone.posted, true);
    assert.equal(feDone.stageAdvanced?.fromStageId, 'parallel-build');
    assert.equal(feDone.stageAdvanced?.toStageId, 'verify');
    assert.equal(feDone.stageAdvanced?.stageEpoch, 3);

    // Stage 3 (`verify`, epoch 3) unlocked -> @reviewer lazily spawned!
    const reviewerMember = engine.store.getMember(runId, 'reviewer')!;
    assert.equal(reviewerMember.materialization, 'bound');
    assert.ok(reviewerMember.participantKey);
    const reviewerSpawnPayload = transport.spawns.find((s) => s.roleId === 'reviewer');
    assert.equal(reviewerSpawnPayload?.model, 'gpt-6.2-sol');

    // Stage rollback via [changes-requested] -> back to parallel-build with stage_epoch = 4!
    const qaRework = engine.post({
      runId,
      asRoleId: 'reviewer',
      text: '@backend Found edge case in refresh window; rolling back for quick fix.',
      kind: 'deliverable',
      statusTag: 'changes-requested',
      expectedStageEpoch: 3,
    });
    assert.equal(qaRework.posted, true);
    assert.equal(qaRework.stageAdvanced?.toStageId, 'parallel-build');
    assert.equal(qaRework.stageAdvanced?.stageEpoch, 4);
    assert.equal(engine.store.getRun(runId)?.stageStartedSeq, qaRework.post.seq);

    // 1) Stale delayed [done] with old expectedStageEpoch (2) MUST be rejected with STALE_STAGE!
    const staleDone = engine.post({
      runId,
      asRoleId: 'backend',
      text: 'Stale delayed [done] from epoch 2',
      kind: 'deliverable',
      statusTag: 'done',
      callId: 'acceptance-620',
      expectedStageEpoch: 2,
    });
    assert.equal(staleDone.posted, false);
    assert.equal(staleDone.code, 'STALE_STAGE');
    assert.equal(staleDone.currentStageEpoch, 4);

    // 2) Stage-scoped TTL note from epoch 2 MUST NOT resurrect after rollback to stage 2 (epoch 4)!
    const beReadRollback = engine.read({ runId, asRoleId: 'backend' });
    assert.equal(
      beReadRollback.posts.some((p) => p.seq === stageScopedNote.post.seq),
      false,
      'Expired epoch-2 stage TTL note must NEVER resurrect on stage rollback',
    );
    assert.equal(
      engine.store.getPost(runId, stageScopedNote.post.seq)?.status,
      'expired',
    );

    // 3) Join Barrier in epoch 4 must NOT count epoch-2 [done] posts!
    assert.deepEqual(
      beReadRollback.joinBarrierState?.completedRoleIds,
      [],
      'Old epoch-2 [done] posts must not satisfy epoch-4 Join Barrier',
    );

    // Atomic Multi-Surface Decision Race + Loser Budget Protection + Outbox Delivery:
    engine.store.withWriteTransaction(() => {
      engine.store.updateRun(runId, { autonomousWakesSinceUser: 7 });
    });

    const askRes = engine.askUser({
      runId,
      asRoleId: 'reviewer',
      question: 'Should we ship with strict CSP headers enabled in dev preview?',
      whyAsking: 'Two legacy dev widgets inject inline scripts.',
      options: [
        { id: 'strict', label: 'Enable strict CSP everywhere', recommended: true },
        { id: 'relaxed', label: 'Relax CSP only on localhost' },
      ],
    });
    assert.equal(askRes.ok, true);
    assert.equal(engine.store.getRun(runId)?.status, 'waiting_decision');

    engine.observeSession({
      participantKey: reviewerMember.participantKey!,
      client: 'codex',
      state: 'idle',
      openRequestCount: 0,
      activeSubagentCount: 0,
    });

    const deliveriesBeforeRace = transport.deliveries.length;
    const outboxBeforeRace = engine.store.listOutboxRecords({ runId }).length;

    const [hudRes, feishuRes] = await Promise.all([
      Promise.resolve().then(() =>
        engine.answerCard({
          decisionId: askRes.decisionId,
          selectedOptionIds: ['strict'],
          surface: 'hud',
        }),
      ),
      Promise.resolve().then(() =>
        engine.answerCard({
          decisionId: askRes.decisionId,
          selectedOptionIds: ['relaxed'],
          surface: 'bridge:feishu',
        }),
      ),
    ]);

    const winners = [hudRes, feishuRes].filter((r) => r.ok);
    const losers = [hudRes, feishuRes].filter((r) => !r.ok);

    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assert.equal(losers[0].ok, false);
    if (!losers[0].ok) {
      assert.equal(losers[0].code, 'DECISION_ALREADY_RESOLVED');
      assert.deepEqual(losers[0].winnerOptionIds, winners[0].ok ? winners[0].resolution.selectedOptionIds : []);
      assert.equal(losers[0].replySeq, winners[0].ok ? winners[0].replyPost.seq : -1);
    }

    assert.equal(engine.store.getRun(runId)?.status, 'running');
    assert.equal(engine.store.getRun(runId)?.autonomousWakesSinceUser, 0);

    // Strictly 1 persistent outbox row enqueued & marked delivered, strictly 1 Doorbell rang!
    const outboxAfterRace = engine.store.listOutboxRecords({ runId });
    assert.equal(outboxAfterRace.length, outboxBeforeRace + 1);
    assert.equal(outboxAfterRace.at(-1)?.status, 'delivered');

    const newDeliveries = transport.deliveries.slice(deliveriesBeforeRace);
    assert.equal(newDeliveries.length, 1);
    assert.equal(newDeliveries[0].roleId, 'reviewer');
    assert.equal(newDeliveries[0].model, 'gpt-6.2-sol');

    // ASTRA LOSER REPLAY BUDGET TEST:
    // Suppose autonomous_wakes_since_user re-grows to 5 after winner resolved.
    // A late loser replay MUST return DECISION_ALREADY_RESOLVED and MUST NOT reset budget or enqueue outbox!
    engine.store.withWriteTransaction(() => {
      engine.store.updateRun(runId, { autonomousWakesSinceUser: 5 });
    });

    const lateLoser = engine.answerCard({
      decisionId: askRes.decisionId,
      selectedOptionIds: ['relaxed'],
      surface: 'hub',
    });
    assert.equal(lateLoser.ok, false);
    if (!lateLoser.ok) {
      assert.equal(lateLoser.code, 'DECISION_ALREADY_RESOLVED');
    }
    assert.equal(
      engine.store.getRun(runId)?.autonomousWakesSinceUser,
      5,
      'Loser replay MUST NEVER reset autonomous_wakes_since_user back to 0!',
    );
    assert.equal(
      engine.store.listOutboxRecords({ runId }).length,
      outboxAfterRace.length,
      'Loser replay MUST NEVER enqueue another outbox row!',
    );

    engine.close();
  });

  /* ------------------------------------------------------------------------ */
  /* Test 5 — Disabled Role Guard & Text-Free Doorbell Custody                */
  /* ------------------------------------------------------------------------ */
  it('Test 5 — Disabled Role Guard, Verified-Idle Gate & Text-Free Doorbell Custody', () => {
    const { engine, transport } = createTestEngine({ platform: 'win32' });

    const start = engine.startRun({
      title: 'Run r4 — Custody & Disabled Role',
      requirement: 'Test disabled role rejection and text-free doorbell custody',
      presetId: 'quick-fix',
      rolesOverride: {
        reviewer: { enabled: false },
      },
    });
    const runId = start.run.runId;

    const badMention = engine.post({
      runId,
      asRoleId: 'user',
      text: 'Please loop in @reviewer and @investigator to inspect this.',
      kind: 'note',
    });
    assert.equal(badMention.posted, false);
    assert.equal(badMention.code, 'ROLE_DISABLED_IN_WORKFLOW');
    assert.ok(badMention.disabledRoleIds.includes('reviewer'));
    assert.ok(badMention.disabledRoleIds.includes('investigator'));

    const backendMember = engine.store.getMember(runId, 'backend')!;
    const backendKey = backendMember.participantKey!;
    const secretProse = 'CONFIDENTIAL_TOKEN_MIGRATION_PROSE_99182';

    // 'unverified' must NEVER fire doorbell
    engine.observeSession({
      participantKey: backendKey,
      client: 'codex',
      state: 'unverified',
      openRequestCount: 0,
      activeSubagentCount: 0,
    });
    const deliveriesBefore = transport.deliveries.length;

    const note = engine.post({
      runId,
      asRoleId: 'user',
      text: `@backend ${secretProse}`,
      kind: 'note',
    });
    assert.equal(note.posted, true);
    assert.equal(transport.deliveries.length, deliveriesBefore);

    // Open request & active subagent must block idle doorbell
    engine.observeSession({
      participantKey: backendKey,
      client: 'codex',
      state: 'idle',
      openRequestCount: 1,
      activeSubagentCount: 0,
    });
    assert.equal(transport.deliveries.length, deliveriesBefore);

    engine.observeSession({
      participantKey: backendKey,
      client: 'codex',
      state: 'idle',
      openRequestCount: 0,
      activeSubagentCount: 1,
    });
    assert.equal(transport.deliveries.length, deliveriesBefore);

    // Verified idle flushes text-free Doorbell
    engine.observeSession({
      participantKey: backendKey,
      client: 'codex',
      state: 'idle',
      openRequestCount: 0,
      activeSubagentCount: 0,
    });
    assert.equal(transport.deliveries.length, deliveriesBefore + 1);

    const doorbellPayload = transport.deliveries.at(-1)!;
    assert.equal(doorbellPayload.doorbellText.includes(secretProse), false);
    assert.ok(doorbellPayload.doorbellText.includes(`board_read(runId: '${runId}'`));
    assert.equal(doorbellPayload.model, 'gpt-6.2-astra');
    assert.equal(doorbellPayload.sandboxMode, 'workspace-write');

    // Post stays 100% editable AFTER Doorbell enqueue until board_read actually runs!
    const editAfterDoorbell = engine.edit({
      runId,
      seq: note.post.seq,
      text: '@backend Edited prose AFTER doorbell enqueue but BEFORE board_read',
    });
    assert.equal(editAfterDoorbell.ok, true);

    const readRes = engine.read({ runId, asRoleId: 'backend' });
    assert.equal(
      readRes.posts.find((p) => p.seq === note.post.seq)?.body,
      '@backend Edited prose AFTER doorbell enqueue but BEFORE board_read',
    );

    const editAfterRead = engine.edit({
      runId,
      seq: note.post.seq,
      text: 'Too late edit',
    });
    assert.equal(editAfterRead.ok, false);
    if (!editAfterRead.ok) {
      assert.equal(editAfterRead.code, 'ALREADY_PULLED');
    }

    engine.close();
  });

  /* ------------------------------------------------------------------------ */
  /* Extra — Persistent board_changes Ledger, Atomic Snapshot, TTL, WAL, Demo */
  /* ------------------------------------------------------------------------ */
  it('Extra — Persistent board_changes Ledger, Atomic Snapshot, 5s Undo, Windows Codex hold_confirm & Disk WAL', () => {
    let clock = 1_700_000_000_000;
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-engine-'));
    const dbPath = path.join(tmpDir, 'whiteboard.sqlite');
    let closeEngine: (() => void) | undefined;
    let closeReader: (() => void) | undefined;

    try {
      const { engine, transport } = createTestEngine({
        dbPath,
        platform: 'win32',
        now: () => clock,
      });
      closeEngine = () => engine.close();

      const modeRow = engine.store.db.prepare('PRAGMA journal_mode').get() as {
        journal_mode: string;
      };
      assert.equal(modeRow.journal_mode.toLowerCase(), 'wal');

      // Dual-Codex parallel preset unlocks explicit models (gpt-6.2-astra + gpt-6.2-sol read-only) on Windows
      const dualRun = engine.startRun({
        title: 'Dual Codex Parallel Write & Review',
        requirement: 'Verify concurrent gpt-6.2-astra backend + gpt-6.2-sol read-only reviewer without hold_confirm',
        presetId: 'codex-parallel-review',
      });
      const dualDetail = engine.getRunDetail(dualRun.run.runId)!;
      assert.equal(dualDetail.run.status, 'running');
      const backendSpawn = transport.spawns.find(
        (s) => s.runId === dualRun.run.runId && s.roleId === 'backend',
      );
      const reviewerSpawn = transport.spawns.find(
        (s) => s.runId === dualRun.run.runId && s.roleId === 'reviewer',
      );
      assert.equal(backendSpawn?.model, 'gpt-6.2-astra');
      assert.equal(backendSpawn?.sandboxMode, 'workspace-write');
      assert.equal(reviewerSpawn?.model, 'gpt-6.2-sol');
      assert.equal(reviewerSpawn?.sandboxMode, 'read-only');

      // Capability-driven hold_confirm still triggers honestly for providers without start-time model lock
      const restrictedProviders = DEFAULT_PROVIDER_CAPABILITIES.map((p) =>
        p.client === 'codex'
          ? {
              ...p,
              atStart: false,
              perMessage: false,
              requiresHoldConfirmForCustomModel: true,
            }
          : p,
      );
      const { engine: restrictedEngine } = createTestEngine({
        platform: 'win32',
        providerCapabilities: restrictedProviders,
      });
      const holdRun = restrictedEngine.startRun({
        title: 'Restricted Provider Custom Model Guard',
        requirement: 'Test honest capability-driven hold_confirm',
        presetId: 'quick-fix',
        rolesOverride: {
          backend: { client: 'codex', model: 'gpt-5.4-codex' },
        },
      });
      const holdDetail = restrictedEngine.getRunDetail(holdRun.run.runId)!;
      assert.equal(holdDetail.run.status, 'waiting_decision');
      assert.equal(holdDetail.activeDecisions[0].spec.category, 'hold_confirm');
      restrictedEngine.close();

      // Atomic snapshot + persistent board_changes watermark verification
      const snap1 = engine.getSnapshotWithRevision();
      const watermark = snap1.revision;
      assert.ok(watermark > 0);

      const runRes = engine.startRun(
        {
          title: 'Changes & TTL Run',
          requirement: 'Verify board_changes, status auto-supersede, 5s undo, and TTL expiry',
          presetId: 'quick-fix',
          bindCallerAs: 'backend',
        },
        { participantKey: 'codex:be-ttl', roleId: 'backend', client: 'codex' },
      );
      const runId = runRes.run.runId;

      const note = engine.post({
        runId,
        asRoleId: 'user',
        text: '@backend Temporary note',
        kind: 'note',
      });
      assert.equal(note.posted, true);
      if (note.posted) {
        engine.edit({ runId, seq: note.post.seq, text: '@backend Edited note' });
        engine.retract({ runId, seq: note.post.seq });
        clock += 2_000;
        const undoOk = engine.undoRetract({ runId, seq: note.post.seq });
        assert.equal(undoOk.ok, true);
        engine.read({ runId, asRoleId: 'backend' });
      }

      const changes = engine.getChangesSince(watermark);
      const types = changes.map((c) => c.delta.type);
      assert.ok(types.includes('RunCreated'));
      assert.ok(types.includes('PostCreated'));
      assert.ok(types.includes('PostEdited'));
      assert.ok(types.includes('PostRetracted'));
      assert.ok(types.includes('MemberPulled'));
      // Verify strictly monotonic revisions
      for (let i = 1; i < changes.length; i++) {
        assert.ok(changes[i].revision > changes[i - 1].revision);
      }

      // Open a SECOND reader connection on the same WAL SQLite file to confirm cross-process visibility!
      const reader = new BoardEngine({ dbPath, autoSeedIfEmpty: false, transport: null, now: () => clock });
      closeReader = () => reader.close();
      const crossProcChanges = reader.getChangesSince(watermark);
      assert.equal(crossProcChanges.length, changes.length);
      assert.equal(
        crossProcChanges.at(-1)?.revision,
        changes.at(-1)?.revision,
      );
    } finally {
      closeReader?.();
      closeEngine?.();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Extra — Seed Data & All 6 Real SQLite Demo Director Actions', () => {
    const engine = new BoardEngine({
      dbPath: ':memory:',
      autoSeedIfEmpty: true,
    });

    const summary = engine.getDispatcherSummary();
    assert.equal(summary.needsDecision.length, 1);
    assert.equal(summary.runningAutonomously.length, 2);
    assert.equal(summary.completedToday.length, 1);

    const authBefore = engine.getRunDetail(DEMO_RUN_IDS.AUTH_REFACTOR)!;
    assert.equal(authBefore.run.stageEpoch, 3);
    assert.equal(authBefore.joinBarrierState?.isParallel, true);
    assert.equal(authBefore.joinBarrierState?.isUnlocked, false);
    assert.deepEqual(authBefore.joinBarrierState?.completedRoleIds, ['frontend']);
    assert.deepEqual(authBefore.joinBarrierState?.pendingRoleIds, ['backend']);
    assert.equal(authBefore.posts.find((p) => p.seq === 13)?.canEditInPlace, true);

    const pullRes = engine.runDemoAction('pull', DEMO_RUN_IDS.AUTH_REFACTOR);
    assert.equal(pullRes.ok, true);
    assert.ok(pullRes.events.some((e) => e.type === 'MemberPulled'));
    assert.equal(
      pullRes.runDetail?.posts.find((p) => p.seq === 13)?.canEditInPlace,
      false,
    );

    const joinRes = engine.runDemoAction('join', DEMO_RUN_IDS.AUTH_REFACTOR);
    assert.equal(joinRes.ok, true);
    assert.ok(joinRes.events.some((e) => e.type === 'StageAdvanced'));
    assert.ok(joinRes.events.some((e) => e.type === 'FlightTriggered'));

    const flightRes = engine.runDemoAction('flight', DEMO_RUN_IDS.AUTH_REFACTOR);
    assert.equal(flightRes.ok, true);
    assert.ok(flightRes.events.some((e) => e.type === 'FlightTriggered'));

    const timeRes = engine.runDemoAction('timeliness', DEMO_RUN_IDS.AUTH_REFACTOR);
    assert.equal(timeRes.ok, true);
    assert.ok(timeRes.events.some((e) => e.type === 'PostEdited'));
    assert.ok(timeRes.events.some((e) => e.type === 'PostRetracted'));
    assert.ok(timeRes.events.some((e) => e.type === 'PostSuperseded'));

    const decRes = engine.runDemoAction('decision', DEMO_RUN_IDS.AUTH_REFACTOR);
    assert.equal(decRes.ok, true);
    assert.ok(decRes.events.some((e) => e.type === 'DecisionRequested'));

    const resetRes = engine.runDemoAction('reset');
    assert.equal(resetRes.ok, true);
    assert.ok(resetRes.events.some((e) => e.type === 'SnapshotReset'));
    assert.equal(
      resetRes.runDetail?.posts.find((p) => p.seq === 13)?.canEditInPlace,
      true,
    );

    engine.close();
  });
});
