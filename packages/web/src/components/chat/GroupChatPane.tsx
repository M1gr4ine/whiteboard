import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { AnimatePresence, LayoutGroup, MotionConfig, motion, useReducedMotion } from 'motion/react';
import {
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  PictureInPicture2,
  RotateCcw,
} from 'lucide-react';
import type {
  AnswerCardResponse,
  BoardDeltaEvent,
  BoardEditResponse,
  BoardPost,
  BoardPostRequest,
  BoardPostResponse,
  BoardReadResponse,
  BoardRetractResponse,
  BoardUndoRetractResponse,
  DemoAction,
  ProviderCapability,
  RoleProfile,
  RunDetail,
} from '@whiteboard/protocol';
import { BriefMessageRow } from './BriefMessageRow';
import { ChatComposer } from './ChatComposer';
import {
  ChatPullHorizonCell,
  computePullHorizonAnchors,
} from './ChatPullHorizonRail';
import {
  ChatAvatar,
  cleanHumanBriefText,
  getMemberBotActivity,
  getMemberStatusLabel,
  getRoleAvatarUrl,
  getSpeakerName,
} from './chatUtils';

export type MemberPulledDeltaEvent = Extract<
  BoardDeltaEvent,
  { type: 'MemberPulled' }
>;

export interface GroupChatPaneProps {
  runDetail: RunDetail;
  roles: RoleProfile[];
  providers?: ProviderCapability[];
  userAvatarUrl?: string | null;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  lastPulledEvent?: MemberPulledDeltaEvent | null;
  retractedUndoMap?: Record<number, number>;
  busyDemoAction?: DemoAction | null;
  onEnterHudMode: () => void;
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
  ) => Promise<AnswerCardResponse | null | void>;
  onRunDemoAction?: (action: DemoAction) => Promise<unknown> | void;
}

const DEMO_MENU_ITEMS: { action: DemoAction; label: string }[] = [
  { action: 'pull', label: '模拟取阅' },
  { action: 'join', label: '推进汇合' },
  { action: 'decision', label: '发起决策' },
  { action: 'timeliness', label: '演示编辑 / 撤回' },
];

