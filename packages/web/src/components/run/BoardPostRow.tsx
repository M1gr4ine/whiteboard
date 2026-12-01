import { useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  CornerDownRight,
  Edit3,
  Loader2,
  Pin,
  RefreshCw,
  RotateCcw,
  Trash2,
  X,
} from 'lucide-react';
import type {
  BoardEditResponse,
  BoardPost,
  BoardRetractResponse,
  BoardRunMember,
  BoardUndoRetractResponse,
  RoleProfile,
} from '@whiteboard/protocol';
import { BoardDecisionCard } from './BoardDecisionCard';
import {
  computePostPullInfo,
  FadeRing,
  formatRelativeTime,
  formatStatusTag,
  getClientVisual,
  getRoleAccent,
  renderRichPostBody,
  useNowTick,
} from './runUtils';

const ENTER_EASE = [0.2, 0.7, 0.2, 1] as const;

export interface BoardPostRowProps {
  post: BoardPost;
  members: BoardRunMember[];
  roles: RoleProfile[];
  currentStageId: string | null;
  undoDeadlineMs?: number;
  isSwept: boolean;
  sweepTick: number;
  isHighlighted: boolean;
  reducedMotion: boolean;
  onEditPost: (seq: number, text: string) => Promise<BoardEditResponse | null | void>;
  onRetractPost: (seq: number) => Promise<BoardRetractResponse | null | void>;
  onUndoRetract: (seq: number) => Promise<BoardUndoRetractResponse | null | void>;
  onRequestSupersede: (post: BoardPost) => void;
  onAnswerDecision: (
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<unknown>;
  onCiteSeq?: (seq: number) => void;
}

export function BoardPostRow({
  post,
  members,
  roles,
  currentStageId,
  undoDeadlineMs: propUndoDeadlineMs,
  isSwept,
  sweepTick,
  isHighlighted,
  reducedMotion,
  onEditPost,
  onRetractPost,
  onUndoRetract,
  onRequestSupersede,
  onAnswerDecision,
  onCiteSeq,
}: BoardPostRowProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(post.body);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [dissolving, setDissolving] = useState(false);
  const [localUndoDeadline, setLocalUndoDeadline] = useState<number | undefined>(
    undefined,
  );
  const [undoing, setUndoing] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState(false);

  useEffect(() => {
    if (!isEditing) {
      setEditDraft(post.body);
    }
  }, [post.body, isEditing]);

  // Reset dissolving when post recovers (e.g. via Undo Retract)
  useEffect(() => {
    if (post.status !== 'retracted') {
      setDissolving(false);
    }
  }, [post.status]);

  const effectiveUndoDeadline = propUndoDeadlineMs ?? localUndoDeadline;

  const isSuperseded =
    post.status === 'superseded' || post.supersededBySeq !== null;
  const isRetracted = post.status === 'retracted';
  const isExpired = post.status === 'expired';
  const hasTimedTtl =
    Boolean(post.expiresAtMs) &&
    (post.status === 'active' || post.status === 'edited');
  const needsTick =
    hasTimedTtl ||
    (isRetracted &&
      effectiveUndoDeadline !== undefined &&
      effectiveUndoDeadline > Date.now() - 600);

  const now = useNowTick(needsTick, 250);

  const pullInfo = computePostPullInfo(post, members);
  const authorMember = members.find((m) => m.roleId === post.authorRole);
  const authorClientVis = authorMember
    ? getClientVisual(authorMember.effectiveClient)
    : null;
  const authorAccent = getRoleAccent(
    post.authorRole,
    roles,
    authorMember?.effectiveClient,
  );
  const isUserPost = post.authorRole === 'user';
  const isSystemPost = post.authorRole === 'system';

  const statusTagInfo = post.statusTag ? formatStatusTag(post.statusTag) : null;

  // Undo strip window calculation
  const undoRemainingMs =
    isRetracted && effectiveUndoDeadline
      ? Math.max(0, effectiveUndoDeadline - now)
      : 0;
  const showUndoStrip = isRetracted && undoRemainingMs > 0;

  // TTL FadeRing calculation
  let ttlProgress: number | null = null;
  let ttlLabel: string | null = null;
  if (post.expiresAtMs && !isExpired && !isRetracted && !isSuperseded) {
    const remaining = Math.max(0, post.expiresAtMs - now);
    const total = Math.max(30_000, post.expiresAtMs - post.createdAtMs);
    ttlProgress = Math.max(0, Math.min(1, remaining / total));
    const remSec = Math.ceil(remaining / 1000);
    const min = Math.floor(remSec / 60);
    const sec = remSec % 60;
    ttlLabel = min > 0 ? `${min}:${String(sec).padStart(2, '0')}` : `${sec}s`;
  } else if (
    post.expireAfterStageId &&
    !isExpired &&
    !isRetracted &&
    !isSuperseded
  ) {
    ttlProgress = post.expireAfterStageId === currentStageId ? 0.72 : 0.15;
    ttlLabel = '仅限本阶段';
  }

  const handleSaveEdit = async () => {
    const trimmed = editDraft.trim();
    if (!trimmed || savingEdit) return;
    setSavingEdit(true);
    setEditError(null);
    try {
      const res = await onEditPost(post.seq, trimmed);
      if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
        if (res.code === 'ALREADY_PULLED') {
          setEditError('目标角色刚刚取阅了此帖，已切换为只读；可使用「覆盖更新」');
          setIsEditing(false);
          return;
        }
        setEditError(res.message || '编辑失败');
        return;
      }
      setIsEditing(false);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleRetract = async () => {
    if (dissolving) return;
    setDissolving(true);
    setEditError(null);
    try {
      const res = await onRetractPost(post.seq);
      if (res && typeof res === 'object' && 'ok' in res) {
        if (res.ok === false) {
          setDissolving(false);
          if (res.code === 'ALREADY_PULLED') {
            setEditError('目标角色已取阅此帖无法撤回，请改用「覆盖更新」');
          } else {
            setEditError(res.message || '撤回失败');
          }
          return;
        }
        if ('undoDeadlineMs' in res && typeof res.undoDeadlineMs === 'number') {
          setLocalUndoDeadline(res.undoDeadlineMs);
        } else {
          setLocalUndoDeadline(Date.now() + 5_000);
        }
      } else {
        setLocalUndoDeadline(Date.now() + 5_000);
      }
    } catch {
      setDissolving(false);
    }
  };

  const handleUndo = async () => {
    if (undoing) return;
    setUndoing(true);
    try {
      await onUndoRetract(post.seq);
      setLocalUndoDeadline(undefined);
    } finally {
      setUndoing(false);
    }
  };

  // Collapsed body state for superseded / expired posts (grid-template-rows: 1fr <-> 0fr)
  const isAccordionCollapsed = (isSuperseded || isExpired) && !historyExpanded;
  const cardCollapsedForRetract = isRetracted;

  return (
    <motion.article
      data-post-seq={post.seq}
      initial={
        reducedMotion
          ? false
          : post.supersedesSeq !== null
            ? { opacity: 0, y: 8 }
            : { opacity: 0, y: 4 }
      }
      animate={{ opacity: 1, y: 0 }}
      transition={{
        duration: reducedMotion ? 0 : post.supersedesSeq !== null ? 0.26 : 0.18,
        ease: ENTER_EASE,
      }}
      className="relative"
    >
      {/* Motion #2c: Retract Dissolve -> height collapse (`210ms`) */}
      <div
        style={{
          display: 'grid',
          gridTemplateRows: cardCollapsedForRetract ? '0fr' : '1fr',
          transition: reducedMotion
            ? 'none'
            : 'grid-template-rows 210ms cubic-bezier(0.22, 1, 0.36, 1)',
        }}
      >
        <div className="overflow-hidden">
          <div
            className="relative overflow-hidden rounded-xl"
            style={{
              backgroundColor: isHighlighted
                ? 'rgba(59, 130, 246, 0.13)'
                : post.kind === 'spec'
                  ? 'rgba(59, 130, 246, 0.08)'
                  : isUserPost
                    ? 'rgba(59, 130, 246, 0.06)'
                    : 'var(--wb-surface, rgba(22,28,39,0.88))',
              border: `1px solid ${
                isHighlighted
                  ? 'var(--wb-cobalt, #3B82F6)'
                  : post.kind === 'decision' && !post.decision?.resolution
                    ? 'rgba(245, 158, 11, 0.46)'
                    : isUserPost && pullInfo.canEditInPlace
                      ? 'rgba(59, 130, 246, 0.34)'
                      : 'var(--wb-border, rgba(148,163,184,0.17))'
              }`,
              transform: dissolving && !isRetracted ? 'scale(0.97)' : 'scale(1)',
              opacity:
                dissolving && !isRetracted
                  ? 0
                  : isAccordionCollapsed
                    ? 0.55
                    : isSuperseded || isExpired
                      ? 0.88
                      : 1,
              transition: reducedMotion
                ? 'none'
                : 'transform 170ms ease-out, opacity 170ms ease-out, border-color 180ms ease, background-color 220ms ease',
            }}
          >
            {/* Motion #1: Read-Sheen Sweep across card when Pull-Horizon cursor glides past (360ms GPU) */}
            {isSwept && !reducedMotion && (
              <motion.div
                key={`sheen-${sweepTick}`}
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-10"
                style={{
                  background:
                    'linear-gradient(105deg, transparent 15%, rgba(16, 185, 129, 0.18) 48%, rgba(59, 130, 246, 0.14) 55%, transparent 82%)',
                }}
                initial={{ x: '-105%', opacity: 0.9 }}
                animate={{ x: '105%', opacity: 0 }}
                transition={{ duration: 0.36, ease: [0.2, 0.8, 0.2, 1] }}
              />
            )}

            {/* Supersede / Expired 1-line collapsed accordion header */}
            {(isSuperseded || isExpired) && (
              <button
                type="button"
                onClick={() => setHistoryExpanded((v) => !v)}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-[11.5px]"
                style={{
                  color: 'var(--wb-text-secondary, #94A3B8)',
                }}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  {historyExpanded ? (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <span
                    data-flight-post-seq={post.seq}
                    className="rounded px-1.5 py-0.5 font-mono text-[10.5px] font-semibold"
                    style={{
                      backgroundColor: 'var(--wb-elevated, rgba(148,163,184,0.14))',
                      color: 'var(--wb-text-muted, #64748B)',
                    }}
                  >
                    #{post.seq}
                  </span>
                  {isSuperseded ? (
                    <span className="inline-flex items-center gap-1 truncate">
                      <CornerDownRight className="h-3 w-3 shrink-0" />
                      <span>
                        已被{' '}
                        {post.supersededBySeq ? (
                          <strong
                            className="font-mono underline decoration-dotted"
                            style={{ color: 'var(--wb-cobalt, #60A5FA)' }}
                            onClick={(e) => {
                              if (post.supersededBySeq) {
                                e.stopPropagation();
                                onCiteSeq?.(post.supersededBySeq);
                              }
                            }}
                          >
                            #{post.supersededBySeq}
                          </strong>
                        ) : (
                          '新帖'
                        )}{' '}
                        覆盖更新（{historyExpanded ? '收起历史' : '点击展开历史'}）
                      </span>
                    </span>
                  ) : (
                    <span className="inline-flex items-center gap-1 truncate">
                      <Clock className="h-3 w-3 shrink-0" />
                      <span>
                        已过时效失效（{historyExpanded ? '收起' : '点击展开'}）
                      </span>
                    </span>
                  )}
                </span>

                <span
                  className="shrink-0 font-mono text-[10px]"
                  style={{ color: 'var(--wb-text-muted, #64748B)' }}
                >
                  {isUserPost ? '你' : `@${post.authorRole}`}
                </span>
              </button>
            )}

            {/* Motion #2b: Main card body collapses smoothly via `grid-template-rows: 1fr -> 0fr` (240ms) */}
            <div
              style={{
                display: 'grid',
                gridTemplateRows: isAccordionCollapsed ? '0fr' : '1fr',
                transition: reducedMotion
                  ? 'none'
                  : 'grid-template-rows 240ms cubic-bezier(0.22, 1, 0.36, 1)',
              }}
            >
              <div className="overflow-hidden">
                <div
                  className="px-3.5 py-2.5"
                  style={
                    isSuperseded || isExpired
                      ? {
                          borderTop:
                            '1px dashed var(--wb-border, rgba(148,163,184,0.2))',
                        }
                      : undefined
                  }
                >
                  {/* Header line: #seq anchor + Author + StatusTag + Supersedes badge + Timeliness Pill */}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      {/* Breathing cobalt dot for unpulled editable @user posts (2.4s GPU) */}
                      {isUserPost && pullInfo.canEditInPlace && !isSuperseded && (
                        <motion.span
                          aria-label="尚未被角色取阅"
                          className="h-2 w-2 shrink-0 rounded-full"
                          style={{ backgroundColor: 'var(--wb-cobalt, #3B82F6)' }}
                          animate={
                            reducedMotion
                              ? undefined
                              : { opacity: [0.4, 1, 0.4], scale: [0.88, 1.16, 0.88] }
                          }
                          transition={{
                            duration: 2.4,
                            repeat: Infinity,
                            ease: 'easeInOut',
                          }}
                        />
                      )}

                      {/* `#seq` anchor badge (FlightPaper launches from here!) */}
                      {!isSuperseded && !isExpired && (
                        <span
                          data-flight-post-seq={post.seq}
                          className="inline-flex items-center rounded px-1.5 py-0.5 font-mono text-[10.5px] font-bold"
                          style={{
                            backgroundColor:
                              post.kind === 'spec'
                                ? 'var(--wb-cobalt-soft, rgba(59, 130, 246, 0.18))'
                                : 'var(--wb-active, rgba(148,163,184,0.14))',
                            color:
                              post.kind === 'spec'
                                ? 'var(--wb-cobalt, #3B82F6)'
                                : 'var(--wb-text-secondary, #CBD5E1)',
                          }}
                        >
                          #{post.seq}
                        </span>
                      )}

                      {/* Author identity */}
                      <span
                        className="inline-flex items-center gap-1 font-mono text-[12px] font-semibold"
                        style={{ color: authorAccent }}
                      >
                        {isUserPost
                          ? '你 (@user)'
                          : isSystemPost
                            ? '系统 (Whiteboard)'
                            : `@${post.authorRole}`}
                      </span>

                      {authorClientVis ? (
                        <span
                          className="rounded px-1 py-0.5 text-[9.5px] font-medium"
                          style={{
                            backgroundColor: authorClientVis.softBg,
                            color: authorClientVis.color,
                          }}
                        >
                          {authorClientVis.label}
                        </span>
                      ) : null}

                      {/* Explicit Supersedes badge */}
                      {post.supersedesSeq !== null && (
                        <button
                          type="button"
                          onClick={() => onCiteSeq?.(post.supersedesSeq!)}
                          className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold transition-transform active:scale-95"
                          style={{
                            backgroundColor: 'rgba(99, 102, 241, 0.14)',
                            color: '#6366F1',
                            border: '1px solid rgba(99, 102, 241, 0.34)',
                          }}
                          title={`覆盖更新自 #${post.supersedesSeq}`}
                        >
                          <RefreshCw className="h-2.5 w-2.5" />
                          <span>覆盖 #{post.supersedesSeq}</span>
                        </button>
                      )}

                      {/* Status tag pill ([done], [approved], [changes-requested], [blocked]) */}
                      {statusTagInfo && (
                        <span
                          className="rounded-md px-1.5 py-0.5 font-mono text-[10px] font-semibold"
                          style={{
                            backgroundColor: statusTagInfo.bg,
                            color: statusTagInfo.color,
                            border: `1px solid ${statusTagInfo.border}`,
                          }}
                        >
                          {statusTagInfo.label}
                        </span>
                      )}

                      {post.status === 'edited' && (
                        <span
                          className="text-[10px]"
                          style={{ color: 'var(--wb-text-muted, #64748B)' }}
                        >
                          已编辑
                        </span>
                      )}

                      <span
                        className="text-[10.5px]"
                        style={{ color: 'var(--wb-text-muted, #64748B)' }}
                      >
                        {formatRelativeTime(post.createdAtMs)}
                      </span>
                    </div>

                    {/* Right side: Timeliness Pill (`160ms` crossfade Editable <-> Pulled) + TTL FadeRing */}
                    {!isSuperseded &&
                      !isExpired &&
                      post.kind !== 'spec' &&
                      !isSystemPost && (
                        <div className="flex items-center gap-1.5">
                          {ttlProgress !== null && ttlLabel && (
                            <span
                              className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 font-mono text-[10px]"
                              style={{
                                backgroundColor:
                                  'var(--wb-elevated, rgba(148,163,184,0.12))',
                                color: 'var(--wb-text-secondary, #94A3B8)',
                              }}
                              title={
                                post.expiresAtMs
                                  ? '定时过期倒计时'
                                  : '当前阶段结束后自动失效'
                              }
                            >
                              <FadeRing
                                progress={ttlProgress}
                                size={13}
                                color={
                                  post.expireAfterStageId
                                    ? 'var(--wb-amber, #F59E0B)'
                                    : 'var(--wb-cobalt, #3B82F6)'
                                }
                              />
                              <span>{ttlLabel}</span>
                            </span>
                          )}

                          <AnimatePresence mode="wait" initial={false}>
                            {pullInfo.canEditInPlace ? (
                              <motion.span
                                key="editable"
                                initial={reducedMotion ? false : { opacity: 0 }}
                                animate={{ opacity: 1 }}
                                exit={reducedMotion ? undefined : { opacity: 0 }}
                                transition={{ duration: reducedMotion ? 0 : 0.16 }}
                                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold"
                                style={{
                                  backgroundColor: 'rgba(59, 130, 246, 0.14)',
                                  color: 'var(--wb-cobalt, #60A5FA)',
                                  border: '1px solid rgba(59, 130, 246, 0.32)',
                                }}
                              >
                                <Pin className="h-2.5 w-2.5" />
                                <span>未取阅 · 可编辑</span>
                              </motion.span>
                            ) : pullInfo.pulledByRoleIds.length > 0 ? (
                              <motion.span
                                key="pulled"
                                initial={reducedMotion ? false : { opacity: 0 }}
                                animate={{ opacity: 1 }}
                                exit={reducedMotion ? undefined : { opacity: 0 }}
                                transition={{ duration: reducedMotion ? 0 : 0.16 }}
                                className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold"
                                style={{
                                  backgroundColor: 'rgba(16, 185, 129, 0.13)',
                                  color: 'var(--wb-emerald, #10B981)',
                                  border: '1px solid rgba(16, 185, 129, 0.32)',
                                }}
                                title={`已取阅角色：${pullInfo.pulledByRoleIds.map((r) => `@${r}`).join(', ')}`}
                              >
                                <Check className="h-2.5 w-2.5" strokeWidth={3} />
                                <span>
                                  {pullInfo.pulledByRoleIds.length === 1
                                    ? `@${pullInfo.pulledByRoleIds[0]} 已取阅`
                                    : `@${pullInfo.pulledByRoleIds[0]} 等${pullInfo.pulledByRoleIds.length}人已取阅`}
                                </span>
                              </motion.span>
                            ) : null}
                          </AnimatePresence>
                        </div>
                      )}
                  </div>

                  {/* Body or Inline Edit Textarea */}
                  {isEditing ? (
                    <div className="mt-2 space-y-2">
                      <textarea
                        value={editDraft}
                        onChange={(e) => setEditDraft(e.target.value)}
                        rows={3}
                        autoFocus
                        className="w-full resize-none rounded-lg px-2.5 py-2 text-[12.5px] leading-relaxed outline-none"
                        style={{
                          backgroundColor: 'var(--wb-canvas, #0B0E14)',
                          color: 'var(--wb-text, #F1F5F9)',
                          border: '1px solid var(--wb-cobalt, #3B82F6)',
                        }}
                        onKeyDown={(e) => {
                          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                            e.preventDefault();
                            void handleSaveEdit();
                          }
                          if (e.key === 'Escape') {
                            setIsEditing(false);
                            setEditDraft(post.body);
                          }
                        }}
                      />
                      <div className="flex items-center justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setIsEditing(false);
                            setEditDraft(post.body);
                            setEditError(null);
                          }}
                          className="inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11px]"
                          style={{
                            color: 'var(--wb-text-secondary, #94A3B8)',
                          }}
                        >
                          <X className="h-3 w-3" />
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={savingEdit || !editDraft.trim()}
                          onClick={() => void handleSaveEdit()}
                          className="inline-flex items-center gap-1 rounded-md px-3 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                          style={{
                            backgroundColor: 'var(--wb-cobalt, #3B82F6)',
                          }}
                        >
                          {savingEdit ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Check className="h-3 w-3" />
                          )}
                          保存原地修改
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      className="mt-1.5 text-[12.5px] leading-relaxed"
                      style={{ color: 'var(--wb-text, #E2E8F0)' }}
                    >
                      {renderRichPostBody(post.body, {
                        onCiteSeq,
                        roles,
                      })}
                    </div>
                  )}

                  {/* Inline Decision Card (Motion #5) */}
                  {post.kind === 'decision' && post.decision ? (
                    <BoardDecisionCard
                      seq={post.seq}
                      decision={post.decision}
                      reducedMotion={reducedMotion}
                      onAnswerDecision={onAnswerDecision}
                      onCiteSeq={onCiteSeq}
                    />
                  ) : null}

                  {/* Inline error notice (e.g. ALREADY_PULLED race feedback) */}
                  {editError && (
                    <div
                      className="mt-2 flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-[11px]"
                      style={{
                        backgroundColor: 'rgba(245, 158, 11, 0.12)',
                        color: 'var(--wb-amber, #F59E0B)',
                        border: '1px solid rgba(245, 158, 11, 0.32)',
                      }}
                    >
                      <span>{editError}</span>
                      <button
                        type="button"
                        onClick={() => {
                          setEditError(null);
                          onRequestSupersede(post);
                        }}
                        className="shrink-0 rounded px-2 py-0.5 font-semibold underline"
                      >
                        改用覆盖更新
                      </button>
                    </div>
                  )}

                  {/* Footer action bar: [编辑][撤回] when unpulled -> swaps to [覆盖更新 (Supersede)] when pulled */}
                  {!isEditing &&
                    !isSuperseded &&
                    !isExpired &&
                    post.kind !== 'spec' &&
                    post.kind !== 'decision' &&
                    !isSystemPost && (
                      <div className="mt-2 flex items-center justify-end gap-1.5">
                        <AnimatePresence mode="wait" initial={false}>
                          {pullInfo.canEditInPlace ? (
                            <motion.div
                              key="actions-editable"
                              initial={reducedMotion ? false : { opacity: 0 }}
                              animate={{ opacity: 1 }}
                              exit={reducedMotion ? undefined : { opacity: 0 }}
                              transition={{ duration: reducedMotion ? 0 : 0.16 }}
                              className="flex items-center gap-1.5"
                            >
                              <button
                                type="button"
                                onClick={() => {
                                  setEditDraft(post.body);
                                  setEditError(null);
                                  setIsEditing(true);
                                }}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-colors"
                                style={{
                                  backgroundColor:
                                    'var(--wb-elevated, rgba(148,163,184,0.12))',
                                  color: 'var(--wb-text-secondary, #CBD5E1)',
                                  border:
                                    '1px solid var(--wb-border, rgba(148,163,184,0.2))',
                                }}
                              >
                                <Edit3 className="h-3 w-3" />
                                编辑
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleRetract()}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-colors"
                                style={{
                                  backgroundColor: 'rgba(244, 63, 94, 0.1)',
                                  color: 'var(--wb-rose, #FB7185)',
                                  border: '1px solid rgba(244, 63, 94, 0.28)',
                                }}
                              >
                                <Trash2 className="h-3 w-3" />
                                撤回
                              </button>
                            </motion.div>
                          ) : (
                            <motion.div
                              key="actions-pulled"
                              initial={reducedMotion ? false : { opacity: 0 }}
                              animate={{ opacity: 1 }}
                              exit={reducedMotion ? undefined : { opacity: 0 }}
                              transition={{ duration: reducedMotion ? 0 : 0.16 }}
                            >
                              <button
                                type="button"
                                onClick={() => onRequestSupersede(post)}
                                className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-colors"
                                style={{
                                  backgroundColor:
                                    'var(--wb-elevated, rgba(148,163,184,0.12))',
                                  color: 'var(--wb-text-secondary, #CBD5E1)',
                                  border:
                                    '1px solid var(--wb-border, rgba(148,163,184,0.22))',
                                }}
                              >
                                <RefreshCw className="h-3 w-3" />
                                覆盖更新 (Supersede)
                              </button>
                            </motion.div>
                          )}
                        </AnimatePresence>
                      </div>
                    )}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Motion #2c: 5-second Retract Undo Strip / quiet tombstone */}
      {isRetracted && (
        <motion.div
          initial={reducedMotion ? false : { opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reducedMotion ? 0 : 0.18 }}
          className="flex items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-[11px]"
          style={{
            backgroundColor: showUndoStrip
              ? 'var(--wb-elevated, rgba(30,41,59,0.78))'
              : 'transparent',
            border: showUndoStrip
              ? '1px dashed var(--wb-border-strong, rgba(148,163,184,0.34))'
              : '1px dashed var(--wb-border, rgba(148,163,184,0.15))',
            color: 'var(--wb-text-muted, #94A3B8)',
          }}
        >
          <span className="flex items-center gap-1.5">
            {showUndoStrip && (
              <FadeRing
                progress={Math.min(1, undoRemainingMs / 5_000)}
                size={13}
                color="var(--wb-amber, #F59E0B)"
              />
            )}
            <span className="font-mono font-semibold">#{post.seq}</span>
            <span>已在取阅前撤回</span>
          </span>

          {showUndoStrip ? (
            <button
              type="button"
              disabled={undoing}
              onClick={() => void handleUndo()}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-semibold transition-transform active:scale-95 disabled:opacity-50"
              style={{
                backgroundColor: 'rgba(59, 130, 246, 0.16)',
                color: 'var(--wb-cobalt, #60A5FA)',
                border: '1px solid rgba(59, 130, 246, 0.34)',
              }}
            >
              <RotateCcw className="h-3 w-3" />
              <span>撤销 ({Math.ceil(undoRemainingMs / 1000)}s)</span>
            </button>
          ) : null}
        </motion.div>
      )}
    </motion.article>
  );
}
