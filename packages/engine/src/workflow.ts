import type {
  BoardRun,
  BoardRunMember,
  JoinBarrierBranch,
  JoinBarrierState,
  RoleProfile,
  StageProgress,
  StatusTag,
  SwarmStyle,
  WorkflowPreset,
  WorkflowStage,
} from '@whiteboard/protocol';
import type { StoredBoardPost } from './store.js';
import type { SupersedeChainAnalysis } from './timeliness.js';

/**
 * Disabled Role Guard:
 * Checks whether any mentioned `@roleId` refers to a known role profile that is
 * globally disabled or not enrolled in the current workflow run.
 */
export function findDisabledMentionedRoles(
  mentions: string[],
  allRoleProfiles: RoleProfile[],
  enrolledMembers: BoardRunMember[],
): string[] {
  const profileMap = new Map(allRoleProfiles.map((p) => [p.roleId, p]));
  const enrolledSet = new Set(enrolledMembers.map((m) => m.roleId));
  const disabled = new Set<string>();

  for (const token of mentions) {
    if (!token.startsWith('@')) continue;
    const roleId = token.slice(1).toLowerCase();
    if (roleId === 'user' || roleId === 'all') continue;
    const profile = profileMap.get(roleId);
    if (!profile) continue;
    if (!profile.enabled || !enrolledSet.has(roleId)) {
      disabled.add(roleId);
    }
  }

  return Array.from(disabled);
}

/**
 * Finds the caller's latest active/edited `kind === 'status'` post in the current stage
 * and `stage_epoch` for automatic status superseding.
 */
export function findPreviousStatusPostInStage(
  posts: StoredBoardPost[],
  authorRole: string,
  stageStartedSeq: number,
  stageEpoch: number,
): StoredBoardPost | null {
  let latest: StoredBoardPost | null = null;
  for (const post of posts) {
    if (
      post.authorRole === authorRole &&
      post.kind === 'status' &&
      post.stageEpoch === stageEpoch &&
      post.seq >= stageStartedSeq &&
      (post.status === 'active' || post.status === 'edited') &&
      post.supersededBySeq === null
    ) {
      latest = post;
    }
  }
  return latest;
}

/**
 * Resolves the coordinator roleId for a Swarm-mode workflow preset.
 */
export function resolveSwarmCoordinatorRoleId(
  preset: WorkflowPreset,
  members?: BoardRunMember[],
): string | null {
  if (preset.mode !== 'swarm') return null;
  const enrolledSet = members ? new Set(members.map((m) => m.roleId)) : null;
  if (
    preset.coordinatorRoleId &&
    (!enrolledSet || enrolledSet.has(preset.coordinatorRoleId))
  ) {
    return preset.coordinatorRoleId;
  }
  const firstStageRole = preset.stages[0]?.roleIds.find(
    (r) => !enrolledSet || enrolledSet.has(r),
  );
  return firstStageRole ?? members?.[0]?.roleId ?? preset.coordinatorRoleId ?? null;
}

const SWARM_REVIEW_ROLE_IDS = new Set(['reviewer', 'qa', 'fact-checker']);

/**
 * Identifies review/verification roles (including merged `reviewer`, legacy `qa` / `fact-checker`,
 * and their numbered Swarm clones `*-1`..`*-6`).
 */
export function isSwarmReviewRole(
  roleId: string,
  member?: Pick<BoardRunMember, 'templateRoleId'> | null,
): boolean {
  const base = (member?.templateRoleId ?? roleId).toLowerCase();
  if (SWARM_REVIEW_ROLE_IDS.has(base)) return true;
  const numbered = /^([a-z0-9][a-z0-9_-]*)-[1-6]$/.exec(base);
  return Boolean(numbered && SWARM_REVIEW_ROLE_IDS.has(numbered[1]));
}

export const SWARM_COORDINATOR_CC_TAGS: ReadonlySet<StatusTag> = new Set<StatusTag>([
  'changes-requested',
  'approved',
  'blocked',
]);

export const PEER_REWORK_LIMIT = 2;

type ReviewTopic = Pick<StoredBoardPost, 'stageEpoch' | 'taskId' | 'replyToSeq' | 'supersedesSeq'>;

