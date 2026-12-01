import { useEffect, useRef } from 'react';
import { LayoutGroup } from 'motion/react';
import { CheckCircle2, Clock, Layers, Lock } from 'lucide-react';
import type {
  BoardRunMember,
  JoinBarrierState,
  ProviderCapability,
  RoleProfile,
  StageProgress,
} from '@whiteboard/protocol';
import { KanbanSliceCard } from './KanbanSliceCard';

export interface RunKanbanBoardProps {
  runId: string;
  stages: StageProgress[];
  members: BoardRunMember[];
  roles: RoleProfile[];
  providers: ProviderCapability[];
  joinBarrierState: JoinBarrierState | null;
  latestSeq: number;
  layoutMode: 'split' | 'kanban';
  selectedStageId?: string | null;
  catchingRoleIds: ReadonlySet<string>;
  recentlyPulledRoleIds: ReadonlySet<string>;
  reducedMotion: boolean;
  onPullBoard: (roleId: string) => Promise<unknown>;
  onCiteSeq?: (seq: number) => void;
  onOpenSession?: (member: BoardRunMember) => void;
}

export function RunKanbanBoard({
  runId,
  stages,
  members,
  roles,
  providers,
  joinBarrierState,
  latestSeq,
  layoutMode,
  selectedStageId,
  catchingRoleIds,
  recentlyPulledRoleIds,
  reducedMotion,
  onPullBoard,
  onCiteSeq,
  onOpenSession,
}: RunKanbanBoardProps) {
  const stageRefs = useRef<Record<string, HTMLDivElement | null>>({});
  const prevActiveStageIdRef = useRef<string | null>(null);

  const activeStageId =
    stages.find((s) => s.status === 'active')?.stage.id ?? null;

  useEffect(() => {
    const targetStageId =
      selectedStageId ??
      (activeStageId && activeStageId !== prevActiveStageIdRef.current
        ? activeStageId
        : null);
    prevActiveStageIdRef.current = activeStageId;
    if (!targetStageId) return;
    const el = stageRefs.current[targetStageId];
    if (el) {
      el.scrollIntoView({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'nearest',
        inline: 'nearest',
      });
    }
  }, [selectedStageId, activeStageId, reducedMotion]);

  const memberByRole = new Map(members.map((m) => [m.roleId, m]));
  const seenPrimaryRole = new Set<string>();

  // Identify any enrolled members not referenced by preset stages (e.g. custom dynamic roles)
  const stageRoleSet = new Set(stages.flatMap((s) => s.stage.roleIds));
  const extraMembers = members.filter((m) => !stageRoleSet.has(m.roleId));

  const isHorizontalColumns = layoutMode === 'kanban';

  return (
    <div
      data-flight-kanban-anchor=""
      className="flex h-full min-h-0 flex-col"
      style={{
        backgroundColor: 'var(--wb-canvas, #0B0E14)',
      }}
    >
      {/* Pane Header */}
      <div
        className="flex shrink-0 items-center justify-between px-4 py-2.5"
        style={{
          borderBottom: '1px solid var(--wb-border, rgba(148,163,184,0.15))',
        }}
      >
        <div className="flex items-center gap-2">
          <Layers
            className="h-3.5 w-3.5"
            style={{ color: 'var(--wb-cobalt, #3B82F6)' }}
          />
          <span
            className="text-[12px] font-semibold tracking-tight"
            style={{ color: 'var(--wb-text, #F1F5F9)' }}
          >
            任务与角色看板
          </span>
          <span
            className="rounded px-1.5 py-0.5 font-mono text-[10px]"
            style={{
              backgroundColor: 'var(--wb-elevated, rgba(148,163,184,0.12))',
              color: 'var(--wb-text-muted, #94A3B8)',
            }}
          >
            {members.length} 角色
          </span>
        </div>

        <span
          className="text-[10.5px]"
          style={{ color: 'var(--wb-text-muted, #64748B)' }}
        >
          仅本需求入组会话 · 普通会话零打扰
        </span>
      </div>

      {/* Stage Columns / Groups inside shared LayoutGroup */}
      <LayoutGroup id={`kanban:${runId}`}>
        <div
          className={
            isHorizontalColumns
              ? 'flex flex-1 gap-3.5 overflow-x-auto overflow-y-hidden p-4'
              : 'flex-1 space-y-4 overflow-y-auto p-3.5'
          }
        >
          {stages.map((sp) => {
            const isParallel = sp.stage.roleIds.length > 1;
            const isBarrierHere =
              isParallel &&
              joinBarrierState?.stageId === sp.stage.id &&
              !joinBarrierState.isUnlocked;
            const isSelected = selectedStageId === sp.stage.id;

            return (
              <section
                key={sp.stage.id}
                ref={(node) => {
                  stageRefs.current[sp.stage.id] = node as HTMLDivElement | null;
                }}
                className={
                  isHorizontalColumns
                    ? 'flex h-full w-72 shrink-0 flex-col rounded-xl p-2.5'
                    : 'rounded-xl p-2'
                }
                style={{
                  backgroundColor: isHorizontalColumns
                    ? 'var(--wb-rail, rgba(15,23,42,0.55))'
                    : sp.status === 'active'
                      ? 'rgba(59, 130, 246, 0.04)'
                      : 'transparent',
                  border: `1px solid ${
                    isSelected
                      ? 'rgba(59, 130, 246, 0.5)'
                      : isHorizontalColumns
                        ? 'var(--wb-border, rgba(148,163,184,0.16))'
                        : sp.status === 'active'
                          ? 'rgba(59, 130, 246, 0.2)'
                          : 'transparent'
                  }`,
                }}
              >
                {/* Stage Header */}
                <div className="mb-2 flex items-center justify-between gap-2 px-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {sp.status === 'completed' ? (
                      <CheckCircle2
                        className="h-3.5 w-3.5 shrink-0"
                        style={{ color: 'var(--wb-emerald, #10B981)' }}
                      />
                    ) : sp.status === 'active' ? (
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: 'var(--wb-cobalt, #3B82F6)' }}
                      />
                    ) : (
                      <Clock
                        className="h-3.5 w-3.5 shrink-0"
                        style={{ color: 'var(--wb-text-muted, #64748B)' }}
                      />
                    )}
                    <h3
                      className="truncate text-[11.5px] font-semibold"
                      style={{
                        color:
                          sp.status === 'pending'
                            ? 'var(--wb-text-muted, #64748B)'
                            : 'var(--wb-text, #F1F5F9)',
                      }}
                    >
                      {sp.stage.title}
                    </h3>
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    {isParallel && (
                      <span
                        className="rounded px-1.5 py-0.5 text-[9.5px] font-semibold"
                        style={{
                          backgroundColor: isBarrierHere
                            ? 'rgba(245, 158, 11, 0.14)'
                            : 'rgba(16, 185, 129, 0.12)',
                          color: isBarrierHere
                            ? 'var(--wb-amber, #F59E0B)'
                            : 'var(--wb-emerald, #10B981)',
                        }}
                      >
                        {isBarrierHere
                          ? `汇合 ${joinBarrierState.completedRoleIds.length}/${joinBarrierState.requiredRoleIds.length}`
                          : '并行'}
                      </span>
                    )}
                    {sp.stage.handoff === 'user_gate' && (
                      <span
                        className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[9.5px]"
                        style={{
                          backgroundColor: 'var(--wb-elevated, rgba(148,163,184,0.12))',
                          color: 'var(--wb-text-secondary, #94A3B8)',
                        }}
                      >
                        <Lock className="h-2.5 w-2.5" />
                        人工门禁
                      </span>
                    )}
                  </div>
                </div>

                {/* Role Cards */}
                <div
                  className={
                    isHorizontalColumns
                      ? 'flex-1 space-y-2.5 overflow-y-auto pr-0.5'
                      : 'space-y-2.5'
                  }
                >
                  {sp.stage.roleIds.map((roleId) => {
                    const member = memberByRole.get(roleId);
                    if (!member) return null;
                    const isPrimary = !seenPrimaryRole.has(roleId);
                    seenPrimaryRole.add(roleId);

                    return (
                      <KanbanSliceCard
                        key={`${sp.stage.id}:${roleId}`}
                        runId={runId}
                        stageId={sp.stage.id}
                        member={member}
                        roles={roles}
                        providers={providers}
                        stageStatus={sp.status}
                        completedSeq={sp.completedSeqs[roleId] ?? null}
                        latestSeq={latestSeq}
                        isPrimaryLayoutId={isPrimary}
                        isCatchingFlight={catchingRoleIds.has(roleId)}
                        justPulled={recentlyPulledRoleIds.has(roleId)}
                        reducedMotion={reducedMotion}
                        onPullBoard={onPullBoard}
                        onCiteSeq={onCiteSeq}
                        onOpenSession={onOpenSession}
                      />
                    );
                  })}
                </div>
              </section>
            );
          })}

          {extraMembers.length > 0 && (
            <section className="rounded-xl p-2">
              <div className="mb-2 px-1 text-[11px] font-semibold" style={{ color: 'var(--wb-text-muted, #64748B)' }}>
                协同角色
              </div>
              <div className="space-y-2.5">
                {extraMembers.map((member) => (
                  <KanbanSliceCard
                    key={`extra:${member.roleId}`}
                    runId={runId}
                    stageId="extra"
                    member={member}
                    roles={roles}
                    providers={providers}
                    stageStatus="active"
                    completedSeq={null}
                    latestSeq={latestSeq}
                    isPrimaryLayoutId={true}
                    isCatchingFlight={catchingRoleIds.has(member.roleId)}
                    justPulled={recentlyPulledRoleIds.has(member.roleId)}
                    reducedMotion={reducedMotion}
                    onPullBoard={onPullBoard}
                    onCiteSeq={onCiteSeq}
                    onOpenSession={onOpenSession}
                  />
                ))}
              </div>
            </section>
          )}
        </div>
      </LayoutGroup>
    </div>
  );
}
