import { motion } from 'motion/react';
import { BookOpenCheck, Check } from 'lucide-react';
import type { BoardPost, BoardRunMember, RoleProfile } from '@whiteboard/protocol';
import { getClientVisual, getRoleAccent } from './runUtils';

export const PULL_GLIDE_EASE = [0.2, 0.8, 0.2, 1] as const;

/**
 * Maps each enrolled member's `lastPulledSeq` to the highest visible post seq <= lastPulledSeq
 * (or 0 if no visible post has been pulled yet).
 */
export function computePullHorizonAnchors(
  streamPosts: readonly BoardPost[],
  members: readonly BoardRunMember[],
): Map<number, BoardRunMember[]> {
  const buckets = new Map<number, BoardRunMember[]>();

  // Only show cursors for active/bound/spawning members or anyone who has pulled > 0
  const trackedMembers = members.filter(
    (m) => m.materialization !== 'standby' || m.lastPulledSeq > 0,
  );

  for (const member of trackedMembers) {
    let anchorSeq = 0;
    for (const post of streamPosts) {
      if (post.seq <= member.lastPulledSeq) {
        anchorSeq = post.seq;
      }
    }
    const list = buckets.get(anchorSeq);
    if (list) {
      list.push(member);
    } else {
      buckets.set(anchorSeq, [member]);
    }
  }

  return buckets;
}

/**
 * Right-gutter vertical timeline cell rendered alongside each Group Chat row.
 * Uses shared `layoutId="pull:${runId}:${roleId}"` so 18px client/role cursor chips
 * glide smoothly down the vertical track whenever `lastPulledSeq` advances (Motion #1).
 */
