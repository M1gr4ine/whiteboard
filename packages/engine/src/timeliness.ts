import type {
  BoardPost,
  BoardDeltaEvent,
  BoardReadTombstone,
  BoardRun,
  BoardRunMember,
} from '@whiteboard/protocol';
import {
  type BoardStore,
  type StoredBoardPost,
  stripStoredPostMeta,
} from './store.js';
import { isSwarmCoordinatorGatedPost } from './workflow.js';

export interface SupersedeChainAnalysis {
  bySeq: Map<number, StoredBoardPost>;
  leafBySeq: Map<number, StoredBoardPost>;
  leafByRootSeq: Map<number, StoredBoardPost>;
  deadSeqs: Set<number>;
  isLiveLeaf(post: StoredBoardPost): boolean;
  findPulledAncestorSeq(
    post: StoredBoardPost,
    prevLastPulledSeq: number,
    pointPulledSeqs: number[],
  ): number | null;
}

/**
 * Evaluates lazy expiry within a single `nowMs` snapshot:
 * - Time TTL: `expires_at_ms <= nowMs`
 * - Stage TTL: bound to `expire_after_stage_epoch` so stage rollback (which increments
 *   `stage_epoch`) NEVER resurrects an expired stage-scoped note!
 */
export function evaluateLazyExpiry(
  store: BoardStore,
  run: BoardRun,
  posts: StoredBoardPost[],
  nowMs: number,
  persist: boolean,
  events?: BoardDeltaEvent[],
): { posts: StoredBoardPost[]; expiredSeqs: number[] } {
  const expiredSeqs: number[] = [];
  let expiryRevision = 0;
  const nextPosts: StoredBoardPost[] = [];

  for (const post of posts) {
    const isActiveOrEdited =
      post.status === 'active' || post.status === 'edited';
    const timeExpired = post.expiresAtMs !== null && post.expiresAtMs <= nowMs;

    const stageExpired =
      post.expireAfterStageId !== null &&
      (run.status === 'completed' ||
        run.status === 'archived' ||
        (post.expireAfterStageEpoch !== undefined &&
          post.expireAfterStageEpoch !== null &&
          run.stageEpoch > post.expireAfterStageEpoch));

    if (isActiveOrEdited && (timeExpired || stageExpired)) {
      expiredSeqs.push(post.seq);
      if (persist) {
        expiryRevision ||= store.nextGlobalRevision();
        const updated = store.updatePost(run.runId, post.seq, {
          globalRevision: expiryRevision,
          status: 'expired',
          updatedAtMs: nowMs,
        });
        nextPosts.push(updated);
      } else {
        nextPosts.push({ ...post, status: 'expired' });
      }
    } else {
      nextPosts.push(post);
    }
  }

  if (persist && expiredSeqs.length) {
    const analysis = analyzeSupersedeChains(nextPosts);
    const members = store.listMembers(run.runId);
    for (const seq of expiredSeqs) {
      const post = enrichPostForView(analysis.bySeq.get(seq)!, members, analysis);
      const delta = store.appendChange(run.runId, {
        type: 'PostEdited', runId: run.runId, globalRevision: expiryRevision, timestampMs: nowMs, post,
      }, nowMs);
      events?.push(delta);
    }
  }
  return { posts: nextPosts, expiredSeqs };
}

/**
 * Terminal-Leaf-First Dead-Chain Rule:
 * Resolves every `root_seq` supersede chain's true terminal leaf FIRST across ALL
 * posts in the run (NEVER pre-filtering by `status = 'active'`), THEN inspects
 * the terminal leaf's status (`active` / `edited` vs `retracted` / `expired`).
 * If the terminal leaf `C` of `A -> B -> C` is retracted or expired, the ENTIRE
 * chain is dead and neither `A` nor `B` can ever be resurrected.
 */
