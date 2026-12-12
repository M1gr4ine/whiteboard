import { useMemo, useState } from 'react';
import {
  AtSign,
  ChevronDown,
  ChevronRight,
  Eye,
  MessageSquare,
  RefreshCw,
  Search,
  X,
} from 'lucide-react';
import {
  formatTokensShort,
  type BoardPost,
  type BoardRunMember,
  type MemberLiveActivity,
  type ProviderCapability,
  type RoleProfile,
  type RunDetail,
} from '@whiteboard/protocol';
import {
  getMemberModelLabel,
  getRoleDisplayName,
  resolveMemberReasoningDisplay,
  resolveRoleProfile,
} from '../../api/format';
import { isCapabilityWorkflow } from '../../api/swarmUi';
import { CapabilityBetaBadge } from '../CapabilityBetaBadge';
import {
  getAwaitingExternalSeq,
  getMemberBotActivity,
  getRoleAvatarUrl,
} from '../chat/chatUtils';
import {
  getMemberDotStatus,
  formatDurationSpan,
  SquareBotAvatar,
  summarizePostBody,
} from './swarmTypes';

export interface SwarmMembersTabProps {
  runDetail: RunDetail;
  roles: RoleProfile[];
  providers: ProviderCapability[];
  liveActivities?: Record<string, MemberLiveActivity>;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onFilterBoardByRole: (roleId: string, label: string) => void;
  onTrackRole?: (roleId: string, label: string) => void;
  onSelectSeq?: (seq: number) => void;
  onMentionRole?: (roleId: string) => void;
  onRetryMember?: (roleId: string) => void;
}

