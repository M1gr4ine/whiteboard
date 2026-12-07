import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  ChevronRight,
  Eye,
  Minus,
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
  const [collapsed, setCollapsed] = useState(false);
  const prevRunIdRef = useRef<string>(runDetail.run.runId);
  const hadWorkingRef = useRef<boolean>(entries.length > 0);

  // Reset collapse & focus cleanly when switching sessions or restarting after full idle
  useEffect(() => {
    if (prevRunIdRef.current !== runDetail.run.runId) {
      prevRunIdRef.current = runDetail.run.runId;
      setCollapsed(false);
      setFocusedRoleId(entries[0]?.member.roleId ?? null);
      hadWorkingRef.current = entries.length > 0;
      return;
    }

    if (!hadWorkingRef.current && entries.length > 0) {
      setCollapsed(false);
    }
    hadWorkingRef.current = entries.length > 0;
  }, [runDetail.run.runId, entries]);

  const effectiveFocusedRoleId = useMemo(
    () => resolveNextFocusedRoleId(focusedRoleId, entries),
    [focusedRoleId, entries],
  );

  useEffect(() => {
    if (effectiveFocusedRoleId !== focusedRoleId) {
      setFocusedRoleId(effectiveFocusedRoleId);
    }
  }, [effectiveFocusedRoleId, focusedRoleId]);

  const now = useNowTick(entries.length > 0 && !collapsed, 1000);

  if (entries.length === 0 || !effectiveFocusedRoleId) {
    return null;
  }

  const activeIndex = Math.max(
    0,
    entries.findIndex((e) => e.member.roleId === effectiveFocusedRoleId),
  );
  const activeEntry = entries[activeIndex] ?? entries[0];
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
  const stackCount = entries.length;

  return (
    <section
      data-testid="live-working-folder-stack"
      aria-label="成员实时工作动态"
      className="ml-0 w-full pl-0 select-none"
    >
      {/* Top Folder Avatar Ears Row — leftmost ear strictly 0px flush with card left border */}
      <div
        role="tablist"
        aria-label="当前执行成员切换"
        className="ml-0 flex flex-wrap items-end pl-0"
      >
        {entries.map((entry, idx) => {
          const itemMember = entry.member;
          const itemActivity = entry.activity;
          const isActive = itemMember.roleId === activeEntry.member.roleId;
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
          const phaseText = PHASE_LABELS[itemActivity.phase];

          return (
            <div
              key={itemMember.roleId}
              className={`group relative ${idx === 0 ? 'ml-0' : '-ml-1.5'}`}
            >
              {/* Above-ear Role Tooltip Pill (hover/focus for inactive ears) */}
              {(!isActive || collapsed) && (
                <div
                  role="tooltip"
                  className={`wb-folder-tooltip pointer-events-none absolute bottom-full z-40 mb-1.5 flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2.5 py-1 text-[11px] font-medium ${
                    idx === 0 ? 'left-0' : 'left-1/2 -translate-x-1/2'
                  }`}
                  style={{
                    backgroundColor: 'var(--md-sys-color-surface-container-high)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                    boxShadow: 'var(--md-sys-elevation-level1)',
                  }}
                >
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full"
                    style={{ backgroundColor: meta.color }}
                    aria-hidden="true"
                  />
                  <span>
                    {roleName} · {meta.shortLabel} · {phaseText}
                  </span>
                </div>
              )}

              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                data-testid={`live-folder-tab-${itemMember.roleId}`}
                aria-label={`${roleName} · ${meta.shortLabel} · ${phaseText}`}
                onClick={() => {
                  setFocusedRoleId(itemMember.roleId);
                  if (collapsed) {
                    setCollapsed(false);
                  }
                }}
                className={`relative flex items-center gap-1.5 overflow-hidden border text-left ${
                  collapsed
                    ? 'rounded-[14px] px-2.5 py-1.5'
                    : isActive
                      ? 'z-30 -mb-px rounded-t-[14px] border-b-0 px-3 pb-2 pt-2'
                      : 'wb-folder-ear z-10 -mb-1 rounded-t-[14px] border-b-0 px-2.5 pb-2.5 pt-2 group-hover:z-[15] focus-visible:z-[15]'
                }`}
                style={{
                  backgroundColor:
                    collapsed && isActive
                      ? 'var(--md-sys-color-surface-container-high)'
                      : isActive
                        ? 'var(--md-sys-color-surface-container)'
                        : 'var(--md-sys-color-surface-container-low)',
                  borderColor:
                    collapsed && isActive
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline-variant)',
                }}
              >
                {/* Option A: Top Index Crest vendor accent bar flush inside top edge */}
                <span
                  aria-hidden="true"
                  className={`pointer-events-none absolute inset-x-0 top-0 ${
                    isActive
                      ? 'opacity-100'
                      : 'opacity-75 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100'
                  }`}
                  style={{
                    height: isActive ? 3 : 2.5,
                    backgroundColor: meta.color,
                  }}
                />

                <ChatAvatar
                  client={itemMember.effectiveClient}
                  avatarUrl={avatarUrl}
                  name={roleName}
                  frameSize={24}
                  botSize={16}
                  activity="working"
                  isLight={isLight}
                  reducedMotion={reducedMotion}
                  borderColor={meta.color}
                />

                {isActive && !collapsed && (
                  <>
                    <span
                      className="max-w-[120px] truncate text-[12.5px] font-semibold"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      {roleName}
                    </span>
                    <span
                      className="shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none"
                      style={{
                        backgroundColor: `color-mix(in srgb, ${meta.color} ${isLight ? '14%' : '20%'}, transparent)`,
                        color: meta.color,
                      }}
                    >
                      {meta.shortLabel}
                    </span>
                  </>
                )}
              </button>
            </div>
          );
        })}

        {collapsed && (
          <button
            type="button"
            data-testid="live-folder-expand-chip"
            onClick={() => setCollapsed(false)}
            className="m3-interactive ml-2 inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-[11.5px] font-medium"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderColor: 'var(--md-sys-color-outline-variant)',
              color: 'var(--md-sys-color-on-surface-variant)',
            }}
          >
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                reducedMotion ? '' : 'wb-animate-breathe'
              }`}
              style={{ backgroundColor: activeMeta.color }}
              aria-hidden="true"
            />
            <span className="wb-tnum">
              {stackCount} 位执行中 · 点击展开
            </span>
          </button>
        )}
      </div>

      {/* Collapsible Folder Body + Stacked Paper Bottom Edges */}
      <div
        className="wb-accordion"
        data-collapsed={collapsed ? 'true' : 'false'}
      >
        <div className="wb-accordion-inner">
          <div
            className={
              stackCount >= 3 ? 'pb-2.5' : stackCount >= 2 ? 'pb-1.5' : ''
            }
          >
            <div className="relative">
            {/* Stacked paper layer 2 (bottom-only peek, left wall stays razor-straight) */}
            {stackCount >= 3 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-3 -bottom-2 z-0 h-3 rounded-b-2xl border border-t-0 opacity-70"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              />
            )}

            {/* Stacked paper layer 1 (bottom-only peek) */}
            {stackCount >= 2 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-x-1.5 -bottom-1 z-10 h-3 rounded-b-2xl border border-t-0"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              />
            )}

            {/* Main Foreground Folder Card (z-20, rounded-tl-none flush with leftmost ear) */}
            <div
              data-testid="live-working-folder-card"
              className="relative z-20 rounded-2xl rounded-tl-none border px-3.5 py-3"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container)',
                borderColor: 'var(--md-sys-color-outline-variant)',
              }}
            >
              <div key={activeEntry.member.roleId} className="wb-folder-switch space-y-2.5">
                {/* Row 1: Meta Line (Role + Permissions + Model/Effort | Phase + Elapsed + Collapse) */}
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
                      {PHASE_LABELS[activity.phase]}
                    </span>
                    <span
                      data-testid="live-folder-elapsed"
                      className="wb-mono wb-tnum text-[11px]"
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    >
                      {formatElapsedClock(now - activity.startedAtMs)}
                    </span>
                    <button
                      type="button"
                      data-testid="live-folder-collapse-btn"
                      onClick={() => setCollapsed(true)}
                      className="m3-interactive flex h-6 w-6 items-center justify-center rounded-full"
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                      title="收起为头像耳条"
                      aria-label="收起实时动态"
                    >
                      <Minus size={13} />
                    </button>
                  </div>
                </div>

                {/* Row 2: 1-Line Live Thought Summary */}
                <div
                  data-testid="live-folder-thought-line"
                  className="flex items-center gap-2 rounded-xl px-3 py-2 text-[12.5px]"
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
                      reducedMotion ? '' : 'wb-animate-breathe'
                    }`}
                    style={{ backgroundColor: activeMeta.color }}
                  />
                  <span className="min-w-0 flex-1 truncate">
                    {activity.thoughtLine}
                  </span>
                </div>

                {/* Row 3: Latest 3 Structured Tool Action Steps */}
                <div
                  data-testid="live-folder-steps"
                  className="space-y-1.5 px-0.5"
                >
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
                </div>

                {/* Row 4: Footer Step Count + Jump to Right Members Tab */}
                <div
                  className="flex items-center justify-between gap-2 border-t pt-2 text-[11px]"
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
        </div>
      </div>
    </section>
  );
}