/** Use the existing transaction snapshot. A revision replaces content, not a round already dispatched. */
export function needsPeerArbitration(
  current: ReviewTopic & { seq?: number; authorRole: string; mentions: string[] },
  coordinator: string,
  members: BoardRunMember[],
  analysis: SupersedeChainAnalysis,
): boolean {
  const targets = (tokens: string[], role: string) =>
    tokens.includes('@' + role) || tokens.includes('at-all') || tokens.includes('@all');
  const author = current.authorRole;
  const peers = members.filter(m => m.roleId !== author && m.roleId !== coordinator && targets(current.mentions, m.roleId));
  if (!peers.length) return false;

  // A task takes precedence over a discussion thread. Unthreaded reviews and
  // replies to them share the pair's stage-local counter. Cache long reply chains.
  type Topic = string | number | null;
  const cache = new Map<number, Topic>();
  function topic(post: ReviewTopic): Topic {
    const visited: number[] = [];
    let key: Topic = post.taskId ?? null;
    let parentSeq = post.replyToSeq ?? post.supersedesSeq;
    while (key === null && parentSeq != null) {
      const parent = analysis.bySeq.get(parentSeq);
      if (!parent || parent.stageEpoch !== current.stageEpoch) break;
      if (cache.has(parentSeq)) { key = cache.get(parentSeq)!; break; }
      visited.push(parentSeq);
      const next = parent.replyToSeq ?? parent.supersedesSeq;
      key = parent.taskId ?? (next == null && parent.statusTag !== 'changes-requested' && parent.kind !== 'spec' ? parent.seq : null);
      parentSeq = next != null && next < parentSeq ? next : null;
    }
    for (const seq of visited) cache.set(seq, key);
    return key;
  }

  const subject = topic(current);
  const rounds = new Map<string, number>();
  for (const entry of analysis.bySeq.values()) {
    if (entry.seq === current.seq || entry.stageEpoch !== current.stageEpoch || analysis.deadSeqs.has(entry.seq)) continue;
    const lead = entry.authorRole === coordinator || entry.authorRole === 'user';
    if (!lead && entry.statusTag !== 'changes-requested' && entry.statusTag !== 'approved') continue;
    if (topic(entry) !== subject) continue;
    const to = (id: string) => !entry.withdrawnRoleIds?.includes(id) && (targets(entry.mentions, id) ||
      (!entry.explicitMentions && !entry.mentions.length && entry.replyToSeq != null &&
        analysis.bySeq.get(entry.replyToSeq)?.authorRole === id));
    for (const { roleId } of peers) {
      if (lead) {
        if (to(author) || to(roleId)) rounds.delete(roleId);
      } else if ((entry.authorRole === author && to(roleId)) || (entry.authorRole === roleId && to(author))) {
        if (entry.statusTag === 'approved') rounds.delete(roleId);
        else rounds.set(roleId, (rounds.get(roleId) ?? 0) + 1);
      }
    }
  }
  return [...rounds.values()].some(n => n >= PEER_REWORK_LIMIT);
}

/**
 * In Swarm `roles` mode, review/verification posts and any non-coordinator `[changes-requested]`
 * must route exclusively to the coordinator first for triage/veto before waking implementers.
 * Capability CC and the peer rework limit are applied to stored recipients at write time.
 */
export function isSwarmCoordinatorGatedPost(params: {
  authorRole: string;
  statusTag?: StatusTag | null;
  coordinatorRoleId?: string | null;
  authorMember?: Pick<BoardRunMember, 'templateRoleId'> | null;
  swarmStyle?: SwarmStyle | null;
}): boolean {
  const { authorRole, statusTag, coordinatorRoleId, authorMember, swarmStyle } = params;
  if (swarmStyle === 'capability') {
    return false;
  }
  if (
    !coordinatorRoleId ||
    authorRole === coordinatorRoleId ||
    authorRole === 'user' ||
    authorRole === 'system'
  ) {
    return false;
  }
  return (
    statusTag === 'changes-requested' ||
    isSwarmReviewRole(authorRole, authorMember)
  );
}

/**
 * Computes the Parallel Stage Join Barrier state for the run's current stage.
 * In linear pipeline mode, ALL required roles in `stage.roleIds` must post `[done]`/`[approved]`.
 * In Swarm mode, ONLY the coordinator role posting `[done]`/`[approved]` unlocks final completion/gate.
 */
