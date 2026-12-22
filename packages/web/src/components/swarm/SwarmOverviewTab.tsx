import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  AtSign,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleDashed,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import {
  formatTokensShort,
  type BoardPost,
  type ProviderCapability,
  type RoleProfile,
  type RunDetail,
  type SwarmPlanEdit,
} from '@whiteboard/protocol';
import { AgentBotAvatar } from '../../hud-bots';
import { SwarmPlanEditor } from './SwarmPlanEditor';
import { AttachmentGallery, isImageAttachment } from '../chat/AttachmentGallery';
import {
  getMemberModelLabel,
  getRoleDisplayName,
  resolveMemberReasoningDisplay,
  resolveRoleProfile,
} from '../../api/format';
import { isCapabilityWorkflow } from '../../api/swarmUi';
import { CapabilityBetaBadge } from '../CapabilityBetaBadge';
import {
  cleanHumanBriefText,
  getAwaitingExternalSeq,
  getMemberBotActivity,
  getMemberStatusLabel,
  getRoleAvatarUrl,
} from '../chat/chatUtils';
import {
  deriveThreadGroups,
  getGroupStatusLabel,
  getMemberDotStatus,
  SquareBotAvatar,
  summarizePostBody,
  type DerivedThreadGroup,
  type FlightDeltaEvent,
} from './swarmTypes';

export interface SwarmOverviewTabProps {
  runDetail: RunDetail;
  roles: RoleProfile[];
  providers: ProviderCapability[];
  flightEvents: FlightDeltaEvent[];
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onOpenThreadInBoard: (group: DerivedThreadGroup) => void;
  onOpenAllBoard: () => void;
  onOpenPostInBoard?: (seq: number) => void;
  onSelectSeq?: (seq: number) => void;
  onMentionRole?: (roleId: string) => void;
  onRetryMember?: (roleId: string) => void;
  onEditPlan?: (edit: SwarmPlanEdit) => Promise<void>;
}

