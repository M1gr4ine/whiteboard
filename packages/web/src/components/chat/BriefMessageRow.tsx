import { memo, useEffect, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Loader2,
  RotateCcw,
} from 'lucide-react';
import type {
  BoardEditResponse,
  BoardPost,
  BoardRetractResponse,
  BoardUndoRetractResponse,
  RoleProfile,
  RunDetail,
} from '@whiteboard/protocol';
import { AttachmentGallery } from './AttachmentGallery';
import {
  ChatAvatar,
  computeBriefPullInfo,
  formatQuietRelativeTime,
  getPostBotActivity,
  getRoleAvatarUrl,
  getSpeakerName,
  renderCleanBriefBody,
  resolveHumanBriefView,
  useNowTick,
} from './chatUtils';
import { InlineDecisionCard } from './InlineDecisionCard';
import { clearEditDraft, getEditDraft, setEditDraftValue } from './ephemeralState';

const M3_ENTER_EASE = [0.22, 1, 0.36, 1] as const;

export interface BriefMessageRowProps {
  post: BoardPost;
  runDetail: RunDetail;
  roles: RoleProfile[];
  userAvatarUrl?: string | null;
  isLatestByAuthor: boolean;
  undoDeadlineMs?: number;
  isSwept: boolean;
  sweepTick: number;
  isLight: boolean;
  reducedMotion: boolean;
  onEditPost: (
    seq: number,
    text: string,
  ) => Promise<BoardEditResponse | null | void>;
  onRetractPost: (seq: number) => Promise<BoardRetractResponse | null | void>;
  onUndoRetract: (
    seq: number,
  ) => Promise<BoardUndoRetractResponse | null | void>;
  onRequestSupersede: (post: BoardPost, draft?: string) => void;
  onAnswerDecision: (
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<unknown>;
  onOpenInBoard?: (seq: number) => void;
}

function BriefMessageRowInner({
  post,
  runDetail,
  roles,
  userAvatarUrl,
  isLatestByAuthor,
  undoDeadlineMs: propUndoDeadlineMs,
  isSwept,
  sweepTick,
  isLight,
  reducedMotion,
  onEditPost,
  onRetractPost,
  onUndoRetract,
  onRequestSupersede,
  onAnswerDecision,
  onOpenInBoard,
}: BriefMessageRowProps) {
  const editKey = `${runDetail.run.runId}:${post.seq}`;
  const [isEditing, setIsEditing] = useState(() => getEditDraft(editKey) !== undefined);
  const [editDraft, setEditDraft] = useState(() => getEditDraft(editKey) ?? post.body);
  const [editFocused, setEditFocused] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editNotice, setEditNotice] = useState<string | null>(null);
  const [dissolving, setDissolving] = useState(false);
  const [localUndoDeadline, setLocalUndoDeadline] = useState<
    number | undefined
  >(undefined);
  const [undoing, setUndoing] = useState(false);
  const [historyExpanded, setHistoryExpanded] = useState(false);

  useEffect(() => {
    if (!isEditing) {
      setEditDraft(post.body);
    }
  }, [post.body, isEditing]);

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

  const needsUndoTick =
    isRetracted &&
    effectiveUndoDeadline !== undefined &&
    effectiveUndoDeadline > Date.now() - 500;

  const now = useNowTick(needsUndoTick, 250);
  const undoRemainingMs =
    isRetracted && effectiveUndoDeadline
      ? Math.max(0, effectiveUndoDeadline - now)
      : 0;
  const showUndoSnackbar = isRetracted && undoRemainingMs > 0;

  const members = runDetail.members;
  const pullInfo = computeBriefPullInfo(post, members);
  const isUserPost = post.authorRole === 'user';
  const isSystemPost = post.authorRole === 'system';
  const authorMember = members.find((m) => m.roleId === post.authorRole);
  const authorClient = authorMember?.effectiveClient ?? 'antigravity';
  const speakerName = getSpeakerName(
    post.authorRole,
    roles,
    authorMember?.templateRoleId,
  );
  const authorAvatarUrl = getRoleAvatarUrl(
    post.authorRole,
    roles,
    authorMember?.templateRoleId,
  );
  const briefView = resolveHumanBriefView(post);
  const hasAttachments = Array.isArray(post.attachments) && post.attachments.length > 0;
  const botActivity = getPostBotActivity(
    post,
    authorMember,
    runDetail,
    isLatestByAuthor,
  );

