import test from 'node:test';
import assert from 'node:assert/strict';
import { applyHistoryDelta, decisionPins, mergeHistory, reconcileFull, reconcilePage } from '../src/api/history.ts';
import { recomputeDeadChains } from '../src/api/deltaReducer.ts';

const post = (seq, body, globalRevision, extra = {}) => ({
  runId: 'run', seq, body, globalRevision, authorRole: 'backend', createdAtMs: seq,
  updatedAtMs: seq, mentions: [], explicitMentions: false, replyToSeq: null,
  supersedesSeq: null, supersededBySeq: null, status: 'active', kind: 'note',
  statusTag: null, attachments: [], decision: null, ...extra,
});
const detail = (revision, posts = [], overrides = {}) => ({
  run: { runId: 'run', title: 'Run', status: 'running', updatedAtMs: revision, nextSeq: 100, ...overrides },
  preset: { mode: 'swarm' }, members: [], posts, stages: [], activeDecisions: [],
  joinBarrierState: null, globalRevision: revision,
});
const page = (revision, posts, overrides = {}) => ({
  detail: detail(revision, posts), pinnedPosts: [], revision, beforeSeq: 2, latestSeq: 100, ...overrides,
});
const state = (activeRunDetail) => ({
  selectedRunId: 'run', activeRunDetail,
  runs: [{ runId: 'run', title: 'Run', status: 'running', updatedAtMs: 1 }],
  projection: null, providers: [], workflows: [], offeredProjects: [],
});
const created = (seq, rev) => ({
  type: 'PostCreated', runId: 'run', revision: rev, globalRevision: rev,
  post: post(seq, 'created-' + seq, rev), timestampMs: rev,
});

test('unresolved decisions pinned outside the page retire on resolution and stay in their loaded history', () => {
  const question = post(4, 'question', 3, { kind: 'decision', decision: { decisionId: 'd' } });
  const tail = page(8, [post(100, 'tail', 8)], { pinnedPosts: [post(1, 'spec', 1), question] });
  const snapshot = { runId: 'run', beforeSeq: 51, revision: 8, pinnedDecisions: decisionPins(tail) };
  assert.deepEqual(snapshot.pinnedDecisions, [4]);
  const current = mergeHistory(tail);
  const event = { type: 'DecisionResolved', runId: 'run', seq: 4, decisionId: 'd', revision: 9, globalRevision: 9,
    replyPost: post(101, 'answer', 9), resolution: { selectedOptionIds: ['yes'] } };
  const next = applyHistoryDelta(state(current), event, snapshot).state.activeRunDetail;
  assert.deepEqual(next.posts.map(p => p.seq), [1, 100, 101]);
  const duringFetch = reconcilePage(state(null), tail, [event], false).activeRunDetail;
  assert.deepEqual(duringFetch.posts.map(p => p.seq), [1, 100, 101]);
  const loaded = { ...snapshot, pinnedDecisions: decisionPins(page(8, [question]), snapshot, current) };
  assert.deepEqual(loaded.pinnedDecisions, []);
  const inHistory = applyHistoryDelta(state(current), event, loaded).state.activeRunDetail;
  assert.deepEqual(inHistory.posts[1].decision.resolution, event.resolution);
});

test('late old page adds older rows without replacing newer metadata or overlapping edits', () => {
  const latest = detail(10, [post(7, 'new', 10), post(100, 'tail', 10)], { title: 'new title' });
  const oldPage = page(5, [post(1, 'history', 1), post(7, 'old', 5)], {
    detail: detail(5, [post(1, 'history', 1), post(7, 'old', 5)], { title: 'old title' }),
  });
  const merged = reconcilePage(state(latest), oldPage, [], true, 10).activeRunDetail;
  assert.equal(merged.run.title, 'new title');
  assert.deepEqual(merged.posts.map(p => [p.seq, p.body]), [[1, 'history'], [7, 'new'], [100, 'tail']]);
});

test('a newer snapshot wins overlapping equal-revision derived rows', () => {
  const previous = detail(4, [post(7, 'same', 2, { canEditInPlace: true })]);
  const newer = page(8, [post(7, 'same', 2, { canEditInPlace: false })]);
  assert.equal(mergeHistory(newer, previous, false).posts[0].canEditInPlace, false);
});

