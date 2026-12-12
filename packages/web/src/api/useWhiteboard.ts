import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AnswerCardResponse,
  BoardDeltaEvent,
  BoardEditResponse,
  BoardPostRequest,
  BoardPostResponse,
  BoardReadResponse,
  BoardRetractResponse,
  BoardSnapshotProjection,
  BoardStartRunRequest,
  BoardStartRunResponse,
  BoardUndoRetractResponse,
  BootstrapResponse,
  CreateRoleProfileRequest,
  CreateWorkflowPresetRequest,
  DecisionSurface,
  DemoAction,
  DemoActionResponse,
  DispatcherSummary,
  LiveActivitySseEvent,
  MemberLiveActivity,
  OfferedProject,
  ProviderCapability,
  RoleProfile,
  RunDetail,
  RunSummaryCard, RunPageOptions, SwarmPlanEdit,
  StandaloneSessionInfo,
  UpdateRoleProfileRequest,
  UpdateWorkflowPresetRequest,
  WorkflowPreset,
} from '@whiteboard/protocol';
import { whiteboardApi } from './client';
import {
  archivePlanDelta, cleanupPlanArchive, getPlanArchiveSettings, isPlanArchiveWindow,
} from './planArchive';
import { safeStorage } from './safeStorage';
import { applyHistoryDelta, decisionPins, mergeHistory, reconcileFull, reconcilePage, type HistoryWindow } from './history';
import { applyBoardDelta, type DeltaSliceState } from './deltaReducer';
import {
  defaultHttpTransport,
  resolveExternalCoordinatorWakeup,
  type BoardDataTransport,
  type EmbedPanelBindingState,
  type TransportDeltaEvent,
} from './transport';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline';

export interface UseWhiteboardOptions {
  transport?: BoardDataTransport;
  initialRunId?: string | null;
  disableAutoSelectRun?: boolean;
}

export type FlightDeltaEvent = Extract<BoardDeltaEvent, { type: 'FlightTriggered' }>;
export type MemberPulledDeltaEvent = Extract<BoardDeltaEvent, { type: 'MemberPulled' }>;
export type DecisionRequestedDeltaEvent = Extract<
  BoardDeltaEvent,
  { type: 'DecisionRequested' }
>;

export interface WhiteboardToast {
  id: string;
  tone: 'info' | 'emerald' | 'amber' | 'rose';
  message: string;
}

type BoardDataSlice = Omit<DeltaSliceState, 'selectedRunId'>;

const INITIAL_BOARD_SLICE: BoardDataSlice = {
  workflows: [],
  providers: [],
  offeredProjects: [],
  runs: [],
  activeRunDetail: null,
  projection: null,
};

const KNOWN_DEMO_RUN_IDS = new Set<string>([
  'run_auth_refresh',
  'run_payment_idemp',
  'run_wb_sse_sync',
  'run_tray_wal_fix',
]);

function isDemoRunTarget(
  runId: string | null,
  detail: RunDetail | null,
): boolean {
  if (!runId) return false;
  if (KNOWN_DEMO_RUN_IDS.has(runId)) return true;
  if (detail && detail.run.runId === runId) {
    const surface = String(detail.run.originSurface);
    if (surface === 'demo' || surface === 'demo_seed') return true;
  }
  return false;
}

export interface WhiteboardState {
  loading: boolean;
  error: string | null;
  connectionState: ConnectionState;
  workflows: WorkflowPreset[];
  roles: RoleProfile[];
  providers: ProviderCapability[];
  offeredProjects: OfferedProject[];
  dispatcher: DispatcherSummary | null;
  runs: RunSummaryCard[];
  activeRunDetail: RunDetail | null;
  projection: BoardSnapshotProjection | null;
  standaloneSessions: StandaloneSessionInfo[];
  serverInfo: BootstrapResponse['serverInfo'] | null;
  selectedRunId: string | null;
  flightEvents: FlightDeltaEvent[];
  lastFlightEvent: FlightDeltaEvent | null;
  lastPulledEvent: MemberPulledDeltaEvent | null;
  lastDecisionRequested: DecisionRequestedDeltaEvent | null;
  resetNonce: number;
  retractedUndoMap: Record<number, number>;
  recentEvents: BoardDeltaEvent[];
  liveActivitiesByRun: Record<string, Record<string, MemberLiveActivity>>;
  toast: WhiteboardToast | null;
  busyDemoAction: DemoAction | null;
  embedBinding: EmbedPanelBindingState | null;
  isReconnectCatchup: boolean;
}