export function analyzeSupersedeChains(
  posts: StoredBoardPost[],
): SupersedeChainAnalysis {
  const bySeq = new Map<number, StoredBoardPost>();
  const byRoot = new Map<number, StoredBoardPost[]>();

  for (const p of posts) {
    bySeq.set(p.seq, p);
    const group = byRoot.get(p.rootSeq);
    if (group) {
      group.push(p);
    } else {
      byRoot.set(p.rootSeq, [p]);
    }
  }

  const leafBySeq = new Map<number, StoredBoardPost>();
  const leafByRootSeq = new Map<number, StoredBoardPost>();
  const deadSeqs = new Set<number>();

  for (const [rootSeq, chainPosts] of byRoot.entries()) {
    // Walk forward from the highest-seq terminal candidate (supersededBySeq === null)
    const terminals = chainPosts.filter((p) => p.supersededBySeq === null);
    let leaf: StoredBoardPost;
    if (terminals.length > 0) {
      leaf = terminals[terminals.length - 1];
    } else {
      // Fallback: walk supersededBySeq pointers safely
      let curr = chainPosts[0];
      const visited = new Set<number>([curr.seq]);
      while (curr.supersededBySeq !== null) {
        const next = bySeq.get(curr.supersededBySeq);
        if (!next || visited.has(next.seq)) break;
        visited.add(next.seq);
        curr = next;
      }
      leaf = curr;
    }

    leafByRootSeq.set(rootSeq, leaf);
    const chainIsDead = leaf.status === 'retracted' || leaf.status === 'expired';

    for (const p of chainPosts) {
      leafBySeq.set(p.seq, leaf);
      if (chainIsDead) {
        deadSeqs.add(p.seq);
      }
    }
  }

  return {
    bySeq,
    leafBySeq,
    leafByRootSeq,
    deadSeqs,
    isLiveLeaf(post: StoredBoardPost): boolean {
      const leaf = leafBySeq.get(post.seq);
      return (
        leaf !== undefined &&
        leaf.seq === post.seq &&
        (post.status === 'active' || post.status === 'edited') &&
        !deadSeqs.has(post.seq)
      );
    },
    findPulledAncestorSeq(
      post: StoredBoardPost,
      prevLastPulledSeq: number,
      pointPulledSeqs: number[],
    ): number | null {
      let curr = post;
      const visited = new Set<number>([curr.seq]);
      let highestPulled: number | null = null;
      while (curr.supersedesSeq !== null) {
        const prev = bySeq.get(curr.supersedesSeq);
        if (!prev || visited.has(prev.seq)) {
          break;
        }
        visited.add(prev.seq);
        if (
          prev.seq <= prevLastPulledSeq ||
          pointPulledSeqs.includes(prev.seq)
        ) {
          if (highestPulled === null || prev.seq > highestPulled) {
            highestPulled = prev.seq;
          }
        }
        curr = prev;
      }
      return highestPulled;
    },
  };
}

/**
 * Merges newly point-pulled seqs into `pointPulledSeqs`, advancing `lastPulledSeq`
 * ONLY across a strictly contiguous prefix (`lastPulledSeq + 1, +2, ...`).
 * Point-reading `#20` when `lastPulledSeq == 1` NEVER jumps `lastPulledSeq` over `#5`!
 */
export function mergePointPulledSeqs(
  lastPulledSeq: number,
  existingPointPulled: number[],
  newlyPulledSeqs: number[],
): { lastPulledSeq: number; pointPulledSeqs: number[]; sweptSeqs: number[] } {
  const pool = new Set<number>();
  for (const seq of existingPointPulled) {
    if (seq > lastPulledSeq) pool.add(seq);
  }
  for (const seq of newlyPulledSeqs) {
    if (seq > lastPulledSeq) pool.add(seq);
  }

  let cursor = lastPulledSeq;
  const sweptSeqs: number[] = [];
  while (pool.has(cursor + 1)) {
    cursor += 1;
    pool.delete(cursor);
    sweptSeqs.push(cursor);
  }

  const remaining = Array.from(pool).sort((a, b) => a - b);
  return {
    lastPulledSeq: cursor,
    pointPulledSeqs: remaining,
    sweptSeqs,
  };
}

export function hasMemberPulledSeq(
  member: Pick<BoardRunMember, 'lastPulledSeq' | 'pointPulledSeqs'>,
  seq: number,
): boolean {
  return member.lastPulledSeq >= seq || member.pointPulledSeqs.includes(seq);
}

/**
 * Returns enrolled non-author roleIds targeted by this post.
 * Broadcast / untargeted posts target all enrolled non-author roles.
 * Human GUI views NEVER lock a seq.
 */
