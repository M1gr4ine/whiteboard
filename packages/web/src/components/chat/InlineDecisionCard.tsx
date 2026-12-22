import { useEffect, useState } from 'react';
import { motion } from 'motion/react';
import { Check, Loader2 } from 'lucide-react';
import type { BoardDecisionSpec, ClientKind } from '@whiteboard/protocol';
import { ChatAvatar } from './chatUtils';
import { clearDecisionDraft, getDecisionDraft, setDecisionDraft } from './ephemeralState';

export interface InlineDecisionCardProps {
  seq: number;
  runId?: string;
  decision: BoardDecisionSpec;
  speakerName: string;
  authorClient: ClientKind | string;
  avatarUrl?: string | null;
  timeLabel?: string;
  isLight: boolean;
  reducedMotion: boolean;
  onOpenInBoard?: (seq: number) => void;
  onAnswerDecision: (
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<unknown>;
}

export function InlineDecisionCard({
  seq,
  runId,
  decision,
  speakerName,
  authorClient,
  avatarUrl,
  timeLabel,
  isLight,
  reducedMotion,
  onOpenInBoard,
  onAnswerDecision,
}: InlineDecisionCardProps) {
  const draftKey = runId ? `${runId}:${seq}` : null;
  const [selectedIds, setSelectedIds] = useState<string[]>(() => {
    const cached = draftKey && getDecisionDraft(draftKey);
    if (cached) return cached.selectedIds.filter((id) => decision.options.some((option) => option.id === id));
    const rec = decision.options.find((o) => o.recommended);
    return decision.multiSelect && rec ? [rec.id] : [];
  });
  const [freeform, setFreeform] = useState(() => (draftKey && getDecisionDraft(draftKey)?.freeform) || '');
  const [inputFocused, setInputFocused] = useState(false);
  const [submittingKey, setSubmittingKey] = useState<string | null>(null);
  const [rippleState, setRippleState] = useState<{
    key: string;
    tick: number;
  } | null>(null);

  const resolution = decision.resolution;
  useEffect(() => { if (draftKey && resolution) clearDecisionDraft(draftKey); }, [draftKey, resolution]);
  const isResolved = Boolean(resolution);
  const chosenSet = new Set(resolution?.selectedOptionIds ?? []);
  const allowsFreeformOnly =
    !decision.category ||
    decision.category === 'ambiguity' ||
    decision.category === 'user_gate';
  const showConfirmButton = Boolean(
    decision.multiSelect || (decision.freeformAllowed && allowsFreeformOnly),
  );
  const canSubmitFooter =
    selectedIds.length > 0 ||
    Boolean(decision.freeformAllowed && allowsFreeformOnly && freeform.trim());
  const freeformPlaceholder = !allowsFreeformOnly
    ? '补充说明（可选，填写后点击上方选项提交）'
    : decision.category === 'user_gate'
      ? '直接输入修改意见或继续指令…'
      : '补充说明或回复…';

  const chosenLabels = decision.options
    .filter((o) => chosenSet.has(o.id))
    .map((o) => o.label);

  const submitAnswer = async (optionIds: string[], triggerKey: string) => {
    if (isResolved || submittingKey) return;
    setSubmittingKey(triggerKey);
    setRippleState((prev) => ({
      key: triggerKey,
      tick: (prev?.tick ?? 0) + 1,
    }));
    try {
      await onAnswerDecision(
        seq,
        optionIds,
        freeform.trim() ? freeform.trim() : undefined,
      );
    } finally {
      setSubmittingKey(null);
    }
  };

  const handleOptionClick = (optionId: string) => {
    if (isResolved || submittingKey) return;
    if (decision.multiSelect) {
      setSelectedIds((prev) => {
        const next = prev.includes(optionId)
          ? prev.filter((id) => id !== optionId)
          : [...prev, optionId];
        if (draftKey) setDecisionDraft(draftKey, { selectedIds: next, freeform });
        return next;
      });
    } else {
      void submitAnswer([optionId], optionId);
    }
  };

  return (
    <div
      className="wb-decision mt-1.5 overflow-hidden rounded-[20px] p-4"
      data-resolved={isResolved}
      style={{
        backgroundColor: isResolved
          ? 'var(--md-sys-color-surface-container-low)'
          : 'var(--wb-decision-bg, var(--md-sys-color-surface-container-high))',
        border: '1px solid var(--md-sys-color-outline-variant)',
        boxShadow: isResolved
          ? 'var(--md-sys-elevation-level0)'
          : 'var(--md-sys-elevation-level1)',
      }}
    >
      {/* Header: inset circular avatar + speaker + calm state chip */}
      <div className="flex items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <ChatAvatar
            client={authorClient}
            avatarUrl={avatarUrl}
            name={speakerName}
            frameSize={28}
            botSize={18}
            activity={isResolved ? 'done' : 'waiting'}
            isLight={isLight}
            reducedMotion={reducedMotion}
            backgroundColor="var(--md-sys-color-surface-container-lowest)"
            borderColor="var(--md-sys-color-outline-variant)"
          />
          <div className="flex min-w-0 items-center gap-2">
            <span
              className="truncate text-[13px] font-medium"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            >
              {speakerName}
            </span>
            {timeLabel ? (
              <span
                className="shrink-0 text-[11.5px]"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {timeLabel}
              </span>
            ) : null}
          </div>
        </div>

        <span
          className="shrink-0 rounded-[8px] px-2 py-0.5 text-[11px] font-medium"
          style={{
            backgroundColor: isResolved
              ? 'var(--m3-status-done-container)'
              : 'var(--m3-status-waiting-container)',
            color: isResolved
              ? 'var(--m3-status-done)'
              : 'var(--m3-status-waiting)',
          }}
        >
          {isResolved ? '已确认' : '待确认'}
        </span>
      </div>

      {/* Question & short context */}
      <h4
        className={`mt-3 break-words text-[14.5px] font-medium leading-snug ${onOpenInBoard ? "line-clamp-3" : ""}`}
        style={{ color: 'var(--md-sys-color-on-surface)' }}
      >
        {decision.question}
      </h4>
      {decision.whyAsking ? (
        <p
          className={`mt-1 break-words text-[13px] leading-relaxed ${onOpenInBoard ? "line-clamp-2" : ""}`}
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {decision.whyAsking}
        </p>
      ) : null}

      {onOpenInBoard ? (
        <button type="button" onClick={() => onOpenInBoard(seq)} className="m3-interactive mt-2 rounded px-1 text-[12px] font-medium" style={{ color: 'var(--md-sys-color-primary)' }}>
          查看完整方案 #{seq}
        </button>
      ) : null}

      {/* Selectable option rows — unchosen options fold cleanly once resolved */}
      <div
        className="wb-decision-options mt-3 space-y-2"
        data-compact={!decision.options.some(option => option.description) && !isResolved}
      >
        {decision.options.map((opt) => {
          const isChosen = chosenSet.has(opt.id);
          const isMultiSelected = selectedIds.includes(opt.id);
          const collapseOut = isResolved && !isChosen;
          const isBusy = submittingKey === opt.id;
          const showRipple = rippleState?.key === opt.id && !reducedMotion;

          return (
            <div
              key={opt.id}
              className="wb-accordion"
              data-collapsed={collapseOut ? 'true' : 'false'}
              style={{ opacity: collapseOut ? 0 : 1 }}
              aria-hidden={collapseOut}
            >
              <div className="wb-accordion-inner">
                <motion.button
                  type="button"
                  data-recommended={Boolean(opt.recommended && !decision.multiSelect && !isResolved)}
                  aria-pressed={decision.multiSelect ? isMultiSelected : undefined}
                  disabled={isResolved || Boolean(submittingKey)}
                  whileTap={
                    !isResolved && !reducedMotion ? { scale: 0.985 } : undefined
                  }
                  transition={{ duration: 0.08 }}
                  onClick={() => handleOptionClick(opt.id)}
                  className="m3-interactive relative flex w-full items-start justify-between gap-3 overflow-hidden rounded-[14px] px-3.5 py-2.5 text-left"
                  style={{
                    backgroundColor: isChosen
                      ? 'var(--m3-status-done-container)'
                      : isMultiSelected
                        ? 'var(--md-sys-color-secondary-container)'
                        : 'var(--md-sys-color-surface-container-lowest)',
                    border: `1px solid ${
                      isChosen
                        ? 'var(--m3-status-done)'
                        : isMultiSelected
                          ? 'var(--md-sys-color-primary)'
                          : 'var(--md-sys-color-outline-variant)'
                    }`,
                  }}
                >
                  {/* GPU-only ripple ring (scale 0.5 -> 1.45, opacity -> 0, 280ms) */}
                  {showRipple && (
                    <motion.span
                      key={`ripple-${rippleState.tick}`}
                      aria-hidden="true"
                      className="pointer-events-none absolute left-1/2 top-1/2 h-24 w-24 -translate-x-1/2 -translate-y-1/2 rounded-[48px]"
                      style={{
                        border: '2px solid var(--md-sys-color-primary)',
                        backgroundColor: 'var(--md-sys-color-primary-container)',
                      }}
                      initial={{ scale: 0.5, opacity: 0.72 }}
                      animate={{ scale: 1.45, opacity: 0 }}
                      transition={{
                        duration: 0.28,
                        ease: [0.22, 1, 0.36, 1],
                      }}
                    />
                  )}

                  <div className="relative min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="text-[13.5px] font-medium leading-snug"
                        style={{
                          color: isChosen
                            ? 'var(--m3-status-done)'
                            : isMultiSelected
                              ? 'var(--md-sys-color-on-secondary-container)'
                              : 'var(--md-sys-color-on-surface)',
                        }}
                      >
                        {opt.label}
                      </span>

                      {opt.recommended && !isResolved && (
                        <span
                          className="rounded-[6px] px-1.5 py-0.5 text-[10.5px] font-medium"
                          style={{
                            backgroundColor:
                              'var(--md-sys-color-secondary-container)',
                            color: 'var(--md-sys-color-on-secondary-container)',
                          }}
                        >
                          推荐
                        </span>
                      )}
                    </div>

                    {opt.description ? (
                      <p
                        className={`mt-0.5 break-words text-[12.5px] leading-snug ${onOpenInBoard ? "line-clamp-2" : ""}`}
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {opt.description}
                      </p>
                    ) : null}
                  </div>

                  {/* Subtle trailing state icon */}
                  <div className="relative mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center">
                    {isBusy ? (
                      <Loader2
                        size={15}
                        className="wb-animate-spin"
                        style={{ color: 'var(--md-sys-color-primary)' }}
                      />
                    ) : isChosen ? (
                      <Check
                        size={16}
                        strokeWidth={2.5}
                        style={{ color: 'var(--m3-status-done)' }}
                      />
                    ) : decision.multiSelect ? (
                      <span
                        className="flex h-4 w-4 items-center justify-center rounded-[4px]"
                        style={{
                          backgroundColor: isMultiSelected
                            ? 'var(--md-sys-color-primary)'
                            : 'transparent',
                          border: `1.5px solid ${
                            isMultiSelected
                              ? 'var(--md-sys-color-primary)'
                              : 'var(--md-sys-color-outline)'
                          }`,
                          color: 'var(--md-sys-color-on-primary)',
                        }}
                      >
                        {isMultiSelected ? (
                          <Check size={11} strokeWidth={3} />
                        ) : null}
                      </span>
                    ) : null}
                  </div>
                </motion.button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Freeform input / multi-select confirm */}
      {!isResolved && (decision.freeformAllowed || decision.multiSelect) ? (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {decision.freeformAllowed ? (
            <input
              type="text"
              value={freeform}
              onChange={(e) => { const next = e.target.value; setFreeform(next); if (draftKey) setDecisionDraft(draftKey, { selectedIds, freeform: next }); }}
              onFocus={() => setInputFocused(true)}
              onBlur={() => setInputFocused(false)}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.nativeEvent.isComposing &&
                  canSubmitFooter
                ) {
                  e.preventDefault();
                  void submitAnswer(selectedIds, '__freeform__');
                }
              }}
              placeholder={freeformPlaceholder}
              aria-label="补充说明或回复"
              className="wb-plain-input min-w-0 flex-[1_1_120px] rounded-[12px] px-3 py-2 text-[13px] outline-none focus:outline-none focus-visible:outline-none"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
                color: 'var(--md-sys-color-on-surface)',
                border: `1px solid ${
                  inputFocused
                    ? 'var(--md-sys-color-outline)'
                    : 'var(--md-sys-color-outline-variant)'
                }`,
                outline: 'none',
                boxShadow: 'none',
                transition: 'border-color 150ms ease',
              }}
            />
          ) : null}

          {showConfirmButton ? (
            <button
              type="button"
              disabled={Boolean(submittingKey) || !canSubmitFooter}
              onClick={() => void submitAnswer(selectedIds, '__confirm__')}
              className="m3-interactive shrink-0 rounded-[18px] px-4 py-2 text-[13px] font-medium disabled:opacity-40"
              style={{
                backgroundColor: 'var(--md-sys-color-primary)',
                color: 'var(--md-sys-color-on-primary)',
              }}
            >
              {submittingKey ? '提交中…' : '确认'}
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Calm resolved summary line */}
      {isResolved && resolution ? (
        <motion.div
          initial={reducedMotion ? false : { opacity: 0, y: 4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reducedMotion ? 0 : 0.2 }}
          className="mt-2.5 flex flex-wrap items-center gap-1.5 text-[12.5px]"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          <Check
            size={14}
            strokeWidth={2.4}
            style={{ color: 'var(--m3-status-done)' }}
          />
          <span>
            已选择：
            <strong
              className="font-medium"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            >
              {chosenLabels.length > 0
                ? chosenLabels.join('、')
                : resolution.freeformText || '已确认'}
            </strong>
          </span>
          {chosenLabels.length > 0 && resolution.freeformText ? (
            <span>· {resolution.freeformText}</span>
          ) : null}
        </motion.div>
      ) : null}
    </div>
  );
}