export function useWhiteboard(options?: UseWhiteboardOptions) {
  const transport = options?.transport ?? defaultHttpTransport;
  const initialRunId = options?.initialRunId ?? null;
  const disableAutoSelectRun = Boolean(options?.disableAutoSelectRun);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');
  const [embedBinding, setEmbedBinding] =
    useState<EmbedPanelBindingState | null>(() =>
      transport.getBindingState ? transport.getBindingState() : null,
    );

  const [boardSlice, setBoardSlice] = useState<BoardDataSlice>(INITIAL_BOARD_SLICE);
  const sliceRef = useRef<BoardDataSlice>(INITIAL_BOARD_SLICE);

  const [roles, setRoles] = useState<RoleProfile[]>([]);
  const [dispatcher, setDispatcher] = useState<DispatcherSummary | null>(null);
  const [standaloneSessions, setStandaloneSessions] = useState<StandaloneSessionInfo[]>([]);
  const [serverInfo, setServerInfo] = useState<BootstrapResponse['serverInfo'] | null>(null);

  const [selectedRunId, setSelectedRunIdState] = useState<string | null>(
    initialRunId,
  );
  const selectedRunIdRef = useRef<string | null>(initialRunId);
  const [bootstrapSettled, setBootstrapSettled] = useState(false);

  const [flightEvents, setFlightEvents] = useState<FlightDeltaEvent[]>([]);
  const [isReconnectCatchup, setIsReconnectCatchup] = useState(false);
  const isReconnectCatchupRef = useRef(false);
  const wasDisconnectedRef = useRef(false);
  const [lastPulledEvent, setLastPulledEvent] = useState<MemberPulledDeltaEvent | null>(null);
  const [lastDecisionRequested, setLastDecisionRequested] =
    useState<DecisionRequestedDeltaEvent | null>(null);
  const [resetNonce, setResetNonce] = useState(0);
  const [retractedByRun, setRetractedByRun] = useState<Record<string, Record<number, number>>>({});
  const [recentEvents, setRecentEvents] = useState<BoardDeltaEvent[]>([]);
  const [liveActivitiesByRun, setLiveActivitiesByRun] = useState<
    Record<string, Record<string, MemberLiveActivity>>
  >({});
  const [toast, setToast] = useState<WhiteboardToast | null>(null);
  const [busyDemoAction, setBusyDemoAction] = useState<DemoAction | null>(null);

  const seenFlightIdsRef = useRef<Set<string>>(new Set());
  const flightPruneTimersRef = useRef<Map<string, number>>(new Map());
  const lastRevisionRef = useRef<number>(0);
  const hasBootstrapRevisionRef = useRef<boolean>(false);
  const toastTimerRef = useRef<number | null>(null);
  const refreshTimerRef = useRef<number | null>(null);
  const refreshInFlightRef = useRef<boolean>(false);
  const pendingRefreshRef = useRef<boolean>(false);
  const detailRefreshTimerRef = useRef<number | null>(null);
  const detailRefreshInFlightRef = useRef<string | null>(null);
  const pendingDetailRunIdRef = useRef<string | null>(null);
  const lastWokenExternalSeqRef = useRef<Map<string, number>>(new Map());

  const updateBoardSlice = useCallback(
    (updater: (prev: BoardDataSlice) => BoardDataSlice): BoardDataSlice => {
      const prev = sliceRef.current;
      const next = updater(prev);
      if (next === prev) return prev;
      sliceRef.current = next;
      setBoardSlice(next);
      return next;
    },
    [],
  );

  const clearTransientMotionState = useCallback(() => {
    for (const timerId of flightPruneTimersRef.current.values()) {
      window.clearTimeout(timerId);
    }
    flightPruneTimersRef.current.clear();
    seenFlightIdsRef.current.clear();
    setFlightEvents([]);
    setLastPulledEvent(null);
    setLastDecisionRequested(null);
    setRetractedByRun({});
    setLiveActivitiesByRun({});
    setResetNonce((n) => n + 1);
  }, []);

  const showToast = useCallback(
    (message: string, tone: WhiteboardToast['tone'] = 'info', durationMs = 3400) => {
      const id = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      setToast({ id, tone, message });
      if (toastTimerRef.current !== null) {
        window.clearTimeout(toastTimerRef.current);
      }
      toastTimerRef.current = window.setTimeout(() => {
        setToast((prev) => (prev?.id === id ? null : prev));
      }, durationMs);
    },
    [],
  );

  const dismissToast = useCallback(() => {
    setToast(null);
  }, []);

  useEffect(() => {
    if (transport.mode !== 'http' || !isPlanArchiveWindow()) return;
    let active = true;
    void getPlanArchiveSettings().then(async settings => {
      if (active && settings.enabled && settings.retentionDays) await cleanupPlanArchive();
    }).catch(error => {
      if (active) showToast(`初始化方案归档失败，${String(error)}`, 'amber');
    });
    return () => { active = false; };
  }, [showToast, transport]);

  const paged = safeStorage.getItem('whiteboard.history.paged') !== 'off' && Boolean(transport.getRunPage);
  const historyRef = useRef<HistoryWindow | null>(null);
  const generation = useRef(0);
  const loadingPage = useRef(new Map<string, Promise<void>>());
  const [loadingOlder, setLoadingOlder] = useState(false);
  const buffers = useRef(new Set<BoardDeltaEvent[]>());

  const readWindow = useCallback(async (id: string, options: RunPageOptions & { all?: boolean } = {}, extend = false) => {
    const stamp = generation.current;
    const events: BoardDeltaEvent[] = [];
    buffers.current.add(events);
    try {
      const page = paged && transport.getRunPage ? await transport.getRunPage(id, options) : null;
      let full = null;
      if (!page) {
        // Legacy detail is not an atomic snapshot. Two consecutive reads at the
        // same global revision give a stable baseline for buffered-event replay.
        let previous = await transport.getRunDetail(id);
        for (let attempt = 0; attempt < 3; attempt++) {
          if (stamp !== generation.current || id !== selectedRunIdRef.current) return;
          const next = await transport.getRunDetail(id);
          if (next.globalRevision === previous.globalRevision) { full = next; break; }
          previous = next;
        }
        if (!full) throw new Error('会话更新频繁，暂时无法取得一致的完整记录，请重试');
      }
      if (stamp !== generation.current || id !== selectedRunIdRef.current) return;
      if (page && page.detail.run.runId !== id) throw new Error('历史记录不属于当前会话');
      const prev = sliceRef.current;
      const history = historyRef.current;
      if (page && history?.runId === id && page.revision < history.revision && !extend) return;
      const result = page ? reconcilePage({ ...prev, selectedRunId: id }, page, events, extend,
        history?.runId === id ? history.revision : 0) : null;
      const detail = result?.activeRunDetail ?? reconcileFull({ ...prev, selectedRunId: id }, full!, events);
      if (detail.run.runId !== id) return;
      if (page && result) {
        const previous = history?.runId === id ? history : null;
        const beforeSeq = options.aroundSeq != null && previous ? previous.beforeSeq
          : extend && previous && (previous.beforeSeq === null || (page.beforeSeq && page.beforeSeq > previous.beforeSeq))
            ? previous.beforeSeq : page.beforeSeq;
        historyRef.current = { runId: id, beforeSeq, revision: Math.max(previous?.revision ?? 0, result.revision),
          pinnedDecisions: decisionPins(page, extend ? previous : null, extend ? prev.activeRunDetail : null),
          expanded: Boolean(previous?.expanded || extend || options.all) };
      } else historyRef.current = null;
      updateBoardSlice((current) => ({ ...current, activeRunDetail: detail,
        runs: current.runs.map(card => card.runId !== id ? card : { ...card, title: detail.run.title,
          titleAuto: detail.run.titleAuto, status: detail.run.status, currentStageId: detail.run.currentStageId,
          canRecover: detail.run.canRecover, interruptedReason: detail.run.interruptedReason,
          updatedAtMs: Math.max(card.updatedAtMs, detail.run.updatedAtMs) }) }));
    } finally {
      buffers.current.delete(events);
    }
  }, [paged, transport, updateBoardSlice]);

  const loadHistory = useCallback((options: RunPageOptions & { all?: boolean }) => {
    const id = selectedRunIdRef.current;
    if (!id || !historyRef.current?.beforeSeq || historyRef.current.runId !== id) return Promise.resolve();
    const key = JSON.stringify([id, generation.current, options]);
    const prior = loadingPage.current.get(key);
    if (prior) return prior;
    setLoadingOlder(true);
    const task = readWindow(id, options, !options.all).catch(error => {
      if (id === selectedRunIdRef.current) showToast('加载历史失败，请重试', 'rose');
      throw error;
    }).finally(() => {
      loadingPage.current.delete(key);
      setLoadingOlder(loadingPage.current.size > 0);
    });
    loadingPage.current.set(key, task);
    return task;
  }, [readWindow, showToast]);
  const loadOlder = useCallback(() => loadHistory({ beforeSeq: historyRef.current?.beforeSeq ?? undefined }), [loadHistory]);
  const loadSeq = useCallback((aroundSeq: number) => loadHistory({ aroundSeq }), [loadHistory]);
  const requestHistory = useCallback(() => loadHistory({ all: true }), [loadHistory]);

  const editPlan = useCallback(async (edit: SwarmPlanEdit) => {
    const id = selectedRunIdRef.current;
    if (!id || !transport.editPlan) throw new Error('当前连接无法调整规划');
    const result = await transport.editPlan(id, edit);
    if (!result.posted) throw new Error(result.message);
    const post = result.post;
    if (id === selectedRunIdRef.current) updateBoardSlice(prev => {
      const detail = prev.activeRunDetail;
      if (detail?.run.runId !== id || !post.planSnapshot || (detail.run.swarmPlan?.updatedBySeq ?? 0) >= post.seq) return prev;
      return { ...prev, activeRunDetail: { ...detail, run: { ...detail.run, swarmPlan: post.planSnapshot } } };
    });
  }, [transport, updateBoardSlice]);

  const applyBootstrap = useCallback(
    (
      data: BootstrapResponse & { boundRunId?: string | null },
      preferredRunId?: string | null,
    ) => {
      if (data.activeRunPage) {
        const page = data.activeRunPage;
        const runId = page.detail.run.runId;
        if (data.boundRunId && data.boundRunId !== runId) throw new Error('绑定会话与加载记录不符');
        historyRef.current = { runId, beforeSeq: page.beforeSeq, revision: page.revision, pinnedDecisions: decisionPins(page) };
        data = { ...data, activeRunDetail: mergeHistory(page) };
      } else historyRef.current = null;
      setRoles(data.roles);
      setDispatcher(data.dispatcher);
      setStandaloneSessions(data.standaloneSessions ?? []);
      setServerInfo(data.serverInfo);

      if (Array.isArray(data.liveActivities)) {
        const nextLiveMap: Record<string, Record<string, MemberLiveActivity>> = {};
        for (const item of data.liveActivities) {
          if (!nextLiveMap[item.runId]) nextLiveMap[item.runId] = {};
          nextLiveMap[item.runId][item.roleId] = item;
        }
        setLiveActivitiesByRun(nextLiveMap);
      } else if (transport.mode === 'http') {
        setLiveActivitiesByRun({});
      }

      const nextRev = data.revision ?? data.serverInfo?.globalRevision ?? 0;
      hasBootstrapRevisionRef.current = true;
      if (nextRev > lastRevisionRef.current) {
        lastRevisionRef.current = nextRev;
      }

      const explicitBound =
        data.boundRunId !== undefined ? data.boundRunId : undefined;
      let resolvedActiveDetail: RunDetail | null = null;
      let resolvedSelectedId: string | null = null;

      if (
        disableAutoSelectRun &&
        !preferredRunId &&
        !selectedRunIdRef.current &&
        !explicitBound
      ) {
        resolvedActiveDetail = null;
        resolvedSelectedId = null;
      } else {
        const targetId =
          preferredRunId !== undefined
            ? preferredRunId
            : explicitBound !== undefined
              ? explicitBound
              : selectedRunIdRef.current ??
                data.activeRunDetail?.run.runId ??
                data.runs.find((r) => r.status !== 'archived')?.runId ??
                data.runs[0]?.runId ??
                null;

        if (
          data.activeRunDetail &&
          (!targetId || data.activeRunDetail.run.runId === targetId)
        ) {
          resolvedActiveDetail = data.activeRunDetail;
          resolvedSelectedId = data.activeRunDetail.run.runId;
        } else if (targetId) {
          const exists = data.runs.some((r) => r.runId === targetId);
          if (!exists && !explicitBound) {
            const nextRun =
              data.runs.find((r) => r.status !== 'archived') ??
              data.runs[0] ??
              null;
            if (nextRun) {
              resolvedSelectedId = nextRun.runId;
              resolvedActiveDetail =
                data.activeRunDetail?.run.runId === nextRun.runId
                  ? data.activeRunDetail
                  : null;
            } else {
              resolvedSelectedId = null;
              resolvedActiveDetail = null;
            }
          } else {
            resolvedSelectedId = targetId;
            resolvedActiveDetail = exists
              ? sliceRef.current.activeRunDetail?.run.runId === targetId
                ? sliceRef.current.activeRunDetail
                : null
              : null;
          }
        }
      }

      selectedRunIdRef.current = resolvedSelectedId;
      setSelectedRunIdState(resolvedSelectedId);
      updateBoardSlice(() => ({
        workflows: data.workflows,
        providers: data.providers,
        offeredProjects: data.offeredProjects ?? [],
        runs: data.runs,
        activeRunDetail: resolvedActiveDetail,
        projection: data.projection,
      }));
    },
    [disableAutoSelectRun, transport.mode, updateBoardSlice],
  );

  const refreshAll = useCallback(
    async (explicitRunId?: string | null) => {
      if (
        transport.mode === 'mcp-app' &&
        transport.getBindingState &&
        transport.getBindingState().phase !== 'bound'
      ) {
        return;
      }
      if (detailRefreshTimerRef.current !== null) {
        window.clearTimeout(detailRefreshTimerRef.current);
        detailRefreshTimerRef.current = null;
      }
      if (refreshInFlightRef.current) {
        pendingRefreshRef.current = true;
        return;
      }
      refreshInFlightRef.current = true;
      try {
        const targetId =
          explicitRunId !== undefined ? explicitRunId : selectedRunIdRef.current;
        const stamp = ++generation.current;
        const savedHistory = historyRef.current;
        const savedDetail = sliceRef.current.activeRunDetail;
        const events: BoardDeltaEvent[] = [];
        buffers.current.add(events);
        const data = await transport.getBootstrap(targetId, paged).finally(() => buffers.current.delete(events));
        if (stamp !== generation.current) return;
        if (data.boundRunId && transport.getBindingState?.()?.panel?.runId !== data.boundRunId) return;
        applyBootstrap(data, targetId);
        const preserveExpanded = Boolean(targetId && savedHistory?.expanded && savedHistory.runId === targetId
          && savedDetail?.run.runId === targetId && data.activeRunPage?.detail.run.runId === targetId);
        if (preserveExpanded && data.activeRunPage && savedDetail && savedHistory) {
          const page = data.activeRunPage;
          const merged = mergeHistory(page, savedDetail, savedHistory.revision > page.revision);
          updateBoardSlice(prev => ({ ...prev, activeRunDetail: merged }));
          historyRef.current = { runId: page.detail.run.runId, beforeSeq: page.beforeSeq,
            revision: Math.max(savedHistory.revision, page.revision), expanded: true,
            pinnedDecisions: decisionPins(page, savedHistory, savedDetail) };
        }
        for (const event of events) {
          if (event.revision != null && event.revision <= (data.revision ?? 0)) continue;
          updateBoardSlice(prev => applyBoardDelta({ ...prev, selectedRunId: selectedRunIdRef.current }, event).state);
        }
        if (preserveExpanded && targetId) {
          await readWindow(targetId, { all: true });
        } else if (
          targetId &&
          data.activeRunPage?.detail.run.runId !== targetId &&
          data.activeRunDetail?.run.runId !== targetId &&
          data.runs.some((r) => r.runId === targetId)
        ) {
          await readWindow(targetId);
        }
        setError(null);
      } catch (err) {
        setError(err instanceof Error ? err.message : '无法连接到 Whiteboard 服务');
      } finally {
        refreshInFlightRef.current = false;
        setLoading(false);
        setBootstrapSettled(true);
        if (pendingRefreshRef.current) {
          pendingRefreshRef.current = false;
          void refreshAll();
        }
      }
    },
    [applyBootstrap, paged, readWindow, transport, updateBoardSlice],
  );

  const refreshRunDetail = useCallback(
    async (targetRunId: string) => {
      if (!targetRunId || refreshInFlightRef.current) return;
      if (
        transport.mode === 'mcp-app' &&
        transport.getBindingState &&
        transport.getBindingState().phase !== 'bound'
      ) {
        return;
      }
      if (detailRefreshInFlightRef.current === targetRunId) {
        pendingDetailRunIdRef.current = targetRunId;
        return;
      }
      detailRefreshInFlightRef.current = targetRunId;
      try {
        const current = historyRef.current;
        const complete = current?.runId === targetRunId && current.beforeSeq === null;
        await readWindow(targetRunId, complete ? { all: true } : {}, !complete);
      } catch {
        // Ignore transient detail fetch failures; SSE / user retry will reconcile
      } finally {
        detailRefreshInFlightRef.current = null;
        const queued = pendingDetailRunIdRef.current;
        if (queued) {
          pendingDetailRunIdRef.current = null;
          if (queued === selectedRunIdRef.current) {
            void refreshRunDetail(queued);
          }
        }
      }
    },
    [readWindow, transport],
  );

  const scheduleRefresh = useCallback(
    (delayMs = 40) => {
      if (detailRefreshTimerRef.current !== null) {
        window.clearTimeout(detailRefreshTimerRef.current);
        detailRefreshTimerRef.current = null;
      }
      if (refreshTimerRef.current !== null) {
        window.clearTimeout(refreshTimerRef.current);
      }
      refreshTimerRef.current = window.setTimeout(() => {
        refreshTimerRef.current = null;
        void refreshAll();
      }, delayMs);
    },
    [refreshAll],
  );

  const scheduleDetailRefresh = useCallback(
    (runId: string, delayMs = 30) => {
      if (refreshInFlightRef.current || refreshTimerRef.current !== null) {
        return;
      }
      if (detailRefreshTimerRef.current !== null) {
        window.clearTimeout(detailRefreshTimerRef.current);
      }
      detailRefreshTimerRef.current = window.setTimeout(() => {
        detailRefreshTimerRef.current = null;
        if (selectedRunIdRef.current === runId) {
          void refreshRunDetail(runId);
        }
      }, delayMs);
    },
    [refreshRunDetail],
  );

  const applyIncrementalDelta = useCallback(
    (event: BoardDeltaEvent) => {
      const result = applyHistoryDelta(
        { ...sliceRef.current, selectedRunId: selectedRunIdRef.current },
        event,
        historyRef.current,
      );

      const prev = sliceRef.current;
      const next = result.state;
      if (
        next.runs !== prev.runs ||
        next.activeRunDetail !== prev.activeRunDetail ||
        next.projection !== prev.projection ||
        next.providers !== prev.providers ||
        next.workflows !== prev.workflows ||
        next.offeredProjects !== prev.offeredProjects
      ) {
        updateBoardSlice(() => ({
          workflows: next.workflows,
          providers: next.providers,
          offeredProjects: next.offeredProjects,
          runs: next.runs,
          activeRunDetail: next.activeRunDetail,
          projection: next.projection,
        }));
      }

      if (result.effect.kind === 'refresh_all') {
        scheduleRefresh(40);
      } else if (result.effect.kind === 'refresh_run_detail') {
        scheduleDetailRefresh(result.effect.runId, 30);
      }
    },
    [scheduleDetailRefresh, scheduleRefresh, updateBoardSlice],
  );

  const ingestDeltaEvent = useCallback(
    (event: TransportDeltaEvent) => {
      if (event.type === 'SnapshotReset') {
        lastRevisionRef.current = event.revision ?? 0;
        historyRef.current = null;
        generation.current++;
      }
      if (event.type !== 'SnapshotReset' && event.revision != null && event.revision <= lastRevisionRef.current) return;
      for (const events of buffers.current) events.push(event);
      const evRev = event.revision ?? event.globalRevision ?? 0;
      if (evRev > lastRevisionRef.current) {
        lastRevisionRef.current = evRev;
      }
      setRecentEvents((prev) => [event, ...prev].slice(0, 30));

      switch (event.type) {
        case 'FlightTriggered': {
          if (!seenFlightIdsRef.current.has(event.flightId)) {
            seenFlightIdsRef.current.add(event.flightId);
            if (seenFlightIdsRef.current.size > 120) {
              const first = seenFlightIdsRef.current.values().next().value;
              if (first) seenFlightIdsRef.current.delete(first);
            }
            if ('isReconnectCatchup' in event && event.isReconnectCatchup) {
              break;
            }
            if (
              typeof event.timestampMs === 'number' &&
              Number.isFinite(event.timestampMs) &&
              Date.now() - event.timestampMs > 30_000
            ) {
              break;
            }
            setFlightEvents((prev) => [...prev.slice(-14), event]);

            const pruneTimer = window.setTimeout(() => {
              flightPruneTimersRef.current.delete(event.flightId);
              setFlightEvents((prev) =>
                prev.filter((f) => f.flightId !== event.flightId),
              );
            }, 2500);
            flightPruneTimersRef.current.set(event.flightId, pruneTimer);
          }
          return;
        }
        case 'MemberPulled': {
          setLastPulledEvent(event);
          break;
        }
        case 'DecisionRequested': {
          setLastDecisionRequested(event);
          break;
        }
        case 'PostRetracted': {
          setRetractedByRun((prev) => ({
            ...prev,
            [event.runId]: {
              ...(prev[event.runId] ?? {}),
              [event.seq]: event.undoDeadlineMs,
            },
          }));
          break;
        }
        case 'SnapshotReset': {
          clearTransientMotionState();
          break;
        }
        default:
          break;
      }

      applyIncrementalDelta(event);
    },
    [applyIncrementalDelta, clearTransientMotionState],
  );

  const handleLiveActivity = useCallback((event: LiveActivitySseEvent) => {
    if (event.type === 'upsert') {
      setLiveActivitiesByRun((prev) => ({
        ...prev,
        [event.activity.runId]: {
          ...(prev[event.activity.runId] ?? {}),
          [event.activity.roleId]: event.activity,
        },
      }));
      return;
    }
    setLiveActivitiesByRun((prev) => {
      const runMap = prev[event.runId];
      if (!runMap || !(event.roleId in runMap)) return prev;
      const nextRunMap = { ...runMap };
      delete nextRunMap[event.roleId];
      if (Object.keys(nextRunMap).length === 0) {
        const next = { ...prev };
        delete next[event.runId];
        return next;
      }
      return { ...prev, [event.runId]: nextRunMap };
    });
  }, []);

  const handleLiveActivitiesSnapshot = useCallback(
    (activities: MemberLiveActivity[]) => {
      const boundRunId =
        transport.getBindingState?.()?.panel?.runId ?? selectedRunIdRef.current;
      if (!boundRunId) return;
      setLiveActivitiesByRun((prev) => {
        const nextRunMap: Record<string, MemberLiveActivity> = {};
        for (const item of activities) {
          if (item.runId === boundRunId) {
            nextRunMap[item.roleId] = item;
          }
        }
        if (Object.keys(nextRunMap).length === 0) {
          if (!(boundRunId in prev)) return prev;
          const next = { ...prev };
          delete next[boundRunId];
          return next;
        }
        return { ...prev, [boundRunId]: nextRunMap };
      });
    },
    [transport],
  );

  // Prune stale live activities whenever a run terminates or a member settles back to idle
  useEffect(() => {
    const activeRunDetail = boardSlice.activeRunDetail;
    if (!activeRunDetail) return;
    const { run, members } = activeRunDetail;
    const isTerminalRun =
      run.status === 'paused' ||
      run.status === 'completed' ||
      run.status === 'archived';
    const memberMap = new Map(members.map((m) => [m.roleId, m]));

    setLiveActivitiesByRun((prev) => {
      const runMap = prev[run.runId];
      if (!runMap) return prev;
      if (isTerminalRun) {
        const next = { ...prev };
        delete next[run.runId];
        return next;
      }
      let changed = false;
      const nextRunMap: Record<string, MemberLiveActivity> = {};
      for (const [roleId, activity] of Object.entries(runMap)) {
        const member = memberMap.get(roleId);
        const settledIdle =
          member &&
          member.materialization === 'bound' &&
          member.sessionState === 'idle' &&
          member.updatedAtMs >= activity.startedAtMs;
        if (settledIdle) {
          changed = true;
        } else {
          nextRunMap[roleId] = activity;
        }
      }
      if (!changed) return prev;
      if (Object.keys(nextRunMap).length === 0) {
        const next = { ...prev };
        delete next[run.runId];
        return next;
      }
      return { ...prev, [run.runId]: nextRunMap };
    });
  }, [boardSlice.activeRunDetail]);

  // Initial load & MCP App binding lifecycle
  useEffect(() => {
    let unsubscribeBinding: (() => void) | undefined;
    if (transport.mode === 'mcp-app' && transport.subscribeBinding) {
      unsubscribeBinding = transport.subscribeBinding((nextBinding) => {
        setEmbedBinding(nextBinding);
        if (nextBinding.phase === 'initializing') {
          setLoading(true);
          setError(null);
          setConnectionState('connecting');
          return;
        }
        if (nextBinding.phase === 'unattached') {
          generation.current++;
          historyRef.current = null;
          setLoading(false);
          setBootstrapSettled(false);
          setError(null);
          selectedRunIdRef.current = null;
          setSelectedRunIdState(null);
          updateBoardSlice((prev) => ({ ...prev, activeRunDetail: null }));
          setConnectionState('live');
          return;
        }
        if (nextBinding.phase === 'bound' && nextBinding.panel) {
          if (selectedRunIdRef.current !== nextBinding.panel.runId) {
            generation.current++;
            historyRef.current = null;
            lastRevisionRef.current = 0;
            updateBoardSlice(() => INITIAL_BOARD_SLICE);
          }
          selectedRunIdRef.current = nextBinding.panel.runId;
          setSelectedRunIdState(nextBinding.panel.runId);
          setLoading(true);
          setError(null);
          void refreshAll(nextBinding.panel.runId);
          return;
        }
        if (nextBinding.phase === 'teardown') {
          setBootstrapSettled(false);
          setConnectionState('offline');
          return;
        }
        if (nextBinding.phase === 'error') {
          setLoading(false);
          setBootstrapSettled(false);
          setError(nextBinding.message || 'MCP 面板连接失败');
          setConnectionState('offline');
        }
      });
    } else {
      void refreshAll();
    }

    return () => {
      unsubscribeBinding?.();
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
      if (detailRefreshTimerRef.current !== null) {
        window.clearTimeout(detailRefreshTimerRef.current);
      }
      for (const timerId of flightPruneTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      flightPruneTimersRef.current.clear();
    };
  }, [refreshAll, transport, updateBoardSlice]);

  // Event-driven external coordinator wakeup via MCP Apps `ui/message`:
  // fires at most once per (runId, seq) strictly when idle + @mentioned/waitFor released.
  useEffect(() => {
    if (
      transport.mode !== 'mcp-app' ||
      !transport.sendHostMessage ||
      !transport.canSendHostMessage?.()
    ) {
      return;
    }
    const candidate = resolveExternalCoordinatorWakeup({
      detail: boardSlice.activeRunDetail,
      panel: embedBinding?.panel ?? null,
      isReconnectCatchup,
      lastWokenSeqByRun: lastWokenExternalSeqRef.current,
    });
    if (!candidate) return;
    lastWokenExternalSeqRef.current.set(candidate.runId, candidate.seq);
    void transport.sendHostMessage(candidate.message);
  }, [
    boardSlice.activeRunDetail,
    embedBinding?.panel,
    isReconnectCatchup,
    transport,
  ]);

  // Live delta subscription (SSE EventSource or MCP App incremental `changes` loop) —
  // opens AFTER initial bootstrap populates lastRevisionRef so zero deltas are missed.
  useEffect(() => {
    if (!bootstrapSettled) return;
    if (transport.mode === 'mcp-app' && embedBinding?.phase !== 'bound') {
      return;
    }

    const deltas: TransportDeltaEvent[] = [];
    const activities = new Map<string, LiveActivitySseEvent>();
    let frame: number | null = null;
    let wake: number | null = null;
    const flush = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      if (wake !== null) window.clearTimeout(wake);
      frame = wake = null;
      for (const delta of deltas.splice(0)) ingestDeltaEvent(delta);
      for (const item of activities.values()) handleLiveActivity(item);
      activities.clear();
    };
    const schedule = () => {
      if (frame !== null || wake !== null) return;
      if (document.hidden) wake = window.setTimeout(flush, 180);
      else frame = requestAnimationFrame(flush);
    };
    document.addEventListener('visibilitychange', flush);
    const unsubscribe = transport.subscribeDeltas({
      getSinceRevision: () =>
        hasBootstrapRevisionRef.current ? lastRevisionRef.current : null,
      onCatchupStateChange: (catchingUp) => {
        flush();
        isReconnectCatchupRef.current = catchingUp;
        setIsReconnectCatchup(catchingUp);
        if (catchingUp) {
          setFlightEvents([]);
        }
      },
      onConnectionStateChange: (next) => {
        if (next === 'reconnecting' || next === 'offline') {
          wasDisconnectedRef.current = true;
          setFlightEvents([]);
        } else if (next === 'live' && wasDisconnectedRef.current) {
          wasDisconnectedRef.current = false;
        }
        setConnectionState(next);
      },
      onDelta: event => {
        // Reconnect refreshes can advance the view revision before replay lands.
        // Archive directly from the stream, independently of the selected page.
        if (transport.mode === 'http' && (event.type === 'PostCreated' || event.type === 'PostEdited')
            && !isDemoRunTarget(event.runId, sliceRef.current.activeRunDetail)) {
          void archivePlanDelta(event).catch(error => showToast(`自动归档失败，${String(error)}`, 'amber'));
        }
        if (event.isReconnectCatchup || event.type === 'SnapshotReset') {
          flush();
          ingestDeltaEvent(event);
        } else {
          deltas.push(event);
          if (deltas.length >= 128) flush();
          else schedule();
        }
      },
      onLiveActivity: event => {
        const id = event.type === 'upsert' ? event.activity : event;
        activities.set(JSON.stringify([id.runId, id.roleId]), event);
        schedule();
      },
      onLiveActivitiesSnapshot: snapshot => {
        activities.clear();
        handleLiveActivitiesSnapshot(snapshot);
      },
      onReconnect: () => {
        flush();
        void refreshAll();
      },
    });
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', flush);
      if (frame !== null) cancelAnimationFrame(frame);
      if (wake !== null) window.clearTimeout(wake);
    };
  }, [
    bootstrapSettled,
    embedBinding?.phase,
    embedBinding?.panel?.runId,
    handleLiveActivitiesSnapshot,
    handleLiveActivity,
    ingestDeltaEvent,
    refreshAll,
    showToast,
    transport,
  ]);

  const hasRetractedUndoEntries = useMemo(
    () =>
      Object.values(retractedByRun).some(
        (runMap) => Object.keys(runMap).length > 0,
      ),
    [retractedByRun],
  );

  // Prune expired 5s retract undo markers — mounted strictly while non-empty
  useEffect(() => {
    if (!hasRetractedUndoEntries) return;
    const id = window.setInterval(() => {
      const now = Date.now();
      setRetractedByRun((prev) => {
        let changed = false;
        const next: Record<string, Record<number, number>> = {};
        for (const [rId, map] of Object.entries(prev)) {
          const cleaned: Record<number, number> = {};
          for (const [seqStr, deadline] of Object.entries(map)) {
            if (deadline > now - 1000) {
              cleaned[Number(seqStr)] = deadline;
            } else {
              changed = true;
            }
          }
          if (Object.keys(cleaned).length > 0) {
            next[rId] = cleaned;
          } else {
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, [hasRetractedUndoEntries]);

  const selectRun = useCallback(
    async (runId: string) => {
      if (
        !transport.canSwitchRuns &&
        selectedRunIdRef.current &&
        selectedRunIdRef.current !== runId
      ) {
        return;
      }
      if (selectedRunIdRef.current === runId && sliceRef.current.activeRunDetail?.run.runId === runId) return;
      generation.current++;
      historyRef.current = null;
      selectedRunIdRef.current = runId;
      setSelectedRunIdState(runId);
      updateBoardSlice(prev => ({ ...prev, activeRunDetail: null }));
      const matching = sliceRef.current.runs.find((r) => r.runId === runId);
      if (matching?.unread && transport.canSwitchRuns) {
        updateBoardSlice((prev) => ({
          ...prev,
          runs: prev.runs.map((r) =>
            r.runId === runId ? { ...r, unread: false } : r,
          ),
        }));
        void transport.updateRun(runId, { unread: false }).catch(() => {});
      }
      try {
        await readWindow(runId);
      } catch (err) {
        showToast(err instanceof Error ? err.message : '加载需求详情失败', 'rose');
      }
    },
    [readWindow, showToast, transport, updateBoardSlice],
  );

  const startRun = useCallback(
    async (input: BoardStartRunRequest): Promise<BoardStartRunResponse> => {
      const res = await whiteboardApi.startRun(input);
      if (res.ok) {
        selectedRunIdRef.current = res.run.runId;
        setSelectedRunIdState(res.run.runId);
        showToast(
          res.run.titleAuto ? '已新建会话，直接输入需求即可开始' : `已新建「${res.run.title}」`,
          'emerald',
        );
        await refreshAll(res.run.runId);
      }
      return res;
    },
    [refreshAll, showToast],
  );

  const postMessage = useCallback(
    async (
      runId: string,
      input: Omit<BoardPostRequest, 'runId'>,
    ): Promise<BoardPostResponse | null> => {
      try {
        const res = await transport.postMessage(runId, input);
        if (!res.posted) {
          if (
            res.code === 'UNREAD_BOARD_UPDATES' &&
            Array.isArray(res.unreadPosts)
          ) {
            showToast(`还有 ${res.unreadPosts.length} 条新消息未读`, 'amber');
            scheduleDetailRefresh(runId, 0);
          } else {
            showToast(res.message || '消息未能发送', 'amber');
            if (res.code === 'STALE_STAGE') {
              scheduleDetailRefresh(runId, 0);
            }
          }
          return res;
        }

        if (input.supersedes !== undefined) {
          applyIncrementalDelta({
            type: 'PostSuperseded',
            runId,
            supersededSeq: input.supersedes,
            supersedingPost: res.post,
            globalRevision: res.post.globalRevision,
            timestampMs: res.post.createdAtMs,
          });
        } else {
          applyIncrementalDelta({
            type: 'PostCreated',
            runId,
            post: res.post,
            globalRevision: res.post.globalRevision,
            timestampMs: res.post.createdAtMs,
          });
        }

        if (res.joinBarrierState) {
          applyIncrementalDelta({
            type: 'JoinBarrierUpdated',
            runId,
            joinBarrier: res.joinBarrierState,
            globalRevision: res.post.globalRevision,
            timestampMs: res.post.updatedAtMs,
          });
        }

        if (res.stageAdvanced) {
          scheduleDetailRefresh(runId, 0);
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '发送失败', 'rose');
        return null;
      }
    },
    [applyIncrementalDelta, scheduleDetailRefresh, showToast, transport],
  );

  const editPost = useCallback(
    async (
      runId: string,
      seq: number,
      text: string,
    ): Promise<BoardEditResponse | null> => {
      try {
        const res = await whiteboardApi.editPost(runId, seq, text);
        if (!res.ok) {
          if (res.code === 'ALREADY_PULLED') {
            showToast('成员已读，请使用更新', 'amber');
            scheduleDetailRefresh(runId, 0);
          } else {
            showToast(res.message || '无法编辑该消息', 'amber');
          }
          return res;
        }
        showToast('已保存修改', 'emerald');
        applyIncrementalDelta({
          type: 'PostEdited',
          runId,
          post: res.post,
          globalRevision: res.post.globalRevision,
          timestampMs: res.post.updatedAtMs,
        });
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '编辑失败', 'rose');
        return null;
      }
    },
    [applyIncrementalDelta, scheduleDetailRefresh, showToast],
  );

  const retractPost = useCallback(
    async (runId: string, seq: number): Promise<BoardRetractResponse | null> => {
      try {
        const res = await whiteboardApi.retractPost(runId, seq);
        if (res.ok) {
          setRetractedByRun((prev) => ({
            ...prev,
            [runId]: {
              ...(prev[runId] ?? {}),
              [seq]: res.undoDeadlineMs,
            },
          }));
          applyIncrementalDelta({
            type: 'PostRetracted',
            runId,
            seq,
            retractedAtMs: res.retractedAtMs,
            undoDeadlineMs: res.undoDeadlineMs,
            globalRevision: lastRevisionRef.current,
            timestampMs: res.retractedAtMs,
          });
        } else if (res.code === 'ALREADY_PULLED') {
          showToast('成员已读，无法撤回', 'amber');
          scheduleDetailRefresh(runId, 0);
        } else {
          showToast(res.message || '无法撤回', 'amber');
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '撤回失败', 'rose');
        return null;
      }
    },
    [applyIncrementalDelta, scheduleDetailRefresh, showToast],
  );

  const undoRetract = useCallback(
    async (
      runId: string,
      seq: number,
    ): Promise<BoardUndoRetractResponse | null> => {
      try {
        const res = await whiteboardApi.undoRetract(runId, seq);
        if (res.ok) {
          setRetractedByRun((prev) => {
            const runMap = prev[runId];
            if (!runMap || !(seq in runMap)) return prev;
            const nextMap = { ...runMap };
            delete nextMap[seq];
            if (Object.keys(nextMap).length === 0) {
              const next = { ...prev };
              delete next[runId];
              return next;
            }
            return { ...prev, [runId]: nextMap };
          });
          showToast('已恢复消息', 'emerald');
          applyIncrementalDelta({
            type: 'PostEdited',
            runId,
            post: res.post,
            globalRevision: res.post.globalRevision,
            timestampMs: res.post.updatedAtMs,
          });
        } else {
          showToast(res.message || '已超过撤销时间', 'amber');
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '撤销失败', 'rose');
        return null;
      }
    },
    [applyIncrementalDelta, showToast],
  );

  const pullBoard = useCallback(
    async (runId: string, roleId: string): Promise<BoardReadResponse | null> => {
      try {
        const res = await whiteboardApi.pullBoard(runId, { asRoleId: roleId });
        if (res.ok) {
          showToast(
            res.lastPulledSeq > res.prevLastPulledSeq
              ? `${roleId} 已读最新消息`
              : `${roleId} 已读全部消息`,
            'info',
          );
          applyIncrementalDelta({
            type: 'MemberPulled',
            runId,
            roleId: res.roleId,
            prevLastPulledSeq: res.prevLastPulledSeq,
            lastPulledSeq: res.lastPulledSeq,
            sweptSeqs: res.posts.map((p) => p.seq),
            globalRevision: lastRevisionRef.current,
            timestampMs: Date.now(),
          });
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '同步失败', 'rose');
        return null;
      }
    },
    [applyIncrementalDelta, showToast],
  );

  const answerDecision = useCallback(
    async (
      runId: string,
      seq: number,
      selectedOptionIds: string[],
      surface: DecisionSurface = 'hub',
      freeformText?: string,
    ): Promise<AnswerCardResponse | null> => {
      try {
        const res = await transport.answerDecision(runId, seq, {
          selectedOptionIds,
          freeformText,
          surface,
        });
        if (res.ok) {
          showToast('已提交选择', 'emerald');
          applyIncrementalDelta({
            type: 'DecisionResolved',
            runId,
            seq,
            decisionId: res.decisionId,
            resolution: res.resolution,
            replyPost: res.replyPost,
            globalRevision: res.replyPost.globalRevision,
            timestampMs: res.resolution.decidedAtMs,
          });
        } else {
          showToast(
            res.code === 'DECISION_ALREADY_RESOLVED'
              ? '该决策已处理'
              : res.message || '提交未生效',
            'amber',
          );
          if (selectedRunIdRef.current === runId) {
            scheduleDetailRefresh(runId, 0);
          }
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '提交失败', 'rose');
        return null;
      }
    },
    [applyIncrementalDelta, scheduleDetailRefresh, showToast, transport],
  );

  const updateRole = useCallback(
    async (
      roleId: string,
      patch: Omit<UpdateRoleProfileRequest, 'roleId'>,
    ) => {
      try {
        const res = await whiteboardApi.updateRole(roleId, patch);
        if (res.ok) {
          setRoles((prev) =>
            prev.map((r) => (r.roleId === res.role.roleId ? res.role : r)),
          );
          showToast('已保存配置', 'emerald');
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存失败', 'rose');
        return null;
      }
    },
    [showToast],
  );

  const createRole = useCallback(
    async (input: CreateRoleProfileRequest) => {
      try {
        const res = await whiteboardApi.createRole(input);
        if (res.ok) {
          setRoles((prev) =>
            [
              ...prev.filter((r) => r.roleId !== res.role.roleId),
              res.role,
            ].sort((a, b) => a.sortOrder - b.sortOrder),
          );
          showToast(
            res.role.kind === 'capability'
              ? `已添加能力卡「${res.role.title}」`
              : `已添加岗位「${res.role.title}」`,
            'emerald',
          );
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加角色失败', 'rose');
        return null;
      }
    },
    [showToast],
  );

  const deleteRole = useCallback(
    async (roleId: string) => {
      try {
        const res = await whiteboardApi.deleteRole(roleId);
        if (res.ok) {
          setRoles((prev) => prev.filter((r) => r.roleId !== res.roleId));
          showToast(`已删除 @${roleId}`, 'info');
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除角色失败', 'rose');
        return null;
      }
    },
    [showToast],
  );

  const runDemoAction = useCallback(
    async (action: DemoAction, runId?: string): Promise<DemoActionResponse | null> => {
      setBusyDemoAction(action);
      try {
        if (action === 'reset') {
          clearTransientMotionState();
        }
        const targetRunId =
          action === 'reset'
            ? undefined
            : runId ??
              (isDemoRunTarget(
                selectedRunIdRef.current,
                sliceRef.current.activeRunDetail,
              )
                ? selectedRunIdRef.current ?? undefined
                : undefined);
        const res = await whiteboardApi.runDemoAction(action, targetRunId);
        if (res.runId) {
          selectedRunIdRef.current = res.runId;
          setSelectedRunIdState(res.runId);
        }
        if (action === 'reset') {
          clearTransientMotionState();
          await refreshAll(res.runId ?? selectedRunIdRef.current);
        } else {
          if (res.events?.length) {
            for (const ev of res.events) {
              ingestDeltaEvent(ev);
            }
          }
          if (res.runDetail) {
            updateBoardSlice((prev) => ({
              ...prev,
              activeRunDetail: res.runDetail ?? null,
            }));
          }
          if (!sliceRef.current.runs.some((r) => r.runId === res.runId)) {
            await refreshAll(res.runId);
          } else if (!res.runDetail && res.runId) {
            await refreshRunDetail(res.runId);
          }
        }
        const demoLabel: Record<DemoAction, string> = {
          pull: '已同步阅读进度',
          join: '已推进并行阶段',
          decision: '已发起待确认决策',
          flight: '已发送交接消息',
          timeliness: '已演示编辑与更新',
          reset: '已重置演示数据',
        };
        showToast(
          demoLabel[action],
          action === 'reset' ? 'info' : 'emerald',
          2800,
        );
        return res;
      } catch (err) {
        showToast(
          err instanceof Error ? err.message : '操作失败',
          'rose',
        );
        return null;
      } finally {
        setBusyDemoAction(null);
      }
    },
    [
      clearTransientMotionState,
      ingestDeltaEvent,
      refreshAll,
      refreshRunDetail,
      showToast,
      updateBoardSlice,
    ],
  );

  const refreshModels = useCallback(async () => {
    try {
      const res = await whiteboardApi.listModels(true);
      updateBoardSlice((prev) => ({ ...prev, providers: res.providers }));
      showToast('已刷新本机宿主模型与用量', 'emerald');
      return res;
    } catch (err) {
      showToast(err instanceof Error ? err.message : '刷新模型失败', 'rose');
      return null;
    }
  }, [showToast, updateBoardSlice]);

  const refreshUsage = useCallback(async () => {
    try {
      const res = await whiteboardApi.refreshUsage();
      if (res.providers) {
        updateBoardSlice((prev) => ({ ...prev, providers: res.providers }));
      }
      showToast('已刷新各平台实时用量', 'emerald');
      return res;
    } catch (err) {
      showToast(err instanceof Error ? err.message : '刷新用量失败', 'rose');
      return null;
    }
  }, [showToast, updateBoardSlice]);

  const createWorkflow = useCallback(
    async (input: Omit<CreateWorkflowPresetRequest, 'callId'>) => {
      try {
        const res = await whiteboardApi.createWorkflow(input);
        if (res.ok) {
          updateBoardSlice((prev) => ({ ...prev, workflows: res.workflows }));
          showToast(`已创建协作流程「${res.workflow.name}」`, 'emerald');
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '创建流程失败', 'rose');
        return null;
      }
    },
    [showToast, updateBoardSlice],
  );

  const updateWorkflow = useCallback(
    async (
      presetId: string,
      patch: Omit<UpdateWorkflowPresetRequest, 'presetId' | 'callId'>,
    ) => {
      try {
        const res = await whiteboardApi.updateWorkflow(presetId, patch);
        if (res.ok) {
          updateBoardSlice((prev) => ({
            ...prev,
            workflows: res.workflows,
            activeRunDetail:
              prev.activeRunDetail?.run.presetId === res.workflow.presetId
                ? { ...prev.activeRunDetail, preset: res.workflow }
                : prev.activeRunDetail,
          }));
          showToast(`已保存流程「${res.workflow.name}」`, 'emerald');
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存流程失败', 'rose');
        return null;
      }
    },
    [showToast, updateBoardSlice],
  );

  const deleteWorkflow = useCallback(
    async (presetId: string) => {
      try {
        const res = await whiteboardApi.deleteWorkflow(presetId);
        if (res.ok) {
          updateBoardSlice((prev) => ({ ...prev, workflows: res.workflows }));
          showToast('已删除自定义流程', 'info');
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除流程失败', 'rose');
        return null;
      }
    },
    [showToast, updateBoardSlice],
  );

  const resetWorkflow = useCallback(
    async (presetId: string) => {
      try {
        const res = await whiteboardApi.resetWorkflow(presetId);
        if (res.ok) {
          updateBoardSlice((prev) => ({
            ...prev,
            workflows: res.workflows,
            activeRunDetail:
              prev.activeRunDetail?.run.presetId === res.workflow.presetId
                ? { ...prev.activeRunDetail, preset: res.workflow }
                : prev.activeRunDetail,
          }));
          showToast(`已恢复「${res.workflow.name}」默认配置`, 'emerald');
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '恢复默认失败', 'rose');
        return null;
      }
    },
    [showToast, updateBoardSlice],
  );

  const updateRun = useCallback(
    async (
      runId: string,
      patch: {
        title?: string;
        pinned?: boolean;
        unread?: boolean;
        archived?: boolean;
        status?: 'paused' | 'running';
      },
    ) => {
      try {
        const res = await transport.updateRun(runId, patch);
        if (res.ok) {
          if (patch.status === 'paused')
            showToast(res.notice || '已停止会话', 'amber');
          else if (patch.status === 'running')
            showToast('已恢复会话运行', 'emerald');
          else if (patch.title !== undefined) showToast('已重命名会话', 'emerald');
          else if (patch.pinned !== undefined)
            showToast(patch.pinned ? '已置顶会话' : '已取消置顶', 'info');
          else if (patch.archived !== undefined)
            showToast(patch.archived ? '已归档会话' : '已取消归档', 'info');
          else if (patch.unread !== undefined)
            showToast(patch.unread ? '已标为未读' : '已标为已读', 'info');
          applyIncrementalDelta({
            type: 'RunUpdated',
            runId,
            run: res.run,
            globalRevision: lastRevisionRef.current,
            timestampMs: res.run.updatedAtMs,
          });
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新会话失败', 'rose');
        return null;
      }
    },
    [applyIncrementalDelta, showToast, transport],
  );

  const deleteRun = useCallback(
    async (runId: string) => {
      try {
        const res = await whiteboardApi.deleteRun(runId);
        if (res.ok) {
          const clearedActive = selectedRunIdRef.current === runId;
          if (clearedActive) {
            selectedRunIdRef.current = null;
            setSelectedRunIdState(null);
          }
          updateBoardSlice((prev) => ({
            ...prev,
            runs: prev.runs.filter((r) => r.runId !== runId),
            activeRunDetail:
              prev.activeRunDetail?.run.runId === runId
                ? null
                : prev.activeRunDetail,
            projection: prev.projection
              ? {
                  ...prev.projection,
                  standingApprovals: prev.projection.standingApprovals.filter(
                    (a) => a.runId !== runId,
                  ),
                }
              : null,
          }));
          showToast(
            res.mirrorCleanupFailedRunIds?.length
              ? '已删除会话（部分工作区镜像未清理）'
              : '已删除会话',
            res.mirrorCleanupFailedRunIds?.length ? 'amber' : 'info',
          );
          await refreshAll(clearedActive ? undefined : selectedRunIdRef.current);
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除会话失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast, updateBoardSlice],
  );

  const retryMember = useCallback(
    async (runId: string, roleId: string) => {
      try {
        const res = await transport.retryMember(runId, roleId);
        if (res.ok) {
          showToast(`已提交 @${roleId} 重试`, 'emerald');
          applyIncrementalDelta({
            type: 'MemberUpdated',
            runId,
            member: res.member,
            globalRevision: lastRevisionRef.current,
            timestampMs: res.member.updatedAtMs,
          });
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '唤醒失败', 'rose');
        return null;
      }
    },
    [applyIncrementalDelta, showToast, transport],
  );

  const recoverRun = useCallback(
    async (runId: string) => {
      try {
        const res = await transport.recoverRun(runId);
        if (res.ok) {
          showToast('已校准成员状态并恢复后台协作运行', 'emerald');
          applyIncrementalDelta({
            type: 'RunUpdated',
            runId,
            run: res.run,
            globalRevision: lastRevisionRef.current,
            timestampMs: res.run.updatedAtMs,
          });
          await refreshRunDetail(runId);
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '恢复进程失败', 'rose');
        return null;
      }
    },
    [applyIncrementalDelta, refreshRunDetail, showToast, transport],
  );

  const updateWorkspace = useCallback(
    async (
      projectId: string,
      patch: { name?: string; pinned?: boolean; archived?: boolean },
    ) => {
      try {
        const res = await whiteboardApi.updateWorkspace(projectId, patch);
        if (res.ok) {
          updateBoardSlice((prev) => ({
            ...prev,
            offeredProjects: res.workspaces,
          }));
          if (patch.name !== undefined) showToast('已重命名工作区', 'emerald');
          else if (patch.pinned !== undefined)
            showToast(patch.pinned ? '已置顶工作区' : '已取消置顶', 'info');
          else if (patch.archived !== undefined)
            showToast(patch.archived ? '已归档工作区' : '已取消归档', 'info');
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新工作区失败', 'rose');
        return null;
      }
    },
    [showToast, updateBoardSlice],
  );

  const deleteWorkspace = useCallback(
    async (projectId: string) => {
      try {
        const res = await whiteboardApi.deleteWorkspace(projectId);
        if (res.ok) {
          const clearedActive =
            sliceRef.current.activeRunDetail?.run.projectId === projectId;
          if (clearedActive) {
            selectedRunIdRef.current = null;
            setSelectedRunIdState(null);
          }
          const deletedSet = new Set(res.deletedRunIds ?? []);
          updateBoardSlice((prev) => ({
            ...prev,
            offeredProjects: res.workspaces,
            runs: prev.runs.filter(
              (r) => r.projectId !== projectId && !deletedSet.has(r.runId),
            ),
            activeRunDetail: clearedActive ? null : prev.activeRunDetail,
          }));
          showToast(
            res.mirrorCleanupFailedRunIds?.length
              ? '已从白板移除工作区（部分镜像未清理）'
              : '已从白板移除工作区',
            res.mirrorCleanupFailedRunIds?.length ? 'amber' : 'info',
          );
          await refreshAll(clearedActive ? undefined : selectedRunIdRef.current);
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '移除工作区失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast, updateBoardSlice],
  );

  const currentRetractedUndoMap = useMemo(() => {
    if (!selectedRunId) return {};
    return retractedByRun[selectedRunId] ?? {};
  }, [retractedByRun, selectedRunId]);

  const lastFlightEvent = useMemo(
    () => (flightEvents.length > 0 ? flightEvents[flightEvents.length - 1] : null),
    [flightEvents],
  );

  const state: WhiteboardState = {
    loading,
    error,
    connectionState,
    workflows: boardSlice.workflows,
    roles,
    providers: boardSlice.providers,
    offeredProjects: boardSlice.offeredProjects,
    dispatcher,
    runs: boardSlice.runs,
    activeRunDetail: boardSlice.activeRunDetail,
    projection: boardSlice.projection,
    standaloneSessions,
    serverInfo,
    selectedRunId,
    flightEvents,
    lastFlightEvent,
    lastPulledEvent,
    lastDecisionRequested,
    resetNonce,
    retractedUndoMap: currentRetractedUndoMap,
    recentEvents,
    liveActivitiesByRun,
    toast,
    busyDemoAction,
    embedBinding,
    isReconnectCatchup,
  };

  return {
    state,
    hasOlder: historyRef.current?.runId === selectedRunId && Boolean(historyRef.current?.beforeSeq),
    loadingOlder, loadOlder, loadSeq, requestHistory, editPlan,
    refreshAll,
    selectRun,
    startRun,
    postMessage,
    editPost,
    retractPost,
    undoRetract,
    pullBoard,
    answerDecision,
    updateRole,
    createRole,
    deleteRole,
    createWorkflow,
    updateWorkflow,
    deleteWorkflow,
    resetWorkflow,
    updateRun,
    deleteRun,
    retryMember,
    recoverRun,
    updateWorkspace,
    deleteWorkspace,
    refreshModels,
    refreshUsage,
    runDemoAction,
    showToast,
    dismissToast,
  };
}
