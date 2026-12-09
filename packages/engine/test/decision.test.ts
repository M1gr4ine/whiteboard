import assert from 'node:assert/strict';
import { it } from 'node:test';
import { BoardEngine } from '../src/engine.js';
import { answerDecision } from '../src/decision.js';
import { analyzeSupersedeChains } from '../src/timeliness.js';
import { computeJoinBarrierState, computeStagesProgress } from '../src/workflow.js';
import type { BoardDecisionSpec } from '@whiteboard/protocol';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

function setup(presetId = 'quick-fix') {
  const engine = new BoardEngine({ dbPath: ':memory:', platform: 'win32', autoSeedIfEmpty: false });
  installLegacyPresets(engine);
  const { run } = engine.startRun({ title: 'Decision tests', requirement: 'Validate decisions', presetId }, undefined);
  return { engine, runId: run.runId };
}
function card(engine: BoardEngine, runId: string, overrides: Partial<BoardDecisionSpec> = {}, author = 'backend') {
  const result = engine.askUser({ runId, asRoleId: author, question: 'Choose', whyAsking: 'Test', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] });
  const post = engine.store.getPost(runId, result.post.seq)!;
  engine.store.updatePost(runId, post.seq, { decision: { ...post.decision!, ...overrides } });
  return result;
}
const answer = (engine: BoardEngine, decisionId: string, ids: string[], extra: { freeformText?: string; callId?: string } = {}) => answerDecision(engine, { decisionId, selectedOptionIds: ids, surface: 'hud', ...extra });

it('rejects invalid choices and freeform without changing state', () => {
  const { engine, runId } = setup();
  try {
    const c = card(engine, runId, { freeformAllowed: false });
    const before = engine.store.getRun(runId);
    const posts = engine.store.listPosts(runId);
    for (const [ids, text] of [[['unknown'], undefined], [['yes', 'no'], undefined], [['yes', 'yes'], undefined], [[], undefined], [['yes'], 'extra']] as const) {
      assert.throws(() => answer(engine, c.decisionId, [...ids], text ? { freeformText: text } : {}), /option|select|freeform|answer/i);
    }
    assert.deepEqual(engine.store.getRun(runId), before);
    assert.deepEqual(engine.store.listPosts(runId), posts);
  } finally { engine.close(); }
});

it('accepts multi-select and freeform-only answers', () => {
  const { engine, runId } = setup();
  try {
    const a = card(engine, runId, { multiSelect: true, freeformAllowed: true });
    const r = answer(engine, a.decisionId, ['yes', 'no']);
    assert.equal(r.ok, true);
    const b = card(engine, runId, { freeformAllowed: true });
    assert.equal(answer(engine, b.decisionId, [], { freeformText: 'custom answer' }).ok, true);
  } finally { engine.close(); }
});

it('commits one winner, post, changes and outbox and replays callId without side effects', () => {
  const { engine, runId } = setup();
  try {
    const c = card(engine, runId);
    const before = engine.store.listPosts(runId).length;
    const r = answer(engine, c.decisionId, ['yes'], { callId: 'decision-call' });
    assert.equal(r.ok, true);
    const outbox = engine.store.listOutboxRecords({ runId }).filter(r=>r.kind==='decision_resume').length;
    assert.equal(engine.store.listPosts(runId).length, before + 1);
    assert.equal(outbox, 1);
    assert.deepEqual(answer(engine, c.decisionId, ['yes'], { callId: 'decision-call' }), r);
    const loser = answer(engine, c.decisionId, ['no']);
    assert.equal(loser.ok, false);
    assert.equal(engine.store.listOutboxRecords({ runId }).filter(r=>r.kind==='decision_resume').length, outbox);
    assert.equal(engine.store.listPosts(runId).length, before + 1);
  } finally { engine.close(); }
});

