import { Fragment, useEffect, useState, type ReactNode } from 'react';
import type {
  BoardPost,
  BoardRunMember,
  ClientKind,
  ProviderCapability,
  RoleProfile,
  RunStatus,
  StatusTag,
} from '@whiteboard/protocol';

export interface ClientVisual {
  label: string;
  short: string;
  color: string;
  softBg: string;
  softBorder: string;
}

export const CLIENT_VISUALS: Record<ClientKind, ClientVisual> = {
  claude: {
    label: 'Claude',
    short: 'CL',
    color: '#E07A5F',
    softBg: 'rgba(224, 122, 95, 0.14)',
    softBorder: 'rgba(224, 122, 95, 0.34)',
  },
  codex: {
    label: 'Codex',
    short: 'CX',
    color: '#10B981',
    softBg: 'rgba(16, 185, 129, 0.14)',
    softBorder: 'rgba(16, 185, 129, 0.34)',
  },
  antigravity: {
    label: 'Antigravity',
    short: 'AG',
    color: '#3B82F6',
    softBg: 'rgba(59, 130, 246, 0.14)',
    softBorder: 'rgba(59, 130, 246, 0.34)',
  },
  deepseek: {
    label: 'DeepSeek',
    short: 'DS',
    color: '#6366F1',
    softBg: 'rgba(99, 102, 241, 0.14)',
    softBorder: 'rgba(99, 102, 241, 0.34)',
  },
  pi: {
    label: 'Pi',
    short: 'PI',
    color: '#EC4899',
    softBg: 'rgba(236, 72, 153, 0.14)',
    softBorder: 'rgba(236, 72, 153, 0.34)',
  },
  opencode: {
    label: 'OpenCode',
    short: 'OC',
    color: '#14B8A6',
    softBg: 'rgba(20, 184, 166, 0.14)',
    softBorder: 'rgba(20, 184, 166, 0.34)',
  },
};

export function getClientVisual(client?: ClientKind | null): ClientVisual {
  if (client && client in CLIENT_VISUALS) {
    return CLIENT_VISUALS[client];
  }
  return CLIENT_VISUALS.antigravity;
}

export function getRoleProfile(
  roleId: string,
  roles: readonly RoleProfile[],
): RoleProfile | undefined {
  return roles.find((r) => r.roleId === roleId);
}

export function getRoleAccent(
  roleId: string,
  roles: readonly RoleProfile[],
  client?: ClientKind | null,
): string {
  if (roleId === 'user') return 'var(--wb-cobalt, #3B82F6)';
  if (roleId === 'system') return 'var(--wb-text-muted, #64748B)';
  const profile = getRoleProfile(roleId, roles);
  if (profile?.accentColor) return profile.accentColor;
  return getClientVisual(client ?? profile?.client).color;
}

export function getRoleShortCode(roleId: string, client?: ClientKind | null): string {
  if (client) return getClientVisual(client).short;
  return roleId.slice(0, 2).toUpperCase();
}

export function formatModelBadge(
  member: BoardRunMember,
  providers: readonly ProviderCapability[],
): { label: string; isClientDefault: boolean; tooltip?: string } {
  const provider = providers.find((p) => p.client === member.effectiveClient);
  const raw = member.effectiveModel;

  if (!raw) {
    const def = provider?.defaultModel ?? (member.effectiveClient === 'codex' ? 'gpt-6.2-astra' : 'default');
    return {
      label: `${def} (默认)`,
      isClientDefault: true,
      tooltip: provider?.honestDefaultNotice,
    };
  }

  const matched = provider?.models.find((m) => m.id === raw);
  if (matched) {
    // Compact readable model badge
    const compact = matched.label
      .replace(/^Claude\s+/i, '')
      .replace(/\s*\(客户端默认\)/g, ' (默认)');
    return {
      label: compact,
      isClientDefault: Boolean(matched.isDefault && !provider?.atStart),
      tooltip: matched.note ?? provider?.honestDefaultNotice,
    };
  }

  return {
    label: raw,
    isClientDefault: false,
    tooltip: provider?.honestDefaultNotice,
  };
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 10) return '刚刚';
  if (diffSec < 60) return `${diffSec}秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}小时前`;
  const diffDay = Math.floor(diffHour / 24);
  return `${diffDay}天前`;
}

