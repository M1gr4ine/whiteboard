import { useCallback, useEffect, useMemo, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import {
  AlertTriangle,
  Loader2,
  Moon,
  Plus,
  RefreshCw,
  Sparkles,
  Sun,
  Wind,
  X,
} from 'lucide-react';
import type { BoardRunMember, ClientKind, DemoAction } from '@whiteboard/protocol';
import { useWhiteboard } from './api/useWhiteboard';
import { ProjectRail, type ActiveNavView } from './components/ProjectRail';
import { RunListColumn } from './components/RunListColumn';
import { DispatcherView } from './components/DispatcherView';
import { NewRunSheet } from './components/NewRunSheet';
import { WorkflowsSettingsPane } from './components/WorkflowsSettingsPane';
import { SessionsView, UsageView } from './components/UtilityViews';
import { HudOverlayPreview } from './components/HudOverlayPreview';
import { DemoDirectorBar } from './components/DemoDirectorBar';
import {
  RunWorkspace,
  type WorkspaceViewMode,
} from './components/run/RunWorkspace';

type ThemeMode = 'dark' | 'light';

function readInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'dark';
  const saved = window.localStorage.getItem('whiteboard-theme');
  return saved === 'light' ? 'light' : 'dark';
}

function readInitialViewMode(): WorkspaceViewMode {
  if (typeof window === 'undefined') return 'split';
  return window.innerWidth >= 1200 ? 'split' : 'chat';
}

