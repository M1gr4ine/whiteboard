import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, Maximize2 } from 'lucide-react';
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
import { getClientMeta } from '../api/format';
import { isTauriDesktop, syncNativeHudMode } from '../api/tauriHud';
import type { DecisionRequestedDeltaEvent } from '../api/useWhiteboard';
import { HudDecisionCard } from './HudDecisionCard';

export interface HudModeViewProps {
  providers: ProviderCapability[];
  roles: RoleProfile[];
  runs: RunSummaryCard[];
  standingApprovals: StandingApprovalCard[];
  lastDecisionRequested: DecisionRequestedDeltaEvent | null;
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

const HUD_RING_SPEC = simpleRingSpec(34, 2.75);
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
  theme,
  reducedMotion,
  onExitHudMode,
  onOpenSession,
  onAnswerDecision,
}: HudModeViewProps) {
  const [expanded, setExpanded] = useState(standingApprovals.length > 0);
  const [activeIndex, setActiveIndex] = useState(0);

  const lastLiveDecisionKeyRef = useRef<string | null>(null);
  const resizeTimerRef = useRef<number | null>(null);
  const inDesktop = isTauriDesktop();
  const isLight = theme === 'light';
  const ringTrack = markTrack(isLight);

  const hasDecisions = standingApprovals.length > 0;
  const isCardOpen = expanded && hasDecisions;

  // Auto-open card cleanly when a new live decision arrives while in HUD Mode
  useEffect(() => {
    if (!lastDecisionRequested) return;
    const key = `${lastDecisionRequested.decision.decisionId}:${lastDecisionRequested.globalRevision}:${lastDecisionRequested.timestampMs}`;
    if (key === lastLiveDecisionKeyRef.current) return;
    const idx = standingApprovals.findIndex(
      (a) => a.id === lastDecisionRequested.decision.decisionId,
    );
    if (idx >= 0) {
      lastLiveDecisionKeyRef.current = key;
      setActiveIndex(idx);
      setExpanded(true);
    }
  }, [lastDecisionRequested, standingApprovals]);

  // Collapse cleanly when last pending decision is resolved
  useEffect(() => {
    if (standingApprovals.length === 0) {
      setExpanded(false);
    }
  }, [standingApprovals.length]);

  // Coordinate native Tauri window size with the 280ms CSS grid-template-rows accordion:
  // Expand native window BEFORE CSS opens; shrink native window AFTER CSS finishes collapsing!
  useEffect(() => {
    if (resizeTimerRef.current !== null) {
      window.clearTimeout(resizeTimerRef.current);
      resizeTimerRef.current = null;
    }
    if (isCardOpen) {
      void syncNativeHudMode(true, true);
    } else {
      const delayMs = reducedMotion ? 0 : 290;
      resizeTimerRef.current = window.setTimeout(() => {
        resizeTimerRef.current = null;
        void syncNativeHudMode(true, false);
      }, delayMs);
    }
    return () => {
      if (resizeTimerRef.current !== null) {
        window.clearTimeout(resizeTimerRef.current);
      }
    };
  }, [isCardOpen, reducedMotion]);

  // Determine live bot activity per client for the HUD capsule
  const clientActivities = useMemo(() => {
    const waitingClients = new Set<ClientKind>(
      standingApprovals.map((a) => a.authorClient),
    );
    const activeRoleIds = new Set<string>();
    for (const r of runs) {
      if (r.status === 'running') {
        for (const rid of r.activeRoleIds) activeRoleIds.add(rid);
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

  const safeIndex = Math.min(
    activeIndex,
    Math.max(0, standingApprovals.length - 1),
  );
  const currentApproval = standingApprovals[safeIndex] ?? null;

  const capsuleCard = (
    <div
      data-testid="hud-mode-capsule"
      className="w-[440px] max-w-full overflow-hidden border"
      style={{
        borderRadius: '22px',
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        borderColor: 'var(--md-sys-color-outline-variant)',
        color: 'var(--md-sys-color-on-surface)',
        boxShadow: inDesktop ? 'none' : 'var(--md-sys-elevation-level3)',
      }}
    >
      {/* Top Compact Capsule (64px height, draggable in Tauri desktop) */}
      <div
        data-tauri-drag-region=""
        className="flex h-[64px] items-center justify-between gap-2 px-3 select-none"
      >
        {/* Agent Usage Meters (AgentBotAvatar inside UsageRing + left%) */}
        <div className="flex items-center gap-2">
          {hudProviders.map((prov) => {
            const meta = getClientMeta(prov.client);
            const left = prov.quota?.left ?? 100;
            const used = Math.max(0, Math.min(100, 100 - left));
            const activity = clientActivities(prov.client);
            return (
              <div
                key={prov.client}
                className="flex items-center gap-1"
                title={`${prov.displayName} · 剩余 ${left}%${prov.quota?.resetsAt ? ` (${prov.quota.resetsAt} 后重置)` : ''}`}
              >
                <div className="relative flex h-[34px] w-[34px] shrink-0 items-center justify-center">
                  <UsageRing
                    style="rings"
                    items={[{ percent: used, color: meta.color }]}
                    spec={HUD_RING_SPEC}
                    track={ringTrack}
                    reducedMotion={reducedMotion}
                  />
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <AgentBotAvatar
                      client={prov.client}
                      size={20}
                      activity={activity}
                      light={isLight}
                      reducedMotion={reducedMotion}
                    />
                  </div>
                </div>
                <span
                  className="wb-mono text-[10.5px] font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  {left}%
                </span>
              </div>
            );
          })}
        </div>

        {/* Right Controls: Decision Expand Toggle + Exit to Whiteboard */}
        <div
          className="flex shrink-0 items-center gap-1.5"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {hasDecisions && (
            <button
              type="button"
              data-testid="hud-expand-toggle"
              aria-expanded={isCardOpen}
              onClick={() => setExpanded((v) => !v)}
              className="m3-interactive inline-flex h-8 items-center gap-1 px-2 text-[11.5px] font-medium"
              style={{
                borderRadius: '16px',
                backgroundColor: 'var(--m3-status-waiting-container)',
                color: 'var(--m3-status-waiting)',
              }}
              title={isCardOpen ? '收起决策卡' : '展开决策卡'}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{ backgroundColor: 'var(--m3-status-waiting)' }}
              />
              <span className="wb-tnum">{standingApprovals.length}</span>
              <ChevronDown
                size={13}
                style={{
                  transform: isCardOpen ? 'rotate(180deg)' : 'rotate(0deg)',
                  transition: reducedMotion
                    ? undefined
                    : 'transform 200ms cubic-bezier(0.2, 0.9, 0.2, 1)',
                }}
              />
            </button>
          )}

          <button
            type="button"
            data-testid="hud-exit-button"
            onClick={onExitHudMode}
            title="返回白板"
            className="m3-interactive inline-flex h-8 items-center gap-1 px-2.5 text-[11.5px] font-medium"
            style={{
              borderRadius: '16px',
              backgroundColor: 'var(--md-sys-color-surface-container-high)',
              color: 'var(--md-sys-color-on-surface)',
            }}
          >
            <Maximize2 size={12} />
            <span>返回</span>
          </button>
        </div>
      </div>

      {/* Smooth Split-Channel Accordion for Decision Card (ZERO FLIP distortion / corner snap) */}
      <div
        className="m3-hud-accordion"
        data-open={isCardOpen ? 'true' : 'false'}
        data-testid="hud-accordion"
      >
        <div className="m3-hud-accordion-inner">
          {currentApproval && (
            <div
              className="max-h-[368px] overflow-y-auto border-t"
              style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
            >
              <HudDecisionCard
                approval={currentApproval}
                totalCount={standingApprovals.length}
                activeIndex={safeIndex}
                roles={roles}
                theme={theme}
                reducedMotion={reducedMotion}
                onPrev={() =>
                  setActiveIndex(
                    (i) =>
                      (i - 1 + standingApprovals.length) %
                      standingApprovals.length,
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
            </div>
          )}
        </div>
      </div>
    </div>
  );

  if (inDesktop) {
    return (
      <div
        className="flex h-screen w-screen items-start justify-center overflow-hidden"
        style={{ backgroundColor: 'var(--md-sys-color-surface)' }}
        data-testid="hud-mode-view"
      >
        {capsuleCard}
      </div>
    );
  }

  return (
    <div
      className="flex h-screen w-screen flex-col items-center pt-5 px-4"
      style={{ backgroundColor: 'var(--md-sys-color-surface)' }}
      data-testid="hud-mode-view"
    >
      {capsuleCard}
    </div>
  );
}
