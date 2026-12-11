import type {
  BoardRunMember,
  ClientKind,
  ProviderCapability,
  ReasoningEffort,
  ReasoningEffortOption,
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
  all: '全体成员',
  'tech-lead': '负责人',
  architect: '架构师',
  advisor: '顾问',
  'fact-checker': '审查员',
  investigator: '调查师',
  backend: '后端',
  frontend: '前端',
  reviewer: '审查',
  qa: '测试',
};

export function parseRoleInstance(
  roleId: string,
  roles?: readonly RoleProfile[],
  templateRoleId?: string | null,
): { baseRoleId: string; instanceNum: number | null } {
  const lower = roleId.trim().toLowerCase();
  const explicitTemplate = templateRoleId?.trim().toLowerCase() || null;

  if (explicitTemplate && explicitTemplate !== lower) {
    const suffix = lower.match(/-([1-6])$/);
    return {
      baseRoleId: explicitTemplate,
      instanceNum: suffix ? Number(suffix[1]) : null,
    };
  }

  // Real configured roles (including custom roles like `backend-1`) take precedence over clone parsing
  if (
    lower in ROLE_SHORT_NAMES ||
    roles?.some((r) => r.roleId.toLowerCase() === lower)
  ) {
    return { baseRoleId: lower, instanceNum: null };
  }

  const cloneMatch = lower.match(/^([a-z0-9][a-z0-9_-]{0,20})-([1-6])$/);
  if (cloneMatch) {
    const candidateBase = cloneMatch[1];
    if (
      candidateBase in ROLE_SHORT_NAMES ||
      !roles ||
      roles.length === 0 ||
      roles.some((r) => r.roleId.toLowerCase() === candidateBase)
    ) {
      return {
        baseRoleId: candidateBase,
        instanceNum: Number(cloneMatch[2]),
      };
    }
  }

  return { baseRoleId: lower, instanceNum: null };
}

export function resolveRoleProfile(
  roleId: string,
  roles?: readonly RoleProfile[],
  templateRoleId?: string | null,
): RoleProfile | undefined {
  if (!roles || roles.length === 0) return undefined;
  if (!templateRoleId) {
    const exact = roles.find((r) => r.roleId === roleId);
    if (exact) return exact;
  }
  const { baseRoleId } = parseRoleInstance(roleId, roles, templateRoleId);
  return (
    roles.find((r) => r.roleId === roleId) ??
    roles.find((r) => r.roleId.toLowerCase() === baseRoleId)
  );
}