test('metadata watermark cannot suppress an unrepresented created post', () => {
  const current = detail(20, [post(100, 'tail', 20)], { title: 'current title' });
  const next = applyHistoryDelta(state(current), created(75, 15),
    { runId: 'run', revision: 20, beforeSeq: 51 }).state.activeRunDetail;
  assert.deepEqual(next.posts.map(p => p.seq), [75, 100]);
  assert.equal(next.run.title, 'current title');
});

test('duplicate represented create cannot erase derived read and edit state', () => {
  const current = detail(20, [post(75, 'same', 15, { canEditInPlace: false, pulledByRoleIds: ['frontend'] })]);
  const next = applyHistoryDelta(state(current), created(75, 15),
    { runId: 'run', revision: 20, beforeSeq: 51 }).state.activeRunDetail;
  assert.equal(next.posts[0].canEditInPlace, false);
  assert.deepEqual(next.posts[0].pulledByRoleIds, ['frontend']);
});

test('old retraction cannot override a newer restored row', () => {
  const current = detail(20, [post(10, 'restored', 20)]);
  const event = { type: 'PostRetracted', runId: 'run', seq: 10,
    revision: 15, globalRevision: 15, retractedAtMs: 15, timestampMs: 15 };
  assert.equal(applyHistoryDelta(state(current), event,
    { runId: 'run', revision: 20, beforeSeq: 5 }).state.activeRunDetail.posts[0].status, 'active');
});

test('full fallback replays every newer event even when multiple share a global revision', () => {
  const base = detail(4, [post(1, 'before', 4)]);
  const events = [created(2, 6), created(3, 7)];
  events[1].globalRevision = 6;
  const result = reconcileFull(state(base), base, events);
  assert.deepEqual(result.posts.map(p => p.seq), [1, 2, 3]);
});

test('incomplete supersede chain never revives a known dead predecessor', () => {
  const a = post(2, 'a', 2, { status: 'superseded', supersededBySeq: 3, isDeadChain: true });
  const b = post(3, 'b', 3, { status: 'superseded', supersededBySeq: 4, isDeadChain: true });
  assert.deepEqual(recomputeDeadChains([a, b]).map(p => p.isDeadChain), [true, true]);
});

test('represented duplicate edit cannot undo a newer pull receipt', () => {
  const current = detail(20, [post(75, 'edited', 15, { canEditInPlace: false, pulledByRoleIds: ['frontend'] })]);
  const event = { type: 'PostEdited', runId: 'run', revision: 15, globalRevision: 15,
    post: post(75, 'edited', 15, { canEditInPlace: true }), timestampMs: 15 };
  const result = applyHistoryDelta(state(current), event,
    { runId: 'run', revision: 20, beforeSeq: 51 }).state.activeRunDetail;
  assert.equal(result.posts[0].canEditInPlace, false);
  assert.deepEqual(result.posts[0].pulledByRoleIds, ['frontend']);
});

test('newer live state is preserved even if its earlier snapshot watermark is lower', () => {
  const previous = detail(15, [post(7, 'live', 15)], { title: 'live title' });
  const incoming = page(12, [post(1, 'old', 1)], {
    detail: detail(12, [post(1, 'old', 1)], { title: 'snapshot title' }),
  });
  const result = reconcilePage(state(previous), incoming, [], true, 10).activeRunDetail;
  assert.equal(result.run.title, 'live title');
  assert.deepEqual(result.posts.map(p => p.seq), [1, 7]);
});

test('represented supersede retains newer read state for the replacement', () => {
  const old = post(4, 'old', 15, { status: 'superseded', supersededBySeq: 5 });
  const replacement = post(5, 'replacement', 15, { canEditInPlace: false, pulledByRoleIds: ['frontend'] });
  const current = detail(20, [old, replacement]);
  const event = { type: 'PostSuperseded', runId: 'run', supersededSeq: 4, revision: 15,
    globalRevision: 15, supersedingPost: post(5, 'replacement', 15, { canEditInPlace: true }), timestampMs: 15 };
  const result = applyHistoryDelta(state(current), event,
    { runId: 'run', revision: 20, beforeSeq: 2 }).state.activeRunDetail;
  assert.equal(result.posts[1].canEditInPlace, false);
  assert.deepEqual(result.posts[1].pulledByRoleIds, ['frontend']);
});
