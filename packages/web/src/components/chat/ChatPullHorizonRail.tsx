import { motion } from 'motion/react';
import type {
  BoardPost,
  BoardRunMember,
  RoleProfile,
  RunDetail,
} from '@whiteboard/protocol';
import { AgentBotAvatar } from '../../hud-bots';
import { getMemberBotActivity, getSpeakerName } from './chatUtils';

export const PULL_HORIZON_EASE = [0.2, 0.8, 0.2, 1] as const;

/**
 * Maps each enrolled member's `lastPulledSeq` to the highest visible post seq <= lastPulledSeq
 * (or 0 if no stream post has been pulled yet).
 */
export function computePullHorizonAnchors(
  streamPosts: readonly BoardPost[],
  members: readonly BoardRunMember[],
): Map<number, BoardRunMember[]> {
  const buckets = new Map<number, BoardRunMember[]>();
  const tracked = members.filter(
    (m) => m.materialization !== 'standby' || m.lastPulledSeq > 0,
  );

  for (const member of tracked) {
    let anchorSeq = 0;
    for (const post of streamPosts) {
      if (post.seq <= member.lastPulledSeq) {
        anchorSeq = post.seq;
      }
    }
    const existing = buckets.get(anchorSeq);
    if (existing) {
      existing.push(member);
    } else {
      buckets.set(anchorSeq, [member]);
    }
  }

  return buckets;
}

export interface ChatPullHorizonCellProps {
  runDetail: RunDetail;
  roles: readonly RoleProfile[];
  anchoredMembers: readonly BoardRunMember[];
  latestSeq: number;
  isFirst?: boolean;
  isLast?: boolean;
  isLight: boolean;
  recentlyPulledRoleIds: ReadonlySet<string>;
  reducedMotion: boolean;
  onPullBoard?: (roleId: string) => void;
}

/**
 * Right-gutter vertical timeline cell displaying mini 18px original Agent HUD
 * `<AgentBotAvatar>` cursor chips gliding smoothly via `layoutId` (`340ms`).
 */
export function ChatPullHorizonCell({
  runDetail,
  roles,
  anchoredMembers,
  latestSeq,
  isFirst,
  isLast,
  isLight,
  recentlyPulledRoleIds,
  reducedMotion,
  onPullBoard,
}: ChatPullHorizonCellProps) {
  const runId = runDetail.run.runId;
  const hasCursors = anchoredMembers.length > 0;

  return (
    <div
      className="relative flex w-11 shrink-0 flex-col items-center justify-end self-stretch pb-1.5 pt-1"
      aria-label={
        hasCursors
          ? `阅读进度：${anchoredMembers.map((m) => getSpeakerName(m.roleId, roles)).join('、')}`
          : undefined
      }
    >
      {/* Subtle vertical timeline track */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 -translate-x-1/2"
        style={{
          width: 1,
          top: isFirst ? '50%' : 0,
          bottom: isLast ? '50%' : 0,
          backgroundColor: 'var(--md-sys-color-outline-variant)',
          opacity: 0.55,
        }}
      />

      {/* Mini 18px AgentBotAvatar cursor chips */}
      <div className="relative z-10 flex flex-col items-center gap-1">
        {anchoredMembers.map((member) => {
          const name = getSpeakerName(member.roleId, roles);
          const activity = getMemberBotActivity(member, runDetail);
          const hasUnread = latestSeq > member.lastPulledSeq;
          const justPulled = recentlyPulledRoleIds.has(member.roleId);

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
                      ease: PULL_HORIZON_EASE,
                    }
              }
              onClick={() => onPullBoard?.(member.roleId)}
              className="m3-interactive relative flex h-[22px] w-[22px] items-center justify-center rounded-[11px]"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
                border: `1.5px solid ${
                  justPulled
                    ? 'var(--md-sys-color-primary)'
                    : 'var(--md-sys-color-outline-variant)'
                }`,
              }}
              title={
                hasUnread
                  ? `${name} · 已读至此（点击同步最新消息）`
                  : `${name} · 已读最新`
              }
            >
              {justPulled && !reducedMotion && (
                <motion.span
                  aria-hidden="true"
                  className="pointer-events-none absolute -inset-1 rounded-[15px]"
                  style={{
                    border: '1.5px solid var(--md-sys-color-primary)',
                  }}
                  initial={{ scale: 0.75, opacity: 0.85 }}
                  animate={{ scale: 1.5, opacity: 0 }}
                  transition={{ duration: 0.36, ease: 'easeOut' }}
                />
              )}
              <AgentBotAvatar
                client={member.effectiveClient}
                size={18}
                activity={activity}
                light={isLight}
                reducedMotion={reducedMotion}
              />
            </motion.button>
          );
        })}
      </div>
    </div>
  );
}
