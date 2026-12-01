import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion, MotionConfig, useReducedMotion } from 'motion/react';
import {
  AlertTriangle,
  Columns2,
  Coins,
  Kanban,
  MessageSquare,
  Sparkles,
} from 'lucide-react';
import {
  formatCostUsd,
  formatTokensShort,
  type AnswerCardResponse,
  type BoardDeltaEvent,
  type BoardEditResponse,
  type BoardPostRequest,
  type BoardPostResponse,
  type BoardReadResponse,
  type BoardRetractResponse,
  type BoardRunMember,
  type BoardUndoRetractResponse,
  type ProviderCapability,
  type RoleProfile,
  type RunDetail,
} from '@whiteboard/protocol';
import { HubFlightLayer } from './HubFlightLayer';
import { JoinBarrierCircuit } from './JoinBarrierCircuit';
import { RunGroupChat } from './RunGroupChat';
import { RunKanbanBoard } from './RunKanbanBoard';
import { formatRunStatus, useResolvedTheme } from './runUtils';

export type WorkspaceViewMode = 'split' | 'kanban' | 'chat';
export type FlightDeltaEvent = Extract<
  BoardDeltaEvent,
  { type: 'FlightTriggered' }
>;
export type MemberPulledDeltaEvent = Extract<
  BoardDeltaEvent,
  { type: 'MemberPulled' }
>;

export interface RunWorkspaceProps {
  runDetail: RunDetail;
  roles: RoleProfile[];
  providers: ProviderCapability[];
  viewMode: WorkspaceViewMode;
  onViewModeChange: (mode: WorkspaceViewMode) => void;
  reducedMotion: boolean;
  flightEvents: FlightDeltaEvent[];
  lastPulledEvent?: MemberPulledDeltaEvent | null;
  retractedUndoMap?: Record<number, number>;
  theme?: 'dark' | 'light';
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
  onOpenSession?: (member: BoardRunMember) => void;
  actionError?: string | null;
}

const VIEW_MODES: {
  id: WorkspaceViewMode;
  label: string;
  Icon: typeof Columns2;
}[] = [
  { id: 'split', label: '分屏', Icon: Columns2 },
  { id: 'kanban', label: '看板', Icon: Kanban },
  { id: 'chat', label: '群聊', Icon: MessageSquare },
];

