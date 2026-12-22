import { useContext, useEffect, useMemo, useRef, useState } from 'react';
import { WorkspaceStyleContext } from '../workspaceStyle';
import { FolderBeam } from './AgentActivity';
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Eye,
} from 'lucide-react';
import type {
  MemberLiveActivity,
  MemberLivePhase,
  ProviderCapability,
  RoleProfile,
  RunDetail,
} from '@whiteboard/protocol';
import {
  getClientMeta,
  getMemberModelLabel,
  resolveMemberReasoningDisplay,
  resolveRoleProfile,
} from '../../api/format';
import {
  ChatAvatar,
  getRoleAvatarUrl,
  getSpeakerName,
  useNowTick,
} from './chatUtils';
import {
  collectWorkingFolderEntries,
  formatElapsedClock,
  PHASE_LABELS,
  resolveNextFocusedRoleId,
} from './liveFolderModel';

export interface LiveWorkingFolderStackProps {
  runDetail: RunDetail;
  roles: RoleProfile[];
  providers: ProviderCapability[];
  liveActivities?: Record<string, MemberLiveActivity>;
  isLight: boolean;
  reducedMotion: boolean;
  onOpenMembersTab?: () => void;
}

const collapsedByRun = new Map<string, boolean>();

function phaseBadgeStyle(phase: MemberLivePhase): {
  bg: string;
  fg: string;
} {
  switch (phase) {
    case 'composing':
      return {
        bg: 'var(--m3-status-done-container)',
        fg: 'var(--m3-status-done)',
      };
    case 'tool':
      return {
        bg: 'var(--md-sys-color-secondary-container)',
        fg: 'var(--md-sys-color-on-secondary-container)',
      };
    case 'thinking':
      return {
        bg: 'var(--md-sys-color-primary-container)',
        fg: 'var(--md-sys-color-on-primary-container)',
      };
    default:
      return {
        bg: 'var(--md-sys-color-surface-container-highest)',
        fg: 'var(--md-sys-color-on-surface-variant)',
      };
  }
}