export function computeJoinBarrierState(
  run: BoardRun,
  preset: WorkflowPreset,
  posts: StoredBoardPost[],
  members: BoardRunMember[],
  analysis: SupersedeChainAnalysis,
): JoinBarrierState | null {
  if (
    !run.currentStageId ||
    run.status === 'completed' ||
    run.status === 'archived'
  ) {
    return null;
  }

  const stageIdx = preset.stages.findIndex((s) => s.id === run.currentStageId);
  if (stageIdx < 0) {
    return null;
  }

  const stage = preset.stages[stageIdx];
  const enrolledSet = new Set(members.map((m) => m.roleId));
  const isSwarm = preset.mode === 'swarm';
  let requiredRoleIds: string[];
  if (isSwarm) {
    const coordinator = resolveSwarmCoordinatorRoleId(preset, members);
    requiredRoleIds = coordinator ? [coordinator] : [];
  } else {
    const filteredRoleIds = stage.roleIds.filter((roleId) =>
      enrolledSet.has(roleId),
    );
    requiredRoleIds =
      filteredRoleIds.length > 0 ? filteredRoleIds : [...stage.roleIds];
  }

  const branches: JoinBarrierBranch[] = [];
  const completedRoleIds: string[] = [];
  const pendingRoleIds: string[] = [];

  const latest = new Map<string, StoredBoardPost>();
  for (const post of posts) {
    if (post.stageEpoch === run.stageEpoch && post.seq > run.stageStartedSeq && post.statusTag && analysis.isLiveLeaf(post)) {
      latest.set(post.authorRole, post);
    }
  }
  for (const roleId of requiredRoleIds) {
    const qualifyingPost = latest.get(roleId);
    if (qualifyingPost && (qualifyingPost.statusTag === 'done' || qualifyingPost.statusTag === 'approved')) {
      completedRoleIds.push(roleId);
      branches.push({
        roleId,
        completed: true,
        completedSeq: qualifyingPost.seq,
        statusTag: qualifyingPost.statusTag as StatusTag,
      });
    } else {
      pendingRoleIds.push(roleId);
      branches.push({
        roleId,
        completed: false,
        completedSeq: null,
        statusTag: null,
      });
    }
  }

  const nextStageId =
    isSwarm
      ? null
      : stageIdx + 1 < preset.stages.length
        ? preset.stages[stageIdx + 1].id
        : null;

  return {
    stageId: stage.id,
    stageTitle: stage.title,
    stageEpoch: run.stageEpoch,
    isParallel: !isSwarm && requiredRoleIds.length > 1,
    requiredRoleIds,
    completedRoleIds,
    pendingRoleIds,
    branches,
    isUnlocked: requiredRoleIds.length > 0 && pendingRoleIds.length === 0,
    handoff: stage.handoff,
    nextStageId,
  };
}

/**
 * Computes per-stage progress across the entire workflow preset for UI pipeline rendering.
 */
export function computeStagesProgress(
  run: BoardRun,
  preset: WorkflowPreset,
  posts: StoredBoardPost[],
  analysis: SupersedeChainAnalysis,
): StageProgress[] {
  const isFinished = run.status === 'completed' || run.status === 'archived';
  const currentIdx = run.currentStageId
    ? preset.stages.findIndex((s) => s.id === run.currentStageId)
    : -1;

  const latest = new Map<string, StoredBoardPost>();
  const current = new Map<string, StoredBoardPost>();
  for (const post of posts) {
    if (!post.statusTag || !analysis.isLiveLeaf(post)) continue;
    latest.set(post.authorRole, post);
    if (post.stageEpoch === run.stageEpoch && post.seq > run.stageStartedSeq) current.set(post.authorRole, post);
  }
  return preset.stages.map((stage, index) => {
    let status: StageProgress['status'];
    if (isFinished || (currentIdx >= 0 && index < currentIdx)) {
      status = 'completed';
    } else if (index === currentIdx) {
      status = 'active';
    } else {
      status = 'pending';
    }

    const completedSeqs: Record<string, number> = {};
    for (const roleId of stage.roleIds) {
      const latestPost = status === 'active' ? current.get(roleId) : status === 'completed' ? latest.get(roleId) : undefined;
      if (latestPost && (latestPost.statusTag === 'done' || latestPost.statusTag === 'approved')) {
        completedSeqs[roleId] = latestPost.seq;
      }
    }

    return {
      stage,
      index,
      status,
      completedSeqs,
    };
  });
}

/**
 * Resolves the target earlier stage when a reviewer or QA posts `[changes-requested]`.
 */
export function findReentryStage(
  run: BoardRun,
  preset: WorkflowPreset,
  mentions: string[],
): WorkflowStage | null {
  if (!run.currentStageId) return null;
  const currentIdx = preset.stages.findIndex((s) => s.id === run.currentStageId);
  if (currentIdx <= 0) return null;

  const mentionedRoleIds = new Set(
    mentions
      .filter((m) => m.startsWith('@'))
      .map((m) => m.slice(1).toLowerCase()),
  );

  for (let i = currentIdx - 1; i >= 0; i--) {
    const stage = preset.stages[i];
    if (stage.roleIds.some((r) => mentionedRoleIds.has(r))) {
      return stage;
    }
  }

  return preset.stages[currentIdx - 1] ?? null;
}

/**
 * Collects unique role IDs belonging to a workflow preset's stages.
 */
export function collectPresetRoleIds(preset: WorkflowPreset): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  if (preset.mode === 'swarm' && preset.coordinatorRoleId) {
    seen.add(preset.coordinatorRoleId);
    ordered.push(preset.coordinatorRoleId);
  }
  for (const stage of preset.stages) {
    for (const roleId of stage.roleIds) {
      if (!seen.has(roleId)) {
        seen.add(roleId);
        ordered.push(roleId);
      }
    }
  }
  return ordered;
}