it('does not wake anyone until all same-round cards close, then wakes all authors', () => {
  const { engine, runId } = setup();
  try {
    const a = card(engine, runId, {}, 'backend');
    const b = card(engine, runId, {}, 'reviewer');
    assert.equal(answer(engine, a.decisionId, ['yes']).ok, true);
    assert.equal(engine.store.getRun(runId)?.status, 'waiting_decision');
    assert.equal(engine.store.listOutboxRecords({ runId }).filter(r=>r.kind==='decision_resume').length, 0);
    const last = answer(engine, b.decisionId, ['yes']);
    assert.equal(last.ok, true);
    if (last.ok) assert.deepEqual(new Set(last.doorbellTargets), new Set(['backend', 'reviewer']));
    assert.equal(engine.store.getRun(runId)?.status, 'running');
  } finally { engine.close(); }
});

it('keeps paused runs paused and rejects stale or terminal cards', () => {
  for (const state of ['paused', 'completed', 'archived', 'stale'] as const) {
    const { engine, runId } = setup();
    try {
      const c = card(engine, runId);
      engine.store.updateRun(runId, state === 'stale' ? { stageEpoch: 99 } : { status: state });
      if (state === 'paused') {
        assert.equal(answer(engine, c.decisionId, ['yes']).ok, true);
        assert.equal(engine.store.getRun(runId)?.status, 'paused');
        assert.equal(engine.store.listOutboxRecords({ runId }).filter(r=>r.kind==='decision_resume').length, 0);
      } else assert.throws(() => answer(engine, c.decisionId, ['yes']));
    } finally { engine.close(); }
  }
});

it('resumes explicit system targets and pauses when the user chooses pause', () => {
  const { engine, runId } = setup();
  try {
    const options = [{ id: 'extend-budget', label: 'Extend' }, { id: 'pause-run', label: 'Pause' }];
    const c = card(engine, runId, { category: 'turn_budget', targetRoleIds: ['backend', 'reviewer'], options }, 'system');
    engine.store.updateRun(runId, { autonomousWakesSinceUser: 8 });
    const r = answer(engine, c.decisionId, ['extend-budget']);
    assert.equal(r.ok, true);
    if (r.ok) assert.deepEqual(new Set(r.doorbellTargets), new Set(['backend', 'reviewer']));
    assert.equal(engine.store.getRun(runId)?.autonomousWakesSinceUser, 0);
    const h = card(engine, runId, {
      category: 'hold_confirm',
      targetRoleIds: ['backend'],
      options: [{ id: 'use-client-default', label: 'Default' }, { id: 'pause-reconfigure', label: 'Pause' }],
    }, 'system');
    assert.throws(() => answer(engine, h.decisionId, [], { freeformText: 'try default' }), /option|select|freeform|answer/i);
    assert.equal(answer(engine, h.decisionId, ['use-client-default']).ok, true);
    const d = card(engine, runId, { category: 'turn_budget', targetRoleIds: ['backend'], options }, 'system');
    assert.throws(() => answer(engine, d.decisionId, [], { freeformText: 'keep going' }), /option|select|freeform|answer/i);
    assert.equal(answer(engine, d.decisionId, ['pause-run']).ok, true);
    assert.equal(engine.store.getRun(runId)?.status, 'paused');
  } finally { engine.close(); }
});

