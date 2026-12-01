import type {
  BoardRunMember,
  ClientKind,
  ProviderCapability,
  RoleProfile,
  RunStatus,
} from '@whiteboard/protocol';

export interface ClientVisualMeta {
  client: ClientKind;
  name: string;
  shortLabel: string;
  monogram: string;
  color: string;
}

export const CLIENT_META: Record<ClientKind, ClientVisualMeta> = {
  claude: {
    client: 'claude',
    name: 'Claude Code',
    shortLabel: 'Claude',
    monogram: 'C',
    color: '#D97757',
  },
  codex: {
    client: 'codex',
    name: 'Codex',
    shortLabel: 'Codex',
    monogram: 'X',
    color: '#34A874',
  },
  antigravity: {
    client: 'antigravity',
    name: 'Antigravity',
    shortLabel: 'AG',
    monogram: 'A',
    color: '#4285F4',
  },
  deepseek: {
    client: 'deepseek',
    name: 'DeepSeek',
    shortLabel: 'DS',
    monogram: 'D',
    color: '#4D6BFE',
  },
  pi: {
    client: 'pi',
    name: 'Pi',
    shortLabel: 'Pi',
    monogram: 'π',
    color: '#2A9D8F',
  },
  opencode: {
    client: 'opencode',
    name: 'OpenCode',
    shortLabel: 'OC',
    monogram: 'O',
    color: '#64748B',
  },
};

export function getClientMeta(client: ClientKind): ClientVisualMeta {
  return CLIENT_META[client] ?? CLIENT_META.antigravity;
}

const ROLE_SHORT_NAMES: Record<string, string> = {
  user: '你',
  system: '系统',
  'tech-lead': '负责人',
  architect: '架构师',
  backend: '后端',
  frontend: '前端',
  reviewer: '审查',
  qa: '测试',
};

export function getRoleDisplayName(
  roleId: string,
  roles?: RoleProfile[],
): string {
  if (ROLE_SHORT_NAMES[roleId]) return ROLE_SHORT_NAMES[roleId];
  const matched = roles?.find((r) => r.roleId === roleId);
  if (matched?.title) return matched.title;
  return roleId;
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 30) return '刚刚';
  if (diffSec < 60) return `${diffSec}秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}天前`;
}

export function formatStatusLabel(status: RunStatus): string {
  switch (status) {
    case 'running':
      return '进行中';
    case 'waiting_decision':
      return '待确认';
    case 'paused':
      return '已暂停';
    case 'completed':
      return '已完成';
    case 'archived':
      return '已归档';
  }
}

export function getEffectiveModelLabel(
  client: ClientKind,
  model: string | null,
  providers: ProviderCapability[],
): string {
  const provider = providers.find((p) => p.client === client);
  if (client === 'codex' && !model) {
    return `默认 · ${provider?.defaultModel ?? 'gpt-6.2-astra'}`;
  }
  if (!model) {
    return provider?.defaultModel ?? '默认';
  }
  return model;
}

export function getMemberModelLabel(
  member: Pick<BoardRunMember, 'effectiveClient' | 'effectiveModel'>,
  providers: ProviderCapability[],
): string {
  return getEffectiveModelLabel(member.effectiveClient, member.effectiveModel, providers);
}

export function makeCallId(prefix = 'wb'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function quotaColor(leftPct: number): string {
  if (leftPct >= 50) return 'var(--m3-status-done)';
  if (leftPct >= 20) return 'var(--m3-status-waiting)';
  return 'var(--md-sys-color-error)';
}
