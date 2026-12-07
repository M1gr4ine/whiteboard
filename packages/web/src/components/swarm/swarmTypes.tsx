import type {
  BoardDeltaEvent,
  BoardPost,
  BoardRunMember,
  ClientKind,
  RoleProfile,
  RunDetail,
  SwarmGroupStatus,
} from '@whiteboard/protocol';
import { AgentBotAvatar, type AgentBotActivity } from '../../hud-bots';
import {
  getClientMeta,
  getRoleDisplayName,
  resolveRoleProfile,
} from '../../api/format';
import {
  cleanHumanBriefText,
  extractHumanBrief,
  getAwaitingExternalSeq,
  getMemberBotActivity,
} from '../chat/chatUtils';

export type FlightDeltaEvent = Extract<
  BoardDeltaEvent,
  { type: 'FlightTriggered' }
>;

export type SwarmTabId = 'overview' | 'board' | 'members' | 'graph';

export interface BoardFilterState {
  query: string;
  roleIds: string[];
  label: string | null;
  status: 'all' | 'done' | 'attention' | 'decision';
}

export interface DerivedThreadGroup {
  id: string;
  title: string;
  summary: string;
  status: SwarmGroupStatus;
  ownerRoleIds: string[];
  doneCount: number;
  totalCount: number;
  /** Optional explicit board filter chip label (e.g. when multiple tasks share the same member) */
  filterLabel?: string;
}

export interface SquareBotAvatarProps {
  client?: ClientKind | string;
  avatarUrl?: string | null;
  monogram?: string;
  name: string;
  size?: number;
  botSize?: number;
  radius?: number;
  activity?: AgentBotActivity;
  isLight: boolean;
  reducedMotion: boolean;
  statusDot?: 'working' | 'done' | 'waiting' | 'error' | null;
  selected?: boolean;
  dimmed?: boolean;
  className?: string;
}

/**
 * Rounded-square avatar tile matching AGY Swarm's clean bot cards.
 * Enforces AGENTS.md §5.1: animates `<AgentBotAvatar>` ONLY when `activity === 'working'`.
 */
