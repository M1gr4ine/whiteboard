import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PanelRightClose } from 'lucide-react';
import type {
  MemberLiveActivity,
  ProviderCapability,
  RoleProfile,
  RunDetail,
} from '@whiteboard/protocol';
import { safeStorage } from '../../api/safeStorage';
import { isCapabilityWorkflow } from '../../api/swarmUi';
import { CapabilityBetaBadge } from '../CapabilityBetaBadge';
import { getMemberBotActivity } from '../chat/chatUtils';
import { SwarmBoardTab } from './SwarmBoardTab';
import { SwarmGraphTab } from './SwarmGraphTab';
import { SwarmMembersTab } from './SwarmMembersTab';
import { SwarmOverviewTab } from './SwarmOverviewTab';
import type {
  BoardFilterState,
  DerivedThreadGroup,
  FlightDeltaEvent,
  SwarmTabId,
} from './swarmTypes';

const SIDE_WIDTH_STORAGE_KEY = 'whiteboard.swarmSideWidth';
const DEFAULT_SIDE_WIDTH = 440;
const MIN_SIDE_WIDTH = 340;
const MAX_SIDE_WIDTH = 620;

function readInitialSideWidth(): number {
  if (typeof window === 'undefined') return DEFAULT_SIDE_WIDTH;
  const raw = Number(safeStorage.getItem(SIDE_WIDTH_STORAGE_KEY));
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
  focusSeq?: { seq: number; nonce: number } | null;
  requestedTab?: { tab: SwarmTabId; nonce: number } | null;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onClose?: () => void;
  onSelectSeq?: (seq: number) => void;
  onMentionRole?: (roleId: string) => void;
  onRetryMember?: (roleId: string) => void;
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
  focusSeq,
  requestedTab,
  theme,
  reducedMotion,
  onClose,
  onSelectSeq,
  onMentionRole,
  onRetryMember,
}: SwarmSidePanelProps) {
  const isEmbedded = layout === 'embedded';
  const { run, preset, members, posts } = runDetail;
  const isCapabilityRun = isCapabilityWorkflow(preset);
  const [activeTab, setActiveTab] = useState<SwarmTabId>('overview');
  const [boardFilter, setBoardFilter] =
    useState<BoardFilterState>(DEFAULT_BOARD_FILTER);
  const [panelWidth, setPanelWidth] = useState<number>(() =>
    isEmbedded ? DEFAULT_SIDE_WIDTH : readInitialSideWidth(),
  );
  const [isDragging, setIsDragging] = useState(false);
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() =>
    !isEmbedded && typeof window !== 'undefined'
      ? window.innerWidth < 980
      : false,
  );

  const prevRunIdRef = useRef<string>(run.runId);
  const lastFocusNonceRef = useRef<number>(0);
  const lastTabNonceRef = useRef<number>(0);

  useEffect(() => {
    if (prevRunIdRef.current !== run.runId) {
      prevRunIdRef.current = run.runId;
      setBoardFilter(DEFAULT_BOARD_FILTER);
      setActiveTab('overview');
    }
  }, [run.runId]);

  useEffect(() => {
    if (!focusSeq || focusSeq.nonce === lastFocusNonceRef.current) return;
    lastFocusNonceRef.current = focusSeq.nonce;
    setBoardFilter(DEFAULT_BOARD_FILTER);
    setActiveTab('board');
  }, [focusSeq]);

  useEffect(() => {
    if (!requestedTab || requestedTab.nonce === lastTabNonceRef.current) return;
    lastTabNonceRef.current = requestedTab.nonce;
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

  // Drag-resize handler on left edge (docked mode only)
  const handleResizeStart = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      if (isEmbedded) return;
      e.preventDefault();
      const startX = e.clientX;
      const startW = panelWidth;
      setIsDragging(true);

      const onMove = (ev: MouseEvent) => {
        const delta = startX - ev.clientX;
        const maxAllowed = Math.min(
          MAX_SIDE_WIDTH,
          Math.max(MIN_SIDE_WIDTH, window.innerWidth - 520),
        );
        const next = Math.min(
          maxAllowed,
          Math.max(MIN_SIDE_WIDTH, Math.round(startW + delta)),
        );
        setPanelWidth(next);
      };

      const onUp = (ev: MouseEvent) => {
        setIsDragging(false);
        const delta = startX - ev.clientX;
        const maxAllowed = Math.min(
          MAX_SIDE_WIDTH,
          Math.max(MIN_SIDE_WIDTH, window.innerWidth - 520),
        );
        const finalW = Math.min(
          maxAllowed,
          Math.max(MIN_SIDE_WIDTH, Math.round(startW + delta)),
        );
        safeStorage.setItem(SIDE_WIDTH_STORAGE_KEY, String(finalW));
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    },
    [isEmbedded, panelWidth],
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
    const woken = members.filter((m) => m.materialization !== 'standby').length;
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

  const handleOpenThreadInBoard = useCallback((group: DerivedThreadGroup) => {
    setBoardFilter({
      query: '',
      roleIds: group.ownerRoleIds,
      label: group.filterLabel ?? `工作组：${group.title}`,
      status: 'all',
    });
    setActiveTab('board');
  }, []);

  const handleOpenAllBoard = useCallback(() => {
    setBoardFilter(DEFAULT_BOARD_FILTER);
    setActiveTab('board');
  }, []);

  const handleFilterBoardByRole = useCallback(
    (roleId: string, label: string) => {
      setBoardFilter({
        query: '',
        roleIds: [roleId],
        label,
        status: 'all',
      });
      setActiveTab('board');
    },
    [],
  );

  const tabs: Array<{ id: SwarmTabId; label: string; count?: number }> = [
    { id: 'overview', label: '总览' },
    { id: 'board', label: '看板', count: boardCount },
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
    setActiveTab(tabs[nextIdx].id);
  };

  const asideBody = (
    <aside
      data-testid="swarm-overview-panel"
      aria-label="协作编排侧边栏"
      style={{
        width: isEmbedded
          ? '100%'
          : isNarrowViewport
            ? 'min(440px, 92vw)'
            : `${panelWidth}px`,
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        borderColor: 'var(--md-sys-color-outline-variant)',
      }}
      className={`relative flex flex-col overflow-hidden ${
        isEmbedded
          ? 'min-h-0 flex-1 w-full'
          : `h-full shrink-0 border-l ${isNarrowViewport ? 'z-30 shadow-xl' : ''}`
      }`}
    >
      {/* Left Edge Resize Handle (Desktop Docked Only) */}
      {!isEmbedded && !isNarrowViewport && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="调整侧边栏宽度"
          onMouseDown={handleResizeStart}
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
        className={`flex shrink-0 items-center gap-5 border-b px-4 ${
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
              onClick={() => setActiveTab(tab.id)}
              onKeyDown={(e) => handleTabKeyDown(e, idx)}
              className="relative flex items-center gap-1.5 pb-2.5 pt-1.5 text-[12.5px] transition-colors"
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
                  className="absolute bottom-0 left-0 right-0 h-[2px] rounded-t-full"
                  style={{ backgroundColor: 'var(--md-sys-color-on-surface)' }}
                />
              )}
            </button>
          );
        })}
      </div>

      {/* Tab Panel Body */}
      {activeTab === 'overview' ? (
        <SwarmOverviewTab
          runDetail={runDetail}
          roles={roles}
          providers={providers}
          flightEvents={flightEvents}
          theme={theme}
          reducedMotion={reducedMotion}
          onOpenThreadInBoard={handleOpenThreadInBoard}
          onOpenAllBoard={handleOpenAllBoard}
          onSelectSeq={onSelectSeq}
          onMentionRole={onMentionRole}
          onRetryMember={onRetryMember}
        />
      ) : activeTab === 'board' ? (
        <SwarmBoardTab
          isEmbedded={isEmbedded}
          runDetail={runDetail}
          roles={roles}
          userAvatarUrl={userAvatarUrl}
          focusSeq={focusSeq}
          theme={theme}
          reducedMotion={reducedMotion}
          filter={boardFilter}
          onFilterChange={setBoardFilter}
          onSelectSeq={onSelectSeq}
        />
      ) : activeTab === 'members' ? (
        <SwarmMembersTab
          runDetail={runDetail}
          roles={roles}
          providers={providers}
          liveActivities={liveActivities}
          theme={theme}
          reducedMotion={reducedMotion}
          onFilterBoardByRole={handleFilterBoardByRole}
          onSelectSeq={onSelectSeq}
          onMentionRole={onMentionRole}
          onRetryMember={onRetryMember}
        />
      ) : (
        <SwarmGraphTab
          runDetail={runDetail}
          roles={roles}
          flightEvents={flightEvents}
          isReconnecting={isReconnecting}
          theme={theme}
          reducedMotion={reducedMotion}
          onOpenThreadInBoard={handleOpenThreadInBoard}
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