export function SwarmMembersTab({
  runDetail,
  roles,
  providers,
  liveActivities,
  theme,
  reducedMotion,
  onFilterBoardByRole,
  onTrackRole,
  onSelectSeq,
  onMentionRole,
  onRetryMember,
}: SwarmMembersTabProps) {
  const isLight = theme === 'light';
  const { preset, members, posts } = runDetail;
  const isSwarm = preset?.mode === 'swarm';
  const isCapabilityRun = isCapabilityWorkflow(preset);
  const [query, setQuery] = useState('');
  const [detailRoleId, setDetailRoleId] = useState<string | null>(null);
  const [standbyOpen, setStandbyOpen] = useState(false);
  const showStandby = Boolean(query.trim()) || standbyOpen;

  const coordinatorRoleId =
    preset?.coordinatorRoleId ??
    members[0]?.roleId ??
    (isCapabilityRun ? 'neon' : 'tech-lead');

  const roleMap = useMemo(
    () => new Map(roles.map((r) => [r.roleId, r])),
    [roles],
  );

  const latestPostByRole = useMemo(() => {
    const map = new Map<string, BoardPost>();
    for (const p of posts) {
      if (
        p.seq > 1 &&
        !p.isDeadChain &&
        p.supersededBySeq === null &&
        (p.status === 'active' || p.status === 'edited')
      ) {
        map.set(p.authorRole, p);
      }
    }
    return map;
  }, [posts]);

  const matchesQuery = (m: BoardRunMember): boolean => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const name = getRoleDisplayName(
      m.roleId,
      roles,
      m.templateRoleId,
    ).toLowerCase();
    const prof = resolveRoleProfile(m.roleId, roles, m.templateRoleId);
    const model = getMemberModelLabel(m, providers).toLowerCase();
    const effort = (
      m.appliedReasoningEffort ??
      m.effectiveReasoningEffort ??
      prof?.reasoningEffort ??
      ''
    ).toLowerCase();
    return (
      m.roleId.toLowerCase().includes(q) ||
      Boolean(m.templateRoleId?.toLowerCase().includes(q)) ||
      name.includes(q) ||
      model.includes(q) ||
      effort.includes(q) ||
      Boolean(prof?.responsibilities?.toLowerCase().includes(q)) ||
      Boolean(prof?.title?.toLowerCase().includes(q))
    );
  };

  const coordinatorMember = useMemo(() => {
    const found =
      members.find((m) => m.roleId === coordinatorRoleId) ?? members[0] ?? null;
    return found && matchesQuery(found) ? found : null;
  }, [members, coordinatorRoleId, query, roles, providers, roleMap]);

  const { activeTeam, attentionTeam, standbyTeam } = useMemo(() => {
    const rest = members.filter(
      (m) =>
        m.roleId !== (preset?.coordinatorRoleId ?? members[0]?.roleId) &&
        matchesQuery(m),
    );
    const active: BoardRunMember[] = [];
    const standby: BoardRunMember[] = [];

    for (const m of rest) {
      if (
        m.materialization !== 'standby' ||
        latestPostByRole.has(m.roleId) ||
        Boolean(m.statusReason)
      ) {
        active.push(m);
      } else {
        standby.push(m);
      }
    }
    const attention = (member: BoardRunMember) => Boolean(member.statusReason) ||
      member.materialization === 'needs_attention' || getAwaitingExternalSeq(member) !== null ||
      latestPostByRole.get(member.roleId)?.statusTag === 'blocked';
    return { activeTeam: active.filter(m => !attention(m)), attentionTeam: active.filter(attention), standbyTeam: standby };
  }, [members, preset?.coordinatorRoleId, latestPostByRole, query, roles, providers, roleMap]);

  const renderMemberRow = (
    member: BoardRunMember,
    isCoordinatorRow = false,
  ) => {
    const prof =
      resolveRoleProfile(member.roleId, roles, member.templateRoleId) ??
      roleMap.get(member.roleId);
    const act = getMemberBotActivity(member, runDetail);
    const displayName = getRoleDisplayName(
      member.roleId,
      roles,
      member.templateRoleId,
    );
    const modelLabel = getMemberModelLabel(member, providers);
    const awaitingSeq = getAwaitingExternalSeq(member);
    const reasoningDisplay = resolveMemberReasoningDisplay(
      member,
      prof?.reasoningEffort,
    );
    const effectiveSandbox =
      member.effectiveSandboxMode ?? prof?.sandboxMode;
    const latestPost = latestPostByRole.get(member.roleId) ?? null;
    const isStandby =
      member.materialization === 'standby' && !latestPost && !member.statusReason;
    const liveActivity =
      act === 'working' || member.materialization === 'spawning'
        ? liveActivities?.[member.roleId]
        : undefined;
    const latestLiveStep =
      liveActivity && liveActivity.steps.length > 0
        ? liveActivity.steps[liveActivity.steps.length - 1]
        : undefined;

    return (
      <div
        key={member.roleId}
        data-testid={`swarm-member-row-${member.roleId}`}
        className="group py-3"
        style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
      >
        <div className="flex items-start gap-3">
          <SquareBotAvatar
            client={member.effectiveClient}
            avatarUrl={getRoleAvatarUrl(
              member.roleId,
              roles,
              member.templateRoleId,
            )}
            name={displayName}
            size={38}
            botSize={23}
            radius={10}
            activity={act}
            isLight={isLight}
            reducedMotion={reducedMotion}
            statusDot={getMemberDotStatus(member, runDetail)}
            dimmed={isStandby}
            className="mt-0.5"
          />

          <div className="min-w-0 flex-1">
            {/* Top row: @role + specialty  |  model · effort · #seq */}
            <div className="flex items-baseline justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5 truncate">
                <span
                  className="shrink-0 text-[13px] font-semibold"
                  style={{ color: 'var(--md-sys-color-on-surface)' }}
                >
                  @{displayName}
                </span>
                {member.templateRoleId && (
                  <span
                    className="wb-mono shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px]"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-secondary-container)',
                      color: 'var(--md-sys-color-on-secondary-container)',
                    }}
                    title={`基于 @${member.templateRoleId} 并发衍生的独立会话实例`}
                  >
                    @{member.roleId}
                  </span>
                )}
                {isCapabilityRun ? (
                  <>
                    {isCoordinatorRow && (
                      <span
                        className="shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          backgroundColor: 'var(--md-sys-color-primary-container)',
                          color: 'var(--md-sys-color-on-primary-container)',
                        }}
                      >
                        主导人
                      </span>
                    )}
                    {!member.templateRoleId && (
                      <span
                        className="wb-mono shrink-0 text-[11px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        @{member.roleId}
                      </span>
                    )}
                  </>
                ) : (
                  <span
                    className="truncate text-[11.5px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {isCoordinatorRow && isSwarm
                      ? '主导人'
                      : prof?.responsibilities || `@${member.roleId}`}
                  </span>
                )}
                {member.executionMode === 'external' && (
                  <span
                    className="shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium"
                    style={{
                      backgroundColor: 'var(--md-sys-color-secondary-container)',
                      color: 'var(--md-sys-color-on-secondary-container)',
                    }}
                    title="由当前调用界面主会话直接接管，Whiteboard 不会重复拉起子进程"
                  >
                    调用界面会话
                  </span>
                )}
              </div>

              <div
                className="wb-mono flex shrink-0 items-center gap-1 text-[11px]"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                <button type="button" aria-expanded={detailRoleId === member.roleId}
                  onClick={() => setDetailRoleId(detailRoleId === member.roleId ? null : member.roleId)}>详情</button>
                {latestPost && (
                  <>
                    <span>·</span>
                    <button
                      type="button"
                      onClick={() => onSelectSeq?.(latestPost.seq)}
                      className="hover:underline"
                      style={{ color: 'var(--md-sys-color-primary)' }}
                      title={`定位到 #${latestPost.seq}`}
                    >
                      #{latestPost.seq}
                    </button>
                  </>
                )}
              </div>
            </div>

            {detailRoleId === member.roleId && <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px]">
              <span className="wb-mono min-w-0 break-all">{modelLabel}</span>
                {effectiveSandbox === 'read-only' && (
                  <span
                    className="inline-flex shrink-0 items-center gap-0.5 rounded-[5px] px-1.5 py-0.5 text-[10px]"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-surface-container-high)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                    title="只读沙箱"
                  >
                    <Eye size={10} />
                    <span>只读</span>
                  </span>
                )}
              {effectiveSandbox !== 'read-only' && <span>{effectiveSandbox === 'workspace-write' ? '可写工作区' : '权限未确定'}</span>}
                {reasoningDisplay && (
                  <span
                    data-testid={`member-effort-${member.roleId}`}
                    className="rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium"
                    style={{
                      backgroundColor: reasoningDisplay.degraded
                        ? 'var(--m3-status-waiting-container)'
                        : 'var(--md-sys-color-surface-container-high)',
                      color: reasoningDisplay.degraded
                        ? 'var(--m3-status-waiting)'
                        : 'var(--md-sys-color-on-surface-variant)',
                    }}
                    title={reasoningDisplay.tooltip}
                  >
                    {reasoningDisplay.badgeLabel}
                  </span>
                )}
            </div>}
            {detailRoleId === member.roleId && isCapabilityRun && prof?.responsibilities && (
              <div
                data-testid={`swarm-member-strengths-${member.roleId}`}
                className="mt-0.5 line-clamp-2 text-[11.5px] leading-snug"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                title={`擅长：${prof.responsibilities}`}
              >
                擅长：{prof.responsibilities}
              </div>
            )}

            {/* Second row: status / latest post summary */}
            <div className="mt-1 flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 flex-[1_1_132px] break-words text-[12px] leading-snug">
                {member.statusReason ? (
                  <span style={{ color: 'var(--md-sys-color-error)' }}>
                    异常：{member.statusReason}
                  </span>
                ) : awaitingSeq !== null ? (
                  <button
                    type="button"
                    onClick={() => onSelectSeq?.(awaitingSeq)}
                    className="text-left font-medium hover:underline"
                    style={{ color: 'var(--m3-status-waiting)' }}
                  >
                    待原会话拉取 (#{awaitingSeq})
                  </button>
                ) : liveActivity ? (
                  <div className="space-y-0.5">
                    <div
                      className="truncate font-medium"
                      style={{ color: 'var(--md-sys-color-primary)' }}
                      title={liveActivity.thoughtLine}
                    >
                      {liveActivity.thoughtLine}
                    </div>
                    <div className="text-[11px]">已记录活动时长 {formatDurationSpan(liveActivity.startedAtMs, liveActivity.updatedAtMs)}</div>
                    {latestLiveStep && (
                      <div
                        className="wb-mono truncate text-[11px]"
                        style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                        title={`${latestLiveStep.label}: ${latestLiveStep.target}`}
                      >
                        {latestLiveStep.label} · {latestLiveStep.target}
                      </div>
                    )}
                  </div>
                ) : member.currentActivity ? (
                  <span style={{ color: 'var(--md-sys-color-primary)' }}>
                    {member.currentActivity}
                  </span>
                ) : latestPost ? (
                  <span
                    className="line-clamp-2"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {summarizePostBody(latestPost, 110)}
                  </span>
                ) : (
                  <span
                    style={{
                      color: 'var(--md-sys-color-on-surface-variant)',
                      opacity: 0.72,
                    }}
                  >
                    {isStandby
                      ? '待命中 · 按需 @ 唤醒（不消耗额度）'
                      : prof?.responsibilities || '空闲'}
                  </span>
                )}
              </div>

              {/* Subtle Quick Actions */}
              <div className="flex shrink-0 flex-wrap items-center gap-1">
                {member.statusReason && onRetryMember && (
                  <button
                    type="button"
                    onClick={() => onRetryMember(member.roleId)}
                    className="m3-interactive inline-flex h-6 items-center gap-1 rounded-[8px] px-2 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--md-sys-color-error-container)',
                      color: 'var(--md-sys-color-on-error-container)',
                    }}
                    title="重试唤醒"
                  >
                    <RefreshCw size={10} />
                    <span>重试</span>
                  </button>
                )}

                {latestPost && (
                  <button
                    type="button"
                    onClick={() =>
                      onFilterBoardByRole(
                        member.roleId,
                        `成员：${displayName}`,
                      )
                    }
                    className="m3-interactive inline-flex h-6 items-center gap-1 rounded-[8px] px-2 text-[11px]"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-surface-container-high)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                    title="在看板中查看该成员记录"
                  >
                    <MessageSquare size={10} />
                    <span>记录</span>
                  </button>
                )}

                {onTrackRole && <button type="button" className="m3-interactive rounded-lg px-2 text-[11px]"
                  onClick={() => onTrackRole(member.roleId, `追踪：${displayName}`)}>追踪</button>}
                {onMentionRole && (
                  <button
                    type="button"
                    onClick={() => onMentionRole(member.roleId)}
                    className="m3-interactive inline-flex h-6 items-center gap-1 rounded-[8px] px-2 text-[11px] font-medium"
                    style={{
                      backgroundColor: 'var(--md-sys-color-primary-container)',
                      color: 'var(--md-sys-color-on-primary-container)',
                    }}
                    title={`在输入框点名 @${member.roleId}`}
                  >
                    <AtSign size={10} />
                    <span>点名</span>
                  </button>
                )}
              </div>
            </div>

            {detailRoleId === member.roleId && member.tokensTotal > 0 && (
              <div
                className="wb-mono mt-1 text-[10.5px]"
                style={{
                  color: 'var(--md-sys-color-on-surface-variant)',
                  opacity: 0.72,
                }}
              >
                累计消耗 {formatTokensShort(member.tokensTotal)} tokens
              </div>
            )}
          </div>
        </div>
      </div>
    );
  };

  const noResults =
    !coordinatorMember && attentionTeam.length === 0 && activeTeam.length === 0 && standbyTeam.length === 0;

  return (
    <div
      data-testid="swarm-members-tab"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {/* Search Members Bar */}
      <div className="shrink-0 space-y-2 px-4 pb-2 pt-3">
        {isCapabilityRun && (
          <div className="flex items-center justify-between gap-2 text-[11.5px]">
            <span className="inline-flex items-center gap-1.5 font-medium">
              <span style={{ color: 'var(--md-sys-color-on-surface)' }}>
                能力编排
              </span>
              <CapabilityBetaBadge
                size="xs"
                testId="swarm-members-capability-beta"
              />
            </span>
            <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
              按模型能力卡动态派工
            </span>
          </div>
        )}
        <div
          className="flex h-9 items-center gap-2 rounded-[10px] border px-3"
          style={{
            backgroundColor: 'var(--md-sys-color-surface-container)',
            borderColor: 'var(--md-sys-color-outline-variant)',
          }}
        >
          <Search
            size={14}
            className="shrink-0"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={
              isCapabilityRun
                ? '搜索能力卡、擅长或模型…'
                : '搜索成员、职责或模型…'
            }
            className="wb-plain-input min-w-0 flex-1 bg-transparent text-[12.5px]"
            style={{ color: 'var(--md-sys-color-on-surface)' }}
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="rounded p-0.5 opacity-70 hover:opacity-100"
              aria-label="清空搜索"
            >
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Directory */}
      <div className="flex-1 overflow-y-auto px-4 pb-6">
        {noResults ? (
          <div
            className="py-12 text-center text-[12.5px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            未找到匹配的成员
          </div>
        ) : (
          <div>
            {/* Featured Lead / Coordinator */}
            {coordinatorMember && (
              <div
                className="border-b"
                style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
              >
                {renderMemberRow(coordinatorMember, true)}
              </div>
            )}

            {attentionTeam.length > 0 && <section aria-label="需要关注的成员" className="pt-3">
              <h3 className="text-[11px] font-semibold">需要关注 · {attentionTeam.length}</h3>
              {attentionTeam.map(m => renderMemberRow(m, false))}
            </section>}
            {/* Active Team */}
            {activeTeam.length > 0 && (
              <div className="pt-3">
                <div
                  className="pb-1 text-[11px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  团队协作 · <span className="wb-tnum">{activeTeam.length}</span>
                </div>
                <div
                  className="divide-y"
                  style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
                >
                  {activeTeam.map((m) => renderMemberRow(m, false))}
                </div>
              </div>
            )}

            {/* Standby Pool */}
            {standbyTeam.length > 0 && (
              <div className="pt-3">
                <button
                  type="button"
                  aria-expanded={showStandby} disabled={Boolean(query.trim())}
                  onClick={() => setStandbyOpen((v) => !v)}
                  className="flex w-full items-center justify-between py-1 text-left text-[11px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  <span className="flex items-center gap-1">
                    {showStandby ? (
                      <ChevronDown size={12} />
                    ) : (
                      <ChevronRight size={12} />
                    )}
                    <span>
                      按需待命池 ·{' '}
                      <span className="wb-tnum">{standbyTeam.length}</span>
                    </span>
                  </span>
                </button>

                <div
                  className="wb-accordion"
                  inert={!showStandby}
                  data-collapsed={showStandby ? 'false' : 'true'}
                >
                  <div className="wb-accordion-inner">
                    <div
                      className="divide-y"
                      style={{
                        borderColor: 'var(--md-sys-color-outline-variant)',
                      }}
                    >
                      {standbyTeam.map((m) => renderMemberRow(m, false))}
                    </div>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