it('user_gate handles rework, freeform rework, approve-next, approve-complete, and hides stale/terminal active decisions', () => {
  const { engine, runId } = setup('parallel-feature');
  try {
    engine.store.updateRun(runId, { currentStageId: 'parallel-build', stageEpoch: 2, stageStartedSeq: 1 });
    const rework = card(engine, runId, { category: 'user_gate', targetRoleIds: ['backend', 'frontend'], options: [{ id: 'request-rework', label: 'Rework' }, { id: 'approve-next', label: 'Next' }] }, 'system');
    const r1 = answer(engine, rework.decisionId, ['request-rework']);
    assert.equal(r1.ok, true);
    assert.equal(engine.store.getRun(runId)?.stageEpoch, 3);
    assert.equal(engine.store.getRun(runId)?.currentStageId, 'parallel-build');
    if (r1.ok) assert.deepEqual(new Set(r1.doorbellTargets), new Set(['backend', 'frontend']));

    // freeform-only answer on user_gate stays in current stage (rework) and wakes current stage roles
    const freeformGate = card(engine, runId, { category: 'user_gate', freeformAllowed: true, options: [{ id: 'approve-next', label: 'Next' }, { id: 'request-rework', label: 'Rework' }] }, 'system');
    const rf = answer(engine, freeformGate.decisionId, [], { freeformText: '请再补一组边界测试' });
    assert.equal(rf.ok, true);
    assert.equal(engine.store.getRun(runId)?.stageEpoch, 4);
    assert.equal(engine.store.getRun(runId)?.currentStageId, 'parallel-build');
    assert.equal(engine.store.getRun(runId)?.status, 'running');
    if (rf.ok) {
      assert.deepEqual(new Set(rf.doorbellTargets), new Set(['backend', 'frontend']));
      assert.equal(rf.replyPost.body, `已拍板 #${freeformGate.post.seq}：请再补一组边界测试`);
    }

    // approve-next advances to final stage 'verify' (epoch 5) and wakes reviewer
    const nextGate = card(engine, runId, { category: 'user_gate', options: [{ id: 'approve-next', label: 'Next' }, { id: 'request-rework', label: 'Rework' }] }, 'system');
    const r2 = answer(engine, nextGate.decisionId, ['approve-next']);
    assert.equal(r2.ok, true);
    assert.equal(engine.store.getRun(runId)?.stageEpoch, 5);
    assert.equal(engine.store.getRun(runId)?.currentStageId, 'verify');
    if (r2.ok) assert.deepEqual(r2.doorbellTargets, ['reviewer']);

    // D7: an unresolved decision left over from an earlier epoch is excluded from activeDecisions
    const staleCard = card(engine, runId, {}, 'reviewer');
    engine.store.updateRun(runId, { stageEpoch: 6, status: 'running' });
    assert.equal(engine.getRunDetail(runId)?.activeDecisions.some((d) => d.seq === staleCard.post.seq), false);

    // approve-complete on final stage transitions run to completed and clears active decisions
    const finalGate = card(engine, runId, { category: 'user_gate', options: [{ id: 'approve-complete', label: 'Complete' }, { id: 'request-rework', label: 'Rework' }] }, 'system');
    const r3 = answer(engine, finalGate.decisionId, ['approve-complete']);
    assert.equal(r3.ok, true);
    assert.equal(engine.store.getRun(runId)?.status, 'completed');
    assert.equal(engine.store.getRun(runId)?.currentStageId, null);
    if (r3.ok) assert.deepEqual(r3.doorbellTargets, []);
    assert.deepEqual(engine.getRunDetail(runId)?.activeDecisions, []);
  } finally { engine.close(); }
});

it('join and active progress use the latest live status, including done followed by blocked', () => {
  const { engine, runId } = setup('parallel-feature');
  try {
    const run = engine.store.updateRun(runId, { currentStageId: 'parallel-build', stageEpoch: 2, stageStartedSeq: 1 });
    const preset = engine.store.getWorkflowPreset(run.presetId)!;
    const base = engine.store.listPosts(runId)[0];
    const posts = [
      { ...base, seq: 2, rootSeq: 2, stageEpoch: 2, authorRole: 'backend', statusTag: 'done' as const },
      { ...base, seq: 3, rootSeq: 3, stageEpoch: 2, authorRole: 'frontend', statusTag: 'done' as const },
      { ...base, seq: 4, rootSeq: 4, stageEpoch: 2, authorRole: 'backend', statusTag: 'blocked' as const },
    ];
    const analysis = analyzeSupersedeChains(posts);
    const barrier = computeJoinBarrierState(run, preset, posts, engine.store.listMembers(runId), analysis)!;
    assert.deepEqual(barrier.completedRoleIds, ['frontend']);
    assert.equal(barrier.isUnlocked, false);
    assert.equal(computeStagesProgress(run, preset, posts, analysis)[1].completedSeqs.backend, undefined);
  } finally { engine.close(); }
});