export function getRoleDisplayName(
  roleId: string,
  roles?: readonly RoleProfile[],
  templateRoleId?: string | null,
): string {
  const { baseRoleId, instanceNum } = parseRoleInstance(
    roleId,
    roles,
    templateRoleId,
  );
  let baseLabel = ROLE_SHORT_NAMES[baseRoleId];
  if (!baseLabel) {
    const matched = roles?.find((r) => r.roleId.toLowerCase() === baseRoleId);
    baseLabel = matched?.title ? matched.title.split('/')[0].trim() : baseRoleId;
  }
  return instanceNum !== null ? `${baseLabel} #${instanceNum}` : baseLabel;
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
  member: Pick<
    BoardRunMember,
    'effectiveClient' | 'effectiveModel' | 'executionMode' | 'modelSource'
  >,
  providers: ProviderCapability[],
): string {
  if (member.executionMode === 'external') {
    const trimmed = member.effectiveModel?.trim() ?? '';
    if (trimmed && trimmed.toLowerCase() !== 'auto') {
      return member.modelSource === 'host_transcript'
        ? `${trimmed}（上轮记录）`
        : trimmed;
    }
    if (
      member.modelSource === 'host_auto' ||
      trimmed.toLowerCase() === 'auto'
    ) {
      return '自动（调用界面）';
    }
    return '当前会话模型（未上报）';
  }
  return getEffectiveModelLabel(
    member.effectiveClient,
    member.effectiveModel,
    providers,
  );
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

/**
 * Formats an ISO-8601 reset timestamp or human-readable label into a concise Chinese countdown.
 */
export function formatResetCountdown(
  resetsAt: string | null | undefined,
  nowMs = Date.now(),
): string | null {
  if (!resetsAt) return null;
  const trimmed = resetsAt.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    return trimmed;
  }
  const diffMs = parsed - nowMs;
  if (diffMs <= 0) return '即将重置';
  const totalMins = Math.ceil(diffMs / 60_000);
  if (totalMins < 60) return `${totalMins}分钟后重置`;
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours < 24) {
    return mins > 0 ? `${hours}小时${mins}分后重置` : `${hours}小时后重置`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}天${remHours}小时后重置` : `${days}天后重置`;
}

export function formatCurrencyBalance(amount: number, currency: string): string {
  const symbol =
    currency.toUpperCase() === 'CNY'
      ? '¥'
      : currency.toUpperCase() === 'USD'
        ? '$'
        : `${currency} `;
  const formatted =
    Math.abs(amount) >= 100
      ? amount.toFixed(0)
      : Math.abs(amount) >= 10
        ? amount.toFixed(1)
        : amount.toFixed(2);
  return `${symbol}${formatted}`;
}

const REASONING_EFFORT_LABELS: Record<
  string,
  { full: string; short: string }
> = {
  minimal: { full: '极简 (Minimal)', short: '极简' },
  low: { full: '低 (Low)', short: '低' },
  medium: { full: '中 (Medium)', short: '中' },
  high: { full: '高 (High)', short: '高' },
  xhigh: { full: '超高 (XHigh)', short: '超高' },
  max: { full: '最大 (Max)', short: '最大' },
  ultra: { full: '极致 (Ultra)', short: '极致' },
};

export function formatReasoningEffortLabel(
  effort: ReasoningEffort | string | null | undefined,
): string {
  if (!effort) return '自动（模型托管）';
  const key = effort.trim().toLowerCase();
  return REASONING_EFFORT_LABELS[key]?.full ?? effort;
}

export function formatReasoningEffortShort(
  effort: ReasoningEffort | string | null | undefined,
): string | null {
  if (!effort) return null;
  const key = effort.trim().toLowerCase();
  if (!key) return null;
  return REASONING_EFFORT_LABELS[key]?.short ?? effort;
}

export interface MemberReasoningDisplay {
  /** Badge text including prefix, e.g. "思考:高", "思考:中（已降级）", "思考:自动（已省略）" */
  badgeLabel: string;
  /** Short effort text without "思考:" prefix */
  shortText: string;
  /** True when explicitly omitted (`null`) or downgraded below configured effort */
  degraded: boolean;
  /** Accessible tooltip detailing effective vs configured effort */
  tooltip: string;
}

/**
 * Resolves the 3-state reasoning effort display for a run member (#46):
 * - `undefined` (not yet executed): show configured effort without downgrade notice.
 * - `null` (explicitly omitted by driver): when configured effort exists, show "自动（已省略）" + notice.
 * - non-empty string: show applied effort, with downgrade indicator + tooltip if different from configured.
 */
export function resolveMemberReasoningDisplay(
  member: Pick<
    BoardRunMember,
    'effectiveReasoningEffort' | 'appliedReasoningEffort'
  >,
  fallbackRoleEffort?: ReasoningEffort | null,
): MemberReasoningDisplay | null {
  const rawConfigured =
    member.effectiveReasoningEffort !== undefined
      ? member.effectiveReasoningEffort
      : (fallbackRoleEffort ?? null);
  const configured =
    typeof rawConfigured === 'string' && rawConfigured.trim()
      ? rawConfigured.trim()
      : null;

  if (member.appliedReasoningEffort === undefined) {
    if (!configured) return null;
    const short = formatReasoningEffortShort(configured) ?? configured;
    return {
      badgeLabel: `思考:${short}`,
      shortText: short,
      degraded: false,
      tooltip: `思考等级：${formatReasoningEffortLabel(configured)}`,
    };
  }

  if (member.appliedReasoningEffort === null) {
    if (!configured) return null;
    return {
      badgeLabel: '思考:自动（已省略）',
      shortText: '自动（已省略）',
      degraded: true,
      tooltip: `生效思考等级：自动（已省略）（岗位配置：${formatReasoningEffortLabel(configured)}，当前模型或驱动不支持该档位已自动省略降级）`,
    };
  }

  const applied = member.appliedReasoningEffort.trim();
  if (!applied) {
    if (!configured) return null;
    return {
      badgeLabel: '思考:自动（已省略）',
      shortText: '自动（已省略）',
      degraded: true,
      tooltip: `生效思考等级：自动（已省略）（岗位配置：${formatReasoningEffortLabel(configured)}，当前模型或驱动不支持该档位已自动省略降级）`,
    };
  }

  const appliedShort = formatReasoningEffortShort(applied) ?? applied;
  const degraded = Boolean(
    configured && configured.toLowerCase() !== applied.toLowerCase(),
  );
  if (degraded && configured) {
    const shortText = `${appliedShort}（已降级）`;
    return {
      badgeLabel: `思考:${shortText}`,
      shortText,
      degraded: true,
      tooltip: `生效思考等级：${formatReasoningEffortLabel(applied)}（岗位配置：${formatReasoningEffortLabel(configured)}，已按模型能力自动降级）`,
    };
  }

  return {
    badgeLabel: `思考:${appliedShort}`,
    shortText: appliedShort,
    degraded: false,
    tooltip: `思考等级：${formatReasoningEffortLabel(applied)}`,
  };
}

export interface ModelReasoningCapability {
  supported: boolean;
  options: ReasoningEffortOption[];
  defaultEffort: ReasoningEffort | null;
  notice?: string;
}

export function resolveModelReasoningCapability(
  client: ClientKind,
  modelId: string | null | undefined,
  providers: readonly ProviderCapability[],
): ModelReasoningCapability {
  const provider = providers.find((p) => p.client === client);
  if (!provider) {
    return { supported: false, options: [], defaultEffort: null };
  }

  const effectiveId =
    modelId && modelId !== '__default__' ? modelId : provider.defaultModel;
  const modelInfo = provider.models.find((m) => m.id === effectiveId);

  const rawOptions =
    modelInfo?.supportedReasoningEfforts !== undefined
      ? modelInfo.supportedReasoningEfforts
      : (provider.supportedReasoningEfforts ?? []);

  const options: ReasoningEffortOption[] = [];
  const seen = new Set<string>();
  for (const item of rawOptions) {
    if (!item || typeof item.id !== 'string') continue;
    const id = item.id.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    options.push({
      id,
      label: item.label?.trim() || formatReasoningEffortLabel(id),
      description: item.description,
    });
  }

  const defaultEffort =
    modelInfo?.defaultReasoningEffort ??
    provider.defaultReasoningEffort ??
    null;
  const notice =
    modelInfo?.reasoningEffortNotice ?? provider.reasoningEffortNotice;

  return {
    supported: options.length > 0,
    options,
    defaultEffort,
    notice,
  };
}

export function formatByteSize(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return kb >= 100 ? `${Math.round(kb)} KB` : `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(1)} MB`;
}