export function App() {
  const {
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
    runDemoAction,
    showToast,
    dismissToast,
  } = useWhiteboard();

  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [reducedMotion, setReducedMotion] = useState(false);
  const [viewMode, setViewMode] = useState<WorkspaceViewMode>(readInitialViewMode);
  const [activeNav, setActiveNav] = useState<ActiveNavView>({
    kind: 'dispatcher',
  });
  const [hasAutoFocusedInitialRun, setHasAutoFocusedInitialRun] =
    useState(false);
  const [newRunOpen, setNewRunOpen] = useState(false);
  const [newRunProjectId, setNewRunProjectId] = useState<string | undefined>(
    undefined,
  );

  // Sync html.dark / html.light classes cleanly
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    window.localStorage.setItem('whiteboard-theme', theme);
  }, [theme]);

  // Auto-focus the primary active project run once bootstrap arrives so all 4 zones shine immediately
  useEffect(() => {
    if (hasAutoFocusedInitialRun) return;
    if (state.activeRunDetail) {
      setActiveNav({
        kind: 'project',
        projectId: state.activeRunDetail.run.projectId,
      });
      setHasAutoFocusedInitialRun(true);
    } else if (!state.loading && state.runs.length > 0) {
      setActiveNav({
        kind: 'project',
        projectId: state.runs[0].projectId,
      });
      setHasAutoFocusedInitialRun(true);
    }
  }, [hasAutoFocusedInitialRun, state.activeRunDetail, state.loading, state.runs]);

  // Keyboard shortcuts: Cmd/Ctrl+, for Settings, Cmd/Ctrl+Shift+N for New Run
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        setActiveNav({ kind: 'settings' });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const handleOpenNewRun = useCallback((projectId?: string) => {
    setNewRunProjectId(projectId);
    setNewRunOpen(true);
  }, []);

  const handleSelectNav = useCallback(
    (nav: ActiveNavView) => {
      setActiveNav(nav);
      if (nav.kind === 'project') {
        const currentMatches =
          state.activeRunDetail?.run.projectId === nav.projectId;
        if (!currentMatches) {
          const firstInProject = state.runs.find(
            (r) => r.projectId === nav.projectId,
          );
          if (firstInProject) {
            void selectRun(firstInProject.runId);
          }
        }
      }
    },
    [selectRun, state.activeRunDetail, state.runs],
  );

  const handleOpenRun = useCallback(
    (runId: string) => {
      const target = state.runs.find((r) => r.runId === runId);
      if (target) {
        setActiveNav({ kind: 'project', projectId: target.projectId });
      } else if (state.activeRunDetail?.run.runId === runId) {
        setActiveNav({
          kind: 'project',
          projectId: state.activeRunDetail.run.projectId,
        });
      } else {
        setActiveNav({
          kind: 'project',
          projectId: state.offeredProjects[0]?.projectId ?? 'whiteboard',
        });
      }
      void selectRun(runId);
    },
    [selectRun, state.activeRunDetail, state.offeredProjects, state.runs],
  );

  const handleDemoTrigger = useCallback(
    async (action: DemoAction) => {
      const res = await runDemoAction(action);
      if (!res) return;
      // Bring the workspace into focus for board/chat/flight/join motions so user sees them live
      if (
        action === 'pull' ||
        action === 'join' ||
        action === 'flight' ||
        action === 'timeliness' ||
        action === 'reset'
      ) {
        const targetProject =
          res.runDetail?.run.projectId ??
          state.runs.find((r) => r.runId === res.runId)?.projectId;
        if (targetProject) {
          setActiveNav({ kind: 'project', projectId: targetProject });
        }
      }
    },
    [runDemoAction, state.runs],
  );

  const handleOpenMemberSession = useCallback(
    (member: BoardRunMember) => {
      showToast(
        member.participantKey
          ? `已定位会话 ${member.participantKey}（@${member.roleId} · ${member.effectiveClient}）`
          : `@${member.roleId} 当前为懒加载待命态，将在接棒时自动拉起会话`,
        'info',
      );
    },
    [showToast],
  );

  const activeClients = useMemo<ClientKind[]>(() => {
    const set = new Set<ClientKind>();
    if (state.activeRunDetail) {
      for (const m of state.activeRunDetail.members) {
        set.add(m.effectiveClient);
      }
    }
    if (set.size === 0) {
      return ['claude', 'codex', 'antigravity'];
    }
    return Array.from(set);
  }, [state.activeRunDetail]);

  const currentProjectId =
    activeNav.kind === 'project' ? activeNav.projectId : null;

  const currentProjectLabel = useMemo(() => {
    if (!currentProjectId) return '全部需求';
    const found =
      state.dispatcher?.projectRollups.find(
        (p) => p.projectId === currentProjectId,
      )?.name ??
      state.offeredProjects.find((p) => p.projectId === currentProjectId)
        ?.name ??
      currentProjectId;
    return found;
  }, [currentProjectId, state.dispatcher, state.offeredProjects]);

  const breadcrumbTitle = useMemo(() => {
    switch (activeNav.kind) {
      case 'dispatcher':
        return '⚡ 总调度台';
      case 'usage':
        return '📊 配额与用量';
      case 'sessions':
        return '🗂 本机全部会话';
      case 'settings':
        return '⚙ 岗位与工作流设置';
      case 'project':
        return state.activeRunDetail
          ? `${currentProjectLabel} / ${state.activeRunDetail.run.title}`
          : currentProjectLabel;
    }
  }, [activeNav, currentProjectLabel, state.activeRunDetail]);

  const projectHasRuns =
    activeNav.kind === 'project'
      ? state.runs.some((r) => r.projectId === activeNav.projectId)
      : false;
  const activeRunMatchesProject =
    activeNav.kind === 'project' &&
    state.activeRunDetail !== null &&
    state.activeRunDetail.run.projectId === activeNav.projectId;

  const activeRunFlightEvents = useMemo(() => {
    if (!state.activeRunDetail) return [];
    return state.flightEvents.filter(
      (ev) => ev.runId === state.activeRunDetail?.run.runId,
    );
  }, [state.activeRunDetail, state.flightEvents]);

  const activeRunLastPulled = useMemo(() => {
    if (!state.activeRunDetail || !state.lastPulledEvent) return null;
    return state.lastPulledEvent.runId === state.activeRunDetail.run.runId
      ? state.lastPulledEvent
      : null;
  }, [state.activeRunDetail, state.lastPulledEvent]);

  const standingApprovals = state.projection?.standingApprovals ?? [];
  const quietSessionsCount = state.projection?.quietSessionIds.length ?? 0;

  return (
    <MotionConfig reducedMotion={reducedMotion ? 'always' : 'user'}>
      <div
        data-reduced-motion={reducedMotion ? 'true' : 'false'}
        data-theme={theme}
        className="flex h-screen w-screen flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--wb-canvas)',
          color: 'var(--wb-text)',
        }}
      >
        {/* Top Floating Screen-Edge Notch HUD Preview (Motion #5 Showcase) */}
        <HudOverlayPreview
          standingApprovals={standingApprovals}
          activeRunsCount={state.dispatcher?.totals.activeRuns ?? 0}
          quietSessionsCount={quietSessionsCount}
          activeClients={activeClients}
          lastFlightEvent={state.lastFlightEvent}
          lastDecisionRequested={state.lastDecisionRequested}
          resetNonce={state.resetNonce}
          activeNavKind={activeNav.kind}
          reducedMotion={reducedMotion}
          bootstrapped={!state.loading && state.projection !== null}
          onAnswerDecision={(runId, seq, optionIds, freeformText) =>
            answerDecision(runId, seq, optionIds, 'hud', freeformText)
          }
          onOpenRun={handleOpenRun}
        />

        {/* Top Studio Title / Utility Bar */}
        <header
          className="flex h-11 shrink-0 items-center justify-between gap-3 border-b px-3.5"
          style={{
            backgroundColor: 'var(--wb-rail)',
            borderColor: 'var(--wb-border)',
          }}
        >
          {/* Left: Window Breadcrumb */}
          <div className="flex min-w-0 flex-1 items-center gap-2 text-[12px]">
            <span
              className="hidden md:inline-block font-medium"
              style={{ color: 'var(--wb-text-muted)' }}
            >
              白板工作台
            </span>
            <span
              className="hidden md:inline-block"
              style={{ color: 'var(--wb-border-strong)' }}
            >
              /
            </span>
            <span
              className="truncate font-semibold"
              style={{ color: 'var(--wb-text)' }}
            >
              {breadcrumbTitle}
            </span>
          </div>

          {/* Center spacer reserved for docked floating HUD Notch pill */}
          <div className="hidden lg:block w-[290px] shrink-0" aria-hidden="true" />

          {/* Right: Accessible Reduced-Motion toggle + Dark/Light Theme toggle + New Run */}
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              data-testid="toggle-reduced-motion"
              onClick={() => setReducedMotion((v) => !v)}
              aria-pressed={reducedMotion}
              title="切换减弱动效模式（实时验证 prefers-reduced-motion 无障碍降级）"
              className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors"
              style={{
                backgroundColor: reducedMotion
                  ? 'var(--wb-amber-soft)'
                  : 'var(--wb-elevated)',
                borderColor: reducedMotion
                  ? 'var(--wb-amber-border)'
                  : 'var(--wb-border)',
                color: reducedMotion
                  ? 'var(--wb-amber)'
                  : 'var(--wb-text-secondary)',
              }}
            >
              <Wind size={12} />
              <span className="hidden sm:inline">
                {reducedMotion ? '已减弱动效' : '流畅动效'}
              </span>
            </button>

            <button
              type="button"
              data-testid="toggle-theme"
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
              title={
                theme === 'dark'
                  ? '切换到纸面白板 (Paper Light)'
                  : '切换到黑曜石工作室 (Obsidian Dark)'
              }
              className="inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors"
              style={{
                backgroundColor: 'var(--wb-elevated)',
                borderColor: 'var(--wb-border)',
                color: 'var(--wb-text-secondary)',
              }}
            >
              {theme === 'dark' ? <Sun size={12} /> : <Moon size={12} />}
              <span className="hidden sm:inline">
                {theme === 'dark' ? '浅色白板' : '深色暗室'}
              </span>
            </button>

            <button
              type="button"
              onClick={() => void refreshAll()}
              title="刷新看板快照"
              className="flex h-7 w-7 items-center justify-center rounded-lg border transition-colors"
              style={{
                backgroundColor: 'var(--wb-elevated)',
                borderColor: 'var(--wb-border)',
                color: 'var(--wb-text-secondary)',
              }}
              aria-label="刷新看板快照"
            >
              <RefreshCw size={12} />
            </button>

            <button
              type="button"
              onClick={() => handleOpenNewRun(currentProjectId ?? undefined)}
              className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium text-white transition-transform active:scale-[0.98]"
              style={{ backgroundColor: 'var(--wb-cobalt)' }}
            >
              <Plus size={13} strokeWidth={2.4} />
              <span className="hidden sm:inline">新建需求</span>
            </button>
          </div>
        </header>

        {/* Connection Error Banner */}
        {state.error && (
          <div
            className="flex items-center justify-between border-b px-4 py-2 text-[12px]"
            style={{
              backgroundColor: 'var(--wb-rose-soft)',
              borderColor: 'var(--wb-rose-border)',
              color: 'var(--wb-rose)',
            }}
          >
            <div className="flex items-center gap-2">
              <AlertTriangle size={14} />
              <span>服务连接异常：{state.error}</span>
            </div>
            <button
              type="button"
              onClick={() => void refreshAll()}
              className="rounded border px-2 py-0.5 text-[11px] font-medium"
              style={{ borderColor: 'var(--wb-rose-border)' }}
            >
              立即重试
            </button>
          </div>
        )}

        {/* Main 4-Zone Body */}
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* ZONE 1: Left Project & Utility Rail */}
          <ProjectRail
            activeNav={activeNav}
            onSelectNav={handleSelectNav}
            onOpenNewRun={handleOpenNewRun}
            dispatcher={state.dispatcher}
            offeredProjects={state.offeredProjects}
            providers={state.providers}
            standaloneSessions={state.standaloneSessions}
            connectionState={state.connectionState}
            globalRevision={state.serverInfo?.globalRevision}
          />

          {/* ZONES 2, 3, 4: Dynamic Main Area */}
          {activeNav.kind === 'dispatcher' ? (
            <DispatcherView
              dispatcher={state.dispatcher}
              providers={state.providers}
              reducedMotion={reducedMotion}
              onOpenRun={handleOpenRun}
              onOpenNewRun={() => handleOpenNewRun()}
              onAnswerDecision={(runId, seq, optionIds, freeformText) =>
                answerDecision(runId, seq, optionIds, 'hub', freeformText)
              }
            />
          ) : activeNav.kind === 'usage' ? (
            <UsageView
              dispatcher={state.dispatcher}
              providers={state.providers}
            />
          ) : activeNav.kind === 'sessions' ? (
            <SessionsView
              standaloneSessions={state.standaloneSessions}
              runs={state.runs}
              onOpenRun={handleOpenRun}
            />
          ) : activeNav.kind === 'settings' ? (
            <WorkflowsSettingsPane
              roles={state.roles}
              workflows={state.workflows}
              providers={state.providers}
              onUpdateRole={updateRole}
            />
          ) : (
            <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
              {/* ZONE 2: Middle Requirement Run List Column */}
              <RunListColumn
                projectId={activeNav.projectId}
                projectLabel={currentProjectLabel}
                runs={state.runs}
                selectedRunId={state.selectedRunId}
                onSelectRun={(runId) => void selectRun(runId)}
                onOpenNewRun={handleOpenNewRun}
              />

              {/* ZONES 3 & 4: Active Run Workspace (Split Kanban + Group Chat + Motion Engine) */}
              <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
                {(state.loading && !state.activeRunDetail) ||
                (projectHasRuns && !activeRunMatchesProject) ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2 text-[12.5px]">
                    <Loader2
                      size={20}
                      className="wb-animate-spin"
                      style={{ color: 'var(--wb-cobalt)' }}
                    />
                    <span style={{ color: 'var(--wb-text-muted)' }}>
                      正在从本地 SQLite WAL 加载白板工作区…
                    </span>
                  </div>
                ) : activeRunMatchesProject && state.activeRunDetail ? (
                  <RunWorkspace
                    runDetail={state.activeRunDetail}
                    roles={state.roles}
                    providers={state.providers}
                    viewMode={viewMode}
                    onViewModeChange={setViewMode}
                    theme={theme}
                    reducedMotion={reducedMotion}
                    flightEvents={activeRunFlightEvents}
                    lastPulledEvent={activeRunLastPulled}
                    retractedUndoMap={state.retractedUndoMap}
                    onPostMessage={(input) =>
                      postMessage(state.activeRunDetail!.run.runId, input)
                    }
                    onEditPost={(seq, text) =>
                      editPost(state.activeRunDetail!.run.runId, seq, text)
                    }
                    onRetractPost={(seq) =>
                      retractPost(state.activeRunDetail!.run.runId, seq)
                    }
                    onUndoRetract={(seq) =>
                      undoRetract(state.activeRunDetail!.run.runId, seq)
                    }
                    onPullBoard={(roleId) =>
                      pullBoard(state.activeRunDetail!.run.runId, roleId)
                    }
                    onAnswerDecision={(seq, optionIds, freeformText) =>
                      answerDecision(
                        state.activeRunDetail!.run.runId,
                        seq,
                        optionIds,
                        'hub',
                        freeformText,
                      )
                    }
                    onOpenSession={handleOpenMemberSession}
                  />
                ) : (
                  <div className="wb-dot-grid flex flex-1 flex-col items-center justify-center p-8 text-center">
                    <Sparkles
                      size={24}
                      style={{ color: 'var(--wb-cobalt)' }}
                      className="mb-3"
                    />
                    <h2
                      className="text-[15px] font-semibold"
                      style={{ color: 'var(--wb-text)' }}
                    >
                      选择左侧需求或发起全新协作工作流
                    </h2>
                    <p
                      className="mt-1 max-w-md text-[12.5px] leading-relaxed"
                      style={{ color: 'var(--wb-text-secondary)' }}
                    >
                      每个需求拥有独立的任务看板与协作群聊流，各角色在检查点按需取阅，不打断运行中推理链。
                    </p>
                    <button
                      type="button"
                      onClick={() => handleOpenNewRun(activeNav.projectId)}
                      className="mt-4 inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-[12.5px] font-medium text-white"
                      style={{ backgroundColor: 'var(--wb-cobalt)' }}
                    >
                      <Plus size={14} />
                      <span>+ 新建需求工作流</span>
                    </button>
                  </div>
                )}
              </main>
            </div>
          )}
        </div>

        {/* Bottom Live Demo Director Control Bar */}
        <DemoDirectorBar
          busyAction={state.busyDemoAction}
          onTrigger={(action) => void handleDemoTrigger(action)}
        />

        {/* + 新建需求 3-Field Launcher Modal */}
        <NewRunSheet
          open={newRunOpen}
          initialProjectId={newRunProjectId}
          offeredProjects={state.offeredProjects}
          workflows={state.workflows}
          roles={state.roles}
          providers={state.providers}
          reducedMotion={reducedMotion}
          onClose={() => setNewRunOpen(false)}
          onStartRun={async (input) => {
            const res = await startRun(input);
            if (res.ok) {
              setActiveNav({ kind: 'project', projectId: res.run.projectId });
            }
            return res;
          }}
        />

        {/* Subtle GPU-safe Toast Banner */}
        <AnimatePresence>
          {state.toast && (
            <motion.div
              key={state.toast.id}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 8 }}
              transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
              className="fixed bottom-14 right-4 z-50 flex max-w-md items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-[12px] font-medium"
              style={{
                backgroundColor: 'var(--wb-elevated)',
                borderColor:
                  state.toast.tone === 'emerald'
                    ? 'var(--wb-emerald-border)'
                    : state.toast.tone === 'amber'
                      ? 'var(--wb-amber-border)'
                      : state.toast.tone === 'rose'
                        ? 'var(--wb-rose-border)'
                        : 'var(--wb-cobalt-border)',
                color: 'var(--wb-text)',
                boxShadow: 'var(--wb-shadow-md)',
              }}
              role="status"
            >
              <span
                className="h-2 w-2 shrink-0 rounded-full"
                style={{
                  backgroundColor:
                    state.toast.tone === 'emerald'
                      ? 'var(--wb-emerald)'
                      : state.toast.tone === 'amber'
                        ? 'var(--wb-amber)'
                        : state.toast.tone === 'rose'
                          ? 'var(--wb-rose)'
                          : 'var(--wb-cobalt)',
                }}
              />
              <span className="leading-snug">{state.toast.message}</span>
              <button
                type="button"
                onClick={dismissToast}
                className="ml-1 rounded p-0.5 opacity-60 hover:opacity-100"
                aria-label="关闭提示"
              >
                <X size={13} />
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  );
}

export default App;
