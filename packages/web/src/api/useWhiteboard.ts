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
  DecisionSurface,
  DemoAction,
  DemoActionResponse,
  DispatcherSummary,
  OfferedProject,
  ProviderCapability,
  RoleProfile,
  RunDetail,
  RunSummaryCard,
  StandaloneSessionInfo,
  UpdateRoleProfileRequest,
  WorkflowPreset,
  WorkflowStage,
} from '@whiteboard/protocol';
import { whiteboardApi } from './client';

export type ConnectionState = 'connecting' | 'live' | 'reconnecting' | 'offline';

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
  toast: WhiteboardToast | null;
  busyDemoAction: DemoAction | null;
}

export function useWhiteboard() {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>('connecting');

  const [workflows, setWorkflows] = useState<WorkflowPreset[]>([]);
  const [roles, setRoles] = useState<RoleProfile[]>([]);
  const [providers, setProviders] = useState<ProviderCapability[]>([]);
  const [offeredProjects, setOfferedProjects] = useState<OfferedProject[]>([]);
  const [dispatcher, setDispatcher] = useState<DispatcherSummary | null>(null);
  const [runs, setRuns] = useState<RunSummaryCard[]>([]);
  const [activeRunDetail, setActiveRunDetail] = useState<RunDetail | null>(null);
  const [projection, setProjection] = useState<BoardSnapshotProjection | null>(null);
  const [standaloneSessions, setStandaloneSessions] = useState<StandaloneSessionInfo[]>([]);
  const [serverInfo, setServerInfo] = useState<BootstrapResponse['serverInfo'] | null>(null);

  const [selectedRunId, setSelectedRunIdState] = useState<string | null>(null);
  const selectedRunIdRef = useRef<string | null>(null);
  const activeRunDetailRef = useRef<RunDetail | null>(null);
  const [bootstrapSettled, setBootstrapSettled] = useState(false);

  useEffect(() => {
    activeRunDetailRef.current = activeRunDetail;
  }, [activeRunDetail]);

  const [flightEvents, setFlightEvents] = useState<FlightDeltaEvent[]>([]);
  const [lastPulledEvent, setLastPulledEvent] = useState<MemberPulledDeltaEvent | null>(null);
  const [lastDecisionRequested, setLastDecisionRequested] =
    useState<DecisionRequestedDeltaEvent | null>(null);
  const [resetNonce, setResetNonce] = useState(0);
  const [retractedByRun, setRetractedByRun] = useState<Record<string, Record<number, number>>>({});
  const [recentEvents, setRecentEvents] = useState<BoardDeltaEvent[]>([]);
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

  const applyBootstrap = useCallback((data: BootstrapResponse, preferredRunId?: string | null) => {
    setWorkflows(data.workflows);
    setRoles(data.roles);
    setProviders(data.providers);
    setOfferedProjects(data.offeredProjects ?? []);
    setDispatcher(data.dispatcher);
    setRuns(data.runs);
    setProjection(data.projection);
    setStandaloneSessions(data.standaloneSessions ?? []);
    setServerInfo(data.serverInfo);

    const nextRev = data.revision ?? data.serverInfo?.globalRevision ?? 0;
    hasBootstrapRevisionRef.current = true;
    if (nextRev > lastRevisionRef.current) {
      lastRevisionRef.current = nextRev;
    }

    const targetId =
      preferredRunId !== undefined
        ? preferredRunId
        : selectedRunIdRef.current ??
          data.activeRunDetail?.run.runId ??
          data.runs.find((r) => r.status !== 'archived')?.runId ??
          data.runs[0]?.runId ??
          null;

    if (
      data.activeRunDetail &&
      (!targetId || data.activeRunDetail.run.runId === targetId)
    ) {
      setActiveRunDetail(data.activeRunDetail);
      selectedRunIdRef.current = data.activeRunDetail.run.runId;
      setSelectedRunIdState(data.activeRunDetail.run.runId);
    } else if (targetId) {
      const exists = data.runs.some((r) => r.runId === targetId);
      if (!exists) {
        const nextRun =
          data.runs.find((r) => r.status !== 'archived') ?? data.runs[0] ?? null;
        if (nextRun) {
          selectedRunIdRef.current = nextRun.runId;
          setSelectedRunIdState(nextRun.runId);
          setActiveRunDetail(
            data.activeRunDetail?.run.runId === nextRun.runId
              ? data.activeRunDetail
              : null,
          );
        } else {
          selectedRunIdRef.current = null;
          setSelectedRunIdState(null);
          setActiveRunDetail(null);
        }
      }
    } else {
      setActiveRunDetail(null);
      selectedRunIdRef.current = null;
      setSelectedRunIdState(null);
    }
  }, []);

  const refreshAll = useCallback(
    async (explicitRunId?: string | null) => {
      if (refreshInFlightRef.current) {
        pendingRefreshRef.current = true;
        return;
      }
      refreshInFlightRef.current = true;
      try {
        const targetId =
          explicitRunId !== undefined ? explicitRunId : selectedRunIdRef.current;
        const data = await whiteboardApi.getBootstrap(targetId);
        applyBootstrap(data, targetId);
        if (
          targetId &&
          data.activeRunDetail?.run.runId !== targetId &&
          data.runs.some((r) => r.runId === targetId)
        ) {
          const detail = await whiteboardApi.getRunDetail(targetId);
          setActiveRunDetail(detail);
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
    [applyBootstrap],
  );

  const scheduleRefresh = useCallback(
    (delayMs = 40) => {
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

  const ingestDeltaEvent = useCallback(
    (event: BoardDeltaEvent) => {
      const evRev = event.revision ?? event.globalRevision ?? 0;
      if (evRev > lastRevisionRef.current) {
        lastRevisionRef.current = evRev;
      }
      setRecentEvents((prev) => [event, ...prev].slice(0, 30));

      switch (event.type) {
        case 'FlightTriggered': {
          if (!seenFlightIdsRef.current.has(event.flightId)) {
            seenFlightIdsRef.current.add(event.flightId);
            // Bound dedupe cache
            if (seenFlightIdsRef.current.size > 120) {
              const first = seenFlightIdsRef.current.values().next().value;
              if (first) seenFlightIdsRef.current.delete(first);
            }
            setFlightEvents((prev) => [...prev.slice(-14), event]);

            // Auto-prune completed flight after 2500ms so remounts never replay stale flights
            const pruneTimer = window.setTimeout(() => {
              flightPruneTimersRef.current.delete(event.flightId);
              setFlightEvents((prev) =>
                prev.filter((f) => f.flightId !== event.flightId),
              );
            }, 2500);
            flightPruneTimersRef.current.set(event.flightId, pruneTimer);
          }
          break;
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
        case 'ProvidersUpdated': {
          if (Array.isArray(event.providers)) {
            setProviders(event.providers);
          }
          return;
        }
        case 'WorkflowsUpdated': {
          if (Array.isArray(event.workflows)) {
            setWorkflows(event.workflows);
          }
          break;
        }
        case 'WorkspacesUpdated': {
          if (Array.isArray(event.workspaces)) {
            setOfferedProjects(event.workspaces);
          }
          break;
        }
        default:
          break;
      }

      scheduleRefresh(45);
    },
    [clearTransientMotionState, scheduleRefresh],
  );

  // Initial load
  useEffect(() => {
    void refreshAll();
    return () => {
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      if (refreshTimerRef.current !== null) window.clearTimeout(refreshTimerRef.current);
      for (const timerId of flightPruneTimersRef.current.values()) {
        window.clearTimeout(timerId);
      }
      flightPruneTimersRef.current.clear();
    };
  }, [refreshAll]);

  // Live SSE EventSource subscription — opens AFTER initial GET /api/bootstrap populates lastRevisionRef
  // so there is zero initial-load delta gap between bootstrap snapshot and SSE attach.
  useEffect(() => {
    if (!bootstrapSettled) return;
    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;

    const connect = () => {
      if (closed) return;
      setConnectionState((prev) => (prev === 'live' ? 'live' : 'connecting'));

      const sinceParam = hasBootstrapRevisionRef.current
        ? `?since=${encodeURIComponent(String(lastRevisionRef.current))}`
        : '';
      source = new EventSource(`/events${sinceParam}`);

      source.onopen = () => {
        if (closed) return;
        setConnectionState('live');
      };

      source.onmessage = (evt) => {
        if (closed || !evt.data) return;
        try {
          const parsed = JSON.parse(evt.data) as BoardDeltaEvent;
          if (parsed && typeof parsed === 'object' && 'type' in parsed) {
            ingestDeltaEvent(parsed);
          }
        } catch {
          // Ignore non-JSON keepalive comments or heartbeats
        }
      };

      source.onerror = () => {
        if (closed) return;
        setConnectionState('reconnecting');
        source?.close();
        source = null;
        if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
        reconnectTimer = window.setTimeout(() => {
          connect();
          void refreshAll();
        }, 2500);
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      source?.close();
    };
  }, [bootstrapSettled, ingestDeltaEvent, refreshAll]);

  // Periodically prune expired 5s retract undo markers
  useEffect(() => {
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
          }
        }
        return changed ? next : prev;
      });
    }, 1000);
    return () => window.clearInterval(id);
  }, []);

  const selectRun = useCallback(async (runId: string) => {
    selectedRunIdRef.current = runId;
    setSelectedRunIdState(runId);
    const matching = runs.find((r) => r.runId === runId);
    if (matching?.unread) {
      setRuns((prev) =>
        prev.map((r) => (r.runId === runId ? { ...r, unread: false } : r)),
      );
      void whiteboardApi.updateRun(runId, { unread: false }).catch(() => {});
    }
    try {
      const detail = await whiteboardApi.getRunDetail(runId);
      if (selectedRunIdRef.current === runId) {
        setActiveRunDetail(detail);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : '加载需求详情失败', 'rose');
    }
  }, [runs, showToast]);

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
        const res = await whiteboardApi.postMessage(runId, input);
        if (!res.posted) {
          if (
            res.code === 'UNREAD_BOARD_UPDATES' &&
            Array.isArray(res.unreadPosts)
          ) {
            showToast(`还有 ${res.unreadPosts.length} 条新消息未读`, 'amber');
          } else {
            showToast(res.message || '消息未能发送', 'amber');
          }
        }
        await refreshAll(runId);
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '发送失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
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
          } else {
            showToast(res.message || '无法编辑该消息', 'amber');
          }
        } else {
          showToast('已保存修改', 'emerald');
        }
        await refreshAll(runId);
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '编辑失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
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
        } else if (res.code === 'ALREADY_PULLED') {
          showToast('成员已读，无法撤回', 'amber');
        } else {
          showToast(res.message || '无法撤回', 'amber');
        }
        await refreshAll(runId);
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '撤回失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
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
            const map = { ...(prev[runId] ?? {}) };
            delete map[seq];
            return { ...prev, [runId]: map };
          });
          showToast('已恢复消息', 'emerald');
        } else {
          showToast(res.message || '已超过撤销时间', 'amber');
        }
        await refreshAll(runId);
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '撤销失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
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
        }
        await refreshAll(runId);
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '同步失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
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
        const res = await whiteboardApi.answerDecision(runId, seq, {
          selectedOptionIds,
          freeformText,
          surface,
        });
        if (res.ok) {
          showToast('已提交选择', 'emerald');
        } else {
          showToast(
            res.code === 'DECISION_ALREADY_RESOLVED'
              ? '该决策已处理'
              : res.message || '提交未生效',
            'amber',
          );
        }
        await refreshAll(selectedRunIdRef.current ?? runId);
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '提交失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
  );

  const updateRole = useCallback(
    async (
      roleId: string,
      patch: Omit<UpdateRoleProfileRequest, 'roleId'>,
    ) => {
      try {
        const res = await whiteboardApi.updateRole(roleId, patch);
        if (res.ok) {
          showToast('已保存配置', 'emerald');
          await refreshAll();
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
  );

  const createRole = useCallback(
    async (input: CreateRoleProfileRequest) => {
      try {
        const res = await whiteboardApi.createRole(input);
        if (res.ok) {
          showToast(`已添加角色「${res.role.title}」`, 'emerald');
          await refreshAll();
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '添加角色失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
  );

  const deleteRole = useCallback(
    async (roleId: string) => {
      try {
        const res = await whiteboardApi.deleteRole(roleId);
        if (res.ok) {
          showToast(`已删除 @${roleId}`, 'info');
          await refreshAll();
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除角色失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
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
              (isDemoRunTarget(selectedRunIdRef.current, activeRunDetailRef.current)
                ? selectedRunIdRef.current ?? undefined
                : undefined);
        const res = await whiteboardApi.runDemoAction(action, targetRunId);
        if (action === 'reset') {
          clearTransientMotionState();
        } else if (res.events?.length) {
          for (const ev of res.events) {
            ingestDeltaEvent(ev);
          }
        }
        if (res.runId) {
          selectedRunIdRef.current = res.runId;
          setSelectedRunIdState(res.runId);
        }
        if (res.runDetail) {
          setActiveRunDetail(res.runDetail);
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
        await refreshAll(res.runId ?? selectedRunIdRef.current);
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
    [clearTransientMotionState, ingestDeltaEvent, refreshAll, showToast],
  );

  const refreshModels = useCallback(async () => {
    try {
      const res = await whiteboardApi.listModels(true);
      setProviders(res.providers);
      showToast('已刷新本机宿主模型与用量', 'emerald');
      return res;
    } catch (err) {
      showToast(err instanceof Error ? err.message : '刷新模型失败', 'rose');
      return null;
    }
  }, [showToast]);

  const refreshUsage = useCallback(async () => {
    try {
      const res = await whiteboardApi.refreshUsage();
      if (res.providers) {
        setProviders(res.providers);
      }
      showToast('已刷新各平台实时用量', 'emerald');
      return res;
    } catch (err) {
      showToast(err instanceof Error ? err.message : '刷新用量失败', 'rose');
      return null;
    }
  }, [showToast]);

  const createWorkflow = useCallback(
    async (input: {
      presetId?: string;
      name: string;
      description?: string;
      mode?: 'pipeline' | 'swarm';
      coordinatorRoleId?: string;
      includeAllEnabledRoles?: boolean;
      maxAutonomousTurns: number;
      stages: WorkflowStage[];
    }) => {
      try {
        const res = await whiteboardApi.createWorkflow(input);
        if (res.ok) {
          setWorkflows(res.workflows);
          showToast(`已创建协作流程「${res.workflow.name}」`, 'emerald');
          await refreshAll();
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '创建流程失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
  );

  const updateWorkflow = useCallback(
    async (
      presetId: string,
      patch: {
        name?: string;
        description?: string;
        mode?: 'pipeline' | 'swarm';
        coordinatorRoleId?: string;
        includeAllEnabledRoles?: boolean;
        maxAutonomousTurns?: number;
        stages?: WorkflowStage[];
      },
    ) => {
      try {
        const res = await whiteboardApi.updateWorkflow(presetId, patch);
        if (res.ok) {
          setWorkflows(res.workflows);
          showToast(`已保存流程「${res.workflow.name}」`, 'emerald');
          await refreshAll();
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '保存流程失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
  );

  const deleteWorkflow = useCallback(
    async (presetId: string) => {
      try {
        const res = await whiteboardApi.deleteWorkflow(presetId);
        if (res.ok) {
          setWorkflows(res.workflows);
          showToast('已删除自定义流程', 'info');
          await refreshAll();
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '删除流程失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
  );

  const resetWorkflow = useCallback(
    async (presetId: string) => {
      try {
        const res = await whiteboardApi.resetWorkflow(presetId);
        if (res.ok) {
          setWorkflows(res.workflows);
          showToast(`已恢复「${res.workflow.name}」默认配置`, 'emerald');
          await refreshAll();
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '恢复默认失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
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
        const res = await whiteboardApi.updateRun(runId, patch);
        if (res.ok) {
          if (patch.status === 'paused') showToast('已停止会话', 'amber');
          else if (patch.status === 'running') showToast('已恢复会话运行', 'emerald');
          else if (patch.title !== undefined) showToast('已重命名会话', 'emerald');
          else if (patch.pinned !== undefined)
            showToast(patch.pinned ? '已置顶会话' : '已取消置顶', 'info');
          else if (patch.archived !== undefined)
            showToast(patch.archived ? '已归档会话' : '已取消归档', 'info');
          else if (patch.unread !== undefined)
            showToast(patch.unread ? '已标为未读' : '已标为已读', 'info');
          await refreshAll(selectedRunIdRef.current);
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新会话失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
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
            setActiveRunDetail(null);
          }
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
    [refreshAll, showToast],
  );

  const retryMember = useCallback(
    async (runId: string, roleId: string) => {
      try {
        const res = await whiteboardApi.retryMember(runId, roleId);
        if (res.ok) {
          showToast(`已提交 @${roleId} 重试`, 'emerald');
          await refreshAll(runId);
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '唤醒失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
  );

  const recoverRun = useCallback(
    async (runId: string) => {
      try {
        const res = await whiteboardApi.recoverRun(runId);
        if (res.ok) {
          showToast('已校准成员状态并唤醒负责人恢复进程', 'emerald');
          await refreshAll(runId);
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '恢复进程失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
  );

  const updateWorkspace = useCallback(
    async (
      projectId: string,
      patch: { name?: string; pinned?: boolean; archived?: boolean },
    ) => {
      try {
        const res = await whiteboardApi.updateWorkspace(projectId, patch);
        if (res.ok) {
          setOfferedProjects(res.workspaces);
          if (patch.name !== undefined) showToast('已重命名工作区', 'emerald');
          else if (patch.pinned !== undefined)
            showToast(patch.pinned ? '已置顶工作区' : '已取消置顶', 'info');
          else if (patch.archived !== undefined)
            showToast(patch.archived ? '已归档工作区' : '已取消归档', 'info');
          await refreshAll(selectedRunIdRef.current);
        }
        return res;
      } catch (err) {
        showToast(err instanceof Error ? err.message : '更新工作区失败', 'rose');
        return null;
      }
    },
    [refreshAll, showToast],
  );

  const deleteWorkspace = useCallback(
    async (projectId: string) => {
      try {
        const res = await whiteboardApi.deleteWorkspace(projectId);
        if (res.ok) {
          setOfferedProjects(res.workspaces);
          const clearedActive = activeRunDetailRef.current?.run.projectId === projectId;
          if (clearedActive) {
            selectedRunIdRef.current = null;
            setSelectedRunIdState(null);
            setActiveRunDetail(null);
          }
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
    [refreshAll, showToast],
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
    workflows,
    roles,
    providers,
    offeredProjects,
    dispatcher,
    runs,
    activeRunDetail,
    projection,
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
    toast,
    busyDemoAction,
  };

  return {
    state,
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
