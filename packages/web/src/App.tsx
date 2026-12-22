import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { AlertTriangle, PanelLeftOpen, Plus, Upload, X } from 'lucide-react';
import { QuickFind } from './components/QuickFind';
import { readWorkspaceStyle, saveWorkspaceStyle, WorkspaceStyleContext, type WorkspaceStyle } from './components/workspaceStyle';
import { exportMarkdown } from './api/exportMarkdown';
import type { BoardPostRequest, BoardStartRunRequest, DemoAction } from '@whiteboard/protocol';
import {
  useWhiteboard,
  type FlightDeltaEvent,
  type WhiteboardToast,
} from './api/useWhiteboard';
import { safeCopyToClipboard, safeStorage } from './api/safeStorage';
import {
  BoardTransportProvider,
  createEmbedTransport,
  defaultHttpTransport,
} from './api/transport';
import {
  getHudWindowMetrics,
  HUD_PREFS_STORAGE_KEY,
  readHudPrefs,
  readUserAvatar,
  REDUCED_MOTION_STORAGE_KEY,
  THEME_STORAGE_KEY,
  USER_AVATAR_STORAGE_KEY,
  writeHudPrefs,
  writeUserAvatar,
  type HudPrefs,
} from './api/hudPrefs';
import {
  isDedicatedHudWindow,
  isEmbedWindow,
  isTauriDesktop,
  syncNativeHudMode,
} from './api/tauriHud';
import {
  discardDroppedPaths,
  inspectDroppedPaths,
  isDesktopDropWindow,
  subscribeDesktopDrag,
} from './api/desktopDrop';
import { Sidebar, type MainAreaRoute } from './components/Sidebar';
import { lazyView, ViewLoading } from './components/lazyView';
import { NewSessionDialog } from './components/NewSessionDialog';
import { HudModeView } from './components/HudModeView';

const SettingsView = lazyView(() => import('./components/SettingsView').then(m => m.SettingsView));
const GroupChatPane = lazyView(() => import('./components/chat/GroupChatPane').then(m => m.GroupChatPane));
const EmbeddedBoardView = lazyView(() => import('./components/embed/EmbeddedBoardView').then(m => m.EmbeddedBoardView));

type ThemeMode = 'dark' | 'light';

const EMPTY_FLIGHT_EVENTS: FlightDeltaEvent[] = [];

function readInitialTheme(): ThemeMode {
  if (typeof window === 'undefined') return 'dark';
  const saved = safeStorage.getItem(THEME_STORAGE_KEY);
  return saved === 'light' ? 'light' : 'dark';
}

function readInitialReducedMotion(): boolean {
  if (typeof window === 'undefined') return false;
  return safeStorage.getItem(REDUCED_MOTION_STORAGE_KEY) === 'true';
}

