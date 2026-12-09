import {
  ArrowDown,
  Check,
  Crown,
  Eye,
  GitMerge,
  ShieldCheck,
  Sparkles,
  Zap,
} from 'lucide-react';
import {
  resolveSwarmStyle,
  type BoardRunMember,
  type ProviderCapability,
  type RoleProfile,
  type StageProgress,
  type WorkflowPreset,
} from '@whiteboard/protocol';
import { AgentBotAvatar } from '../hud-bots';
import {
  getClientMeta,
  getEffectiveModelLabel,
  getRoleDisplayName,
  resolveMemberReasoningDisplay,
} from '../api/format';
import {
  getSwarmStyleLabel,
  getWorkflowPoolRoleIds,
} from '../api/swarmUi';
import { CapabilityBetaBadge } from './CapabilityBetaBadge';

export interface WorkflowPipelinePreviewProps {
  workflow: WorkflowPreset;
  roles: RoleProfile[];
  providers: ProviderCapability[];
  members?: readonly BoardRunMember[];
  stagesProgress?: StageProgress[];
  theme: 'dark' | 'light';
  compact?: boolean;
}

export function WorkflowPipelinePreview({
  workflow,
  roles,
  providers,
  members,
  stagesProgress,
  theme,
  compact = false,
}: WorkflowPipelinePreviewProps) {
  const isLight = theme === 'light';
  const progressByStageId = new Map(
    (stagesProgress ?? []).map((sp) => [sp.stage.id, sp]),
  );
  const memberByRoleId = new Map(
    (members ?? []).map((m) => [m.roleId, m]),
  );

  const swarmStyle = resolveSwarmStyle(workflow);
  if (swarmStyle !== null) {
    const isCapability = swarmStyle === 'capability';
    const coordinatorRoleId =
      workflow.coordinatorRoleId ??
      workflow.stages[0]?.roleIds[0] ??
      (isCapability ? 'neon' : 'tech-lead');
    const coordinatorProfile = roles.find((r) => r.roleId === coordinatorRoleId);
    const coordinatorClient = coordinatorProfile?.client ?? 'antigravity';
    const coordinatorModel = getEffectiveModelLabel(
      coordinatorClient,
      coordinatorProfile?.model ?? null,
      providers,
    );
    const handoff = workflow.stages[0]?.handoff ?? 'user_gate';
    const poolRoleIds = getWorkflowPoolRoleIds(workflow, roles);
    const workerRoleIds = poolRoleIds.filter((id) => id !== coordinatorRoleId);

    return (
      <div className={compact ? 'space-y-2' : 'space-y-2.5'}>
        {workflow.description && (
          <p
            className="text-[12px] leading-relaxed"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {workflow.description}
          </p>
        )}

        {/* Coordinator Hub Card */}
        <div
          className={`border ${compact ? 'px-3 py-2.5' : 'px-3.5 py-3'}`}
          style={{
            borderRadius: '14px',
            backgroundColor: 'var(--md-sys-color-surface-container)',
            borderColor: 'var(--md-sys-color-primary)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className="flex h-6 w-6 shrink-0 items-center justify-center overflow-hidden rounded-full"
                style={{
                  backgroundColor: 'var(--md-sys-color-primary-container)',
                }}
              >
                {coordinatorProfile?.avatarUrl ? (
                  <img
                    src={coordinatorProfile.avatarUrl}
                    alt={coordinatorRoleId}
                    className="h-full w-full rounded-full object-cover"
                  />
                ) : (
                  <AgentBotAvatar
                    client={coordinatorClient}
                    size={16}
                    activity="idle"
                    light={isLight}
                    reducedMotion
                  />
                )}
              </span>
              <span
                className="inline-flex items-center gap-1 text-[12.5px] font-semibold"
                style={{ color: 'var(--md-sys-color-on-surface)' }}
              >
                <Crown size={12} style={{ color: 'var(--md-sys-color-primary)' }} />
                <span>{getRoleDisplayName(coordinatorRoleId, roles)}</span>
              </span>
              <span
                className="wb-mono text-[10.5px]"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                {coordinatorModel}
              </span>
              {(() => {
                const coordMember = memberByRoleId.get(coordinatorRoleId);
                const effDisplay = resolveMemberReasoningDisplay(
                  coordMember ?? {
                    effectiveReasoningEffort:
                      coordinatorProfile?.reasoningEffort ?? null,
                    appliedReasoningEffort: undefined,
                  },
                  coordinatorProfile?.reasoningEffort,
                );
                if (!effDisplay) return null;
                return (
                  <span
                    className="rounded-[6px] px-1.5 py-0.5 text-[10px] font-medium"
                    style={{
                      backgroundColor: effDisplay.degraded
                        ? 'var(--m3-status-waiting-container)'
                        : 'var(--md-sys-color-surface-container-high)',
                      color: effDisplay.degraded
                        ? 'var(--m3-status-waiting)'
                        : 'var(--md-sys-color-on-surface-variant)',
                    }}
                    title={effDisplay.tooltip}
                  >
                    {effDisplay.badgeLabel}
                  </span>
                );
              })()}
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px] font-medium"
                style={{
                  borderRadius: '8px',
                  backgroundColor: 'var(--md-sys-color-primary-container)',
                  color: 'var(--md-sys-color-on-primary-container)',
                }}
              >
                <Sparkles size={10} />
                <span>{getSwarmStyleLabel(swarmStyle)}</span>
              </span>
              {isCapability && <CapabilityBetaBadge size="xs" />}
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px] font-medium"
                style={{
                  borderRadius: '8px',
                  backgroundColor:
                    handoff === 'user_gate'
                      ? 'var(--m3-status-waiting-container)'
                      : 'var(--md-sys-color-surface-container-high)',
                  color:
                    handoff === 'user_gate'
                      ? 'var(--m3-status-waiting)'
                      : 'var(--md-sys-color-on-surface-variant)',
                }}
              >
                {handoff === 'user_gate' ? (
                  <>
                    <ShieldCheck size={10} />
                    <span>交付人工确认</span>
                  </>
                ) : (
                  <>
                    <Zap size={10} />
                    <span>汇总自动完成</span>
                  </>
                )}
              </span>
            </div>
          </div>

          <div
            className="mt-1.5 text-[11.5px] leading-snug"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {isCapability
              ? 'Beta 测试功能：启动时仅唤醒主导人；由主导人按各模型能力卡的擅长与只读/读写权限动态派工，成员间可直接交接与返工，关键结论自动抄送主导人（未调用能力卡保持待命不耗额度）'
              : '启动时仅唤醒主导人；由主导人根据下方岗位职责自动拆解任务组、按需并行 @ 调度专家并由主导人裁决交付（未调用岗位保持待命不耗额度）'}
          </div>
          {isCapability && coordinatorProfile?.responsibilities && (
            <div
              className="mt-1 text-[11px] leading-snug"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              主导擅长：{coordinatorProfile.responsibilities}
            </div>
          )}
        </div>

        <div className="flex justify-center py-0.5" aria-hidden="true">
          <ArrowDown
            size={12}
            style={{ color: 'var(--md-sys-color-primary)', opacity: 0.75 }}
          />
        </div>

        {/* Dynamic Expert / Capability Card Pool */}
        <div
          className={`border ${compact ? 'px-3 py-2.5' : 'px-3.5 py-3'}`}
          style={{
            borderRadius: '14px',
            backgroundColor: 'var(--md-sys-color-surface-container-low)',
            borderColor: 'var(--md-sys-color-outline-variant)',
          }}
        >
          <div className="mb-2 flex items-center justify-between gap-2 text-[11px]">
            <span
              className="font-medium"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            >
              {isCapability
                ? `按需并行能力卡池 (${workerRoleIds.length} 位)`
                : `按需并行岗位专家池 (${workerRoleIds.length} 位)`}
            </span>
            <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
              {workflow.includeAllEnabledRoles
                ? isCapability
                  ? '自动同步全部已启用能力卡'
                  : '自动同步全部已启用岗位'
                : isCapability
                  ? '自定义能力卡池'
                  : '自定义岗位池'}
            </span>
          </div>

          <div className="flex flex-wrap gap-1.5">
            {workerRoleIds.map((roleId) => {
              const profile = roles.find((r) => r.roleId === roleId);
              const client = profile?.client ?? 'antigravity';
              const clientMeta = getClientMeta(client);
              const modelLabel = getEffectiveModelLabel(
                client,
                profile?.model ?? null,
                providers,
              );
              return (
                <span
                  key={roleId}
                  className="inline-flex items-center gap-1.5 border px-2 py-0.5 text-[11px]"
                  style={{
                    borderRadius: '10px',
                    backgroundColor: 'var(--md-sys-color-surface-container)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                  title={`${getRoleDisplayName(roleId, roles)} (@${roleId}) · ${clientMeta.name}/${modelLabel}\n${isCapability ? '擅长：' : '职责：'}${profile?.responsibilities ?? ''}`}
                >
                  <span className="flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden rounded-full">
                    {profile?.avatarUrl ? (
                      <img
                        src={profile.avatarUrl}
                        alt={roleId}
                        className="h-full w-full rounded-full object-cover"
                      />
                    ) : (
                      <AgentBotAvatar
                        client={client}
                        size={14}
                        activity="idle"
                        light={isLight}
                        reducedMotion
                      />
                    )}
                  </span>
                  <span className="font-medium">
                    {getRoleDisplayName(roleId, roles)}
                  </span>
                  {profile?.sandboxMode === 'read-only' && (
                    <span
                      className="inline-flex items-center gap-0.5 text-[10px]"
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    >
                      <Eye size={10} />
                      <span>只读</span>
                    </span>
                  )}
                  <span
                    className="wb-mono text-[10px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {modelLabel}
                  </span>
                  {(() => {
                    const roleMember = memberByRoleId.get(roleId);
                    const effDisplay = resolveMemberReasoningDisplay(
                      roleMember ?? {
                        effectiveReasoningEffort:
                          profile?.reasoningEffort ?? null,
                        appliedReasoningEffort: undefined,
                      },
                      profile?.reasoningEffort,
                    );
                    if (!effDisplay) return null;
                    return (
                      <span
                        className="rounded-[5px] px-1 py-0 text-[9.5px] font-medium"
                        style={{
                          backgroundColor: effDisplay.degraded
                            ? 'var(--m3-status-waiting-container)'
                            : 'var(--md-sys-color-surface-container-high)',
                          color: effDisplay.degraded
                            ? 'var(--m3-status-waiting)'
                            : 'var(--md-sys-color-on-surface-variant)',
                        }}
                        title={effDisplay.tooltip}
                      >
                        {effDisplay.shortText}
                      </span>
                    );
                  })()}
                </span>
              );
            })}
          </div>
        </div>

        <div
          className="flex items-center justify-between pt-0.5 text-[11px]"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          <span>
            {isCapability
              ? '能力编排 · Beta 测试功能（按模型能力动态派工与消息流转）'
              : '岗位编排 · Swarm 动态编排（含消息流转与工作组看板）'}
          </span>
          <span className="wb-tnum">
            {workflow.maxAutonomousTurns > 0
              ? `自驱上限 ${workflow.maxAutonomousTurns} 轮`
              : '自驱不限轮次'}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className={compact ? 'space-y-2' : 'space-y-2.5'}>
      {workflow.description && (
        <p
          className="text-[12px] leading-relaxed"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          {workflow.description}
        </p>
      )}

      <div className="space-y-1.5">
        {workflow.stages.map((stage, idx) => {
          const progress = progressByStageId.get(stage.id);
          const isParallel = stage.roleIds.length > 1;
          const isUserGate = stage.handoff === 'user_gate';
          const isLast = idx === workflow.stages.length - 1;

          const badgeBg =
            progress?.status === 'completed'
              ? 'var(--m3-status-done-container)'
              : progress?.status === 'active'
                ? 'var(--md-sys-color-primary-container)'
                : 'var(--md-sys-color-surface-container-high)';
          const badgeFg =
            progress?.status === 'completed'
              ? 'var(--m3-status-done)'
              : progress?.status === 'active'
                ? 'var(--md-sys-color-on-primary-container)'
                : 'var(--md-sys-color-on-surface-variant)';

          return (
            <div key={stage.id}>
              <div
                className={`border ${compact ? 'px-3 py-2' : 'px-3.5 py-2.5'}`}
                style={{
                  borderRadius: '14px',
                  backgroundColor:
                    progress?.status === 'active'
                      ? 'var(--md-sys-color-surface-container)'
                      : 'var(--md-sys-color-surface-container-low)',
                  borderColor:
                    progress?.status === 'active'
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline-variant)',
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="wb-tnum inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
                      style={{ backgroundColor: badgeBg, color: badgeFg }}
                    >
                      {progress?.status === 'completed' ? (
                        <Check size={11} strokeWidth={2.6} />
                      ) : (
                        idx + 1
                      )}
                    </span>
                    <span
                      className="truncate text-[12.5px] font-medium"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      {stage.title}
                    </span>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {isParallel && (
                      <span
                        className="inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px] font-medium"
                        style={{
                          borderRadius: '8px',
                          backgroundColor:
                            'var(--md-sys-color-tertiary-container)',
                          color: 'var(--md-sys-color-on-tertiary-container)',
                        }}
                      >
                        <GitMerge size={10} />
                        <span>并行汇合</span>
                      </span>
                    )}
                    <span
                      className="inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px] font-medium"
                      style={{
                        borderRadius: '8px',
                        backgroundColor: isUserGate
                          ? 'var(--m3-status-waiting-container)'
                          : 'var(--md-sys-color-surface-container-high)',
                        color: isUserGate
                          ? 'var(--m3-status-waiting)'
                          : 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {isUserGate ? (
                        <>
                          <ShieldCheck size={10} />
                          <span>人工确认</span>
                        </>
                      ) : (
                        <>
                          <Zap size={10} />
                          <span>自动流转</span>
                        </>
                      )}
                    </span>
                  </div>
                </div>

                {stage.description && (
                  <div
                    className="mt-1 pl-7 text-[11.5px] leading-snug"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    {stage.description}
                  </div>
                )}

                <div className="mt-2 flex flex-wrap items-center gap-1.5 pl-7">
                  {stage.roleIds.map((roleId) => {
                    const profile = roles.find((r) => r.roleId === roleId);
                    const client = profile?.client ?? 'antigravity';
                    const clientMeta = getClientMeta(client);
                    const modelLabel = getEffectiveModelLabel(
                      client,
                      profile?.model ?? null,
                      providers,
                    );
                    const disabled = profile ? !profile.enabled : false;
                    const doneSeq = progress?.completedSeqs[roleId];

                    return (
                      <span
                        key={roleId}
                        className="inline-flex items-center gap-1.5 border px-2 py-0.5 text-[11px]"
                        style={{
                          borderRadius: '10px',
                          backgroundColor:
                            'var(--md-sys-color-surface-container)',
                          borderColor:
                            doneSeq !== undefined
                              ? 'var(--m3-status-done)'
                              : 'var(--md-sys-color-outline-variant)',
                          color: 'var(--md-sys-color-on-surface)',
                          opacity: disabled ? 0.55 : 1,
                        }}
                        title={`${getRoleDisplayName(roleId, roles)} (@${roleId}) · ${clientMeta.name} / ${modelLabel}${disabled ? '（已停用）' : ''}`}
                      >
                        <span className="flex h-4 w-4 shrink-0 items-center justify-center overflow-hidden rounded-full">
                          {profile?.avatarUrl ? (
                            <img
                              src={profile.avatarUrl}
                              alt={roleId}
                              className="h-full w-full rounded-full object-cover"
                            />
                          ) : (
                            <AgentBotAvatar
                              client={client}
                              size={14}
                              activity="idle"
                              light={isLight}
                              reducedMotion
                            />
                          )}
                        </span>
                        <span className="font-medium">
                          {getRoleDisplayName(roleId, roles)}
                        </span>
                        <span
                          className="wb-mono text-[10px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {modelLabel}
                        </span>
                        {(() => {
                          const stageMember = memberByRoleId.get(roleId);
                          const effDisplay = resolveMemberReasoningDisplay(
                            stageMember ?? {
                              effectiveReasoningEffort:
                                profile?.reasoningEffort ?? null,
                              appliedReasoningEffort: undefined,
                            },
                            profile?.reasoningEffort,
                          );
                          if (!effDisplay) return null;
                          return (
                            <span
                              className="rounded-[5px] px-1 py-0 text-[9.5px] font-medium"
                              style={{
                                backgroundColor: effDisplay.degraded
                                  ? 'var(--m3-status-waiting-container)'
                                  : 'var(--md-sys-color-surface-container-high)',
                                color: effDisplay.degraded
                                  ? 'var(--m3-status-waiting)'
                                  : 'var(--md-sys-color-on-surface-variant)',
                              }}
                              title={effDisplay.tooltip}
                            >
                              {effDisplay.shortText}
                            </span>
                          );
                        })()}
                        {disabled && (
                          <span
                            className="text-[10px]"
                            style={{ color: 'var(--md-sys-color-error)' }}
                          >
                            已停用
                          </span>
                        )}
                        {doneSeq !== undefined && (
                          <Check
                            size={11}
                            style={{ color: 'var(--m3-status-done)' }}
                          />
                        )}
                      </span>
                    );
                  })}
                </div>
              </div>

              {!isLast && (
                <div
                  className="flex justify-center py-0.5"
                  aria-hidden="true"
                >
                  <ArrowDown
                    size={12}
                    style={{
                      color: 'var(--md-sys-color-on-surface-variant)',
                      opacity: 0.6,
                    }}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div
        className="flex items-center justify-between pt-0.5 text-[11px]"
        style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
      >
        <span>共 {workflow.stages.length} 个阶段</span>
        <span className="wb-tnum">
          {workflow.maxAutonomousTurns > 0
            ? `自驱上限 ${workflow.maxAutonomousTurns} 轮`
            : '自驱不限轮次'}
        </span>
      </div>
    </div>
  );
}
