import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { LayoutGroup } from 'motion/react';
import {
  ChevronDown,
  ChevronRight,
  FileText,
  MessageSquareText,
  Paperclip,
  Pin,
} from 'lucide-react';
import type {
  BoardEditResponse,
  BoardPost,
  BoardPostRequest,
  BoardPostResponse,
  BoardReadResponse,
  BoardRetractResponse,
  BoardRun,
  BoardRunMember,
  BoardUndoRetractResponse,
  RoleProfile,
} from '@whiteboard/protocol';
import { BoardPostRow } from './BoardPostRow';
import {
  computePullHorizonAnchors,
  PullHorizonGutterCell,
  PullHorizonInlineDivider,
  PullHorizonSummaryBar,
} from './PullHorizonRail';
import { RunBoardComposer } from './RunBoardComposer';
import { renderRichPostBody } from './runUtils';

export interface RunGroupChatProps {
  run: BoardRun;
  posts: BoardPost[];
  members: BoardRunMember[];
  roles: RoleProfile[];
  currentStageTitle: string | null;
  retractedUndoMap?: Record<number, number>;
  sweptSeqs: ReadonlySet<number>;
  sweepTick: number;
  recentlyPulledRoleIds: ReadonlySet<string>;
  highlightedSeq: number | null;
  reducedMotion: boolean;
  onPostMessage: (
    input: Omit<BoardPostRequest, 'runId'>,
  ) => Promise<BoardPostResponse | null | void>;
  onEditPost: (
    seq: number,
    text: string,
  ) => Promise<BoardEditResponse | null | void>;
  onRetractPost: (seq: number) => Promise<BoardRetractResponse | null | void>;
  onUndoRetract: (
    seq: number,
  ) => Promise<BoardUndoRetractResponse | null | void>;
  onPullBoard: (roleId: string) => Promise<BoardReadResponse | null | void>;
  onAnswerDecision: (
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<unknown>;
  onCiteSeq: (seq: number) => void;
}

export function RunGroupChat({
  run,
  posts,
  members,
  roles,
  currentStageTitle,
  retractedUndoMap,
  sweptSeqs,
  sweepTick,
  recentlyPulledRoleIds,
  highlightedSeq,
  reducedMotion,
  onPostMessage,
  onEditPost,
  onRetractPost,
  onUndoRetract,
  onPullBoard,
  onAnswerDecision,
  onCiteSeq,
}: RunGroupChatProps) {
  const [specExpanded, setSpecExpanded] = useState(true);
  const [supersedeTarget, setSupersedeTarget] = useState<BoardPost | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const prevRunIdRef = useRef<string | null>(null);
  const prevLatestSeqRef = useRef<number>(0);

  // Reset supersede banner when switching runs
  useEffect(() => {
    setSupersedeTarget(null);
  }, [run.runId]);

  const sortedPosts = useMemo(
    () => [...posts].sort((a, b) => a.seq - b.seq),
    [posts],
  );

  const specPost = useMemo(
    () => sortedPosts.find((p) => p.kind === 'spec' || p.seq === 1) ?? null,
    [sortedPosts],
  );

  const streamPosts = useMemo(
    () =>
      specPost
        ? sortedPosts.filter((p) => p.seq !== specPost.seq)
        : sortedPosts,
    [sortedPosts, specPost],
  );

  const latestSeq =
    sortedPosts.length > 0 ? sortedPosts[sortedPosts.length - 1].seq : 0;

  // Map each tracked member's `lastPulledSeq` to its stream anchor seq (or 0 for top slot)
  const pullAnchors = useMemo(
    () => computePullHorizonAnchors(streamPosts, members),
    [streamPosts, members],
  );

  const topAnchoredMembers = pullAnchors.get(0) ?? [];

  // Snap to the bottom immediately on initial mount and whenever switching runs,
  // so latest posts (#13 unpulled / #14) and Pull-Horizon boundaries are immediately in view.
  useLayoutEffect(() => {
    if (prevRunIdRef.current === run.runId) return;
    prevRunIdRef.current = run.runId;
    prevLatestSeqRef.current = latestSeq;

    const snapToBottom = () => {
      const container = scrollRef.current;
      if (container) {
        container.scrollTop = container.scrollHeight;
      }
    };
    snapToBottom();
    const rafId = window.requestAnimationFrame(snapToBottom);
    return () => window.cancelAnimationFrame(rafId);
  }, [run.runId, latestSeq]);

  // Smoothly scroll to bottom when new live/demo posts arrive, or snap on SnapshotReset
  useEffect(() => {
    const container = scrollRef.current;
    if (latestSeq < prevLatestSeqRef.current && container) {
      // SnapshotReset replaced the run stream with fresh seed posts; snap to bottom
      container.scrollTop = container.scrollHeight;
      const rafId = window.requestAnimationFrame(() => {
        if (scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      });
      prevLatestSeqRef.current = latestSeq;
      return () => window.cancelAnimationFrame(rafId);
    }

    if (latestSeq > prevLatestSeqRef.current) {
      const newestPost = sortedPosts[sortedPosts.length - 1];
      if (container) {
        const distFromBottom =
          container.scrollHeight - container.scrollTop - container.clientHeight;
        const isHighSignalPost =
          newestPost &&
          (newestPost.authorRole === 'user' ||
            newestPost.kind === 'decision' ||
            newestPost.supersedesSeq !== null ||
            newestPost.statusTag === 'done' ||
            newestPost.statusTag === 'approved');
        if (distFromBottom < 480 || isHighSignalPost) {
          container.scrollTo({
            top: container.scrollHeight,
            behavior: reducedMotion ? 'auto' : 'smooth',
          });
        }
      }
    }
    prevLatestSeqRef.current = latestSeq;
  }, [latestSeq, sortedPosts, reducedMotion]);

  // Scroll the swept post (or bottom) into view whenever Pull-Horizon advances (Motion #1)
  useEffect(() => {
    if (sweepTick === 0) return;
    const container = scrollRef.current;
    if (!container) return;

    const sweptArray = Array.from(sweptSeqs).sort((a, b) => a - b);
    const focusSeq = sweptArray[sweptArray.length - 1];
    if (focusSeq !== undefined) {
      const el = container.querySelector<HTMLElement>(
        `[data-post-seq="${focusSeq}"]`,
      );
      if (el) {
        el.scrollIntoView({
          behavior: reducedMotion ? 'auto' : 'smooth',
          block: 'center',
        });
        return;
      }
    }
    container.scrollTo({
      top: container.scrollHeight,
      behavior: reducedMotion ? 'auto' : 'smooth',
    });
  }, [sweepTick, sweptSeqs, reducedMotion]);

  // Scroll cited post into view when highlightedSeq changes
  useEffect(() => {
    if (highlightedSeq === null) return;
    const container = scrollRef.current;
    if (!container) return;
    if (specPost && highlightedSeq === specPost.seq) {
      setSpecExpanded(true);
      container.scrollTo({
        top: 0,
        behavior: reducedMotion ? 'auto' : 'smooth',
      });
      return;
    }
    const target = container.querySelector<HTMLElement>(
      `[data-post-seq="${highlightedSeq}"]`,
    );
    target?.scrollIntoView({
      behavior: reducedMotion ? 'auto' : 'smooth',
      block: 'center',
    });
  }, [highlightedSeq, reducedMotion, specPost]);

  const handleRequestSupersede = useCallback((post: BoardPost) => {
    setSupersedeTarget(post);
  }, []);

  return (
    <div
      data-flight-chat-anchor=""
      className="flex h-full min-h-0 flex-col"
      style={{
        backgroundColor: 'var(--wb-canvas, #0B0E14)',
      }}
    >
      {/* Pane Header */}
      <div
        className="flex shrink-0 items-center justify-between px-4 py-2.5"
        style={{
          borderBottom: '1px solid var(--wb-border, rgba(148,163,184,0.15))',
        }}
      >
        <div className="flex items-center gap-2">
          <MessageSquareText
            className="h-3.5 w-3.5"
            style={{ color: 'var(--wb-emerald, #10B981)' }}
          />
          <span
            className="text-[12px] font-semibold tracking-tight"
            style={{ color: 'var(--wb-text, #F1F5F9)' }}
          >
            协作群聊流
          </span>
          <span
            className="rounded px-1.5 py-0.5 font-mono text-[10px]"
            style={{
              backgroundColor: 'var(--wb-elevated, rgba(148,163,184,0.12))',
              color: 'var(--wb-text-muted, #94A3B8)',
            }}
          >
            共 #{latestSeq}
          </span>
        </div>

        <span
          className="text-[10.5px]"
          style={{ color: 'var(--wb-text-muted, #64748B)' }}
        >
          右侧轨道为按需取阅地平线 (Pull Horizon)
        </span>
      </div>

      {/* Pull-Horizon Quick Cursor Summary */}
      <PullHorizonSummaryBar
        members={members}
        roles={roles}
        latestSeq={latestSeq}
        onPullBoard={(roleId) => void onPullBoard(roleId)}
      />

      {/* Pinned `#1` Requirement Spec Card */}
      {specPost && (
        <div
          className="shrink-0 px-3.5 pt-2.5"
          style={{
            borderBottom: '1px solid var(--wb-border, rgba(148,163,184,0.14))',
            backgroundColor:
              highlightedSeq === specPost.seq
                ? 'rgba(59, 130, 246, 0.12)'
                : 'var(--wb-rail, rgba(15,23,42,0.42))',
          }}
        >
          <button
            type="button"
            onClick={() => setSpecExpanded((v) => !v)}
            className="flex w-full items-center justify-between gap-2 pb-2 text-left"
          >
            <div className="flex min-w-0 items-center gap-2">
              <Pin
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--wb-cobalt, #60A5FA)' }}
              />
              <span
                data-flight-post-seq={specPost.seq}
                className="rounded px-1.5 py-0.5 font-mono text-[10.5px] font-bold"
                style={{
                  backgroundColor: 'rgba(59, 130, 246, 0.18)',
                  color: 'var(--wb-cobalt, #60A5FA)',
                }}
              >
                #{specPost.seq}
              </span>
              <span
                className="truncate text-[12px] font-semibold"
                style={{ color: 'var(--wb-text, #F1F5F9)' }}
              >
                需求规格说明 (Pinned Spec)
              </span>
              {specPost.attachments.length > 0 && (
                <span
                  className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[10px]"
                  style={{
                    backgroundColor:
                      'var(--wb-elevated, rgba(148,163,184,0.14))',
                    color: 'var(--wb-text-secondary, #94A3B8)',
                  }}
                >
                  <Paperclip className="h-2.5 w-2.5" />
                  {specPost.attachments.length}
                </span>
              )}
            </div>
            {specExpanded ? (
              <ChevronDown
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--wb-text-muted, #64748B)' }}
              />
            ) : (
              <ChevronRight
                className="h-3.5 w-3.5 shrink-0"
                style={{ color: 'var(--wb-text-muted, #64748B)' }}
              />
            )}
          </button>

          <div
            style={{
              display: 'grid',
              gridTemplateRows: specExpanded ? '1fr' : '0fr',
              transition: reducedMotion
                ? 'none'
                : 'grid-template-rows 220ms cubic-bezier(0.22, 1, 0.36, 1)',
            }}
          >
            <div className="overflow-hidden">
              <div
                className="mb-2 max-h-24 overflow-y-auto rounded-lg px-3 py-1.5 text-[11.5px] leading-relaxed"
                style={{
                  backgroundColor: 'var(--wb-surface, rgba(22,28,39,0.85))',
                  border: '1px solid var(--wb-border, rgba(148,163,184,0.18))',
                  color: 'var(--wb-text-secondary, #CBD5E1)',
                }}
              >
                {renderRichPostBody(specPost.body, {
                  onCiteSeq,
                  roles,
                })}
                {specPost.attachments.length > 0 && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {specPost.attachments.map((att) => (
                      <span
                        key={att.id}
                        className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px]"
                        style={{
                          backgroundColor:
                            'var(--wb-elevated, rgba(148,163,184,0.14))',
                          color: 'var(--wb-text-secondary, #94A3B8)',
                        }}
                      >
                        <FileText className="h-2.5 w-2.5" />
                        {att.label}
                      </span>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Scrollable Post Stream + Right-Gutter PullHorizonRail */}
      <div
        ref={scrollRef}
        className="flex-1 overflow-y-auto px-3.5 py-3"
      >
        <LayoutGroup id={`pull:${run.runId}`}>
          <div className="flex flex-col">
            {/* Top horizon slot (seq 0 / #1) for roles that haven't pulled stream posts yet */}
            {topAnchoredMembers.length > 0 && (
              <div className="flex items-stretch">
                <div className="flex min-w-0 flex-1 items-center pb-2">
                  <PullHorizonInlineDivider
                    anchoredMembers={topAnchoredMembers}
                    seq={specPost?.seq ?? 1}
                    roles={roles}
                  />
                </div>
                <PullHorizonGutterCell
                  runId={run.runId}
                  anchorSeq={0}
                  anchoredMembers={topAnchoredMembers}
                  roles={roles}
                  latestSeq={latestSeq}
                  isFirst={true}
                  isLast={streamPosts.length === 0}
                  recentlyPulledRoleIds={recentlyPulledRoleIds}
                  reducedMotion={reducedMotion}
                  onPullBoard={(roleId) => void onPullBoard(roleId)}
                />
              </div>
            )}

            {streamPosts.length === 0 ? (
              <div
                className="my-6 rounded-xl px-4 py-6 text-center text-[12px]"
                style={{
                  backgroundColor: 'var(--wb-surface, rgba(22,28,39,0.55))',
                  border: '1px dashed var(--wb-border, rgba(148,163,184,0.22))',
                  color: 'var(--wb-text-muted, #64748B)',
                }}
              >
                需求规格 #1 已写入白板，等待角色在检查点取阅并提交进展，或在下方发送不打断补充说明。
              </div>
            ) : (
              streamPosts.map((post, idx) => {
                const anchoredHere = pullAnchors.get(post.seq) ?? [];
                const isFirstRow = topAnchoredMembers.length === 0 && idx === 0;
                const isLastRow = idx === streamPosts.length - 1;
                const hasNewerPostsBelow = !isLastRow;

                return (
                  <div key={post.seq} className="flex flex-col">
                    <div className="flex items-stretch">
                      <div className="min-w-0 flex-1 pb-2.5">
                        <BoardPostRow
                          post={post}
                          members={members}
                          roles={roles}
                          currentStageId={run.currentStageId}
                          undoDeadlineMs={retractedUndoMap?.[post.seq]}
                          isSwept={sweptSeqs.has(post.seq)}
                          sweepTick={sweepTick}
                          isHighlighted={highlightedSeq === post.seq}
                          reducedMotion={reducedMotion}
                          onEditPost={onEditPost}
                          onRetractPost={onRetractPost}
                          onUndoRetract={onUndoRetract}
                          onRequestSupersede={handleRequestSupersede}
                          onAnswerDecision={onAnswerDecision}
                          onCiteSeq={onCiteSeq}
                        />

                        {/* Inline Pull-Horizon Divider when a role rests here with newer unpulled posts below */}
                        {anchoredHere.length > 0 && hasNewerPostsBelow ? (
                          <PullHorizonInlineDivider
                            anchoredMembers={anchoredHere}
                            seq={post.seq}
                            roles={roles}
                          />
                        ) : null}
                      </div>

                      {/* Right-gutter Pull-Horizon track cell */}
                      <PullHorizonGutterCell
                        runId={run.runId}
                        anchorSeq={post.seq}
                        anchoredMembers={anchoredHere}
                        roles={roles}
                        latestSeq={latestSeq}
                        isFirst={isFirstRow}
                        isLast={isLastRow}
                        recentlyPulledRoleIds={recentlyPulledRoleIds}
                        reducedMotion={reducedMotion}
                        onPullBoard={(roleId) => void onPullBoard(roleId)}
                      />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </LayoutGroup>
      </div>

      {/* Bottom Non-Interrupting Composer */}
      <RunBoardComposer
        members={members}
        roles={roles}
        currentStageTitle={currentStageTitle}
        supersedeTarget={supersedeTarget}
        onClearSupersede={() => setSupersedeTarget(null)}
        reducedMotion={reducedMotion}
        onSubmitPost={onPostMessage}
      />
    </div>
  );
}
