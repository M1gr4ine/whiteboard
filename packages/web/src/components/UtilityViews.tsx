import {
  ArrowRight,
  BarChart3,
  Folder,
  Layers,
  Lock,
  ShieldCheck,
} from 'lucide-react';
import {
  formatCostUsd,
  formatTokensShort,
  type DispatcherSummary,
  type ProviderCapability,
  type RunSummaryCard,
  type StandaloneSessionInfo,
} from '@whiteboard/protocol';
import { formatRelativeTime, getClientMeta, quotaColor } from '../api/format';

export interface UsageViewProps {
  dispatcher: DispatcherSummary | null;
  providers: ProviderCapability[];
}

export function UsageView({ dispatcher, providers }: UsageViewProps) {
  const totals = dispatcher?.totals ?? {
    activeRuns: 0,
    waitingDecisions: 0,
    completedToday: 0,
    tokensTotal: 0,
    costMicrosUsd: 0,
  };
  const rollups = dispatcher?.projectRollups ?? [];

  return (
    <div
      className="flex h-full flex-1 flex-col overflow-y-auto p-5 space-y-6"
      style={{ backgroundColor: 'var(--wb-canvas)' }}
      data-testid="usage-view"
    >
      <div>
        <div className="flex items-center gap-2">
          <BarChart3 size={16} style={{ color: 'var(--wb-emerald)' }} />
          <h1
            className="text-[16px] font-semibold"
            style={{ color: 'var(--wb-text)' }}
          >
            配额与用量总览 (Usage & Quota)
          </h1>
        </div>
        <p
          className="mt-0.5 text-[12px]"
          style={{ color: 'var(--wb-text-secondary)' }}
        >
          跨客户端实时窗口余量与按项目归集的 Token / 成本账本（余量低于 20% 时后台自动触发配额退避）。
        </p>
      </div>

      {/* Top KPI Cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <KpiCard
          label="协作总 Token"
          value={formatTokensShort(totals.tokensTotal)}
          sub="按需求看板实时归集"
          accent="var(--wb-cobalt)"
        />
        <KpiCard
          label="预估总开销"
          value={formatCostUsd(totals.costMicrosUsd)}
          sub="跨客户端汇总成本"
          accent="var(--wb-emerald)"
        />
        <KpiCard
          label="推进中需求"
          value={String(totals.activeRuns)}
          sub={`${totals.waitingDecisions} 项等待拍板`}
          accent="var(--wb-amber)"
        />
        <KpiCard
          label="今日已交付"
          value={String(totals.completedToday)}
          sub="全部保留群聊与决策审计"
          accent="var(--wb-emerald)"
        />
      </div>

      {/* Live Provider Quota Grid */}
      <section className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {providers.map((p) => {
          const meta = getClientMeta(p.client);
          const left = p.quota?.left ?? 100;
          return (
            <div
              key={p.client}
              className="rounded-2xl border p-4"
              style={{
                backgroundColor: 'var(--wb-surface)',
                borderColor: 'var(--wb-border)',
              }}
            >
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2">
                  <span
                    className="flex h-7 w-7 items-center justify-center rounded-lg text-[11.5px] font-bold"
                    style={{
                      backgroundColor: meta.softBg,
                      color: meta.color,
                      border: `1px solid ${meta.borderColor}`,
                    }}
                  >
                    {meta.monogram}
                  </span>
                  <div>
                    <div
                      className="text-[13px] font-semibold"
                      style={{ color: 'var(--wb-text)' }}
                    >
                      {p.displayName}
                    </div>
                    <div
                      className="wb-mono text-[10.5px]"
                      style={{ color: 'var(--wb-text-muted)' }}
                    >
                      {p.quota
                        ? `${p.quota.windowLabel ?? '配额窗口'} · ${p.quota.resetsAt} 重置`
                        : '本地无限额通道'}
                    </div>
                  </div>
                </div>
                {p.quota && (
                  <span
                    className="wb-mono text-[15px] font-bold"
                    style={{ color: quotaColor(left) }}
                  >
                    {left}%
                  </span>
                )}
              </div>

              {p.quota && (
                <div
                  className="mt-3 h-2 w-full overflow-hidden rounded-full"
                  style={{ backgroundColor: 'var(--wb-hover)' }}
                >
                  <div
                    className="h-full rounded-full"
                    style={{
                      width: `${left}%`,
                      backgroundColor: quotaColor(left),
                    }}
                  />
                </div>
              )}

              <div className="mt-3 space-y-1.5">
                {p.models.map((m) => (
                  <div
                    key={m.id}
                    className="flex items-center justify-between rounded-lg px-2 py-1 text-[11px]"
                    style={{ backgroundColor: 'var(--wb-card-subtle)' }}
                  >
                    <span
                      className="truncate font-medium"
                      style={{ color: 'var(--wb-text-secondary)' }}
                    >
                      {m.label}
                    </span>
                    <span
                      className="wb-mono shrink-0 text-[10.5px]"
                      style={{
                        color: m.quota
                          ? quotaColor(m.quota.left)
                          : 'var(--wb-text-muted)',
                      }}
                    >
                      {m.quota ? `${m.quota.left}%` : '可用'}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          );
        })}
      </section>

      {/* Per-Project Cost Ledger */}
      <section
        className="rounded-2xl border overflow-hidden"
        style={{
          backgroundColor: 'var(--wb-surface)',
          borderColor: 'var(--wb-border)',
        }}
      >
        <div
          className="border-b px-4 py-3 text-[13px] font-semibold"
          style={{
            borderColor: 'var(--wb-border)',
            color: 'var(--wb-text)',
          }}
        >
          按项目成本与 Token 归集
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[12px]">
            <thead>
              <tr
                className="border-b text-[11px]"
                style={{
                  borderColor: 'var(--wb-border)',
                  color: 'var(--wb-text-muted)',
                }}
              >
                <th className="px-4 py-2.5 font-medium">项目</th>
                <th className="px-4 py-2.5 font-medium">活跃需求</th>
                <th className="px-4 py-2.5 font-medium">待拍板</th>
                <th className="px-4 py-2.5 font-medium">已交付</th>
                <th className="px-4 py-2.5 font-medium">累计 Token</th>
                <th className="px-4 py-2.5 font-medium">估算费用</th>
              </tr>
            </thead>
            <tbody className="divide-y" style={{ borderColor: 'var(--wb-border)' }}>
              {rollups.map((r) => (
                <tr key={r.projectId} style={{ borderColor: 'var(--wb-border)' }}>
                  <td className="px-4 py-2.5">
                    <div
                      className="flex items-center gap-2 font-semibold"
                      style={{ color: 'var(--wb-text)' }}
                    >
                      <Folder size={13} style={{ color: 'var(--wb-cobalt)' }} />
                      <span>{r.name}</span>
                    </div>
                    <div
                      className="wb-mono text-[10.5px]"
                      style={{ color: 'var(--wb-text-muted)' }}
                    >
                      {r.workspaceCwd}
                    </div>
                  </td>
                  <td className="wb-mono px-4 py-2.5">{r.activeRunCount}</td>
                  <td
                    className="wb-mono px-4 py-2.5"
                    style={{
                      color:
                        r.waitingDecisionCount > 0
                          ? 'var(--wb-amber)'
                          : 'var(--wb-text-muted)',
                    }}
                  >
                    {r.waitingDecisionCount}
                  </td>
                  <td
                    className="wb-mono px-4 py-2.5"
                    style={{ color: 'var(--wb-emerald)' }}
                  >
                    {r.completedRunCount}
                  </td>
                  <td className="wb-mono px-4 py-2.5">
                    {formatTokensShort(r.tokensTotal)}
                  </td>
                  <td className="wb-mono px-4 py-2.5 font-semibold">
                    {formatCostUsd(r.costMicrosUsd)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

export interface SessionsViewProps {
  standaloneSessions: StandaloneSessionInfo[];
  runs: RunSummaryCard[];
  onOpenRun: (runId: string) => void;
}

export function SessionsView({
  standaloneSessions,
  runs,
  onOpenRun,
}: SessionsViewProps) {
  return (
    <div
      className="flex h-full flex-1 flex-col overflow-y-auto p-5 space-y-6"
      style={{ backgroundColor: 'var(--wb-canvas)' }}
      data-testid="sessions-view"
    >
      <div>
        <div className="flex items-center gap-2">
          <Layers size={16} style={{ color: 'var(--wb-cobalt)' }} />
          <h1
            className="text-[16px] font-semibold"
            style={{ color: 'var(--wb-text)' }}
          >
            本机全部会话 (Sessions · 严格按需隔离)
          </h1>
        </div>
        <p
          className="mt-0.5 text-[12px]"
          style={{ color: 'var(--wb-text-secondary)' }}
        >
          核心铁律：普通日常单聊会话永远不会自动加入任何需求看板、不会被拦截钩子、也不会收到未经请求的消息。
        </p>
      </div>

      {/* Isolation Banner */}
      <div
        className="flex items-start gap-3 rounded-2xl border p-4"
        style={{
          backgroundColor: 'var(--wb-emerald-soft)',
          borderColor: 'var(--wb-emerald-border)',
        }}
      >
        <ShieldCheck
          size={18}
          className="mt-0.5 shrink-0"
          style={{ color: 'var(--wb-emerald)' }}
        />
        <div>
          <div
            className="text-[13px] font-semibold"
            style={{ color: 'var(--wb-emerald)' }}
          >
            Strict Opt-In Isolation 已启用
          </div>
          <p
            className="mt-0.5 text-[12px] leading-relaxed"
            style={{ color: 'var(--wb-text-secondary)' }}
          >
            下方「独立日常会话」与看板数据库 (`whiteboard.sqlite`) 物理零耦合；只有通过 `board_start_run` 或「+ 新建需求」显式编组的工作流成员才会进入对应需求的任务看板。
          </p>
        </div>
      </div>

      {/* Standalone Isolated Sessions */}
      <section
        className="rounded-2xl border overflow-hidden"
        style={{
          backgroundColor: 'var(--wb-surface)',
          borderColor: 'var(--wb-border)',
        }}
      >
        <div
          className="flex items-center justify-between border-b px-4 py-3"
          style={{ borderColor: 'var(--wb-border)' }}
        >
          <span
            className="text-[13px] font-semibold"
            style={{ color: 'var(--wb-text)' }}
          >
            本机独立日常会话 ({standaloneSessions.length})
          </span>
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
            style={{
              backgroundColor: 'var(--wb-emerald-soft)',
              color: 'var(--wb-emerald)',
            }}
          >
            <Lock size={10} />
            零看板干扰
          </span>
        </div>

        <div className="divide-y" style={{ borderColor: 'var(--wb-border)' }}>
          {standaloneSessions.map((sess) => {
            const meta = getClientMeta(sess.client);
            return (
              <div
                key={sess.participantKey}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
                style={{ borderColor: 'var(--wb-border)' }}
              >
                <div className="flex items-center gap-3 min-w-0">
                  <span
                    className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[12px] font-bold"
                    style={{
                      backgroundColor: meta.softBg,
                      color: meta.color,
                      border: `1px solid ${meta.borderColor}`,
                    }}
                  >
                    {meta.monogram}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span
                        className="wb-mono text-[12.5px] font-semibold"
                        style={{ color: 'var(--wb-text)' }}
                      >
                        {sess.participantKey}
                      </span>
                      <span
                        className="rounded px-1.5 py-0.5 text-[10.5px]"
                        style={{
                          backgroundColor: 'var(--wb-hover)',
                          color: 'var(--wb-text-secondary)',
                        }}
                      >
                        {sess.model}
                      </span>
                    </div>
                    <div
                      className="wb-mono mt-0.5 truncate text-[11px]"
                      style={{ color: 'var(--wb-text-muted)' }}
                    >
                      {sess.projectName} · {sess.workspaceCwd}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-3 text-[11.5px]">
                  <span
                    className="wb-mono"
                    style={{ color: 'var(--wb-text-muted)' }}
                  >
                    {formatTokensShort(sess.tokensTotal)} · ≈
                    {formatCostUsd(sess.costMicrosUsd)}
                  </span>
                  <span
                    className="rounded-md border px-2 py-0.5 text-[10.5px] font-medium"
                    style={{
                      backgroundColor: 'var(--wb-emerald-soft)',
                      borderColor: 'var(--wb-emerald-border)',
                      color: 'var(--wb-emerald)',
                    }}
                  >
                    严格隔离 · 不进看板
                  </span>
                  <span
                    className="wb-mono text-[10.5px]"
                    style={{ color: 'var(--wb-text-muted)' }}
                  >
                    {formatRelativeTime(sess.lastActiveAtMs)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Enrolled Workflow Runs */}
      <section
        className="rounded-2xl border overflow-hidden"
        style={{
          backgroundColor: 'var(--wb-surface)',
          borderColor: 'var(--wb-border)',
        }}
      >
        <div
          className="border-b px-4 py-3 text-[13px] font-semibold"
          style={{ borderColor: 'var(--wb-border)', color: 'var(--wb-text)' }}
        >
          已显式编入需求看板的协作会话串 ({runs.length})
        </div>
        <div className="divide-y" style={{ borderColor: 'var(--wb-border)' }}>
          {runs.map((run) => (
            <div
              key={run.runId}
              className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              style={{ borderColor: 'var(--wb-border)' }}
            >
              <div className="min-w-0">
                <div
                  className="text-[12.5px] font-semibold"
                  style={{ color: 'var(--wb-text)' }}
                >
                  {run.title}
                </div>
                <div
                  className="wb-mono mt-0.5 text-[11px]"
                  style={{ color: 'var(--wb-text-muted)' }}
                >
                  {run.projectId} · {run.runId} · {run.presetName}
                </div>
              </div>
              <button
                type="button"
                onClick={() => onOpenRun(run.runId)}
                className="inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11.5px] font-medium"
                style={{
                  borderColor: 'var(--wb-cobalt-border)',
                  backgroundColor: 'var(--wb-cobalt-soft)',
                  color: 'var(--wb-cobalt)',
                }}
              >
                <span>打开需求看板</span>
                <ArrowRight size={12} />
              </button>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

function KpiCard({
  label,
  value,
  sub,
  accent,
}: {
  label: string;
  value: string;
  sub: string;
  accent: string;
}) {
  return (
    <div
      className="rounded-2xl border p-4"
      style={{
        backgroundColor: 'var(--wb-surface)',
        borderColor: 'var(--wb-border)',
      }}
    >
      <div
        className="text-[11.5px] font-medium"
        style={{ color: 'var(--wb-text-muted)' }}
      >
        {label}
      </div>
      <div
        className="wb-mono mt-1.5 text-[24px] font-bold tracking-tight"
        style={{ color: accent }}
      >
        {value}
      </div>
      <div
        className="mt-1 text-[11px]"
        style={{ color: 'var(--wb-text-secondary)' }}
      >
        {sub}
      </div>
    </div>
  );
}
