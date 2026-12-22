import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { PanelRightClose } from 'lucide-react';
import type {
  MemberLiveActivity,
  ProviderCapability,
  RoleProfile,
  RunDetail,
  SwarmPlanEdit,
} from '@whiteboard/protocol';
import { safeStorage } from '../../api/safeStorage';
import { isCapabilityWorkflow } from '../../api/swarmUi';
import { CapabilityBetaBadge } from '../CapabilityBetaBadge';
import { getMemberBotActivity } from '../chat/chatUtils';
import { lazyView } from '../lazyView';
import type { SwarmBoardViewState } from './SwarmBoardTab';
import { resolvePlanSnapshot, resolvePostTaskIds } from './hiveCluster';
import type { SwarmGraphViewState } from './SwarmGraphTab';
import { SwarmOverviewTab } from './SwarmOverviewTab';
import type {
  BoardFilterState,
  DerivedThreadGroup,
  FlightDeltaEvent,
  SwarmTabId,
} from './swarmTypes';

const SwarmBoardTab = lazyView(() => import('./SwarmBoardTab').then(m => m.SwarmBoardTab));
const SwarmGraphTab = lazyView(() => import('./SwarmGraphTab').then(m => m.SwarmGraphTab));
const SwarmMembersTab = lazyView(() => import('./SwarmMembersTab').then(m => m.SwarmMembersTab));

const SIDE_WIDTH_STORAGE_KEY = 'whiteboard.swarmSideWidth';
const DEFAULT_SIDE_WIDTH = 440;
const MIN_SIDE_WIDTH = 340;
const MAX_SIDE_WIDTH = 620;
const MIN_CHAT_WIDTH = 500;

function readInitialSideWidth(projectId: string): number {
  if (typeof window === 'undefined') return DEFAULT_SIDE_WIDTH;
  const raw = Number(safeStorage.getItem(`${SIDE_WIDTH_STORAGE_KEY}.${projectId}`) ?? safeStorage.getItem(SIDE_WIDTH_STORAGE_KEY));
  if (Number.isFinite(raw) && raw >= MIN_SIDE_WIDTH && raw <= MAX_SIDE_WIDTH) {
    return Math.round(raw);
  }
  return DEFAULT_SIDE_WIDTH;
}

export interface SwarmSidePanelProps {
  layout?: 'docked' | 'embedded';
  runDetail: RunDetail;
  roles: RoleProfile[];
  providers: ProviderCapability[];
  userAvatarUrl?: string | null;
  flightEvents: FlightDeltaEvent[];
  liveActivities?: Record<string, MemberLiveActivity>;
  isReconnecting?: boolean;
  hasOlder?: boolean;
  onRequestHistory?: () => Promise<void>;
  focusSeq?: { seq: number; nonce: number } | null;
  requestedTab?: { tab: SwarmTabId; nonce: number } | null;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onClose?: () => void;
  onSelectSeq?: (seq: number) => void;
  onMentionRole?: (roleId: string) => void;
  onRetryMember?: (roleId: string) => void;
  onEditPlan?: (edit: SwarmPlanEdit) => Promise<void>;
  onExportMarkdown?: (seq: number, open: boolean) => Promise<string>;
}

const DEFAULT_BOARD_FILTER: BoardFilterState = {
  query: '',
  roleIds: [],
  label: null,
  status: 'all',
};

