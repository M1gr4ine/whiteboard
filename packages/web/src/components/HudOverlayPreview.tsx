import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Sparkles,
  VolumeX,
} from 'lucide-react';
import type {
  AnswerCardResponse,
  ClientKind,
  StandingApprovalCard,
} from '@whiteboard/protocol';
import { getClientMeta } from '../api/format';
import type {
  DecisionRequestedDeltaEvent,
  FlightDeltaEvent,
} from '../api/useWhiteboard';

export interface HudOverlayPreviewProps {
  standingApprovals: StandingApprovalCard[];
  activeRunsCount: number;
  quietSessionsCount: number;
  activeClients: ClientKind[];
  lastFlightEvent: FlightDeltaEvent | null;
  lastDecisionRequested?: DecisionRequestedDeltaEvent | null;
  resetNonce?: number;
  activeNavKind?: string;
  reducedMotion: boolean;
  bootstrapped?: boolean;
  onAnswerDecision: (
    runId: string,
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<AnswerCardResponse | null>;
  onOpenRun: (runId: string) => void;
}

const HUD_EASE: [number, number, number, number] = [0.22, 1, 0.36, 1];
const PLANE_CLIP =
  'polygon(50% 4%, 94% 90%, 56% 74%, 50% 96%, 44% 74%, 6% 90%)';

export function HudOverlayPreview({
  standingApprovals,
  activeRunsCount,
  quietSessionsCount,
  activeClients,
  lastFlightEvent,
  lastDecisionRequested = null,
  resetNonce = 0,
  activeNavKind,
  reducedMotion,
  bootstrapped = true,
  onAnswerDecision,
  onOpenRun,
}: HudOverlayPreviewProps) {
  const [expanded, setExpanded] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [freeformText, setFreeformText] = useState('');
  const [submittingOptionId, setSubmittingOptionId] = useState<string | null>(
    null,
  );
  const [stampedInfo, setStampedInfo] = useState<{
    decisionId: string;
    optionId: string;
    replySeq: number;
    targetClient: ClientKind;
  } | null>(null);
  const [returningPlane, setReturningPlane] = useState<{
    key: string;
    client: ClientKind;
  } | null>(null);
  const [notchFlightPulse, setNotchFlightPulse] = useState<string | null>(null);

  const lastAutoExpandedDecisionKeyRef = useRef<string | null>(null);

  // On SnapshotReset / demo reset, collapse cleanly back to resting Notch pill
  useEffect(() => {
    setExpanded(false);
    setStampedInfo(null);
    setReturningPlane(null);
    setFreeformText('');
    setActiveIndex(0);
    lastAutoExpandedDecisionKeyRef.current = null;
  }, [resetNonce]);

  // Collapse HUD card when switching into Master Dispatcher so Swimlane 2 is never covered
  useEffect(() => {
    if (activeNavKind === 'dispatcher') {
      setExpanded(false);
    }
  }, [activeNavKind]);

  // Auto-expand ONLY on genuinely live DecisionRequested events after bootstrap
  // (never on initial page load or post-reset re-seeded decisions)
  useEffect(() => {
    if (!bootstrapped || !lastDecisionRequested) return;
    const key = `${lastDecisionRequested.decision.decisionId}:${lastDecisionRequested.globalRevision}:${lastDecisionRequested.timestampMs}`;
    if (key === lastAutoExpandedDecisionKeyRef.current) return;

    const matchIdx = standingApprovals.findIndex(
      (a) => a.id === lastDecisionRequested.decision.decisionId,
    );
    if (matchIdx >= 0) {
      lastAutoExpandedDecisionKeyRef.current = key;
      setActiveIndex(matchIdx);
      setFreeformText('');
      setExpanded(true);
    }
  }, [bootstrapped, lastDecisionRequested, standingApprovals]);

  // Collapse automatically once all decisions are cleared (after stamp finishes)
  useEffect(() => {
    if (standingApprovals.length === 0 && !stampedInfo) {
      setExpanded(false);
    }
  }, [standingApprovals.length, stampedInfo]);

  // Trigger subtle notch paper-plane fly-by on peer handoffs
  useEffect(() => {
    if (!lastFlightEvent) return;
    setNotchFlightPulse(lastFlightEvent.flightId);
    const t = window.setTimeout(() => {
      setNotchFlightPulse((cur) =>
        cur === lastFlightEvent.flightId ? null : cur,
      );
    }, 950);
    return () => window.clearTimeout(t);
  }, [lastFlightEvent]);

  const safeIndex = Math.min(
    activeIndex,
    Math.max(0, standingApprovals.length - 1),
  );
  const currentApproval = standingApprovals[safeIndex] ?? null;
  const visibleClients: ClientKind[] =
    activeClients.length > 0
      ? activeClients.slice(0, 4)
      : ['claude', 'codex', 'antigravity'];

  const handleSelectOption = async (
    approval: StandingApprovalCard,
    optionId: string,
  ) => {
    if (submittingOptionId) return;
    setSubmittingOptionId(optionId);
    try {
      const res = await onAnswerDecision(
        approval.runId,
        approval.seq,
        [optionId],
        freeformText.trim() || undefined,
      );
      if (res?.ok) {
        setStampedInfo({
          decisionId: approval.id,
          optionId,
          replySeq: res.replyPost.seq,
          targetClient: approval.authorClient,
        });
        setFreeformText('');

        // Launch paper-plane return back to the active client icon inside the resting notch
        window.setTimeout(() => {
          setReturningPlane({
            key: `${approval.id}_${Date.now()}`,
            client: approval.authorClient,
          });
          window.setTimeout(() => {
            setStampedInfo(null);
            if (standingApprovals.length <= 1) {
              setExpanded(false);
            }
          }, reducedMotion ? 120 : 420);
          window.setTimeout(() => {
            setReturningPlane(null);
          }, reducedMotion ? 160 : 760);
        }, reducedMotion ? 120 : 480);
      }
    } finally {
      setSubmittingOptionId(null);
    }
  };

  const hasDecisions = standingApprovals.length > 0;
  const isCardOpen = expanded && currentApproval !== null;

  return (
    <div
      className="pointer-events-none fixed left-1/2 top-1.5 z-40 flex -translate-x-1/2 flex-col items-center"
      aria-label="屏幕边缘悬浮 HUD 预览"
    >
      <motion.div
        layout={!reducedMotion}
        transition={{ duration: 0.4, ease: HUD_EASE }}
        className="pointer-events-auto relative overflow-hidden border"
        data-testid="hud-overlay-preview"
        style={{
          backgroundColor: 'var(--wb-hud-bg)',
          borderColor: hasDecisions
            ? 'rgba(245, 158, 11, 0.45)'
            : 'var(--wb-hud-border)',
          color: 'var(--wb-hud-text)',
          borderRadius: isCardOpen ? 16 : 9999,
          width: isCardOpen ? 428 : 'auto',
          boxShadow: 'var(--wb-shadow-hud)',
        }}
      >
        {/* Top Resting / Notch Bar (always visible) */}
        <div className="relative flex h-8 items-center justify-between gap-3 px-3">
          {/* Client Icons Row */}
          <div className="relative flex items-center gap-1.5">
            {visibleClients.map((client) => {
              const meta = getClientMeta(client);
              const isDecisionTarget =
                currentApproval?.authorClient === client;
              return (
                <span
                  key={client}
                  data-hud-client={client}
                  className="relative flex h-5 w-5 items-center justify-center rounded-full text-[10px] font-bold"
                  style={{
                    backgroundColor: meta.softBg,
                    color: meta.color,
                    border: `1px solid ${meta.borderColor}`,
                  }}
                  title={meta.name}
                >
                  {isDecisionTarget && !reducedMotion && (
                    <span
                      className="wb-animate-pulse-ring absolute inset-0 rounded-full"
                      style={{ backgroundColor: 'var(--wb-amber)' }}
                    />
                  )}
                  <span className="relative">{meta.monogram}</span>
                </span>
              );
            })}

            {/* Mini quiet notch paper-plane sweep on background peer handoff */}
            <AnimatePresence>
              {notchFlightPulse && !reducedMotion && (
                <motion.span
                  key={notchFlightPulse}
                  initial={{ x: -4, y: 1, opacity: 0, scale: 0.7, rotate: 55 }}
                  animate={{
                    x: [0, 26, 54],
                    y: [1, -6, 0],
                    opacity: [0, 1, 0],
                    scale: [0.75, 1, 0.7],
                    rotate: [65, 85, 105],
                  }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.75, ease: HUD_EASE }}
                  className="pointer-events-none absolute left-1 top-1 h-3 w-3"
                  style={{
                    backgroundColor: '#38BDF8',
                    clipPath: PLANE_CLIP,
                  }}
                />
              )}
            </AnimatePresence>
          </div>

          {/* Center Status Text */}
          <button
            type="button"
            data-testid="hud-notch-toggle"
            onClick={() => {
              if (hasDecisions) setExpanded((v) => !v);
            }}
            className="flex items-center gap-1.5 text-[11.5px] font-medium"
            style={{ color: 'var(--wb-hud-text)' }}
          >
            {hasDecisions ? (
              <>
                <span
                  className="h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: 'var(--wb-amber)' }}
                />
                <span className="wb-tnum" style={{ color: '#FCD34D' }}>
                  {standingApprovals.length} 项待拍板 · HUD 决策卡
                </span>
                {isCardOpen ? (
                  <ChevronUp size={13} className="opacity-70" />
                ) : (
                  <ChevronDown size={13} className="opacity-70" />
                )}
              </>
            ) : (
              <>
                <VolumeX size={12} style={{ color: 'var(--wb-emerald)' }} />
                <span className="wb-tnum text-[11px] opacity-90">
                  HUD 静默 · {activeRunsCount} 个推进中
                </span>
                {quietSessionsCount > 0 && (
                  <span
                    className="wb-mono text-[10px]"
                    style={{ color: 'var(--wb-hud-muted)' }}
                  >
                    ({quietSessionsCount} 静默会话)
                  </span>
                )}
              </>
            )}
          </button>

          {/* Multi-card pager when expanded */}
          {isCardOpen && standingApprovals.length > 1 && (
            <div className="flex items-center gap-0.5 text-[10.5px]">
              <button
                type="button"
                onClick={() =>
                  setActiveIndex(
                    (i) =>
                      (i - 1 + standingApprovals.length) %
                      standingApprovals.length,
                  )
                }
                className="rounded p-0.5 hover:bg-white/10"
                aria-label="上一张拍板卡"
              >
                <ChevronLeft size={12} />
              </button>
              <span className="wb-tnum px-1 opacity-75">
                {safeIndex + 1}/{standingApprovals.length}
              </span>
              <button
                type="button"
                onClick={() =>
                  setActiveIndex((i) => (i + 1) % standingApprovals.length)
                }
                className="rounded p-0.5 hover:bg-white/10"
                aria-label="下一张拍板卡"
              >
                <ChevronRight size={12} />
              </button>
            </div>
          )}
        </div>

        {/* Expanded 1-Click Decision Card Body (Motion #5) */}
        <AnimatePresence initial={false}>
          {isCardOpen && currentApproval && (
            <motion.div
              key={currentApproval.id}
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.28, ease: HUD_EASE }}
              className="relative border-t px-3.5 pt-3 pb-3.5"
              style={{ borderColor: 'rgba(255,255,255,0.1)' }}
            >
              {/* Meta header */}
              <div className="flex items-center justify-between gap-2 text-[11px]">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span
                    className="wb-mono rounded px-1.5 py-0.5 font-semibold"
                    style={{
                      backgroundColor: 'rgba(245, 158, 11, 0.16)',
                      color: '#FCD34D',
                    }}
                  >
                    @{currentApproval.authorRole} · #{currentApproval.seq}
                  </span>
                  <span
                    className="truncate"
                    style={{ color: 'var(--wb-hud-muted)' }}
                  >
                    {currentApproval.runTitle}
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => onOpenRun(currentApproval.runId)}
                  className="inline-flex shrink-0 items-center gap-0.5 text-[10.5px] font-medium transition-opacity hover:opacity-100 opacity-80"
                  style={{ color: '#60A5FA' }}
                >
                  <span>打开看板</span>
                  <ArrowUpRight size={11} />
                </button>
              </div>