export function App() {
  const dedicatedHud = isDedicatedHudWindow();
  const embedMode = isEmbedWindow();
  const inDesktop = isTauriDesktop();

  const embedInit = useMemo(() => {
    if (!embedMode || typeof window === 'undefined') {
      return {
        transport: defaultHttpTransport,
        initialRunId: null as string | null,
        disableAutoSelectRun: false,
      };
    }
    const params = new URLSearchParams(window.location.search);
    const runIdParam = params.get('runId');
    const unboundParam = params.get('unbound') === '1';
    const transport = createEmbedTransport();
    const pinned = transport.mode === 'http' && params.get('bound') === '1';
    return {
      transport,
      initialRunId: runIdParam && runIdParam.trim() ? runIdParam.trim() : null,
      disableAutoSelectRun: pinned || unboundParam || transport.mode === 'mcp-app',
      pinned,
    };
  }, [embedMode]);

  const {
    state,
    refreshAll,
    hasOlder, requestHistory, editPlan,
    selectRun,
    loadOlder, loadingOlder, loadSeq,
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
  } = useWhiteboard({
    transport: embedInit.transport,
    initialRunId: embedInit.initialRunId,
    disableAutoSelectRun: embedInit.disableAutoSelectRun,
  });

  const [theme, setTheme] = useState<ThemeMode>(readInitialTheme);
  const [workspaceStyle, setWorkspaceStyle] = useState(readWorkspaceStyle);
  const changeWorkspaceStyle = (style: WorkspaceStyle) => {
    saveWorkspaceStyle(style);
    setWorkspaceStyle(style);
  };
  const [reducedMotion, setReducedMotion] = useState<boolean>(
    readInitialReducedMotion,
  );
  const [hudPrefs, setHudPrefs] = useState<HudPrefs>(readHudPrefs);
  const [userAvatarUrl, setUserAvatarUrl] = useState<string | null>(
    readUserAvatar,
  );

  const [browserHudMode, setBrowserHudMode] = useState(false);
  const [shrinkingToHud, setShrinkingToHud] = useState(false);
  const [mainEnterSeq, setMainEnterSeq] = useState(0);

  const [route, setRoute] = useState<MainAreaRoute>({
    kind: 'chat',
    runId: null,
  });
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [newSessionProjectId, setNewSessionProjectId] = useState<
    string | undefined
  >(undefined);
  const [desktopDragOver, setDesktopDragOver] = useState<{
    active: boolean;
    count: number;
  }>({ active: false, count: 0 });
  const [pendingDesktopDrop, setPendingDesktopDrop] = useState<{
    dropId: string;
    runId: string;
    nonce: number;
  } | null>(null);
  const [droppedFolderPath, setDroppedFolderPath] = useState<{
    path: string;
    nonce: number;
  } | null>(null);

  // Sync M3 theme tokens & Tailwind dark class on <html>
  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    root.dataset.theme = theme;
    safeStorage.setItem(THEME_STORAGE_KEY, theme);
  }, [theme]);

  useEffect(() => {
    safeStorage.setItem(
      REDUCED_MOTION_STORAGE_KEY,
      reducedMotion ? 'true' : 'false',
    );
  }, [reducedMotion]);

  useEffect(() => {
    if (!embedInit.transport.subscribeTheme) return;
    return embedInit.transport.subscribeTheme((hostTheme) => {
      setTheme(hostTheme);
    });
  }, [embedInit.transport]);

  // Cross-window sync between "main" and dedicated transparent "hud" window
  useEffect(() => {
    const syncFromStorage = () => {
      setTheme(readInitialTheme());
      setReducedMotion(readInitialReducedMotion());
      setHudPrefs(readHudPrefs());
      setUserAvatarUrl(readUserAvatar());
    };
    const onStorage = (e: StorageEvent) => {
      if (
        e.key === THEME_STORAGE_KEY ||
        e.key === REDUCED_MOTION_STORAGE_KEY ||
        e.key === HUD_PREFS_STORAGE_KEY ||
        e.key === USER_AVATAR_STORAGE_KEY
      ) {
        syncFromStorage();
      }
    };
    const onMainEnter = () => {
      setShrinkingToHud(false);
      setMainEnterSeq((n) => n + 1);
      syncFromStorage();
    };
    const onHudEnter = () => {
      syncFromStorage();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('whiteboard-main-enter', onMainEnter);
    window.addEventListener('whiteboard-hud-enter', onHudEnter);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('whiteboard-main-enter', onMainEnter);
      window.removeEventListener('whiteboard-hud-enter', onHudEnter);
    };
  }, []);

  // Keep selected session synced when bootstrap populates initial active run
  const routeRunId = route.kind === 'chat' ? route.runId : null;
  useEffect(() => {
    if (route.kind !== 'chat') return;
    const currentId =
      state.selectedRunId ?? state.activeRunDetail?.run.runId ?? null;
    if (currentId && routeRunId !== currentId) {
      setRoute({ kind: 'chat', runId: currentId });
    }
  }, [route.kind, routeRunId, state.selectedRunId, state.activeRunDetail]);

  // Keyboard shortcuts: Cmd/Ctrl+, (Settings), Alt+Shift+P (Pin active run), Alt+Ctrl+A (Archive active run)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        if (dedicatedHud) {
          void syncNativeHudMode({ hud: false, expanded: false });
          return;
        }
        if (browserHudMode) {
          setBrowserHudMode(false);
        }
        setRoute({ kind: 'settings' });
        return;
      }

      if (dedicatedHud || browserHudMode) return;
      const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT') {
        return;
      }

      const currentRun =
        state.runs.find((r) => r.runId === (state.selectedRunId ?? state.activeRunDetail?.run.runId)) ??
        null;
      if (!currentRun) return;

      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'p') {
        e.preventDefault();
        void updateRun(currentRun.runId, { pinned: !currentRun.pinned });
        return;
      }

      if (e.altKey && e.ctrlKey && !e.shiftKey && !e.metaKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        void updateRun(currentRun.runId, { archived: currentRun.status !== 'archived' });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    browserHudMode,
    dedicatedHud,
    state.activeRunDetail?.run.runId,
    state.runs,
    state.selectedRunId,
    updateRun,
  ]);

  const handleCopyText = useCallback(
    (label: string, value: string) => {
      void safeCopyToClipboard(value).then((ok) => {
        if (ok) showToast(`已复制${label}`, 'emerald', 2000);
        else showToast(`复制${label}失败`, 'rose', 2200);
      });
    },
    [showToast],
  );

  const handleHudPrefsChange = useCallback((next: HudPrefs) => {
    setHudPrefs(next);
    writeHudPrefs(next);
  }, []);

  const handleUserAvatarChange = useCallback((dataUrl: string | null) => {
    setUserAvatarUrl(dataUrl);
    writeUserAvatar(dataUrl);
  }, []);

  const [finding, setFinding] = useState(false);
  const [focused, setFocused] = useState(false);
  const [jump, setJump] = useState<{ seq: number; nonce: number; id: string } | null>(null);
  const backStack = useRef<{ id: string; seq?: number }[]>([]);
  const project = state.runs.find(run => run.runId === state.selectedRunId)?.projectId ?? '';
  const sidebarKey = 'whiteboard.projects.collapsed.' + project;
  const [folded, setFolded] = useState(() => safeStorage.getItem(sidebarKey) === 'true');
  useEffect(() => setFolded(safeStorage.getItem(sidebarKey) === 'true'), [sidebarKey]);
  const toggleProjects = () => {
    safeStorage.setItem(sidebarKey, String(!folded));
    setFolded(!folded);
  };
  const navigate = useCallback((id: string, seq?: number, record = true) => {
    const previous = state.selectedRunId;
    if (record && previous && (previous !== id || seq !== undefined)) {
      const row = seq !== undefined && previous === id
        ? [...document.querySelectorAll<HTMLElement>('main [data-post-seq]')].find(el => el.getBoundingClientRect().bottom > 90)
        : null;
      backStack.current = [...backStack.current.slice(-29), { id: previous, seq: row ? Number(row.dataset.postSeq) : undefined }];
    }
    setJump(seq !== undefined ? { seq, nonce: performance.now(), id } : null);
    setRoute({ kind: 'chat', runId: id });
    void selectRun(id);
  }, [state.selectedRunId, selectRun]);

  useEffect(() => {
    if (dedicatedHud || embedMode || browserHudMode) return;
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || newSessionOpen) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setFinding(true);
      } else if (event.altKey && event.key === 'ArrowLeft' && !event.ctrlKey && !event.shiftKey) {
        event.preventDefault();
        if (finding) return setFinding(false);
        if (route.kind === 'settings') return setRoute({ kind: 'chat', runId: state.selectedRunId });
        while (backStack.current.length) {
          const prev = backStack.current.pop()!;
          if (state.runs.some(r => r.runId === prev.id)) return navigate(prev.id, prev.seq, false);
        }
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [dedicatedHud, embedMode, browserHudMode, finding, route.kind, state.selectedRunId, state.runs, navigate, newSessionOpen]);
  const handleSelectRun = useCallback((runId: string) => navigate(runId), [navigate]);

  const handleOpenNewSession = useCallback((projectId?: string) => {
    setNewSessionProjectId(projectId);
    setNewSessionOpen(true);
  }, []);

  const handleEnterHudMode = useCallback(() => {
    if (shrinkingToHud) return;
    const collapsedMetrics = getHudWindowMetrics(hudPrefs, 'collapsed');

    const finishEnter = () => {
      if (inDesktop) {
        void syncNativeHudMode({
          hud: true,
          expanded: false,
          edge: hudPrefs.edge,
          width: collapsedMetrics.width,
          height: collapsedMetrics.height,
          anchorReset: false,
        }).then(() => {
          setShrinkingToHud(false);
        });
      } else {
        setShrinkingToHud(false);
        setBrowserHudMode(true);
      }
    };

    if (reducedMotion) {
      finishEnter();
      return;
    }

    setShrinkingToHud(true);
    window.setTimeout(finishEnter, 165);
  }, [hudPrefs, inDesktop, reducedMotion, shrinkingToHud]);

  const handleExitHudMode = useCallback(() => {
    if (dedicatedHud || inDesktop) {
      void syncNativeHudMode({ hud: false, expanded: false });
    }
    setBrowserHudMode(false);
    setMainEnterSeq((n) => n + 1);
  }, [dedicatedHud, inDesktop]);

  const handleRunDemoAction = useCallback(
    async (action: DemoAction) => {
      const res = await runDemoAction(action);
      if (res?.runId && action !== 'decision') {
        setRoute({ kind: 'chat', runId: res.runId });
      }
      return res;
    },
    [runDemoAction],
  );

  const standingApprovals = state.projection?.standingApprovals ?? [];
  const activeRunId = state.activeRunDetail?.run.runId ?? null;
  const activeRunIdRef = useRef<string | null>(activeRunId);
  activeRunIdRef.current = activeRunId;
  const routeKindRef = useRef(route.kind);
  routeKindRef.current = route.kind;
  const newSessionOpenRef = useRef(newSessionOpen);
  newSessionOpenRef.current = newSessionOpen;
  const dropNonceRef = useRef(0);

  // Native Tauri desktop drag-and-drop router (main window only)
  useEffect(() => {
    if (dedicatedHud || embedMode || browserHudMode || !isDesktopDropWindow()) {
      return;
    }
    const clearHover = () => setDesktopDragOver({ active: false, count: 0 });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') clearHover();
    };
    const unsubscribe = subscribeDesktopDrag((detail) => {
      if (detail.phase === 'enter') {
        setDesktopDragOver({ active: true, count: detail.count });
        return;
      }
      if (detail.phase === 'leave') {
        clearHover();
        return;
      }
      clearHover();
      const { dropId } = detail;

      if (newSessionOpenRef.current) {
        void (async () => {
          try {
            const inspected = await inspectDroppedPaths(dropId, null);
            const dir = inspected.items.find(
              (item) =>
                item.kind === 'external_dir' || item.kind === 'workspace_dir',
            );
            if (dir) {
              dropNonceRef.current += 1;
              setDroppedFolderPath({ path: dir.fullPath, nonce: dropNonceRef.current });
            } else {
              showToast(
                '新建会话弹窗仅支持拖入项目文件夹；拖入文件请先进入会话',
                'info',
                3200,
              );
            }
          } catch (err) {
            showToast(
              err instanceof Error ? err.message : '读取拖入路径失败',
              'rose',
              3000,
            );
          } finally {
            void discardDroppedPaths(dropId);
          }
        })();
        return;
      }

      if (routeKindRef.current === 'chat' && activeRunIdRef.current) {
        setFinding(false);
        dropNonceRef.current += 1;
        setPendingDesktopDrop({
          dropId,
          runId: activeRunIdRef.current,
          nonce: dropNonceRef.current,
        });
        return;
      }

      if (routeKindRef.current === 'chat' && !activeRunIdRef.current) {
        void (async () => {
          try {
            const inspected = await inspectDroppedPaths(dropId, null);
            const dir = inspected.items.find(
              (item) =>
                item.kind === 'external_dir' || item.kind === 'workspace_dir',
            );
            if (dir) {
              setFinding(false);
              setNewSessionProjectId(undefined);
              setNewSessionOpen(true);
              dropNonceRef.current += 1;
              setDroppedFolderPath({ path: dir.fullPath, nonce: dropNonceRef.current });
            } else {
              showToast('请先选择或新建一个会话，再将文件拖入会话', 'info', 3000);
            }
          } catch (err) {
            showToast(
              err instanceof Error ? err.message : '读取拖入路径失败',
              'rose',
              3000,
            );
          } finally {
            void discardDroppedPaths(dropId);
          }
        })();
        return;
      }

      void discardDroppedPaths(dropId);
      showToast('请先返回会话界面，再将文件拖入会话', 'info', 2800);
    });

    window.addEventListener('blur', clearHover);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      unsubscribe();
      window.removeEventListener('blur', clearHover);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [dedicatedHud, embedMode, browserHudMode, showToast]);

  const activeRunFlightEvents = useMemo(() => {
    if (!activeRunId || state.flightEvents.length === 0) {
      return EMPTY_FLIGHT_EVENTS;
    }
    const filtered = state.flightEvents.filter((f) => f.runId === activeRunId);
    return filtered.length === 0 ? EMPTY_FLIGHT_EVENTS : filtered;
  }, [activeRunId, state.flightEvents]);

  const activeRunLastPulled =
    state.lastPulledEvent && state.lastPulledEvent.runId === activeRunId
      ? state.lastPulledEvent
      : null;

  const handleOpenSettings = useCallback(() => {
    setRoute({ kind: 'settings' });
  }, []);

  const handleOpenWorkflowSettings = useCallback(() => {
    setRoute({ kind: 'settings', tab: 'workflows' });
  }, []);

  const handleCloseNewSession = useCallback(() => {
    setNewSessionOpen(false);
  }, []);

  const handleShowToast = useCallback(
    (msg: string, tone?: WhiteboardToast['tone']) => {
      showToast(msg, tone);
    },
    [showToast],
  );

  const handleStartRunDialog = useCallback(
    async (input: BoardStartRunRequest) => {
      const res = await startRun(input);
      if (res.ok) {
        setRoute({ kind: 'chat', runId: res.run.runId });
      }
      return res;
    },
    [startRun],
  );

  const handleEmbedPauseRun = useCallback(
    (runId: string) => updateRun(runId, { status: 'paused' }),
    [updateRun],
  );

  const handleEmbedAnswerDecision = useCallback(
    (
      runId: string,
      seq: number,
      optionIds: string[],
      freeformText?: string,
    ) => answerDecision(runId, seq, optionIds, 'embed', freeformText),
    [answerDecision],
  );

  const handleHudAnswerDecision = useCallback(
    (
      runId: string,
      seq: number,
      optionIds: string[],
      freeformText?: string,
    ) => answerDecision(runId, seq, optionIds, 'hud', freeformText),
    [answerDecision],
  );

  const handleChatStopRun = useCallback(() => {
    const id = activeRunIdRef.current;
    if (id) return updateRun(id, { status: 'paused' });
  }, [updateRun]);

  const handleChatResumeRun = useCallback(() => {
    const id = activeRunIdRef.current;
    if (id) return updateRun(id, { status: 'running' });
  }, [updateRun]);

  const handleChatRecoverRun = useCallback(() => {
    const id = activeRunIdRef.current;
    if (id) return recoverRun(id);
  }, [recoverRun]);

  const handleChatPostMessage = useCallback(
    (input: Omit<BoardPostRequest, 'runId'>) => {
      const id = activeRunIdRef.current;
      return id ? postMessage(id, input) : Promise.resolve(null);
    },
    [postMessage],
  );

  const handleChatEditPost = useCallback(
    (seq: number, text: string) => {
      const id = activeRunIdRef.current;
      return id ? editPost(id, seq, text) : Promise.resolve(null);
    },
    [editPost],
  );

  const handleChatRetractPost = useCallback(
    (seq: number) => {
      const id = activeRunIdRef.current;
      return id ? retractPost(id, seq) : Promise.resolve(null);
    },
    [retractPost],
  );

  const handleChatUndoRetract = useCallback(
    (seq: number) => {
      const id = activeRunIdRef.current;
      return id ? undoRetract(id, seq) : Promise.resolve(null);
    },
    [undoRetract],
  );

  const handleChatPullBoard = useCallback(
    (roleId: string) => {
      const id = activeRunIdRef.current;
      return id ? pullBoard(id, roleId) : Promise.resolve(null);
    },
    [pullBoard],
  );

  const handleChatAnswerDecision = useCallback(
    (seq: number, optionIds: string[], freeformText?: string) => {
      const id = activeRunIdRef.current;
      return id
        ? answerDecision(id, seq, optionIds, 'hub', freeformText)
        : Promise.resolve(null);
    },
    [answerDecision],
  );

  const handleChatRetryMember = useCallback(
    (roleId: string) => {
      const id = activeRunIdRef.current;
      if (id) return retryMember(id, roleId);
    },
    [retryMember],
  );

  const showHudView = dedicatedHud || browserHudMode;

  return (
    <BoardTransportProvider value={embedInit.transport}>
      <MotionConfig reducedMotion={reducedMotion ? 'always' : 'user'}>
        <div
          data-theme={theme}
          data-reduced-motion={reducedMotion ? 'true' : 'false'}
          className="h-screen w-screen overflow-hidden"
          style={{
            backgroundColor: dedicatedHud
              ? 'transparent'
              : 'var(--md-sys-color-surface)',
            color: 'var(--md-sys-color-on-surface)',
          }}
        >
          {embedMode ? (
            <EmbeddedBoardView
              hasOlder={hasOlder} onRequestHistory={requestHistory} onEditPlan={editPlan}
              transport={embedInit.transport}
              loading={state.loading}
              error={state.error}
              connectionState={state.connectionState}
              isReconnectCatchup={state.isReconnectCatchup}
              embedBinding={state.embedBinding}
              pinned={embedInit.pinned}
              runs={embedInit.pinned ? [] : state.runs}
              activeRunDetail={embedInit.pinned && state.activeRunDetail?.run.runId !== embedInit.initialRunId
                ? null : state.activeRunDetail}
              roles={state.roles}
              providers={state.providers}
              userAvatarUrl={userAvatarUrl}
              flightEvents={activeRunFlightEvents}
              liveActivities={
                activeRunId ? state.liveActivitiesByRun[activeRunId] : undefined
              }
              theme={theme}
              reducedMotion={reducedMotion}
              onRefresh={refreshAll}
              onSelectRun={selectRun}
              onPauseRun={handleEmbedPauseRun}
              onRecoverRun={recoverRun}
              onRetryMember={retryMember}
              onAnswerDecision={handleEmbedAnswerDecision}
              onPostNote={postMessage}
            />
          ) : showHudView ? (
          <HudModeView
            providers={state.providers}
            roles={state.roles}
            runs={state.runs}
            standingApprovals={standingApprovals}
            lastDecisionRequested={state.lastDecisionRequested}
            hudPrefs={hudPrefs}
            onHudPrefsChange={handleHudPrefsChange}
            theme={theme}
            reducedMotion={reducedMotion}
            onExitHudMode={handleExitHudMode}
            onOpenSession={handleSelectRun}
            onAnswerDecision={handleHudAnswerDecision}
          />
        ) : (
          <motion.div
            key={mainEnterSeq}
            data-workspace-style={workspaceStyle}
            initial={
              reducedMotion || mainEnterSeq === 0
                ? false
                : { opacity: 0, scale: 0.97 }
            }
            animate={
              shrinkingToHud
                ? { opacity: 0.15, scale: 0.96 }
                : { opacity: 1, scale: 1 }
            }
            transition={{
              duration: reducedMotion ? 0 : shrinkingToHud ? 0.16 : 0.2,
              ease: [0.2, 0.9, 0.2, 1],
            }}
            className="flex h-full w-full overflow-hidden"
          >
            <WorkspaceStyleContext.Provider value={workspaceStyle}>
            {/* Left M3 Navigation Drawer (Projects + Nested Sessions + HUD & 设置) */}
            {finding && <QuickFind runs={state.runs} detail={state.activeRunDetail} requestHistory={requestHistory}
              hasOlder={hasOlder} select={navigate} close={() => setFinding(false)} />}
            {(!focused || route.kind !== 'chat') && (folded ? <button type="button" onClick={toggleProjects}
              aria-label="展开项目栏" title="展开项目栏" className="m3-interactive my-2 ml-1 self-start rounded-full p-2"><PanelLeftOpen size={16} /></button> :
            <Sidebar
              onToggleProjects={toggleProjects}
              onFind={() => setFinding(true)}
              route={route}
              offeredProjects={state.offeredProjects}
              runs={state.runs}
              pendingDecisionCount={standingApprovals.length}
              reducedMotion={reducedMotion}
              onSelectRun={handleSelectRun}
              onOpenNewSession={handleOpenNewSession}
              onEnterHudMode={handleEnterHudMode}
              onOpenSettings={handleOpenSettings}
              onUpdateRun={updateRun}
              onDeleteRun={deleteRun}
              onUpdateWorkspace={updateWorkspace}
              onDeleteWorkspace={deleteWorkspace}
              onCopyText={handleCopyText}
            />)}

            {/* Right Main Surface: GroupChatPane OR SettingsView */}
            <main className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
              {state.error && (
                <div
                  className="flex shrink-0 items-center justify-between px-4 py-2 text-[12.5px]"
                  style={{
                    backgroundColor: 'var(--md-sys-color-error-container)',
                    color: 'var(--md-sys-color-on-error-container)',
                  }}
                >
                  <span className="flex items-center gap-2">
                    <AlertTriangle size={14} />
                    <span>连接失败：{state.error}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => void refreshAll()}
                    className="font-medium underline"
                  >
                    重试
                  </button>
                </div>
              )}

              {route.kind === 'settings' ? (
                <SettingsView
                  initialTab={route.tab}
                  workflows={state.workflows}
                  roles={state.roles}
                  providers={state.providers}
                  standaloneSessions={state.standaloneSessions}
                  dbPath={state.serverInfo?.dbPath}
                  theme={theme}
                  reducedMotion={reducedMotion}
                  hudPrefs={hudPrefs}
                  userAvatarUrl={userAvatarUrl}
                  onThemeChange={setTheme}
                  workspaceStyle={workspaceStyle}
                  onWorkspaceStyleChange={changeWorkspaceStyle}
                  onReducedMotionChange={setReducedMotion}
                  onHudPrefsChange={handleHudPrefsChange}
                  onUserAvatarChange={handleUserAvatarChange}
                  onUpdateRole={updateRole}
                  onCreateRole={createRole}
                  onDeleteRole={deleteRole}
                  onCreateWorkflow={createWorkflow}
                  onUpdateWorkflow={updateWorkflow}
                  onDeleteWorkflow={deleteWorkflow}
                  onResetWorkflow={resetWorkflow}
                  onRefreshModels={refreshModels}
                  onRefreshUsage={refreshUsage}
                  onShowToast={handleShowToast}
                />
              ) : state.loading && !state.activeRunDetail ? (
                <ViewLoading />
              ) : state.activeRunDetail ? (
                <GroupChatPane
                  hasOlder={hasOlder} onLoadOlder={loadOlder} loadingOlder={loadingOlder}
                  onLoadSeq={loadSeq} onRequestHistory={requestHistory}
                  focusMode={focused} onToggleFocus={() => setFocused(value => !value)}
                  jumpTarget={jump?.id === activeRunId ? jump : null}
                  optimizeVisibleRows={safeStorage.getItem('whiteboard.history.virtual') !== 'off'}
                  desktopDragOver={newSessionOpen ? null : desktopDragOver}
                  pendingDesktopDrop={
                    pendingDesktopDrop?.runId === activeRunId
                      ? pendingDesktopDrop
                      : null
                  }
                  onEditPlan={editPlan}
                  onExportMarkdown={(seq, open) => exportMarkdown(state.activeRunDetail?.posts.find(p => p.seq === seq), open)}
                  runDetail={state.activeRunDetail}
                  roles={state.roles}
                  providers={state.providers}
                  theme={theme}
                  reducedMotion={reducedMotion}
                  userAvatarUrl={userAvatarUrl}
                  flightEvents={activeRunFlightEvents}
                  liveActivities={
                    activeRunId
                      ? state.liveActivitiesByRun[activeRunId]
                      : undefined
                  }
                  isReconnecting={
                    Boolean(state.isReconnectCatchup) ||
                    state.connectionState === 'reconnecting' ||
                    state.connectionState === 'offline'
                  }
                  lastPulledEvent={activeRunLastPulled}
                  retractedUndoMap={state.retractedUndoMap}
                  busyDemoAction={state.busyDemoAction}
                  onStopRun={handleChatStopRun}
                  onResumeRun={handleChatResumeRun}
                  onRecoverRun={handleChatRecoverRun}
                  onPostMessage={handleChatPostMessage}
                  onEditPost={handleChatEditPost}
                  onRetractPost={handleChatRetractPost}
                  onUndoRetract={handleChatUndoRetract}
                  onPullBoard={handleChatPullBoard}
                  onAnswerDecision={handleChatAnswerDecision}
                  onRetryMember={handleChatRetryMember}
                  onRunDemoAction={handleRunDemoAction}
                />
              ) : (
                <div className="relative flex flex-1 flex-col items-center justify-center p-8 text-center">
                  {desktopDragOver.active && !newSessionOpen && (
                    <div
                      aria-hidden="true"
                      className="pointer-events-none absolute inset-4 z-30 flex flex-col items-center justify-center gap-2 rounded-[24px] p-6"
                      style={{
                        backgroundColor: 'var(--md-sys-color-primary-container)',
                        color: 'var(--md-sys-color-on-primary-container)',
                        border: '2px dashed var(--md-sys-color-primary)',
                        opacity: 0.96,
                      }}
                    >
                      <Upload size={22} />
                      <div className="text-[15px] font-medium">
                        松开项目文件夹即可新建会话
                      </div>
                      <p className="text-[12.5px] opacity-85">
                        如需添加文件附件，请先选择或新建一个会话
                      </p>
                    </div>
                  )}
                  <p
                    className="text-[14px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    选择左侧会话，或新建一个群聊
                  </p>
                  <button
                    type="button"
                    onClick={() => handleOpenNewSession()}
                    className="m3-interactive mt-4 inline-flex h-10 items-center gap-1.5 px-5 text-[13.5px] font-medium"
                    style={{
                      borderRadius: '20px',
                      backgroundColor: 'var(--md-sys-color-primary)',
                      color: 'var(--md-sys-color-on-primary)',
                    }}
                  >
                    <Plus size={15} />
                    <span>新建</span>
                  </button>
                </div>
              )}
            </main>

            <NewSessionDialog
              open={newSessionOpen}
              initialProjectId={newSessionProjectId}
              offeredProjects={state.offeredProjects}
              workflows={state.workflows}
              roles={state.roles}
              providers={state.providers}
              theme={theme}
              reducedMotion={reducedMotion}
              desktopDragOver={newSessionOpen ? desktopDragOver : null}
              droppedFolderPath={droppedFolderPath}
              onClose={handleCloseNewSession}
              onOpenWorkflowSettings={handleOpenWorkflowSettings}
              onStartRun={handleStartRunDialog}
            />
            </WorkspaceStyleContext.Provider>
          </motion.div>
        )}

        {/* Quiet M3 Snackbar */}
        <AnimatePresence>
          {state.toast && !showHudView && (
            <motion.div
              key={state.toast.id}
              initial={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
              transition={{
                duration: reducedMotion ? 0 : 0.18,
                ease: [0.31, 0.94, 0.34, 1],
              }}
              className="fixed bottom-5 right-5 z-50 flex max-w-sm items-center gap-3 px-4 py-2.5 text-[13px]"
              style={{
                borderRadius: '12px',
                backgroundColor: 'var(--md-sys-color-inverse-surface)',
                color: 'var(--md-sys-color-inverse-on-surface)',
                boxShadow: 'var(--md-sys-elevation-level2)',
              }}
              role="status"
            >
              <span>{state.toast.message}</span>
              <button
                type="button"
                onClick={dismissToast}
                className="opacity-70 hover:opacity-100"
                aria-label="关闭"
              >
                <X size={14} />
              </button>
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    </MotionConfig>
  </BoardTransportProvider>
  );
}

export default App;