  // At most ONE tiny status chip when genuinely meaningful
  const statusChip = (() => {
    if (post.kind === 'decision' && post.decision) {
      return null; // InlineDecisionCard carries its own calm status chip
    }
    if (post.statusTag === 'done' || post.statusTag === 'approved') {
      return {
        label: '已完成',
        bg: 'var(--m3-status-done-container)',
        fg: 'var(--m3-status-done)',
      };
    }
    if (
      post.statusTag === 'changes-requested' ||
      post.statusTag === 'blocked'
    ) {
      return {
        label: '待调整',
        bg: 'var(--m3-status-waiting-container)',
        fg: 'var(--m3-status-waiting)',
      };
    }
    if (post.supersedesSeq !== null) {
      return {
        label: '已更新',
        bg: 'var(--md-sys-color-secondary-container)',
        fg: 'var(--md-sys-color-on-secondary-container)',
      };
    }
    return null;
  })();

  const handleSaveEdit = async () => {
    const trimmed = editDraft.trim();
    if ((!trimmed && !hasAttachments) || savingEdit) return;
    setSavingEdit(true);
    setEditNotice(null);
    try {
      const res = await onEditPost(post.seq, trimmed);
      if (res === null) { setEditNotice('保存失败，修改仍保留'); return; }
      if (res && typeof res === 'object' && 'ok' in res && res.ok === false) {
        if (res.code === 'ALREADY_PULLED') {
          setEditNotice('成员已读取此简报，可改为发送更新');
          return;
        }
        setEditNotice(res.message || '保存失败');
        return;
      }
      clearEditDraft(editKey);
      setIsEditing(false);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleRetract = async () => {
    if (dissolving) return;
    setDissolving(true);
    setEditNotice(null);
    try {
      const res = await onRetractPost(post.seq);
      if (res && typeof res === 'object' && 'ok' in res) {
        if (res.ok === false) {
          setDissolving(false);
          if (res.code === 'ALREADY_PULLED') {
            setEditNotice('成员已读取，无法撤回，可改为发送更新');
          } else {
            setEditNotice(res.message || '撤回失败');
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

  const showDecisionCard = post.kind === 'decision' && Boolean(post.decision);

  // System event notices render quietly centered (tinted clearly on driver/turn errors),
  // while system decision cards must render InlineDecisionCard so the user can choose an option.
  if (isSystemPost && !isRetracted && !showDecisionCard) {
    const isErrorNotice =
      post.body.includes('失败') ||
      post.body.includes('异常') ||
      post.body.includes('错误') ||
      post.body.toLowerCase().includes('error');
    return (
      <div
        data-post-seq={post.seq}
        className="my-2 flex justify-center px-4 text-center"
      >
        <span
          className="max-w-[85%] rounded-[12px] px-3 py-1.5 text-[12px] leading-relaxed"
          style={{
            backgroundColor: isErrorNotice
              ? 'var(--md-sys-color-error-container)'
              : 'var(--md-sys-color-surface-container-low)',
            color: isErrorNotice
              ? 'var(--md-sys-color-on-error-container)'
              : 'var(--md-sys-color-on-surface-variant)',
          }}
        >
          {post.body}
        </span>
      </div>
    );
  }

  const isFolded = (isSuperseded || isExpired) && !historyExpanded;
  const canShowHoverActions =
    !isEditing &&
    !isSuperseded &&
    !isExpired &&
    !isRetracted &&
    post.kind !== 'spec' &&
    post.kind !== 'decision' &&
    !isSystemPost;

  return (
    <motion.article
      data-post-seq={post.seq}
      initial={
        reducedMotion
          ? false
          : { opacity: 0, y: post.supersedesSeq !== null ? 8 : 4 }
      }
      animate={{ opacity: 1, y: 0 }}
      transition={{
        duration: reducedMotion ? 0 : post.supersedesSeq !== null ? 0.24 : 0.18,
        ease: M3_ENTER_EASE,
      }}
      className="group relative"
    >
      {/* Retract dissolve + height collapse (`210ms`) */}
      <div
        className="wb-accordion"
        data-collapsed={isRetracted ? 'true' : 'false'}
      >
        <div className="wb-accordion-inner">
          <div
            style={{
              transform:
                dissolving && !isRetracted ? 'scale(0.97)' : 'scale(1)',
              opacity: dissolving && !isRetracted ? 0 : 1,
              transition: reducedMotion
                ? 'none'
                : 'transform 170ms ease-out, opacity 170ms ease-out',
            }}
          >
            {/* Superseded / Expired subtle 1-line link */}
            {(isSuperseded || isExpired) && (
              <div
                className={`flex ${isUserPost ? 'justify-end' : 'justify-start pl-[46px]'}`}
              >
                <button
                  type="button"
                  onClick={() => setHistoryExpanded((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-[10px] px-2 py-1 text-[12px] transition-colors"
                  style={{
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  {historyExpanded ? (
                    <ChevronDown size={13} />
                  ) : (
                    <ChevronRight size={13} />
                  )}
                  <span>
                    {isSuperseded
                      ? historyExpanded
                        ? '收起原简报'
                        : '已更新 · 查看原简报'
                      : historyExpanded
                        ? '收起过期简报'
                        : '已过期 · 查看原简报'}
                  </span>
                </button>
              </div>
            )}

            {/* Main Brief Row (folds via grid-template-rows: 1fr -> 0fr when superseded) */}
            <div
              className="wb-accordion"
              data-collapsed={isFolded ? 'true' : 'false'}
              style={{
                opacity: isFolded ? 0 : isSuperseded || isExpired ? 0.72 : 1,
              }}
            >
              <div className="wb-accordion-inner">
                {showDecisionCard && post.decision ? (
                  <div className="max-w-[92%]">
                    <InlineDecisionCard
                      runId={runDetail.run.runId}
                      seq={post.seq}
                      decision={post.decision}
                      speakerName={speakerName}
                      authorClient={authorClient}
                      avatarUrl={authorAvatarUrl}
                      timeLabel={formatQuietRelativeTime(post.createdAtMs)}
                      isLight={isLight}
                      reducedMotion={reducedMotion}
                      onAnswerDecision={onAnswerDecision}
                      onOpenInBoard={onOpenInBoard}
                    />
                    {hasAttachments && (
                      <div className="pl-2">
                        <AttachmentGallery
                          key={`${runDetail.run.runId}:${post.seq}`}
                          runId={runDetail.run.runId}
                          postSeq={post.seq}
                          attachments={post.attachments}
                          reducedMotion={reducedMotion}
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <div
                    className={`flex items-start gap-3 ${
                      isUserPost ? 'flex-row-reverse' : 'flex-row'
                    }`}
                  >
                    {/* Avatar: 36×36 overflow-hidden frame with inset 24px bot (animated ONLY when working) or custom uploaded avatar */}
                    {isUserPost ? (
                      <ChatAvatar
                        avatarUrl={userAvatarUrl}
                        monogram="你"
                        name="你"
                        frameSize={36}
                        botSize={24}
                        activity="idle"
                        isLight={isLight}
                        reducedMotion={reducedMotion}
                        className="mt-0.5"
                      />
                    ) : (
                      <ChatAvatar
                        client={authorClient}
                        avatarUrl={authorAvatarUrl}
                        name={speakerName}
                        frameSize={36}
                        botSize={24}
                        activity={botActivity}
                        isLight={isLight}
                        reducedMotion={reducedMotion}
                        className="mt-0.5"
                      />
                    )}

                    {/* Message Column */}
                    <div
                      className={`wb-brief-column min-w-0 ${
                        isUserPost
                          ? 'flex max-w-[78%] flex-col items-end'
                          : 'flex max-w-[86%] flex-1 flex-col items-start'
                      }`}
                    >
                      {/* Quiet Header: Speaker Name + Relative Time + at most ONE status chip */}
                      <div
                        className={`wb-brief-meta mb-1 flex flex-wrap items-center gap-2 px-0.5 ${
                          isUserPost ? 'flex-row-reverse' : 'flex-row'
                        }`}
                      >
                        <span
                          className="text-[12.5px] font-medium"
                          style={{ color: 'var(--md-sys-color-on-surface)' }}
                        >
                          {speakerName}
                        </span>

                        <span
                          className="text-[11.5px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {formatQuietRelativeTime(post.createdAtMs)}
                        </span>

                        {statusChip ? (
                          <span
                            className="rounded-[6px] px-1.5 py-0.5 text-[10.5px] font-medium leading-none"
                            style={{
                              backgroundColor: statusChip.bg,
                              color: statusChip.fg,
                            }}
                          >
                            {statusChip.label}
                          </span>
                        ) : null}

                        {post.status === 'edited' && !statusChip ? (
                          <span
                            className="text-[11px]"
                            style={{
                              color: 'var(--md-sys-color-on-surface-variant)',
                            }}
                          >
                            已编辑
                          </span>
                        ) : null}

                        {/* Unread breathing dot <-> quiet read indicator on user briefs */}
                        {isUserPost && !isSuperseded && !isExpired && (
                          <AnimatePresence mode="wait" initial={false}>
                            {pullInfo.canEditInPlace ? (
                              <motion.span
                                key="unread-dot"
                                initial={reducedMotion ? false : { opacity: 0 }}
                                animate={{ opacity: 1 }}
                                exit={
                                  reducedMotion ? undefined : { opacity: 0 }
                                }
                                transition={{
                                  duration: reducedMotion ? 0 : 0.15,
                                }}
                                className="inline-flex items-center"
                                title="成员尚未读取，可编辑或撤回"
                              >
                                <span
                                  className={`h-1.5 w-1.5 rounded-[3px] ${
                                    reducedMotion ? '' : 'wb-animate-breathe'
                                  }`}
                                  style={{
                                    backgroundColor:
                                      'var(--md-sys-color-primary)',
                                  }}
                                />
                              </motion.span>
                            ) : pullInfo.isReadByAnyTarget ? (
                              <motion.span
                                key="read-check"
                                initial={reducedMotion ? false : { opacity: 0 }}
                                animate={{ opacity: 1 }}
                                exit={
                                  reducedMotion ? undefined : { opacity: 0 }
                                }
                                transition={{
                                  duration: reducedMotion ? 0 : 0.15,
                                }}
                                className="inline-flex items-center gap-0.5 text-[11px]"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                                title={`已读：${pullInfo.pulledByRoleIds
                                  .map((id) => getSpeakerName(id, roles))
                                  .join('、')}`}
                              >
                                <Check
                                  size={12}
                                  style={{ color: 'var(--m3-status-done)' }}
                                />
                              </motion.span>
                            ) : null}
                          </AnimatePresence>
                        )}
                      </div>

                      {/* Clean Human Brief Bubble */}
                      <div
                        data-author={isUserPost ? 'user' : 'agent'}
                        className={`relative overflow-hidden px-4 py-2.5 text-[14px] leading-[1.6] ${
                          isUserPost
                            ? 'rounded-[18px] rounded-tr-[6px]'
                            : 'rounded-[18px] rounded-tl-[6px]'
                        }`}
                        style={{
                          backgroundColor: isUserPost
                            ? 'var(--md-sys-color-primary-container)'
                            : 'var(--wb-brief-bg, var(--md-sys-color-surface-container-low))',
                          color: isUserPost
                            ? 'var(--md-sys-color-on-primary-container)'
                            : 'var(--md-sys-color-on-surface)',
                          border: isUserPost
                            ? 'none'
                            : 'var(--wb-brief-border, 1px solid var(--md-sys-color-outline-variant))',
                        }}
                      >
                        {/* Read sheen sweep (`360ms` GPU opacity gradient) when Pull-Horizon passes */}
                        {isSwept && !reducedMotion && (
                          <div
                            key={`sheen-${sweepTick}`}
                            aria-hidden="true"
                            className="wb-animate-sheen pointer-events-none absolute inset-0"
                            style={{
                              background:
                                'linear-gradient(105deg, transparent 15%, var(--md-sys-color-primary) 50%, transparent 85%)',
                              opacity: 0.22,
                            }}
                          />
                        )}

                        {isEditing ? (
                          <div className="w-full min-w-0 space-y-2">
                            <textarea
                              value={editDraft}
                              onChange={(e) => { setEditDraft(e.target.value); setEditDraftValue(editKey, e.target.value); }}
                              onFocus={() => setEditFocused(true)}
                              onBlur={() => setEditFocused(false)}
                              rows={3}
                              autoFocus
                              className="wb-plain-input w-full resize-none rounded-[12px] px-3 py-2 text-[13.5px] leading-relaxed outline-none focus:outline-none focus-visible:outline-none"
                              style={{
                                backgroundColor:
                                  'var(--md-sys-color-surface-container-lowest)',
                                color: 'var(--md-sys-color-on-surface)',
                                border: `1px solid ${
                                  editFocused
                                    ? 'var(--md-sys-color-outline)'
                                    : 'var(--md-sys-color-outline-variant)'
                                }`,
                                outline: 'none',
                                boxShadow: 'none',
                                transition: 'border-color 150ms ease',
                              }}
                              onKeyDown={(e) => {
                                if (
                                  (e.metaKey || e.ctrlKey) &&
                                  e.key === 'Enter'
                                ) {
                                  e.preventDefault();
                                  void handleSaveEdit();
                                }
                                if (e.key === 'Escape') {
                                  setIsEditing(false);
                                  setEditDraft(post.body);
                                  clearEditDraft(editKey);
                                }
                              }}
                            />
                            <div className="flex items-center justify-end gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  setIsEditing(false);
                                  setEditDraft(post.body);
                                  clearEditDraft(editKey);
                                  setEditNotice(null);
                                }}
                                className="rounded-[12px] px-2.5 py-1 text-[12px] font-medium"
                                style={{
                                  color: isUserPost
                                    ? 'var(--md-sys-color-on-primary-container)'
                                    : 'var(--md-sys-color-on-surface-variant)',
                                }}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                disabled={
                                  savingEdit ||
                                  (!editDraft.trim() && !hasAttachments)
                                }
                                onClick={() => void handleSaveEdit()}
                                className="inline-flex items-center gap-1 rounded-[14px] px-3 py-1 text-[12px] font-medium disabled:opacity-45"
                                style={{
                                  backgroundColor:
                                    'var(--md-sys-color-primary)',
                                  color: 'var(--md-sys-color-on-primary)',
                                }}
                              >
                                {savingEdit ? (
                                  <Loader2
                                    size={12}
                                    className="wb-animate-spin"
                                  />
                                ) : null}
                                保存
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="relative break-words">
                            {briefView.displayBody ? (
                              <div>
                                {renderCleanBriefBody(
                                  briefView.displayBody,
                                  roles,
                                  isUserPost,
                                  onOpenInBoard,
                                )}
                              </div>
                            ) : null}

                            {hasAttachments && (
                              <div
                                className={
                                  briefView.displayBody ? '' : '-mt-2'
                                }
                              >
                                <AttachmentGallery
                                  key={`${runDetail.run.runId}:${post.seq}`}
                                  runId={runDetail.run.runId}
                                  postSeq={post.seq}
                                  attachments={post.attachments}
                                  isOnPrimaryContainer={isUserPost}
                                  reducedMotion={reducedMotion}
                                />
                              </div>
                            )}

                            {briefView.hasFullBoardDetail && onOpenInBoard && (
                              <div
                                className="mt-2.5 flex items-center justify-between border-t pt-2"
                                style={{
                                  borderColor:
                                    'var(--md-sys-color-outline-variant)',
                                }}
                              >
                                <button
                                  type="button"
                                  data-testid={`open-in-board-${post.seq}`}
                                  onClick={() => onOpenInBoard(post.seq)}
                                  className="m3-interactive -mx-1 inline-flex items-center gap-1 rounded-[8px] px-1.5 py-0.5 text-[12px] font-medium"
                                  style={{
                                    color: 'var(--md-sys-color-primary)',
                                  }}
                                >
                                  <span>
                                    在看板查看完整详情 (#{post.seq})
                                  </span>
                                  <ArrowRight size={12} />
                                </button>
                              </div>
                            )}
                          </div>
                        )}
                      </div>

                      {/* Inline race notice (e.g. ALREADY_PULLED) */}
                      {editNotice ? (
                        <div
                          className="mt-1.5 flex items-center gap-2 rounded-[10px] px-2.5 py-1 text-[12px]"
                          style={{
                            backgroundColor:
                              'var(--m3-status-waiting-container)',
                            color: 'var(--m3-status-waiting)',
                          }}
                        >
                          <span>{editNotice}</span>
                          <button
                            type="button"
                            onClick={() => {
                              setEditNotice(null);
                              onRequestSupersede(post, isEditing ? editDraft : undefined);
                              clearEditDraft(editKey);
                              setIsEditing(false);
                            }}
                            className="font-medium underline"
                          >
                            更新
                          </button>
                        </div>
                      ) : null}

                      {/* Quiet Hover/Focus Timeliness Actions (`编辑`/`撤回` -> swaps to `更新`) */}
                      {canShowHoverActions && (
                        <div
                          className={`wb-brief-actions mt-1 flex items-center gap-1 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover:opacity-100 ${
                            isUserPost ? 'justify-end' : 'justify-start'
                          }`}
                        >
                          {pullInfo.canEditInPlace ? (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditDraft(post.body);
                                  setEditDraftValue(editKey, post.body);
                                  setEditNotice(null);
                                  setIsEditing(true);
                                }}
                                className="m3-interactive rounded-[8px] px-2 py-0.5 text-[11.5px] font-medium"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                onClick={() => void handleRetract()}
                                className="m3-interactive rounded-[8px] px-2 py-0.5 text-[11.5px] font-medium"
                                style={{
                                  color: 'var(--md-sys-color-error)',
                                }}
                              >
                                撤回
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              onClick={() => onRequestSupersede(post)}
                              className="m3-interactive rounded-[8px] px-2 py-0.5 text-[11.5px] font-medium"
                              style={{
                                color: 'var(--md-sys-color-on-surface-variant)',
                              }}
                            >
                              更新
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* Quiet 5s M3 Inverse-Surface Snackbar Strip on Retract */}
      {isRetracted && (
        <motion.div
          initial={reducedMotion ? false : { opacity: 0, y: -4 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: reducedMotion ? 0 : 0.16 }}
          className={`flex ${isUserPost ? 'justify-end' : 'justify-start pl-[46px]'}`}
        >
          {showUndoSnackbar ? (
            <div
              className="inline-flex items-center gap-3 rounded-[12px] px-3.5 py-1.5 text-[12.5px]"
              style={{
                backgroundColor: 'var(--md-sys-color-inverse-surface)',
                color: 'var(--md-sys-color-inverse-on-surface)',
                boxShadow: 'var(--md-sys-elevation-level1)',
              }}
            >
              <span>已撤回</span>
              <button
                type="button"
                disabled={undoing}
                onClick={() => void handleUndo()}
                className="inline-flex items-center gap-1 font-medium disabled:opacity-50"
                style={{ color: 'var(--md-sys-color-inverse-primary)' }}
              >
                <RotateCcw size={12} />
                <span>撤销</span>
              </button>
            </div>
          ) : (
            <span
              className="px-2 py-0.5 text-[11.5px]"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              已撤回
            </span>
          )}
        </motion.div>
      )}
    </motion.article>
  );
}

function areBriefMessageRowPropsEqual(
  prev: BriefMessageRowProps,
  next: BriefMessageRowProps,
): boolean {
  if (
    prev.post !== next.post ||
    prev.roles !== next.roles ||
    prev.userAvatarUrl !== next.userAvatarUrl ||
    prev.isLatestByAuthor !== next.isLatestByAuthor ||
    prev.undoDeadlineMs !== next.undoDeadlineMs ||
    prev.isSwept !== next.isSwept ||
    (next.isSwept && prev.sweepTick !== next.sweepTick) ||
    prev.isLight !== next.isLight ||
    prev.reducedMotion !== next.reducedMotion ||
    prev.onEditPost !== next.onEditPost ||
    prev.onRetractPost !== next.onRetractPost ||
    prev.onUndoRetract !== next.onUndoRetract ||
    prev.onRequestSupersede !== next.onRequestSupersede ||
    prev.onAnswerDecision !== next.onAnswerDecision ||
    prev.onOpenInBoard !== next.onOpenInBoard
  ) {
    return false;
  }
  if (prev.runDetail === next.runDetail) {
    return true;
  }
  // Historical rows (`!isLatestByAuthor`) only read `runDetail.members` (pull horizon & speaker)
  // and `runDetail.run.runId` (attachment key); new post appends never invalidate them.
  if (
    !next.isLatestByAuthor &&
    prev.runDetail.members === next.runDetail.members &&
    prev.runDetail.run.runId === next.runDetail.run.runId
  ) {
    return true;
  }
  return false;
}

export const BriefMessageRow = memo(
  BriefMessageRowInner,
  areBriefMessageRowPropsEqual,
);
