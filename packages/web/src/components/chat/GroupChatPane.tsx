import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { WorkingStatus } from './AgentActivity';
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
  MoreHorizontal,
  PanelRight,
  Play,
  RefreshCw,
  RotateCcw,
  Upload,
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
  SwarmPlanEdit,
} from '@whiteboard/protocol';
import {
  SwarmSidePanel,
  type FlightDeltaEvent,
  type SwarmTabId,
} from '../swarm';
import { safeStorage } from '../../api/safeStorage';
import { extractBrowserDroppedFiles } from '../../api/desktopDrop';
import { AttachmentGallery } from './AttachmentGallery';
import { BriefMessageRow } from './BriefMessageRow';
import { ChatComposer } from './ChatComposer';
import { LiveWorkingFolderStack } from './LiveWorkingFolderStack';
import { createChatRowRegistry, firstVisibleRowIndex, placeholderHeight, visitVisibleRows, type ChatRowRegistry } from './rowWindow';
import { updateRunDraft } from './draftStore';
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

/** A shared observer updates this row only, keeping off-screen siblings stable. */
function VirtualChatRow({ rowKey, seq, enabled, registry, heights, pinned, outline, children }: {
  rowKey: string;
  seq: number;
  enabled: boolean;
  registry: ChatRowRegistry;
  heights: Map<string, number>;
  pinned: Set<string>;
  outline: boolean;
  children: ReactNode;
}) {
  const node = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!enabled || !node.current) return;
    return registry.observe(node.current, rowKey, setVisible);
  }, [enabled, registry, rowKey]);
  const mounted = !enabled || visible || pinned.has(rowKey);
  return <div ref={node} data-post-seq={seq} data-virtual-key={rowKey}
    data-mounted={mounted ? 'true' : 'false'}
    onFocusCapture={() => pinned.add(rowKey)}
    onPointerDownCapture={(event) => { if ((event.target as Element).closest('button,input,textarea,select,[contenteditable]')) pinned.add(rowKey); }}
    className="flex items-stretch"
    style={{ ...(mounted ? {} : { height: placeholderHeight(heights, rowKey) }),
      outline: outline ? '2px solid var(--md-sys-color-primary)' : undefined, outlineOffset: '-2px' }}>
    {mounted ? children : null}
  </div>;
}

function firstVisibleChatRow(host: HTMLElement | null, viewportTop: number): HTMLElement | null {
  if (!host) return null;
  const rows = host.children;
  const index = firstVisibleRowIndex(rows.length, viewportTop, (i) => rows[i].getBoundingClientRect().bottom);
  const row = rows.item(index);
  return row instanceof HTMLElement && row.dataset.postSeq ? row : null;
}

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
  onLoadOlder?: () => Promise<void>;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadSeq?: (seq: number) => Promise<void>;
  onToggleFocus?: () => void;
  focusMode?: boolean;
  onEditPlan?: (edit: SwarmPlanEdit) => Promise<void>;
  onExportMarkdown?: (seq: number, open: boolean) => Promise<string>;
  onRequestHistory?: () => Promise<void>;
  jumpTarget?: { seq: number; nonce: number } | null;
  optimizeVisibleRows?: boolean;
  desktopDragOver?: { active: boolean; count: number } | null;
  pendingDesktopDrop?: { dropId: string; runId: string; nonce: number } | null;
}

