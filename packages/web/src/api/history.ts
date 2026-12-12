import type { BoardDeltaEvent, RunDetail, RunPage } from '@whiteboard/protocol';
import { applyBoardDelta, type DeltaApplyResult, type DeltaSliceState } from './deltaReducer.ts';

export interface HistoryWindow {
  runId: string;
  beforeSeq: number | null;
  /** Watermark of the page and metadata, not coverage of the entire history. */
  revision: number;
  expanded?: boolean;
  pinnedDecisions?: number[];
}

/** The demand post is permanent. A decision stops being a pin when its own page is loaded. */
export function decisionPins(page: RunPage, previous?: HistoryWindow | null, loaded?: RunDetail | null): number[] {
  const pinned = new Set(previous?.pinnedDecisions);
  const alreadyLoaded = new Set(loaded?.posts.map(post => post.seq));
  for (const post of page.pinnedPosts) {
    if (post.seq !== 1 && post.decision && !alreadyLoaded.has(post.seq)) pinned.add(post.seq);
  }
  for (const post of page.detail.posts) pinned.delete(post.seq);
  return [...pinned];
}

/** Union history windows without letting an older snapshot overwrite newer rows. */
export function mergeHistory(page: RunPage, previous?: RunDetail | null, previousIsNewer = false): RunDetail {
  const incoming = page.detail;
  if (!previous || previous.run.runId !== incoming.run.runId) {
    const rows = new Map([...page.pinnedPosts, ...incoming.posts].map((post) => [post.seq, post]));
    return { ...incoming, posts: [...rows.values()].sort((a, b) => a.seq - b.seq) };
  }
  const rows = new Map(previous.posts.map((post) => [post.seq, post]));
  for (const post of [...page.pinnedPosts, ...incoming.posts]) {
    const existing = rows.get(post.seq);
    if (!existing || post.globalRevision > existing.globalRevision ||
      (post.globalRevision === existing.globalRevision && !previousIsNewer)) rows.set(post.seq, post);
  }
  return { ...(previousIsNewer ? previous : incoming),
    posts: [...rows.values()].sort((a, b) => a.seq - b.seq) };
}

function isPostDelta(event: BoardDeltaEvent): boolean {
  return event.type === 'PostCreated' || event.type === 'PostEdited'
    || event.type === 'PostRetracted' || event.type === 'PostSuperseded';
}

/**
 * A partial page represents run metadata at its revision, not every post.
 * Keep that metadata when an already represented post event arrives, while
 * still applying it to loaded or newly arriving rows.
 */
export function applyHistoryDelta(state: DeltaSliceState, event: BoardDeltaEvent, snapshot?: HistoryWindow | null): DeltaApplyResult {
  const result = applyBoardDelta(state, event);
  const prior = state.activeRunDetail;
  if (event.type === 'DecisionResolved' && snapshot?.runId === event.runId &&
      prior?.run.runId === event.runId && result.state.activeRunDetail && snapshot.pinnedDecisions?.includes(event.seq)) {
    const detail = result.state.activeRunDetail;
    const represented = event.revision != null && event.revision <= snapshot.revision;
    const posts = detail.posts.filter(post => post.seq !== event.seq);
    return { ...result, state: { ...result.state, activeRunDetail: { ...(represented ? prior : detail), posts } } };
  }
  const represented = snapshot && prior && 'runId' in event && event.runId === snapshot.runId
    && prior.run.runId === snapshot.runId && event.revision != null && event.revision <= snapshot.revision;
  if (!represented || event.type === 'RunDeleted') return result;
  if (event.type === 'PostCreated' || event.type === 'PostEdited') {
    const existing = prior.posts.find((post) => post.seq === event.post.seq);
    if (existing && existing.globalRevision >= event.post.globalRevision) {
      return { ...result, state: { ...result.state, activeRunDetail: prior } };
    }
  }
  if (!isPostDelta(event) || !result.state.activeRunDetail) {
    return { ...result, state: { ...result.state, activeRunDetail: prior } };
  }
  const updated = result.state.activeRunDetail;
  let posts = updated.posts;
  if (event.type === 'PostSuperseded') {
    const existing = prior.posts.find((post) => post.seq === event.supersedingPost.seq);
    if (existing && existing.globalRevision >= event.supersedingPost.globalRevision) {
      posts = posts.map((post) => post.seq === existing.seq ? existing : post);
    }
  }
  return { ...result, state: { ...result.state,
    activeRunDetail: { ...prior, posts } } };
}

/** Reapply deltas newer than the page before merging any concurrently loaded window. */
export function reconcilePage(state: DeltaSliceState, page: RunPage, events: BoardDeltaEvent[], extend: boolean,
  previousRevision = 0) {
  const runId = page.detail.run.runId;
  let current: DeltaSliceState = { ...state, selectedRunId: runId, activeRunDetail: mergeHistory(page) };
  const window: HistoryWindow = { runId, beforeSeq: page.beforeSeq, revision: page.revision,
    pinnedDecisions: decisionPins(page) };
  let revision = page.revision;
  for (const event of events) {
    if (!('runId' in event) || event.runId !== runId || (event.revision != null && event.revision <= page.revision)) continue;
    current = applyHistoryDelta(current, event, window).state;
    if (event.revision != null) revision = Math.max(revision, event.revision);
  }
  const replayed = current.activeRunDetail ?? mergeHistory(page);
  const previous = extend && state.activeRunDetail?.run.runId === runId ? state.activeRunDetail : null;
  const newer = Boolean(previous && (previousRevision > revision ||
    previous.globalRevision > replayed.globalRevision ||
    (previousRevision === revision && previous.globalRevision >= replayed.globalRevision)));
  const activeRunDetail = mergeHistory({ ...page, detail: replayed, pinnedPosts: [] }, previous, newer);
  return { activeRunDetail, revision: Math.max(revision, previous ? previousRevision : 0) };
}

/** Legacy full-detail transports have no change revision; replay events buffered during the request. */
export function reconcileFull(state: DeltaSliceState, full: RunDetail, events: BoardDeltaEvent[]) {
  let current: DeltaSliceState = { ...state, selectedRunId: full.run.runId, activeRunDetail: full };
  for (const event of events) {
    if (!('runId' in event) || event.runId !== full.run.runId) continue;
    // Global revisions are transaction-wide; events newer than this snapshot
    // must all be replayed, including multiple events sharing one revision.
    if (event.globalRevision <= full.globalRevision) continue;
    current = applyBoardDelta(current, event).state;
  }
  return current.activeRunDetail ?? full;
}