export function formatStatusTag(tag: StatusTag): {
  label: string;
  color: string;
  bg: string;
  border: string;
} {
  switch (tag) {
    case 'done':
      return {
        label: '已完成 [done]',
        color: 'var(--wb-emerald, #10B981)',
        bg: 'rgba(16, 185, 129, 0.13)',
        border: 'rgba(16, 185, 129, 0.35)',
      };
    case 'approved':
      return {
        label: '已通过 [approved]',
        color: 'var(--wb-emerald, #10B981)',
        bg: 'rgba(16, 185, 129, 0.13)',
        border: 'rgba(16, 185, 129, 0.35)',
      };
    case 'changes-requested':
      return {
        label: '需修改 [changes]',
        color: 'var(--wb-amber, #F59E0B)',
        bg: 'rgba(245, 158, 11, 0.13)',
        border: 'rgba(245, 158, 11, 0.36)',
      };
    case 'blocked':
      return {
        label: '已阻塞 [blocked]',
        color: 'var(--wb-rose, #F43F5E)',
        bg: 'rgba(244, 63, 94, 0.13)',
        border: 'rgba(244, 63, 94, 0.36)',
      };
  }
}

export function formatRunStatus(status: RunStatus): {
  label: string;
  color: string;
  bg: string;
  border: string;
} {
  switch (status) {
    case 'running':
      return {
        label: '进行中',
        color: 'var(--wb-cobalt, #3B82F6)',
        bg: 'rgba(59, 130, 246, 0.14)',
        border: 'rgba(59, 130, 246, 0.35)',
      };
    case 'waiting_decision':
      return {
        label: '待你拍板',
        color: 'var(--wb-amber, #F59E0B)',
        bg: 'rgba(245, 158, 11, 0.15)',
        border: 'rgba(245, 158, 11, 0.38)',
      };
    case 'completed':
      return {
        label: '已交付',
        color: 'var(--wb-emerald, #10B981)',
        bg: 'rgba(16, 185, 129, 0.14)',
        border: 'rgba(16, 185, 129, 0.36)',
      };
    case 'paused':
      return {
        label: '已暂停',
        color: 'var(--wb-text-secondary, #94A3B8)',
        bg: 'rgba(148, 163, 184, 0.14)',
        border: 'rgba(148, 163, 184, 0.32)',
      };
    case 'archived':
      return {
        label: '已归档',
        color: 'var(--wb-text-muted, #64748B)',
        bg: 'rgba(100, 116, 139, 0.12)',
        border: 'rgba(100, 116, 139, 0.28)',
      };
  }
}

export function computePostPullInfo(
  post: BoardPost,
  members: readonly BoardRunMember[],
): {
  targetRoleIds: string[];
  pulledByRoleIds: string[];
  isPulledByAnyTarget: boolean;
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

  const isPulledByAnyTarget = mergedPulled.length > 0;
  const isLive = post.status === 'active' || post.status === 'edited';
  const canEditInPlace =
    isLive &&
    post.kind !== 'spec' &&
    post.kind !== 'decision' &&
    !isPulledByAnyTarget &&
    post.canEditInPlace !== false;

  return {
    targetRoleIds,
    pulledByRoleIds: mergedPulled,
    isPulledByAnyTarget,
    canEditInPlace,
  };
}