export function SwarmOverviewTab({
  runDetail,
  roles,
  providers,
  flightEvents,
  theme,
  reducedMotion,
  onOpenThreadInBoard,
  onOpenAllBoard,
  onOpenPostInBoard,
  onSelectSeq,
  onMentionRole,
  onRetryMember,
  onEditPlan,
}: SwarmOverviewTabProps) {
  const isLight = theme === 'light';
  const { run, preset, members, posts } = runDetail;
  const canExecute = run.status === 'running' || run.status === 'waiting_decision';
  const isSwarm = preset?.mode === 'swarm';
  const isCapabilityRun = isCapabilityWorkflow(preset);

  const [goalExpanded, setGoalExpanded] = useState(false);
  const [showCompleted, setShowCompleted] = useState(false);
  const [compareOpen, setCompareOpen] = useState(false);
  const [compareA, setCompareA] = useState('');
  const [compareB, setCompareB] = useState('');
  const [tasksExpanded, setTasksExpanded] = useState(false);
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);

  const coordinatorRoleId =
    preset?.coordinatorRoleId ??
    members[0]?.roleId ??
    (isCapabilityRun ? 'neon' : 'tech-lead');

  const memberMap = useMemo(
    () => new Map(members.map((m) => [m.roleId, m])),
    [members],
  );
  const roleMap = useMemo(
    () => new Map(roles.map((r) => [r.roleId, r])),
    [roles],
  );

  const specPost = useMemo(
    () =>
      posts.find((p) => p.kind === 'spec') ??
      posts.find((p) => p.seq === 1 && p.authorRole === 'user') ??
      null,
    [posts],
  );
  const specText = useMemo(
    () => (specPost ? cleanHumanBriefText(specPost.body) : ''),
    [specPost],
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
        const previous = map.get(p.authorRole);
        if (!previous || p.seq > previous.seq) map.set(p.authorRole, p);
      }
    }
    return map;
  }, [posts]);

  const threads = useMemo(
    () => deriveThreadGroups(runDetail, roles),
    [runDetail, roles],
  );

  const doneThreadCount = useMemo(
    () => threads.filter((t) => t.source !== 'member' && t.status === 'done').length,
    [threads],
  );

  const workingCount = useMemo(
    () =>
      members.filter((m) => getMemberBotActivity(m, runDetail) === 'working')
        .length,
    [members, runDetail],
  );

  const coordinatorMember =
    memberMap.get(coordinatorRoleId) ?? members[0] ?? null;

  // Sort team tiles: woken/active members first, standby members after
  const teamMembers = useMemo(() => {
    const rest = members.filter((m) => m.roleId !== coordinatorMember?.roleId);
    return [...rest].sort((a, b) => {
      const aActive =
        a.materialization !== 'standby' || latestPostByRole.has(a.roleId)
          ? 0
          : 1;
      const bActive =
        b.materialization !== 'standby' || latestPostByRole.has(b.roleId)
          ? 0
          : 1;
      return aActive - bActive;
    });
  }, [members, coordinatorMember, latestPostByRole]);

  // Mini 2x2 bots for the "All" tile
  const allTileMembers = useMemo(() => {
    const ordered = [
      ...(coordinatorMember ? [coordinatorMember] : []),
      ...teamMembers,
    ];
    return ordered.slice(0, 4);
  }, [coordinatorMember, teamMembers]);

  // Recent live flight / handoff items for expandable task summary
  const recentFlows = useMemo(() => {
    const live = flightEvents
      .filter((f) => f.runId === run.runId)
      .slice(-3)
      .map((f) => ({
        key: `fl-${f.flightId}`,
        from: f.fromRoleId,
        to: f.toRoleId,
        seq: f.fromPostSeq,
        live: true,
      }));
    if (live.length > 0) return live;

    const items: Array<{
      key: string;
      from: string;
      to: string;
      seq: number;
      live: boolean;
    }> = [];
    for (let i = posts.length - 1; i >= 0 && items.length < 3; i--) {
      const p = posts[i];
      if (p.seq <= 1 || p.isDeadChain || p.status === 'retracted') continue;
      for (const m of p.mentions) {
        if (!m.startsWith('@')) continue;
        const to = m.slice(1).toLowerCase();
        if (to !== p.authorRole && memberMap.has(to)) {
          items.push({
            key: `hp-${p.seq}-${to}`,
            from: p.authorRole,
            to,
            seq: p.seq,
            live: false,
          });
          if (items.length >= 3) break;
        }
      }
    }
    return items;
  }, [flightEvents, run.runId, posts, memberMap]);

  const selectedMember = selectedRoleId
    ? memberMap.get(selectedRoleId) ?? null
    : null;
  const selectedProfile = selectedMember
    ? resolveRoleProfile(
        selectedMember.roleId,
        roles,
        selectedMember.templateRoleId,
      ) ??
      roleMap.get(selectedMember.roleId) ??
      null
    : null;
  const selectedLatestPost = selectedRoleId
    ? latestPostByRole.get(selectedRoleId) ?? null
    : null;

  const goalHeadline = run.swarmPlan?.goal || run.title;
  const showGoalSubtitle =
    Boolean(specText) && specText.trim() !== goalHeadline.trim();
  const isGoalExpandable = specText.length > 90 || specText.includes('\n');

  const images = posts.flatMap((post) => (post.status === 'active' || post.status === 'edited') && !post.isDeadChain
    ? post.attachments.filter(isImageAttachment).map((attachment) => ({ seq: post.seq, attachment, key: `${post.seq}:${attachment.id}` }))
    : []);

  const plannedThreads = threads.filter((thread) => thread.source !== 'member');
  const blockedMembers = members.filter((member) =>
    Boolean(member.statusReason?.trim()) || latestPostByRole.get(member.roleId)?.statusTag === 'blocked');
  const allDone =
    (plannedThreads.length > 0 && doneThreadCount === plannedThreads.length) ||
    run.status === 'completed';

  return (
    <div
      data-testid="swarm-overview-tab"
      className="flex-1 overflow-y-auto px-4 pb-6 pt-3.5 space-y-3"
    >
      {/* 1. GOAL Card */}
      <div
        className="rounded-[12px] border px-4 py-3.5"
        style={{
          backgroundColor: 'var(--md-sys-color-surface-container)',
          borderColor: 'var(--md-sys-color-outline-variant)',
        }}
      >
        <div
          className="text-[10.5px] font-semibold uppercase tracking-[0.08em]"
          style={{
            color: 'var(--md-sys-color-on-surface-variant)',
            opacity: 0.78,
          }}
        >
          目标
        </div>
        <div
          className="mt-1 truncate text-[14px] font-semibold leading-snug focus:whitespace-normal focus:break-words"
          title={goalHeadline} tabIndex={0}
          style={{ color: 'var(--md-sys-color-on-surface)' }}
        >
          {goalHeadline}
        </div>
        {showGoalSubtitle && (
          <div className="mt-1">
            <p
              onClick={
                isGoalExpandable ? () => setGoalExpanded((v) => !v) : undefined
              }
              className={`text-[12.5px] leading-relaxed whitespace-pre-wrap ${
                !goalExpanded ? 'line-clamp-2' : ''
              } ${isGoalExpandable ? 'cursor-pointer' : ''}`}
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              {specText}
            </p>
            {isGoalExpandable && (
              <button
                type="button"
                onClick={() => setGoalExpanded((v) => !v)}
                className="mt-1 text-[11.5px] font-medium"
                style={{ color: 'var(--md-sys-color-primary)' }}
              >
                {goalExpanded ? '收起详情' : '展开完整目标'}
              </button>
            )}
          </div>
        )}
      </div>

      {(runDetail.activeDecisions.length > 0 || threads.some((group) => group.status === 'blocked') || blockedMembers.length > 0) &&
        <section className="space-y-2 rounded-xl border p-3 text-xs" style={{ borderColor: 'var(--md-sys-color-error)' }}>
          <strong>需要关注</strong>
          {runDetail.activeDecisions.map((decision) => <button type="button" key={decision.decisionId}
            className="block w-full text-left" onClick={() => onOpenPostInBoard?.(decision.seq)}>
            待确认 #{decision.seq}：{decision.spec.question}
            {decision.spec.whyAsking && <span className="block">{decision.spec.whyAsking}</span>}
          </button>)}
          {blockedMembers.filter((member) =>
            !threads.some((group) => group.source === 'member' && group.status === 'blocked' && group.ownerRoleIds.includes(member.roleId))
          ).map((member) => {
            const post = latestPostByRole.get(member.roleId);
            const reason = member.statusReason?.trim() || (post?.statusTag === 'blocked' ? summarizePostBody(post, 110) : '');
            return <div key={member.roleId}>
              {post?.statusTag === 'blocked' && onOpenPostInBoard
                ? <button type="button" className="block w-full text-left" onClick={() => onOpenPostInBoard(post.seq)}>
                    成员受阻：{getRoleDisplayName(member.roleId, roles, member.templateRoleId)} · {reason}
                  </button>
                : <p>成员受阻：{getRoleDisplayName(member.roleId, roles, member.templateRoleId)} · {reason}</p>}
            </div>;
          })}
          {threads.filter((group) => group.status === 'blocked').map((group) => <button key={group.id}
            type="button" className="block w-full text-left" onClick={() => onOpenThreadInBoard(group)}>
            受阻：{group.title}{group.summary ? ` · ${group.summary}` : ''}
          </button>)}
        </section>}
      {images.length >= 2 && <section className="rounded-xl border p-3 text-xs" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
        <button type="button" aria-expanded={compareOpen} onClick={() => setCompareOpen(!compareOpen)}>成果截图对比</button>
        {compareOpen && <div className="mt-2 grid grid-cols-2 gap-2">
          {[compareA, compareB].map((value, index) => {
            const item = images.find((image) => image.key === value);
            return <div key={index} className="min-w-0">
              <select aria-label={index ? '选择第二张图片' : '选择第一张图片'} className="w-full"
                value={value} onChange={(event) => (index ? setCompareB : setCompareA)(event.target.value)}>
                <option value="">选择图片</option>
                {images.map((image) => <option key={image.key} value={image.key}>#{image.seq} {image.attachment.label}</option>)}
              </select>
              {item && <AttachmentGallery runId={run.runId} postSeq={item.seq} attachments={[item.attachment]} compact reducedMotion={reducedMotion} />}
            </div>;
          })}
        </div>}
      </section>}
      {isSwarm && onEditPlan && <SwarmPlanEditor key={run.runId}
        plan={run.swarmPlan} members={members} onEditPlan={onEditPlan} />}

      {/* 2. Tasks Progress Summary Accordion */}
      <div
        className="rounded-[12px] border"
        style={{
          backgroundColor: 'var(--md-sys-color-surface-container)',
          borderColor: 'var(--md-sys-color-outline-variant)',
        }}
      >
        <button
          type="button"
          onClick={() => setTasksExpanded((v) => !v)}
          className="m3-interactive flex w-full items-center justify-between gap-2.5 rounded-[12px] px-3.5 py-2.5 text-left"
        >
          <span className="flex min-w-0 items-center gap-2 text-[12.5px]">
            {allDone ? (
              <CheckCircle2
                size={15}
                className="shrink-0"
                style={{ color: 'var(--m3-status-done)' }}
              />
            ) : workingCount > 0 ? (
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  reducedMotion ? '' : 'wb-animate-breathe'
                }`}
                style={{ backgroundColor: 'var(--md-sys-color-primary)' }}
              />
            ) : (
              <CircleDashed
                size={15}
                className="shrink-0"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              />
            )}

            {plannedThreads.length > 0 ? (
              <span style={{ color: 'var(--md-sys-color-on-surface)' }}>
                已完成{' '}
                <strong className="wb-tnum font-semibold">
                  {doneThreadCount} / {plannedThreads.length}
                </strong>{' '}
                {isSwarm ? '个工作组' : '个阶段'}
                {workingCount > 0 && (
                  <span
                    className="ml-1.5 text-[11.5px]"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  >
                    · {workingCount} 位执行中
                  </span>
                )}
              </span>
            ) : (
              <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
                {workingCount > 0
                  ? `尚无任务计划 · ${workingCount} 位成员执行中`
                  : posts.length === 0
                    ? '等待输入需求'
                    : '等待主导人派发工作组'}
              </span>
            )}
          </span>

          <ChevronDown
            size={15}
            className="shrink-0"
            style={{
              color: 'var(--md-sys-color-on-surface-variant)',
              transform: tasksExpanded ? 'rotate(180deg)' : 'rotate(0deg)',
              transition: reducedMotion ? 'none' : 'transform 180ms ease',
            }}
          />
        </button>

        <div
          className="wb-accordion"
          data-collapsed={tasksExpanded ? 'false' : 'true'}
        >
          <div className="wb-accordion-inner">
            <div
              className="space-y-2 border-t px-3.5 py-2.5 text-[12px]"
              style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
            >
              {threads.map((t) => (
                <div
                  key={t.id}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="flex min-w-0 items-center gap-2">
                    {t.status === 'done' ? (
                      <CheckCircle2
                        size={13}
                        className="shrink-0"
                        style={{ color: 'var(--m3-status-done)' }}
                      />
                    ) : t.status === 'blocked' ? (
                      <AlertTriangle
                        size={13}
                        className="shrink-0"
                        style={{ color: 'var(--md-sys-color-error)' }}
                      />
                    ) : (
                      <CircleDashed
                        size={13}
                        className="shrink-0"
                        style={{
                          color:
                            canExecute && t.status === 'in_progress'
                              ? 'var(--md-sys-color-primary)'
                              : 'var(--md-sys-color-on-surface-variant)',
                        }}
                      />
                    )}
                    <span className="truncate">{t.title}</span>
                  </span>
                  <span
                    className="shrink-0 text-[11px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {t.ownerRoleIds
                      .map((r) =>
                        getRoleDisplayName(
                          r,
                          roles,
                          memberMap.get(r)?.templateRoleId,
                        ),
                      )
                      .join('、')}
                  </span>
                </div>
              ))}

              {recentFlows.length > 0 && (
                <div
                  className="space-y-1 border-t pt-2"
                  style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
                >
                  <div
                    className="text-[11px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    最近消息流转
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {recentFlows.map((fl) => (
                      <button
                        key={fl.key}
                        type="button"
                        onClick={() => onSelectSeq?.(fl.seq)}
                        className="m3-interactive inline-flex items-center gap-1 rounded-[8px] border px-2 py-0.5 text-[11px]"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-surface-container-low)',
                          borderColor: fl.live
                            ? 'var(--md-sys-color-primary)'
                            : 'var(--md-sys-color-outline-variant)',
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                      >
                        <span>
                          {getRoleDisplayName(
                            fl.from,
                            roles,
                            memberMap.get(fl.from)?.templateRoleId,
                          )}
                        </span>
                        <ArrowRight
                          size={10}
                          style={{ color: 'var(--md-sys-color-primary)' }}
                        />
                        <span>
                          {getRoleDisplayName(
                            fl.to,
                            roles,
                            memberMap.get(fl.to)?.templateRoleId,
                          )}
                        </span>
                        <span
                          className="wb-mono text-[10px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          #{fl.seq}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 3. Threads / Workgroups Section */}
      {threads.length > 0 && (
        <div className="pt-2 space-y-2.5">
          <div
            className="text-[12px] font-medium"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {isSwarm ? (plannedThreads.length ? '工作组' : '成员动态（尚无任务计划）') : '协作阶段'}
          </div>

          {doneThreadCount > 0 && <button type="button" className="text-xs" aria-expanded={showCompleted}
            onClick={() => setShowCompleted(!showCompleted)}>{showCompleted ? '收起' : '显示'}已完成（{doneThreadCount}）</button>}
          <div className="space-y-2">
            {[...threads].filter((group) => group.source === 'member' || showCompleted || group.status !== 'done')
              .sort((a, b) => Number(b.status === 'blocked') - Number(a.status === 'blocked')).map((group) => {
              const inProgress = canExecute && group.status === 'in_progress';
              const dotColor =
                group.status === 'done'
                  ? 'var(--m3-status-done)'
                  : group.status === 'blocked'
                    ? 'var(--md-sys-color-error)'
                    : inProgress
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline)';

              const ratio =
                group.totalCount > 0
                  ? Math.min(1, Math.max(0, group.doneCount / group.totalCount))
                  : 0;

              return (
                <button
                  key={group.id}
                  type="button"
                  data-testid={`swarm-group-${group.id}`}
                  onClick={() => onOpenThreadInBoard(group)}
                  className="m3-interactive block w-full rounded-[12px] border px-3.5 py-3 text-left"
                  style={{
                    backgroundColor: 'var(--md-sys-color-surface-container)',
                    borderColor:
                      inProgress
                        ? 'color-mix(in srgb, var(--md-sys-color-primary) 50%, var(--md-sys-color-outline-variant))'
                        : 'var(--md-sys-color-outline-variant)',
                  }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span
                        className={`h-[7px] w-[7px] shrink-0 rounded-full ${
                          inProgress && !reducedMotion
                            ? 'wb-animate-breathe'
                            : ''
                        }`}
                        style={{ backgroundColor: dotColor }}
                      />
                      <span
                        className="truncate text-[13px] font-semibold"
                        style={{ color: 'var(--md-sys-color-on-surface)' }}
                      >
                        {group.title}
                      </span>
                      <span
                        className="shrink-0 text-[11.5px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {group.source === 'member' && group.status === 'done'
                          ? '最近报告已完成'
                          : group.status === 'in_progress' && !canExecute
                            ? run.status === 'paused' ? '已暂停' : '未完成'
                            : getGroupStatusLabel(group.status)}
                      </span>
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {group.source !== 'member' && <>
                      <span
                        className="h-1 w-7 overflow-hidden rounded-full"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-surface-container-highest)',
                        }}
                        aria-hidden="true"
                      >
                        <span
                          className="block h-full w-full origin-left rounded-full"
                          style={{
                            backgroundColor:
                              group.status === 'done'
                                ? 'var(--m3-status-done)'
                                : 'var(--md-sys-color-primary)',
                            transform: `scaleX(${ratio})`,
                            transition: reducedMotion
                              ? 'none'
                              : 'transform 220ms ease-out',
                          }}
                        />
                      </span>
                      <span
                        className="wb-tnum text-[11.5px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {group.doneCount}/{group.totalCount}
                      </span>
                      </>}
                      <ChevronRight
                        size={13}
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                          opacity: 0.75,
                        }}
                      />
                    </div>
                  </div>

                  {group.summary && (
                    <p
                      className="mt-1.5 line-clamp-2 pl-[15px] text-[12px] leading-snug"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {group.summary}
                    </p>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 4. The Team Section */}
      <div className="pt-2 space-y-2.5">
        <div
          className="flex items-center gap-1.5 text-[12px] font-medium"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          <span>{isCapabilityRun ? '能力卡团队' : '团队'}</span>
          {isCapabilityRun && (
            <CapabilityBetaBadge
              size="xs"
              testId="swarm-overview-capability-beta"
            />
          )}
        </div>

        {/* Coordinator Hero Card */}
        {coordinatorMember && (
          <button
            type="button"
            onClick={() =>
              setSelectedRoleId((cur) =>
                cur === coordinatorMember.roleId
                  ? null
                  : coordinatorMember.roleId,
              )
            }
            className="m3-interactive flex w-full items-center gap-3 rounded-[14px] border p-3 text-left"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderColor:
                selectedRoleId === coordinatorMember.roleId
                  ? 'var(--md-sys-color-primary)'
                  : 'var(--md-sys-color-outline-variant)',
            }}
          >
            <SquareBotAvatar
              client={coordinatorMember.effectiveClient}
              avatarUrl={getRoleAvatarUrl(coordinatorMember.roleId, roles)}
              name={getRoleDisplayName(coordinatorMember.roleId, roles)}
              size={46}
              botSize={28}
              radius={12}
              activity={getMemberBotActivity(coordinatorMember, runDetail)}
              isLight={isLight}
              reducedMotion={reducedMotion}
              statusDot={getMemberDotStatus(coordinatorMember, runDetail)}
              selected={selectedRoleId === coordinatorMember.roleId}
            />

            <div className="min-w-0 flex-1">
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <span
                    className="truncate text-[13.5px] font-semibold"
                    style={{ color: 'var(--md-sys-color-on-surface)' }}
                  >
                    {getRoleDisplayName(coordinatorMember.roleId, roles)}
                  </span>
                  <span
                    className="shrink-0 text-[11.5px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {isSwarm ? '主导人' : `@${coordinatorMember.roleId}`}
                  </span>
                  {isCapabilityRun && (
                    <span
                      className="wb-mono truncate text-[10.5px]"
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                      title={getMemberModelLabel(coordinatorMember, providers)}
                    >
                      {getMemberModelLabel(coordinatorMember, providers)}
                    </span>
                  )}
                  {(() => {
                    const coordDisplay = resolveMemberReasoningDisplay(
                      coordinatorMember,
                      roleMap.get(coordinatorMember.roleId)?.reasoningEffort,
                    );
                    if (!coordDisplay) return null;
                    return (
                      <span
                        className="wb-mono shrink-0 rounded-[5px] px-1.5 py-0.5 text-[10px] font-medium"
                        style={{
                          backgroundColor: coordDisplay.degraded
                            ? 'var(--m3-status-waiting-container)'
                            : 'var(--md-sys-color-surface-container-high)',
                          color: coordDisplay.degraded
                            ? 'var(--m3-status-waiting)'
                            : 'var(--md-sys-color-on-surface-variant)',
                        }}
                        title={coordDisplay.tooltip}
                      >
                        {coordDisplay.badgeLabel}
                      </span>
                    );
                  })()}
                </div>

                <span
                  className="shrink-0 text-[11px]"
                  style={{
                    color:
                      getMemberBotActivity(coordinatorMember, runDetail) ===
                      'working'
                        ? 'var(--md-sys-color-primary)'
                        : 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  {getMemberStatusLabel(
                    coordinatorMember,
                    getMemberBotActivity(coordinatorMember, runDetail),
                  )}
                </span>
              </div>

              {isCapabilityRun &&
                roleMap.get(coordinatorMember.roleId)?.responsibilities && (
                  <div
                    className="mt-0.5 truncate text-[11.5px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    title={`擅长：${roleMap.get(coordinatorMember.roleId)!.responsibilities}`}
                  >
                    擅长：{roleMap.get(coordinatorMember.roleId)!.responsibilities}
                  </div>
                )}

              <div
                className="mt-0.5 truncate text-[12px]"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {coordinatorMember.currentActivity ||
                  (latestPostByRole.get(coordinatorMember.roleId)
                    ? summarizePostBody(
                        latestPostByRole.get(coordinatorMember.roleId)!,
                        64,
                      )
                    : !isCapabilityRun
                      ? roleMap.get(coordinatorMember.roleId)
                          ?.responsibilities || '统筹任务拆解与团队协作交付'
                      : '统筹任务拆解与模型能力调度')}
              </div>
            </div>
          </button>
        )}

        {/* Horizontal Rounded-Square Member Tiles (All + Team) */}
        <div className="flex flex-wrap items-start gap-2.5 pt-0.5">
          {/* "All" 2x2 Tile */}
          <button
            type="button"
            onClick={() => {
              setSelectedRoleId(null);
              onOpenAllBoard();
            }}
            className="group flex w-[54px] flex-col items-center gap-1 text-center"
            title="查看全部成员的看板消息"
          >
            <div
              className="m3-interactive grid h-[46px] w-[46px] grid-cols-2 place-items-center gap-0.5 rounded-[12px] p-1.5"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container)',
                border:
                  selectedRoleId === null
                    ? '1.5px solid var(--md-sys-color-on-surface-variant)'
                    : '1px solid var(--md-sys-color-outline-variant)',
              }}
            >
              {allTileMembers.map((m) => (
                <AgentBotAvatar
                  key={m.roleId}
                  client={m.effectiveClient}
                  size={15}
                  activity="idle"
                  light={isLight}
                  reducedMotion
                />
              ))}
            </div>
            <span
              className="w-full truncate text-[11px] font-medium"
              style={{
                color:
                  selectedRoleId === null
                    ? 'var(--md-sys-color-on-surface)'
                    : 'var(--md-sys-color-on-surface-variant)',
              }}
            >
              全部
            </span>
          </button>

          {/* Individual Team Member Tiles */}
          {teamMembers.map((m) => {
            const act = getMemberBotActivity(m, runDetail);
            const name = getRoleDisplayName(m.roleId, roles, m.templateRoleId);
            const isSelected = selectedRoleId === m.roleId;
            const isStandby =
              m.materialization === 'standby' && !latestPostByRole.has(m.roleId);

            const prof = resolveRoleProfile(m.roleId, roles, m.templateRoleId);
            const tileModel = isCapabilityRun
              ? getMemberModelLabel(m, providers)
              : null;

            return (
              <button
                key={m.roleId}
                type="button"
                data-testid={`swarm-roster-${m.roleId}`}
                onClick={() =>
                  setSelectedRoleId((cur) =>
                    cur === m.roleId ? null : m.roleId,
                  )
                }
                className="group flex w-[54px] flex-col items-center gap-1 text-center"
                title={
                  isCapabilityRun
                    ? `${name} (@${m.roleId}) · ${tileModel} · ${getMemberStatusLabel(m, act)}${prof?.responsibilities ? `\n擅长：${prof.responsibilities}` : ''}`
                    : `${name} (@${m.roleId}) · ${getMemberStatusLabel(m, act)}`
                }
              >
                <SquareBotAvatar
                  client={m.effectiveClient}
                  avatarUrl={getRoleAvatarUrl(
                    m.roleId,
                    roles,
                    m.templateRoleId,
                  )}
                  name={name}
                  size={46}
                  botSize={27}
                  radius={12}
                  activity={act}
                  isLight={isLight}
                  reducedMotion={reducedMotion}
                  statusDot={getMemberDotStatus(m, runDetail)}
                  selected={isSelected}
                  dimmed={isStandby && !isSelected}
                />
                <span
                  className="w-full truncate text-[11px]"
                  style={{
                    color: isSelected
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-on-surface-variant)',
                    fontWeight: isSelected ? 600 : 400,
                  }}
                >
                  {name}
                </span>
              </button>
            );
          })}
        </div>

        {/* Selected Member Quick Inspector Card */}
        <div
          className="wb-accordion"
          data-collapsed={selectedMember ? 'false' : 'true'}
        >
          <div className="wb-accordion-inner">
            {selectedMember && (
              <div
                data-testid="swarm-member-inspector"
                className="mt-1 space-y-2 rounded-[12px] border p-3"
                style={{
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span className="text-[12.5px] font-semibold">
                        {getRoleDisplayName(
                          selectedMember.roleId,
                          roles,
                          selectedMember.templateRoleId,
                        )}
                      </span>
                      <span
                        className="wb-mono text-[11px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        @{selectedMember.roleId}
                      </span>
                      {(selectedMember.effectiveSandboxMode ??
                        selectedProfile?.sandboxMode) === 'read-only' && (
                        <span
                          className="rounded-[5px] px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor:
                              'var(--md-sys-color-surface-container-high)',
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          只读
                        </span>
                      )}
                    </div>
                    <div
                      className="wb-mono mt-0.5 text-[10.5px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {getMemberModelLabel(selectedMember, providers)}
                      {(() => {
                        const effDisplay = resolveMemberReasoningDisplay(
                          selectedMember,
                          selectedProfile?.reasoningEffort,
                        );
                        if (!effDisplay) return null;
                        return (
                          <>
                            {' · '}
                            <span
                              title={effDisplay.tooltip}
                              style={
                                effDisplay.degraded
                                  ? { color: 'var(--m3-status-waiting)' }
                                  : undefined
                              }
                            >
                              {effDisplay.badgeLabel}
                            </span>
                          </>
                        );
                      })()}
                      {selectedMember.tokensTotal > 0
                        ? ` · ${formatTokensShort(selectedMember.tokensTotal)} tok`
                        : ''}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5">
                    {selectedMember.statusReason && onRetryMember && (
                      <button
                        type="button"
                        onClick={() => onRetryMember(selectedMember.roleId)}
                        className="m3-interactive inline-flex h-7 items-center gap-1 rounded-[10px] px-2.5 text-[11px] font-medium"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-error-container)',
                          color: 'var(--md-sys-color-on-error-container)',
                        }}
                      >
                        <RefreshCw size={11} />
                        <span>重试</span>
                      </button>
                    )}
                    {onMentionRole && (
                      <button
                        type="button"
                        onClick={() => onMentionRole(selectedMember.roleId)}
                        className="m3-interactive inline-flex h-7 items-center gap-1 rounded-[10px] px-2.5 text-[11px] font-medium"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-primary-container)',
                          color: 'var(--md-sys-color-on-primary-container)',
                        }}
                      >
                        <AtSign size={11} />
                        <span>点名调度</span>
                      </button>
                    )}
                  </div>
                </div>

                {isCapabilityRun && selectedProfile?.responsibilities && (
                  <div
                    data-testid="swarm-inspector-strengths"
                    className="text-[11.5px] leading-snug"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    擅长：{selectedProfile.responsibilities}
                  </div>
                )}

                {selectedMember.statusReason ? (
                  <div
                    className="text-[11.5px]"
                    style={{ color: 'var(--md-sys-color-error)' }}
                  >
                    异常：{selectedMember.statusReason}
                  </div>
                ) : getAwaitingExternalSeq(selectedMember) !== null ? (
                  <button
                    type="button"
                    onClick={() =>
                      onSelectSeq?.(getAwaitingExternalSeq(selectedMember)!)
                    }
                    className="text-left text-[11.5px] font-medium hover:underline"
                    style={{ color: 'var(--m3-status-waiting)' }}
                  >
                    待原会话拉取 (#{getAwaitingExternalSeq(selectedMember)})
                  </button>
                ) : selectedMember.currentActivity ? (
                  <div
                    className="text-[11.5px]"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  >
                    当前工作：{selectedMember.currentActivity}
                  </div>
                ) : !isCapabilityRun && selectedProfile?.responsibilities ? (
                  <div
                    className="text-[11.5px] leading-snug"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {selectedProfile.responsibilities}
                  </div>
                ) : null}

                {selectedLatestPost ? (
                  <button
                    type="button"
                    onClick={() => onSelectSeq?.(selectedLatestPost.seq)}
                    className="m3-interactive flex w-full items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[11.5px]"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-surface-container-low)',
                    }}
                  >
                    <span className="min-w-0 flex-1 truncate">
                      <span
                        className="wb-mono mr-1.5 font-semibold"
                        style={{ color: 'var(--md-sys-color-primary)' }}
                      >
                        #{selectedLatestPost.seq}
                      </span>
                      {summarizePostBody(selectedLatestPost, 72)}
                    </span>
                    <ExternalLink
                      size={12}
                      className="shrink-0 opacity-70"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    />
                  </button>
                ) : (
                  <div
                    className="text-[11px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    待命中（尚未唤醒产出，不消耗额度）
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