export function SquareBotAvatar({
  client = 'antigravity',
  avatarUrl,
  monogram,
  name,
  size = 40,
  botSize,
  radius = 10,
  activity = 'idle',
  isLight,
  reducedMotion,
  statusDot = null,
  selected = false,
  dimmed = false,
  className = '',
}: SquareBotAvatarProps) {
  const isWorking = activity === 'working';
  const botReducedMotion = reducedMotion || !isWorking;
  const resolvedBotSize = botSize ?? Math.max(14, Math.round(size * 0.6));
  const hasCustomImage = Boolean(avatarUrl && avatarUrl.trim().length > 0);
  const meta = getClientMeta(
    (client in { claude: 1, codex: 1, antigravity: 1, deepseek: 1, pi: 1, opencode: 1 }
      ? client
      : 'antigravity') as ClientKind,
  );

  const bg = monogram && !hasCustomImage
    ? 'var(--md-sys-color-primary-container)'
    : `color-mix(in srgb, ${meta.color} ${isLight ? '12%' : '16%'}, var(--md-sys-color-surface-container-high))`;

  const borderColor = selected || isWorking
    ? 'var(--md-sys-color-primary)'
    : statusDot === 'error'
      ? 'var(--md-sys-color-error)'
      : statusDot === 'waiting'
        ? 'var(--m3-status-waiting)'
        : `color-mix(in srgb, ${meta.color} 22%, var(--md-sys-color-outline-variant))`;

  const dotColor =
    statusDot === 'error'
      ? 'var(--md-sys-color-error)'
      : statusDot === 'waiting'
        ? 'var(--m3-status-waiting)'
        : statusDot === 'done'
          ? 'var(--m3-status-done)'
          : statusDot === 'working'
            ? 'var(--md-sys-color-primary)'
            : null;

  return (
    <div
      className={`relative inline-flex shrink-0 items-center justify-center select-none ${className}`}
      style={{
        width: size,
        height: size,
        opacity: dimmed ? 0.58 : 1,
      }}
    >
      <div
        className="flex h-full w-full items-center justify-center overflow-hidden"
        style={{
          borderRadius: `${radius}px`,
          backgroundColor: bg,
          border: `${selected ? '1.5px' : '1px'} solid ${borderColor}`,
        }}
      >
        {hasCustomImage ? (
          <img
            src={avatarUrl!}
            alt={name}
            className="h-full w-full object-cover"
          />
        ) : monogram ? (
          <span
            className="font-semibold leading-none"
            style={{
              fontSize: Math.max(10, Math.round(size * 0.36)),
              color: 'var(--md-sys-color-on-primary-container)',
            }}
          >
            {monogram}
          </span>
        ) : (
          <AgentBotAvatar
            client={client}
            size={resolvedBotSize}
            activity={activity}
            light={isLight}
            reducedMotion={botReducedMotion}
          />
        )}
      </div>

      {dotColor && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full ${
            statusDot === 'working' && !reducedMotion ? 'wb-animate-breathe' : ''
          }`}
          style={{
            backgroundColor: dotColor,
            border: '2px solid var(--md-sys-color-surface)',
          }}
        />
      )}
    </div>
  );
}

export function summarizePostBody(post: BoardPost, maxLen = 96): string {
  const raw = post.summary?.trim()
    ? cleanHumanBriefText(post.summary)
    : extractHumanBrief(post.body, 2, maxLen + 20);
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) {
    if (post.kind === 'decision' && post.decision) {
      return post.decision.question;
    }
    if (post.attachments?.length > 0) {
      return `已发送 ${post.attachments.length} 个附件`;
    }
    return post.statusTag ? `状态回执 [${post.statusTag}]` : '已提交更新';
  }
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
}

export function formatBoardTimestamp(timestampMs: number): string {
  const d = new Date(timestampMs);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hh}:${mm}`;
}

export function formatDurationSpan(startMs: number, endMs: number): string {
  const diffSec = Math.max(1, Math.floor((endMs - startMs) / 1000));
  if (diffSec < 60) return `${diffSec}s`;
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function getGroupStatusLabel(status: SwarmGroupStatus): string {
  switch (status) {
    case 'done':
      return '已完成';
    case 'in_progress':
      return '执行中';
    case 'blocked':
      return '受阻';
    default:
      return '待派发';
  }
}

export function getMemberDotStatus(
  member: BoardRunMember,
  runDetail: RunDetail,
): 'working' | 'done' | 'waiting' | 'error' | null {
  if (member.statusReason?.trim()) return 'error';
  const act = getMemberBotActivity(member, runDetail);
  if (act === 'working') return 'working';
  if (act === 'waiting' || getAwaitingExternalSeq(member) !== null) {
    return 'waiting';
  }
  if (act === 'done') return 'done';
  return null;
}

/**
 * Derives clean workgroup threads for both Swarm (`swarmPlan.groups` or active dispatches)
 * and Pipeline (`stages`) runs up to an optional `maxSeq` timeline cutoff.
 */
export function deriveThreadGroups(
  runDetail: RunDetail,
  roles: RoleProfile[],
  maxSeq?: number,
): DerivedThreadGroup[] {
  const { run, preset, members, posts, stages } = runDetail;
  const isSwarm = preset?.mode === 'swarm';
  const coordinatorRoleId =
    preset?.coordinatorRoleId ?? members[0]?.roleId ?? 'tech-lead';

  const visiblePosts =
    maxSeq !== undefined ? posts.filter((p) => p.seq <= maxSeq) : posts;

  const doneRoles = new Set<string>();
  const activeDispatchedRoles = new Set<string>();

  for (const p of visiblePosts) {
    if (p.seq <= 1 || p.isDeadChain || p.status === 'retracted') continue;
    if (p.statusTag === 'done' || p.statusTag === 'approved') {
      doneRoles.add(p.authorRole);
    }
    for (const m of p.mentions) {
      if (m.startsWith('@')) {
        const rid = m.slice(1).toLowerCase();
        if (rid !== coordinatorRoleId && rid !== 'user' && rid !== 'all') {
          activeDispatchedRoles.add(rid);
        }
      }
    }
  }

  const memberMap = new Map(members.map((m) => [m.roleId, m]));

  if (isSwarm && run.swarmPlan && run.swarmPlan.groups.length > 0) {
    return run.swarmPlan.groups.map((g) => {
      const owners = g.ownerRoleIds.length > 0 ? g.ownerRoleIds : [coordinatorRoleId];
      const total = Math.max(1, owners.length);

      let effectiveStatus: SwarmGroupStatus = g.status;
      let doneCount = 0;

      if (maxSeq !== undefined) {
        const ownersDone = owners.filter((r) => doneRoles.has(r)).length;
        const ownersTouched = owners.some(
          (r) => activeDispatchedRoles.has(r) || doneRoles.has(r),
        );
        if (g.status === 'pending' && !ownersTouched) {
          effectiveStatus = 'pending';
          doneCount = 0;
        } else if (ownersDone >= total && g.status === 'done') {
          effectiveStatus = 'done';
          doneCount = total;
        } else if (ownersTouched) {
          effectiveStatus =
            ownersDone >= total && total === 1 && g.status !== 'done'
              ? 'in_progress'
              : ownersDone >= total
                ? 'done'
                : 'in_progress';
          doneCount =
            effectiveStatus === 'done'
              ? total
              : Math.min(Math.max(0, total - 1), ownersDone);
        } else {
          effectiveStatus = 'pending';
          doneCount = 0;
        }
      } else if (g.status === 'done') {
        doneCount = total;
      } else if (g.status === 'pending') {
        doneCount = 0;
      } else {
        doneCount = Math.min(
          Math.max(0, total - 1),
          owners.filter((r) => doneRoles.has(r)).length,
        );
      }

      return {
        id: g.id,
        title: g.title,
        summary:
          g.summary ||
          `由 ${owners
            .map((r) =>
              getRoleDisplayName(r, roles, memberMap.get(r)?.templateRoleId),
            )
            .join('、')} 负责推进`,
        status: effectiveStatus,
        ownerRoleIds: owners,
        doneCount,
        totalCount: total,
      };
    });
  }

  if (!isSwarm && stages.length > 0) {
    return stages.map((sp) => {
      const owners = sp.stage.roleIds;
      const total = Math.max(1, owners.length);
      const completedCount =
        sp.status === 'completed'
          ? total
          : Object.keys(sp.completedSeqs).length;
      const status: SwarmGroupStatus =
        sp.status === 'completed'
          ? 'done'
          : sp.status === 'active'
            ? 'in_progress'
            : 'pending';
      return {
        id: sp.stage.id,
        title: sp.stage.title,
        summary:
          sp.stage.description ||
          `阶段参与：${owners.map((r) => getRoleDisplayName(r, roles)).join('、')}`,
        status,
        ownerRoleIds: owners,
        doneCount: Math.min(total, completedCount),
        totalCount: total,
      };
    });
  }

  // Fallback for Swarm before coordinator emits `swarmPlan`: group active non-coordinator members
  const wokenWorkers = members.filter(
    (m) =>
      m.roleId !== coordinatorRoleId &&
      (m.materialization !== 'standby' || activeDispatchedRoles.has(m.roleId)),
  );

  return wokenWorkers.map((m) => {
    const prof = resolveRoleProfile(m.roleId, roles, m.templateRoleId);
    const isDone = doneRoles.has(m.roleId);
    const act = getMemberBotActivity(m, runDetail);
    const status: SwarmGroupStatus = m.statusReason
      ? 'blocked'
      : isDone
        ? 'done'
        : act === 'working' || m.materialization === 'spawning'
          ? 'in_progress'
          : 'pending';
    return {
      id: `worker-${m.roleId}`,
      title: `${getRoleDisplayName(m.roleId, roles, m.templateRoleId)}任务`,
      summary: m.currentActivity || prof?.responsibilities || '按需协作任务',
      status,
      ownerRoleIds: [m.roleId],
      doneCount: isDone ? 1 : 0,
      totalCount: 1,
    };
  });
}