export function GroupChatPane({
  runDetail,
  roles,
  userAvatarUrl,
  theme,
  reducedMotion,
  lastPulledEvent,
  retractedUndoMap,
  busyDemoAction,
  onEnterHudMode,
  onPostMessage,
  onEditPost,
  onRetractPost,
  onUndoRetract,
  onPullBoard,
  onAnswerDecision,
  onRunDemoAction,
}: GroupChatPaneProps) {
  const osReducedMotion = useReducedMotion();
  const effectiveReducedMotion = Boolean(reducedMotion || osReducedMotion);
  const isLight = theme === 'light';

  const { run, members, posts } = runDetail;

  const [specExpanded, setSpecExpanded] = useState(false);
  const [supersedeTarget, setSupersedeTarget] = useState<BoardPost | null>(
    null,
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [sweptSeqs, setSweptSeqs] = useState<Set<number>>(() => new Set());
  const [sweepTick, setSweepTick] = useState(0);
  const [recentlyPulledRoleIds, setRecentlyPulledRoleIds] = useState<
    Set<string>
  >(() => new Set());

  const scrollRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const prevScrollRunIdRef = useRef<string | null>(null);
  const prevPullRunIdRef = useRef<string | null>(null);
  const prevLatestSeqRef = useRef<number>(0);
  const prevPulledByRoleRef = useRef<Map<string, number>>(new Map());
  const lastHandledPullRevRef = useRef<number>(-1);
  const timersRef = useRef<number[]>([]);

  const scheduleCleanup = useCallback((fn: () => void, ms: number) => {
    const id = window.setTimeout(() => {
      timersRef.current = timersRef.current.filter((t) => t !== id);
      fn();
    }, ms);
    timersRef.current.push(id);
  }, []);

  useEffect(() => {
    return () => {
      timersRef.current.forEach((id) => window.clearTimeout(id));
      timersRef.current = [];
    };
  }, []);

  // Close overflow menu on outside click or Escape
  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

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

  // Map each author -> their latest seq so only their latest brief shows live working expression
  const latestSeqByAuthor = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of streamPosts) {
      map.set(p.authorRole, p.seq);
    }
    return map;
  }, [streamPosts]);

  const pullAnchors = useMemo(
    () => computePullHorizonAnchors(streamPosts, members),
    [streamPosts, members],
  );

  const topAnchoredMembers = pullAnchors.get(0) ?? [];

  const triggerPullFeedback = useCallback(
    (roleIds: string[], seqsToSweep: number[]) => {
      if (roleIds.length > 0) {
        setRecentlyPulledRoleIds((prev) => {
          const next = new Set(prev);
          roleIds.forEach((r) => next.add(r));
          return next;
        });
        scheduleCleanup(() => {
          setRecentlyPulledRoleIds((prev) => {
            const next = new Set(prev);
            roleIds.forEach((r) => next.delete(r));
            return next;
          });
        }, 720);
      }

      if (seqsToSweep.length > 0) {
        setSweptSeqs(new Set(seqsToSweep));
        setSweepTick((n) => n + 1);
        scheduleCleanup(() => {
          setSweptSeqs(new Set());
        }, 460);
      }
    },
    [scheduleCleanup],
  );

  // Detect `lastPulledSeq` advances automatically from member state diffs
  useEffect(() => {
    const runId = run.runId;
    if (prevPullRunIdRef.current !== runId) {
      prevPullRunIdRef.current = runId;
      setSupersedeTarget(null);
      setSpecExpanded(false);
      setSweptSeqs(new Set());
      setRecentlyPulledRoleIds(new Set());
      prevPulledByRoleRef.current = new Map(
        members.map((m) => [m.roleId, m.lastPulledSeq]),
      );
      return;
    }

    const prevMap = prevPulledByRoleRef.current;
    const isInitialFill = prevMap.size === 0;
    const advancedRoles: string[] = [];
    const newlySwept = new Set<number>();

    for (const m of members) {
      const prevSeq = prevMap.get(m.roleId);
      if (
        !isInitialFill &&
        prevSeq !== undefined &&
        m.lastPulledSeq > prevSeq
      ) {
        advancedRoles.push(m.roleId);
        for (const p of posts) {
          if (p.seq > prevSeq && p.seq <= m.lastPulledSeq) {
            newlySwept.add(p.seq);
          }
        }
      }
      prevMap.set(m.roleId, m.lastPulledSeq);
    }

    if (advancedRoles.length > 0) {
      triggerPullFeedback(advancedRoles, Array.from(newlySwept));
    }
  }, [run.runId, members, posts, triggerPullFeedback]);

  // Honor explicit `lastPulledEvent` SSE deltas
  useEffect(() => {
    if (!lastPulledEvent) {
      lastHandledPullRevRef.current = -1;
      return;
    }
    if (lastPulledEvent.runId !== run.runId) return;
    const revKey = lastPulledEvent.revision ?? lastPulledEvent.globalRevision;
    if (revKey === lastHandledPullRevRef.current) return;
    lastHandledPullRevRef.current = revKey;
    triggerPullFeedback([lastPulledEvent.roleId], lastPulledEvent.sweptSeqs);
  }, [lastPulledEvent, run.runId, triggerPullFeedback]);

  // Snap to bottom on initial mount & when switching sessions
  useLayoutEffect(() => {
    if (prevScrollRunIdRef.current === run.runId) return;
    prevScrollRunIdRef.current = run.runId;
    prevLatestSeqRef.current = latestSeq;

    const snap = () => {
      if (scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    };
    snap();
    const rafId = window.requestAnimationFrame(snap);
    return () => window.cancelAnimationFrame(rafId);
  }, [run.runId, latestSeq]);

  // Auto-scroll smoothly on new messages or snap on reset
  useEffect(() => {
    const container = scrollRef.current;
    if (latestSeq < prevLatestSeqRef.current && container) {
      container.scrollTop = container.scrollHeight;
      const rafId = window.requestAnimationFrame(() => {
        if (scrollRef.current) {
          scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
        }
      });
      prevLatestSeqRef.current = latestSeq;
      return () => window.cancelAnimationFrame(rafId);
    }

    if (latestSeq > prevLatestSeqRef.current && container) {
      const distFromBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight;
      if (distFromBottom < 480) {
        container.scrollTo({
          top: container.scrollHeight,
          behavior: effectiveReducedMotion ? 'auto' : 'smooth',
        });
      }
    }
    prevLatestSeqRef.current = latestSeq;
  }, [latestSeq, effectiveReducedMotion]);

  // Scroll swept brief into view when Pull-Horizon advances
  useEffect(() => {
    if (sweepTick === 0) return;
    const container = scrollRef.current;
    if (!container) return;

    const sweptSorted = Array.from(sweptSeqs).sort((a, b) => a - b);
    const focusSeq = sweptSorted[sweptSorted.length - 1];
    if (focusSeq !== undefined) {
      const el = container.querySelector<HTMLElement>(
        `[data-post-seq="${focusSeq}"]`,
      );
      if (el) {
        el.scrollIntoView({
          behavior: effectiveReducedMotion ? 'auto' : 'smooth',
          block: 'center',
        });
        return;
      }
    }
    container.scrollTo({
      top: container.scrollHeight,
      behavior: effectiveReducedMotion ? 'auto' : 'smooth',
    });
  }, [sweepTick, sweptSeqs, effectiveReducedMotion]);

  const specFirstLine = useMemo(() => {
    if (!specPost) return '';
    const cleaned = cleanHumanBriefText(specPost.body);
    return cleaned.split('\n').find((line) => line.trim().length > 0) ?? cleaned;
  }, [specPost]);

  return (
    <MotionConfig
      reducedMotion={effectiveReducedMotion ? 'always' : 'user'}
    >
      <div
        className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--md-sys-color-surface)',
          color: 'var(--md-sys-color-on-surface)',
        }}
      >
        {/* Minimal M3 Top App Bar (56px) */}
        <header
          className="flex h-14 shrink-0 items-center justify-between gap-4 px-4"
          style={{
            backgroundColor: 'var(--md-sys-color-surface)',
            borderBottom: '1px solid var(--md-sys-color-outline-variant)',
          }}
        >
          {/* Left: Clean Session Title */}
          <h1
            className="min-w-0 truncate text-[16px] font-medium tracking-tight"
            style={{ color: 'var(--md-sys-color-on-surface)' }}
            title={run.title}
          >
            {run.title}
          </h1>

          {/* Right: Participating Agents' Avatars (28×28 frame, inset 18px bot, animated only when working) + HUD Toggle + Overflow Menu */}
          <div className="flex shrink-0 items-center gap-2">
            <div className="flex items-center gap-1" aria-label="参与成员">
              {members.map((member) => {
                const activity = getMemberBotActivity(member, runDetail);
                const name = getSpeakerName(member.roleId, roles);
                const statusLabel = getMemberStatusLabel(member, activity);
                const avatarUrl = getRoleAvatarUrl(member.roleId, roles);
                const isStandby = member.materialization === 'standby';

                return (
                  <button
                    key={member.roleId}
                    type="button"
                    onClick={() => {
                      if (!isStandby) {
                        void onPullBoard(member.roleId);
                      }
                    }}
                    className="m3-interactive flex h-7 w-7 items-center justify-center rounded-full"
                    style={{
                      opacity: isStandby ? 0.55 : 1,
                    }}
                    title={`${name} · ${statusLabel}`}
                    aria-label={`${name} · ${statusLabel}`}
                  >
                    <ChatAvatar
                      client={member.effectiveClient}
                      avatarUrl={avatarUrl}
                      name={name}
                      frameSize={28}
                      botSize={18}
                      activity={activity}
                      isLight={isLight}
                      reducedMotion={effectiveReducedMotion}
                      borderColor={
                        activity === 'waiting'
                          ? 'var(--m3-status-waiting)'
                          : activity === 'working'
                            ? 'var(--md-sys-color-primary)'
                            : 'var(--md-sys-color-outline-variant)'
                      }
                    />
                  </button>
                );
              })}
            </div>

            <div
              className="mx-1 h-5 w-px"
              style={{
                backgroundColor: 'var(--md-sys-color-outline-variant)',
              }}
              aria-hidden="true"
            />

            {/* Compact HUD Mode Toggle Button */}
            <button
              type="button"
              data-testid="enter-hud-mode"
              onClick={onEnterHudMode}
              className="m3-interactive inline-flex h-8 items-center gap-1.5 rounded-[16px] px-3 text-[12.5px] font-medium"
              style={{
                backgroundColor: 'var(--md-sys-color-secondary-container)',
                color: 'var(--md-sys-color-on-secondary-container)',
              }}
              title="切换至悬浮 HUD 模式"
            >
              <PictureInPicture2 size={14} />
              <span>HUD</span>
            </button>

            {/* Quiet Overflow Menu (`⋯`) tucking demo triggers out of sight until clicked */}
            {onRunDemoAction ? (
              <div ref={menuRef} className="relative">
                <button
                  type="button"
                  data-testid="chat-overflow-menu"
                  onClick={() => setMenuOpen((v) => !v)}
                  aria-expanded={menuOpen}
                  aria-haspopup="menu"
                  aria-label="更多操作"
                  className="m3-interactive flex h-8 w-8 items-center justify-center rounded-[16px]"
                  style={{
                    backgroundColor: menuOpen
                      ? 'var(--m3-state-hover-bg)'
                      : 'transparent',
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  <MoreHorizontal size={18} />
                </button>

                <AnimatePresence>
                  {menuOpen && (
                    <motion.div
                      role="menu"
                      initial={
                        effectiveReducedMotion
                          ? false
                          : { opacity: 0, scale: 0.96, y: -4 }
                      }
                      animate={{ opacity: 1, scale: 1, y: 0 }}
                      exit={
                        effectiveReducedMotion
                          ? undefined
                          : { opacity: 0, scale: 0.96, y: -4 }
                      }
                      transition={{
                        duration: effectiveReducedMotion ? 0 : 0.15,
                      }}
                      className="absolute right-0 top-10 z-30 w-44 origin-top-right overflow-hidden rounded-[12px] py-1.5"
                      style={{
                        backgroundColor:
                          'var(--md-sys-color-surface-container-high)',
                        border: '1px solid var(--md-sys-color-outline-variant)',
                        boxShadow: 'var(--md-sys-elevation-level2)',
                      }}
                    >
                      {DEMO_MENU_ITEMS.map((item) => (
                        <button
                          key={item.action}
                          type="button"
                          role="menuitem"
                          disabled={busyDemoAction !== null && busyDemoAction !== undefined}
                          onClick={() => {
                            setMenuOpen(false);
                            void onRunDemoAction(item.action);
                          }}
                          className="m3-interactive flex w-full items-center justify-between px-3.5 py-2 text-left text-[13px] disabled:opacity-50"
                          style={{ color: 'var(--md-sys-color-on-surface)' }}
                        >
                          <span>{item.label}</span>
                        </button>
                      ))}
                      <div
                        className="my-1 h-px"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-outline-variant)',
                        }}
                      />
                      <button
                        type="button"
                        role="menuitem"
                        disabled={busyDemoAction !== null && busyDemoAction !== undefined}
                        onClick={() => {
                          setMenuOpen(false);
                          void onRunDemoAction('reset');
                        }}
                        className="m3-interactive flex w-full items-center gap-2 px-3.5 py-2 text-left text-[13px] disabled:opacity-50"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        <RotateCcw size={13} />
                        <span>重置演示</span>
                      </button>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>
            ) : null}
          </div>
        </header>

        {/* Optional Collapsible 1-Line Pinned Requirement Summary */}
        {specPost && (
          <div
            className="shrink-0"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container-low)',
              borderBottom: '1px solid var(--md-sys-color-outline-variant)',
            }}
          >
            <div className="w-full max-w-[920px] pl-4 pr-10">
              <button
                type="button"
                onClick={() => setSpecExpanded((v) => !v)}
                className="flex h-10 w-full items-center justify-between gap-3 text-left"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    className="shrink-0 text-[12px] font-medium"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  >
                    目标
                  </span>
                  <span
                    className="truncate text-[13px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {specFirstLine}
                  </span>
                </div>
                {specExpanded ? (
                  <ChevronDown
                    size={15}
                    className="shrink-0"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  />
                ) : (
                  <ChevronRight
                    size={15}
                    className="shrink-0"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  />
                )}
              </button>

              <div
                className="wb-accordion"
                data-collapsed={specExpanded ? 'false' : 'true'}
              >
                <div className="wb-accordion-inner">
                  <p
                    className="pb-3 text-[13px] leading-relaxed whitespace-pre-wrap"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {cleanHumanBriefText(specPost.body)}
                  </p>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Scrollable Group Chat Stream + Right-Gutter Pull-Horizon Rail */}
        <div
          ref={scrollRef}
          className="flex-1 overflow-y-auto"
          style={{ backgroundColor: 'var(--md-sys-color-surface)' }}
        >
          <div className="w-full max-w-[920px] py-5 pl-4 pr-10">
            <LayoutGroup id={`pull:${run.runId}`}>
              <div className="flex flex-col">
                {/* Top horizon slot for active agents still at #1 / spec */}
                {topAnchoredMembers.length > 0 && (
                  <div className="flex items-stretch">
                    <div className="min-w-0 flex-1 pb-2" />
                    <ChatPullHorizonCell
                      runDetail={runDetail}
                      roles={roles}
                      anchoredMembers={topAnchoredMembers}
                      latestSeq={latestSeq}
                      isFirst={true}
                      isLast={streamPosts.length === 0}
                      isLight={isLight}
                      recentlyPulledRoleIds={recentlyPulledRoleIds}
                      reducedMotion={effectiveReducedMotion}
                      onPullBoard={(roleId) => void onPullBoard(roleId)}
                    />
                  </div>
                )}

                {streamPosts.length === 0 ? (
                  <div
                    className="my-12 rounded-[20px] px-6 py-10 text-center text-[13.5px]"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-surface-container-low)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    会话已创建，等待成员发布第一条简报，或在下方发送消息。
                  </div>
                ) : (
                  streamPosts.map((post, idx) => {
                    const anchoredHere = pullAnchors.get(post.seq) ?? [];
                    const isFirstRow =
                      topAnchoredMembers.length === 0 && idx === 0;
                    const isLastRow = idx === streamPosts.length - 1;

                    return (
                      <div key={post.seq} className="flex items-stretch">
                        <div className="min-w-0 flex-1 pb-4">
                          <BriefMessageRow
                            post={post}
                            runDetail={runDetail}
                            roles={roles}
                            userAvatarUrl={userAvatarUrl}
                            isLatestByAuthor={
                              latestSeqByAuthor.get(post.authorRole) ===
                              post.seq
                            }
                            undoDeadlineMs={retractedUndoMap?.[post.seq]}
                            isSwept={sweptSeqs.has(post.seq)}
                            sweepTick={sweepTick}
                            isLight={isLight}
                            reducedMotion={effectiveReducedMotion}
                            onEditPost={onEditPost}
                            onRetractPost={onRetractPost}
                            onUndoRetract={onUndoRetract}
                            onRequestSupersede={setSupersedeTarget}
                            onAnswerDecision={onAnswerDecision}
                          />
                        </div>

                        <ChatPullHorizonCell
                          runDetail={runDetail}
                          roles={roles}
                          anchoredMembers={anchoredHere}
                          latestSeq={latestSeq}
                          isFirst={isFirstRow}
                          isLast={isLastRow}
                          isLight={isLight}
                          recentlyPulledRoleIds={recentlyPulledRoleIds}
                          reducedMotion={effectiveReducedMotion}
                          onPullBoard={(roleId) => void onPullBoard(roleId)}
                        />
                      </div>
                    );
                  })
                )}
              </div>
            </LayoutGroup>
          </div>
        </div>

        {/* Clean M3 Bottom Composer */}
        <ChatComposer
          members={members}
          roles={roles}
          supersedeTarget={supersedeTarget}
          onClearSupersede={() => setSupersedeTarget(null)}
          isLight={isLight}
          reducedMotion={effectiveReducedMotion}
          onSubmitPost={onPostMessage}
        />
      </div>
    </MotionConfig>
  );
}
