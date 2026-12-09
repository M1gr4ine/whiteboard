import {
  formatCostUsd,
  formatTokensShort,
  type ProviderCapability,
  type RoleProfile,
  type RunSummaryCard,
  type StandingApprovalCard,
} from '@whiteboard/protocol';
import { AgentBotAvatar, type AgentBotActivity } from '../hud-bots';
import {
  formatCurrencyBalance,
  formatRelativeTime,
  formatResetCountdown,
  getRoleDisplayName,
  parseRoleInstance,
  quotaColor,
} from '../api/format';

export interface HudAgentHoverCardProps {
  provider: ProviderCapability;
  activity: AgentBotActivity;
  roles: RoleProfile[];
  runs: RunSummaryCard[];
  standingApprovals: StandingApprovalCard[];
  theme: 'dark' | 'light';
  reducedMotion: boolean;
}

export function HudAgentHoverCard({
  provider,
  activity,
  roles,
  runs,
  standingApprovals,
  theme,
  reducedMotion,
}: HudAgentHoverCardProps) {
  const isLight = theme === 'light';
  const usage = provider.usage;
  const windows = usage?.windows ?? [];
  const billing = usage?.billing ?? [];
  const primaryQuota = provider.quota;

  // Roles bound to this provider
  const matchingRoles = roles.filter(
    (r) => r.enabled && r.client === provider.client,
  );
  const matchingRoleIds = new Set(matchingRoles.map((r) => r.roleId));

  // Active runs involving any role or capability card (including -1..-6 clones) on this provider
  const activeRuns = runs.filter(
    (r) =>
      (r.status === 'running' || r.status === 'waiting_decision') &&
      (r.activeRoleIds.some(
        (rid) =>
          matchingRoleIds.has(rid) ||
          matchingRoleIds.has(parseRoleInstance(rid, roles).baseRoleId),
      ) ||
        r.completedRoleIds.some(
          (rid) =>
            matchingRoleIds.has(rid) ||
            matchingRoleIds.has(parseRoleInstance(rid, roles).baseRoleId),
        )),
  );

  const pendingForProvider = standingApprovals.filter(
    (a) => a.authorClient === provider.client,
  );

  const totalTokens = activeRuns.reduce((sum, r) => sum + r.tokensTotal, 0);
  const totalCost = activeRuns.reduce((sum, r) => sum + r.costMicrosUsd, 0);

  const activeModel =
    matchingRoles.find((r) => r.model)?.model ?? provider.defaultModel;

  const statusText =
    activity === 'waiting'
      ? '待确认'
      : activity === 'working'
        ? '工作中'
        : '待命';

  const statusBg =
    activity === 'waiting'
      ? 'var(--m3-status-waiting-container)'
      : activity === 'working'
        ? 'var(--md-sys-color-primary-container)'
        : 'var(--md-sys-color-surface-container-high)';

  const statusFg =
    activity === 'waiting'
      ? 'var(--m3-status-waiting)'
      : activity === 'working'
        ? 'var(--md-sys-color-on-primary-container)'
        : 'var(--md-sys-color-on-surface-variant)';

  return (
    <div
      className="px-4 py-3.5 space-y-3"
      data-testid={`hud-hover-card-${provider.client}`}
    >
      {/* Header: Avatar + Provider & Account/Plan + Status chip */}
      <div className="flex items-center justify-between gap-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container-high)',
            }}
          >
            <AgentBotAvatar
              client={provider.client}
              size={22}
              activity={activity}
              light={isLight}
              reducedMotion={reducedMotion || activity !== 'working'}
            />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span
                className="truncate text-[13.5px] font-medium leading-tight"
                style={{ color: 'var(--md-sys-color-on-surface)' }}
              >
                {provider.displayName}
              </span>
              {usage?.planLabel && (
                <span
                  className="shrink-0 px-1.5 py-0.5 text-[10px] font-medium"
                  style={{
                    borderRadius: '6px',
                    backgroundColor: 'var(--md-sys-color-surface-container-high)',
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  {usage.planLabel}
                </span>
              )}
            </div>
            <div
              className="wb-mono mt-0.5 truncate text-[11px]"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              {usage?.accountLabel || activeModel || '未配置默认模型'}
            </div>
          </div>
        </div>

        <span
          className="shrink-0 px-2.5 py-0.5 text-[11px] font-medium"
          style={{
            borderRadius: '12px',
            backgroundColor: statusBg,
            color: statusFg,
          }}
        >
          {statusText}
        </span>
      </div>

      {/* Real Quota Windows */}
      {windows.length > 0 ? (
        <div className="space-y-2">
          {windows.slice(0, 4).map((win) => {
            const left = Math.max(0, Math.min(100, Math.round(win.leftPercent)));
            const resetLabel = formatResetCountdown(win.resetsAt);
            return (
              <div key={win.id} style={{ opacity: win.disabled ? 0.55 : 1 }}>
                <div className="mb-1 flex items-center justify-between gap-2 text-[11px]">
                  <span
                    className="truncate"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {win.shortLabel || win.label}
                  </span>
                  <div className="flex shrink-0 items-center gap-1.5">
                    {resetLabel && (
                      <span
                        className="wb-mono text-[10px]"
                        style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                      >
                        {resetLabel}
                      </span>
                    )}
                    <span
                      className="wb-mono font-semibold"
                      style={{
                        color: win.disabled
                          ? 'var(--md-sys-color-on-surface-variant)'
                          : quotaColor(left),
                      }}
                    >
                      {win.disabled ? '暂停' : `${left}%`}
                    </span>
                  </div>
                </div>
                <div
                  className="h-1.5 w-full overflow-hidden rounded-full"
                  style={{
                    backgroundColor:
                      'var(--md-sys-color-surface-container-highest)',
                  }}
                >
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${win.disabled ? 0 : left}%`,
                      backgroundColor: quotaColor(left),
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      ) : primaryQuota ? (
        <div>
          <div className="mb-1.5 flex items-center justify-between text-[11.5px]">
            <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
              {primaryQuota.windowLabel ?? '配额余量'}
            </span>
            <div className="flex items-center gap-2">
              {formatResetCountdown(primaryQuota.resetsAt) && (
                <span
                  className="wb-mono text-[10.5px]"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  {formatResetCountdown(primaryQuota.resetsAt)}
                </span>
              )}
              <span
                className="wb-mono font-semibold"
                style={{ color: quotaColor(primaryQuota.left) }}
              >
                {Math.round(primaryQuota.left)}%
              </span>
            </div>
          </div>
          <div
            className="h-1.5 w-full overflow-hidden rounded-full"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container-highest)',
            }}
          >
            <div
              className="h-full rounded-full"
              style={{
                width: `${Math.max(0, Math.min(100, primaryQuota.left))}%`,
                backgroundColor: quotaColor(primaryQuota.left),
              }}
            />
          </div>
        </div>
      ) : null}

      {/* Real API Billing Rows (e.g. DeepSeek CNY/USD balance) */}
      {billing.length > 0 && (
        <div className="space-y-1">
          {billing.map((row) => (
            <div
              key={row.id}
              className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11.5px]"
              style={{
                borderRadius: '10px',
                backgroundColor: 'var(--md-sys-color-surface-container)',
              }}
            >
              <span
                className="truncate"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {row.label}
              </span>
              <span
                className="wb-mono shrink-0 font-semibold"
                style={{
                  color: row.available
                    ? 'var(--m3-status-done)'
                    : 'var(--md-sys-color-error)',
                }}
              >
                {formatCurrencyBalance(row.amount, row.currency)}
              </span>
            </div>
          ))}
        </div>
      )}

      {/* Honest Notice when no windows/billing or stale */}
      {(usage?.notice || (windows.length === 0 && billing.length === 0 && !primaryQuota)) && (
        <div
          className="text-[11px] leading-snug"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {usage?.notice || '暂无实时配额数据'}
          {usage?.stale && usage.observedAtMs
            ? ` · 上次更新 ${formatRelativeTime(usage.observedAtMs)}`
            : ''}
        </div>
      )}

      {/* Enrolled Roles & Active Runs */}
      <div className="space-y-1.5">
        {matchingRoles.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {matchingRoles.slice(0, 4).map((r) => (
              <span
                key={r.roleId}
                className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px]"
                style={{
                  borderRadius: '10px',
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              >
                <span>{getRoleDisplayName(r.roleId, roles)}</span>
                <span
                  className="wb-mono text-[10px]"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  @{r.roleId}
                </span>
              </span>
            ))}
            {matchingRoles.length > 4 && (
              <span
                className="wb-tnum inline-flex items-center px-2 py-0.5 text-[10.5px] font-medium"
                style={{
                  borderRadius: '10px',
                  backgroundColor: 'var(--md-sys-color-surface-container-high)',
                  color: 'var(--md-sys-color-on-surface-variant)',
                }}
                title={matchingRoles
                  .slice(4)
                  .map((r) => `${getRoleDisplayName(r.roleId, roles)} (@${r.roleId})`)
                  .join('、')}
              >
                +{matchingRoles.length - 4}
              </span>
            )}
          </div>
        )}

        {pendingForProvider.length > 0 ? (
          <div
            className="truncate px-2.5 py-1.5 text-[11.5px]"
            style={{
              borderRadius: '10px',
              backgroundColor: 'var(--m3-status-waiting-container)',
              color: 'var(--m3-status-waiting)',
            }}
          >
            待确认：{pendingForProvider[0].spec.question}
          </div>
        ) : activeRuns.length > 0 ? (
          <div
            className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-[11.5px]"
            style={{
              borderRadius: '10px',
              backgroundColor: 'var(--md-sys-color-surface-container)',
              color: 'var(--md-sys-color-on-surface-variant)',
            }}
          >
            <span className="truncate">{activeRuns[0].title}</span>
            <span className="wb-mono shrink-0 text-[10.5px]">
              {formatTokensShort(totalTokens)} · {formatCostUsd(totalCost)}
            </span>
          </div>
        ) : (
          <div
            className="text-[11.5px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            当前无进行中的会话任务
          </div>
        )}
      </div>
    </div>
  );
}
