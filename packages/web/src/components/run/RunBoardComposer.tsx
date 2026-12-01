import { useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Clock,
  Loader2,
  RefreshCw,
  Send,
  ShieldCheck,
  Timer,
  X,
} from 'lucide-react';
import type {
  BoardPost,
  BoardPostRequest,
  BoardRunMember,
  RoleProfile,
} from '@whiteboard/protocol';
import { getRoleAccent } from './runUtils';

export interface RunBoardComposerProps {
  members: BoardRunMember[];
  roles: RoleProfile[];
  currentStageTitle: string | null;
  supersedeTarget: BoardPost | null;
  onClearSupersede: () => void;
  reducedMotion: boolean;
  onSubmitPost: (input: Omit<BoardPostRequest, 'runId'>) => Promise<unknown>;
}

export function RunBoardComposer({
  members,
  roles,
  currentStageTitle,
  supersedeTarget,
  onClearSupersede,
  reducedMotion,
  onSubmitPost,
}: RunBoardComposerProps) {
  const [text, setText] = useState('');
  const [expireAfterCurrentStage, setExpireAfterCurrentStage] = useState(false);
  const [fiveMinTtl, setFiveMinTtl] = useState(false);
  const [sending, setSending] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const insertMention = (token: string) => {
    setText((prev) => {
      const trimmedEnd = prev.trimEnd();
      if (!trimmedEnd) return `${token} `;
      if (trimmedEnd.includes(token)) return prev;
      return `${trimmedEnd} ${token} `;
    });
    textareaRef.current?.focus();
  };

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if (!trimmed || sending) return;
    setSending(true);
    try {
      await onSubmitPost({
        text: trimmed,
        kind: 'note',
        supersedes: supersedeTarget?.seq,
        expireAfterCurrentStage: expireAfterCurrentStage || undefined,
        ttlMs: fiveMinTtl ? 5 * 60_000 : undefined,
      });
      setText('');
      setExpireAfterCurrentStage(false);
      setFiveMinTtl(false);
      if (supersedeTarget) onClearSupersede();
    } finally {
      setSending(false);
    }
  };

  return (
    <div
      className="shrink-0 px-3.5 pb-3 pt-2"
      style={{
        borderTop: '1px solid var(--wb-border, rgba(148,163,184,0.16))',
        backgroundColor: 'var(--wb-rail, rgba(15,23,42,0.58))',
      }}
    >
      {/* Supersede Reply Banner */}
      <AnimatePresence initial={false}>
        {supersedeTarget && (
          <motion.div
            initial={reducedMotion ? false : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={reducedMotion ? undefined : { opacity: 0, y: 4 }}
            transition={{ duration: reducedMotion ? 0 : 0.16 }}
            className="mb-2 flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px]"
            style={{
              backgroundColor: 'rgba(99, 102, 241, 0.12)',
              border: '1px solid rgba(99, 102, 241, 0.36)',
              color: 'var(--wb-text, #F1F5F9)',
            }}
          >
            <span className="flex min-w-0 items-center gap-1.5 truncate">
              <RefreshCw className="h-3 w-3 shrink-0" style={{ color: '#6366F1' }} />
              <span className="font-semibold" style={{ color: '#6366F1' }}>
                覆盖更新 #{supersedeTarget.seq}
              </span>
              <span
                className="truncate"
                style={{ color: 'var(--wb-text-secondary, #94A3B8)' }}
              >
                — {supersedeTarget.body.slice(0, 48)}
              </span>
            </span>
            <button
              type="button"
              onClick={onClearSupersede}
              className="rounded p-0.5 hover:opacity-80"
              aria-label="取消覆盖更新"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Quick @role chips */}
      <div className="mb-2 flex flex-wrap items-center gap-1">
        <span
          className="mr-0.5 text-[10px]"
          style={{ color: 'var(--wb-text-muted, #64748B)' }}
        >
          提及:
        </span>
        {members.map((m) => {
          const accent = getRoleAccent(m.roleId, roles, m.effectiveClient);
          return (
            <button
              key={m.roleId}
              type="button"
              onClick={() => insertMention(`@${m.roleId}`)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium transition-transform active:scale-95"
              style={{
                backgroundColor: 'var(--wb-surface, rgba(30,41,59,0.72))',
                color: 'var(--wb-text-secondary, #CBD5E1)',
                border: '1px solid var(--wb-border, rgba(148,163,184,0.2))',
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: accent }}
              />
              @{m.roleId}
            </button>
          );
        })}
        <button
          type="button"
          onClick={() => insertMention('@all')}
          className="rounded-md px-1.5 py-0.5 font-mono text-[10px] font-medium transition-transform active:scale-95"
          style={{
            backgroundColor: 'var(--wb-surface, rgba(30,41,59,0.72))',
            color: 'var(--wb-amber, #F59E0B)',
            border: '1px solid var(--wb-border, rgba(148,163,184,0.2))',
          }}
        >
          @all
        </button>
      </div>

      {/* Textarea + Submit */}
      <div
        className="rounded-xl p-2"
        style={{
          backgroundColor: 'var(--wb-surface, rgba(15,23,42,0.86))',
          border: '1px solid var(--wb-border-strong, rgba(148,163,184,0.24))',
        }}
      >
        <textarea
          ref={textareaRef}
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={2}
          placeholder={
            supersedeTarget
              ? `输入新的结论以覆盖 #${supersedeTarget.seq}（旧帖将自动折拢，Ctrl/⌘+Enter 发送）…`
              : '向白板补充说明（支持 @角色 与 #seq 引用，Ctrl/⌘+Enter 发送）…'
          }
          className="w-full resize-none bg-transparent text-[12.5px] leading-relaxed outline-none"
          style={{ color: 'var(--wb-text, #F1F5F9)' }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault();
              void handleSubmit();
            }
          }}
        />

        {/* Bottom toggles & send */}
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setExpireAfterCurrentStage((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-colors"
              style={{
                backgroundColor: expireAfterCurrentStage
                  ? 'rgba(245, 158, 11, 0.16)'
                  : 'var(--wb-elevated, rgba(148,163,184,0.1))',
                color: expireAfterCurrentStage
                  ? 'var(--wb-amber, #F59E0B)'
                  : 'var(--wb-text-muted, #94A3B8)',
                border: `1px solid ${
                  expireAfterCurrentStage
                    ? 'rgba(245, 158, 11, 0.38)'
                    : 'var(--wb-border, rgba(148,163,184,0.18))'
                }`,
              }}
              title={
                currentStageTitle
                  ? `仅在「${currentStageTitle}」阶段内有效`
                  : '仅限本阶段有效 (TTL)'
              }
            >
              <Clock className="h-3 w-3" />
              仅限本阶段 (TTL)
            </button>

            <button
              type="button"
              onClick={() => setFiveMinTtl((v) => !v)}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-colors"
              style={{
                backgroundColor: fiveMinTtl
                  ? 'rgba(59, 130, 246, 0.16)'
                  : 'var(--wb-elevated, rgba(148,163,184,0.1))',
                color: fiveMinTtl
                  ? 'var(--wb-cobalt, #60A5FA)'
                  : 'var(--wb-text-muted, #94A3B8)',
                border: `1px solid ${
                  fiveMinTtl
                    ? 'rgba(59, 130, 246, 0.38)'
                    : 'var(--wb-border, rgba(148,163,184,0.18))'
                }`,
              }}
            >
              <Timer className="h-3 w-3" />
              5分钟过期
            </button>
          </div>

          <button
            type="button"
            disabled={sending || !text.trim()}
            onClick={() => void handleSubmit()}
            className="inline-flex items-center gap-1.5 rounded-lg px-3 py-1 text-[11.5px] font-semibold text-white transition-transform active:scale-95 disabled:opacity-45"
            style={{
              backgroundColor: supersedeTarget
                ? '#6366F1'
                : 'var(--wb-cobalt, #3B82F6)',
            }}
          >
            {sending ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Send className="h-3.5 w-3.5" />
            )}
            <span>{supersedeTarget ? '覆盖发送' : '写入白板'}</span>
          </button>
        </div>
      </div>

      {/* Non-interrupting reassurance line */}
      <div
        className="mt-1.5 flex items-center gap-1.5 text-[10.5px]"
        style={{ color: 'var(--wb-text-muted, #64748B)' }}
      >
        <ShieldCheck
          className="h-3 w-3 shrink-0"
          style={{ color: 'var(--wb-emerald, #10B981)' }}
        />
        <span>
          不打断运行中回合 · 目标角色将在下个检查点主动取阅（取阅前随时可编辑或撤回）
        </span>
      </div>
    </div>
  );
}
