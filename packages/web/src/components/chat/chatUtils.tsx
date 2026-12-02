import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type {
  BoardPost,
  BoardRunMember,
  ClientKind,
  RoleProfile,
  RunDetail,
} from '@whiteboard/protocol';
import { AgentBotAvatar, type AgentBotActivity } from '../../hud-bots';

const BUILTIN_ROLE_NAMES: Record<string, string> = {
  'tech-lead': '负责人',
  architect: '架构师',
  backend: '后端',
  frontend: '前端',
  reviewer: '审查',
  qa: '测试',
  user: '你',
  system: '系统',
  all: '全体成员',
};

/** Returns the custom uploaded avatar URL for a role, if configured in Settings. */
export function getRoleAvatarUrl(
  roleId: string,
  roles: readonly RoleProfile[],
): string | null {
  const profile = roles.find((r) => r.roleId === roleId);
  const raw = profile?.avatarUrl?.trim();
  return raw ? raw : null;
}

export interface ChatAvatarProps {
  client?: ClientKind | string;
  avatarUrl?: string | null;
  monogram?: string;
  name: string;
  frameSize: number;
  botSize: number;
  activity: AgentBotActivity;
  isLight: boolean;
  reducedMotion: boolean;
  borderColor?: string;
  backgroundColor?: string;
  className?: string;
}

/**
 * Unified circular avatar frame for Group Chat:
 * - Strictly clips contents inside `frameSize × frameSize` (`overflow-hidden rounded-full`)
 *   with inset `botSize` breathing room so animated bot limbs never overflow the ring.
 * - Runs live canvas animation ONLY when `activity === 'working'` (and global `!reducedMotion`);
 *   otherwise renders crisp static artwork.
 * - Supports custom uploaded avatars (`avatarUrl`) with a subtle GPU-only working ring border.
 */
export function ChatAvatar({
  client = 'antigravity',
  avatarUrl,
  monogram,
  name,
  frameSize,
  botSize,
  activity,
  isLight,
  reducedMotion,
  borderColor,
  backgroundColor,
  className = '',
}: ChatAvatarProps) {
  const isWorking = activity === 'working';
  const botReducedMotion = reducedMotion || !isWorking;
  const hasCustomImage = Boolean(avatarUrl && avatarUrl.trim().length > 0);
  const resolvedBg =
    backgroundColor ??
    (monogram && !hasCustomImage
      ? 'var(--md-sys-color-primary-container)'
      : 'var(--md-sys-color-surface-container-low)');
  const resolvedBorder =
    borderColor ??
    (isWorking
      ? 'var(--md-sys-color-primary)'
      : monogram && !hasCustomImage
        ? 'transparent'
        : 'var(--md-sys-color-outline-variant)');

  return (
    <div
      className={`relative inline-flex shrink-0 items-center justify-center rounded-full ${className}`}
      style={{
        width: frameSize,
        height: frameSize,
      }}
    >
      {/* Subtle GPU-only working ring when using a custom uploaded avatar */}
      {hasCustomImage && isWorking && !reducedMotion && (
        <span
          aria-hidden="true"
          className="wb-animate-breathe pointer-events-none absolute -inset-[2px] rounded-full"
          style={{
            border: '1.5px solid var(--md-sys-color-primary)',
          }}
        />
      )}

      <div
        className="flex h-full w-full items-center justify-center overflow-hidden rounded-full"
        style={{
          backgroundColor: resolvedBg,
          border:
            resolvedBorder === 'transparent'
              ? 'none'
              : `1px solid ${resolvedBorder}`,
        }}
      >
        {hasCustomImage ? (
          <img
            src={avatarUrl!}
            alt={name}
            className="h-full w-full rounded-full object-cover"
          />
        ) : monogram ? (
          <span
            className="select-none font-medium leading-none"
            style={{
              fontSize: Math.max(10, Math.round(frameSize * 0.36)),
              color: 'var(--md-sys-color-on-primary-container)',
            }}
          >
            {monogram}
          </span>
        ) : (
          <AgentBotAvatar
            client={client}
            size={botSize}
            activity={activity}
            light={isLight}
            reducedMotion={botReducedMotion}
          />
        )}
      </div>
    </div>
  );
}