export function RunWorkspace({
  runDetail,
  roles,
  providers,
  viewMode,
  onViewModeChange,
  reducedMotion,
  flightEvents,
  lastPulledEvent,
  retractedUndoMap,
  theme: explicitTheme,
  onPostMessage,
  onEditPost,
  onRetractPost,
  onUndoRetract,
  onPullBoard,
  onAnswerDecision,
  onOpenSession,
  actionError,
}: RunWorkspaceProps) {
  const osReducedMotion = useReducedMotion();
  const effectiveReducedMotion = Boolean(reducedMotion || osReducedMotion);
  const resolvedTheme = useResolvedTheme(explicitTheme);

  const splitContainerRef = useRef<HTMLDivElement>(null);
  const [selectedStageId, setSelectedStageId] = useState<string | null>(null);
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);
  const [catchingRoleIds, setCatchingRoleIds] = useState<Set<string>>(
    () => new Set(),
  );
  const [sweptSeqs, setSweptSeqs] = useState<Set<number>>(() => new Set());
  const [sweepTick, setSweepTick] = useState(0);
  const [recentlyPulledRoleIds, setRecentlyPulledRoleIds] = useState<
    Set<string>
  >(() => new Set());

  const prevRunIdRef = useRef<string>(runDetail.run.runId);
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

  // Detect `lastPulledSeq` advances automatically from RunDetail member diffs (Motion #1)
  useEffect(() => {
    const runId = runDetail.run.runId;
    if (prevRunIdRef.current !== runId) {
      prevRunIdRef.current = runId;
      prevPulledByRoleRef.current = new Map(
        runDetail.members.map((m) => [m.roleId, m.lastPulledSeq]),
      );
      setSelectedStageId(null);
      setHighlightedSeq(null);
      setSweptSeqs(new Set());
      setRecentlyPulledRoleIds(new Set());
      return;
    }

    const prevMap = prevPulledByRoleRef.current;
    const isInitialFill = prevMap.size === 0;
    const advancedRoles: string[] = [];
    const newlySwept = new Set<number>();

    for (const m of runDetail.members) {
      const prevSeq = prevMap.get(m.roleId);
      if (!isInitialFill && prevSeq !== undefined && m.lastPulledSeq > prevSeq) {
        advancedRoles.push(m.roleId);
        for (const p of runDetail.posts) {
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
  }, [runDetail.run.runId, runDetail.members, runDetail.posts, triggerPullFeedback]);

  // Also honor explicit `lastPulledEvent` SSE deltas (handles instant sweep even before detail refetch)
  useEffect(() => {
    if (!lastPulledEvent) {
      lastHandledPullRevRef.current = -1;
      return;
    }
    if (lastPulledEvent.runId !== runDetail.run.runId) return;
    const revKey = lastPulledEvent.revision ?? lastPulledEvent.globalRevision;
    if (revKey === lastHandledPullRevRef.current) return;
    lastHandledPullRevRef.current = revKey;

    triggerPullFeedback([lastPulledEvent.roleId], lastPulledEvent.sweptSeqs);
  }, [lastPulledEvent, runDetail.run.runId, triggerPullFeedback]);

  const handleCiteSeq = useCallback(
    (seq: number) => {
      if (viewMode === 'kanban') {
        onViewModeChange('split');
      }
      setHighlightedSeq(seq);
      scheduleCleanup(() => {
        setHighlightedSeq((curr) => (curr === seq ? null : curr));
      }, 1500);
    },
    [viewMode, onViewModeChange, scheduleCleanup],
  );

  const handleCatchStart = useCallback((roleId: string) => {
    setCatchingRoleIds((prev) => {
      const next = new Set(prev);
      next.add(roleId);
      return next;
    });
  }, []);

  const handleCatchEnd = useCallback((roleId: string) => {
    setCatchingRoleIds((prev) => {
      const next = new Set(prev);
      next.delete(roleId);
      return next;
    });
  }, []);

  // Filter flights targeting the currently opened run
  const runFlights = useMemo(
    () => flightEvents.filter((f) => f.runId === runDetail.run.runId),
    [flightEvents, runDetail.run.runId],
  );

  const { run, preset, members, posts, stages, joinBarrierState } = runDetail;
  const runStatusBadge = formatRunStatus(run.status);

  const activeStageIndex = Math.max(
    0,
    stages.findIndex((s) => s.status === 'active'),
  );
  const completedStagesCount = stages.filter(
    (s) => s.status === 'completed',
  ).length;
  const stageCounterLabel =
    run.status === 'completed'
      ? `${stages.length}/${stages.length} 已全部交付`
      : `阶段 ${Math.min(stages.length, activeStageIndex + 1)}/${stages.length}`;

  const currentStage =
    stages.find((s) => s.stage.id === run.currentStageId) ??
    stages.find((s) => s.status === 'active') ??
    null;

  const tokensTotal =
    run.tokensTotal ?? members.reduce((sum, m) => sum + m.tokensTotal, 0);
  const costMicrosUsd =
    run.costMicrosUsd ?? members.reduce((sum, m) => sum + m.costMicrosUsd, 0);
  const latestSeq =
    posts.length > 0 ? Math.max(...posts.map((p) => p.seq)) : 0;

  return (
    <MotionConfig reducedMotion={effectiveReducedMotion ? 'always' : 'user'}>
      <div
        className="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--wb-canvas, #0B0E14)',
          color: 'var(--wb-text, #F1F5F9)',
        }}
      >
        {/* Top Workspace Header Bar */}
        <header
          className="flex shrink-0 flex-wrap items-center justify-between gap-3 px-4 py-2.5"
          style={{
            borderBottom: '1px solid var(--wb-border, rgba(148,163,184,0.16))',
            backgroundColor: 'var(--wb-surface, rgba(17,22,31,0.92))',
          }}
        >
          {/* Left: Run Title + Status + Stage Counter */}
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h1
              className="max-w-[340px] truncate text-[14px] font-bold tracking-tight"
              style={{ color: 'var(--wb-text, #F8FAFC)' }}
              title={run.title}
            >
              {run.title}
            </h1>

            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-semibold"
              style={{
                backgroundColor: runStatusBadge.bg,
                color: runStatusBadge.color,
                border: `1px solid ${runStatusBadge.border}`,
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: runStatusBadge.color }}
              />
              {runStatusBadge.label}
            </span>

            <span
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10.5px]"
              style={{
                backgroundColor: 'var(--wb-elevated, rgba(148,163,184,0.12))',
                color: 'var(--wb-text-secondary, #CBD5E1)',
                border: '1px solid var(--wb-border, rgba(148,163,184,0.18))',
              }}
              title={`${preset.name} · 已完成 ${completedStagesCount}/${stages.length} 阶段`}
            >
              <Sparkles
                className="h-3 w-3"
                style={{ color: 'var(--wb-cobalt, #60A5FA)' }}
              />
              <span>{stageCounterLabel}</span>
            </span>

            <span
              className="hidden items-center gap-1 rounded-md px-2 py-0.5 font-mono text-[10.5px] sm:inline-flex"
              style={{
                backgroundColor: 'var(--wb-card-subtle, rgba(148,163,184,0.1))',
                color: 'var(--wb-text-secondary, #94A3B8)',
                border: '1px solid var(--wb-border, rgba(148,163,184,0.18))',
              }}
              title={`自驱轮次预算 ${run.autonomousWakesSinceUser}/${run.maxAutonomousTurns}`}
            >
              <Coins className="h-3 w-3" />
              <span>
                {formatTokensShort(tokensTotal)} · ≈{formatCostUsd(costMicrosUsd)}
              </span>
            </span>
          </div>

          {/* Right: [分屏 | 看板 | 群聊] Animated Segmented Control */}
          <div
            className="inline-flex shrink-0 items-center rounded-lg p-0.5"
            role="tablist"
            aria-label="工作区视图模式"
            style={{
              backgroundColor: 'var(--wb-rail, rgba(11,14,20,0.8))',
              border: '1px solid var(--wb-border-strong, rgba(148,163,184,0.22))',
            }}
          >
            {VIEW_MODES.map(({ id, label, Icon }) => {
              const active = viewMode === id;
              return (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onViewModeChange(id)}
                  className="relative inline-flex items-center gap-1 rounded-md px-2.5 py-1 text-[11.5px] font-medium transition-colors"
                  style={{
                    color: active
                      ? 'var(--wb-text, #F8FAFC)'
                      : 'var(--wb-text-secondary, #94A3B8)',
                  }}
                >
                  {active && (
                    <motion.span
                      layoutId={`view-seg:${run.runId}`}
                      transition={
                        effectiveReducedMotion
                          ? { duration: 0 }
                          : { type: 'spring', stiffness: 460, damping: 34 }
                      }
                      className="absolute inset-0 rounded-md"
                      style={{
                        backgroundColor:
                          'var(--wb-surface, rgba(30,41,59,0.95))',
                        border:
                          '1px solid var(--wb-border-strong, rgba(148,163,184,0.3))',
                      }}
                    />
                  )}
                  <Icon className="relative z-10 h-3.5 w-3.5" />
                  <span className="relative z-10">{label}</span>
                </button>
              );
            })}
          </div>
        </header>

        {/* Optional Action Error Banner */}
        {actionError && (
          <div
            className="flex shrink-0 items-center gap-2 px-4 py-1.5 text-[11.5px]"
            style={{
              backgroundColor: 'rgba(244, 63, 94, 0.12)',
              color: 'var(--wb-rose, #FB7185)',
              borderBottom: '1px solid rgba(244, 63, 94, 0.3)',
            }}
          >
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{actionError}</span>
          </div>
        )}

        {/* Top Stage Pipeline Strip + Parallel Join-Barrier Circuit (Motion #3b) */}
        <JoinBarrierCircuit
          runId={run.runId}
          stages={stages}
          members={members}
          roles={roles}
          joinBarrierState={joinBarrierState}
          reducedMotion={effectiveReducedMotion}
          selectedStageId={selectedStageId}
          onSelectStage={(stageId) => {
            setSelectedStageId(stageId);
            if (viewMode === 'chat') {
              onViewModeChange('split');
            }
          }}
          onCiteSeq={handleCiteSeq}
        />

        {/* Split Body Container hosting Kanban (Left) + Group Chat (Right) + HubFlightLayer (Overlay) */}
        <div
          ref={splitContainerRef}
          className="relative flex min-h-0 flex-1 overflow-hidden"
        >
          {/* Left Pane: Task & Role Kanban Board (Motion #3a) */}
          {viewMode !== 'chat' && (
            <div
              className={
                viewMode === 'split'
                  ? 'h-full min-h-0 w-[42%] min-w-[300px] max-w-[440px] shrink-0'
                  : 'h-full min-h-0 w-full flex-1'
              }
              style={
                viewMode === 'split'
                  ? {
                      borderRight:
                        '1px solid var(--wb-border, rgba(148,163,184,0.16))',
                    }
                  : undefined
              }
            >
              <RunKanbanBoard
                runId={run.runId}
                stages={stages}
                members={members}
                roles={roles}
                providers={providers}
                joinBarrierState={joinBarrierState}
                latestSeq={latestSeq}
                layoutMode={viewMode === 'kanban' ? 'kanban' : 'split'}
                selectedStageId={selectedStageId}
                catchingRoleIds={catchingRoleIds}
                recentlyPulledRoleIds={recentlyPulledRoleIds}
                reducedMotion={effectiveReducedMotion}
                onPullBoard={onPullBoard}
                onCiteSeq={handleCiteSeq}
                onOpenSession={onOpenSession}
              />
            </div>
          )}

          {/* Right Pane: Collaborative Group Chat + Pull-Horizon Rail (Motions #1, #2, #5) */}
          {viewMode !== 'kanban' && (
            <div className="h-full min-h-0 min-w-0 flex-1">
              <RunGroupChat
                run={run}
                posts={posts}
                members={members}
                roles={roles}
                currentStageTitle={currentStage?.stage.title ?? null}
                retractedUndoMap={retractedUndoMap}
                sweptSeqs={sweptSeqs}
                sweepTick={sweepTick}
                recentlyPulledRoleIds={recentlyPulledRoleIds}
                highlightedSeq={highlightedSeq}
                reducedMotion={effectiveReducedMotion}
                onPostMessage={onPostMessage}
                onEditPost={onEditPost}
                onRetractPost={onRetractPost}
                onUndoRetract={onUndoRetract}
                onPullBoard={onPullBoard}
                onAnswerDecision={onAnswerDecision}
                onCiteSeq={handleCiteSeq}
              />
            </div>
          )}

          {/* Split-Pane Paper Plane Engine Overlay (Motion #4) */}
          <HubFlightLayer
            containerRef={splitContainerRef}
            flights={runFlights}
            reducedMotion={effectiveReducedMotion}
            theme={resolvedTheme}
            onCatchStart={handleCatchStart}
            onCatchEnd={handleCatchEnd}
          />
        </div>
      </div>
    </MotionConfig>
  );
}
