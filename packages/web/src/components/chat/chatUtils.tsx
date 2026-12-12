import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type {
  BoardPost,
  BoardRunMember,
  ClientKind,
  RoleProfile,
  RunDetail,
} from '@whiteboard/protocol';
import { AgentBotAvatar, type AgentBotActivity } from '../../hud-bots';
import { getRoleDisplayName, resolveRoleProfile } from '../../api/format';

/** Returns the custom uploaded avatar URL for a role (falling back to template role for numbered clones). */
export function getRoleAvatarUrl(
  roleId: string,
  roles: readonly RoleProfile[],
  templateRoleId?: string | null,
): string | null {
  const profile = resolveRoleProfile(roleId, roles, templateRoleId);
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

/** Clean human-readable Chinese speaker name (supports numbered instances like `后端 #2` and `调查师`). */
export function getSpeakerName(
  roleId: string,
  roles: readonly RoleProfile[],
  templateRoleId?: string | null,
): string {
  return getRoleDisplayName(roleId, roles, templateRoleId);
}

/** Returns the highest pending sequence awaiting pull by an external host session, or null. */
export function getAwaitingExternalSeq(member: BoardRunMember): number | null {
  if (
    member.executionMode === 'external' &&
    typeof member.awaitingExternalSeq === 'number' &&
    member.awaitingExternalSeq > 0
  ) {
    return member.awaitingExternalSeq;
  }
  return null;
}

/** Concise member status label for avatar hover tooltips & status badges. */
export function getMemberStatusLabel(
  member: BoardRunMember,
  activity: AgentBotActivity,
): string {
  if (member.statusReason?.trim()) return `异常：${member.statusReason.trim()}`;
  const awaitingSeq = getAwaitingExternalSeq(member);
  if (awaitingSeq !== null) {
    if (activity === 'working') {
      return `${member.currentActivity?.trim() || '处理中'} · 待原会话拉取 (#${awaitingSeq})`;
    }
    return `待原会话拉取 (#${awaitingSeq})`;
  }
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
    activeStage?.stage.roleIds.includes(member.roleId) ||
      (member.templateRoleId &&
        activeStage?.stage.roleIds.includes(member.templateRoleId)),
  );
  const doneInActiveStage =
    inActiveStage && activeStage?.completedSeqs[member.roleId] !== undefined;

  if (doneInActiveStage) return 'done';

  if (member.sessionState === 'working') {
    return 'working';
  }

  const memberStages = runDetail.stages.filter(
    (s) =>
      s.stage.roleIds.includes(member.roleId) ||
      Boolean(
        member.templateRoleId &&
          s.stage.roleIds.includes(member.templateRoleId),
      ),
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
 * Extracts a concise 3–4 line human-readable executive brief from a long technical post
 * when explicit `post.summary` is absent (stripping `<details>`, code fences, tables,
 * pure routing `@mention` headers, and raw file paths).
 */
export function extractHumanBrief(
  rawBody: string,
  maxLines = 4,
  maxChars = 240,
): string {
  const withoutDetails = cleanHumanBriefText(rawBody)
    .replace(/<details[\s\S]*?<\/details>/gi, '\n')
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

  const rawLines = withoutDetails.split(/\r?\n/);
  const picked: string[] = [];
  let charTotal = 0;

  for (let i = 0; i < rawLines.length; i++) {
    let line = rawLines[i].trim();
    if (!line) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    if (/^\|.*\|$/.test(line)) continue;
    if (/^<\/?(?:details|summary)[^>]*>$/i.test(line)) continue;
    // Skip pure routing mention lines like `@tech-lead @backend`
    if (/^(?:(?:@[a-z0-9][a-z0-9_-]{0,23}|at-all)\s*)+$/i.test(line)) {
      continue;
    }
    // Skip generic section headers so actual conclusions below get picked
    if (
      /^#{1,6}\s*(?:简报摘要|当前进度|总结|结论|摘要|并行研发派工|工作组)\b/i.test(
        line,
      )
    ) {
      continue;
    }

    line = line.replace(/^#{1,6}\s+/, '').trim();
    if (!line) continue;

    if (charTotal + line.length > maxChars) {
      const remain = Math.max(0, maxChars - charTotal);
      if (remain >= 24) {
        picked.push(`${line.slice(0, remain).trimEnd()}…`);
      } else if (picked.length === 0) {
        picked.push(`${line.slice(0, maxChars).trimEnd()}…`);
      }
      break;
    }

    picked.push(line);
    charTotal += line.length;
    if (picked.length >= maxLines) break;
  }

  if (picked.length > 0) {
    return picked.join('\n');
  }

  const fallback = withoutDetails.replace(/\s+/g, ' ').trim();
  if (!fallback) return '';
  return fallback.length > maxChars
    ? `${fallback.slice(0, maxChars).trimEnd()}…`
    : fallback;
}

export interface HumanBriefView {
  displayBody: string;
  hasFullBoardDetail: boolean;
}

/**
 * Computes the layered presentation for Group Chat:
 * - User / System / Decision posts always show full content in chat.
 * - Short Agent messages (<= 220 chars, <= 5 lines, no code fence / table / details) show full text.
 * - Long Agent messages (or posts carrying explicit `summary`) show a crisp brief + Board deep-link.
 */
export function resolveHumanBriefView(post: BoardPost): HumanBriefView {
  const cleanedFull = cleanHumanBriefText(post.body);
  if (
    post.authorRole === 'user' ||
    post.authorRole === 'system' ||
    (post.kind === 'decision' && Boolean(post.decision))
  ) {
    return { displayBody: cleanedFull, hasFullBoardDetail: false };
  }

  // If edited in-place and summary wasn't updated, prefer fresh body if summary equals stale text;
  // server clears/updates summary on edit per #16, and explicit non-empty summary wins when present.
  const explicitSummary = post.summary?.trim()
    ? cleanHumanBriefText(post.summary)
    : '';
  if (explicitSummary) {
    return {
      displayBody: explicitSummary,
      hasFullBoardDetail:
        cleanedFull.length > 0 && cleanedFull !== explicitSummary,
    };
  }

  if (!cleanedFull) {
    return { displayBody: '', hasFullBoardDetail: false };
  }

  const hasCodeFence = /(?:^|\n)\s*```/.test(cleanedFull);
  const hasDetails = /<details[\s>]/i.test(cleanedFull);
  const hasMarkdownTable =
    /(?:^|\n)\s*\|[^\n]+\|\s*\n\s*\|[-:\s|]+\|/.test(cleanedFull);
  const nonEmptyLines = cleanedFull
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  const isLongTechnical =
    hasCodeFence ||
    hasDetails ||
    hasMarkdownTable ||
    cleanedFull.length > 220 ||
    nonEmptyLines.length > 5;

  if (!isLongTechnical) {
    return { displayBody: cleanedFull, hasFullBoardDetail: false };
  }

  const extracted = extractHumanBrief(cleanedFull);
  return {
    displayBody: extracted || cleanedFull.slice(0, 220),
    hasFullBoardDetail: true,
  };
}

/**
 * Renders clean human-scannable brief copy with `**bold**`, inline `` `code` ``,
 * `@成员` mentions, and clickable `#seq` board references.
 */
export function renderCleanBriefBody(
  rawBody: string,
  roles: readonly RoleProfile[],
  isOnPrimaryContainer = false,
  onSelectSeq?: (seq: number) => void,
  linkify = false,
): ReactNode {
  const body = cleanHumanBriefText(rawBody);
  if (!body) return null;
  const lines = body.split('\n');
  const tokenRegex = linkify
    ? /(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|\*\*[^*\n]+\*\*|`[^`\n]+`|@[a-z0-9][a-z0-9_-]{0,23}|#\d+\b)/gi
    : /(\*\*[^*\n]+\*\*|`[^`\n]+`|@[a-z0-9][a-z0-9_-]{0,23}|#\d+\b)/gi;

  return lines.map((line, lineIdx) => {
    const parts: ReactNode[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    tokenRegex.lastIndex = 0;

    while ((match = tokenRegex.exec(line)) !== null) {
      const token = match[0];
      const prevChar = match.index > 0 ? line[match.index - 1] : '';

      // Ensure `@role` and `#seq` aren't mid-word fragments (e.g. email or URL anchor)
      if (
        (token.startsWith('@') || token.startsWith('#')) &&
        prevChar &&
        /[a-zA-Z0-9_/#-]/.test(prevChar)
      ) {
        continue;
      }

      if (match.index > lastIndex) {
        parts.push(line.slice(lastIndex, match.index));
      }
      const key = `${lineIdx}-${match.index}`;

      if (token.startsWith('[')) {
        const split = token.indexOf('](');
        const href = token.slice(split + 2, -1);
        parts.push(<a key={key} href={href} title={href} target="_blank" rel="noopener noreferrer"
          className="underline" onClick={event => event.stopPropagation()}>{token.slice(1, split)}</a>);
      } else if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
        parts.push(
          <strong key={key} className="font-semibold">
            {token.slice(2, -2)}
          </strong>,
        );
      } else if (token.startsWith('`') && token.endsWith('`')) {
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
      } else if (token.startsWith('#')) {
        const seqNum = Number.parseInt(token.slice(1), 10);
        if (onSelectSeq && Number.isInteger(seqNum) && seqNum > 0) {
          parts.push(
            <button
              key={key}
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onSelectSeq(seqNum);
              }}
              className="wb-mono mx-0.5 inline-flex items-center rounded-[5px] px-1 py-0 text-[12px] font-medium hover:underline"
              style={{
                backgroundColor: isOnPrimaryContainer
                  ? 'rgb(0 0 0 / 0.12)'
                  : 'var(--md-sys-color-surface-container-highest)',
                color: isOnPrimaryContainer
                  ? 'var(--md-sys-color-on-primary-container)'
                  : 'var(--md-sys-color-primary)',
              }}
              title={`查看 #${seqNum}`}
            >
              {token}
            </button>,
          );
        } else {
          parts.push(
            <span
              key={key}
              className="wb-mono font-medium"
              style={{
                color: isOnPrimaryContainer
                  ? 'var(--md-sys-color-on-primary-container)'
                  : 'var(--md-sys-color-primary)',
              }}
            >
              {token}
            </span>,
          );
        }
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