/** Observes `html.light` vs `html.dark` when no explicit theme prop is passed. */
export function useResolvedTheme(explicitTheme?: 'dark' | 'light'): 'dark' | 'light' {
  const readDomTheme = (): 'dark' | 'light' => {
    if (typeof document === 'undefined') return 'dark';
    return document.documentElement.classList.contains('light') ? 'light' : 'dark';
  };

  const [domTheme, setDomTheme] = useState<'dark' | 'light'>(readDomTheme);

  useEffect(() => {
    if (explicitTheme || typeof document === 'undefined') return;
    const target = document.documentElement;
    const sync = () => setDomTheme(readDomTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(target, { attributes: true, attributeFilter: ['class', 'data-theme'] });
    return () => observer.disconnect();
  }, [explicitTheme]);

  return explicitTheme ?? domTheme;
}

/** Lightweight ticking clock that only runs while enabled (for TTL rings / 5s undo bars). */
export function useNowTick(enabled: boolean, intervalMs = 500): number {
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
 * Pure-SVG countdown ring (GPU stroke-dashoffset only, zero CSS filters).
 * Mirrors agent-hud-open's FadeRing visual language for post TTL & stage expiry.
 */
export function FadeRing({
  progress,
  size = 14,
  strokeWidth = 1.8,
  color = 'var(--wb-cobalt, #3B82F6)',
  trackColor = 'rgba(148, 163, 184, 0.25)',
  title,
}: {
  /** Fraction remaining in [0, 1] */
  progress: number;
  size?: number;
  strokeWidth?: number;
  color?: string;
  trackColor?: string;
  title?: string;
}) {
  const clamped = Math.max(0, Math.min(1, progress));
  const r = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * r;
  const dashOffset = circumference * (1 - clamped);

  return (
    <svg
      width={size}
      height={size}
      viewBox={`0 0 ${size} ${size}`}
      className="shrink-0"
      aria-label={title}
    >
      {title ? <title>{title}</title> : null}
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={trackColor}
        strokeWidth={strokeWidth}
      />
      <circle
        cx={size / 2}
        cy={size / 2}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth={strokeWidth}
        strokeLinecap="round"
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
        transform={`rotate(-90 ${size / 2} ${size / 2})`}
        style={{ transition: 'stroke-dashoffset 250ms linear' }}
      />
    </svg>
  );
}

/**
 * Renders post body text with clickable `#seq` citations, styled `@role` pills,
 * and inline `code` spans.
 */
export function renderRichPostBody(
  body: string,
  options: {
    onCiteSeq?: (seq: number) => void;
    roles?: readonly RoleProfile[];
  } = {},
): ReactNode {
  const lines = body.split('\n');
  const tokenRegex = /(`[^`]+`|#[1-9]\d*|@[a-z0-9][a-z0-9_-]{0,23})/gi;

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
            className="rounded px-1 py-0.5 font-mono text-[11.5px]"
            style={{
              backgroundColor: 'var(--wb-elevated, rgba(148,163,184,0.12))',
              color: 'var(--wb-text, #E2E8F0)',
              border: '1px solid var(--wb-border, rgba(148,163,184,0.2))',
            }}
          >
            {token.slice(1, -1)}
          </code>,
        );
      } else if (token.startsWith('#')) {
        const seq = Number.parseInt(token.slice(1), 10);
        parts.push(
          <button
            key={key}
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              options.onCiteSeq?.(seq);
            }}
            className="mx-0.5 inline-flex items-center rounded px-1.5 py-0.5 font-mono text-[11px] font-semibold transition-transform active:scale-95"
            style={{
              backgroundColor: 'rgba(59, 130, 246, 0.14)',
              color: 'var(--wb-cobalt, #60A5FA)',
              border: '1px solid rgba(59, 130, 246, 0.28)',
            }}
            title={`跳转到 #${seq}`}
          >
            {token}
          </button>,
        );
      } else if (token.startsWith('@')) {
        const roleId = token.slice(1).toLowerCase();
        const accent =
          roleId === 'all'
            ? 'var(--wb-amber, #F59E0B)'
            : getRoleAccent(roleId, options.roles ?? []);
        parts.push(
          <span
            key={key}
            className="mx-0.5 inline-flex items-center rounded px-1.5 py-0.5 font-mono text-[11px] font-medium"
            style={{
              backgroundColor: 'var(--wb-elevated, rgba(148,163,184,0.14))',
              color: accent,
              border: '1px solid var(--wb-border, rgba(148,163,184,0.24))',
            }}
          >
            {token}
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
