import { useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertCircle,
  ArrowRight,
  Check,
  CheckCircle2,
  Cpu,
  Folder,
  Gauge,
  Plus,
  Sparkles,
  Zap,
} from 'lucide-react';
import {
  formatCostUsd,
  formatTokensShort,
  type ActiveDecision,
  type AnswerCardResponse,
  type DispatcherSummary,
  type ProviderCapability,
  type RunSummaryCard,
} from '@whiteboard/protocol';
import { formatRelativeTime, getClientMeta, quotaColor } from '../api/format';

export interface DispatcherViewProps {
  dispatcher: DispatcherSummary | null;
  providers: ProviderCapability[];
  reducedMotion: boolean;
  onOpenRun: (runId: string) => void;
  onOpenNewRun: () => void;
  onAnswerDecision: (
    runId: string,
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<AnswerCardResponse | null>;
}

const EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];

export function DispatcherView({
  dispatcher,
  providers,
  reducedMotion,
  onOpenRun,
  onOpenNewRun,
  onAnswerDecision,
}: DispatcherViewProps) {
  const [submittingMap, setSubmittingMap] = useState<Record<string, string>>({});
  const [stampedMap, setStampedMap] = useState<Record<string, number>>({});

  const needsDecision = dispatcher?.needsDecision ?? [];
  const runningAutonomously = dispatcher?.runningAutonomously ?? [];
  const completedToday = dispatcher?.completedToday ?? [];
  const totals = dispatcher?.totals ?? {
    activeRuns: 0,
    waitingDecisions: 0,
    completedToday: 0,
    tokensTotal: 0,
    costMicrosUsd: 0,
  };

  const handleDecisionClick = async (
    decision: ActiveDecision,
    optionId: string,
  ) => {
    if (submittingMap[decision.decisionId]) return;
    setSubmittingMap((prev) => ({ ...prev, [decision.decisionId]: optionId }));
    try {
      const res = await onAnswerDecision(decision.runId, decision.seq, [
        optionId,
      ]);
      if (res?.ok) {
        setStampedMap((prev) => ({
          ...prev,
          [decision.decisionId]: res.replyPost.seq,
        }));
      }
    } finally {
      setSubmittingMap((prev) => {
        const next = { ...prev };
        delete next[decision.decisionId];
        return next;
      });
    }
  };

  return (
    <div
      className="flex h-full flex-1 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--wb-canvas)' }}
      data-testid="dispatcher-view"
    >
      {/* Top Command Header */}
      <div
        className="shrink-0 border-b px-5 py-3.5"
        style={{
          backgroundColor: 'var(--wb-surface)',
          borderColor: 'var(--wb-border)',
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <Zap size={16} style={{ color: 'var(--wb-amber)' }} />
              <h1
                className="text-[16px] font-semibold tracking-tight"
                style={{ color: 'var(--wb-text)' }}
              >
                跨项目总调度台 · Master Dispatcher
              </h1>
            </div>
            <p
              className="mt-0.5 text-[12px]"
              style={{ color: 'var(--wb-text-secondary)' }}
            >
              聚合全部项目的待拍板决策、后台自驱需求与今日交付成果，批完即静默续跑。
            </p>
          </div>

          <div className="flex items-center gap-2.5">
            {/* Compact Global KPI Chips (aligned 1:1 with the 3 swimlane counts) */}
            <div
              className="hidden sm:flex items-center gap-3 rounded-lg border px-3 py-1.5 text-[11.5px]"
              style={{
                backgroundColor: 'var(--wb-card-subtle)',
                borderColor: 'var(--wb-border)',
              }}
            >
              <span className="wb-tnum" style={{ color: 'var(--wb-amber)' }}>
                <strong>{needsDecision.length}</strong> 待拍板
              </span>
              <span style={{ color: 'var(--wb-border-strong)' }}>|</span>
              <span className="wb-tnum" style={{ color: 'var(--wb-cobalt)' }}>
                <strong>{runningAutonomously.length}</strong> 推进中
              </span>
              <span style={{ color: 'var(--wb-border-strong)' }}>|</span>
              <span className="wb-tnum" style={{ color: 'var(--wb-emerald)' }}>
                <strong>{completedToday.length}</strong> 今日交付
              </span>
              <span style={{ color: 'var(--wb-border-strong)' }}>|</span>
              <span
                className="wb-mono"
                style={{ color: 'var(--wb-text-secondary)' }}
              >
                {formatTokensShort(totals.tokensTotal)} · ≈
                {formatCostUsd(totals.costMicrosUsd)}
              </span>
            </div>

            <button
              type="button"
              onClick={onOpenNewRun}
              className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium text-white transition-transform active:scale-[0.98]"
              style={{ backgroundColor: 'var(--wb-cobalt)' }}
            >
              <Plus size={14} strokeWidth={2.4} />
              <span>新建需求</span>
            </button>
          </div>
        </div>

        {/* Live Provider Quota Strip */}
        {providers.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            {providers.slice(0, 4).map((p) => {
              const meta = getClientMeta(p.client);
              const left = p.quota?.left ?? 100;
              return (
                <div
                  key={p.client}
                  className="flex items-center gap-2 rounded-lg border px-2.5 py-1 text-[11px]"
                  style={{
                    backgroundColor: 'var(--wb-card-subtle)',
                    borderColor: 'var(--wb-border)',
                  }}
                >
                  <span
                    className="h-2 w-2 rounded-full"
                    style={{ backgroundColor: meta.color }}
                  />
                  <span
                    className="font-medium"
                    style={{ color: 'var(--wb-text)' }}
                  >
                    {p.displayName}
                  </span>
                  <span
                    className="wb-mono text-[10.5px]"
                    style={{ color: 'var(--wb-text-muted)' }}
                  >
                    {p.client === 'codex'
                      ? `默认 ${p.defaultModel}`
                      : p.defaultModel}
                  </span>
                  {p.quota && (
                    <div className="flex items-center gap-1.5">
                      <div
                        className="h-1.5 w-12 overflow-hidden rounded-full"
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
                      <span
                        className="wb-mono text-[10.5px] font-medium"
                        style={{ color: quotaColor(left) }}
                      >
                        {left}%
                      </span>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 3-Swimlane Command Grid */}
      <div className="flex-1 overflow-y-auto p-4">
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
          {/* SWIMLANE 1: Needs Decision */}
          <section
            className="flex flex-col rounded-2xl border"
            style={{
              backgroundColor: 'var(--wb-surface)',
              borderColor:
                needsDecision.length > 0
                  ? 'var(--wb-amber-border)'
                  : 'var(--wb-border)',
            }}
            data-testid="swimlane-needs-decision"
          >
            <div
              className="flex items-center justify-between border-b px-4 py-3"
              style={{ borderColor: 'var(--wb-border)' }}
            >
              <div className="flex items-center gap-2">
                <AlertCircle size={15} style={{ color: 'var(--wb-amber)' }} />
                <h2
                  className="text-[13px] font-semibold"
                  style={{ color: 'var(--wb-text)' }}
                >
                  泳道 1 · 待你拍板
                </h2>
              </div>
              <span
                className="wb-tnum rounded-full px-2 py-0.5 text-[11px] font-semibold"
                style={{
                  backgroundColor:
                    needsDecision.length > 0
                      ? 'var(--wb-amber-soft)'
                      : 'var(--wb-hover)',
                  color:
                    needsDecision.length > 0
                      ? 'var(--wb-amber)'
                      : 'var(--wb-text-muted)',
                }}
              >
                {needsDecision.length}
              </span>
            </div>

            <div className="flex-1 space-y-3 p-3">
              {needsDecision.length === 0 ? (
                <div
                  className="flex flex-col items-center justify-center rounded-xl border border-dashed px-4 py-10 text-center"
                  style={{
                    borderColor: 'var(--wb-border)',
                    backgroundColor: 'var(--wb-card-subtle)',
                  }}
                >
                  <CheckCircle2
                    size={22}
                    style={{ color: 'var(--wb-emerald)' }}
                    className="mb-2"
                  />
                  <div
                    className="text-[12.5px] font-medium"
                    style={{ color: 'var(--wb-text)' }}
                  >
                    暂无待拍板分歧
                  </div>
                  <p
                    className="mt-1 text-[11px]"
                    style={{ color: 'var(--wb-text-muted)' }}
                  >
                    所有活跃需求均在后台静默自驱推进，遇真正分歧才会落入此处。
                  </p>
                </div>
              ) : (
                needsDecision.map((dec) => {
                  const stampedReplySeq = stampedMap[dec.decisionId];
                  const busyOption = submittingMap[dec.decisionId];
                  const clientMeta = dec.authorClient
                    ? getClientMeta(dec.authorClient)
                    : null;

                  return (
                    <motion.article
                      key={dec.decisionId}
                      layout={!reducedMotion}
                      initial={{ opacity: 0, y: 6 }}
                      animate={{ opacity: 1, y: 0 }}
                      transition={{ duration: 0.24, ease: EASE }}
                      data-testid={`dispatcher-decision-${dec.runId}-${dec.seq}`}
                      className="rounded-xl border p-3.5"
                      style={{
                        backgroundColor: 'var(--wb-elevated)',
                        borderColor: 'var(--wb-amber-border)',
                      }}
                    >
                      {/* Project & Role header */}
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span
                            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium"
                            style={{
                              backgroundColor: 'var(--wb-hover)',
                              color: 'var(--wb-text-secondary)',
                            }}
                          >
                            <Folder size={10} />
                            {dec.projectId}
                          </span>
                          <span
                            className="wb-mono rounded px-1.5 py-0.5 font-semibold"
                            style={{
                              backgroundColor: 'var(--wb-amber-soft)',
                              color: 'var(--wb-amber)',
                            }}
                          >
                            @{dec.authorRole} · #{dec.seq}
                          </span>
                          {clientMeta && (
                            <span
                              className="text-[10.5px]"
                              style={{ color: clientMeta.color }}
                            >
                              {clientMeta.shortLabel}
                            </span>
                          )}
                        </div>
                        <span
                          className="wb-mono shrink-0 text-[10.5px]"
                          style={{ color: 'var(--wb-text-muted)' }}
                        >
                          {formatRelativeTime(dec.createdAtMs)}
                        </span>
                      </div>

                      <div
                        className="mt-1.5 text-[11.5px] font-medium"
                        style={{ color: 'var(--wb-text-secondary)' }}
                      >
                        {dec.runTitle}
                      </div>

                      <h3
                        className="mt-1 text-[13px] font-semibold leading-snug"
                        style={{ color: 'var(--wb-text)' }}
                      >
                        {dec.spec.question}
                      </h3>
                      {dec.spec.whyAsking && (
                        <p
                          className="mt-1 text-[11.5px] leading-relaxed"
                          style={{ color: 'var(--wb-text-secondary)' }}
                        >
                          {dec.spec.whyAsking}
                        </p>
                      )}

                      {stampedReplySeq ? (
                        <motion.div
                          initial={{ scale: 1.24, opacity: 0 }}
                          animate={{ scale: 1, opacity: 1 }}
                          transition={{ duration: 0.2, ease: EASE }}
                          className="relative mt-3 flex items-center gap-2 rounded-lg border px-3 py-2 text-[12px] font-semibold"
                          style={{
                            backgroundColor: 'var(--wb-emerald-soft)',
                            borderColor: 'var(--wb-emerald-border)',
                            color: 'var(--wb-emerald)',
                          }}
                        >
                          <span
                            className="relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                            style={{ backgroundColor: 'var(--wb-emerald)' }}
                          >
                            {!reducedMotion && (
                              <span
                                className="wb-animate-ripple pointer-events-none absolute inset-0 rounded-full border-2"
                                style={{ borderColor: 'var(--wb-emerald)' }}
                              />
                            )}
                            <Check
                              size={12}
                              className="text-white"
                              strokeWidth={2.8}
                            />
                          </span>
                          <span>
                            ✓ 已在 #{stampedReplySeq} 拍板 · 正转入后台续跑
                          </span>
                        </motion.div>
                      ) : (
                        <div className="mt-3 space-y-1.5">
                          {dec.spec.options.map((opt) => {
                            const isRec = Boolean(opt.recommended);
                            const isBusy = busyOption === opt.id;
                            return (
                              <motion.button
                                key={opt.id}
                                type="button"
                                disabled={Boolean(busyOption)}
                                whileTap={
                                  reducedMotion ? undefined : { scale: 0.985 }
                                }
                                transition={{ duration: 0.07 }}
                                onClick={() =>
                                  void handleDecisionClick(dec, opt.id)
                                }
                                className="group relative flex w-full items-start justify-between gap-2 overflow-hidden rounded-lg border px-2.5 py-2 text-left transition-colors disabled:opacity-60"
                                style={{
                                  backgroundColor: isRec
                                    ? 'var(--wb-emerald-soft)'
                                    : 'var(--wb-card-subtle)',
                                  borderColor: isRec
                                    ? 'var(--wb-emerald-border)'
                                    : 'var(--wb-border)',
                                }}
                              >
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      className="text-[12px] font-semibold"
                                      style={{ color: 'var(--wb-text)' }}
                                    >
                                      {opt.label}
                                    </span>
                                    {isRec && (
                                      <span
                                        className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[9.5px] font-semibold"
                                        style={{
                                          backgroundColor:
                                            'var(--wb-emerald-soft)',
                                          color: 'var(--wb-emerald)',
                                        }}
                                      >
                                        <Sparkles size={9} />
                                        推荐
                                      </span>
                                    )}
                                  </div>
                                  {opt.description && (
                                    <div
                                      className="mt-0.5 text-[11px]"
                                      style={{
                                        color: 'var(--wb-text-secondary)',
                                      }}
                                    >
                                      {opt.description}
                                    </div>
                                  )}
                                </div>
                                <span
                                  className="shrink-0 rounded-md px-2 py-1 text-[10.5px] font-semibold"
                                  style={{
                                    backgroundColor: isRec
                                      ? 'var(--wb-emerald)'
                                      : 'var(--wb-hover)',
                                    color: isRec
                                      ? '#FFFFFF'
                                      : 'var(--wb-text-secondary)',
                                  }}
                                >
                                  {isBusy ? '提交…' : '拍板'}
                                </span>
                              </motion.button>
                            );
                          })}
                        </div>
                      )}

                      <div className="mt-2.5 flex justify-end">
                        <button
                          type="button"
                          onClick={() => onOpenRun(dec.runId)}
                          className="inline-flex items-center gap-1 text-[11px] font-medium transition-opacity hover:opacity-100 opacity-80"
                          style={{ color: 'var(--wb-cobalt)' }}
                        >
                          <span>进入该需求看板与群聊</span>
                          <ArrowRight size={11} />
                        </button>
                      </div>
                    </motion.article>
                  );
                })
              )}
            </div>
          </section>

          {/* SWIMLANE 2: Running Autonomously */}
          <section
            className="flex flex-col rounded-2xl border"
            style={{
              backgroundColor: 'var(--wb-surface)',
              borderColor: 'var(--wb-border)',
            }}
            data-testid="swimlane-running"
          >
            <div
              className="flex items-center justify-between border-b px-4 py-3"
              style={{ borderColor: 'var(--wb-border)' }}
            >
              <div className="flex items-center gap-2">
                <Cpu size={15} style={{ color: 'var(--wb-cobalt)' }} />
                <h2
                  className="text-[13px] font-semibold"
                  style={{ color: 'var(--wb-text)' }}
                >
                  泳道 2 · 后台自驱推进中
                </h2>
              </div>
              <span
                className="wb-tnum rounded-full px-2 py-0.5 text-[11px] font-semibold"
                style={{
                  backgroundColor: 'var(--wb-cobalt-soft)',
                  color: 'var(--wb-cobalt)',
                }}
              >
                {runningAutonomously.length}
              </span>
            </div>

            <div className="flex-1 space-y-3 p-3">
              {runningAutonomously.length === 0 ? (
                <div
                  className="rounded-xl border border-dashed px-4 py-10 text-center text-[12px]"
                  style={{
                    borderColor: 'var(--wb-border)',
                    color: 'var(--wb-text-muted)',
                  }}
                >
                  当前没有运行中的需求，点击右上角「新建需求」发起一个协作工作流。
                </div>
              ) : (
                runningAutonomously.map((run) => (
                  <RunningRunCard
                    key={run.runId}
                    run={run}
                    onOpen={() => onOpenRun(run.runId)}
                  />
                ))
              )}
            </div>
          </section>

          {/* SWIMLANE 3: Completed Today */}
          <section
            className="flex flex-col rounded-2xl border"
            style={{
              backgroundColor: 'var(--wb-surface)',
              borderColor: 'var(--wb-border)',
            }}
            data-testid="swimlane-completed"
          >
            <div
              className="flex items-center justify-between border-b px-4 py-3"
              style={{ borderColor: 'var(--wb-border)' }}
            >
              <div className="flex items-center gap-2">
                <CheckCircle2 size={15} style={{ color: 'var(--wb-emerald)' }} />
                <h2
                  className="text-[13px] font-semibold"
                  style={{ color: 'var(--wb-text)' }}
                >
                  泳道 3 · 今日已交付
                </h2>
              </div>
              <span
                className="wb-tnum rounded-full px-2 py-0.5 text-[11px] font-semibold"
                style={{
                  backgroundColor: 'var(--wb-emerald-soft)',
                  color: 'var(--wb-emerald)',
                }}
              >
                {completedToday.length}
              </span>
            </div>

            <div className="flex-1 space-y-3 p-3">
              {completedToday.length === 0 ? (
                <div
                  className="rounded-xl border border-dashed px-4 py-10 text-center text-[12px]"
                  style={{
                    borderColor: 'var(--wb-border)',
                    color: 'var(--wb-text-muted)',
                  }}
                >
                  今日尚无完成交付的需求。
                </div>
              ) : (
                completedToday.map((run) => (
                  <button
                    key={run.runId}
                    type="button"
                    onClick={() => onOpenRun(run.runId)}
                    className="w-full rounded-xl border p-3.5 text-left transition-colors"
                    style={{
                      backgroundColor: 'var(--wb-elevated)',
                      borderColor: 'var(--wb-border)',
                    }}
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px]">
                      <span
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium"
                        style={{
                          backgroundColor: 'var(--wb-hover)',
                          color: 'var(--wb-text-secondary)',
                        }}
                      >
                        <Folder size={10} />
                        {run.projectId}
                      </span>
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
                        style={{
                          backgroundColor: 'var(--wb-emerald-soft)',
                          color: 'var(--wb-emerald)',
                        }}
                      >
                        <Check size={10} strokeWidth={2.8} />
                        已交付 · {formatRelativeTime(run.updatedAtMs)}
                      </span>
                    </div>

                    <div
                      className="mt-2 text-[13px] font-semibold"
                      style={{ color: 'var(--wb-text)' }}
                    >
                      {run.title}
                    </div>

                    {run.summaryNote && (
                      <p
                        className="mt-1 line-clamp-2 text-[11.5px] leading-relaxed"
                        style={{ color: 'var(--wb-text-secondary)' }}
                      >
                        {run.summaryNote}
                      </p>
                    )}

                    <div
                      className="mt-3 flex items-center justify-between border-t pt-2 text-[11px]"
                      style={{ borderColor: 'var(--wb-border)' }}
                    >
                      <span
                        className="wb-mono"
                        style={{ color: 'var(--wb-text-muted)' }}
                      >
                        {run.stageCount}/{run.stageCount} 阶段通过 ·{' '}
                        {formatTokensShort(run.tokensTotal)} · ≈
                        {formatCostUsd(run.costMicrosUsd)}
                      </span>
                      <span
                        className="inline-flex items-center gap-0.5 font-medium"
                        style={{ color: 'var(--wb-emerald)' }}
                      >
                        回看审计
                        <ArrowRight size={11} />
                      </span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function RunningRunCard({
  run,
  onOpen,
}: {
  run: RunSummaryCard;
  onOpen: () => void;
}) {
  const stagePct =
    run.stageCount > 0
      ? Math.min(100, Math.round((Math.max(1, run.stageIndex) / run.stageCount) * 100))
      : 0;
  const wakePct =
    run.maxAutonomousTurns > 0
      ? Math.min(
          100,
          Math.round(
            (run.autonomousWakesSinceUser / run.maxAutonomousTurns) * 100,
          ),
        )
      : 0;

  return (
    <button
      type="button"
      onClick={onOpen}
      className="w-full rounded-xl border p-3.5 text-left transition-colors"
      style={{
        backgroundColor: 'var(--wb-elevated)',
        borderColor: 'var(--wb-border)',
      }}
    >
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-1.5">
          <span
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium"
            style={{
              backgroundColor: 'var(--wb-hover)',
              color: 'var(--wb-text-secondary)',
            }}
          >
            <Folder size={10} />
            {run.projectId}
          </span>
          <span
            className="rounded px-1.5 py-0.5 text-[10.5px]"
            style={{
              backgroundColor: 'var(--wb-cobalt-soft)',
              color: 'var(--wb-cobalt)',
            }}
          >
            {run.presetName}
          </span>
        </div>
        <span
          className="wb-mono text-[10.5px]"
          style={{ color: 'var(--wb-text-muted)' }}
        >
          {formatRelativeTime(run.updatedAtMs)}
        </span>
      </div>

      <div
        className="mt-2 text-[13px] font-semibold"
        style={{ color: 'var(--wb-text)' }}
      >
        {run.title}
      </div>

      {/* Stage progress */}
      <div className="mt-2.5">
        <div className="flex items-center justify-between text-[11px]">
          <span style={{ color: 'var(--wb-text-secondary)' }}>
            阶段 {run.stageIndex}/{run.stageCount} ·{' '}
            {run.currentStageTitle ?? '执行中'}
          </span>
          <span
            className="wb-mono"
            style={{ color: 'var(--wb-text-muted)' }}
          >
            {stagePct}%
          </span>
        </div>
        <div
          className="mt-1 h-1.5 w-full overflow-hidden rounded-full"
          style={{ backgroundColor: 'var(--wb-hover)' }}
        >
          <div
            className="h-full rounded-full"
            style={{
              width: `${stagePct}%`,
              backgroundColor: 'var(--wb-cobalt)',
            }}
          />
        </div>
      </div>

      {/* Active & Completed Roles */}
      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {run.activeRoleIds.map((roleId) => (
          <span
            key={`active-${roleId}`}
            className="wb-mono inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] font-medium"
            style={{
              backgroundColor: 'var(--wb-cobalt-soft)',
              borderColor: 'var(--wb-cobalt-border)',
              color: 'var(--wb-cobalt)',
            }}
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: 'var(--wb-cobalt)' }}
            />
            @{roleId}
          </span>
        ))}
        {run.completedRoleIds.map((roleId) => (
          <span
            key={`done-${roleId}`}
            className="wb-mono inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px]"
            style={{
              backgroundColor: 'var(--wb-emerald-soft)',
              borderColor: 'var(--wb-emerald-border)',
              color: 'var(--wb-emerald)',
            }}
          >
            <Check size={9} strokeWidth={2.8} />
            @{roleId}
          </span>
        ))}
      </div>

      {/* Wake Budget + Cost Footer */}
      <div
        className="mt-3 flex items-center justify-between border-t pt-2 text-[11px]"
        style={{ borderColor: 'var(--wb-border)' }}
      >
        <div className="flex items-center gap-1.5">
          <Gauge size={12} style={{ color: 'var(--wb-text-muted)' }} />
          <span
            className="wb-mono text-[10.5px]"
            style={{ color: 'var(--wb-text-secondary)' }}
          >
            自驱预算 {run.autonomousWakesSinceUser}/{run.maxAutonomousTurns}
          </span>
          <div
            className="h-1 w-10 overflow-hidden rounded-full"
            style={{ backgroundColor: 'var(--wb-hover)' }}
          >
            <div
              className="h-full rounded-full"
              style={{
                width: `${wakePct}%`,
                backgroundColor:
                  wakePct >= 80 ? 'var(--wb-amber)' : 'var(--wb-emerald)',
              }}
            />
          </div>
        </div>
        <span
          className="wb-mono text-[10.5px]"
          style={{ color: 'var(--wb-text-muted)' }}
        >
          {formatTokensShort(run.tokensTotal)} · ≈
          {formatCostUsd(run.costMicrosUsd)}
        </span>
      </div>
    </button>
  );
}
