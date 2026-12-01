import type {
  BoardRunMember,
  ClientKind,
  ProviderCapability,
  RunStatus,
} from '@whiteboard/protocol';

export interface ClientVisualMeta {
  client: ClientKind;
  name: string;
  shortLabel: string;
  monogram: string;
  color: string;
  softBg: string;
  borderColor: string;
}

export const CLIENT_META: Record<ClientKind, ClientVisualMeta> = {
  claude: {
    client: 'claude',
    name: 'Claude Code',
    shortLabel: 'Claude',
    monogram: 'C',
    color: '#D97706',
    softBg: 'rgba(217, 119, 6, 0.14)',
    borderColor: 'rgba(217, 119, 6, 0.32)',
  },
  codex: {
    client: 'codex',
    name: 'Codex',
    shortLabel: 'Codex',
    monogram: 'X',
    color: '#10B981',
    softBg: 'rgba(16, 185, 129, 0.14)',
    borderColor: 'rgba(16, 185, 129, 0.32)',
  },
  antigravity: {
    client: 'antigravity',
    name: 'Antigravity',
    shortLabel: 'AG',
    monogram: 'A',
    color: '#3B82F6',
    softBg: 'rgba(59, 130, 246, 0.14)',
    borderColor: 'rgba(59, 130, 246, 0.32)',
  },
  deepseek: {
    client: 'deepseek',
    name: 'DeepSeek',
    shortLabel: 'DS',
    monogram: 'D',
    color: '#0EA5E9',
    softBg: 'rgba(14, 165, 233, 0.14)',
    borderColor: 'rgba(14, 165, 233, 0.32)',
  },
  pi: {
    client: 'pi',
    name: 'Pi Agent',
    shortLabel: 'Pi',
    monogram: 'π',
    color: '#14B8A6',
    softBg: 'rgba(20, 184, 166, 0.14)',
    borderColor: 'rgba(20, 184, 166, 0.32)',
  },
  opencode: {
    client: 'opencode',
    name: 'OpenCode',
    shortLabel: 'OC',
    monogram: 'O',
    color: '#64748B',
    softBg: 'rgba(100, 116, 139, 0.16)',
    borderColor: 'rgba(100, 116, 139, 0.34)',
  },
};

export function getClientMeta(client: ClientKind): ClientVisualMeta {
  return CLIENT_META[client] ?? CLIENT_META.antigravity;
}

export function formatRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return `${diffSec}s`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}d`;
}

export function formatStatusLabel(status: RunStatus): string {
  switch (status) {
    case 'running':
      return '推进中';
    case 'waiting_decision':
      return '待拍板';
    case 'paused':
      return '已暂停';
    case 'completed':
      return '已交付';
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
    return `客户端默认 · ${provider?.defaultModel ?? 'gpt-6.2-astra'}`;
  }
  if (!model) {
    return `默认 · ${provider?.defaultModel ?? 'default'}`;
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
  if (leftPct >= 50) return 'var(--wb-emerald)';
  if (leftPct >= 20) return 'var(--wb-amber)';
  return 'var(--wb-rose)';
}