/** Clean human-readable Chinese speaker name (no noisy `@roleId` syntax in headers). */
export function getSpeakerName(
  roleId: string,
  roles: readonly RoleProfile[],
): string {
  const lower = roleId.toLowerCase();
  if (lower in BUILTIN_ROLE_NAMES) {
    return BUILTIN_ROLE_NAMES[lower];
  }
  const profile = roles.find((r) => r.roleId === roleId);
  if (profile?.title) {
    return profile.title.split('/')[0].trim();
  }
  return roleId;
}

/** Concise member status label for avatar hover tooltips. */
export function getMemberStatusLabel(
  member: BoardRunMember,
  activity: AgentBotActivity,
): string {
  if (member.statusReason?.trim()) return `异常：${member.statusReason.trim()}`;
  if (activity === 'waiting') return '等待确认';
  if (activity === 'done') return '已完成';
  if (activity === 'working') {
    return member.currentActivity?.trim() || '处理中';
  }
  if (member.materialization === 'standby') return '待命';
  return '空闲';
}

/** Maps a member's live run state to the original Agent HUD animated bot activity. */
export function getMemberBotActivity(
  member: BoardRunMember,
  runDetail: RunDetail,
): AgentBotActivity {
  const hasOpenDecision = runDetail.activeDecisions.some(
    (d) => d.authorRole === member.roleId && !d.spec.resolution,
  );
  if (
    hasOpenDecision ||
    member.materialization === 'needs_attention' ||
    Boolean(member.statusReason?.trim())
  ) {
    return 'waiting';
  }

  const activeStage = runDetail.stages.find((s) => s.status === 'active');
  const inActiveStage = Boolean(
    activeStage?.stage.roleIds.includes(member.roleId),
  );
  const doneInActiveStage =
    inActiveStage && activeStage?.completedSeqs[member.roleId] !== undefined;

  if (doneInActiveStage) return 'done';

  if (member.sessionState === 'working') {
    return 'working';
  }

  const memberStages = runDetail.stages.filter((s) =>
    s.stage.roleIds.includes(member.roleId),
  );
  if (
    memberStages.length > 0 &&
    memberStages.every(
      (s) =>
        s.status === 'completed' || s.completedSeqs[member.roleId] !== undefined,
    )
  ) {
    return 'done';
  }

  return 'idle';
}

/** Maps a specific brief row to the most fitting Agent HUD bot expression. */
export function getPostBotActivity(
  post: BoardPost,
  member: BoardRunMember | undefined,
  runDetail: RunDetail,
  isLatestByAuthor: boolean,
): AgentBotActivity {
  if (post.kind === 'decision' && post.decision && !post.decision.resolution) {
    return 'waiting';
  }
  if (
    post.kind === 'decision' &&
    post.decision &&
    Boolean(post.decision.resolution)
  ) {
    return 'done';
  }
  if (post.statusTag === 'done' || post.statusTag === 'approved') {
    return 'done';
  }
  if (post.statusTag === 'blocked' || post.statusTag === 'changes-requested') {
    return 'waiting';
  }
  if (member && isLatestByAuthor) {
    return getMemberBotActivity(member, runDetail);
  }
  return 'idle';
}