export function PullHorizonGutterCell({
  runId,
  anchorSeq,
  anchoredMembers,
  roles,
  latestSeq,
  isFirst,
  isLast,
  recentlyPulledRoleIds,
  reducedMotion,
  onPullBoard,
}: {
  runId: string;
  anchorSeq: number;
  anchoredMembers: readonly BoardRunMember[];
  roles: readonly RoleProfile[];
  latestSeq: number;
  isFirst?: boolean;
  isLast?: boolean;
  recentlyPulledRoleIds: ReadonlySet<string>;
  reducedMotion: boolean;
  onPullBoard?: (roleId: string) => void;
}) {
  const hasCursors = anchoredMembers.length > 0;

  return (
    <div
      className="relative flex w-14 shrink-0 flex-col items-center justify-end self-stretch pb-1.5 pt-1"
      aria-label={
        hasCursors
          ? `取阅地平线 #${anchorSeq}: ${anchoredMembers.map((m) => `@${m.roleId}`).join(', ')}`
          : undefined
      }
    >
      {/* Continuous vertical timeline rail */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 -translate-x-1/2"
        style={{
          width: 1.5,
          top: isFirst ? '50%' : 0,
          bottom: isLast ? '50%' : 0,
          backgroundColor: 'var(--wb-border-strong, rgba(148,163,184,0.22))',
        }}
      />

      {/* Horizontal tick pointing into the post boundary */}
      {hasCursors && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute bottom-3.5 left-0 h-[1.5px] w-3"
          style={{
            backgroundColor: 'var(--wb-border-strong, rgba(148,163,184,0.45))',
          }}
        />
      )}

      {/* 18px color-coded cursor chips with FLIP glide */}
      <div className="relative z-10 flex flex-wrap items-center justify-center gap-1 px-0.5">
        {anchoredMembers.map((member) => {
          const vis = getClientVisual(member.effectiveClient);
          const accent = getRoleAccent(
            member.roleId,
            roles,
            member.effectiveClient,
          );
          const isJustPulled = recentlyPulledRoleIds.has(member.roleId);
          const hasUnreadAhead = latestSeq > member.lastPulledSeq;

          return (
            <motion.button
              key={member.roleId}
              type="button"
              layout={!reducedMotion}
              layoutId={`pull:${runId}:${member.roleId}`}
              transition={
                reducedMotion
                  ? { duration: 0 }
                  : {
                      duration: 0.34,
                      ease: PULL_GLIDE_EASE,
                    }
              }
              onClick={() => onPullBoard?.(member.roleId)}
              className="relative flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 font-mono text-[8.5px] font-bold leading-none transition-transform active:scale-90"
              style={{
                backgroundColor: accent,
                color: '#FFFFFF',
                border: `1.5px solid var(--wb-canvas, #0B0E14)`,
              }}
              title={`@${member.roleId} (${vis.label}) · 已取阅至 #${member.lastPulledSeq}${
                hasUnreadAhead
                  ? ` · 仍有 #${member.lastPulledSeq + 1}~#${latestSeq} 未取阅（点击模拟取阅）`
                  : ' · 已同步最新'
              }`}
            >
              {/* Subtle emerald ring flash when cursor lands after pull */}
              {isJustPulled && !reducedMotion && (
                <motion.span
                  aria-hidden="true"
                  className="pointer-events-none absolute -inset-1 rounded-full"
                  style={{ border: '1.5px solid var(--wb-emerald, #10B981)' }}
                  initial={{ scale: 0.75, opacity: 0.9 }}
                  animate={{ scale: 1.55, opacity: 0 }}
                  transition={{ duration: 0.38, ease: 'easeOut' }}
                />
              )}
              {vis.short}
            </motion.button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Thin inline pull-horizon boundary marker drawn between pulled & unpulled posts,
 * making "non-interrupting pull-on-demand" visually unmistakable.
 */
export function PullHorizonInlineDivider({
  anchoredMembers,
  seq,
  roles,
}: {
  anchoredMembers: readonly BoardRunMember[];
  seq: number;
  roles: readonly RoleProfile[];
}) {
  if (anchoredMembers.length === 0) return null;

  return (
    <div className="my-1.5 flex items-center gap-2 pr-1">
      <div
        className="h-px flex-1"
        style={{
          backgroundColor: 'rgba(16, 185, 129, 0.28)',
        }}
      />
      <div className="flex flex-wrap items-center gap-1.5">
        {anchoredMembers.map((member) => {
          const accent = getRoleAccent(
            member.roleId,
            roles,
            member.effectiveClient,
          );
          const vis = getClientVisual(member.effectiveClient);
          return (
            <span
              key={member.roleId}
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] font-medium"
              style={{
                backgroundColor: 'var(--wb-surface, rgba(15,23,42,0.85))',
                color: accent,
                border: '1px solid var(--wb-border-strong, rgba(148,163,184,0.28))',
              }}
            >
              <Check className="h-2.5 w-2.5" style={{ color: 'var(--wb-emerald, #10B981)' }} />
              <span>
                @{member.roleId} · {vis.label} 已取阅至 #{seq}
              </span>
            </span>
          );
        })}
      </div>
      <div
        className="h-px flex-1"
        style={{
          backgroundColor: 'rgba(16, 185, 129, 0.28)',
        }}
      />
    </div>
  );
}

/**
 * Compact header summary showing each active role's pull cursor at a glance.
 */
export function PullHorizonSummaryBar({
  members,
  roles,
  latestSeq,
  onPullBoard,
}: {
  members: readonly BoardRunMember[];
  roles: readonly RoleProfile[];
  latestSeq: number;
  onPullBoard?: (roleId: string) => void;
}) {
  const active = members.filter(
    (m) => m.materialization !== 'standby' || m.lastPulledSeq > 0,
  );
  if (active.length === 0) return null;

  return (
    <div
      className="flex flex-wrap items-center gap-1.5 px-4 py-1.5"
      style={{
        borderBottom: '1px solid var(--wb-border, rgba(148,163,184,0.14))',
        backgroundColor: 'var(--wb-rail, rgba(15,23,42,0.35))',
      }}
    >
      <span
        className="inline-flex items-center gap-1 text-[10.5px] font-medium"
        style={{ color: 'var(--wb-text-muted, #64748B)' }}
      >
        <BookOpenCheck className="h-3 w-3" />
        取阅游标:
      </span>
      {active.map((m) => {
        const accent = getRoleAccent(m.roleId, roles, m.effectiveClient);
        const vis = getClientVisual(m.effectiveClient);
        const behind = Math.max(0, latestSeq - m.lastPulledSeq);
        return (
          <button
            key={m.roleId}
            type="button"
            onClick={() => onPullBoard?.(m.roleId)}
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] transition-transform active:scale-95"
            style={{
              backgroundColor: 'var(--wb-surface, rgba(30,41,59,0.75))',
              border: `1px solid ${
                behind > 0
                  ? 'rgba(59, 130, 246, 0.35)'
                  : 'var(--wb-border, rgba(148,163,184,0.2))'
              }`,
              color: 'var(--wb-text-secondary, #CBD5E1)',
            }}
            title={`点击模拟 @${m.roleId} (${vis.label}) 调用 board_read`}
          >
            <span
              className="flex h-3.5 w-3.5 items-center justify-center rounded-full text-[8px] font-bold text-white"
              style={{ backgroundColor: accent }}
            >
              {vis.short}
            </span>
            <span>@{m.roleId}</span>
            <span
              style={{
                color:
                  behind > 0
                    ? 'var(--wb-cobalt, #60A5FA)'
                    : 'var(--wb-emerald, #10B981)',
              }}
            >
              #{m.lastPulledSeq}
              {behind > 0 ? ` (+${behind})` : ' ✓'}
            </span>
          </button>
        );
      })}
    </div>
  );
}
