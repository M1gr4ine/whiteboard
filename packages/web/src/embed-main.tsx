import { StrictMode, useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { X } from 'lucide-react';
import './styles/index.css';
import {
  REDUCED_MOTION_STORAGE_KEY,
  THEME_STORAGE_KEY,
} from './api/hudPrefs';
import { safeStorage } from './api/safeStorage';
import {
  BoardTransportProvider,
  createEmbedTransport,
} from './api/transport';
import { useWhiteboard } from './api/useWhiteboard';
import { EmbeddedBoardView } from './components/embed/EmbeddedBoardView';

type ThemeMode = 'dark' | 'light';

function resolveInitialEmbedTheme(): ThemeMode {
  const saved = safeStorage.getItem(THEME_STORAGE_KEY);
  if (saved === 'light' || saved === 'dark') return saved;
  if (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-color-scheme: light)').matches
  ) {
    return 'light';
  }
  return 'dark';
}

function resolveInitialReducedMotion(): boolean {
  if (safeStorage.getItem(REDUCED_MOTION_STORAGE_KEY) === 'true') return true;
  if (
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  ) {
    return true;
  }
  return false;
}

export function EmbedRootApp() {
  const transport = useMemo(() => createEmbedTransport(), []);
  const initialRunId = useMemo(() => {
    if (typeof window === 'undefined') return null;
    const raw = new URLSearchParams(window.location.search).get('runId');
    return raw && raw.trim() ? raw.trim() : null;
  }, []);
  const disableAutoSelect = useMemo(() => {
    if (typeof window === 'undefined') return true;
    const params = new URLSearchParams(window.location.search);
    return params.get('unbound') === '1' || transport.mode === 'mcp-app';
  }, [transport.mode]);

  const [theme, setTheme] = useState<ThemeMode>(resolveInitialEmbedTheme);
  const [reducedMotion] = useState<boolean>(resolveInitialReducedMotion);

  const {
    state,
    refreshAll,
    hasOlder, requestHistory, editPlan,
    selectRun,
    postMessage,
    answerDecision,
    updateRun,
    retryMember,
    recoverRun,
    dismissToast,
  } = useWhiteboard({
    transport,
    initialRunId,
    disableAutoSelectRun: disableAutoSelect,
  });

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
    root.dataset.theme = theme;
    root.style.setProperty('color-scheme', theme);
  }, [theme]);

  useEffect(() => {
    if (!transport.subscribeTheme) return;
    return transport.subscribeTheme((hostTheme) => {
      setTheme(hostTheme);
    });
  }, [transport]);

  useEffect(() => {
    return () => {
      transport.dispose?.();
    };
  }, [transport]);

  return (
    <BoardTransportProvider value={transport}>
      <MotionConfig reducedMotion={reducedMotion ? 'always' : 'user'}>
        <div
          data-theme={theme}
          data-reduced-motion={reducedMotion ? 'true' : 'false'}
          className="h-screen w-screen overflow-hidden"
          style={{
            backgroundColor: 'var(--md-sys-color-surface)',
            color: 'var(--md-sys-color-on-surface)',
          }}
        >
          <EmbeddedBoardView
              hasOlder={hasOlder} onRequestHistory={requestHistory} onEditPlan={editPlan}
            transport={transport}
            loading={state.loading}
            error={state.error}
            connectionState={state.connectionState}
            isReconnectCatchup={state.isReconnectCatchup}
            embedBinding={state.embedBinding}
            runs={state.runs}
            activeRunDetail={state.activeRunDetail}
            roles={state.roles}
            providers={state.providers}
            flightEvents={state.flightEvents}
            liveActivities={
              state.activeRunDetail
                ? state.liveActivitiesByRun[state.activeRunDetail.run.runId]
                : undefined
            }
            theme={theme}
            reducedMotion={reducedMotion}
            onRefresh={refreshAll}
            onSelectRun={selectRun}
            onPauseRun={(runId) => updateRun(runId, { status: 'paused' })}
            onRecoverRun={recoverRun}
            onRetryMember={retryMember}
            onAnswerDecision={(runId, seq, optionIds, freeformText) =>
              answerDecision(runId, seq, optionIds, 'embed', freeformText)
            }
            onPostNote={postMessage}
          />

          <AnimatePresence>
            {state.toast && (
              <motion.div
                key={state.toast.id}
                initial={
                  reducedMotion ? { opacity: 0 } : { opacity: 0, y: 10 }
                }
                animate={{ opacity: 1, y: 0 }}
                exit={reducedMotion ? { opacity: 0 } : { opacity: 0, y: 6 }}
                transition={{
                  duration: reducedMotion ? 0 : 0.18,
                  ease: [0.31, 0.94, 0.34, 1],
                }}
                className="fixed bottom-12 right-3.5 z-50 flex max-w-[90vw] items-center gap-2.5 px-3.5 py-2 text-[12px]"
                style={{
                  borderRadius: '10px',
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
                  aria-label="关闭提示"
                >
                  <X size={13} />
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </MotionConfig>
    </BoardTransportProvider>
  );
}

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

createRoot(rootEl).render(
  <StrictMode>
    <EmbedRootApp />
  </StrictMode>,
);
