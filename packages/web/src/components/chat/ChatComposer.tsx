import { useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { ArrowUp, AtSign, Loader2, Square, Users, X } from 'lucide-react';
import type {
  BoardPost,
  BoardPostRequest,
  BoardRunMember,
  RoleProfile,
} from '@whiteboard/protocol';
import {
  ChatAvatar,
  cleanHumanBriefText,
  getRoleAvatarUrl,
  getSpeakerName,
} from './chatUtils';

export interface ChatComposerProps {
  members: BoardRunMember[];
  roles: RoleProfile[];
  supersedeTarget: BoardPost | null;
  onClearSupersede: () => void;
  pendingMention?: { token: string; nonce: number } | null;
  isWorking?: boolean;
  onStopRun?: () => Promise<unknown> | void;
  isLight: boolean;
  reducedMotion: boolean;
  onSubmitPost: (input: Omit<BoardPostRequest, 'runId'>) => Promise<unknown>;
}

export function ChatComposer({
  members,
  roles,
  supersedeTarget,
  onClearSupersede,
  pendingMention,
  isWorking = false,
  onStopRun,
  isLight,
  reducedMotion,
  onSubmitPost,
}: ChatComposerProps) {
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [mentionMenuOpen, setMentionMenuOpen] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const lastMentionNonceRef = useRef<number>(0);

  useEffect(() => {
    if (!pendingMention || pendingMention.nonce === lastMentionNonceRef.current) {
      return;
    }
    lastMentionNonceRef.current = pendingMention.nonce;
    const token = pendingMention.token;
    setText((prev) => {
      const trimmedEnd = prev.trimEnd();
      if (!trimmedEnd) return `${token} `;
      if (trimmedEnd.includes(token)) return prev;
      return `${trimmedEnd} ${token} `;
    });
    textareaRef.current?.focus();
  }, [pendingMention]);

  // Close mention chip picker on outside click
  useEffect(() => {
    if (!mentionMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setMentionMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    return () => window.removeEventListener('mousedown', handlePointerDown);
  }, [mentionMenuOpen]);

  // Auto-resize textarea cleanly up to 5 lines
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(128, Math.max(24, el.scrollHeight))}px`;
  }, [text]);

  const insertMention = (token: string) => {
    setText((prev) => {
      // Replace trailing bare `@` if user typed `@` to open the picker
      if (prev.endsWith('@')) {
        return `${prev.slice(0, -1)}${token} `;
      }
      const trimmedEnd = prev.trimEnd();
      if (!trimmedEnd) return `${token} `;
      if (trimmedEnd.includes(token)) return prev;
      return `${trimmedEnd} ${token} `;
    });
    setMentionMenuOpen(false);
    textareaRef.current?.focus();
  };

  const handleChange = (value: string) => {
    setText(value);
    if (/(?:^|\s)@$/.test(value)) {
      setMentionMenuOpen(true);
    } else if (mentionMenuOpen && !value.includes('@')) {
      setMentionMenuOpen(false);
    }
  };

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    setMentionMenuOpen(false);
    try {
      await onSubmitPost({
        text: trimmed,
        kind: 'note',
        supersedes: supersedeTarget?.seq,
      });
      setText('');
      if (supersedeTarget) onClearSupersede();
    } finally {
      setSending(false);
    }
  };

  const handleStop = async () => {
    if (!onStopRun || stopping) return;
    setStopping(true);
    try {
      await onStopRun();
    } finally {
      setStopping(false);
    }
  };

  const hasInput = text.trim().length > 0;
  const showStopButton = Boolean(
    isWorking && onStopRun && !hasInput && !sending,
  );

  return (
    <div
      ref={containerRef}
      className="relative w-full max-w-[920px] shrink-0 pb-4 pl-4 pr-10 pt-2"
    >
      {/* Floating @ mention chip selector */}
      <AnimatePresence>
        {mentionMenuOpen && (
          <motion.div
            initial={reducedMotion ? false : { opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reducedMotion ? undefined : { opacity: 0, y: 4 }}
            transition={{ duration: reducedMotion ? 0 : 0.15 }}
            className="mb-2 flex flex-wrap items-center gap-1.5 rounded-[16px] p-2"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container-high)',
              border: '1px solid var(--md-sys-color-outline-variant)',
              boxShadow: 'var(--md-sys-elevation-level2)',
            }}
          >
            {members.map((member) => {
              const name = getSpeakerName(member.roleId, roles);
              return (
                <button
                  key={member.roleId}
                  type="button"
                  onClick={() => insertMention(`@${member.roleId}`)}
                  className="m3-interactive inline-flex items-center gap-1.5 rounded-[12px] px-2.5 py-1 text-[12.5px] font-medium"
                  style={{
                    backgroundColor:
                      'var(--md-sys-color-surface-container-lowest)',
                    color: 'var(--md-sys-color-on-surface)',
                    border: '1px solid var(--md-sys-color-outline-variant)',
                  }}
                >
                  <ChatAvatar
                    client={member.effectiveClient}
                    avatarUrl={getRoleAvatarUrl(member.roleId, roles)}
                    name={name}
                    frameSize={20}
                    botSize={16}
                    activity="idle"
                    isLight={isLight}
                    reducedMotion={reducedMotion}
                    borderColor="transparent"
                    backgroundColor="transparent"
                  />
                  <span>{name}</span>
                </button>
              );
            })}
            <button
              type="button"
              onClick={() => insertMention('@all')}
              className="m3-interactive inline-flex items-center gap-1.5 rounded-[12px] px-2.5 py-1 text-[12.5px] font-medium"
              style={{
                backgroundColor: 'var(--md-sys-color-secondary-container)',
                color: 'var(--md-sys-color-on-secondary-container)',
              }}
            >
              <Users size={13} />
              <span>全体成员</span>
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main M3 Composer Container — clean 1px border tone shift on focus, zero heavy highlight ring */}
      <div
        className="overflow-hidden rounded-[24px] px-3.5 py-2.5"
        style={{
          backgroundColor: 'var(--md-sys-color-surface-container-high)',
          border: `1px solid ${
            isFocused
              ? 'var(--md-sys-color-outline)'
              : 'var(--md-sys-color-outline-variant)'
          }`,
          transition: 'border-color 150ms ease',
        }}
      >
        {/* Slim Supersede Banner when updating a previously read brief */}
        <AnimatePresence initial={false}>
          {supersedeTarget && (
            <motion.div
              initial={reducedMotion ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? undefined : { opacity: 0, y: 4 }}
              transition={{ duration: reducedMotion ? 0 : 0.15 }}
              className="mb-2 flex items-center justify-between gap-2 rounded-[12px] px-3 py-1.5 text-[12px]"
              style={{
                backgroundColor: 'var(--md-sys-color-secondary-container)',
                color: 'var(--md-sys-color-on-secondary-container)',
              }}
            >
              <span className="truncate">
                更新原简报：{cleanHumanBriefText(supersedeTarget.body).slice(0, 52)}
              </span>
              <button
                type="button"
                onClick={onClearSupersede}
                className="shrink-0 rounded-[10px] p-0.5 hover:opacity-80"
                aria-label="取消更新"
              >
                <X size={14} />
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Input Row */}
        <div className="flex items-end gap-2">
          <button
            type="button"
            onClick={() => setMentionMenuOpen((v) => !v)}
            className="m3-interactive flex h-9 w-9 shrink-0 items-center justify-center rounded-[18px]"
            style={{
              backgroundColor: mentionMenuOpen
                ? 'var(--md-sys-color-secondary-container)'
                : 'transparent',
              color: mentionMenuOpen
                ? 'var(--md-sys-color-on-secondary-container)'
                : 'var(--md-sys-color-on-surface-variant)',
            }}
            title="提及成员"
            aria-label="提及成员"
          >
            <AtSign size={17} />
          </button>

          <textarea
            ref={textareaRef}
            value={text}
            onChange={(e) => handleChange(e.target.value)}
            onFocus={() => setIsFocused(true)}
            onBlur={() => setIsFocused(false)}
            rows={1}
            placeholder={
              supersedeTarget
                ? '输入更新后的简报内容…'
                : '输入消息，@ 可提及成员…'
            }
            className="wb-plain-input max-h-32 min-h-[24px] flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-[1.5] outline-none focus:outline-none focus-visible:outline-none"
            style={{
              color: 'var(--md-sys-color-on-surface)',
              outline: 'none',
              boxShadow: 'none',
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape' && mentionMenuOpen) {
                setMentionMenuOpen(false);
                return;
              }
              if (
                e.key === 'Enter' &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />

          {showStopButton ? (
            <button
              type="button"
              data-testid="chat-stop-run"
              disabled={stopping}
              onClick={() => void handleStop()}
              className="m3-interactive inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[18px] px-4 text-[13px] font-medium disabled:opacity-60"
              style={{
                backgroundColor: 'var(--md-sys-color-error-container)',
                color: 'var(--md-sys-color-on-error-container)',
              }}
              title="立即停止本会话的后台派发与当前执行回合"
            >
              {stopping ? (
                <Loader2 size={14} className="wb-animate-spin" />
              ) : (
                <Square size={12} fill="currentColor" />
              )}
              <span>停止</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="chat-send-message"
              disabled={sending || !hasInput}
              onClick={() => void handleSubmit()}
              className="m3-interactive inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[18px] px-4 text-[13px] font-medium disabled:opacity-40"
              style={{
                backgroundColor: 'var(--md-sys-color-primary)',
                color: 'var(--md-sys-color-on-primary)',
              }}
            >
              {sending ? (
                <Loader2 size={14} className="wb-animate-spin" />
              ) : (
                <ArrowUp size={15} strokeWidth={2.3} />
              )}
              <span>发送</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
