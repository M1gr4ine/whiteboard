import { useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';
import type {
  AnswerCardResponse,
  RoleProfile,
  StandingApprovalCard,
} from '@whiteboard/protocol';
import { AgentBotAvatar } from '../hud-bots';
import { getRoleDisplayName } from '../api/format';

export interface HudDecisionCardProps {
  approval: StandingApprovalCard;
  totalCount: number;
  activeIndex: number;
  roles: RoleProfile[];
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onPrev: () => void;
  onNext: () => void;
  onOpenSession: (runId: string) => void;
  onAnswerDecision: (
    runId: string,
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<AnswerCardResponse | null>;
}

export function HudDecisionCard({
  approval,
  totalCount,
  activeIndex,
  roles,
  theme,
  reducedMotion,
  onPrev,
  onNext,
  onOpenSession,
  onAnswerDecision,
}: HudDecisionCardProps) {
  const [freeformText, setFreeformText] = useState('');
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [selectedDone, setSelectedDone] = useState<{
    decisionId: string;
    label: string;
  } | null>(null);

  const isLight = theme === 'light';
  const matchedRole = roles.find((r) => r.roleId === approval.authorRole);
  const speakerName = getRoleDisplayName(approval.authorRole, roles);
  const isResolvedView =
    selectedDone !== null && selectedDone.decisionId === approval.id;
  const allowsFreeformOnly =
    !approval.spec.category ||
    approval.spec.category === 'ambiguity' ||
    approval.spec.category === 'user_gate';

  const handleChoose = async (optionId: string, label: string) => {
    if (submittingId) return;
    setSubmittingId(optionId);
    try {
      const res = await onAnswerDecision(
        approval.runId,
        approval.seq,
        [optionId],
        freeformText.trim() || undefined,
      );
      if (res?.ok) {
        setSelectedDone({ decisionId: approval.id, label });
        setFreeformText('');
      }
    } finally {
      setSubmittingId(null);
    }
  };

  const handleSubmitFreeform = async () => {
    const trimmed = freeformText.trim();
    if (!allowsFreeformOnly || !trimmed || submittingId) return;
    setSubmittingId('__freeform__');
    try {
      const res = await onAnswerDecision(
        approval.runId,
        approval.seq,
        [],
        trimmed,
      );
      if (res?.ok) {
        setSelectedDone({ decisionId: approval.id, label: trimmed });
        setFreeformText('');
      }
    } finally {
      setSubmittingId(null);
    }
  };

  return (
    <div
      className="px-4 pt-3 pb-4"
      data-testid="hud-decision-card"
    >
      {/* Sender row */}
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-full"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container-high)',
            }}
          >
            {matchedRole?.avatarUrl ? (
              <img
                src={matchedRole.avatarUrl}
                alt={speakerName}
                className="h-full w-full rounded-full object-cover"
              />
            ) : (
              <AgentBotAvatar
                client={approval.authorClient}
                size={22}
                activity="waiting"
                light={isLight}
                reducedMotion
              />
            )}
          </div>
          <div className="min-w-0">
            <div
              className="text-[13px] font-medium leading-tight"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            >
              {speakerName}
            </div>
            <div
              className="truncate text-[11.5px]"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              {approval.runTitle}
            </div>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {totalCount > 1 && (
            <div
              className="flex items-center gap-0.5 text-[11px]"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              <button
                type="button"
                onClick={onPrev}
                className="m3-interactive flex h-6 w-6 items-center justify-center rounded-full"
                aria-label="上一项"
              >
                <ChevronLeft size={14} />
              </button>
              <span className="wb-tnum px-0.5">
                {activeIndex + 1}/{totalCount}
              </span>
              <button
                type="button"
                onClick={onNext}
                className="m3-interactive flex h-6 w-6 items-center justify-center rounded-full"
                aria-label="下一项"
              >
                <ChevronRight size={14} />
              </button>
            </div>
          )}

          <button
            type="button"
            onClick={() => onOpenSession(approval.runId)}
            title="打开会话"
            className="m3-interactive flex h-7 w-7 items-center justify-center rounded-full"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            aria-label="打开会话"
          >
            <ArrowUpRight size={15} />
          </button>
        </div>
      </div>

      {/* Question & short context */}
      <h3
        className="mt-3 text-[14px] font-medium leading-snug"
        style={{ color: 'var(--md-sys-color-on-surface)' }}
      >
        {approval.spec.question}
      </h3>
      {approval.spec.whyAsking && (
        <p
          className="mt-1 line-clamp-2 text-[12px] leading-relaxed"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {approval.spec.whyAsking}
        </p>
      )}

      {/* Resolution summary OR selectable M3 options */}
      {isResolvedView ? (
        <div
          className="relative mt-3 flex items-center gap-2.5 px-3.5 py-2.5 text-[13px] font-medium"
          style={{
            borderRadius: '14px',
            backgroundColor: 'var(--m3-status-done-container)',
            color: 'var(--m3-status-done)',
          }}
        >
          <span
            className="relative flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
            style={{
              backgroundColor: 'var(--m3-status-done)',
              color: 'var(--md-sys-color-surface)',
            }}
          >
            {!reducedMotion && (
              <span
                className="wb-animate-ripple pointer-events-none absolute inset-0 rounded-full border-2"
                style={{ borderColor: 'var(--m3-status-done)' }}
              />
            )}
            <Check size={12} strokeWidth={2.8} />
          </span>
          <span className="truncate">已选择：{selectedDone.label}</span>
        </div>
      ) : (
        <>
          <div className="mt-3 space-y-2">
            {approval.spec.options.map((opt) => {
              const isRec = Boolean(opt.recommended);
              const isSubmitting = submittingId === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-testid={`hud-decision-option-${opt.id}`}
                  disabled={submittingId !== null}
                  onClick={() => void handleChoose(opt.id, opt.label)}
                  className="m3-interactive block w-full border px-3.5 py-2.5 text-left disabled:opacity-55"
                  style={{
                    borderRadius: '14px',
                    backgroundColor: isRec
                      ? 'var(--md-sys-color-secondary-container)'
                      : 'var(--md-sys-color-surface-container-high)',
                    borderColor: isRec
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline-variant)',
                    color: isRec
                      ? 'var(--md-sys-color-on-secondary-container)'
                      : 'var(--md-sys-color-on-surface)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium leading-snug">
                      {opt.label}
                    </span>
                    {isRec && (
                      <span
                        className="shrink-0 px-2 py-0.5 text-[10.5px] font-medium"
                        style={{
                          borderRadius: '10px',
                          backgroundColor: 'var(--md-sys-color-primary)',
                          color: 'var(--md-sys-color-on-primary)',
                        }}
                      >
                        推荐
                      </span>
                    )}
                  </div>
                  {opt.description && (
                    <div
                      className="mt-0.5 text-[11.5px] leading-snug"
                      style={{
                        color: isRec
                          ? 'var(--md-sys-color-on-secondary-container)'
                          : 'var(--md-sys-color-on-surface-variant)',
                        opacity: 0.85,
                      }}
                    >
                      {opt.description}
                    </div>
                  )}
                  {isSubmitting && (
                    <div
                      className="mt-1 text-[11px]"
                      style={{ opacity: 0.7 }}
                    >
                      提交中…
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {approval.spec.freeformAllowed && (
            <div className="mt-2.5 flex items-center gap-2">
              <input
                type="text"
                value={freeformText}
                onChange={(e) => setFreeformText(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key === 'Enter' &&
                    !e.nativeEvent.isComposing &&
                    allowsFreeformOnly &&
                    freeformText.trim()
                  ) {
                    e.preventDefault();
                    void handleSubmitFreeform();
                  }
                }}
                placeholder={
                  !allowsFreeformOnly
                    ? '补充说明（可选，点击上方选项提交）'
                    : approval.spec.category === 'user_gate'
                      ? '直接输入修改意见或继续指令…'
                      : '补充说明或直接输入回复…'
                }
                className="min-w-0 flex-1 border px-3 py-2 text-[12.5px] focus:outline-none"
                style={{
                  borderRadius: '12px',
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              />
              {allowsFreeformOnly && (
                <button
                  type="button"
                  disabled={submittingId !== null || !freeformText.trim()}
                  onClick={() => void handleSubmitFreeform()}
                  className="m3-interactive shrink-0 rounded-[14px] px-3 py-2 text-[12.5px] font-medium disabled:opacity-40"
                  style={{
                    backgroundColor: 'var(--md-sys-color-primary)',
                    color: 'var(--md-sys-color-on-primary)',
                  }}
                >
                  {submittingId === '__freeform__' ? '提交中…' : '确认'}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}
