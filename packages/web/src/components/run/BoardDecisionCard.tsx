import { useState } from 'react';
import { motion } from 'motion/react';
import { Check, CheckCircle2, Gavel, Loader2, Sparkles } from 'lucide-react';
import type { BoardDecisionSpec } from '@whiteboard/protocol';

const STAMP_EASE = [0.22, 1, 0.36, 1] as const;

export interface BoardDecisionCardProps {
  seq: number;
  decision: BoardDecisionSpec;
  reducedMotion: boolean;
  onAnswerDecision: (
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<unknown>;
  onCiteSeq?: (seq: number) => void;
}

export function BoardDecisionCard({
  seq,
  decision,
  reducedMotion,
  onAnswerDecision,
  onCiteSeq,
}: BoardDecisionCardProps) {
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    const rec = decision.options.find((o) => o.recommended);
    return decision.multiSelect && rec ? [rec.id] : [];
  });
  const [freeform, setFreeform] = useState('');
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [rippleOptionId, setRippleOptionId] = useState<string | null>(null);
  const [rippleTick, setRippleTick] = useState(0);

  const resolution = decision.resolution;
  const isResolved = Boolean(resolution);
  const chosenSet = new Set(resolution?.selectedOptionIds ?? []);

  const triggerStamp = async (optionIds: string[], triggerKey: string) => {
    if (isResolved || submittingId) return;
    setSubmittingId(triggerKey);
    setRippleOptionId(triggerKey);
    setRippleTick((n) => n + 1);
    try {
      await onAnswerDecision(
        seq,
        optionIds,
        freeform.trim() ? freeform.trim() : undefined,
      );
    } finally {
      setSubmittingId(null);
    }
  };

  const handleOptionClick = (optionId: string) => {
    if (isResolved || submittingId) return;
    if (decision.multiSelect) {
      setSelectedIds((prev) =>
        prev.includes(optionId)
          ? prev.filter((id) => id !== optionId)
          : [...prev, optionId],
      );
    } else {
      void triggerStamp([optionId], optionId);
    }
  };

  const surfaceLabel = (surface?: string) => {
    switch (surface) {
      case 'hud':
        return 'HUD 悬浮卡';
      case 'bridge:feishu':
        return '飞书卡片';
      case 'hub':
        return '白板群聊';
      case 'demo':
        return '演示拍板';
      default:
        return surface ?? '白板';
    }
  };

  return (
    <div
      className="mt-2 overflow-hidden rounded-xl p-3"
      style={{
        backgroundColor: isResolved
          ? 'rgba(16, 185, 129, 0.06)'
          : 'rgba(245, 158, 11, 0.07)',
        border: `1px solid ${
          isResolved
            ? 'rgba(16, 185, 129, 0.36)'
            : 'rgba(245, 158, 11, 0.42)'
        }`,
      }}
    >
      {/* Header row */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-1.5">
          <Gavel
            className="h-3.5 w-3.5 shrink-0"
            style={{
              color: isResolved
                ? 'var(--wb-emerald, #10B981)'
                : 'var(--wb-amber, #F59E0B)',
            }}
          />
          <span
            className="text-[11px] font-semibold uppercase tracking-wide"
            style={{
              color: isResolved
                ? 'var(--wb-emerald, #10B981)'
                : 'var(--wb-amber, #F59E0B)',
            }}
          >
            {isResolved ? '决策已拍板' : '待你拍板 · 1-Click Decision'}
          </span>
        </div>

        {/* Motion #5: Crisp 1-Click Stamp (`scale: 1.24 -> 1`, 200ms) */}
        {isResolved && resolution ? (
          <motion.button
            type="button"
            initial={reducedMotion ? false : { scale: 1.24, opacity: 0 }}
            animate={{ scale: 1, opacity: 1 }}
            transition={{ duration: reducedMotion ? 0 : 0.2, ease: STAMP_EASE }}
            onClick={() => onCiteSeq?.(resolution.replySeq)}
            className="inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 font-mono text-[10.5px] font-bold"
            style={{
              backgroundColor: 'rgba(16, 185, 129, 0.18)',
              color: 'var(--wb-emerald, #10B981)',
              border: '1px solid rgba(16, 185, 129, 0.45)',
            }}
            title={`经由 ${surfaceLabel(resolution.decidedBySurface)} 拍板，点击跳转到 #${resolution.replySeq}`}
          >
            <CheckCircle2 className="h-3 w-3" />
            <span>✓ 已在 #{resolution.replySeq} 拍板</span>
          </motion.button>
        ) : null}
      </div>

      {/* Question & rationale */}
      <p
        className="mt-2 text-[13px] font-semibold leading-snug"
        style={{ color: 'var(--wb-text, #F8FAFC)' }}
      >
        {decision.question}
      </p>
      {decision.whyAsking ? (
        <p
          className="mt-1 text-[11.5px] leading-relaxed"
          style={{ color: 'var(--wb-text-secondary, #94A3B8)' }}
        >
          {decision.whyAsking}
        </p>
      ) : null}

      {/* Options list — unchosen options collapse smoothly via grid-template-rows: 1fr -> 0fr */}
      <div className="mt-3 space-y-1.5">
        {decision.options.map((opt) => {
          const isChosen = chosenSet.has(opt.id);
          const isMultiSelected = selectedIds.includes(opt.id);
          const collapsedOut = isResolved && !isChosen;
          const isSubmittingThis = submittingId === opt.id;
          const showRipple = rippleOptionId === opt.id && !reducedMotion;

          return (
            <div
              key={opt.id}
              style={{
                display: 'grid',
                gridTemplateRows: collapsedOut ? '0fr' : '1fr',
                opacity: collapsedOut ? 0 : 1,
                transition: reducedMotion
                  ? 'none'
                  : 'grid-template-rows 240ms cubic-bezier(0.22, 1, 0.36, 1), opacity 190ms ease-out',
              }}
              aria-hidden={collapsedOut}
            >
              <div className="overflow-hidden">
                <motion.button
                  type="button"
                  disabled={isResolved || Boolean(submittingId)}
                  whileTap={
                    !isResolved && !reducedMotion ? { scale: 0.985 } : undefined
                  }
                  transition={{ duration: 0.07 }}
                  onClick={() => handleOptionClick(opt.id)}
                  className="relative flex w-full items-start justify-between gap-2.5 overflow-hidden rounded-lg px-3 py-2 text-left transition-colors"
                  style={{
                    backgroundColor: isChosen
                      ? 'rgba(16, 185, 129, 0.14)'
                      : opt.recommended
                        ? 'rgba(59, 130, 246, 0.11)'
                        : isMultiSelected
                          ? 'rgba(59, 130, 246, 0.13)'
                          : 'var(--wb-surface, rgba(15,23,42,0.72))',
                    border: `1px solid ${
                      isChosen
                        ? 'rgba(16, 185, 129, 0.5)'
                        : opt.recommended
                          ? 'rgba(59, 130, 246, 0.45)'
                          : isMultiSelected
                            ? 'rgba(59, 130, 246, 0.45)'
                            : 'var(--wb-border-strong, rgba(148,163,184,0.22))'
                    }`,
                  }}
                >
                  {/* Motion #5: Expanding emerald ripple ring (`scale: 0.5 -> 1.45` + fade, 320ms) */}
                  {showRipple && (
                    <motion.span
                      key={`ripple-${rippleTick}`}
                      aria-hidden="true"
                      className="pointer-events-none absolute left-1/2 top-1/2 h-24 w-24 -translate-x-1/2 -translate-y-1/2 rounded-full"
                      style={{
                        border: '2px solid var(--wb-emerald, #10B981)',
                        backgroundColor: 'rgba(16, 185, 129, 0.14)',
                      }}
                      initial={{ scale: 0.5, opacity: 0.85 }}
                      animate={{ scale: 1.45, opacity: 0 }}
                      transition={{ duration: 0.32, ease: 'easeOut' }}
                    />
                  )}

                  <div className="relative min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className="text-[12px] font-semibold"
                        style={{ color: 'var(--wb-text, #F8FAFC)' }}
                      >
                        {opt.label}
                      </span>
                      {opt.recommended && !isResolved && (
                        <span
                          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[9.5px] font-semibold"
                          style={{
                            backgroundColor: 'rgba(16, 185, 129, 0.16)',
                            color: 'var(--wb-emerald, #10B981)',
                            border: '1px solid rgba(16, 185, 129, 0.34)',
                          }}
                        >
                          <Sparkles className="h-2.5 w-2.5" />
                          Recommended
                        </span>
                      )}
                    </div>
                    {opt.description ? (
                      <p
                        className="mt-0.5 text-[11px] leading-snug"
                        style={{ color: 'var(--wb-text-secondary, #94A3B8)' }}
                      >
                        {opt.description}
                      </p>
                    ) : null}
                  </div>

                  <div className="relative mt-0.5 shrink-0">
                    {isSubmittingThis ? (
                      <Loader2
                        className="h-4 w-4 animate-spin"
                        style={{ color: 'var(--wb-emerald, #10B981)' }}
                      />
                    ) : isChosen ? (
                      <span
                        className="flex h-5 w-5 items-center justify-center rounded-full"
                        style={{
                          backgroundColor: 'var(--wb-emerald, #10B981)',
                          color: '#FFFFFF',
                        }}
                      >
                        <Check className="h-3 w-3" strokeWidth={3} />
                      </span>
                    ) : decision.multiSelect ? (
                      <span
                        className="flex h-4 w-4 items-center justify-center rounded"
                        style={{
                          backgroundColor: isMultiSelected
                            ? 'var(--wb-cobalt, #3B82F6)'
                            : 'transparent',
                          border: `1.5px solid ${
                            isMultiSelected
                              ? 'var(--wb-cobalt, #3B82F6)'
                              : 'var(--wb-border-strong, rgba(148,163,184,0.4))'
                          }`,
                          color: '#FFFFFF',
                        }}
                      >
                        {isMultiSelected ? <Check className="h-3 w-3" strokeWidth={3} /> : null}
                      </span>
                    ) : (
                      <span
                        className="rounded px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          backgroundColor: opt.recommended
                            ? 'rgba(59, 130, 246, 0.18)'
                            : 'var(--wb-elevated, rgba(148,163,184,0.12))',
                          color: opt.recommended
                            ? 'var(--wb-cobalt, #60A5FA)'
                            : 'var(--wb-text-secondary, #94A3B8)',
                        }}
                      >
                        一键拍板
                      </span>
                    )}
                  </div>
                </motion.button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Freeform input or Multi-select confirm */}
      {!isResolved && (decision.freeformAllowed || decision.multiSelect) ? (
        <div className="mt-2.5 flex items-center gap-2">
          {decision.freeformAllowed ? (
            <input
              type="text"
              value={freeform}
              onChange={(e) => setFreeform(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (freeform.trim() || selectedIds.length > 0)) {
                  e.preventDefault();
                  void triggerStamp(selectedIds, '__freeform__');
                }
              }}
              placeholder="补充你的限定条件或自定义决策…"
              className="flex-1 rounded-lg px-2.5 py-1.5 text-[11.5px] outline-none"
              style={{
                backgroundColor: 'var(--wb-surface, rgba(15,23,42,0.8))',
                color: 'var(--wb-text, #F1F5F9)',
                border: '1px solid var(--wb-border-strong, rgba(148,163,184,0.25))',
              }}
            />
          ) : null}

          <motion.button
            type="button"
            disabled={
              Boolean(submittingId) ||
              (selectedIds.length === 0 && !freeform.trim())
            }
            whileTap={!reducedMotion ? { scale: 0.985 } : undefined}
            transition={{ duration: 0.07 }}
            onClick={() => void triggerStamp(selectedIds, '__confirm__')}
            className="shrink-0 rounded-lg px-3 py-1.5 text-[11.5px] font-semibold text-white disabled:opacity-45"
            style={{
              backgroundColor: 'var(--wb-emerald, #10B981)',
            }}
          >
            {submittingId ? '拍板中…' : '确认拍板'}
          </motion.button>
        </div>
      ) : null}

      {/* Resolution freeform echo */}
      {isResolved && resolution?.freeformText ? (
        <div
          className="mt-2 rounded-lg px-2.5 py-1.5 text-[11.5px]"
          style={{
            backgroundColor: 'var(--wb-surface, rgba(15,23,42,0.6))',
            color: 'var(--wb-text-secondary, #CBD5E1)',
            border: '1px solid var(--wb-border, rgba(148,163,184,0.18))',
          }}
        >
          补充意见：{resolution.freeformText}
        </div>
      ) : null}
    </div>
  );
}
