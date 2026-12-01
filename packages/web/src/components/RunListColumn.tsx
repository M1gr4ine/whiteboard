import { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  PauseCircle,
  Plus,
  Sparkles,
} from 'lucide-react';
import {
  formatCostUsd,
  formatTokensShort,
  type RunSummaryCard,
} from '@whiteboard/protocol';
import { formatRelativeTime } from '../api/format';

export type RunStatusFilter = 'all' | 'running' | 'waiting_decision' | 'completed';

export interface RunListColumnProps {
  projectId: string | null;
  projectLabel: string;
  runs: RunSummaryCard[];
  selectedRunId: string | null;
  onSelectRun: (runId: string) => void;
  onOpenNewRun: (projectId?: string) => void;
}

const FILTER_OPTIONS: Array<{ id: RunStatusFilter; label: string }> = [
  { id: 'all', label: '全部' },
  { id: 'running', label: '进行中' },
  { id: 'waiting_decision', label: '待拍板' },
  { id: 'completed', label: '已交付' },
];

export function RunListColumn({
  projectId,
  projectLabel,
  runs,
  selectedRunId,
  onSelectRun,
  onOpenNewRun,
}: RunListColumnProps) {
  const [filter, setFilter] = useState<RunStatusFilter>('all');

  const scopedRuns = useMemo(() => {
    const byProject = projectId
      ? runs.filter((r) => r.projectId === projectId)
      : runs;
    if (filter === 'all') return byProject;
    return byProject.filter((r) => r.status === filter);
  }, [runs, projectId, filter]);

  const counts = useMemo(() => {
    const byProject = projectId
      ? runs.filter((r) => r.projectId === projectId)
      : runs;
    return {
      all: byProject.length,
      running: byProject.filter((r) => r.status === 'running').length,
      waiting_decision: byProject.filter((r) => r.status === 'waiting_decision')
        .length,
      completed: byProject.filter((r) => r.status === 'completed').length,
    };
  }, [runs, projectId]);

  return (
    <section
      className="flex h-full w-[274px] shrink-0 flex-col border-r"
      style={{
        backgroundColor: 'var(--wb-surface)',
        borderColor: 'var(--wb-border)',
      }}
      aria-label="需求会话串列表"
    >
      {/* Header + New Run button */}
      <div
        className="border-b px-3 py-3"
        style={{ borderColor: 'var(--wb-border)' }}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="min-w-0">
            <div
              className="text-[10.5px] font-medium uppercase tracking-wider"
              style={{ color: 'var(--wb-text-muted)' }}
            >
              需求会话串
            </div>
            <h2
              className="truncate text-[13.5px] font-semibold"
              style={{ color: 'var(--wb-text)' }}
            >
              {projectLabel}
            </h2>
          </div>

          <button
            type="button"
            data-testid="new-run-button"
            onClick={() => onOpenNewRun(projectId ?? undefined)}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-white transition-transform active:scale-[0.98]"
            style={{
              backgroundColor: 'var(--wb-cobalt)',
            }}
          >
            <Plus size={13} strokeWidth={2.4} />
            <span>新建需求</span>
          </button>
        </div>

        {/* Status Filter Pills */}
        <div className="mt-2.5 grid grid-cols-4 gap-1">
          {FILTER_OPTIONS.map((opt) => {
            const active = filter === opt.id;
            const count = counts[opt.id];
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setFilter(opt.id)}
                className="flex items-center justify-center gap-1 rounded-md px-1.5 py-1 text-[11px] font-medium transition-colors"
                style={{
                  backgroundColor: active
                    ? 'var(--wb-active)'
                    : 'transparent',
                  color: active
                    ? 'var(--wb-text)'
                    : 'var(--wb-text-muted)',
                  border: active
                    ? '1px solid var(--wb-border-strong)'
                    : '1px solid transparent',
                }}
              >
                <span>{opt.label}</span>
                {count > 0 && (
                  <span
                    className="wb-tnum text-[10px]"
                    style={{
                      color:
                        opt.id === 'waiting_decision' && count > 0
                          ? 'var(--wb-amber)'
                          : 'var(--wb-text-muted)',
                    }}
                  >
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Run Cards */}
      <div className="flex-1 overflow-y-auto p-2 space-y-1.5">
        {scopedRuns.length === 0 ? (
          <div
            className="mt-6 flex flex-col items-center rounded-xl border border-dashed px-4 py-7 text-center"
            style={{
              borderColor: 'var(--wb-border-strong)',
              backgroundColor: 'var(--wb-card-subtle)',
            }}
          >
            <Sparkles
              size={18}
              style={{ color: 'var(--wb-text-muted)' }}
              className="mb-2"
            />
            <div
              className="text-[12.5px] font-medium"
              style={{ color: 'var(--wb-text-secondary)' }}
            >
              当前筛选下暂无需求
            </div>
            <p
              className="mt-1 text-[11px] leading-relaxed"
              style={{ color: 'var(--wb-text-muted)' }}
            >
              普通单聊不会自动进入白板。点击上方按钮按需开启一个协作需求串。
            </p>
            <button
              type="button"
              onClick={() => onOpenNewRun(projectId ?? undefined)}
              className="mt-3 rounded-lg border px-3 py-1 text-[11.5px] font-medium transition-colors"
              style={{
                borderColor: 'var(--wb-cobalt-border)',
                backgroundColor: 'var(--wb-cobalt-soft)',
                color: 'var(--wb-cobalt)',
              }}
            >
              + 发起新需求
            </button>
          </div>
        ) : (
          scopedRuns.map((run) => {
            const isSelected = run.runId === selectedRunId;
            const stagePct =
              run.stageCount > 0
                ? Math.min(
                    100,
                    Math.round(
                      ((run.status === 'completed'
                        ? run.stageCount
                        : Math.max(1, run.stageIndex)) /
                        run.stageCount) *
                        100,
                    ),
                  )
                : 0;

            return (
              <button
                key={run.runId}
                type="button"
                data-testid={`run-card-${run.runId}`}
                onClick={() => onSelectRun(run.runId)}
                className="group relative w-full rounded-xl border p-2.5 text-left transition-colors"
                style={{
                  backgroundColor: isSelected
                    ? 'var(--wb-elevated)'
                    : 'var(--wb-card-subtle)',
                  borderColor: isSelected
                    ? 'var(--wb-cobalt-border)'
                    : 'var(--wb-border)',
                }}
              >
                {isSelected && (
                  <span
                    className="absolute left-0 top-2.5 bottom-2.5 w-[2.5px] rounded-r-full"
                    style={{ backgroundColor: 'var(--wb-cobalt)' }}
                  />
                )}

                {/* Row 1: Status indicator + Title + Relative time */}
                <div className="flex items-start justify-between gap-2">
                  <div className="flex items-start gap-2 min-w-0">
                    <span className="mt-1 shrink-0">
                      {run.status === 'running' && (
                        <span className="relative flex h-2.5 w-2.5 items-center justify-center">
                          <span
                            className="wb-animate-pulse-ring absolute inset-0 rounded-full"
                            style={{ backgroundColor: 'var(--wb-cobalt)' }}
                          />
                          <span
                            className="relative h-2 w-2 rounded-full"
                            style={{ backgroundColor: 'var(--wb-cobalt)' }}
                          />
                        </span>
                      )}
                      {run.status === 'waiting_decision' && (
                        <AlertCircle
                          size={13}
                          style={{ color: 'var(--wb-amber)' }}
                        />
                      )}
                      {run.status === 'completed' && (
                        <CheckCircle2
                          size={13}
                          style={{ color: 'var(--wb-emerald)' }}
                        />
                      )}
                      {(run.status === 'paused' || run.status === 'archived') && (
                        <PauseCircle
                          size={13}
                          style={{ color: 'var(--wb-text-muted)' }}
                        />
                      )}
                    </span>
                    <span
                      className="line-clamp-2 text-[12.5px] font-semibold leading-snug"
                      style={{ color: 'var(--wb-text)' }}
                    >
                      {run.title}
                    </span>
                  </div>
                  <span
                    className="wb-mono shrink-0 text-[10.5px]"
                    style={{ color: 'var(--wb-text-muted)' }}
                  >
                    {formatRelativeTime(run.updatedAtMs)}
                  </span>
                </div>

                {/* Row 2: Stage progress */}
                <div className="mt-2 flex items-center justify-between text-[11px]">
                  <span
                    className="truncate"
                    style={{ color: 'var(--wb-text-secondary)' }}
                  >
                    {run.status === 'completed'
                      ? '已交付'
                      : `${run.stageIndex}/${run.stageCount} ${run.currentStageTitle ?? '推进中'}`}
                  </span>
                  <span
                    className="wb-mono shrink-0 text-[10.5px]"
                    style={{ color: 'var(--wb-text-muted)' }}
                  >
                    {formatTokensShort(run.tokensTotal)} · ≈
                    {formatCostUsd(run.costMicrosUsd)}
                  </span>
                </div>

                {/* Slim progress bar */}
                <div
                  className="mt-1.5 h-1 w-full overflow-hidden rounded-full"
                  style={{ backgroundColor: 'var(--wb-hover)' }}
                >
                  <div
                    className="h-full rounded-full transition-transform duration-300"
                    style={{
                      width: `${stagePct}%`,
                      backgroundColor:
                        run.status === 'completed'
                          ? 'var(--wb-emerald)'
                          : run.status === 'waiting_decision'
                            ? 'var(--wb-amber)'
                            : 'var(--wb-cobalt)',
                    }}
                  />
                </div>

                {/* Row 3: Pending Decision Badge OR Active Roles */}
                {run.pendingDecisionSeq !== null ? (
                  <div
                    className="mt-2 flex items-center justify-between gap-1.5 rounded-md border px-2 py-1 text-[10.5px] font-medium"
                    style={{
                      backgroundColor: 'var(--wb-amber-soft)',
                      borderColor: 'var(--wb-amber-border)',
                      color: 'var(--wb-amber)',
                    }}
                  >
                    <span className="truncate">
                      待拍板 #{run.pendingDecisionSeq} · @
                      {run.pendingDecisionRole ?? 'architect'}
                    </span>
                    <span className="shrink-0 text-[10px]">拍板 →</span>
                  </div>
                ) : run.activeRoleIds.length > 0 ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1">
                    {run.activeRoleIds.slice(0, 3).map((roleId) => (
                      <span
                        key={roleId}
                        className="wb-mono rounded px-1.5 py-0.5 text-[10px]"
                        style={{
                          backgroundColor: 'var(--wb-hover)',
                          color: 'var(--wb-text-secondary)',
                        }}
                      >
                        @{roleId}
                      </span>
                    ))}
                  </div>
                ) : null}
              </button>
            );
          })
        )}
      </div>
    </section>
  );
}