export function SwarmSidePanel({
  layout = 'docked',
  runDetail,
  roles,
  providers,
  userAvatarUrl,
  flightEvents,
  liveActivities,
  isReconnecting = false,
  hasOlder = false,
  onRequestHistory,
  focusSeq,
  requestedTab,
  theme,
  reducedMotion,
  onClose,
  onSelectSeq,
  onMentionRole,
  onRetryMember,
  onEditPlan,
  onExportMarkdown,
}: SwarmSidePanelProps) {
  const isEmbedded = layout === 'embedded';
  const { run, preset, members, posts } = runDetail;
  const isCapabilityRun = isCapabilityWorkflow(preset);
  const [activeTab, setActiveTab] = useState<SwarmTabId>('overview');
  const [expandedGraph, setExpandedGraph] = useState(false);
  const [internalFocusSeq, setInternalFocusSeq] = useState<{ seq: number; nonce: number } | null>(null);
  const localReader = activeTab === 'board' && !!internalFocusSeq && posts.some(post => post.seq === internalFocusSeq.seq);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const currentRunIdRef = useRef(run.runId);
  currentRunIdRef.current = run.runId;
  const historyRequestRef = useRef<string | null>(null);
  const requestHistory = useCallback(async () => {
    if (!onRequestHistory || historyRequestRef.current === run.runId) return;
    const requestedRun = run.runId;
    historyRequestRef.current = requestedRun;
    setHistoryLoading(true);
    setHistoryError(null);
    try { await onRequestHistory(); }
    catch (error) {
      if (currentRunIdRef.current === requestedRun) setHistoryError(error instanceof Error ? error.message : String(error));
    } finally {
      if (historyRequestRef.current === requestedRun) historyRequestRef.current = null;
      if (currentRunIdRef.current === requestedRun) setHistoryLoading(false);
    }
  }, [onRequestHistory, run.runId]);
  const historyAutoAttemptRef = useRef('');
  useEffect(() => {
    if (activeTab === 'overview' || localReader || !hasOlder) {
      historyAutoAttemptRef.current = '';
      return;
    }
    const key = `${run.runId}:${activeTab}`;
    if (onRequestHistory && historyAutoAttemptRef.current !== key) {
      historyAutoAttemptRef.current = key;
      void requestHistory();
    }
  }, [activeTab, localReader, run.runId, hasOlder, onRequestHistory, requestHistory]);
  const [boardFilter, setBoardFilter] =
    useState<BoardFilterState>(DEFAULT_BOARD_FILTER);
  const [preferredWidth, setPanelWidth] = useState<number>(() =>
    isEmbedded ? DEFAULT_SIDE_WIDTH : readInitialSideWidth(run.projectId),
  );
  const panelRef = useRef<HTMLElement>(null);
  const [maxWidth, setMaxWidth] = useState(MAX_SIDE_WIDTH);
  const panelWidth = Math.min(preferredWidth, maxWidth);
  const [isDragging, setIsDragging] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    !isEmbedded && typeof window !== 'undefined'
      ? window.innerWidth < 980
      : false,
  );

  const previousBoardFilterRef = useRef<BoardFilterState | null>(null);
  const previousBoardViewRef = useRef<SwarmBoardViewState | undefined>(undefined);
  const [boardSource, setBoardSource] = useState<'graph' | 'overview' | 'members' | null>(null);
  const boardViewsRef = useRef(new Map<string, SwarmBoardViewState>());
  const rememberBoardView = useCallback((view: SwarmBoardViewState) => {
    boardViewsRef.current.set(run.runId, view);
  }, [run.runId]);
  const graphViewsRef = useRef(new Map<string, SwarmGraphViewState>());
  const rememberGraphView = useCallback((view: SwarmGraphViewState) => {
    graphViewsRef.current.set(run.runId, view);
  }, [run.runId]);
  const openFrom = useCallback((source: 'graph' | 'overview' | 'members') => {
    previousBoardFilterRef.current = boardFilter;
    previousBoardViewRef.current = boardViewsRef.current.get(run.runId);
    setInternalFocusSeq(null);
    setBoardSource(source);
  }, [boardFilter, run.runId]);
  const prevRunIdRef = useRef<string>(run.runId);
  const lastFocusNonceRef = useRef<number>(0);
  const lastTabNonceRef = useRef<number>(0);

  useEffect(() => {
    if (prevRunIdRef.current !== run.runId) {
      prevRunIdRef.current = run.runId;
      previousBoardViewRef.current = undefined;
      setInternalFocusSeq(null);
      setExpandedGraph(false);
      setBoardFilter(DEFAULT_BOARD_FILTER);
      setBoardSource(null);
      setHistoryError(null);
      setHistoryLoading(false);
      previousBoardFilterRef.current = null;
      setActiveTab('overview');
    }
  }, [run.runId]);

  useEffect(() => {
    if (!isEmbedded) setPanelWidth(readInitialSideWidth(run.projectId));
  }, [isEmbedded, run.projectId]);

  useEffect(() => {
    if (!focusSeq || focusSeq.nonce === lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = focusSeq.nonce;
    setInternalFocusSeq(focusSeq);
    setBoardSource(null);
    setActiveTab('board');
  }, [focusSeq]);

  useEffect(() => {
    if (!requestedTab || requestedTab.nonce === lastTabNonceRef.current) return;
    lastTabNonceRef.current = requestedTab.nonce;
    setBoardSource(null);
    setInternalFocusSeq(null);
    setActiveTab(requestedTab.tab);
  }, [requestedTab]);

  useEffect(() => {
    if (isEmbedded) {
      setIsNarrowViewport(false);
      return;
    }
    const onResize = () => {
      setIsNarrowViewport(window.innerWidth < 980);
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [isEmbedded]);

  // Measure the workspace after the project rail. Do not overwrite the user's
  // preferred width when a window shrinks or the rail is expanded.
  useLayoutEffect(() => {
    const host = panelRef.current?.parentElement;
    if (!host || isEmbedded || isNarrowViewport || typeof ResizeObserver === 'undefined') return;
    const measure = () => setMaxWidth(
      Math.max(MIN_SIDE_WIDTH, Math.min(MAX_SIDE_WIDTH, host.clientWidth - MIN_CHAT_WIDTH)),
    );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(host);
    return () => observer.disconnect();
  }, [isEmbedded, isNarrowViewport]);

  // Drag-resize handler on left edge (docked mode only)
  const handleResizeStart = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (isEmbedded) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = panelWidth;
      setIsDragging(true);

      const draggedWidth = (ev: MouseEvent) =>
        Math.min(maxWidth, Math.max(MIN_SIDE_WIDTH, Math.round(startW + startX - ev.clientX)));
      const onMove = (ev: MouseEvent) => setPanelWidth(draggedWidth(ev));

      const onUp = (ev: MouseEvent) => {
        setIsDragging(false);
        const finalW = draggedWidth(ev);
        setPanelWidth(finalW);
        safeStorage.setItem(`${SIDE_WIDTH_STORAGE_KEY}.${run.projectId}`, String(finalW));
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [isEmbedded, maxWidth, panelWidth, run.projectId],
  );

  const boardCount = useMemo(
    () => posts.filter((p) => p.status !== 'retracted' && !p.isDeadChain).length,
    [posts],
  );

  const workingCount = useMemo(
    () =>
      members.filter((m) => getMemberBotActivity(m, runDetail) === 'working')
        .length,
    [members, runDetail],
  );

  const activeMemberCount = useMemo(() => {
    const woken = members.filter((m) => m.materialization !== 'standby' || Boolean(m.statusReason?.trim())).length;
    return woken > 0 ? woken : members.length;
  }, [members]);

  const liveBadge = useMemo(() => {
    if (run.status === 'waiting_decision') {
      return {
        label: '待确认',
        color: 'var(--m3-status-waiting)',
        pulse: true,
      };
    }
    if (run.status === 'paused') {
      return {
        label: '已停止',
        color: 'var(--md-sys-color-outline)',
        pulse: false,
      };
    }
    if (run.status === 'completed') {
      return {
        label: '已完成',
        color: 'var(--m3-status-done)',
        pulse: false,
      };
    }
    if (workingCount > 0) {
      return {
        label: '运行中',
        color: 'var(--m3-status-done)',
        pulse: true,
      };
    }
    return {
      label: '在线',
      color: 'var(--m3-status-done)',
      pulse: false,
    };
  }, [run.status, workingCount]);

  const taskBySeq = useMemo(() => resolvePostTaskIds(posts), [posts]);

  const openThread = useCallback((source: 'graph' | 'overview', group: DerivedThreadGroup, cutoffSeq?: number) => {
    openFrom(source);
    const planAtFrame = cutoffSeq === undefined ? run.swarmPlan : resolvePlanSnapshot(posts, cutoffSeq);
    const planGroup = planAtFrame?.groups.find((g) => g.id === group.id);
    const merged = planAtFrame?.groups.filter((item) => item.mergedInto === group.id) ?? [];
    const taskIds = [group.id, ...(planGroup?.children ?? []).map((child) => child.id),
      ...merged.flatMap((item) => [item.id, ...(item.children ?? []).map((child) => child.id)])];
    const relatedRoles = [...new Set([...group.ownerRoleIds,
      ...(planGroup?.children ?? []).flatMap((child) => child.ownerRoleIds),
      ...merged.flatMap((item) => [...item.ownerRoleIds, ...(item.children ?? []).flatMap((child) => child.ownerRoleIds)])])];
    const hasTaskRecords = !relatedRoles.length || (hasOlder && !!planGroup) ||
      posts.some((post) => (cutoffSeq === undefined || post.seq <= cutoffSeq)
      && taskBySeq.has(post.seq) && taskIds.includes(taskBySeq.get(post.seq)!));
    setBoardFilter({
      query: '',
      roleIds: hasTaskRecords ? [] : relatedRoles,
      taskIds: hasTaskRecords ? taskIds : undefined,
      fallbackRoleIds: hasTaskRecords ? relatedRoles : undefined,
      cutoffSeq,
      label: hasTaskRecords ? `工作组：${group.title}` : `相关成员（非任务精确关联）：${group.title}`,
      status: 'all',
    });
    setActiveTab('board');
  }, [openFrom, hasOlder, posts, taskBySeq, run.swarmPlan]);

  const handleOpenThreadInBoard = useCallback((group: DerivedThreadGroup, cutoffSeq?: number) =>
    openThread('graph', group, cutoffSeq), [openThread]);
  const handleOpenOverviewThread = useCallback((group: DerivedThreadGroup) =>
    openThread('overview', group), [openThread]);

  const handleOpenPairInBoard = useCallback((pair: [string, string], cutoffSeq?: number) => {
    previousBoardFilterRef.current = boardFilter;
    previousBoardViewRef.current = boardViewsRef.current.get(run.runId);
    setBoardSource('graph');
    setBoardFilter({ query: '', roleIds: [], pair, cutoffSeq,
      label: `${pair[0]} ↔ ${pair[1]}`, status: 'all' });
    setActiveTab('board');
  }, [boardFilter, run.runId]);

  const handleOpenOverviewPost = useCallback((seq: number) => {
    openFrom('overview');
    setInternalFocusSeq({ seq, nonce: Date.now() });
    setActiveTab('board');
  }, [openFrom]);

  const handleOpenGraphPost = useCallback((seq: number) => {
    previousBoardFilterRef.current = boardFilter;
    previousBoardViewRef.current = boardViewsRef.current.get(run.runId);
    setBoardSource('graph');
    setBoardFilter(DEFAULT_BOARD_FILTER);
    setInternalFocusSeq({ seq, nonce: Date.now() });
    setActiveTab('board');
  }, [boardFilter, run.runId]);

  const handleReturnToGraph = useCallback(() => {
    if (previousBoardFilterRef.current) setBoardFilter(previousBoardFilterRef.current);
    previousBoardFilterRef.current = null;
    if (previousBoardViewRef.current) boardViewsRef.current.set(run.runId, previousBoardViewRef.current);
    else boardViewsRef.current.delete(run.runId);
    previousBoardViewRef.current = undefined;
    setBoardSource(null);
    setInternalFocusSeq(null);
    setActiveTab(boardSource ?? 'graph');
  }, [run.runId, boardSource]);

  const handleOpenAllBoard = useCallback(() => {
    openFrom('overview');
    setBoardFilter(DEFAULT_BOARD_FILTER);
    setActiveTab('board');
  }, [openFrom]);

  const handleFilterBoardByRole = useCallback(
    (roleId: string, label: string) => {
      openFrom('members');
      setBoardFilter({
        query: '',
        roleIds: [roleId],
        label,
        status: 'all',
      });
      setActiveTab('board');
    },
    [openFrom],
  );

  const handleTrackRole = useCallback((roleId: string, label: string) => {
    handleFilterBoardByRole(roleId, label);
    const previous = boardViewsRef.current.get(run.runId);
    boardViewsRef.current.set(run.runId, { scrollTop: 0, follow: true, seenSeq: previous?.seenSeq ?? 0 });
  }, [handleFilterBoardByRole, run.runId]);

  useEffect(() => {
    if (!boardSource || activeTab !== 'board') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey && event.key === 'ArrowLeft' && !event.isComposing && !document.querySelector('dialog[open]')) {
        event.preventDefault();
        event.stopPropagation();
        handleReturnToGraph();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [boardSource, activeTab, handleReturnToGraph]);

  const chooseTab = (tab: SwarmTabId) => {
    if (activeTab === tab) return;
    if (boardSource) handleReturnToGraph();
    setInternalFocusSeq(null);
    setExpandedGraph(false);
    setActiveTab(tab);
  };
  const fullCanvas = activeTab === 'graph' && expandedGraph;
  useEffect(() => {
    if (!fullCanvas) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.stopPropagation(); setExpandedGraph(false); }
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [fullCanvas]);

  const tabs: Array<{ id: SwarmTabId; label: string; count?: number }> = [
    { id: 'overview', label: '总览' },
    { id: 'board', label: '看板', count: hasOlder ? undefined : boardCount },
    {
      id: 'members',
      label: '成员',
      count:
        activeMemberCount < members.length
          ? activeMemberCount
          : members.length,
    },
    { id: 'graph', label: '图谱' },
  ];

  const handleTabKeyDown = (
    e: React.KeyboardEvent<HTMLButtonElement>,
    idx: number,
  ) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    e.preventDefault();
    const dir = e.key === 'ArrowRight' ? 1 : -1;
    const nextIdx = (idx + dir + tabs.length) % tabs.length;
    chooseTab(tabs[nextIdx].id);
    e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role=tab]')[nextIdx]?.focus();
  };

  const asideBody = (
    <aside
      ref={panelRef}
      data-testid="swarm-overview-panel"
      aria-label="协作编排侧边栏"
      style={{
        ...(fullCanvas ? { position: 'fixed', inset: 0, height: '100%', zIndex: 50 } : {}),
        width: isEmbedded || fullCanvas
          ? '100%'
          : isNarrowViewport
            ? 'min(440px, 92vw)'
            : `${panelWidth}px`,
        backgroundColor: 'var(--wb-inspector-bg, var(--md-sys-color-surface-container-low))',
        borderColor: 'var(--md-sys-color-outline-variant)',
      }}
      className={`relative flex flex-col overflow-hidden ${
        isEmbedded
          ? 'min-h-0 flex-1 w-full'
          : `h-full shrink-0 border-l ${isNarrowViewport ? 'z-30 shadow-xl' : ''}`
      }`}
    >
      {/* Left Edge Resize Handle (Desktop Docked Only) */}
      {!isEmbedded && !isNarrowViewport && !fullCanvas && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整侧边栏宽度"
          tabIndex={0} aria-valuenow={panelWidth} aria-valuemin={MIN_SIDE_WIDTH} aria-valuemax={maxWidth}
          onKeyDown={e => {
            if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home') return;
            e.preventDefault();
            const width = e.key === 'Home' ? DEFAULT_SIDE_WIDTH : Math.max(MIN_SIDE_WIDTH,
              Math.min(maxWidth, panelWidth + (e.key === 'ArrowLeft' ? 20 : -20)));
            setPanelWidth(width);
            safeStorage.setItem(`${SIDE_WIDTH_STORAGE_KEY}.${run.projectId}`, String(width));
          }}
          onMouseDown={handleResizeStart}
          onDoubleClick={() => {
            setPanelWidth(DEFAULT_SIDE_WIDTH);
            safeStorage.setItem(`${SIDE_WIDTH_STORAGE_KEY}.${run.projectId}`, String(DEFAULT_SIDE_WIDTH));
          }}
          title="拖动调整宽度，双击复位"
          className="group absolute bottom-0 left-0 top-0 z-20 w-[5px] -translate-x-[2px] cursor-col-resize"
        >
          <span
            className="block h-full w-[2px] opacity-0 transition-opacity group-hover:opacity-100"
            style={{
              backgroundColor: 'var(--md-sys-color-primary)',
              opacity: isDragging ? 1 : undefined,
            }}
          />
        </div>
      )}

      {/* Top Title + Live Indicator + Close (Docked Only — EmbeddedBoardView provides unified header) */}
      {!isEmbedded && (
        <div className="flex shrink-0 items-center justify-between gap-3 px-4 pb-1.5 pt-3.5">
          <div className="flex min-w-0 items-center gap-2">
            <h2
              className="min-w-0 truncate text-[14.5px] font-semibold tracking-tight"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
              title={run.swarmPlan?.goal || run.title}
            >
              {run.swarmPlan?.goal || run.title}
            </h2>
            {isCapabilityRun && (
              <span
                className="inline-flex shrink-0 items-center gap-1 rounded-[8px] px-1.5 py-0.5 text-[10.5px] font-medium"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container-high)',
                  color: 'var(--md-sys-color-on-surface-variant)',
                }}
              >
                <span>能力编排</span>
                <CapabilityBetaBadge
                  size="xs"
                  testId="swarm-sidepanel-capability-beta"
                />
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span
              className="inline-flex items-center gap-1.5 text-[11.5px] font-medium"
              style={{ color: liveBadge.color }}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  liveBadge.pulse && !reducedMotion ? 'wb-animate-breathe' : ''
                }`}
                style={{ backgroundColor: liveBadge.color }}
              />
              <span>{liveBadge.label}</span>
            </span>

            {onClose && (
              <button
                type="button"
                onClick={onClose}
                className="m3-interactive flex h-7 w-7 items-center justify-center rounded-[8px]"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                title="收起协作侧边栏"
                aria-label="收起协作侧边栏"
              >
                <PanelRightClose size={15} />
              </button>
            )}
          </div>
        </div>
      )}

      {/* Secondary Underline Tabs (Overview | Board N | Members N | Graph) */}
      <div
        role="tablist"
        aria-label="协作视图切换"
        className={`wb-inspector-tabs flex shrink-0 items-center gap-5 border-b px-4 ${
          isEmbedded ? 'pt-1' : ''
        }`}
        style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
      >
        {tabs.map((tab, idx) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              data-testid={`swarm-tab-${tab.id}`}
              tabIndex={active ? 0 : -1}
              onClick={() => chooseTab(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(e, idx)}
              className="relative flex items-center gap-1.5 pb-2.5 pt-1.5 text-[12.5px]"
              style={{
                color: active
                  ? 'var(--md-sys-color-on-surface)'
                  : 'var(--md-sys-color-on-surface-variant)',
                fontWeight: active ? 600 : 500,
              }}
            >
              <span>{tab.label}</span>
              {tab.count !== undefined && (
                <span
                  className="wb-tnum text-[11.5px]"
                  style={{
                    color: active
                      ? 'var(--md-sys-color-on-surface)'
                      : 'var(--md-sys-color-on-surface-variant)',
                    opacity: active ? 0.85 : 0.65,
                  }}
                >
                  {tab.count}
                </span>
              )}
              {active && (
                <span
                  aria-hidden="true"
                  className="wb-tab-marker absolute bottom-0 left-0 right-0 h-[2px] rounded-t-full"
                  style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
                />
              )}
            </button>
          );
        })}
      </div>

      {activeTab === 'overview' && hasOlder && <div className="flex flex-wrap items-center gap-2 px-4 pt-2 text-xs">
        <span>当前展示最近记录；任务树和待确认事项以当前会话数据为准。</span>
        {onRequestHistory && <button type="button" disabled={historyLoading} onClick={() => void requestHistory()}>
          {historyLoading ? '正在加载…' : '加载完整记录与成果'}
        </button>}
        {historyError && <span role="alert">加载失败：{historyError}</span>}
      </div>}
      {activeTab === 'graph' && <div className="flex justify-end px-4 pt-2">
        <button type="button" className="rounded-lg px-2 py-1 text-xs" aria-pressed={fullCanvas}
          onClick={() => setExpandedGraph(open => !open)}>{fullCanvas ? '还原侧栏 · Esc' : '放大画布'}</button>
      </div>}
      {/* Tab Panel Body */}
      {activeTab !== 'overview' && !localReader && hasOlder ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 text-center text-xs" role="status">
          <p>{historyLoading ? '正在加载完整记录…' : historyError ? `加载失败：${historyError}` : '需要完整记录才能查看此视图。'}</p>
          {!historyLoading && onRequestHistory && <button type="button" onClick={() => void requestHistory()}>重试加载</button>}
        </div>
      ) : activeTab === 'overview' ? (
        <SwarmOverviewTab
          key={run.runId}
          runDetail={runDetail}
          roles={roles}
          providers={providers}
          flightEvents={flightEvents}
          theme={theme}
          reducedMotion={reducedMotion}
          onOpenThreadInBoard={handleOpenOverviewThread}
          onOpenAllBoard={handleOpenAllBoard}
          onOpenPostInBoard={handleOpenOverviewPost}
          onSelectSeq={onSelectSeq}
          onMentionRole={onMentionRole}
          onRetryMember={onRetryMember}
          onEditPlan={onEditPlan}
        />
      ) : activeTab === 'board' ? (
        <SwarmBoardTab
          key={run.runId}
          initialView={boardViewsRef.current.get(run.runId)}
          onViewChange={rememberBoardView}
          isEmbedded={isEmbedded}
          runDetail={runDetail}
          roles={roles}
          userAvatarUrl={userAvatarUrl}
          focusSeq={internalFocusSeq}
          onExitReader={() => setInternalFocusSeq(null)}
          onNeedHistory={hasOlder ? requestHistory : undefined}
          returnLabel={tabs.find(tab => tab.id === boardSource)?.label}
          theme={theme}
          reducedMotion={reducedMotion}
          filter={boardFilter}
          onFilterChange={setBoardFilter}
          onReturnToGraph={boardSource ? handleReturnToGraph : undefined}
          onExportMarkdown={onExportMarkdown}
          onSelectSeq={onSelectSeq}
        />
      ) : activeTab === 'members' ? (
        <SwarmMembersTab
          key={run.runId}
          runDetail={runDetail}
          roles={roles}
          providers={providers}
          liveActivities={liveActivities}
          theme={theme}
          reducedMotion={reducedMotion}
          onFilterBoardByRole={handleFilterBoardByRole}
          onTrackRole={handleTrackRole}
          onSelectSeq={onSelectSeq}
          onMentionRole={onMentionRole}
          onRetryMember={onRetryMember}
        />
      ) : (
        <SwarmGraphTab
          key={run.runId}
          initialView={graphViewsRef.current.get(run.runId)}
          onViewChange={rememberGraphView}
          runDetail={runDetail}
          roles={roles}
          flightEvents={flightEvents}
          isReconnecting={isReconnecting}
          theme={theme}
          reducedMotion={reducedMotion}
          onOpenThreadInBoard={handleOpenThreadInBoard}
          onOpenPairInBoard={handleOpenPairInBoard}
          onOpenPostInBoard={handleOpenGraphPost}
          onSelectSeq={onSelectSeq}
        />
      )}
    </aside>
  );

  if (!isEmbedded && isNarrowViewport) {
    return (
      <div className="absolute inset-0 z-20 flex justify-end">
        <div
          aria-hidden="true"
          onClick={onClose}
          className="flex-1"
          style={{ backgroundColor: 'rgb(0 0 0 / 0.32)' }}
        />
        {asideBody}
      </div>
    );
  }

  return asideBody;
}