export function formatQuietRelativeTime(
  timestampMs: number,
  nowMs = Date.now(),
): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 30) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay} 天前`;
}

export function computeBriefPullInfo(
  post: BoardPost,
  members: readonly BoardRunMember[],
): {
  pulledByRoleIds: string[];
  isReadByAnyTarget: boolean;
  canEditInPlace: boolean;
} {
  const memberMap = new Map(members.map((m) => [m.roleId, m]));
  const hasBroadcast = post.mentions.some(
    (m) => m === 'at-all' || m === '@all',
  );
  const explicitTargetRoles = post.mentions
    .map((m) => (m.startsWith('@') ? m.slice(1) : m))
    .filter((roleId) => roleId !== post.authorRole && memberMap.has(roleId));

  const targetRoleIds =
    !hasBroadcast && explicitTargetRoles.length > 0
      ? explicitTargetRoles
      : members
          .filter((m) => m.roleId !== post.authorRole)
          .map((m) => m.roleId);

  const computedPulled = targetRoleIds.filter((roleId) => {
    const member = memberMap.get(roleId);
    if (!member) return false;
    return (
      member.lastPulledSeq >= post.seq ||
      member.pointPulledSeqs.includes(post.seq)
    );
  });

  const mergedPulled = Array.from(
    new Set([...(post.pulledByRoleIds ?? []), ...computedPulled]),
  ).filter((r) => r !== post.authorRole);

  const isReadByAnyTarget = mergedPulled.length > 0;
  const isLive = post.status === 'active' || post.status === 'edited';
  const canEditInPlace =
    isLive &&
    post.kind !== 'spec' &&
    post.kind !== 'decision' &&
    !isReadByAnyTarget &&
    post.canEditInPlace !== false;

  return {
    pulledByRoleIds: mergedPulled,
    isReadByAnyTarget,
    canEditInPlace,
  };
}

/** Lightweight ticking clock that runs ONLY while active (e.g. 5s Undo strip). */
export function useNowTick(enabled: boolean, intervalMs = 250): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [enabled, intervalMs]);
  return now;
}

/**
 * Strips raw protocol status prefixes (`[done]`, `[approved]`, etc.) so human briefs
 * read like crisp natural messages rather than wire logs.
 */
export function cleanHumanBriefText(body: string): string {
  return body
    .replace(/^\s*\[(done|approved|changes-requested|blocked)\]\s*/i, '')
    .trim();
}

/**
 * Renders clean human-scannable brief copy with subtle `@成员` mentions and inline code spans.
 */
export function renderCleanBriefBody(
  rawBody: string,
  roles: readonly RoleProfile[],
  isOnPrimaryContainer = false,
): ReactNode {
  const body = cleanHumanBriefText(rawBody);
  const lines = body.split('\n');
  const tokenRegex = /(`[^`]+`|@[a-z0-9][a-z0-9_-]{0,23})/gi;

  return lines.map((line, lineIdx) => {
    const parts: ReactNode[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    tokenRegex.lastIndex = 0;

    while ((match = tokenRegex.exec(line)) !== null) {
      if (match.index > lastIndex) {
        parts.push(line.slice(lastIndex, match.index));
      }
      const token = match[0];
      const key = `${lineIdx}-${match.index}`;

      if (token.startsWith('`') && token.endsWith('`')) {
        parts.push(
          <code
            key={key}
            className="wb-mono rounded-[6px] px-1.5 py-0.5 text-[12.5px]"
            style={{
              backgroundColor: isOnPrimaryContainer
                ? 'rgb(0 0 0 / 0.12)'
                : 'var(--md-sys-color-surface-container-highest)',
              color: isOnPrimaryContainer
                ? 'var(--md-sys-color-on-primary-container)'
                : 'var(--md-sys-color-on-surface)',
            }}
          >
            {token.slice(1, -1)}
          </code>,
        );
      } else if (token.startsWith('@')) {
        const roleId = token.slice(1).toLowerCase();
        const label = getSpeakerName(roleId, roles);
        parts.push(
          <span
            key={key}
            className="mx-0.5 font-medium"
            style={{
              color: isOnPrimaryContainer
                ? 'var(--md-sys-color-on-primary-container)'
                : 'var(--md-sys-color-primary)',
            }}
          >
            @{label}
          </span>,
        );
      }

      lastIndex = match.index + token.length;
    }

    if (lastIndex < line.length) {
      parts.push(line.slice(lastIndex));
    }

    return (
      <Fragment key={lineIdx}>
        {parts.length > 0 ? parts : '\u00A0'}
        {lineIdx < lines.length - 1 ? <br /> : null}
      </Fragment>
    );
  });
}