              {/* Question + Why Asking */}
              <h3 className="mt-2 text-[13px] font-semibold leading-snug text-white">
                {currentApproval.spec.question}
              </h3>
              {currentApproval.spec.whyAsking && (
                <p
                  className="mt-1 text-[11.5px] leading-relaxed"
                  style={{ color: 'var(--wb-hud-muted)' }}
                >
                  {currentApproval.spec.whyAsking}
                </p>
              )}

              {/* Stamped Confirmation Overlay OR Options */}
              {stampedInfo && stampedInfo.decisionId === currentApproval.id ? (
                <motion.div
                  initial={{ scale: 1.24, opacity: 0 }}
                  animate={{ scale: 1, opacity: 1 }}
                  transition={{ duration: 0.2, ease: HUD_EASE }}
                  className="relative mt-3 flex items-center justify-between rounded-xl border px-3 py-2.5"
                  style={{
                    backgroundColor: 'rgba(16, 185, 129, 0.16)',
                    borderColor: 'rgba(16, 185, 129, 0.45)',
                  }}
                >
                  <div className="flex items-center gap-2">
                    <span
                      className="relative flex h-6 w-6 items-center justify-center rounded-full"
                      style={{ backgroundColor: 'var(--wb-emerald)' }}
                    >
                      {!reducedMotion && (
                        <span
                          className="wb-animate-ripple pointer-events-none absolute inset-0 rounded-full border-2"
                          style={{ borderColor: 'var(--wb-emerald)' }}
                        />
                      )}
                      <Check size={14} className="text-white" strokeWidth={2.8} />
                    </span>
                    <div>
                      <div className="text-[12.5px] font-semibold text-emerald-300">
                        ✓ 已在 #{stampedInfo.replySeq} 拍板
                      </div>
                      <div className="text-[10.5px] text-emerald-200/75">
                        已发送纸飞机回传 @{currentApproval.authorRole}，后台继续自驱
                      </div>
                    </div>
                  </div>
                </motion.div>
              ) : (
                <>
                  <div className="mt-2.5 space-y-1.5">
                    {currentApproval.spec.options.map((opt) => {
                      const isRecommended = Boolean(opt.recommended);
                      const isSubmitting = submittingOptionId === opt.id;
                      return (
                        <motion.button
                          key={opt.id}
                          type="button"
                          data-testid={`hud-decision-option-${opt.id}`}
                          disabled={Boolean(submittingOptionId)}
                          whileTap={
                            reducedMotion ? undefined : { scale: 0.985 }
                          }
                          transition={{ duration: 0.07 }}
                          onClick={() =>
                            void handleSelectOption(currentApproval, opt.id)
                          }
                          className="group relative flex w-full items-start justify-between gap-2 overflow-hidden rounded-xl border px-3 py-2 text-left transition-colors disabled:opacity-60"
                          style={{
                            backgroundColor: isRecommended
                              ? 'rgba(16, 185, 129, 0.13)'
                              : 'var(--wb-hud-surface)',
                            borderColor: isRecommended
                              ? 'rgba(16, 185, 129, 0.42)'
                              : 'rgba(255, 255, 255, 0.1)',
                          }}
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[12px] font-semibold text-slate-100">
                                {opt.label}
                              </span>
                              {isRecommended && (
                                <span
                                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[9.5px] font-semibold"
                                  style={{
                                    backgroundColor: 'rgba(16, 185, 129, 0.24)',
                                    color: '#6EE7B7',
                                  }}
                                >
                                  <Sparkles size={9} />
                                  Recommended
                                </span>
                              )}
                            </div>
                            {opt.description && (
                              <div
                                className="mt-0.5 text-[11px] leading-snug"
                                style={{ color: 'var(--wb-hud-muted)' }}
                              >
                                {opt.description}
                              </div>
                            )}
                          </div>
                          <span
                            className="shrink-0 rounded-md px-2 py-1 text-[10.5px] font-semibold"
                            style={{
                              backgroundColor: isRecommended
                                ? 'var(--wb-emerald)'
                                : 'rgba(255,255,255,0.08)',
                              color: isRecommended ? '#FFFFFF' : '#CBD5E1',
                            }}
                          >
                            {isSubmitting ? '提交中…' : '一键拍板'}
                          </span>
                        </motion.button>
                      );
                    })}
                  </div>

                  {currentApproval.spec.freeformAllowed && (
                    <div className="mt-2">
                      <input
                        type="text"
                        value={freeformText}
                        onChange={(e) => setFreeformText(e.target.value)}
                        placeholder="附带一句补充意见（可选，点击上方选项一并提交）"
                        className="w-full rounded-lg border bg-white/5 px-2.5 py-1.5 text-[11.5px] text-slate-100 placeholder:text-slate-500 focus:outline-none"
                        style={{ borderColor: 'rgba(255,255,255,0.12)' }}
                      />
                    </div>
                  )}
                </>
              )}

              {/* Return Paper Plane Animation flying up into Notch role icon */}
              <AnimatePresence>
                {returningPlane && !reducedMotion && (
                  <motion.div
                    key={returningPlane.key}
                    initial={{
                      x: 180,
                      y: 0,
                      scale: 1,
                      rotate: -35,
                      opacity: 1,
                    }}
                    animate={{
                      x: [180, 95, 22],
                      y: [0, -52, -135],
                      scale: [1, 0.9, 0.45],
                      rotate: [-35, -52, -70],
                      opacity: [1, 1, 0],
                    }}
                    exit={{ opacity: 0 }}
                    transition={{ duration: 0.65, ease: HUD_EASE }}
                    className="pointer-events-none absolute bottom-6 left-4 h-5 w-5"
                    style={{
                      backgroundColor: 'var(--wb-emerald)',
                      clipPath: PLANE_CLIP,
                    }}
                  />
                )}
              </AnimatePresence>
            </motion.div>
          )}
        </AnimatePresence>
      </motion.div>
    </div>
  );
}
