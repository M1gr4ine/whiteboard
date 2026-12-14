import { useCallback, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  AtSign,
  ChevronDown,
  ChevronUp,
  Loader2,
  MessageSquarePlus,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  Send,
} from 'lucide-react';
import type {
  AnswerCardResponse,
  BoardPostRequest,
  BoardPostResponse,
  MemberLiveActivity,
  ProviderCapability,
  RoleProfile,
  RunDetail,
  RunSummaryCard,
} from '@whiteboard/protocol';
import { AgentBotAvatar } from '../../hud-bots';
import {
  formatRelativeTime,
  getMemberModelLabel,
  getRoleDisplayName,
} from '../../api/format';
import { isCapabilityWorkflow } from '../../api/swarmUi';
import { CapabilityBetaBadge } from '../CapabilityBetaBadge';
import type {
  ConnectionState,
  FlightDeltaEvent,
} from '../../api/useWhiteboard';
import type {
  BoardDataTransport,
  EmbedPanelBindingState,
} from '../../api/transport';
import { InlineDecisionCard } from '../chat/InlineDecisionCard';
import {
  getAwaitingExternalSeq,
  getMemberBotActivity,
  getRoleAvatarUrl,
  getSpeakerName,
} from '../chat/chatUtils';
import { SwarmSidePanel } from '../swarm/SwarmSidePanel';

import { exportMarkdown } from '../../api/exportMarkdown';
import type { SwarmPlanEdit } from '@whiteboard/protocol';

export interface EmbeddedBoardViewProps {
  pinned?: boolean;
  hasOlder?: boolean;
  onRequestHistory?: () => Promise<void>;
  onEditPlan?: (edit: SwarmPlanEdit) => Promise<void>;
  transport: BoardDataTransport;
  loading: boolean;
  error: string | null;
  connectionState: ConnectionState;
  isReconnectCatchup?: boolean;
  embedBinding: EmbedPanelBindingState | null;
  runs: RunSummaryCard[];
  activeRunDetail: RunDetail | null;
  roles: RoleProfile[];
  providers: ProviderCapability[];
  userAvatarUrl?: string | null;
  flightEvents: FlightDeltaEvent[];
  liveActivities?: Record<string, MemberLiveActivity>;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onRefresh: () => Promise<unknown> | void;
  onSelectRun: (runId: string) => Promise<unknown> | void;
  onPauseRun: (runId: string) => Promise<unknown> | void;
  onRecoverRun: (runId: string) => Promise<unknown> | void;
  onRetryMember: (runId: string, roleId: string) => Promise<unknown> | void;
  onAnswerDecision: (
    runId: string,
    seq: number,
    selectedOptionIds: string[],
    freeformText?: string,
  ) => Promise<AnswerCardResponse | null | void>;
  onPostNote: (
    runId: string,
    input: Omit<BoardPostRequest, 'runId'>,
  ) => Promise<BoardPostResponse | null | void>;
}