export function getTargetRoleIds(
  post: Pick<BoardPost, 'authorRole' | 'mentions'>,
  members: BoardRunMember[],
  replyToAuthorRole?: string | null,
): string[] {
  const enrolledRoleSet = new Set(members.map((m) => m.roleId));
  const hasBroadcast = post.mentions.some(
    (m) => m === 'at-all' || m === '@all',
  );

  if (hasBroadcast || post.authorRole === 'user' || post.authorRole === 'system') {
    return members
      .filter((m) => m.roleId !== post.authorRole)
      .map((m) => m.roleId);
  }

  const explicitTargets = Array.from(
    new Set(
      post.mentions
        .filter((t) => t.startsWith('@'))
        .map((t) => t.slice(1))
        .filter(
          (roleId) => enrolledRoleSet.has(roleId) && roleId !== post.authorRole,
        ),
    ),
  );

  return explicitTargets.length ? explicitTargets : replyToAuthorRole && replyToAuthorRole !== post.authorRole && enrolledRoleSet.has(replyToAuthorRole) ? [replyToAuthorRole] : [];
}

/**
 * Returns the subset of targeted enrolled roles that have already pulled `post.seq`.
 */
export function getPulledByTargetRoleIds(
  post: Pick<BoardPost, 'seq' | 'authorRole' | 'mentions'>,
  members: BoardRunMember[],
  replyToAuthorRole?: string | null,
): string[] {
  const targetRoleIds = new Set(getTargetRoleIds(post, members, replyToAuthorRole));
  return members
    .filter(
      (m) => targetRoleIds.has(m.roleId) && hasMemberPulledSeq(m, post.seq),
    )
    .map((m) => m.roleId);
}

export function canEditOrRetractInPlace(
  post: StoredBoardPost,
  members: BoardRunMember[],
  analysis: SupersedeChainAnalysis,
): { allowed: boolean; pulledByRoleIds: string[] } {
  const replyAuthor = post.replyToSeq === null ? null : analysis.bySeq.get(post.replyToSeq)?.authorRole;
  const pulledByRoleIds = getPulledByTargetRoleIds(post, members, replyAuthor);
  const isEditableStatus = post.status === 'active' || post.status === 'edited';
  const isEditableKind = post.kind !== 'spec' && post.kind !== 'decision';
  const isNotDead = !analysis.deadSeqs.has(post.seq);
  return {
    allowed:
      isEditableStatus &&
      isEditableKind &&
      isNotDead &&
      pulledByRoleIds.length === 0,
    pulledByRoleIds,
  };
}

/**
 * Enriches stored posts with computed timeliness flags for UI & RPC responses.
 */
export function enrichPostForView(
  post: StoredBoardPost,
  members: BoardRunMember[],
  analysis: SupersedeChainAnalysis,
  supersedesPulledSeq: number | null = null,
): BoardPost {
  const custody = canEditOrRetractInPlace(post, members, analysis);
  const base = stripStoredPostMeta(post);
  return {
    ...base,
    isDeadChain: analysis.deadSeqs.has(post.seq),
    canEditInPlace: custody.allowed,
    pulledByRoleIds: custody.pulledByRoleIds,
    ...(supersedesPulledSeq !== null ? { supersedesPulledSeq } : {}),
  };
}

/**
 * Exact relevance predicate:
 * Live visible terminal leaf with `author_role != role_id` where:
 *   - `author_role IN ('user', 'system')`, OR
 *   - `kind === 'spec'`, OR
 *   - `mentions` includes `@<role_id>`, OR
 *   - `mentions` includes `at-all` / `@all`.
 *
 * CRITICAL: Parallel peer `[done]` posts targeting `@qa` or untargeted MUST NOT
 * block another parallel role from posting `[done]`.
 */
export function isRelevantPostForRole(
  post: StoredBoardPost,
  roleId: string,
  analysis: SupersedeChainAnalysis,
  swarmCoordinatorRoleId?: string | null,
  enrolledRoleIds?: ReadonlySet<string>,
  authorTemplateRoleId?: string | null,
): boolean {
  const replyAuthor = post.replyToSeq === null ? null : analysis.bySeq.get(post.replyToSeq)?.authorRole;
  return (
    analysis.isLiveLeaf(post) &&
    isPostAddressedToRole(
      post,
      roleId,
      swarmCoordinatorRoleId,
      replyAuthor,
      enrolledRoleIds,
      authorTemplateRoleId,
    )
  );
}

