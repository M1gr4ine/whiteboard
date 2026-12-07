import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  AnimatePresence,
  LayoutGroup,
  MotionConfig,
  motion,
  useReducedMotion,
} from 'motion/react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  GitBranch,
  MoreHorizontal,
  PanelRight,
  Play,
  RefreshCw,
  RotateCcw,
  Sparkles,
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
  MemberLiveActivity,
  ProviderCapability,
  RoleProfile,
  RunDetail,
} from '@whiteboard/protocol';
import {
  SwarmSidePanel,
  type FlightDeltaEvent,
  type SwarmTabId,
} from '../swarm';
import { AttachmentGallery } from './AttachmentGallery';
import { BriefMessageRow } from './BriefMessageRow';
import { ChatComposer } from './ChatComposer';
import { LiveWorkingFolderStack } from './LiveWorkingFolderStack';
import { collectWorkingFolderEntries } from './liveFolderModel';
import {
  ChatPullHorizonCell,
  computePullHorizonAnchors,
} from './ChatPullHorizonRail';
import {
  ChatAvatar,
  cleanHumanBriefText,
  getAwaitingExternalSeq,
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
  flightEvents?: FlightDeltaEvent[];
  liveActivities?: Record<string, MemberLiveActivity>;
  isReconnecting?: boolean;
  lastPulledEvent?: MemberPulledDeltaEvent | null;
  retractedUndoMap?: Record<number, number>;
  busyDemoAction?: DemoAction | null;
  onStopRun?: () => Promise<unknown> | void;
  onResumeRun?: () => Promise<unknown> | void;
  onRecoverRun?: () => Promise<unknown> | void;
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
  onRetryMember?: (roleId: string) => Promise<unknown> | void;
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
  providers = [],
  userAvatarUrl,
  theme,
  reducedMotion,
  flightEvents = [],
  liveActivities,
  isReconnecting = false,
  lastPulledEvent,
  retractedUndoMap,
  busyDemoAction,
  onStopRun,
  onResumeRun,
  onRecoverRun,
  onPostMessage,
  onEditPost,
  onRetractPost,
  onUndoRetract,
  onPullBoard,
  onAnswerDecision,
  onRetryMember,
  onRunDemoAction,
}: GroupChatPaneProps) {
  const osReducedMotion = useReducedMotion();
  const effectiveReducedMotion = Boolean(reducedMotion || osReducedMotion);
  const isLight = theme === 'light';

  const { run, preset, members, posts, stages } = runDetail;
  const isSwarm = preset?.mode === 'swarm';

  const [specExpanded, setSpecExpanded] = useState(false);
  const [sidePanelOpen, setSidePanelOpen] = useState<boolean>(() =>
    Boolean(preset?.mode === 'swarm'),
  );
  const [boardFocusSeq, setBoardFocusSeq] = useState<{
    seq: number;
    nonce: number;
  } | null>(null);
  const [requestedSideTab, setRequestedSideTab] = useState<{
    tab: SwarmTabId;
    nonce: number;
  } | null>(null);
  const [retryingRoleId, setRetryingRoleId] = useState<string | null>(null);
  const [togglingRunState, setTogglingRunState] = useState(false);
  const [pendingMention, setPendingMention] = useState<{
    token: string;
    nonce: number;
  } | null>(null);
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
    () => sortedPosts.find((p) => p.kind === 'spec') ?? null,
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

  const workingFolderEntries = useMemo(
    () => collectWorkingFolderEntries(runDetail, liveActivities),
    [runDetail, liveActivities],
  );
  const hasWorkingFolder = workingFolderEntries.length > 0;
  const workingFolderScrollSignature = useMemo(
    () =>
      workingFolderEntries
        .map(
          (e) =>
            `${e.member.roleId}:${e.activity.phase}:${e.activity.totalSteps}:${e.activity.steps.length}:${e.activity.thoughtLine}`,
        )
        .join('|'),
    [workingFolderEntries],
  );

  const workingCount = useMemo(
    () =>
      members.filter((m) => getMemberBotActivity(m, runDetail) === 'working')
        .length,
    [members, runDetail],
  );

  const runRecoveryMeta = run as typeof run & {
    canRecover?: boolean;
    interruptedReason?: string | null;
  };

  const hostMembers = useMemo(
    () => members.filter((m) => m.executionMode !== 'external'),
    [members],
  );

  const hasExternalMember = useMemo(
    () => members.some((m) => m.executionMode === 'external'),
    [members],
  );

  const awaitingExternalTarget = useMemo(() => {
    let pick: { roleId: string; seq: number } | null = null;
    for (const m of members) {
      const seq = getAwaitingExternalSeq(m);
      if (seq !== null && (!pick || seq > pick.seq)) {
        pick = { roleId: m.roleId, seq };
      }
    }
    return pick;
  }, [members]);

  // Whether the session is actively working (drives Stop vs Recover vs Send in ChatComposer)
  // Strictly counts `host` members only so an external coordinator never locks the input composer.
  const isWorking = useMemo(
    () =>
      run.status === 'running' &&
      (hostMembers.some(
        (m) => m.sessionState === 'working' || m.materialization === 'spawning',
      ) ||
        (runRecoveryMeta.canRecover === undefined &&
          hostMembers.some(
            (m) => m.doorbellSeq > m.lastPulledSeq && !m.statusReason,
          ))),
    [run.status, runRecoveryMeta.canRecover, hostMembers],
  );

  // Unified recovery predicate matching Requirement 7 frozen contract (#31)
  const canRecover = useMemo(() => {
    if (typeof runRecoveryMeta.canRecover === 'boolean') {
      return runRecoveryMeta.canRecover;
    }
    if (posts.length === 0) return false;
    if (
      run.status === 'completed' ||
      run.status === 'archived' ||
      run.status === 'waiting_decision'
    ) {
      return false;
    }
    if (
      hostMembers.some(
        (m) => m.sessionState === 'working' || m.materialization === 'spawning',
      )
    ) {
      return false;
    }
    if (run.status === 'paused') return true;
    if (run.status === 'running') {
      const hasErroredMember = hostMembers.some((m) =>
        Boolean(m.statusReason?.trim()),
      );
      const hasPendingDoorbell = hostMembers.some(
        (m) => m.doorbellSeq > m.lastPulledSeq,
      );
      const hasOpenSwarmGroup = Boolean(
        run.swarmPlan?.groups?.some(
          (g) => g.status === 'in_progress' || g.status === 'pending',
        ),
      );
      return hasErroredMember || hasPendingDoorbell || hasOpenSwarmGroup;
    }
    return false;
  }, [
    runRecoveryMeta.canRecover,
    posts.length,
    run.status,
    run.swarmPlan,
    hostMembers,
  ]);

  // Compact header avatars: in Swarm mode, prioritize woken members so 7+ standby bots don't crowd the header
  const headerMembers = useMemo(() => {
    if (!isSwarm) return members;
    const woken = members.filter((m) => m.materialization !== 'standby');
    return woken.length > 0 ? woken : members.slice(0, 4);
  }, [isSwarm, members]);

  const scrollToSeq = useCallback(
    (seq: number) => {
      if (seq === 1 && specPost && !sidePanelOpen) {
        setSpecExpanded(true);
        return;
      }
      const container = scrollRef.current;
      if (!container) return;
      const target = container.querySelector<HTMLElement>(
        `[data-post-seq="${seq}"]`,
      );
      if (target) {
        target.scrollIntoView({
          behavior: effectiveReducedMotion ? 'auto' : 'smooth',
          block: 'center',
        });
      }
    },
    [effectiveReducedMotion, specPost, sidePanelOpen],
  );

  const handleInsertRoleMention = useCallback((roleId: string) => {
    setPendingMention({ token: `@${roleId}`, nonce: Date.now() });
  }, []);

  const handleOpenPostInBoard = useCallback((seq: number) => {
    setSidePanelOpen(true);
    setBoardFocusSeq({ seq, nonce: Date.now() });
  }, []);

  const handleOpenMembersInPanel = useCallback(() => {
    setSidePanelOpen(true);
    setRequestedSideTab({ tab: 'members', nonce: Date.now() });
  }, []);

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

  // Detect `lastPulledSeq` advances automatically from member state diffs & reset per-run UI state
  useEffect(() => {
    const runId = run.runId;
    if (prevPullRunIdRef.current !== runId) {
      prevPullRunIdRef.current = runId;
      setSupersedeTarget(null);
      setSpecExpanded(false);
      setBoardFocusSeq(null);
      setSidePanelOpen(Boolean(preset?.mode === 'swarm'));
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
  }, [run.runId, preset?.mode, members, posts, triggerPullFeedback]);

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

  // Keep bottom-docked LiveWorkingFolderStack visible when user is near the bottom
  useEffect(() => {
    if (!hasWorkingFolder) return;
    const container = scrollRef.current;
    if (!container) return;
    const distFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    if (distFromBottom < 480) {
      container.scrollTo({
        top: container.scrollHeight,
        behavior: effectiveReducedMotion ? 'auto' : 'smooth',
      });
    }
  }, [hasWorkingFolder, workingFolderScrollSignature, effectiveReducedMotion]);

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
        className="relative flex h-full min-h-0 flex-1 flex-row overflow-hidden"
        style={{
          backgroundColor: 'var(--md-sys-color-surface)',
          color: 'var(--md-sys-color-on-surface)',
        }}
      >
        {/* Center Conversation Column */}
        <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          {/* Minimal M3 Top App Bar (56px) */}
          <header
            className="flex h-14 shrink-0 items-center justify-between gap-3 px-4"
            style={{
              backgroundColor: 'var(--md-sys-color-surface)',
              borderBottom: '1px solid var(--md-sys-color-outline-variant)',
            }}
          >
            {/* Left: Clean Session Title + Clickable Workflow/Swarm Chip */}
            <div className="flex min-w-0 items-center gap-2.5">
              <h1
                className="min-w-0 truncate text-[16px] font-medium tracking-tight"
                style={{ color: 'var(--md-sys-color-on-surface)' }}
                title={run.title}
              >
                {run.title}
              </h1>
              {preset && (
                <button
                  type="button"
                  data-testid="chat-workflow-toggle"
                  aria-expanded={sidePanelOpen}
                  onClick={() => setSidePanelOpen((v) => !v)}
                  className="m3-interactive inline-flex h-7 shrink-0 items-center gap-1.5 border px-2.5 text-[11.5px] font-medium"
                  style={{
                    borderRadius: '14px',
                    backgroundColor: sidePanelOpen
                      ? 'var(--md-sys-color-secondary-container)'
                      : 'var(--md-sys-color-surface-container)',
                    borderColor: sidePanelOpen
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline-variant)',
                    color: sidePanelOpen
                      ? 'var(--md-sys-color-on-secondary-container)'
                      : 'var(--md-sys-color-on-surface-variant)',
                  }}
                  title="打开或收起右侧协作侧边栏"
                >
                  {isSwarm ? <Sparkles size={12} /> : <GitBranch size={12} />}
                  <span className="max-w-[140px] truncate">{preset.name}</span>
                  {(() => {
                    if (run.status === 'completed') {
                      return <span className="opacity-75">· 已交付</span>;
                    }
                    if (run.status === 'paused') {
                      return <span className="opacity-75">· 已停止</span>;
                    }
                    if (workingCount > 0) {
                      return (
                        <span className="wb-tnum opacity-85">
                          · {workingCount} 位执行中
                        </span>
                      );
                    }
                    if (isSwarm) {
                      const coord =
                        preset.coordinatorRoleId ?? members[0]?.roleId;
                      return coord ? (
                        <span className="opacity-75">
                          · 主导 {getSpeakerName(coord, roles)}
                        </span>
                      ) : null;
                    }
                    const activeStage = stages.find(
                      (s) => s.status === 'active',
                    );
                    if (activeStage) {
                      return (
                        <span className="wb-tnum opacity-75">
                          · {activeStage.index + 1}/{stages.length}
                        </span>
                      );
                    }
                    return null;
                  })()}
                </button>
              )}
            </div>

            {/* Right: Participating Avatars + Side Panel Toggle + HUD + Demo Menu */}
            <div className="flex shrink-0 items-center gap-2">
              {awaitingExternalTarget && (
                <button
                  type="button"
                  data-testid="chat-awaiting-external-badge"
                  onClick={() => scrollToSeq(awaitingExternalTarget.seq)}
                  className="m3-interactive inline-flex h-7 items-center gap-1.5 rounded-[14px] px-2.5 text-[11.5px] font-medium"
                  style={{
                    backgroundColor: 'var(--m3-status-waiting-container)',
                    color: 'var(--m3-status-waiting)',
                  }}
                  title={`@${getSpeakerName(awaitingExternalTarget.roleId, roles)} 在原调用界面会话中有未拉取更新 (#${awaitingExternalTarget.seq})`}
                >
                  <span>待原会话拉取 (#{awaitingExternalTarget.seq})</span>
                </button>
              )}
              <div
                className={`${
                  sidePanelOpen ? 'hidden xl:flex' : 'flex'
                } items-center gap-1`}
                aria-label="参与成员"
              >
                {headerMembers.map((member) => {
                  const activity = getMemberBotActivity(member, runDetail);
                  const name = getSpeakerName(
                    member.roleId,
                    roles,
                    member.templateRoleId,
                  );
                  const statusLabel = getMemberStatusLabel(member, activity);
                  const avatarUrl = getRoleAvatarUrl(
                    member.roleId,
                    roles,
                    member.templateRoleId,
                  );
                  const isStandby = member.materialization === 'standby';

                  return (
                    <button
                      key={member.roleId}
                      type="button"
                      onClick={() => {
                        if (member.statusReason && onRetryMember) {
                          void onRetryMember(member.roleId);
                        } else if (
                          !isStandby &&
                          runDetail.run.originSurface === 'demo'
                        ) {
                          void onPullBoard(member.roleId);
                        } else {
                          setSidePanelOpen(true);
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

              {run.status === 'paused' && onResumeRun && (
                <button
                  type="button"
                  data-testid="chat-resume-run"
                  disabled={togglingRunState}
                  onClick={async () => {
                    setTogglingRunState(true);
                    try {
                      await onResumeRun();
                    } finally {
                      setTogglingRunState(false);
                    }
                  }}
                  className="m3-interactive inline-flex h-8 items-center gap-1.5 rounded-[16px] px-3 text-[12.5px] font-medium disabled:opacity-60"
                  style={{
                    backgroundColor: 'var(--md-sys-color-primary-container)',
                    color: 'var(--md-sys-color-on-primary-container)',
                  }}
                  title="恢复本会话运行状态"
                >
                  <Play size={12} fill="currentColor" />
                  <span>继续</span>
                </button>
              )}

              {/* Toggle Right Swarm Side Panel */}
              <button
                type="button"
                data-testid="toggle-swarm-sidebar"
                aria-expanded={sidePanelOpen}
                onClick={() => setSidePanelOpen((v) => !v)}
                className="m3-interactive inline-flex h-8 items-center gap-1.5 rounded-[16px] border px-2.5 text-[12.5px] font-medium"
                style={{
                  backgroundColor: sidePanelOpen
                    ? 'var(--md-sys-color-secondary-container)'
                    : 'var(--md-sys-color-surface-container)',
                  borderColor: sidePanelOpen
                    ? 'var(--md-sys-color-primary)'
                    : 'var(--md-sys-color-outline-variant)',
                  color: sidePanelOpen
                    ? 'var(--md-sys-color-on-secondary-container)'
                    : 'var(--md-sys-color-on-surface-variant)',
                }}
                title={sidePanelOpen ? '收起协作侧边栏' : '展开协作侧边栏'}
              >
                <PanelRight size={14} />
                <span>{isSwarm ? 'Swarm' : '看板'}</span>
                {!sidePanelOpen && workingCount > 0 && (
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      effectiveReducedMotion ? '' : 'wb-animate-breathe'
                    }`}
                    style={{ backgroundColor: 'var(--md-sys-color-primary)' }}
                  />
                )}
              </button>

              {/* Quiet Overflow Menu (`⋯`) only visible on explicit demo runs */}
              {onRunDemoAction && runDetail.run.originSurface === 'demo' ? (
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
                          border:
                            '1px solid var(--md-sys-color-outline-variant)',
                          boxShadow: 'var(--md-sys-elevation-level2)',
                        }}
                      >
                        {DEMO_MENU_ITEMS.map((item) => (
                          <button
                            key={item.action}
                            type="button"
                            role="menuitem"
                            disabled={
                              busyDemoAction !== null &&
                              busyDemoAction !== undefined
                            }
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
                          disabled={
                            busyDemoAction !== null &&
                            busyDemoAction !== undefined
                          }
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

          {/* Compact 1-Line Requirement Summary ONLY when Right Side Panel is closed */}
          {specPost && !sidePanelOpen && (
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
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {specFirstLine}
                    </span>
                  </div>
                  {specExpanded ? (
                    <ChevronDown
                      size={15}
                      className="shrink-0"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    />
                  ) : (
                    <ChevronRight
                      size={15}
                      className="shrink-0"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    />
                  )}
                </button>

                <div
                  className="wb-accordion"
                  data-collapsed={specExpanded ? 'false' : 'true'}
                >
                  <div className="wb-accordion-inner">
                    <div className="pb-3">
                      <p
                        className="text-[13px] leading-relaxed whitespace-pre-wrap"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {cleanHumanBriefText(specPost.body)}
                      </p>
                      {specPost.attachments.length > 0 && (
                        <AttachmentGallery
                          key={`${run.runId}:${specPost.seq}`}
                          runId={run.runId}
                          postSeq={specPost.seq}
                          attachments={specPost.attachments}
                          reducedMotion={effectiveReducedMotion}
                        />
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Paused Run Banner */}
          {run.status === 'paused' && (
            <div
              data-testid="chat-paused-banner"
              className="flex shrink-0 items-center justify-between gap-3 px-4 py-2 text-[12.5px]"
              style={{
                backgroundColor: 'var(--m3-status-waiting-container)',
                color: 'var(--m3-status-waiting)',
                borderBottom: '1px solid var(--md-sys-color-outline-variant)',
              }}
            >
              <span>
                {hasExternalMember
                  ? '白板后台协作已暂停：托管成员自动唤醒已停止（不影响原宿主会话继续对话）。'
                  : '会话已停止：所有后台自动唤醒与待派发任务已中止。'}
              </span>
              {onResumeRun && (
                <button
                  type="button"
                  disabled={togglingRunState}
                  onClick={async () => {
                    setTogglingRunState(true);
                    try {
                      await onResumeRun();
                    } finally {
                      setTogglingRunState(false);
                    }
                  }}
                  className="m3-interactive inline-flex h-7 shrink-0 items-center gap-1 px-2.5 text-[11.5px] font-medium"
                  style={{
                    borderRadius: '14px',
                    backgroundColor: 'var(--md-sys-color-surface)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                >
                  <Play size={11} fill="currentColor" />
                  <span>继续运行</span>
                </button>
              )}
            </div>
          )}

          {/* Member Error / Stall Visibility & One-Click Retry */}
          {(() => {
            const erroredMembers = members.filter((m) =>
              Boolean(m.statusReason?.trim()),
            );
            if (erroredMembers.length === 0) return null;
            return (
              <div
                className="shrink-0 space-y-1.5 px-4 py-2.5"
                style={{
                  backgroundColor: 'var(--md-sys-color-error-container)',
                  color: 'var(--md-sys-color-on-error-container)',
                  borderBottom: '1px solid var(--md-sys-color-outline-variant)',
                }}
                data-testid="chat-member-error-banner"
              >
                {erroredMembers.map((member) => {
                  const isRetrying = retryingRoleId === member.roleId;
                  return (
                    <div
                      key={member.roleId}
                      className="flex flex-wrap items-center justify-between gap-2 text-[12.5px]"
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <AlertTriangle size={14} className="shrink-0" />
                        <span className="font-medium">
                          {getSpeakerName(
                            member.roleId,
                            roles,
                            member.templateRoleId,
                          )}
                        </span>
                        <span className="truncate opacity-90">
                          {member.statusReason}
                        </span>
                      </div>
                      {onRetryMember && (
                        <button
                          type="button"
                          disabled={isRetrying}
                          onClick={async () => {
                            setRetryingRoleId(member.roleId);
                            try {
                              await onRetryMember(member.roleId);
                            } finally {
                              setRetryingRoleId(null);
                            }
                          }}
                          className="m3-interactive inline-flex h-7 shrink-0 items-center gap-1 px-2.5 text-[11.5px] font-medium disabled:opacity-60"
                          style={{
                            borderRadius: '14px',
                            backgroundColor: 'var(--md-sys-color-surface)',
                            color: 'var(--md-sys-color-on-surface)',
                          }}
                        >
                          <RefreshCw
                            size={12}
                            className={isRetrying ? 'wb-animate-spin' : ''}
                          />
                          <span>{isRetrying ? '正在唤醒…' : '重试唤醒'}</span>
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            );
          })()}

          {/* Scrollable Group Chat Stream + Right-Gutter Pull-Horizon Rail */}
          <div
            ref={scrollRef}
            className="flex-1 overflow-y-auto"
            style={{ backgroundColor: 'var(--md-sys-color-surface)' }}
          >
            <div className="mx-auto w-full max-w-[920px] py-5 pl-4 pr-10">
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
                      />
                    </div>
                  )}

                  {streamPosts.length === 0 ? (
                    hasWorkingFolder ? (
                      <div className="flex items-stretch pt-2">
                        <div className="min-w-0 flex-1 pb-2">
                          <LiveWorkingFolderStack
                            runDetail={runDetail}
                            roles={roles}
                            providers={providers}
                            liveActivities={liveActivities}
                            isLight={isLight}
                            reducedMotion={effectiveReducedMotion}
                            onOpenMembersTab={handleOpenMembersInPanel}
                          />
                        </div>
                        <div className="w-11 shrink-0" aria-hidden="true" />
                      </div>
                    ) : (
                      <div
                        className="my-12 rounded-[20px] px-6 py-10 text-center"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-surface-container-low)',
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {sortedPosts.length === 0 ? (
                          <div className="space-y-1.5">
                            <div
                              className="text-[15px] font-medium"
                              style={{ color: 'var(--md-sys-color-on-surface)' }}
                            >
                              输入你的需求，开始协作
                            </div>
                            <p className="text-[13px] opacity-85">
                              在下方直接描述目标与约束，成员会按「{preset.name}」流程响应，并自动为你概括会话标题。
                            </p>
                          </div>
                        ) : (
                          <div className="text-[13.5px]">
                            会话已创建，等待成员发布第一条简报，或在下方发送消息。
                          </div>
                        )}
                      </div>
                    )
                  ) : (
                    <>
                      {streamPosts.map((post, idx) => {
                        const anchoredHere = pullAnchors.get(post.seq) ?? [];
                        const isFirstRow =
                          topAnchoredMembers.length === 0 && idx === 0;
                        const isLastRow = idx === streamPosts.length - 1;

                        return (
                          <div
                            key={post.seq}
                            data-post-seq={post.seq}
                            className="flex items-stretch"
                          >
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
                                onOpenInBoard={handleOpenPostInBoard}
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
                            />
                          </div>
                        );
                      })}

                      {hasWorkingFolder && (
                        <div className="flex items-stretch pt-1">
                          <div className="min-w-0 flex-1 pb-2">
                            <LiveWorkingFolderStack
                              runDetail={runDetail}
                              roles={roles}
                              providers={providers}
                              liveActivities={liveActivities}
                              isLight={isLight}
                              reducedMotion={effectiveReducedMotion}
                              onOpenMembersTab={handleOpenMembersInPanel}
                            />
                          </div>
                          <div className="w-11 shrink-0" aria-hidden="true" />
                        </div>
                      )}
                    </>
                  )}
                </div>
              </LayoutGroup>
            </div>
          </div>

          {/* Clean M3 Bottom Composer (Stop button when working & input empty; Send button when typing) */}
          <div className="mx-auto w-full max-w-[920px]">
            <ChatComposer
              runId={run.runId}
              isSwarm={isSwarm}
              isEmptySession={sortedPosts.length === 0}
              members={members}
              roles={roles}
              supersedeTarget={supersedeTarget}
              onClearSupersede={() => setSupersedeTarget(null)}
              pendingMention={pendingMention}
              isWorking={isWorking}
              canRecover={canRecover}
              interruptedReason={runRecoveryMeta.interruptedReason ?? null}
              onStopRun={onStopRun}
              onRecoverRun={onRecoverRun ?? onResumeRun}
              isLight={isLight}
              reducedMotion={effectiveReducedMotion}
              onSubmitPost={onPostMessage}
            />
          </div>
        </div>

        {/* Right AGY-Style Swarm Side Panel */}
        {sidePanelOpen && (
          <SwarmSidePanel
            runDetail={runDetail}
            roles={roles}
            providers={providers}
            userAvatarUrl={userAvatarUrl}
            flightEvents={flightEvents}
            liveActivities={liveActivities}
            isReconnecting={isReconnecting}
            focusSeq={boardFocusSeq}
            requestedTab={requestedSideTab}
            theme={theme}
            reducedMotion={effectiveReducedMotion}
            onClose={() => setSidePanelOpen(false)}
            onSelectSeq={scrollToSeq}
            onMentionRole={handleInsertRoleMention}
            onRetryMember={
              onRetryMember
                ? (roleId) => {
                    void onRetryMember(roleId);
                  }
                : undefined
            }
          />
        )}
      </div>
    </MotionConfig>
  );
}