function parseInlineMentions(
  text: string,
  enrolledRoleIds: ReadonlySet<string>,
): string[] {
  const found = new Set<string>();
  const regex = /@([a-z0-9][a-z0-9_-]{0,23})\b/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const prev = match.index > 0 ? text[match.index - 1] : '';
    if (prev && /[a-zA-Z0-9_/#-]/.test(prev)) continue;
    const raw = match[1].toLowerCase();
    if (raw === 'all') {
      found.add('at-all');
    } else if (enrolledRoleIds.has(raw) || raw === 'user') {
      found.add(`@${raw}`);
    }
  }
  return Array.from(found);
}

export function EmbeddedBoardView({
  transport,
  hasOlder, onRequestHistory, onEditPlan,
  loading,
  error,
  connectionState,
  isReconnectCatchup = false,
  embedBinding,
  pinned,
  runs,
  activeRunDetail,
  roles,
  providers,
  userAvatarUrl,
  flightEvents,
  liveActivities,
  theme,
  reducedMotion,
  onRefresh,
  onSelectRun,
  onPauseRun,
  onRecoverRun,
  onRetryMember,
  onAnswerDecision,
  onPostNote,
}: EmbeddedBoardViewProps) {
  const isLight = theme === 'light';
  const [boardFocusSeq, setBoardFocusSeq] = useState<{
    runId: string;
    seq: number;
    nonce: number;
  } | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const draftKey = activeRunDetail?.run.runId ?? '';
  const [notes, setNotes] = useState<Record<string, string>>({});
  const noteDraft = notes[draftKey] ?? '';
  const setNoteDraft = useCallback((text: string | ((prev: string) => string)) => {
    setNotes(prev => ({ ...prev, [draftKey]: typeof text === 'string' ? text : text(prev[draftKey] ?? '') }));
  }, [draftKey]);
  const [sendingNote, setSendingNote] = useState(false);
  const [togglingState, setTogglingState] = useState(false);
  const [retryingRole, setRetryingRole] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const nonArchivedRuns = useMemo(
    () => runs.filter((r) => r.status !== 'archived'),
    [runs],
  );

  const connectionMeta = useMemo(() => {
    switch (connectionState) {
      case 'live':
        return {
          label: '实时同步',
          color: 'var(--m3-status-done)',
          pulse: false,
        };
      case 'reconnecting':
        return {
          label: '重连中',
          color: 'var(--m3-status-waiting)',
          pulse: true,
        };
      case 'offline':
        return {
          label: '已离线',
          color: 'var(--md-sys-color-error)',
          pulse: false,
        };
      default:
        return {
          label: '连接中',
          color: 'var(--md-sys-color-outline)',
          pulse: true,
        };
    }
  }, [connectionState]);

  const handleFocusSeqInBoard = useCallback((seq: number) => {
    setBoardFocusSeq({ seq, nonce: Date.now(), runId: draftKey });
  }, [draftKey]);

  const handleInsertMention = useCallback((roleId: string) => {
    const token = `@${roleId} `;
    setComposerOpen(true);
    setNoteDraft((prev) => {
      if (prev.includes(`@${roleId}`)) return prev;
      const prefix = prev.length > 0 && !/\s$/.test(prev) ? `${prev} ` : prev;
      return `${prefix}${token}`;
    });
    window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, [setNoteDraft]);

  const openDecisions = useMemo(() => {
    if (!activeRunDetail) return [];
    return activeRunDetail.activeDecisions.filter((d) => !d.spec.resolution);
  }, [activeRunDetail]);

  const erroredHostMembers = useMemo(() => {
    if (!activeRunDetail) return [];
    return activeRunDetail.members.filter(
      (m) =>
        m.executionMode !== 'external' && Boolean(m.statusReason?.trim()),
    );
  }, [activeRunDetail]);

  const coordinator = useMemo(() => {
    if (!activeRunDetail) return null;
    const coordId =
      activeRunDetail.preset?.coordinatorRoleId ??
      activeRunDetail.members[0]?.roleId ??
      'tech-lead';
    return (
      activeRunDetail.members.find((m) => m.roleId === coordId) ??
      activeRunDetail.members[0] ??
      null
    );
  }, [activeRunDetail]);

  const awaitingExternalInfo = useMemo(() => {
    if (!activeRunDetail) return null;
    for (const m of activeRunDetail.members) {
      const seq = getAwaitingExternalSeq(m);
      if (seq !== null) {
        return { roleId: m.roleId, seq };
      }
    }
    return null;
  }, [activeRunDetail]);

  const handleSubmitNote = async () => {
    if (!activeRunDetail || sendingNote) return;
    const trimmed = noteDraft.trim();
    if (!trimmed) return;
    const enrolled = new Set(activeRunDetail.members.map((m) => m.roleId));
    const mentions = parseInlineMentions(trimmed, enrolled);

    setSendingNote(true);
    try {
      const res = await onPostNote(activeRunDetail.run.runId, {
        text: trimmed,
        kind: 'note',
        ...(mentions.length > 0 ? { mentions } : {}),
      });
      if (res && res.posted) {
        setNoteDraft(current => current === noteDraft ? '' : current);
      }
    } finally {
      setSendingNote(false);
    }
  };

  // 1. Loading State (before initial snapshot or MCP handshake settles)
  if (loading && !activeRunDetail) {
    return (
      <div
        data-testid="embedded-board-loading"
        className="flex h-full w-full flex-col items-center justify-center gap-2.5 p-6 text-center"
        style={{
          backgroundColor: 'var(--md-sys-color-surface-container-low)',
          color: 'var(--md-sys-color-on-surface)',
        }}
      >
        <Loader2
          size={20}
          className="wb-animate-spin"
          style={{ color: 'var(--md-sys-color-primary)' }}
        />
        <span
          className="text-[13px]"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {embedBinding?.message || '正在同步白板侧边栏…'}
        </span>
      </div>
    );
  }

  // 2. Unattached / Empty Guidance State (STRICT OPT-IN — NEVER auto-creates a Run)
  if (!activeRunDetail) {
    const hostClient = embedBinding?.panel?.client ?? 'antigravity';
    return (
      <div
        data-testid="embedded-board-empty"
        className="flex h-full w-full flex-col overflow-hidden"
        style={{
          backgroundColor: 'var(--md-sys-color-surface-container-low)',
          color: 'var(--md-sys-color-on-surface)',
        }}
      >
        <header
          className="flex h-11 shrink-0 items-center justify-between border-b px-3.5"
          style={{
            backgroundColor: 'var(--md-sys-color-surface)',
            borderColor: 'var(--md-sys-color-outline-variant)',
          }}
        >
          <span className="text-[13px] font-semibold">Whiteboard 协作看板</span>
          <span
            className="inline-flex items-center gap-1.5 text-[11px] font-medium"
            style={{ color: connectionMeta.color }}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                connectionMeta.pulse && !reducedMotion
                  ? 'wb-animate-breathe'
                  : ''
              }`}
              style={{ backgroundColor: connectionMeta.color }}
            />
            <span>{connectionMeta.label}</span>
          </span>
        </header>

        {error && (
          <div
            className="flex shrink-0 items-center justify-between gap-2 px-3.5 py-2 text-[12px]"
            style={{
              backgroundColor: 'var(--md-sys-color-error-container)',
              color: 'var(--md-sys-color-on-error-container)',
            }}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <AlertTriangle size={13} className="shrink-0" />
              <span className="truncate">{error}</span>
            </span>
            <button
              type="button"
              onClick={() => void onRefresh()}
              className="shrink-0 font-medium underline"
            >
              重试
            </button>
          </div>
        )}

        <div className="flex flex-1 flex-col items-center justify-center px-6 py-8 text-center">
          <div
            className="flex h-12 w-12 items-center justify-center rounded-[14px] border"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderColor: 'var(--md-sys-color-outline-variant)',
            }}
          >
            <AgentBotAvatar
              client={hostClient}
              size={28}
              activity="idle"
              light={isLight}
              reducedMotion
            />
          </div>

          <h2 className="mt-3.5 text-[14.5px] font-semibold">
            {pinned ? '当前会话的任务已不可用' : '当前会话尚未绑定白板任务'}
          </h2>
          <p
            className="mt-1.5 max-w-[320px] text-[12.5px] leading-relaxed"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {pinned ? '请回到发起任务的对话重新打开看板。' : embedBinding?.message ||
              '打开侧边栏不会自动创建后台会话。请在主对话中调用白板技能（whiteboard_start_swarm）启动 Swarm 协作，负责人将自动绑定为当前会话模型。'}
          </p>

          {transport.canSwitchRuns && nonArchivedRuns.length > 0 && (
            <div className="mt-5 w-full max-w-[340px] space-y-1.5 text-left">
              <div
                className="px-1 text-[11px] font-medium"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                选择已有协作会话查看：
              </div>
              <div className="max-h-48 space-y-1 overflow-y-auto">
                {nonArchivedRuns.slice(0, 8).map((item) => (
                  <button
                    key={item.runId}
                    type="button"
                    onClick={() => void onSelectRun(item.runId)}
                    className="m3-interactive flex w-full items-center justify-between gap-2 rounded-[10px] border px-3 py-2 text-left text-[12.5px]"
                    style={{
                      backgroundColor: 'var(--md-sys-color-surface-container)',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                    }}
                  >
                    <span className="truncate font-medium">{item.title}</span>
                    <span
                      className="shrink-0 text-[11px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {formatRelativeTime(item.updatedAtMs)}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    );
  }

  // 3. Bound Run View
  const { run, preset, members } = activeRunDetail;
  const isCapabilityRun = isCapabilityWorkflow(preset);
  const runFlightEvents = flightEvents.filter((f) => f.runId === run.runId);
  const coordActivity = coordinator
    ? getMemberBotActivity(coordinator, activeRunDetail)
    : 'idle';
  const coordModelLabel = coordinator
    ? getMemberModelLabel(coordinator, providers)
    : null;
  const canRecoverRun =
    run.status === 'paused' || Boolean(run.canRecover);

  return (
    <div
      data-testid="embedded-board-view"
      className="flex h-full w-full flex-col overflow-hidden"
      style={{
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        color: 'var(--md-sys-color-on-surface)',
      }}
    >
      {/* Unified Compact Embedded Header */}
      <header
        className="shrink-0 border-b px-3.5 pb-2 pt-2.5"
        style={{
          backgroundColor: 'var(--md-sys-color-surface)',
          borderColor: 'var(--md-sys-color-outline-variant)',
        }}
      >
        {/* Row 1: Title / Run Switcher + Connection Dot + Pause/Recover */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            {transport.canSwitchRuns && nonArchivedRuns.length > 1 ? (
              <select
                aria-label="切换协作会话"
                data-testid="embed-run-switcher"
                value={run.runId}
                onChange={(e) => void onSelectRun(e.target.value)}
                className="min-w-0 max-w-full flex-1 truncate rounded-[8px] border px-2 py-1 text-[13px] font-semibold"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              >
                {nonArchivedRuns.map((r) => (
                  <option key={r.runId} value={r.runId}>
                    {r.title}
                  </option>
                ))}
              </select>
            ) : (
              <h1
                className="min-w-0 truncate text-[13.5px] font-semibold tracking-tight"
                title={run.swarmPlan?.goal || run.title}
              >
                {run.swarmPlan?.goal || run.title}
              </h1>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <span
              className="inline-flex items-center gap-1 text-[11px] font-medium"
              style={{ color: connectionMeta.color }}
              title={`同步状态：${connectionMeta.label}`}
            >
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  connectionMeta.pulse && !reducedMotion
                    ? 'wb-animate-breathe'
                    : ''
                }`}
                style={{ backgroundColor: connectionMeta.color }}
              />
              <span>{connectionMeta.label}</span>
            </span>

            {run.status === 'running' ? (
              <button
                type="button"
                data-testid="embed-pause-run-btn"
                disabled={togglingState}
                onClick={async () => {
                  setTogglingState(true);
                  try {
                    await onPauseRun(run.runId);
                  } finally {
                    setTogglingState(false);
                  }
                }}
                className="m3-interactive inline-flex h-7 items-center gap-1 rounded-[14px] border px-2.5 text-[11.5px] font-medium disabled:opacity-55"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
                title="暂停白板后台托管专家，不影响原宿主会话继续对话"
              >
                <Pause size={11} />
                <span>暂停</span>
              </button>
            ) : canRecoverRun ? (
              <button
                type="button"
                data-testid="embed-recover-run-btn"
                disabled={togglingState}
                onClick={async () => {
                  setTogglingState(true);
                  try {
                    await onRecoverRun(run.runId);
                  } finally {
                    setTogglingState(false);
                  }
                }}
                className="m3-interactive inline-flex h-7 items-center gap-1 rounded-[14px] px-2.5 text-[11.5px] font-medium disabled:opacity-55"
                style={{
                  backgroundColor: 'var(--md-sys-color-primary-container)',
                  color: 'var(--md-sys-color-on-primary-container)',
                }}
                title="恢复白板后台协作并校准托管成员状态"
              >
                {run.status === 'paused' ? (
                  <Play size={11} fill="currentColor" />
                ) : (
                  <RotateCcw size={11} />
                )}
                <span>恢复</span>
              </button>
            ) : null}
          </div>
        </div>

        {/* Row 2: Honest Coordinator & External Model Badge + Awaiting Pull Indicator */}
        {coordinator && (
          <div className="mt-1.5 flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
            <div className="flex min-w-0 items-center gap-1.5">
              <AgentBotAvatar
                client={coordinator.effectiveClient}
                size={15}
                activity={coordActivity}
                light={isLight}
                reducedMotion={reducedMotion}
              />
              <span
                className="shrink-0 font-medium"
                style={{ color: 'var(--md-sys-color-on-surface)' }}
              >
                @{getRoleDisplayName(coordinator.roleId, roles)}
              </span>
              {coordinator.executionMode === 'external' && (
                <span
                  className="shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium"
                  style={{
                    backgroundColor:
                      'var(--md-sys-color-secondary-container)',
                    color: 'var(--md-sys-color-on-secondary-container)',
                  }}
                >
                  当前会话主导
                </span>
              )}
              {coordModelLabel && (
                <span
                  data-testid="embed-coordinator-model"
                  className="wb-mono truncate rounded-[5px] px-1.5 py-0.5 text-[10.5px]"
                  style={{
                    backgroundColor:
                      'var(--md-sys-color-surface-container-high)',
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                  title={`负责人模型：${coordModelLabel}`}
                >
                  {coordModelLabel}
                </span>
              )}
              {isCapabilityRun && (
                <span
                  className="inline-flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium"
                  style={{
                    backgroundColor:
                      'var(--md-sys-color-surface-container-high)',
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  <span>能力编排</span>
                  <CapabilityBetaBadge size="xs" />
                </span>
              )}
            </div>

            {awaitingExternalInfo && (
              <button
                type="button"
                data-testid="embed-awaiting-external-pill"
                onClick={() => handleFocusSeqInBoard(awaitingExternalInfo.seq)}
                className="m3-interactive shrink-0 rounded-[8px] px-2 py-0.5 text-[10.5px] font-medium"
                style={{
                  backgroundColor: 'var(--m3-status-waiting-container)',
                  color: 'var(--m3-status-waiting)',
                }}
                title="点击在看板定位最新待拉取汇报"
              >
                待原会话拉取 (#{awaitingExternalInfo.seq})
              </button>
            )}
          </div>
        )}
      </header>

      {/* Error Banner */}
      {error && (
        <div
          className="flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-1.5 text-[12px]"
          style={{
            backgroundColor: 'var(--md-sys-color-error-container)',
            color: 'var(--md-sys-color-on-error-container)',
            borderColor: 'var(--md-sys-color-outline-variant)',
          }}
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <AlertTriangle size={13} className="shrink-0" />
            <span className="truncate">{error}</span>
          </span>
          <button
            type="button"
            onClick={() => void onRefresh()}
            className="shrink-0 font-medium underline"
          >
            重试
          </button>
        </div>
      )}

      {/* Honest Paused Notice */}
      {run.status === 'paused' && (
        <div
          data-testid="embed-paused-banner"
          className="flex shrink-0 items-center justify-between gap-2 border-b px-3.5 py-1.5 text-[11.5px]"
          style={{
            backgroundColor: 'var(--m3-status-waiting-container)',
            color: 'var(--m3-status-waiting)',
            borderColor: 'var(--md-sys-color-outline-variant)',
          }}
        >
          <span>白板后台协作已暂停（不影响原调用界面会话继续对话）</span>
          <button
            type="button"
            disabled={togglingState}
            onClick={async () => {
              setTogglingState(true);
              try {
                await onRecoverRun(run.runId);
              } finally {
                setTogglingState(false);
              }
            }}
            className="shrink-0 font-semibold underline"
          >
            继续
          </button>
        </div>
      )}

      {/* Host Member Error Strip */}
      {erroredHostMembers.length > 0 && (
        <div
          className="shrink-0 space-y-1 border-b px-3.5 py-2 text-[11.5px]"
          style={{
            backgroundColor: 'var(--md-sys-color-error-container)',
            color: 'var(--md-sys-color-on-error-container)',
            borderColor: 'var(--md-sys-color-outline-variant)',
          }}
        >
          {erroredHostMembers.map((m) => (
            <div
              key={m.roleId}
              className="flex items-center justify-between gap-2"
            >
              <span className="min-w-0 truncate">
                <strong>
                  @{getSpeakerName(m.roleId, roles, m.templateRoleId)}
                </strong>
                ：{m.statusReason}
              </span>
              <button
                type="button"
                disabled={retryingRole === m.roleId}
                onClick={async () => {
                  setRetryingRole(m.roleId);
                  try {
                    await onRetryMember(run.runId, m.roleId);
                  } finally {
                    setRetryingRole(null);
                  }
                }}
                className="m3-interactive inline-flex h-6 shrink-0 items-center gap-1 rounded-[12px] px-2 text-[11px] font-medium"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              >
                <RefreshCw
                  size={10}
                  className={
                    retryingRole === m.roleId ? 'wb-animate-spin' : ''
                  }
                />
                <span>重试</span>
              </button>
            </div>
          ))}
        </div>
      )}

      {/* Pinned Inline Decision Cards (`surface: 'embed'`) */}
      {openDecisions.length > 0 && (
        <div
          data-testid="embed-pinned-decisions"
          className="max-h-[44vh] shrink-0 space-y-2 overflow-y-auto border-b px-3.5 py-2.5"
          style={{
            backgroundColor: 'var(--md-sys-color-surface)',
            borderColor: 'var(--md-sys-color-outline-variant)',
          }}
        >
          {openDecisions.map((dec) => {
            const authorMember = members.find(
              (m) => m.roleId === dec.authorRole,
            );
            const speaker =
              dec.authorRole === 'system'
                ? '系统'
                : getSpeakerName(
                    dec.authorRole,
                    roles,
                    authorMember?.templateRoleId,
                  );
            const avatar =
              dec.authorRole === 'system'
                ? null
                : getRoleAvatarUrl(
                    dec.authorRole,
                    roles,
                    authorMember?.templateRoleId,
                  );

            return (
              <InlineDecisionCard
                key={dec.decisionId}
                runId={run.runId}
                onOpenInBoard={handleFocusSeqInBoard}
                seq={dec.seq}
                decision={dec.spec}
                speakerName={speaker}
                authorClient={
                  dec.authorClient ??
                  authorMember?.effectiveClient ??
                  'antigravity'
                }
                avatarUrl={avatar}
                timeLabel={`#${dec.seq} · ${formatRelativeTime(dec.createdAtMs)}`}
                isLight={isLight}
                reducedMotion={reducedMotion}
                onAnswerDecision={(seq, optionIds, freeformText) =>
                  Promise.resolve(
                    onAnswerDecision(run.runId, seq, optionIds, freeformText),
                  )
                }
              />
            );
          })}
        </div>
      )}

      {/* Main Reused 4-Tab Swarm Side Panel (`layout="embedded"`) */}
      <SwarmSidePanel
        layout="embedded"
        hasOlder={hasOlder} onRequestHistory={onRequestHistory} onEditPlan={onEditPlan}
        onExportMarkdown={seq => exportMarkdown(activeRunDetail.posts.find(p => p.seq === seq), false, true)}
        runDetail={activeRunDetail}
        roles={roles}
        providers={providers}
        userAvatarUrl={userAvatarUrl}
        flightEvents={runFlightEvents}
        liveActivities={liveActivities}
        isReconnecting={
          Boolean(isReconnectCatchup) ||
          connectionState === 'reconnecting' ||
          connectionState === 'offline'
        }
        focusSeq={boardFocusSeq?.runId === run.runId ? boardFocusSeq : null}
        theme={theme}
        reducedMotion={reducedMotion}
        onSelectSeq={handleFocusSeqInBoard}
        onMentionRole={handleInsertMention}
        onRetryMember={(roleId) => void onRetryMember(run.runId, roleId)}
      />

      {/* Collapsible Human Intervention Bar */}
      <div
        className="shrink-0 border-t"
        style={{
          backgroundColor: 'var(--md-sys-color-surface)',
          borderColor: 'var(--md-sys-color-outline-variant)',
        }}
      >
        <button
          type="button"
          data-testid="embed-composer-toggle"
          aria-expanded={composerOpen}
          onClick={() => {
            setComposerOpen((prev) => {
              const next = !prev;
              if (next) {
                window.requestAnimationFrame(() =>
                  textareaRef.current?.focus(),
                );
              }
              return next;
            });
          }}
          className="m3-interactive flex h-9 w-full items-center justify-between px-3.5 text-left text-[12px]"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          <span className="flex items-center gap-1.5">
            <MessageSquarePlus
              size={13}
              style={{ color: 'var(--md-sys-color-primary)' }}
            />
            <span>发送补充指示或 @点名专家</span>
          </span>
          {composerOpen ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>

        <div
          className="wb-accordion"
          data-collapsed={composerOpen ? 'false' : 'true'}
        >
          <div className="wb-accordion-inner">
            <div className="space-y-2 px-3.5 pb-3 pt-1">
              {/* Quick @role mention chips */}
              <div className="flex flex-wrap gap-1">
                {members.slice(0, 8).map((m) => (
                  <button
                    key={m.roleId}
                    type="button"
                    onClick={() => handleInsertMention(m.roleId)}
                    className="m3-interactive inline-flex items-center gap-0.5 rounded-[8px] border px-2 py-0.5 text-[11px]"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-surface-container-low)',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    <AtSign size={10} />
                    <span>
                      {getRoleDisplayName(m.roleId, roles, m.templateRoleId)}
                    </span>
                  </button>
                ))}
              </div>

              <div className="flex items-end gap-2">
                <textarea
                  ref={textareaRef}
                  rows={2}
                  data-testid="embed-note-input"
                  value={noteDraft}
                  onChange={(e) => setNoteDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (
                      e.key === 'Enter' &&
                      !e.shiftKey &&
                      !e.nativeEvent.isComposing
                    ) {
                      e.preventDefault();
                      void handleSubmitNote();
                    }
                  }}
                  placeholder="输入补充要求（支持 @角色 点名，Enter 发送）…"
                  className="min-h-[54px] flex-1 resize-none rounded-[12px] border px-3 py-2 text-[12.5px] leading-snug"
                  style={{
                    backgroundColor:
                      'var(--md-sys-color-surface-container-low)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                />
                <button
                  type="button"
                  data-testid="embed-send-note-btn"
                  disabled={sendingNote || !noteDraft.trim()}
                  onClick={() => void handleSubmitNote()}
                  className="m3-interactive flex h-9 w-9 shrink-0 items-center justify-center rounded-full disabled:opacity-40"
                  style={{
                    backgroundColor: 'var(--md-sys-color-primary)',
                    color: 'var(--md-sys-color-on-primary)',
                  }}
                  aria-label="发送指示"
                >
                  {sendingNote ? (
                    <Loader2 size={15} className="wb-animate-spin" />
                  ) : (
                    <Send size={15} />
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export default EmbeddedBoardView;