export function isPostAddressedToRole(
  post: Pick<BoardPost, 'authorRole' | 'kind' | 'mentions'> & Partial<Pick<BoardPost, 'statusTag'>>,
  roleId: string,
  swarmCoordinatorRoleId?: string | null,
  replyToAuthorRole?: string | null,
  enrolledRoleIds?: ReadonlySet<string>,
  authorTemplateRoleId?: string | null,
): boolean {
  if (post.authorRole === roleId) {
    return false;
  }
  if (
    swarmCoordinatorRoleId &&
    isSwarmCoordinatorGatedPost({
      authorRole: post.authorRole,
      statusTag: post.statusTag,
      coordinatorRoleId: swarmCoordinatorRoleId,
      authorMember: authorTemplateRoleId ? { templateRoleId: authorTemplateRoleId } : null,
    })
  ) {
    return roleId === swarmCoordinatorRoleId;
  }
  if (swarmCoordinatorRoleId && roleId === swarmCoordinatorRoleId) {
    return true;
  }
  if (post.authorRole === 'user' || post.authorRole === 'system') {
    return true;
  }
  if (post.kind === 'spec') {
    return true;
  }
  if (replyToAuthorRole === roleId && !post.mentions.some(m => m.startsWith('@') && m.slice(1).toLowerCase() !== post.authorRole && enrolledRoleIds?.has(m.slice(1).toLowerCase()))) return true;
  const directMention = `@${roleId.toLowerCase()}`;
  return post.mentions.some((m) => {
    const lower = m.toLowerCase();
    return lower === directMention || lower === 'at-all' || lower === '@all';
  });
}

export function collectUnreadRelevantPosts(
  posts: StoredBoardPost[],
  members: BoardRunMember[],
  member: Pick<BoardRunMember, 'roleId' | 'lastPulledSeq' | 'pointPulledSeqs'>,
  analysis: SupersedeChainAnalysis,
  swarmCoordinatorRoleId?: string | null,
): BoardPost[] {
  const threshold = member.lastPulledSeq;
  const pointSet = new Set(member.pointPulledSeqs);
  const enrolledRoleIds = new Set(members.map(m => m.roleId));
  const templateByRoleId = new Map(members.map(m => [m.roleId, m.templateRoleId ?? null]));
  const unread: BoardPost[] = [];

  for (const post of posts) {
    if (post.seq <= threshold) {
      continue;
    }
    if (pointSet.has(post.seq)) {
      continue;
    }
    if (!isRelevantPostForRole(post, member.roleId, analysis, swarmCoordinatorRoleId, enrolledRoleIds, templateByRoleId.get(post.authorRole) ?? null)) {
      continue;
    }
    const supersedesPulledSeq = analysis.findPulledAncestorSeq(
      post,
      threshold,
      member.pointPulledSeqs,
    );
    unread.push(enrichPostForView(post, members, analysis, supersedesPulledSeq));
  }
  return unread;
}

export function formatTombstone(
  post: StoredBoardPost,
  analysis: SupersedeChainAnalysis,
): BoardReadTombstone {
  const leaf = analysis.leafBySeq.get(post.seq) ?? post;
  if (analysis.deadSeqs.has(post.seq)) {
    const deadStatus = leaf.status === 'expired' ? 'expired' : 'retracted';
    return {
      seq: post.seq,
      status: deadStatus,
      supersededBySeq: post.supersededBySeq,
      summary:
        leaf.seq === post.seq
          ? `#${post.seq} 已在取阅前${deadStatus === 'expired' ? '过期' : '撤回'}`
          : `#${post.seq} 所属覆盖链终端 #${leaf.seq} 已${deadStatus === 'expired' ? '过期' : '撤回'}（整链作废）`,
    };
  }

  return {
    seq: post.seq,
    status: 'superseded',
    supersededBySeq: post.supersededBySeq,
    summary: `#${post.seq} 已被 #${leaf.seq} 覆盖更新`,
  };
}
