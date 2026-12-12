import type {
  ActiveDecision,
  BoardDeltaEvent,
  BoardPost,
  BoardRun,
  BoardRunMember,
  BoardSnapshotProjection,
  OfferedProject,
  ProviderCapability,
  RunDetail,
  RunSummaryCard,
  StandingApprovalCard,
  WorkflowPreset,
} from '@whiteboard/protocol';

export interface DeltaSliceState {
  runs: RunSummaryCard[];
  activeRunDetail: RunDetail | null;
  projection: BoardSnapshotProjection | null;
  providers: ProviderCapability[];
  workflows: WorkflowPreset[];
  offeredProjects: OfferedProject[];
  selectedRunId: string | null;
}

export type DeltaSyncEffect =
  | { kind: 'none' }
  | { kind: 'refresh_run_detail'; runId: string }
  | { kind: 'refresh_all' };

export interface DeltaApplyResult {
  state: DeltaSliceState;
  effect: DeltaSyncEffect;
}

const NO_EFFECT: DeltaSyncEffect = { kind: 'none' };
const REFRESH_ALL_EFFECT: DeltaSyncEffect = { kind: 'refresh_all' };

function lowerBound(posts: readonly BoardPost[], seq: number) {
  let lo = 0, hi = posts.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (posts[mid].seq < seq) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function upsertPostSorted(posts: BoardPost[], incoming: BoardPost): BoardPost[] {
  if (!posts.length || posts[posts.length - 1].seq < incoming.seq) return [...posts, incoming];
  const idx = lowerBound(posts, incoming.seq);
  const existing = posts[idx];
  if (existing.seq === incoming.seq && existing.globalRevision > incoming.globalRevision) return posts;
  const next = posts.slice();
  next.splice(idx, existing.seq === incoming.seq ? 1 : 0, incoming);
  return next;
}

/**
 * Evaluates supersede chains leaf-first so retracting/expiring a terminal leaf `C`
 * marks the entire chain `A -> B -> C` as `isDeadChain = true` (AGENTS.md §3.4).
 */
export function recomputeDeadChains(posts: BoardPost[]): BoardPost[] {
  if (posts.length === 0) return posts;
  // Posts are ordered by seq and a successor always has a larger seq. Visit
  // each leaf before its ancestors, preserving a server verdict across a gap.
  const deadBySeq = new Map<number, boolean>();
  let next: BoardPost[] | undefined;
  for (let i = posts.length - 1; i >= 0; i--) {
    const post = posts[i];
    const dead = post.supersededBySeq === null
      ? post.status === 'retracted' || post.status === 'expired' || Boolean(post.isDeadChain)
      : deadBySeq.get(post.supersededBySeq) ?? Boolean(post.isDeadChain);
    deadBySeq.set(post.seq, dead);
    if (Boolean(post.isDeadChain) !== dead) {
      next ??= posts.slice();
      next[i] = { ...post, isDeadChain: dead };
    }
  }
  return next ?? posts;
}

function summarizePostNote(post: BoardPost): string | null {
  const raw = (post.summary?.trim() || post.body.trim()).replace(/\s+/g, ' ');
  return raw ? raw.slice(0, 120) : null;
}

function resolveStageMeta(
  presetId: string,
  stageId: string | null,
  status: BoardRun['status'],
  workflows: readonly WorkflowPreset[],
  fallbackTitle: string | null,
  fallbackIndex: number,
  fallbackCount: number,
): { currentStageTitle: string | null; stageIndex: number; stageCount: number } {
  const preset = workflows.find((w) => w.presetId === presetId);
  if (!preset) {
    return {
      currentStageTitle: status === 'completed' ? '已交付' : fallbackTitle,
      stageIndex: fallbackIndex,
      stageCount: fallbackCount,
    };
  }
  const stageCount = preset.stages.length;
  const foundIdx = stageId
    ? preset.stages.findIndex((s) => s.id === stageId)
    : -1;
  const stageIndex =
    foundIdx >= 0
      ? foundIdx + 1
      : status === 'completed'
        ? stageCount
        : fallbackIndex;
  const currentStageTitle =
    status === 'completed'
      ? '已交付'
      : foundIdx >= 0
        ? preset.stages[foundIdx].title
        : null;
  return { currentStageTitle, stageIndex, stageCount };
}

function isPostTargetedToRole(
  post: BoardPost,
  roleId: string,
  members: readonly BoardRunMember[],
  posts: readonly BoardPost[],
): boolean {
  if (post.authorRole === roleId) return false;
  const enrolled = new Set(members.map((m) => m.roleId));
  if (!enrolled.has(roleId)) return false;

  if (post.authorRole === 'user' || post.authorRole === 'system' || post.mentions.some((m) => m === 'at-all' || m === '@all')) {
    return true;
  }
  const explicitRoles = post.mentions
    .map((m) => (m.startsWith('@') ? m.slice(1) : m))
    .filter((id) => id !== post.authorRole && enrolled.has(id));
  if (explicitRoles.length > 0) {
    return explicitRoles.includes(roleId);
  }
  if (post.explicitMentions || post.mentions.includes('@user')) {
    return false;
  }
  if (post.replyToSeq !== null) {
    const parent = posts[lowerBound(posts, post.replyToSeq)];
    const parentAuthor = parent?.seq === post.replyToSeq ? parent.authorRole : null;
    if (parentAuthor && enrolled.has(parentAuthor) && parentAuthor !== post.authorRole) {
      return parentAuthor === roleId;
    }
  }
  return false;
}

function markPulled(posts: BoardPost[], members: BoardRunMember[], before: BoardRunMember, after: BoardRunMember) {
  const indices = new Set<number>();
  if (after.lastPulledSeq > before.lastPulledSeq) {
    for (let i = lowerBound(posts, before.lastPulledSeq + 1); i < posts.length && posts[i].seq <= after.lastPulledSeq; i++) {
      indices.add(i);
    }
  }
  const prior = new Set(before.pointPulledSeqs);
  for (const seq of after.pointPulledSeqs) {
    if (prior.has(seq)) continue;
    const idx = lowerBound(posts, seq);
    if (posts[idx]?.seq === seq) indices.add(idx);
  }
  let result = posts;
  for (const idx of indices) {
    const post = posts[idx];
    if (!isPostTargetedToRole(post, after.roleId, members, posts)) continue;
    const readers = post.pulledByRoleIds ?? [];
    if (readers.includes(after.roleId) && post.canEditInPlace === false) continue;
    if (result === posts) result = posts.slice();
    result[idx] = { ...post, canEditInPlace: false,
      pulledByRoleIds: readers.includes(after.roleId) ? readers : [...readers, after.roleId] };
  }
  return result;
}

function patchRunCardAt(
  runs: RunSummaryCard[],
  idx: number,
  updater: (card: RunSummaryCard) => RunSummaryCard,
): RunSummaryCard[] {
  const prev = runs[idx];
  const updated = updater(prev);
  if (updated === prev) return runs;
  const next = runs.slice();
  next[idx] = updated;
  return next;
}

function toStandingApprovalCard(decision: ActiveDecision): StandingApprovalCard {
  return {
    id: decision.decisionId,
    runId: decision.runId,
    runTitle: decision.runTitle,
    projectId: decision.projectId,
    seq: decision.seq,
    authorRole: decision.authorRole,
    authorClient: decision.authorClient ?? 'antigravity',
    spec: decision.spec,
    createdAtMs: decision.createdAtMs,
  };
}

/**
 * Pure incremental delta reducer for Whiteboard UI state.
 * Eliminates SSE -> `/api/bootstrap` storms by applying high-frequency post, member,
 * cursor, and run mutations directly in-place and requesting network fetches strictly
 * when structural snapshots or stage/decision transitions require it.
 */
export function applyBoardDelta(
  current: DeltaSliceState,
  event: BoardDeltaEvent,
): DeltaApplyResult {
  switch (event.type) {
    case 'FlightTriggered': {
      return { state: current, effect: NO_EFFECT };
    }

    case 'DoorbellFired': {
      const detail = current.activeRunDetail;
      if (!detail || detail.run.runId !== event.runId) {
        return { state: current, effect: NO_EFFECT };
      }
      const mIdx = detail.members.findIndex((m) => m.roleId === event.roleId);
      if (mIdx < 0 || detail.members[mIdx].doorbellSeq >= event.throughSeq) {
        return { state: current, effect: NO_EFFECT };
      }
      const nextMembers = detail.members.slice();
      nextMembers[mIdx] = {
        ...nextMembers[mIdx],
        doorbellSeq: event.throughSeq,
      };
      return {
        state: {
          ...current,
          activeRunDetail: {
            ...detail,
            members: nextMembers,
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          },
        },
        effect: NO_EFFECT,
      };
    }

    case 'ProvidersUpdated': {
      if (!Array.isArray(event.providers)) {
        return { state: current, effect: NO_EFFECT };
      }
      return {
        state: { ...current, providers: event.providers },
        effect: NO_EFFECT,
      };
    }

    case 'WorkflowsUpdated': {
      if (!Array.isArray(event.workflows)) {
        return { state: current, effect: NO_EFFECT };
      }
      const detail = current.activeRunDetail;
      const updatedPreset = detail
        ? event.workflows.find((w) => w.presetId === detail.run.presetId)
        : undefined;
      return {
        state: {
          ...current,
          workflows: event.workflows,
          activeRunDetail:
            detail && updatedPreset
              ? { ...detail, preset: updatedPreset }
              : detail,
        },
        effect: NO_EFFECT,
      };
    }

    case 'WorkspacesUpdated': {
      if (!Array.isArray(event.workspaces)) {
        return { state: current, effect: NO_EFFECT };
      }
      return {
        state: { ...current, offeredProjects: event.workspaces },
        effect: NO_EFFECT,
      };
    }

    case 'SnapshotReset': {
      return {
        state: event.projection
          ? { ...current, projection: event.projection }
          : current,
        effect: REFRESH_ALL_EFFECT,
      };
    }

    case 'RunCreated': {
      const alreadyLoaded = current.runs.some(
        (r) => r.runId === event.run.runId,
      );
      const detailReady =
        current.selectedRunId !== event.run.runId ||
        current.activeRunDetail?.run.runId === event.run.runId;
      if (alreadyLoaded && detailReady) {
        return { state: current, effect: NO_EFFECT };
      }
      return { state: current, effect: REFRESH_ALL_EFFECT };
    }

    case 'RunDeleted': {
      const exists = current.runs.some((r) => r.runId === event.runId);
      if (!exists && current.activeRunDetail?.run.runId !== event.runId) {
        return { state: current, effect: NO_EFFECT };
      }
      const nextRuns = current.runs.filter((r) => r.runId !== event.runId);
      const nextDetail =
        current.activeRunDetail?.run.runId === event.runId
          ? null
          : current.activeRunDetail;
      const nextProjection = current.projection
        ? {
            ...current.projection,
            standingApprovals: current.projection.standingApprovals.filter(
              (a) => a.runId !== event.runId,
            ),
          }
        : null;
      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: nextDetail,
          projection: nextProjection,
        },
        effect: REFRESH_ALL_EFFECT,
      };
    }

    case 'MemberUpdated': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;
      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;

      const isMemberWorking =
        event.member.sessionState === 'working' ||
        event.member.materialization === 'spawning';

      let nextDetail = current.activeRunDetail;
      let rolledTokens: number | undefined;
      let rolledCost: number | undefined;
      let newlyErroredOnActive = false;

      if (detail) {
        const mIdx = detail.members.findIndex(
          (m) => m.roleId === event.member.roleId,
        );
        const prevMember = mIdx >= 0 ? detail.members[mIdx] : null;
        newlyErroredOnActive =
          prevMember?.statusReason !== event.member.statusReason &&
          Boolean(event.member.statusReason);
        const nextMembers =
          mIdx >= 0
            ? detail.members.map((m, i) => (i === mIdx ? event.member : m))
            : [...detail.members, event.member];
        rolledTokens = nextMembers.reduce((sum, m) => sum + m.tokensTotal, 0);
        rolledCost = nextMembers.reduce((sum, m) => sum + m.costMicrosUsd, 0);
        const clearRecover =
          event.member.executionMode !== 'external' && isMemberWorking;
        nextDetail = {
          ...detail,
          members: nextMembers,
          posts: prevMember ? markPulled(detail.posts, nextMembers, prevMember, event.member) : detail.posts,
          run: {
            ...detail.run,
            tokensTotal: rolledTokens,
            costMicrosUsd: rolledCost,
            ...(clearRecover
              ? { canRecover: false, interruptedReason: null }
              : {}),
          },
          globalRevision: Math.max(detail.globalRevision, event.globalRevision),
        };
      }

      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => {
        const prevWorking = card.workingRoleIds ?? [];
        const hasInWorking = prevWorking.includes(event.member.roleId);
        const nextWorking = isMemberWorking
          ? hasInWorking
            ? prevWorking
            : [...prevWorking, event.member.roleId]
          : hasInWorking
            ? prevWorking.filter((id) => id !== event.member.roleId)
            : prevWorking;
        const clearRecover =
          event.member.executionMode !== 'external' && isMemberWorking;
        return {
          ...card,
          workingRoleIds: nextWorking,
          ...(rolledTokens !== undefined ? { tokensTotal: rolledTokens } : {}),
          ...(rolledCost !== undefined ? { costMicrosUsd: rolledCost } : {}),
          ...(clearRecover
            ? { canRecover: false, interruptedReason: null }
            : {}),
        };
      });

      const effect: DeltaSyncEffect =
        isSelected && (!detail || newlyErroredOnActive)
          ? { kind: 'refresh_run_detail', runId: event.runId }
          : NO_EFFECT;

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: nextDetail,
        },
        effect,
      };
    }

    case 'MemberPulled': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;
      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      if (!detail) {
        return {
          state: current,
          effect: isSelected
            ? { kind: 'refresh_run_detail', runId: event.runId }
            : NO_EFFECT,
        };
      }

      const mIdx = detail.members.findIndex((m) => m.roleId === event.roleId);
      if (mIdx < 0) {
        return {
          state: current,
          effect: { kind: 'refresh_run_detail', runId: event.runId },
        };
      }

      const prevMember = detail.members[mIdx];
      const nextLastPulled = Math.max(
        prevMember.lastPulledSeq,
        event.lastPulledSeq,
      );
      const mergedPointSet = new Set<number>(prevMember.pointPulledSeqs);
      for (const s of event.sweptSeqs) {
        if (s > nextLastPulled) mergedPointSet.add(s);
      }
      const nextPointPulled = Array.from(mergedPointSet)
        .filter((s) => s > nextLastPulled)
        .sort((a, b) => a - b);

      const nextMembers = detail.members.slice();
      nextMembers[mIdx] = {
        ...prevMember,
        lastPulledSeq: nextLastPulled,
        pointPulledSeqs: nextPointPulled,
        updatedAtMs: Math.max(prevMember.updatedAtMs, event.timestampMs),
      };

      const nextPosts = markPulled(detail.posts, nextMembers, prevMember, nextMembers[mIdx]);

      return {
        state: {
          ...current,
          activeRunDetail: {
            ...detail,
            members: nextMembers,
            posts: nextPosts,
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          },
        },
        effect: NO_EFFECT,
      };
    }

    case 'RunUpdated': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;
      const prevCard = current.runs[runIdx];
      const statusChanged = prevCard.status !== event.run.status;
      const terminalOrWaiting =
        event.run.status === 'completed' ||
        event.run.status === 'archived' ||
        event.run.status === 'waiting_decision';

      const stageMeta = resolveStageMeta(
        event.run.presetId,
        event.run.currentStageId,
        event.run.status,
        current.workflows,
        prevCard.currentStageTitle,
        prevCard.stageIndex,
        prevCard.stageCount,
      );

      const resolvedCanRecover =
        event.run.canRecover !== undefined
          ? event.run.canRecover
          : terminalOrWaiting
            ? false
            : statusChanged
              ? event.run.status === 'paused'
              : prevCard.canRecover;
      const resolvedInterruptedReason =
        event.run.interruptedReason !== undefined
          ? event.run.interruptedReason
          : terminalOrWaiting
            ? null
            : prevCard.interruptedReason;

      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => ({
        ...card,
        title: event.run.title,
        titleAuto: event.run.titleAuto,
        pinned: event.run.pinned,
        unread:
          event.run.unread !== undefined ? event.run.unread : card.unread,
        preArchiveStatus: event.run.preArchiveStatus,
        status: event.run.status,
        currentStageId: event.run.currentStageId,
        ...stageMeta,
        autonomousWakesSinceUser: event.run.autonomousWakesSinceUser,
        maxAutonomousTurns: event.run.maxAutonomousTurns,
        updatedAtMs: Math.max(card.updatedAtMs, event.run.updatedAtMs),
        ...(event.run.tokensTotal !== undefined
          ? { tokensTotal: event.run.tokensTotal }
          : {}),
        ...(event.run.costMicrosUsd !== undefined
          ? { costMicrosUsd: event.run.costMicrosUsd }
          : {}),
        canRecover: resolvedCanRecover,
        interruptedReason: resolvedInterruptedReason,
      }));

      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      const nextDetail = detail
        ? {
            ...detail,
            run: {
              ...detail.run,
              ...event.run,
              tokensTotal:
                event.run.tokensTotal ?? detail.run.tokensTotal,
              costMicrosUsd:
                event.run.costMicrosUsd ?? detail.run.costMicrosUsd,
              canRecover:
                event.run.canRecover !== undefined
                  ? event.run.canRecover
                  : terminalOrWaiting
                    ? false
                    : statusChanged
                      ? event.run.status === 'paused' && detail.posts.length > 0
                      : detail.run.canRecover,
              interruptedReason:
                event.run.interruptedReason !== undefined
                  ? event.run.interruptedReason
                  : terminalOrWaiting
                    ? null
                    : detail.run.interruptedReason,
            },
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          }
        : current.activeRunDetail;

      const needsDetailFetch =
        isSelected &&
        (!detail ||
          (statusChanged &&
            event.run.canRecover === undefined &&
            (event.run.status === 'paused' || event.run.status === 'running')));

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: nextDetail,
        },
        effect: needsDetailFetch
          ? { kind: 'refresh_run_detail', runId: event.runId }
          : NO_EFFECT,
      };
    }

    case 'PostCreated': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;
      const note =
        event.post.kind !== 'spec' && event.post.status !== 'retracted'
          ? summarizePostNote(event.post)
          : null;

      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => ({
        ...card,
        updatedAtMs: Math.max(card.updatedAtMs, event.post.createdAtMs),
        ...(note !== null ? { summaryNote: note } : {}),
        ...(!isSelected && event.post.authorRole !== 'user'
          ? { unread: true }
          : {}),
      }));

      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      if (!detail) {
        return {
          state: { ...current, runs: nextRuns },
          effect: isSelected
            ? { kind: 'refresh_run_detail', runId: event.runId }
            : NO_EFFECT,
        };
      }

      let nextPosts = upsertPostSorted(detail.posts, event.post);
      if (event.post.supersedesSeq !== null) {
        nextPosts = recomputeDeadChains(nextPosts);
      }

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: {
            ...detail,
            posts: nextPosts,
            run: {
              ...detail.run,
              ...(event.post.planSnapshot && (detail.run.swarmPlan?.updatedBySeq ?? 0) < event.post.seq
                ? { swarmPlan: event.post.planSnapshot } : {}),
              nextSeq: Math.max(detail.run.nextSeq, event.post.seq + 1),
              updatedAtMs: Math.max(
                detail.run.updatedAtMs,
                event.post.createdAtMs,
              ),
            },
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          },
        },
        effect: NO_EFFECT,
      };
    }

    case 'PostEdited': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;
      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => ({
        ...card,
        updatedAtMs: Math.max(card.updatedAtMs, event.post.updatedAtMs),
      }));

      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      if (!detail) {
        return {
          state: { ...current, runs: nextRuns },
          effect: isSelected
            ? { kind: 'refresh_run_detail', runId: event.runId }
            : NO_EFFECT,
        };
      }

      if (detail.posts[lowerBound(detail.posts, event.post.seq)]?.seq !== event.post.seq) {
        return {
          state: { ...current, runs: nextRuns },
          effect: NO_EFFECT,
        };
      }

      const nextPosts = recomputeDeadChains(
        upsertPostSorted(detail.posts, event.post),
      );

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: {
            ...detail,
            posts: nextPosts,
            run: {
              ...detail.run,
              updatedAtMs: Math.max(
                detail.run.updatedAtMs,
                event.post.updatedAtMs,
              ),
            },
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          },
        },
        effect: NO_EFFECT,
      };
    }

    case 'PostRetracted': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;
      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => ({
        ...card,
        updatedAtMs: Math.max(card.updatedAtMs, event.retractedAtMs),
      }));

      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      if (!detail) {
        return {
          state: { ...current, runs: nextRuns },
          effect: isSelected
            ? { kind: 'refresh_run_detail', runId: event.runId }
            : NO_EFFECT,
        };
      }

      const pIdx = detail.posts.findIndex((p) => p.seq === event.seq);
      if (pIdx < 0) {
        return {
          state: { ...current, runs: nextRuns },
          effect: NO_EFFECT,
        };
      }

      if (detail.posts[pIdx].globalRevision > event.globalRevision) {
        return { state: { ...current, runs: nextRuns }, effect: NO_EFFECT };
      }
      const patchedPosts = detail.posts.slice();
      patchedPosts[pIdx] = {
        ...patchedPosts[pIdx],
        status: 'retracted',
        canEditInPlace: false,
        globalRevision: event.globalRevision,
        updatedAtMs: event.retractedAtMs,
      };
      const nextPosts = recomputeDeadChains(patchedPosts);

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: {
            ...detail,
            posts: nextPosts,
            run: {
              ...detail.run,
              updatedAtMs: Math.max(detail.run.updatedAtMs, event.retractedAtMs),
            },
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          },
        },
        effect: NO_EFFECT,
      };
    }

    case 'PostSuperseded': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;
      const note = summarizePostNote(event.supersedingPost);
      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => ({
        ...card,
        updatedAtMs: Math.max(
          card.updatedAtMs,
          event.supersedingPost.createdAtMs,
        ),
        ...(note !== null ? { summaryNote: note } : {}),
        ...(!isSelected && event.supersedingPost.authorRole !== 'user'
          ? { unread: true }
          : {}),
      }));

      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      if (!detail) {
        return {
          state: { ...current, runs: nextRuns },
          effect: isSelected
            ? { kind: 'refresh_run_detail', runId: event.runId }
            : NO_EFFECT,
        };
      }

      const oldIdx = detail.posts.findIndex(
        (p) => p.seq === event.supersededSeq,
      );
      const withSuperseded = detail.posts.slice();
      if (oldIdx >= 0 && withSuperseded[oldIdx].globalRevision <= event.globalRevision) withSuperseded[oldIdx] = {
        ...withSuperseded[oldIdx],
        status: 'superseded',
        supersededBySeq: event.supersedingPost.seq,
        canEditInPlace: false,
        globalRevision: event.globalRevision,
        updatedAtMs: event.supersedingPost.createdAtMs,
      };
      const nextPosts = recomputeDeadChains(
        upsertPostSorted(withSuperseded, event.supersedingPost),
      );

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: {
            ...detail,
            posts: nextPosts,
            run: {
              ...detail.run,
              nextSeq: Math.max(
                detail.run.nextSeq,
                event.supersedingPost.seq + 1,
              ),
              updatedAtMs: Math.max(
                detail.run.updatedAtMs,
                event.supersedingPost.createdAtMs,
              ),
            },
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          },
        },
        effect: NO_EFFECT,
      };
    }

    case 'JoinBarrierUpdated': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;
      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => ({
        ...card,
        activeRoleIds: event.joinBarrier.pendingRoleIds,
        completedRoleIds: event.joinBarrier.completedRoleIds,
      }));

      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      if (!detail) {
        return {
          state: { ...current, runs: nextRuns },
          effect: isSelected
            ? { kind: 'refresh_run_detail', runId: event.runId }
            : NO_EFFECT,
        };
      }

      const completedSeqs: Record<string, number> = {};
      for (const b of event.joinBarrier.branches) {
        if (b.completed && b.completedSeq !== null) {
          completedSeqs[b.roleId] = b.completedSeq;
        }
      }
      const nextStages = detail.stages.map((sp) =>
        sp.stage.id === event.joinBarrier.stageId
          ? { ...sp, completedSeqs: { ...sp.completedSeqs, ...completedSeqs } }
          : sp,
      );

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: {
            ...detail,
            joinBarrierState: event.joinBarrier,
            stages: nextStages,
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          },
        },
        effect: NO_EFFECT,
      };
    }

    case 'StageAdvanced': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;
      const prevCard = current.runs[runIdx];
      const stageMeta = resolveStageMeta(
        prevCard.presetId,
        event.toStageId,
        event.runStatus,
        current.workflows,
        prevCard.currentStageTitle,
        prevCard.stageIndex,
        prevCard.stageCount,
      );

      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => ({
        ...card,
        status: event.runStatus,
        currentStageId: event.toStageId,
        ...stageMeta,
        updatedAtMs: Math.max(card.updatedAtMs, event.timestampMs),
        ...(event.runStatus === 'completed'
          ? { canRecover: false, interruptedReason: null }
          : {}),
      }));

      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      const nextDetail = detail
        ? {
            ...detail,
            run: {
              ...detail.run,
              currentStageId: event.toStageId,
              status: event.runStatus,
              stageEpoch: event.stageEpoch ?? detail.run.stageEpoch,
              stageStartedSeq: event.stageStartedSeq,
              updatedAtMs: Math.max(detail.run.updatedAtMs, event.timestampMs),
              ...(event.runStatus === 'completed'
                ? { canRecover: false, interruptedReason: null }
                : {}),
            },
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          }
        : current.activeRunDetail;

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: nextDetail,
        },
        effect: isSelected
          ? { kind: 'refresh_run_detail', runId: event.runId }
          : NO_EFFECT,
      };
    }

    case 'DecisionRequested': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;

      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => ({
        ...card,
        status:
          card.status === 'archived' ? card.status : 'waiting_decision',
        pendingDecisionSeq: event.decision.seq,
        pendingDecisionRole: event.decision.authorRole,
        pendingDecisionQuestion: event.decision.spec.question,
        updatedAtMs: Math.max(card.updatedAtMs, event.post.createdAtMs),
        canRecover: false,
        interruptedReason: null,
        ...(!isSelected ? { unread: true } : {}),
      }));

      const approvalCard = toStandingApprovalCard(event.decision);
      const nextProjection = current.projection
        ? {
            ...current.projection,
            standingApprovals: current.projection.standingApprovals.some(
              (a) => a.id === approvalCard.id,
            )
              ? current.projection.standingApprovals.map((a) =>
                  a.id === approvalCard.id ? approvalCard : a,
                )
              : [...current.projection.standingApprovals, approvalCard],
            globalRevision: Math.max(
              current.projection.globalRevision,
              event.globalRevision,
            ),
          }
        : null;

      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      const nextDetail = detail
        ? {
            ...detail,
            run: {
              ...detail.run,
              status:
                detail.run.status === 'archived'
                  ? detail.run.status
                  : ('waiting_decision' as const),
              nextSeq: Math.max(detail.run.nextSeq, event.post.seq + 1),
              updatedAtMs: Math.max(
                detail.run.updatedAtMs,
                event.post.createdAtMs,
              ),
              canRecover: false,
              interruptedReason: null,
            },
            posts: upsertPostSorted(detail.posts, event.post),
            activeDecisions: detail.activeDecisions.some(
              (d) => d.decisionId === event.decision.decisionId,
            )
              ? detail.activeDecisions.map((d) =>
                  d.decisionId === event.decision.decisionId
                    ? event.decision
                    : d,
                )
              : [...detail.activeDecisions, event.decision],
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          }
        : current.activeRunDetail;

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: nextDetail,
          projection: nextProjection,
        },
        effect: isSelected
          ? { kind: 'refresh_run_detail', runId: event.runId }
          : NO_EFFECT,
      };
    }

    case 'DecisionResolved': {
      const runIdx = current.runs.findIndex((r) => r.runId === event.runId);
      if (runIdx < 0) {
        return { state: current, effect: REFRESH_ALL_EFFECT };
      }
      const isSelected = current.selectedRunId === event.runId;

      const remainingApprovals = current.projection
        ? current.projection.standingApprovals.filter(
            (a) => a.id !== event.decisionId,
          )
        : [];
      const nextOpenForRun =
        remainingApprovals.find((a) => a.runId === event.runId) ?? null;

      const nextProjection = current.projection
        ? {
            ...current.projection,
            standingApprovals: remainingApprovals,
            globalRevision: Math.max(
              current.projection.globalRevision,
              event.globalRevision,
            ),
          }
        : null;

      const nextRuns = patchRunCardAt(current.runs, runIdx, (card) => ({
        ...card,
        status: nextOpenForRun
          ? 'waiting_decision'
          : card.status === 'waiting_decision'
            ? 'running'
            : card.status,
        pendingDecisionSeq: nextOpenForRun ? nextOpenForRun.seq : null,
        pendingDecisionRole: nextOpenForRun ? nextOpenForRun.authorRole : null,
        pendingDecisionQuestion: nextOpenForRun
          ? nextOpenForRun.spec.question
          : null,
        autonomousWakesSinceUser: 0,
        updatedAtMs: Math.max(card.updatedAtMs, event.replyPost.createdAtMs),
      }));

      const detail =
        current.activeRunDetail?.run.runId === event.runId
          ? current.activeRunDetail
          : null;
      const nextDetail = detail
        ? {
            ...detail,
            run: {
              ...detail.run,
              status: nextOpenForRun
                ? ('waiting_decision' as const)
                : detail.run.status === 'waiting_decision'
                  ? ('running' as const)
                  : detail.run.status,
              autonomousWakesSinceUser: 0,
              nextSeq: Math.max(detail.run.nextSeq, event.replyPost.seq + 1),
              updatedAtMs: Math.max(
                detail.run.updatedAtMs,
                event.replyPost.createdAtMs,
              ),
            },
            posts: upsertPostSorted(
              detail.posts.map((p) =>
                p.seq === event.seq && p.decision
                  ? {
                      ...p,
                      decision: { ...p.decision, resolution: event.resolution },
                    }
                  : p,
              ),
              event.replyPost,
            ),
            activeDecisions: detail.activeDecisions.filter(
              (d) => d.decisionId !== event.decisionId,
            ),
            globalRevision: Math.max(detail.globalRevision, event.globalRevision),
          }
        : current.activeRunDetail;

      return {
        state: {
          ...current,
          runs: nextRuns,
          activeRunDetail: nextDetail,
          projection: nextProjection,
        },
        effect: isSelected
          ? { kind: 'refresh_run_detail', runId: event.runId }
          : NO_EFFECT,
      };
    }
  }
}