export function LiveWorkingFolderStack({
  runDetail,
  roles,
  providers,
  liveActivities,
  isLight,
  reducedMotion,
  onOpenMembersTab,
}: LiveWorkingFolderStackProps) {
  const entries = useMemo(
    () => collectWorkingFolderEntries(runDetail, liveActivities),
    [runDetail, liveActivities],
  );

  const [focusedRoleId, setFocusedRoleId] = useState<string | null>(null);
  const [locked, setLocked] = useState(false);
  const lockedEntryRef = useRef<(typeof entries)[number] | null>(null);
  const dialogue = useContext(WorkspaceStyleContext) === 'dialogue';
  const [collapseOverride, setCollapseOverride] = useState(() => collapsedByRun.get(runDetail.run.runId));
  const collapsed = collapseOverride ?? dialogue;
  const prevRunIdRef = useRef<string>(runDetail.run.runId);
  const setUserCollapsed = (value: boolean) => {
    collapsedByRun.set(runDetail.run.runId, value);
    setCollapseOverride(value);
  };

  // Reset collapse & focus cleanly when switching sessions or restarting after full idle
  useEffect(() => {
    if (prevRunIdRef.current !== runDetail.run.runId) {
      prevRunIdRef.current = runDetail.run.runId;
      setCollapseOverride(collapsedByRun.get(runDetail.run.runId));
      setFocusedRoleId(entries[0]?.member.roleId ?? null);
      setLocked(false);
      lockedEntryRef.current = null;
      return;
    }
  }, [runDetail.run.runId, entries]);

  const liveLockedEntry = locked ? entries.find((entry) => entry.member.roleId === focusedRoleId) : undefined;
  if (liveLockedEntry) lockedEntryRef.current = liveLockedEntry;
  const displayEntries = locked && lockedEntryRef.current && !liveLockedEntry ? [lockedEntryRef.current, ...entries] : entries;
  const effectiveFocusedRoleId = resolveNextFocusedRoleId(focusedRoleId, displayEntries);

  useEffect(() => {
    if (effectiveFocusedRoleId !== focusedRoleId) {
      setFocusedRoleId(effectiveFocusedRoleId);
    }
  }, [effectiveFocusedRoleId, focusedRoleId]);

  const now = useNowTick(entries.length > 0 && !collapsed, 1000);

  if (displayEntries.length === 0 || !effectiveFocusedRoleId) {
    return null;
  }

  const activeIndex = Math.max(
    0,
    displayEntries.findIndex((e) => e.member.roleId === effectiveFocusedRoleId),
  );
  const activeEntry = displayEntries[activeIndex] ?? displayEntries[0];
  const activeIsLive = entries.some((entry) => entry.member.roleId === activeEntry.member.roleId);
  const { member, activity } = activeEntry;
  const activeMeta = getClientMeta(member.effectiveClient);
  const activeProfile = resolveRoleProfile(
    member.roleId,
    roles,
    member.templateRoleId,
  );
  const activeModelLabel = getMemberModelLabel(member, providers);
  const activeReasoning = resolveMemberReasoningDisplay(
    member,
    activeProfile?.reasoningEffort,
  );
  const effectiveSandbox =
    member.effectiveSandboxMode ?? activeProfile?.sandboxMode ?? 'workspace-write';
  const visibleSteps = activity.steps.slice(-3);
  const phaseColors = phaseBadgeStyle(activity.phase);
  const stackCount = displayEntries.length;

  return (
    <section
      data-testid="live-working-folder-stack"
      data-collapsed={collapsed ? 'true' : 'false'}
      aria-label="成员实时工作动态"
      className="relative w-full select-none"
    >
      {/* Top Folder Avatar Ears Row — collapses straight down onto composer top border, horizontally scrollable in narrow panes */}
      <div
        role="tablist"
        aria-label="当前执行成员切换"
        className="wb-folder-ear-strip -mt-1 flex w-max max-w-full flex-nowrap items-end gap-1 overflow-x-auto pt-1"
      >
        {displayEntries.map((entry) => {
          const itemMember = entry.member;
          const itemActivity = entry.activity;
          const isActive = itemMember.roleId === activeEntry.member.roleId;
          const showOpenEar = isActive && !collapsed;
          const meta = getClientMeta(itemMember.effectiveClient);
          const roleName = getSpeakerName(
            itemMember.roleId,
            roles,
            itemMember.templateRoleId,
          );
          const avatarUrl = getRoleAvatarUrl(
            itemMember.roleId,
            roles,
            itemMember.templateRoleId,
          );
          const entryIsLive = entries.some((live) => live.member.roleId === itemMember.roleId);
          const phaseText = entryIsLive ? PHASE_LABELS[itemActivity.phase] : '已结束';
          const accentTone = `color-mix(in srgb, ${meta.color} ${
            isLight ? '74%' : '80%'
          }, var(--md-sys-color-primary))`;
          const clientBadgeColor = `color-mix(in srgb, ${meta.color} ${
            isLight ? '38%' : '52%'
          }, var(--md-sys-color-on-surface))`;

          return (
            <div key={itemMember.roleId} className="group relative shrink-0">
              <button
                type="button"
                role="tab"
                aria-selected={showOpenEar}
                data-testid={`live-folder-tab-${itemMember.roleId}`}
                aria-label={`${roleName} · ${meta.shortLabel} · ${phaseText}${
                  collapsed ? '（点击展开）' : ''
                }`}
                onClick={(e) => {
                  e.currentTarget.scrollIntoView({
                    block: 'nearest',
                    inline: 'nearest',
                  });
                  if (collapsed) {
                    setFocusedRoleId(itemMember.roleId);
                    if (locked) lockedEntryRef.current = entry;
                    setUserCollapsed(false);
                  } else if (isActive) {
                    setUserCollapsed(true);
                  } else {
                    setFocusedRoleId(itemMember.roleId);
                    if (locked) lockedEntryRef.current = entry;
                  }
                }}
                className={`wb-folder-ear relative flex items-center rounded-t-[11px] rounded-b-none border border-b-0 px-2.5 pb-1.5 pt-2 text-left ${
                  showOpenEar
                    ? 'z-30 -mb-px'
                    : 'z-10 mb-0 group-hover:z-[15] focus-visible:z-[15]'
                }`}
                style={{
                  backgroundColor: collapsed
                    ? 'var(--md-sys-color-surface-container)'
                    : showOpenEar
                      ? 'var(--md-sys-color-surface-container)'
                      : 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                {/* Restrained M3 Inset Tonal Hairline Indicator (strictly within flat top span, zero corner clipping) */}
                <span
                  aria-hidden="true"
                  className="wb-folder-ear-indicator pointer-events-none absolute left-[11px] right-[11px] top-[1.5px] h-[1.75px] rounded-full"
                  style={{
                    backgroundColor: accentTone,
                    opacity: showOpenEar ? 0.9 : collapsed ? 0.68 : 0.48,
                    transform: showOpenEar
                      ? 'scaleX(1)'
                      : collapsed
                        ? 'scaleX(0.76)'
                        : 'scaleX(0.7)',
                  }}
                />

                <span className="wb-folder-ear-avatar inline-flex shrink-0">
                  <ChatAvatar
                    client={itemMember.effectiveClient}
                    avatarUrl={avatarUrl}
                    name={roleName}
                    frameSize={24}
                    botSize={16}
                    activity={entryIsLive ? 'working' : 'idle'}
                    isLight={isLight}
                    reducedMotion={reducedMotion}
                    borderColor={`color-mix(in srgb, ${meta.color} 30%, var(--md-sys-color-outline-variant))`}
                  />
                </span>

                {dialogue && collapsed && (
                  <span className="ml-1.5 max-w-[122px] truncate text-xs font-medium">{roleName}</span>
                )}
                <span
                  className="wb-folder-ear-label"
                  data-open={showOpenEar ? 'true' : 'false'}
                  aria-hidden={!showOpenEar}
                >
                  <span className="wb-folder-ear-label-inner">
                    <span
                      className="max-w-[120px] truncate text-[12.5px] font-semibold"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      {roleName}
                    </span>
                    <span
                      className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none"
                      style={{
                        backgroundColor: `color-mix(in srgb, ${meta.color} ${
                          isLight ? '13%' : '18%'
                        }, transparent)`,
                        color: clientBadgeColor,
                      }}
                    >
                      {meta.shortLabel}
                    </span>
                  </span>
                </span>
              </button>
            </div>
          );
        })}
      </div>

      {/* Top-Down Collapsible Docked Folder Body — folds straight down into Composer top edge */}
      <div
        className="wb-folder-dock-accordion"
        inert={collapsed}
        data-collapsed={collapsed ? 'true' : 'false'}
      >
        <div className="wb-folder-dock-inner">
          <div
            data-testid="live-working-folder-card"
            className="relative z-20 rounded-t-[14px] rounded-tl-none rounded-b-none border border-b-0 px-3.5 py-2.5"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderColor: 'var(--md-sys-color-outline-variant)',
            }}
          >
            {activeIsLive && !collapsed && (
              <FolderBeam isLight={isLight} reducedMotion={reducedMotion} />
            )}
            <div
              key={activeEntry.member.roleId}
              className="wb-folder-switch space-y-2"
            >
              {/* Row 1: Meta Line (Role + Permissions + Model/Effort | Phase + Elapsed + Top-Down Collapse) */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[11px]">
                  <span
                    className="wb-mono font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    @{member.roleId}
                  </span>
                  <span
                    aria-hidden="true"
                    style={{ color: 'var(--md-sys-color-outline)' }}
                  >
                    ·
                  </span>
                  <span
                    className="inline-flex items-center gap-0.5 rounded-[5px] px-1.5 py-0.5 text-[10px]"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-surface-container-high)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    {effectiveSandbox === 'read-only' && <Eye size={10} />}
                    <span>
                      {effectiveSandbox === 'read-only' ? '只读' : '可写'}
                    </span>
                  </span>
                  <span
                    aria-hidden="true"
                    style={{ color: 'var(--md-sys-color-outline)' }}
                  >
                    ·
                  </span>
                  <span
                    className="wb-mono max-w-[180px] truncate"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    title={activeModelLabel}
                  >
                    {activeModelLabel}
                  </span>
                  {activeReasoning && (
                    <span
                      className="wb-mono rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium"
                      style={{
                        backgroundColor: activeReasoning.degraded
                          ? 'var(--m3-status-waiting-container)'
                          : 'var(--md-sys-color-surface-container-high)',
                        color: activeReasoning.degraded
                          ? 'var(--m3-status-waiting)'
                          : 'var(--md-sys-color-on-surface-variant)',
                      }}
                      title={activeReasoning.tooltip}
                    >
                      {activeReasoning.badgeLabel}
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  <span
                    data-testid="live-folder-phase-badge"
                    className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                    style={{
                      backgroundColor: phaseColors.bg,
                      color: phaseColors.fg,
                    }}
                  >
                    {activeIsLive ? PHASE_LABELS[activity.phase] : '已结束'}
                  </span>
                  <button type="button" aria-pressed={locked} onClick={() => { if (!locked) lockedEntryRef.current = activeEntry; else lockedEntryRef.current = null; setLocked(!locked); }} className="m3-interactive rounded px-1 text-[11px]" title="锁定当前成员的活动视图">{locked ? '解除锁定' : '锁定'}</button>
                  <span
                    data-testid="live-folder-elapsed"
                    className="wb-mono wb-tnum text-[11px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {activeIsLive ? formatElapsedClock(now - activity.startedAtMs) : '已停止计时'}
                  </span>
                  <button
                    type="button"
                    data-testid="live-folder-collapse-btn"
                    onClick={() => setUserCollapsed(true)}
                    className="m3-interactive flex h-6 w-6 items-center justify-center rounded-full"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    title="向下收拢为输入栏顶边头像耳"
                    aria-label="收起实时动态"
                  >
                    <ChevronDown size={14} />
                  </button>
                </div>
              </div>

              {/* Row 2: 1-Line Live Thought Summary */}
              <div
                data-testid="live-folder-thought-line"
                className="flex items-center gap-2 rounded-xl px-3 py-1.5 text-[12.5px]"
                style={{
                  backgroundColor:
                    'var(--md-sys-color-surface-container-high)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
                title={activity.thoughtLine}
              >
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    reducedMotion || !activeIsLive ? '' : 'wb-animate-breathe'
                  }`}
                  style={{ backgroundColor: activeMeta.color }}
                />
                <span className="min-w-0 flex-1 truncate">
                  {activeIsLive ? '' : '最后活动：'}{activity.thoughtLine}
                </span>
              </div>

              {/* Row 3: Latest 3 Structured Tool Action Steps */}
              <details
                data-testid="live-folder-steps"
                className="space-y-1.5 px-0.5"
              >
                <summary className="cursor-pointer text-[11.5px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>工具调用（最近 {visibleSteps.length} 条）</summary>
                {visibleSteps.length === 0 ? (
                  <div
                    className="flex items-center gap-2 text-[11.5px]"
                    style={{
                      color: 'var(--md-sys-color-on-surface-variant)',
                      opacity: 0.78,
                    }}
                  >
                    <span
                      className="h-1 w-1 rounded-full"
                      style={{ backgroundColor: 'var(--md-sys-color-outline)' }}
                    />
                    <span>
                      {activity.phase === 'spawning'
                        ? '正在准备运行环境与看板上下文…'
                        : '正在分析目标与依赖，等待下一步动作…'}
                    </span>
                  </div>
                ) : (
                  visibleSteps.map((step) => (
                    <div
                      key={step.id}
                      className="flex items-center gap-2 text-[11.5px]"
                    >
                      <span className="flex h-[13px] w-[13px] shrink-0 items-center justify-center">
                        {step.status === 'running' ? (
                          reducedMotion ? (
                            <span
                              className="h-2 w-2 rounded-full"
                              style={{
                                backgroundColor: 'var(--md-sys-color-primary)',
                              }}
                              aria-label="进行中"
                            />
                          ) : (
                            <svg
                              width={13}
                              height={13}
                              viewBox="0 0 14 14"
                              className="wb-animate-spin"
                              style={{ transformOrigin: '50% 50%' }}
                              aria-label="进行中"
                            >
                              <circle
                                cx="7"
                                cy="7"
                                r="5"
                                fill="none"
                                stroke="var(--md-sys-color-primary)"
                                strokeOpacity={0.22}
                                strokeWidth="1.75"
                              />
                              <circle
                                cx="7"
                                cy="7"
                                r="5"
                                fill="none"
                                stroke="var(--md-sys-color-primary)"
                                strokeWidth="1.75"
                                strokeLinecap="round"
                                strokeDasharray="23.56 7.85"
                              />
                            </svg>
                          )
                        ) : step.status === 'error' ? (
                          <AlertCircle
                            size={13}
                            style={{ color: 'var(--md-sys-color-error)' }}
                            aria-label="失败"
                          />
                        ) : (
                          <Check
                            size={13}
                            style={{ color: 'var(--m3-status-done)' }}
                            aria-label="已完成"
                          />
                        )}
                      </span>

                      <span
                        className="shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10.5px] font-medium leading-none"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-surface-container-high)',
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {step.label}
                      </span>

                      <span
                        className="wb-mono min-w-0 flex-1 truncate"
                        style={{
                          color:
                            step.status === 'error'
                              ? 'var(--md-sys-color-error)'
                              : 'var(--md-sys-color-on-surface-variant)',
                        }}
                        title={step.target}
                      >
                        {step.target}
                      </span>
                    </div>
                  ))
                )}
              </details>

              {/* Row 4: Footer Step Count + Jump to Right Members Tab */}
              <div
                className="flex items-center justify-between gap-2 border-t pt-1.5 text-[11px]"
                style={{
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface-variant)',
                }}
              >
                <span className="wb-tnum">
                  已执行 {activity.totalSteps} 步动作
                  {stackCount >= 2 && (
                    <span className="opacity-80">
                      {' '}
                      · 当前活跃 {activeIndex + 1}/{stackCount}
                    </span>
                  )}
                </span>

                {onOpenMembersTab && (
                  <button
                    type="button"
                    onClick={onOpenMembersTab}
                    className="m3-interactive inline-flex items-center gap-0.5 rounded-[8px] px-1.5 py-0.5 text-[11px] font-medium"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  >
                    <span>查看成员详情</span>
                    <ChevronRight size={12} />
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