const readingPositions = new Map<string, { seq: number; offset: number }>();
const returnPositions = new Map<string, { seq: number; offset: number }>();
const supersedeByRun = new Map<string, BoardPost>();
function savedSidePanelOpen(projectId: string, fallback: boolean): boolean {
  const value = safeStorage.getItem(`wb.side-panel.open.${projectId}`);
  return value === 'true' ? true : value === 'false' ? false : fallback;
}
const lastViewedSeqByRun = new Map<string, number>();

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
  onLoadOlder,
  hasOlder = false,
  loadingOlder = false,
  onLoadSeq,
  onToggleFocus,
  focusMode = false,
  onEditPlan,
  onExportMarkdown,
  onRequestHistory,
  jumpTarget,
  optimizeVisibleRows = true,
  desktopDragOver = null,
  pendingDesktopDrop = null,
}: GroupChatPaneProps) {
  const osReducedMotion = useReducedMotion();
  const effectiveReducedMotion = Boolean(reducedMotion || osReducedMotion);
  const isLight = theme === 'light';

  const { run, preset, members, posts } = runDetail;
  const isSwarm = preset?.mode === 'swarm';

  const [specExpanded, setSpecExpanded] = useState(false);
  const [sidePanelOpen, setSidePanelOpen] = useState<boolean>(() =>
    savedSidePanelOpen(run.projectId, Boolean(preset?.mode === 'swarm')),
  );
  const setUserSidePanelOpen = useCallback((open: boolean) => {
    safeStorage.setItem(`wb.side-panel.open.${run.projectId}`, String(open));
    setSidePanelOpen(open);
  }, [run.projectId]);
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
  const [pendingDraft, setPendingDraft] = useState<{ runId: string; text: string; nonce: number; replyTo?: number } | null>(null);
  const [selection, setSelection] = useState<{ seq: number; text: string } | null>(null);
  const [selectionRole, setSelectionRole] = useState('');
  const [newMessageCount, setNewMessageCount] = useState(0);
  const [awayCount, setAwayCount] = useState(0);
  const [returnPosition, setReturnPosition] = useState<{ seq: number; offset: number } | null>(() => returnPositions.get(run.runId) ?? null);
  const [focusedMemberId, setFocusedMemberId] = useState('');
  const [renderAllRows, setRenderAllRows] = useState(false);
  const [supersedeTarget, setSupersedeTarget] = useState<BoardPost | null>(
    () => supersedeByRun.get(run.runId) ?? null,
  );
  const [menuOpen, setMenuOpen] = useState(false);
  const [sweptSeqs, setSweptSeqs] = useState<Set<number>>(() => new Set());
  const [sweepTick, setSweepTick] = useState(0);
  const [recentlyPulledRoleIds, setRecentlyPulledRoleIds] = useState<
    Set<string>
  >(() => new Set());
  const [browserDragOver, setBrowserDragOver] = useState(false);
  const [pendingDroppedFiles, setPendingDroppedFiles] = useState<{
    runId: string;
    files: File[];
    ignoredDirCount: number;
    nonce: number;
  } | null>(null);
  const browserDragDepthRef = useRef(0);
  const browserDropNonceRef = useRef(0);

  const scrollRef = useRef<HTMLDivElement>(null);
  const activeRunRef = useRef(run.runId);
  activeRunRef.current = run.runId;
  const streamContentRef = useRef<HTMLDivElement>(null);
  const rowsHostRef = useRef<HTMLDivElement>(null);
  const lineFrameRef = useRef(0);
  const refreshLinesRef = useRef<() => void>(() => {});
  const applyAnchorRef = useRef<() => void>(() => {});
  const [relationshipLines, setRelationshipLines] = useState<Array<{ key: string; from: number; to: number }>>([]);
  const wasNearBottomRef = useRef<boolean>(true);
  const menuRef = useRef<HTMLDivElement>(null);
  const prevScrollRunIdRef = useRef<string | null>(null);
  const prevPullRunIdRef = useRef<string | null>(null);
  const prevLatestSeqRef = useRef<number>(0);
  const pendingScrollSeqRef = useRef<number | null>(null);
  const pendingAnchorRef = useRef<{ runId: string; seq: number; offset: number; knownSeqs?: Set<number>; beforeLatestSeq?: number; checkedPosts?: readonly BoardPost[]; hasNewRows?: boolean } | null>(null);
  const handledJumpRef = useRef<{ runId: string; nonce: number } | null>(null);
  const rowHeightsRef = useRef(new Map<string, number>());
  const pinnedRowsRef = useRef(new Set<string>());
  const rowRegistry = useMemo(() => createChatRowRegistry(
    () => scrollRef.current,
    (key, height) => rowHeightsRef.current.set(key, height),
    () => { refreshLinesRef.current(); applyAnchorRef.current(); },
    (key) => pinnedRowsRef.current.has(key),
  ), []);
  useEffect(() => () => rowRegistry.disconnect(), [rowRegistry]);
  const prevPulledByRoleRef = useRef<Map<string, number>>(new Map());
  const lastHandledPullRevRef = useRef<number>(-1);
  const timersRef = useRef<number[]>([]);

  useEffect(() => {
    const last = lastViewedSeqByRun.get(run.runId);
    setAwayCount(last === undefined ? 0 : Math.max(0, run.nextSeq - 1 - last));
  }, [run.runId]);
  useEffect(() => {
    lastViewedSeqByRun.set(run.runId, run.nextSeq - 1);
  }, [run.runId, run.nextSeq]);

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

  const virtualRowsEnabled = optimizeVisibleRows && !renderAllRows && typeof IntersectionObserver !== 'undefined' && typeof ResizeObserver !== 'undefined';


  const latestSeq =
    sortedPosts.length > 0 ? sortedPosts[sortedPosts.length - 1].seq : 0;
  const postBySeq = useMemo(() => new Map(streamPosts.map((post) => [post.seq, post])), [streamPosts]);

  const refreshRelationshipLines = useCallback(() => {
    if (lineFrameRef.current) return;
    lineFrameRef.current = window.requestAnimationFrame(() => {
      lineFrameRef.current = 0;
      const container = scrollRef.current;
      const content = streamContentRef.current;
      if (!container || !content) return;
      const viewport = container.getBoundingClientRect();
      const contentTop = content.getBoundingClientRect().top;
      const positions = new Map<number, number>();
      const rows = rowsHostRef.current?.children;
      if (rows) {
        visitVisibleRows(rows.length, viewport.top, viewport.bottom,
          (index) => rows[index].getBoundingClientRect(), (index, rect) => {
            const row = rows[index] as HTMLElement;
            if (row.dataset.mounted === 'true' && row.dataset.postSeq) positions.set(Number(row.dataset.postSeq), (rect.top + rect.bottom) / 2 - contentTop);
          });
      }
      const next: Array<{ key: string; from: number; to: number }> = [];
      for (const [seq, from] of positions) {
        const post = postBySeq.get(seq);
        if (!post) continue;
        for (const target of [post.replyToSeq, post.supersedesSeq]) {
          if (target === null) continue;
          const to = positions.get(target);
          if (to !== undefined) next.push({ key: `${post.seq}:${target}`, from, to });
        }
      }
      setRelationshipLines((previous) => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    });
  }, [postBySeq]);
  refreshLinesRef.current = refreshRelationshipLines;
  useEffect(() => {
    refreshRelationshipLines();
    return () => { if (lineFrameRef.current) { window.cancelAnimationFrame(lineFrameRef.current); lineFrameRef.current = 0; } };
  }, [refreshRelationshipLines]);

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

  const workingCount = useMemo(
    () =>
      members.filter((m) => getMemberBotActivity(m, runDetail) === 'working')
        .length,
    [members, runDetail],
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

  // Strictly counts `host` members only so an external coordinator never locks the input composer.
  const isWorking = useMemo(
    () =>
      (run.status === 'running' || run.status === 'waiting_decision') &&
      members.some(
        (m) =>
          m.executionMode !== 'external' &&
          (m.sessionState === 'working' || m.materialization === 'spawning'),
      ),
    [run.status, members],
  );

  const canRecover = Boolean(run.canRecover);

  // Compact header avatars: in Swarm mode, prioritize woken members so 7+ standby bots don't crowd the header
  const headerMembers = useMemo(() => {
    if (!isSwarm) return members;
    const woken = members.filter((m) => m.materialization !== 'standby');
    return woken.length > 0 ? woken : members.slice(0, 4);
  }, [isSwarm, members]);

  const scrollToSeq = useCallback(
    (seq: number) => {
      if (specPost && seq === specPost.seq) {
        if (sidePanelOpen) setBoardFocusSeq({ seq, nonce: Date.now() });
        else setSpecExpanded(true);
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
      } else if (onLoadSeq) {
        pendingScrollSeqRef.current = seq;
        void onLoadSeq(seq).catch(() => { if (prevScrollRunIdRef.current === run.runId) pendingScrollSeqRef.current = null; });
      }
    },
    [effectiveReducedMotion, specPost, sidePanelOpen, onLoadSeq, run.runId],
  );

  useEffect(() => {
    if (!jumpTarget || (handledJumpRef.current?.runId === run.runId && handledJumpRef.current.nonce === jumpTarget.nonce)) return;
    handledJumpRef.current = { runId: run.runId, nonce: jumpTarget.nonce };
    scrollToSeq(jumpTarget.seq);
  }, [jumpTarget, scrollToSeq, run.runId]);

  useEffect(() => {
    if (focusMode) setSidePanelOpen(false);
    else setSidePanelOpen(savedSidePanelOpen(run.projectId, Boolean(isSwarm)));
  }, [focusMode, run.projectId, isSwarm]);


  const applyPendingAnchor = useCallback(() => {
    const anchor = pendingAnchorRef.current;
    if (anchor?.knownSeqs && anchor.checkedPosts !== streamPosts) {
      anchor.checkedPosts = streamPosts;
      anchor.hasNewRows = streamPosts.some((post) => post.seq <= (anchor.beforeLatestSeq ?? 0) && !anchor.knownSeqs!.has(post.seq));
    }
    if (anchor && anchor.runId === run.runId && (!anchor.knownSeqs || anchor.hasNewRows)) {
      const container = scrollRef.current;
      const row = container?.querySelector<HTMLElement>(`[data-post-seq="${anchor.seq}"]`);
      if (container && row) {
        container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - anchor.offset;
        pendingAnchorRef.current = null;
        wasNearBottomRef.current = false;
      }
    }
    const seq = pendingScrollSeqRef.current;
    if (seq === null) return;
    const target = scrollRef.current?.querySelector<HTMLElement>(`[data-post-seq="${seq}"]`);
    if (target) {
      pendingScrollSeqRef.current = null;
      target.scrollIntoView({ behavior: 'auto', block: 'center' });
    }
  }, [run.runId, streamPosts]);
  applyAnchorRef.current = applyPendingAnchor;
  useLayoutEffect(() => { applyPendingAnchor(); }, [applyPendingAnchor, posts]);

  const requestSupersede = useCallback((post: BoardPost, draft?: string) => {
    supersedeByRun.set(run.runId, post);
    setSupersedeTarget(post);
    if (draft !== undefined) {
      updateRunDraft(run.runId, (current) => ({ ...current, text: current.text ? `${current.text}\n\n${draft}` : draft }));
      setPendingDraft({ runId: run.runId, text: '', nonce: Date.now() });
    }
  }, [run.runId]);

  const handleInsertRoleMention = useCallback((roleId: string) => {
    setPendingMention({ token: `@${roleId}`, nonce: Date.now() });
  }, []);

  const captureSelection = useCallback(() => {
    const selected = window.getSelection();
    const text = selected?.toString().trim();
    const node = selected?.anchorNode;
    const element = node instanceof Element ? node : node?.parentElement;
    const row = element?.closest<HTMLElement>('[data-post-seq]');
    if (text && row && scrollRef.current?.contains(row) && row.contains(selected?.focusNode ?? null)) {
      if (row.dataset.virtualKey) pinnedRowsRef.current.add(row.dataset.virtualKey);
      setSelection({ seq: Number(row.dataset.postSeq), text });
    }
  }, []);

  const insertSelectionDraft = useCallback((text: string, replyTo: number) => {
    updateRunDraft(run.runId, (current) => ({ ...current, text: current.text ? `${current.text}\n\n${text}` : text, replyTo }));
    setPendingDraft({ runId: run.runId, text: '', nonce: Date.now() });
    setSelection(null);
  }, [run.runId]);

  const handleOpenPostInBoard = useCallback((seq: number) => {
    setUserSidePanelOpen(true);
    setRequestedSideTab(null);
    setBoardFocusSeq({ seq, nonce: Date.now() });
  }, [setUserSidePanelOpen]);

  const handleOpenMembersInPanel = useCallback(() => {
    setUserSidePanelOpen(true);
    setBoardFocusSeq(null);
    setRequestedSideTab({ tab: 'members', nonce: Date.now() });
  }, [setUserSidePanelOpen]);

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
      setSupersedeTarget(supersedeByRun.get(runId) ?? null);
      setPendingDraft(null);
      setPendingMention(null);
      setSelection(null);
      setFocusedMemberId('');
      setReturnPosition(returnPositions.get(runId) ?? null);
      setSpecExpanded(false);
      setBoardFocusSeq(null);
      setSidePanelOpen(focusMode ? false : savedSidePanelOpen(run.projectId, Boolean(preset?.mode === 'swarm')));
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
  }, [run.runId, run.projectId, focusMode, preset?.mode, members, posts, triggerPullFeedback]);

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
    pendingScrollSeqRef.current = null;
    pendingAnchorRef.current = null;
    prevLatestSeqRef.current = latestSeq;
    wasNearBottomRef.current = true;
    setNewMessageCount(0);

    const snap = () => {
      const container = scrollRef.current;
      if (container) {
        const saved = readingPositions.get(run.runId);
        const row = saved && container.querySelector<HTMLElement>(`[data-post-seq="${saved.seq}"]`);
        if (saved && row) {
          container.scrollTop += row.getBoundingClientRect().top - container.getBoundingClientRect().top - saved.offset;
          wasNearBottomRef.current = false;
        } else if (!saved) container.scrollTop = container.scrollHeight;
      }
    };
    const saved = readingPositions.get(run.runId);
    if (saved && !scrollRef.current?.querySelector(`[data-post-seq="${saved.seq}"]`) && onLoadSeq) {
      pendingAnchorRef.current = { runId: run.runId, ...saved };
      void onLoadSeq(saved.seq).catch(() => { if (pendingAnchorRef.current?.runId === run.runId) pendingAnchorRef.current = null; });
    }
    snap();
    const rafId = window.requestAnimationFrame(snap);
    return () => window.cancelAnimationFrame(rafId);
  }, [run.runId, latestSeq, onLoadSeq]);

  // Virtual rows replace placeholders after the initial scroll. Reflow also
  // changes the content height when the project rail or inspector resizes.
  // Follow the bottom only if the reader was there before the layout change.
  useLayoutEffect(() => {
    const container = scrollRef.current;
    const content = streamContentRef.current;
    const rows = rowsHostRef.current;
    if (!container || !content || !rows || typeof ResizeObserver === 'undefined') return;
    const bottom = () => container.scrollHeight - container.clientHeight;
    let previousBottom = bottom();
    let lastRow = rows.lastElementChild;
    let pinned = !readingPositions.has(run.runId) && Math.abs(previousBottom - container.scrollTop) <= 2;
    const trackScroll = () => {
      // A browser scroll event can precede the resize notification.
      if (bottom() === previousBottom) pinned = Math.abs(previousBottom - container.scrollTop) <= 2;
    };
    const ro = new ResizeObserver(() => {
      const nextBottom = bottom();
      // New posts have a separate smooth-scroll and unread-count policy.
      if (pinned && nextBottom !== previousBottom && lastRow === rows.lastElementChild &&
          !pendingAnchorRef.current && pendingScrollSeqRef.current === null) {
        container.scrollTop = nextBottom;
      }
      previousBottom = nextBottom;
      lastRow = rows.lastElementChild;
      trackScroll();
    });
    container.addEventListener('scroll', trackScroll);
    ro.observe(container);
    ro.observe(content);
    return () => {
      container.removeEventListener('scroll', trackScroll);
      ro.disconnect();
    };
  }, [run.runId]);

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
      if (wasNearBottomRef.current) {
        container.scrollTo({
          top: container.scrollHeight,
          behavior: effectiveReducedMotion ? 'auto' : 'smooth',
        });
      } else {
        setNewMessageCount((count) => count + streamPosts.filter((post) => post.seq > prevLatestSeqRef.current).length);
      }
    }
    prevLatestSeqRef.current = latestSeq;
  }, [latestSeq, effectiveReducedMotion, streamPosts]);

  const specFirstLine = useMemo(() => {
    if (!specPost) return '';
    const cleaned = cleanHumanBriefText(specPost.body);
    return cleaned.split('\n').find((line) => line.trim().length > 0) ?? cleaned;
  }, [specPost]);

  useEffect(() => {
    browserDragDepthRef.current = 0;
    setBrowserDragOver(false);
  }, [run.runId]);

  useEffect(() => {
    const resetDrag = () => {
      browserDragDepthRef.current = 0;
      setBrowserDragOver(false);
    };
    window.addEventListener('blur', resetDrag);
    return () => window.removeEventListener('blur', resetDrag);
  }, []);

  const isPaneDragOver = Boolean(desktopDragOver?.active || browserDragOver);
  const draggedItemCount = desktopDragOver?.active ? desktopDragOver.count : 0;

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
        {/* Center Conversation Column — supports pane-wide drag-and-drop */}
        <div
          onDragEnter={(e) => {
            if (!Array.from(e.dataTransfer.types).includes('Files')) return;
            e.preventDefault();
            browserDragDepthRef.current += 1;
            setBrowserDragOver(true);
          }}
          onDragOver={(e) => {
            if (!Array.from(e.dataTransfer.types).includes('Files')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
          }}
          onDragLeave={(e) => {
            if (!Array.from(e.dataTransfer.types).includes('Files')) return;
            e.preventDefault();
            browserDragDepthRef.current = Math.max(0, browserDragDepthRef.current - 1);
            if (browserDragDepthRef.current === 0) {
              setBrowserDragOver(false);
            }
          }}
          onDrop={(e) => {
            if (!Array.from(e.dataTransfer.types).includes('Files')) return;
            e.preventDefault();
            browserDragDepthRef.current = 0;
            setBrowserDragOver(false);
            const { files, ignoredDirCount } = extractBrowserDroppedFiles(e.dataTransfer);
            if (files.length > 0 || ignoredDirCount > 0) {
              browserDropNonceRef.current += 1;
              setPendingDroppedFiles({
                runId: run.runId,
                files,
                ignoredDirCount,
                nonce: browserDropNonceRef.current,
              });
            }
          }}
          className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          {/* Pure-GPU Pane-Wide File Drop Overlay (opacity + scale ONLY — zero blur/filter) */}
          <div
            aria-hidden={!isPaneDragOver}
            data-testid="chat-drop-overlay"
            data-active={isPaneDragOver ? 'true' : 'false'}
            className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center p-6"
            style={{
              backgroundColor: isLight
                ? 'rgb(247 249 255 / 0.84)'
                : 'rgb(16 20 23 / 0.84)',
              opacity: isPaneDragOver ? 1 : 0,
              transition: effectiveReducedMotion ? 'none' : 'opacity 140ms ease',
            }}
          >
            <div
              className="flex max-w-[440px] flex-col items-center gap-2 rounded-[24px] px-7 py-6 text-center"
              style={{
                backgroundColor: 'var(--md-sys-color-primary-container)',
                color: 'var(--md-sys-color-on-primary-container)',
                border: '2px dashed var(--md-sys-color-primary)',
                boxShadow: 'var(--md-sys-elevation-level2)',
                transform: isPaneDragOver ? 'scale(1)' : 'scale(0.97)',
                transition: effectiveReducedMotion
                  ? 'none'
                  : 'transform 160ms cubic-bezier(0.2, 0.9, 0.2, 1)',
              }}
            >
              <div
                className="flex h-11 w-11 items-center justify-center rounded-full"
                style={{
                  backgroundColor: 'var(--md-sys-color-primary)',
                  color: 'var(--md-sys-color-on-primary)',
                }}
              >
                <Upload size={20} />
              </div>
              <div className="text-[15px] font-medium">
                {draggedItemCount > 0
                  ? `松开将 ${draggedItemCount} 个项目加入当前会话`
                  : '松开即可加入当前会话'}
              </div>
              <p className="text-[12.5px] opacity-85">
                工作区文件自动引用路径 · 外部图片/文件自动导入附件（最多 8 个，单个 ≤ 10 MB）
              </p>
            </div>
          </div>
          {/* Minimal M3 Top App Bar (56px) */}
          <header
            className="wb-chat-header flex min-h-14 shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-2"
            style={{
              backgroundColor: 'var(--md-sys-color-surface)',
              borderBottom: '1px solid var(--md-sys-color-outline-variant)',
            }}
          >
            <div className="flex min-w-0 flex-[1_1_12rem] items-center gap-2.5">
              <h1
                className="min-w-0 truncate text-[16px] font-semibold tracking-tight"
                style={{ color: 'var(--md-sys-color-on-surface)' }}
                title={run.title}
                tabIndex={0}
              >
                {run.title}
              </h1>
              {isWorking && (
                <WorkingStatus count={workingCount} isLight={isLight} reducedMotion={effectiveReducedMotion} />
              )}
            </div>

            <div className="ml-auto flex max-w-full flex-wrap items-center justify-end gap-2">
              {onToggleFocus && <button type="button" onClick={onToggleFocus} aria-pressed={focusMode} className="m3-interactive rounded px-2 py-1 text-[12px]" style={{ color: 'var(--md-sys-color-primary)' }}>{focusMode ? '退出专注' : '专注'}</button>}
              <select aria-label="聚焦成员消息" value={focusedMemberId} onChange={(event) => setFocusedMemberId(event.target.value)} className="max-w-[120px] rounded px-1 py-1 text-[11px]" style={{ backgroundColor: 'var(--md-sys-color-surface-container)', color: 'var(--md-sys-color-on-surface)' }}><option value="">全部成员</option>{members.map((member) => <option key={member.roleId} value={member.roleId}>{getSpeakerName(member.roleId, roles, member.templateRoleId)}</option>)}</select>
              {optimizeVisibleRows && <button type="button" onClick={() => setRenderAllRows((value) => !value)} aria-pressed={renderAllRows} title="显示全部消息可逐条使用键盘访问" className="m3-interactive rounded px-2 py-1 text-[11px]" style={{ color: 'var(--md-sys-color-primary)' }}>{renderAllRows ? '按需显示' : '显示全部'}</button>}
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
                className={`wb-header-members ${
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
                onClick={() => setUserSidePanelOpen(!sidePanelOpen)}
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
          {awayCount > 0 && <div role="status" className="mx-4 mb-1 flex items-center justify-between gap-2 rounded-xl px-3 py-1.5 text-[12px]" style={{ backgroundColor: 'var(--md-sys-color-secondary-container)', color: 'var(--md-sys-color-on-secondary-container)' }}><span>离开期间新增 {awayCount} 条记录</span><button type="button" onClick={() => setAwayCount(0)} aria-label="关闭离开期间进展">×</button></div>}
          <div
            ref={scrollRef}
            onMouseUp={captureSelection}
            onKeyUp={captureSelection}
            onScroll={(e) => {
              refreshRelationshipLines();
              const el = e.currentTarget;
              wasNearBottomRef.current =
                el.scrollHeight - el.scrollTop - el.clientHeight < 140;
              if (wasNearBottomRef.current) {
                readingPositions.delete(run.runId);
                setNewMessageCount(0);
              } else {
                const top = el.getBoundingClientRect().top;
                const row = firstVisibleChatRow(rowsHostRef.current, top);
                if (row?.dataset.postSeq) readingPositions.set(run.runId, { seq: Number(row.dataset.postSeq), offset: row.getBoundingClientRect().top - top });
              }
            }}
            className="wb-chat-stream isolate min-h-0 flex-1 overflow-y-auto"
            style={{ backgroundColor: 'var(--md-sys-color-surface)' }}
          >
            <div ref={streamContentRef} className="relative mx-auto w-full max-w-[920px] py-5 pl-4 pr-10">
              <svg aria-hidden="true" className="pointer-events-none absolute left-0 top-0 h-full w-4 overflow-visible" style={{ color: 'var(--md-sys-color-outline)' }}>{relationshipLines.map((line) => <path key={line.key} d={`M 15 ${line.from} H 5 V ${line.to} H 15`} fill="none" stroke="currentColor" strokeWidth="1.25" />)}</svg>
              {hasOlder && onLoadOlder && <button type="button" disabled={loadingOlder} onClick={() => {
                const container = scrollRef.current;
                if (container) {
                  const top = container.getBoundingClientRect().top;
                  const row = firstVisibleChatRow(rowsHostRef.current, top);
                  if (row?.dataset.postSeq) pendingAnchorRef.current = { runId: run.runId, seq: Number(row.dataset.postSeq), offset: row.getBoundingClientRect().top - top, knownSeqs: new Set(streamPosts.map((post) => post.seq)), beforeLatestSeq: latestSeq };
                }
                void onLoadOlder().catch(() => { if (pendingAnchorRef.current?.runId === run.runId) pendingAnchorRef.current = null; });
              }} className="m3-interactive mb-3 rounded px-2 py-1 text-[12px] disabled:opacity-50" style={{ color: 'var(--md-sys-color-primary)' }}>{loadingOlder ? '加载中…' : '加载更早消息'}</button>}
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

                  <div ref={rowsHostRef} className="flex flex-col">
                  {streamPosts.length === 0 ? (
                    hasWorkingFolder ? null : (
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
                    streamPosts.map((post, idx) => {
                      const virtualKey = `${run.runId}:${post.seq}`;
                      const anchoredHere = pullAnchors.get(post.seq) ?? [];
                      const isFirstRow =
                        topAnchoredMembers.length === 0 && idx === 0;
                      const isLastRow = idx === streamPosts.length - 1;
                      const isRowSwept = sweptSeqs.has(post.seq);

                      return (
                        <VirtualChatRow key={virtualKey} rowKey={virtualKey} seq={post.seq}
                          enabled={virtualRowsEnabled} registry={rowRegistry} heights={rowHeightsRef.current}
                          pinned={pinnedRowsRef.current}
                          outline={Boolean(focusedMemberId && (post.authorRole === focusedMemberId || post.mentions.includes(`@${focusedMemberId}`)))}>
                          <div className="min-w-0 flex-1 pb-4">
                            {(post.replyToSeq !== null || post.supersedesSeq !== null) && <div className="mb-1 ml-11 flex flex-wrap gap-2 border-l-2 pl-2 text-[11px]" style={{ borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface-variant)' }}>
                              {post.replyToSeq !== null && <button type="button" className="underline" onClick={() => scrollToSeq(post.replyToSeq!)}>回复 #{post.replyToSeq}</button>}
                              {post.supersedesSeq !== null && <button type="button" className="underline" onClick={() => scrollToSeq(post.supersedesSeq!)}>更新 #{post.supersedesSeq}</button>}
                            </div>}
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
                              isSwept={isRowSwept}
                              sweepTick={isRowSwept ? sweepTick : 0}
                              isLight={isLight}
                              reducedMotion={effectiveReducedMotion}
                              onEditPost={onEditPost}
                              onRetractPost={onRetractPost}
                              onUndoRetract={onUndoRetract}
                              onRequestSupersede={requestSupersede}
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
                        </VirtualChatRow>
                      );
                    })
                  )}
                  </div>
                </div>
              </LayoutGroup>
            </div>
          </div>

          {selection && <div className="mx-auto mb-2 flex max-w-[920px] flex-wrap items-center gap-2 rounded-xl px-3 py-2 text-[12px]" style={{ backgroundColor: 'var(--md-sys-color-surface-container-high)', color: 'var(--md-sys-color-on-surface)' }}>
            <span>已选中 #{selection.seq} 的文字</span>
            <button type="button" onClick={() => insertSelectionDraft(selection.text.split('\n').map((line) => `> ${line}`).join('\n') + '\n\n', selection.seq)} className="underline">引用</button>
            <button type="button" onClick={() => insertSelectionDraft(selection.text.split('\n').map((line) => `> ${line}`).join('\n') + '\n\n请进一步说明：', selection.seq)} className="underline">追问</button>
            <select aria-label="选择要交给的成员" value={selectionRole} onChange={(event) => setSelectionRole(event.target.value)} className="rounded px-1" style={{ backgroundColor: 'var(--md-sys-color-surface)', color: 'var(--md-sys-color-on-surface)' }}><option value="">选择成员</option>{members.map((member) => <option key={member.roleId} value={member.roleId}>{getSpeakerName(member.roleId, roles, member.templateRoleId)}</option>)}</select>
            <button type="button" disabled={!selectionRole} onClick={() => insertSelectionDraft(`@${selectionRole}\n\n` + selection.text.split('\n').map((line) => `> ${line}`).join('\n') + '\n\n', selection.seq)} className="underline disabled:opacity-40">交给成员</button>
            <button type="button" onClick={() => setSelection(null)} aria-label="关闭划词操作">×</button>
          </div>}

          {newMessageCount > 0 && <button type="button" onClick={() => {
            const container = scrollRef.current;
            const saved = readingPositions.get(run.runId);
            if (saved) { returnPositions.set(run.runId, saved); setReturnPosition(saved); }
            if (container) container.scrollTo({ top: container.scrollHeight, behavior: effectiveReducedMotion ? 'auto' : 'smooth' });
            setNewMessageCount(0);
            readingPositions.delete(run.runId);
          }} className="m3-interactive mx-auto mb-2 rounded-full px-3 py-1 text-[12px]" style={{ backgroundColor: 'var(--md-sys-color-primary-container)', color: 'var(--md-sys-color-on-primary-container)' }}>{newMessageCount} 条新消息 · 查看最新</button>}
          {returnPosition && <button type="button" onClick={() => {
            const container = scrollRef.current;
            const row = container?.querySelector<HTMLElement>(`[data-post-seq="${returnPosition.seq}"]`);
            if (container && row) {
              const key = `${run.runId}:${returnPosition.seq}`;
              pinnedRowsRef.current.add(key);
              pendingAnchorRef.current = { runId: run.runId, ...returnPosition };
              applyAnchorRef.current();
            } else if (onLoadSeq) {
              pendingAnchorRef.current = { runId: run.runId, ...returnPosition };
              const saved = returnPosition;
              void onLoadSeq(returnPosition.seq).catch(() => { if (pendingAnchorRef.current?.runId === run.runId) pendingAnchorRef.current = null; returnPositions.set(run.runId, saved); if (prevScrollRunIdRef.current === run.runId) setReturnPosition(saved); });
            } else {
              return;
            }
            returnPositions.delete(run.runId);
            setReturnPosition(null);
          }} className="m3-interactive mx-auto mb-2 rounded px-2 py-1 text-[12px]" style={{ color: 'var(--md-sys-color-primary)' }}>返回上次阅读位置</button>}

          {/* Unified M3 Bottom Dock: LiveWorkingFolderStack flush on top of ChatComposer */}
          <div
            data-testid="chat-bottom-dock"
            className="wb-chat-dock mx-auto w-full max-w-[920px] shrink-0"
          >
            <ChatComposer
              runId={run.runId}
              workspaceCwd={run.workspaceCwd}
              pendingDraft={pendingDraft}
              pendingDesktopDrop={pendingDesktopDrop}
              pendingDroppedFiles={pendingDroppedFiles}
              paneDropManaged
              isSwarm={isSwarm}
              isEmptySession={sortedPosts.length === 0}
              postBySeq={postBySeq}
              defaultRecipients={isSwarm
                ? [preset.coordinatorRoleId ?? preset.stages[0]?.roleIds.find(id => members.some(m => m.roleId === id)) ?? members[0]?.roleId ?? '']
                : preset.stages.find(stage => stage.id === run.currentStageId)?.roleIds}
              members={members}
              roles={roles}
              supersedeTarget={supersedeTarget}
              onClearSupersede={(expectedSeq) => {
                if (expectedSeq !== undefined && supersedeByRun.get(run.runId)?.seq !== expectedSeq) return;
                supersedeByRun.delete(run.runId);
                if (activeRunRef.current === run.runId) setSupersedeTarget(null);
              }}
              pendingMention={pendingMention}
              isWorking={isWorking}
              canRecover={canRecover}
              interruptedReason={run.interruptedReason ?? null}
              onStopRun={onStopRun}
              onRecoverRun={onRecoverRun ?? onResumeRun}
              isLight={isLight}
              reducedMotion={effectiveReducedMotion}
              topDockSlot={
                  <LiveWorkingFolderStack
                    key={run.runId}
                    runDetail={runDetail}
                    roles={roles}
                    providers={providers}
                    liveActivities={liveActivities}
                    isLight={isLight}
                    reducedMotion={effectiveReducedMotion}
                    onOpenMembersTab={handleOpenMembersInPanel}
                  />
              }
              onSubmitPost={onPostMessage}
            />
          </div>
        </div>

        {/* Right AGY-Style Swarm Side Panel */}
        {sidePanelOpen && (
          <>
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
            onClose={() => setUserSidePanelOpen(false)}
            onEditPlan={onEditPlan}
            onExportMarkdown={onExportMarkdown}
            hasOlder={hasOlder}
            onRequestHistory={onRequestHistory}
            onSelectSeq={seq => {
              if (window.innerWidth < 980) setSidePanelOpen(false);
              if (specPost?.seq === seq) setSpecExpanded(true);
              else scrollToSeq(seq);
            }}
            onMentionRole={handleInsertRoleMention}
            onRetryMember={
              onRetryMember
                ? (roleId) => {
                    void onRetryMember(roleId);
                  }
                : undefined
            }
          />
          </>
        )}
      </div>
    </MotionConfig>
  );
}
