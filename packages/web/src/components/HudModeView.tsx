import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react';
import type {
  AnswerCardResponse,
  ClientKind,
  ProviderCapability,
  RoleProfile,
  RunSummaryCard,
  StandingApprovalCard,
} from '@whiteboard/protocol';
import {
  AgentBotAvatar,
  UsageRing,
  markTrack,
  simpleRingSpec,
  type AgentBotActivity,
} from '../hud-bots';
import {
  formatCurrencyBalance,
  getClientMeta,
  parseRoleInstance,
} from '../api/format';
import {
  getHudWindowMetrics,
  type HudEdge,
  type HudPanelMode,
  type HudPrefs,
} from '../api/hudPrefs';
import {
  isDedicatedHudWindow,
  isTauriDesktop,
  startNativeWindowDrag,
  syncNativeHudMode,
} from '../api/tauriHud';
import type { DecisionRequestedDeltaEvent } from '../api/useWhiteboard';
import { HudDecisionCard } from './HudDecisionCard';
import { HudAgentHoverCard } from './HudAgentHoverCard';

export interface HudModeViewProps {
  providers: ProviderCapability[];
  roles: RoleProfile[];
  runs: RunSummaryCard[];
  standingApprovals: StandingApprovalCard[];
  lastDecisionRequested: DecisionRequestedDeltaEvent | null;
  hudPrefs: HudPrefs;
  onHudPrefsChange: (next: HudPrefs) => void;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onExitHudMode: () => void;
  onOpenSession: (runId: string) => void;
  onAnswerDecision: (
    runId: string,
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<AnswerCardResponse | null>;
}

const CORE_HUD_CLIENTS: ClientKind[] = [
  'claude',
  'codex',
  'antigravity',
  'deepseek',
];

export function HudModeView({
  providers,
  roles,
  runs,
  standingApprovals,
  lastDecisionRequested,
  hudPrefs,
  onHudPrefsChange,
  theme,
  reducedMotion,
  onExitHudMode,
  onOpenSession,
  onAnswerDecision,
}: HudModeViewProps) {
  const dedicatedHud = isDedicatedHudWindow();
  const inDesktop = isTauriDesktop();
  const isLight = theme === 'light';
  const ringTrack = markTrack(isLight);

  const [decisionOpen, setDecisionOpen] = useState(
    !dedicatedHud && standingApprovals.length > 0,
  );
  const [hoveredClient, setHoveredClient] = useState<ClientKind | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [exiting, setExiting] = useState(false);
  const [enterSeq, setEnterSeq] = useState(0);
  const [dragEndSeq, setDragEndSeq] = useState(0);

  const lastLiveDecisionKeyRef = useRef<string | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const enterTimerRef = useRef<number | null>(null);
  const leaveTimerRef = useRef<number | null>(null);
  const suppressClickTimerRef = useRef<number | null>(null);
  const prevPrefsKeyRef = useRef<string>(`${hudPrefs.edge}:${hudPrefs.scale}`);
  const preserveAxisOnceRef = useRef<boolean>(false);
  const suppressClickRef = useRef<boolean>(false);
  const isDraggingRef = useRef<boolean>(false);
  const hudPrefsRef = useRef<HudPrefs>(hudPrefs);
  hudPrefsRef.current = hudPrefs;

  // Prevent a pre-warmed hidden native "hud" window from calling set_hud_mode(hud: true) on startup
  const hudWindowActiveRef = useRef<boolean>(!dedicatedHud);

  // Replay smooth entrance transition whenever the pre-warmed native "hud" window is shown
  useEffect(() => {
    const onHudEnter = () => {
      hudWindowActiveRef.current = true;
      isDraggingRef.current = false;
      suppressClickRef.current = false;
      setExiting(false);
      setHoveredClient(null);
      setEnterSeq((n) => n + 1);
    };
    const onHudDragEnded = () => {
      isDraggingRef.current = false;
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
      suppressClickTimerRef.current = window.setTimeout(() => {
        suppressClickTimerRef.current = null;
        suppressClickRef.current = false;
      }, 140);
      preserveAxisOnceRef.current = true;
      setDragEndSeq((n) => n + 1);
    };
    window.addEventListener('whiteboard-hud-enter', onHudEnter);
    window.addEventListener('whiteboard-hud-drag-ended', onHudDragEnded);
    return () => {
      window.removeEventListener('whiteboard-hud-enter', onHudEnter);
      window.removeEventListener('whiteboard-hud-drag-ended', onHudDragEnded);
    };
  }, []);

  // Auto-switch between vertical (left/right) and horizontal (top/bottom) when dragged near screen edges
  useEffect(() => {
    const onEdgeChanged = (evt: Event) => {
      const detail = (
        evt as CustomEvent<{ edge?: unknown; preserveAxis?: boolean }>
      ).detail;
      const edge = detail?.edge;
      if (
        edge !== 'top' &&
        edge !== 'bottom' &&
        edge !== 'left' &&
        edge !== 'right'
      ) {
        return;
      }
      const nextEdge: HudEdge = edge;
      const current = hudPrefsRef.current;
      if (current.edge === nextEdge) return;
      preserveAxisOnceRef.current = detail?.preserveAxis !== false;
      onHudPrefsChange({ ...current, edge: nextEdge });
    };
    window.addEventListener('whiteboard-hud-edge-changed', onEdgeChanged);
    return () => {
      window.removeEventListener('whiteboard-hud-edge-changed', onEdgeChanged);
    };
  }, [onHudPrefsChange]);

  // Force true transparency on html/body/#root in dedicated Tauri "hud" window
  useEffect(() => {
    if (!dedicatedHud) return;
    document.documentElement.classList.add('wb-hud-transparent');
    return () => {
      document.documentElement.classList.remove('wb-hud-transparent');
    };
  }, [dedicatedHud]);

  // Clear pending timers on unmount
  useEffect(() => {
    return () => {
      if (resizeTimerRef.current !== null) window.clearTimeout(resizeTimerRef.current);
      if (enterTimerRef.current !== null) window.clearTimeout(enterTimerRef.current);
      if (leaveTimerRef.current !== null) window.clearTimeout(leaveTimerRef.current);
      if (suppressClickTimerRef.current !== null) {
        window.clearTimeout(suppressClickTimerRef.current);
      }
    };
  }, []);

  const hasDecisions = standingApprovals.length > 0;
  const isDecisionExpanded = decisionOpen && hasDecisions;
  const isHoverExpanded = !isDecisionExpanded && hoveredClient !== null;
  const panelMode: HudPanelMode = isDecisionExpanded
    ? 'decision'
    : isHoverExpanded
      ? 'hover'
      : 'collapsed';
  const isExpanded = panelMode !== 'collapsed';

  const metrics = useMemo(
    () => getHudWindowMetrics(hudPrefs, panelMode),
    [hudPrefs, panelMode],
  );
  const ringSpec = useMemo(
    () => simpleRingSpec(metrics.ringSize, metrics.ringStroke),
    [metrics.ringSize, metrics.ringStroke],
  );

  // Auto-open decision card when a live DecisionRequested arrives
  useEffect(() => {
    if (!lastDecisionRequested) return;
    const key = `${lastDecisionRequested.decision.decisionId}:${lastDecisionRequested.globalRevision}:${lastDecisionRequested.timestampMs}`;
    if (key === lastLiveDecisionKeyRef.current) return;
    const idx = standingApprovals.findIndex(
      (a) => a.id === lastDecisionRequested.decision.decisionId,
    );
    if (idx >= 0) {
      lastLiveDecisionKeyRef.current = key;
      setHoveredClient(null);
      setActiveIndex(idx);
      setDecisionOpen(true);
    }
  }, [lastDecisionRequested, standingApprovals]);

  // Collapse decision card cleanly when last decision resolves
  useEffect(() => {
    if (standingApprovals.length === 0) {
      setDecisionOpen(false);
    }
  }, [standingApprovals.length]);

  // Sync native Tauri transparent "hud" window geometry & edge anchoring (only while HUD is active)
  useEffect(() => {
    if (!inDesktop || !hudWindowActiveRef.current || isDraggingRef.current) return;
    if (resizeTimerRef.current !== null) {
      window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = null;
    }

    const prefsKey = `${hudPrefs.edge}:${hudPrefs.scale}`;
    const prefsChanged = prefsKey !== prevPrefsKeyRef.current;
    prevPrefsKeyRef.current = prefsKey;

    const preserveAxis = preserveAxisOnceRef.current;
    preserveAxisOnceRef.current = false;
    const anchorReset = prefsChanged && !preserveAxis;

    if (isExpanded || prefsChanged) {
      void syncNativeHudMode({
        hud: true,
        expanded: isExpanded,
        edge: hudPrefs.edge,
        width: metrics.width,
        height: metrics.height,
        anchorReset,
        preserveAxis,
      });
    } else {
      // Wait for 260ms CSS collapse animation before shrinking native window -> zero clipping!
      const delayMs = reducedMotion || preserveAxis ? 0 : 275;
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        if (isDraggingRef.current) return;
        void syncNativeHudMode({
          hud: true,
          expanded: false,
          edge: hudPrefs.edge,
          width: metrics.width,
          height: metrics.height,
          anchorReset: false,
          preserveAxis: true,
        });
      }, delayMs);
    }
  }, [
    inDesktop,
    isExpanded,
    hudPrefs.edge,
    hudPrefs.scale,
    metrics.width,
    metrics.height,
    reducedMotion,
    dragEndSeq,
  ]);

  const cancelHoverTimers = useCallback(() => {
    if (enterTimerRef.current !== null) {
      window.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  const handleAgentMouseEnter = useCallback(
    (client: ClientKind) => {
      if (isDraggingRef.current) return;
      if (leaveTimerRef.current !== null) {
        window.clearTimeout(leaveTimerRef.current);
        leaveTimerRef.current = null;
      }
      if (isDecisionExpanded) return;
      if (hoveredClient === client) return;
      if (hoveredClient !== null) {
        // Switching between agents while already expanded -> instant crisp switch
        setHoveredClient(client);
        return;
      }
      if (enterTimerRef.current !== null) {
        window.clearTimeout(enterTimerRef.current);
      }
      enterTimerRef.current = window.setTimeout(() => {
        enterTimerRef.current = null;
        if (isDraggingRef.current) return;
        setHoveredClient(client);
      }, 120);
    },
    [hoveredClient, isDecisionExpanded],
  );

  const handleSurfaceMouseEnter = useCallback(() => {
    if (isDraggingRef.current) return;
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
      leaveTimerRef.current = null;
    }
  }, []);

  const handleSurfaceMouseLeave = useCallback(() => {
    if (isDraggingRef.current) return;
    if (enterTimerRef.current !== null) {
      window.clearTimeout(enterTimerRef.current);
      enterTimerRef.current = null;
    }
    if (!hoveredClient) return;
    if (leaveTimerRef.current !== null) {
      window.clearTimeout(leaveTimerRef.current);
    }
    leaveTimerRef.current = window.setTimeout(() => {
      leaveTimerRef.current = null;
      if (isDraggingRef.current) return;
      setHoveredClient(null);
    }, 180);
  }, [hoveredClient]);

  const handleExitWithMotion = useCallback(() => {
    if (exiting) return;
    hudWindowActiveRef.current = false;
    if (resizeTimerRef.current !== null) {
      window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = null;
    }
    if (reducedMotion) {
      onExitHudMode();
      return;
    }
    setExiting(true);
    window.setTimeout(() => {
      onExitHudMode();
    }, 160);
  }, [exiting, onExitHudMode, reducedMotion]);

  // Escape key exits HUD Mode cleanly back to full Whiteboard window (when not typing in an input)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      const activeTag = (document.activeElement as HTMLElement | null)?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;
      e.preventDefault();
      handleExitWithMotion();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleExitWithMotion]);

  // Whole-capsule 5px-threshold drag (works right on top of agent rings!) + double-click expand
  const handleCapsulePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select')) return;
      const isDecisionPill = Boolean(
        target?.closest('[data-testid="hud-expand-toggle"]'),
      );

      if (e.detail >= 2 && !isDecisionPill) {
        e.preventDefault();
        cancelHoverTimers();
        handleExitWithMotion();
        return;
      }

      if (!inDesktop) return;
      const startX = e.clientX;
      const startY = e.clientY;
      let started = false;

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        window.removeEventListener('pointercancel', onUp, true);
      };

      const onMove = (ev: PointerEvent) => {
        if (started) return;
        const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
        if (dist >= 5) {
          started = true;
          isDraggingRef.current = true;
          suppressClickRef.current = true;
          if (suppressClickTimerRef.current !== null) {
            window.clearTimeout(suppressClickTimerRef.current);
            suppressClickTimerRef.current = null;
          }
          if (resizeTimerRef.current !== null) {
            window.clearTimeout(resizeTimerRef.current);
            resizeTimerRef.current = null;
          }
          cancelHoverTimers();
          setHoveredClient(null);
          cleanup();
          void startNativeWindowDrag().then((dragStarted) => {
            if (!dragStarted && isDraggingRef.current) {
              isDraggingRef.current = false;
              suppressClickRef.current = false;
              preserveAxisOnceRef.current = true;
              setDragEndSeq((n) => n + 1);
            }
          });
        }
      };

      const onUp = () => {
        cleanup();
      };

      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      window.addEventListener('pointercancel', onUp, true);
    },
    [cancelHoverTimers, handleExitWithMotion, inDesktop],
  );

  const handleCapsuleDoubleClick = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          '[data-testid="hud-expand-toggle"], input, textarea, select',
        )
      ) {
        return;
      }
      cancelHoverTimers();
      handleExitWithMotion();
    },
    [cancelHoverTimers, handleExitWithMotion],
  );

  // Determine live activity per client
  const clientActivities = useMemo(() => {
    const waitingClients = new Set<ClientKind>(
      standingApprovals.map((a) => a.authorClient),
    );
    const activeRoleIds = new Set<string>();
    for (const r of runs) {
      if (r.status === 'running') {
        for (const rid of r.activeRoleIds) {
          activeRoleIds.add(rid);
          activeRoleIds.add(parseRoleInstance(rid, roles).baseRoleId);
        }
      }
    }
    const workingClients = new Set<ClientKind>();
    for (const role of roles) {
      if (activeRoleIds.has(role.roleId)) {
        workingClients.add(role.client);
      }
    }

    return (client: ClientKind): AgentBotActivity => {
      if (waitingClients.has(client)) return 'waiting';
      if (workingClients.has(client)) return 'working';
      return 'idle';
    };
  }, [roles, runs, standingApprovals]);

  const hudProviders = useMemo(() => {
    const picked: ProviderCapability[] = [];
    for (const c of CORE_HUD_CLIENTS) {
      const found = providers.find((p) => p.client === c);
      if (found) picked.push(found);
    }
    return picked.length > 0 ? picked : providers.slice(0, 4);
  }, [providers]);

  const hoveredProvider = useMemo(
    () =>
      hoveredClient
        ? hudProviders.find((p) => p.client === hoveredClient) ?? null
        : null,
    [hoveredClient, hudProviders],
  );

  const safeIndex = Math.min(
    activeIndex,
    Math.max(0, standingApprovals.length - 1),
  );
  const currentApproval = standingApprovals[safeIndex] ?? null;

  const toggleDecision = () => {
    cancelHoverTimers();
    setHoveredClient(null);
    setDecisionOpen((v) => !v);
  };

  const panelBody = isDecisionExpanded && currentApproval ? (
    <HudDecisionCard
      approval={currentApproval}
      totalCount={standingApprovals.length}
      activeIndex={safeIndex}
      roles={roles}
      theme={theme}
      reducedMotion={reducedMotion}
      onPrev={() =>
        setActiveIndex(
          (i) => (i - 1 + standingApprovals.length) % standingApprovals.length,
        )
      }
      onNext={() =>
        setActiveIndex((i) => (i + 1) % standingApprovals.length)
      }
      onOpenSession={(runId) => {
        onExitHudMode();
        onOpenSession(runId);
      }}
      onAnswerDecision={onAnswerDecision}
    />
  ) : hoveredProvider ? (
    <HudAgentHoverCard
      provider={hoveredProvider}
      activity={clientActivities(hoveredProvider.client)}
      roles={roles}
      runs={runs}
      standingApprovals={standingApprovals}
      theme={theme}
      reducedMotion={reducedMotion}
    />
  ) : null;

  const borderRadiusPx = `${Math.round(22 * metrics.factor)}px`;
  const innerAvatarMask = Math.round(metrics.ringSize - metrics.ringStroke * 2 - 2);

  // Horizontal Capsule Bar (edge: 'top' | 'bottom')
  const horizontalBar = (
    <div
      data-testid="hud-capsule-bar"
      onPointerDown={handleCapsulePointerDown}
      onDoubleClick={handleCapsuleDoubleClick}
      className={`flex shrink-0 cursor-grab items-center gap-2 px-3.5 select-none active:cursor-grabbing ${
        hasDecisions ? 'justify-between' : 'justify-center'
      }`}
      style={{ height: `${metrics.capsuleHeight}px` }}
      title="拖动贴边自动切换横竖排 · 双击展开主窗口"
    >
      <div className="flex items-center gap-2.5">
        {hudProviders.map((prov) => {
          const meta = getClientMeta(prov.client);
          const hasQuota = prov.quota !== undefined;
          const left = hasQuota ? Math.max(0, Math.min(100, Math.round(prov.quota!.left))) : null;
          const used = left !== null ? Math.max(0, Math.min(100, 100 - left)) : 0;
          const billing = prov.usage?.billing?.[0];
          const badgeText =
            left !== null
              ? `${left}%`
              : billing
                ? formatCurrencyBalance(billing.amount, billing.currency)
                : '—';
          const titleSummary =
            left !== null
              ? `剩余 ${left}%`
              : billing
                ? `余额 ${formatCurrencyBalance(billing.amount, billing.currency)}`
                : prov.usage?.notice || '暂无实时配额';
          const activity = clientActivities(prov.client);
          const isHovered = hoveredClient === prov.client;
          return (
            <button
              key={prov.client}
              type="button"
              data-testid={`hud-agent-${prov.client}`}
              onMouseEnter={() => handleAgentMouseEnter(prov.client)}
              onClick={() => {
                if (suppressClickRef.current) return;
                setHoveredClient((cur) =>
                  cur === prov.client ? null : prov.client,
                );
              }}
              className="m3-interactive flex cursor-grab items-center gap-1 px-1 py-0.5 active:cursor-grabbing"
              style={{
                borderRadius: '14px',
                backgroundColor: isHovered
                  ? 'var(--md-sys-color-surface-container-high)'
                  : 'transparent',
              }}
              title={`${prov.displayName} · ${titleSummary}（拖动移动，双击展开）`}
            >
              <div
                className="relative flex shrink-0 items-center justify-center"
                style={{
                  width: `${metrics.ringSize}px`,
                  height: `${metrics.ringSize}px`,
                }}
              >
                <UsageRing
                  style="rings"
                  items={[{ percent: used, color: meta.color }]}
                  spec={ringSpec}
                  track={ringTrack}
                  reducedMotion={reducedMotion}
                />
                <div
                  className="pointer-events-none absolute flex items-center justify-center overflow-hidden rounded-full"
                  style={{
                    width: `${innerAvatarMask}px`,
                    height: `${innerAvatarMask}px`,
                  }}
                >
                  <AgentBotAvatar
                    client={prov.client}
                    size={metrics.botSize}
                    activity={activity}
                    light={isLight}
                    reducedMotion={reducedMotion || activity !== 'working'}
                  />
                </div>
              </div>
              <span
                className="wb-mono font-medium"
                style={{
                  fontSize: `${Math.round(10.5 * metrics.factor * 10) / 10}px`,
                  color: 'var(--md-sys-color-on-surface-variant)',
                }}
              >
                {badgeText}
              </span>
            </button>
          );
        })}
      </div>

      {hasDecisions && (
        <div className="flex shrink-0 items-center">
          <button
            type="button"
            data-testid="hud-expand-toggle"
            aria-expanded={isDecisionExpanded}
            onClick={() => {
              if (suppressClickRef.current) return;
              toggleDecision();
            }}
            className="m3-interactive inline-flex h-8 items-center gap-1 px-2.5 text-[11.5px] font-medium"
            style={{
              borderRadius: '16px',
              backgroundColor: 'var(--m3-status-waiting-container)',
              color: 'var(--m3-status-waiting)',
            }}
            title={isDecisionExpanded ? '收起决策卡' : '展开决策卡'}
          >
            <span
              className="h-1.5 w-1.5 rounded-full"
              style={{ backgroundColor: 'var(--m3-status-waiting)' }}
            />
            <span className="wb-tnum">{standingApprovals.length}</span>
            {hudPrefs.edge === 'bottom' ? (
              <ChevronUp
                size={13}
                style={{
                  transform: isDecisionExpanded ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: reducedMotion
                    ? undefined
                    : 'transform 200ms cubic-bezier(0.2, 0.9, 0.2, 1)',
                }}
              />
            ) : (
              <ChevronDown
                size={13}
                style={{
                  transform: isDecisionExpanded ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: reducedMotion
                    ? undefined
                    : 'transform 200ms cubic-bezier(0.2, 0.9, 0.2, 1)',
                }}
              />
            )}
          </button>
        </div>
      )}
    </div>
  );

  // Vertical Column Bar (edge: 'left' | 'right')
  const verticalBar = (
    <div
      data-testid="hud-capsule-bar"
      onPointerDown={handleCapsulePointerDown}
      onDoubleClick={handleCapsuleDoubleClick}
      className={`flex shrink-0 cursor-grab flex-col items-center py-2.5 select-none active:cursor-grabbing ${
        hasDecisions ? 'justify-between' : 'justify-center'
      }`}
      style={{
        width: `${metrics.capsuleWidth}px`,
        minHeight: `${metrics.capsuleHeight}px`,
      }}
      title="拖动贴边自动切换横竖排 · 双击展开主窗口"
    >
      <div className="flex flex-col items-center gap-2">
        {hudProviders.map((prov) => {
          const meta = getClientMeta(prov.client);
          const hasQuota = prov.quota !== undefined;
          const left = hasQuota ? Math.max(0, Math.min(100, Math.round(prov.quota!.left))) : null;
          const used = left !== null ? Math.max(0, Math.min(100, 100 - left)) : 0;
          const billing = prov.usage?.billing?.[0];
          const badgeText =
            left !== null
              ? `${left}%`
              : billing
                ? formatCurrencyBalance(billing.amount, billing.currency)
                : '—';
          const titleSummary =
            left !== null
              ? `剩余 ${left}%`
              : billing
                ? `余额 ${formatCurrencyBalance(billing.amount, billing.currency)}`
                : prov.usage?.notice || '暂无实时配额';
          const activity = clientActivities(prov.client);
          const isHovered = hoveredClient === prov.client;
          return (
            <button
              key={prov.client}
              type="button"
              data-testid={`hud-agent-${prov.client}`}
              onMouseEnter={() => handleAgentMouseEnter(prov.client)}
              onClick={() => {
                if (suppressClickRef.current) return;
                setHoveredClient((cur) =>
                  cur === prov.client ? null : prov.client,
                );
              }}
              className="m3-interactive flex cursor-grab flex-col items-center gap-0.5 px-1.5 py-1 active:cursor-grabbing"
              style={{
                borderRadius: '14px',
                backgroundColor: isHovered
                  ? 'var(--md-sys-color-surface-container-high)'
                  : 'transparent',
              }}
              title={`${prov.displayName} · ${titleSummary}（拖动移动，双击展开）`}
            >
              <div
                className="relative flex shrink-0 items-center justify-center"
                style={{
                  width: `${metrics.ringSize}px`,
                  height: `${metrics.ringSize}px`,
                }}
              >
                <UsageRing
                  style="rings"
                  items={[{ percent: used, color: meta.color }]}
                  spec={ringSpec}
                  track={ringTrack}
                  reducedMotion={reducedMotion}
                />
                <div
                  className="pointer-events-none absolute flex items-center justify-center overflow-hidden rounded-full"
                  style={{
                    width: `${innerAvatarMask}px`,
                    height: `${innerAvatarMask}px`,
                  }}
                >
                  <AgentBotAvatar
                    client={prov.client}
                    size={metrics.botSize}
                    activity={activity}
                    light={isLight}
                    reducedMotion={reducedMotion || activity !== 'working'}
                  />
                </div>
              </div>
              <span
                className="wb-mono text-[9.5px] font-medium leading-none"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {badgeText}
              </span>
            </button>
          );
        })}
      </div>

      {hasDecisions && (
        <div className="flex flex-col items-center pt-1.5">
          <button
            type="button"
            data-testid="hud-expand-toggle"
            aria-expanded={isDecisionExpanded}
            onClick={() => {
              if (suppressClickRef.current) return;
              toggleDecision();
            }}
            className="m3-interactive flex h-7 w-10 items-center justify-center gap-0.5 text-[11px] font-medium"
            style={{
              borderRadius: '14px',
              backgroundColor: 'var(--m3-status-waiting-container)',
              color: 'var(--m3-status-waiting)',
            }}
            title={isDecisionExpanded ? '收起决策卡' : '展开决策卡'}
          >
            <span className="wb-tnum">{standingApprovals.length}</span>
            {hudPrefs.edge === 'right' ? (
              <ChevronLeft
                size={12}
                style={{
                  transform: isDecisionExpanded ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: reducedMotion
                    ? undefined
                    : 'transform 200ms cubic-bezier(0.2, 0.9, 0.2, 1)',
                }}
              />
            ) : (
              <ChevronRight
                size={12}
                style={{
                  transform: isDecisionExpanded ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: reducedMotion
                    ? undefined
                    : 'transform 200ms cubic-bezier(0.2, 0.9, 0.2, 1)',
                }}
              />
            )}
          </button>
        </div>
      )}
    </div>
  );

  const hudSurface = (
    <motion.div
      key={enterSeq}
      data-testid="hud-mode-capsule"
      data-hud-edge={hudPrefs.edge}
      data-hud-scale={hudPrefs.scale}
      initial={reducedMotion ? false : { opacity: 0, scale: 0.94 }}
      animate={
        exiting
          ? { opacity: 0, scale: 0.96 }
          : { opacity: 1, scale: 1 }
      }
      transition={{
        duration: reducedMotion ? 0 : exiting ? 0.16 : 0.22,
        ease: [0.2, 0.9, 0.2, 1],
      }}
      onMouseEnter={handleSurfaceMouseEnter}
      onMouseLeave={handleSurfaceMouseLeave}
      className={`overflow-hidden border ${
        metrics.isVertical
          ? hudPrefs.edge === 'right'
            ? 'flex flex-row-reverse items-stretch'
            : 'flex flex-row items-stretch'
          : hudPrefs.edge === 'bottom'
            ? 'flex flex-col-reverse'
            : 'flex flex-col'
      }`}
      style={{
        width: metrics.isVertical ? 'auto' : `${metrics.capsuleWidth}px`,
        maxWidth: '100%',
        borderRadius: borderRadiusPx,
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        borderColor: 'var(--md-sys-color-outline-variant)',
        color: 'var(--md-sys-color-on-surface)',
        boxShadow: dedicatedHud ? 'none' : 'var(--md-sys-elevation-level3)',
      }}
    >
      {metrics.isVertical ? verticalBar : horizontalBar}

      {/* Expandable Detail / Decision Drawer */}
      {metrics.isVertical ? (
        <div
          className="m3-hud-accordion-x"
          data-open={isExpanded ? 'true' : 'false'}
          data-direction={hudPrefs.edge === 'right' ? 'left' : 'right'}
          data-testid="hud-accordion"
        >
          <div className="m3-hud-accordion-x-inner">
            <div
              className={`h-full max-h-[404px] overflow-y-auto ${
                hudPrefs.edge === 'right' ? 'border-r' : 'border-l'
              }`}
              style={{
                width: `${metrics.sidePanelWidth}px`,
                borderColor: 'var(--md-sys-color-outline-variant)',
              }}
            >
              {panelBody}
            </div>
          </div>
        </div>
      ) : (
        <div
          className="m3-hud-accordion"
          data-open={isExpanded ? 'true' : 'false'}
          data-direction={hudPrefs.edge === 'bottom' ? 'up' : 'down'}
          data-testid="hud-accordion"
        >
          <div className="m3-hud-accordion-inner">
            <div
              className={`max-h-[360px] overflow-y-auto ${
                hudPrefs.edge === 'bottom' ? 'border-b' : 'border-t'
              }`}
              style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
            >
              {panelBody}
            </div>
          </div>
        </div>
      )}
    </motion.div>
  );

  // Align cleanly inside the transparent native window (or browser viewport)
  const alignmentClasses =
    hudPrefs.edge === 'bottom'
      ? 'items-end justify-center'
      : hudPrefs.edge === 'left'
        ? 'items-center justify-start'
        : hudPrefs.edge === 'right'
          ? 'items-center justify-end'
          : 'items-start justify-center';

  return (
    <div
      className={`flex h-screen w-screen overflow-hidden ${alignmentClasses} ${
        dedicatedHud ? 'p-1' : 'p-5'
      }`}
      style={{
        backgroundColor: dedicatedHud
          ? 'transparent'
          : 'var(--md-sys-color-surface)',
      }}
      data-testid="hud-mode-view"
    >
      {hudSurface}
    </div>
  );
}
