import { useEffect, useRef, useState } from 'react';
import { motion } from 'motion/react';
import { Check, Circle, Lock, ShieldCheck } from 'lucide-react';
import type {
  BoardRunMember,
  JoinBarrierState,
  RoleProfile,
  StageProgress,
} from '@whiteboard/protocol';
import { getRoleAccent } from './runUtils';

const CIRCUIT_EASE = [0.22, 1, 0.36, 1] as const;

export interface JoinBarrierCircuitProps {
  runId: string;
  stages: StageProgress[];
  members: BoardRunMember[];
  roles: RoleProfile[];
  joinBarrierState: JoinBarrierState | null;
  reducedMotion: boolean;
  selectedStageId?: string | null;
  onSelectStage?: (stageId: string) => void;
  onCiteSeq?: (seq: number) => void;
}

export function JoinBarrierCircuit({
  runId,
  stages,
  members,
  roles,
  joinBarrierState,
  reducedMotion,
  selectedStageId,
  onSelectStage,
  onCiteSeq,
}: JoinBarrierCircuitProps) {
  const memberByRole = new Map(members.map((m) => [m.roleId, m]));

  // Track parallel stage unlock transitions so we play the crisp 240ms pop + 260ms trunk shoot
  const prevUnlockedRef = useRef<Record<string, boolean>>({});
  const [freshlyUnlocked, setFreshlyUnlocked] = useState<Record<string, number>>({});

  useEffect(() => {
    const nextUnlocked: Record<string, boolean> = {};
    const newlyTriggered: string[] = [];

    for (const sp of stages) {
      if (sp.stage.roleIds.length <= 1) continue;
      const key = `${runId}:${sp.stage.id}`;
      const isUnlocked = computeParallelUnlocked(sp, joinBarrierState);
      nextUnlocked[key] = isUnlocked;
      if (prevUnlockedRef.current[key] === false && isUnlocked) {
        newlyTriggered.push(key);
      }
    }

    prevUnlockedRef.current = nextUnlocked;

    if (newlyTriggered.length > 0) {
      const now = Date.now();
      setFreshlyUnlocked((prev) => {
        const updated = { ...prev };
        for (const k of newlyTriggered) updated[k] = now;
        return updated;
      });
    }
  }, [runId, stages, joinBarrierState]);

  if (stages.length === 0) return null;

  return (
    <div
      className="relative flex items-center overflow-x-auto px-4 py-2.5"
      style={{
        borderBottom: '1px solid var(--wb-border, rgba(148,163,184,0.16))',
        backgroundColor: 'var(--wb-rail, rgba(15,23,42,0.45))',
      }}
    >
      <div className="flex min-w-max items-center gap-0">
        {stages.map((sp, index) => {
          const isLast = index === stages.length - 1;
          const isParallel = sp.stage.roleIds.length > 1;
          const isSelected = selectedStageId === sp.stage.id;

          if (isParallel) {
            const key = `${runId}:${sp.stage.id}`;
            const unlockStamp = freshlyUnlocked[key] ?? 0;
            const parallelBranches = sp.stage.roleIds.map((roleId) => {
              const fromBarrier =
                joinBarrierState?.stageId === sp.stage.id
                  ? joinBarrierState.branches.find((b) => b.roleId === roleId)
                  : undefined;
              const seqFromStage = sp.completedSeqs[roleId] ?? null;
              const completed =
                sp.status === 'completed' ||
                Boolean(fromBarrier?.completed) ||
                seqFromStage !== null;
              const completedSeq = fromBarrier?.completedSeq ?? seqFromStage;
              const member = memberByRole.get(roleId);
              return { roleId, completed, completedSeq, member };
            });

            const completedCount = parallelBranches.filter((b) => b.completed).length;
            const totalCount = parallelBranches.length;
            const isUnlocked =
              sp.status === 'completed' ||
              (joinBarrierState?.stageId === sp.stage.id &&
                joinBarrierState.isUnlocked) ||
              completedCount === totalCount;
            const pendingRoles = parallelBranches
              .filter((b) => !b.completed)
              .map((b) => b.roleId);

            return (
              <ParallelStageSegment
                key={sp.stage.id}
                stageProgress={sp}
                branches={parallelBranches}
                roles={roles}
                completedCount={completedCount}
                totalCount={totalCount}
                isUnlocked={isUnlocked}
                pendingRoles={pendingRoles}
                isLast={isLast}
                isSelected={isSelected}
                unlockStamp={unlockStamp}
                reducedMotion={reducedMotion}
                onSelectStage={onSelectStage}
                onCiteSeq={onCiteSeq}
              />
            );
          }

          const primaryRoleId = sp.stage.roleIds[0];
          const primarySeq = primaryRoleId ? sp.completedSeqs[primaryRoleId] : undefined;
          const connectorLit = sp.status === 'completed';

          return (
            <div key={sp.stage.id} className="flex items-center">
              <SingleStagePill
                stageProgress={sp}
                primaryRoleId={primaryRoleId}
                primarySeq={primarySeq}
                roles={roles}
                isSelected={isSelected}
                reducedMotion={reducedMotion}
                onSelect={() => onSelectStage?.(sp.stage.id)}
                onCiteSeq={onCiteSeq}
              />
              {!isLast ? (
                <SimpleConnector
                  lit={connectorLit}
                  activeNext={stages[index + 1]?.status === 'active'}
                  reducedMotion={reducedMotion}
                />
              ) : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function computeParallelUnlocked(
  sp: StageProgress,
  joinBarrierState: JoinBarrierState | null,
): boolean {
  if (sp.status === 'completed') return true;
  if (joinBarrierState?.stageId === sp.stage.id) {
    return joinBarrierState.isUnlocked;
  }
  return sp.stage.roleIds.every((id) => sp.completedSeqs[id] !== undefined);
}

function SingleStagePill({
  stageProgress,
  primaryRoleId,
  primarySeq,
  roles,
  isSelected,
  reducedMotion,
  onSelect,
  onCiteSeq,
}: {
  stageProgress: StageProgress;
  primaryRoleId?: string;
  primarySeq?: number;
  roles: RoleProfile[];
  isSelected: boolean;
  reducedMotion: boolean;
  onSelect: () => void;
  onCiteSeq?: (seq: number) => void;
}) {
  const { stage, status } = stageProgress;
  const isDone = status === 'completed';
  const isActive = status === 'active';
  const accent = primaryRoleId ? getRoleAccent(primaryRoleId, roles) : 'var(--wb-cobalt, #3B82F6)';

  return (
    <button
      type="button"
      onClick={onSelect}
      className="group relative flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-left transition-colors"
      style={{
        backgroundColor: isActive
          ? 'rgba(59, 130, 246, 0.13)'
          : isDone
            ? 'rgba(16, 185, 129, 0.09)'
            : 'var(--wb-surface, rgba(30,41,59,0.55))',
        border: `1px solid ${
          isSelected
            ? 'var(--wb-cobalt, #3B82F6)'
            : isActive
              ? 'rgba(59, 130, 246, 0.42)'
              : isDone
                ? 'rgba(16, 185, 129, 0.34)'
                : 'var(--wb-border, rgba(148,163,184,0.18))'
        }`,
      }}
    >
      {/* Status icon */}
      {isDone ? (
        <motion.span
          initial={reducedMotion ? false : { scale: 0.65, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ duration: reducedMotion ? 0 : 0.22, ease: CIRCUIT_EASE }}
          className="flex h-4 w-4 items-center justify-center rounded-full"
          style={{
            backgroundColor: 'rgba(16, 185, 129, 0.2)',
            color: 'var(--wb-emerald, #10B981)',
          }}
        >
          <Check className="h-2.5 w-2.5" strokeWidth={3} />
        </motion.span>
      ) : isActive ? (
        <span className="relative flex h-3.5 w-3.5 items-center justify-center">
          {!reducedMotion && (
            <motion.span
              className="absolute inset-0 rounded-full"
              style={{ backgroundColor: accent }}
              animate={{ scale: [0.85, 1.55], opacity: [0.55, 0] }}
              transition={{ duration: 1.8, repeat: Infinity, ease: 'easeOut' }}
            />
          )}
          <span
            className="relative h-2 w-2 rounded-full"
            style={{ backgroundColor: accent }}
          />
        </span>
      ) : (
        <Circle
          className="h-3.5 w-3.5 shrink-0"
          style={{ color: 'var(--wb-text-muted, #64748B)' }}
        />
      )}

      <div className="flex flex-col">
        <div className="flex items-center gap-1.5">
          <span
            className="text-[11.5px] font-semibold leading-tight"
            style={{
              color: isActive || isDone
                ? 'var(--wb-text, #F1F5F9)'
                : 'var(--wb-text-secondary, #94A3B8)',
            }}
          >
            {stage.title}
          </span>
          {primarySeq !== undefined ? (
            <span
              role="button"
              tabIndex={0}
              onClick={(e) => {
                e.stopPropagation();
                onCiteSeq?.(primarySeq);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  e.stopPropagation();
                  onCiteSeq?.(primarySeq);
                }
              }}
              className="rounded px-1 font-mono text-[10px] font-semibold"
              style={{
                backgroundColor: 'rgba(16, 185, 129, 0.16)',
                color: 'var(--wb-emerald, #10B981)',
              }}
              title={`查看交付 #${primarySeq}`}
            >
              #{primarySeq}
            </span>
          ) : null}
        </div>
        {primaryRoleId ? (
          <span
            className="font-mono text-[10px] leading-tight"
            style={{ color: 'var(--wb-text-muted, #64748B)' }}
          >
            @{primaryRoleId}
            {stage.handoff === 'user_gate' ? ' · 人工门禁' : ''}
          </span>
        ) : null}
      </div>
    </button>
  );
}

function SimpleConnector({
  lit,
  activeNext,
  reducedMotion,
}: {
  lit: boolean;
  activeNext: boolean;
  reducedMotion: boolean;
}) {
  return (
    <svg
      width={28}
      height={20}
      viewBox="0 0 28 20"
      className="shrink-0 overflow-visible"
      aria-hidden="true"
    >
      <path
        d="M 0 10 L 22 10"
        fill="none"
        stroke="var(--wb-border-strong, rgba(148,163,184,0.28))"
        strokeWidth={1.6}
        strokeLinecap="round"
      />
      <motion.path
        d="M 0 10 L 22 10"
        fill="none"
        stroke={lit ? 'var(--wb-emerald, #10B981)' : 'var(--wb-cobalt, #3B82F6)'}
        strokeWidth={1.9}
        strokeLinecap="round"
        pathLength={1}
        initial={false}
        animate={{ strokeDashoffset: lit ? 0 : activeNext ? 0.45 : 1 }}
        transition={{
          duration: reducedMotion ? 0 : 0.32,
          ease: CIRCUIT_EASE,
        }}
        style={{ strokeDasharray: 1 }}
      />
      <path
        d="M 19 6.5 L 24 10 L 19 13.5"
        fill="none"
        stroke={
          lit
            ? 'var(--wb-emerald, #10B981)'
            : 'var(--wb-border-strong, rgba(148,163,184,0.34))'
        }
        strokeWidth={1.6}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ParallelStageSegment({
  stageProgress,
  branches,
  roles,
  completedCount,
  totalCount,
  isUnlocked,
  pendingRoles,
  isLast,
  isSelected,
  unlockStamp,
  reducedMotion,
  onSelectStage,
  onCiteSeq,
}: {
  stageProgress: StageProgress;
  branches: {
    roleId: string;
    completed: boolean;
    completedSeq: number | null;
    member?: BoardRunMember;
  }[];
  roles: RoleProfile[];
  completedCount: number;
  totalCount: number;
  isUnlocked: boolean;
  pendingRoles: string[];
  isLast: boolean;
  isSelected: boolean;
  unlockStamp: number;
  reducedMotion: boolean;
  onSelectStage?: (stageId: string) => void;
  onCiteSeq?: (seq: number) => void;
}) {
  const rowH = 28;
  const rowGap = 6;
  const totalH = branches.length * rowH + (branches.length - 1) * rowGap;
  const midY = totalH / 2;
  const rowCenters = branches.map((_, i) => i * (rowH + rowGap) + rowH / 2);

  const stageActive = stageProgress.status === 'active';
  const stageDone = stageProgress.status === 'completed';
  const ratio = totalCount > 0 ? completedCount / totalCount : 0;
  const justUnlocked = unlockStamp > 0;

  return (
    <div className="flex items-center">
      {/* Left Split Cubic Bézier Branches (Stage N-1 -> parallel branches) */}
      <svg
        width={26}
        height={totalH}
        viewBox={`0 0 26 ${totalH}`}
        className="shrink-0 overflow-visible"
        aria-hidden="true"
      >
        {rowCenters.map((cy, idx) => {
          const d = `M 0 ${midY} C 13 ${midY}, 13 ${cy}, 26 ${cy}`;
          const lit = stageDone || stageActive;
          return (
            <g key={branches[idx].roleId}>
              <path
                d={d}
                fill="none"
                stroke="var(--wb-border-strong, rgba(148,163,184,0.26))"
                strokeWidth={1.6}
              />
              <motion.path
                d={d}
                fill="none"
                stroke={
                  branches[idx].completed
                    ? 'var(--wb-emerald, #10B981)'
                    : 'var(--wb-cobalt, #3B82F6)'
                }
                strokeWidth={1.85}
                pathLength={1}
                initial={false}
                animate={{ strokeDashoffset: lit ? 0 : 1 }}
                transition={{
                  duration: reducedMotion ? 0 : 0.36,
                  ease: CIRCUIT_EASE,
                }}
                style={{ strokeDasharray: 1 }}
              />
            </g>
          );
        })}
      </svg>

      {/* Stacked Parallel Role Pills */}
      <div
        className="relative flex flex-col"
        style={{ gap: rowGap }}
      >
        {branches.map((branch) => {
          const accent = getRoleAccent(
            branch.roleId,
            roles,
            branch.member?.effectiveClient,
          );
          const working =
            !branch.completed &&
            (stageActive || branch.member?.sessionState === 'working');

          return (
            <button
              key={branch.roleId}
              type="button"
              onClick={() => onSelectStage?.(stageProgress.stage.id)}
              style={{
                height: rowH,
                backgroundColor: branch.completed
                  ? 'rgba(16, 185, 129, 0.11)'
                  : working
                    ? 'rgba(59, 130, 246, 0.12)'
                    : 'var(--wb-surface, rgba(30,41,59,0.55))',
                border: `1px solid ${
                  isSelected
                    ? 'var(--wb-cobalt, #3B82F6)'
                    : branch.completed
                      ? 'rgba(16, 185, 129, 0.42)'
                      : working
                        ? 'rgba(59, 130, 246, 0.4)'
                        : 'var(--wb-border, rgba(148,163,184,0.2))'
                }`,
              }}
              className="flex items-center justify-between gap-2 rounded-md px-2.5 text-left transition-colors"
            >
              <span className="flex items-center gap-1.5">
                {branch.completed ? (
                  <motion.span
                    initial={reducedMotion ? false : { scale: 0.5, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    transition={{
                      duration: reducedMotion ? 0 : 0.22,
                      ease: CIRCUIT_EASE,
                    }}
                    className="flex h-3.5 w-3.5 items-center justify-center rounded-full"
                    style={{
                      backgroundColor: 'rgba(16, 185, 129, 0.22)',
                      color: 'var(--wb-emerald, #10B981)',
                    }}
                  >
                    <Check className="h-2.5 w-2.5" strokeWidth={3} />
                  </motion.span>
                ) : working ? (
                  <span className="relative flex h-3 w-3 items-center justify-center">
                    {!reducedMotion && (
                      <motion.span
                        className="absolute inset-0 rounded-full"
                        style={{ backgroundColor: accent }}
                        animate={{ scale: [0.85, 1.55], opacity: [0.55, 0] }}
                        transition={{
                          duration: 1.7,
                          repeat: Infinity,
                          ease: 'easeOut',
                        }}
                      />
                    )}
                    <span
                      className="relative h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: accent }}
                    />
                  </span>
                ) : (
                  <Circle
                    className="h-3 w-3"
                    style={{ color: 'var(--wb-text-muted, #64748B)' }}
                  />
                )}
                <span
                  className="font-mono text-[11px] font-semibold"
                  style={{
                    color:
                      branch.completed || working
                        ? 'var(--wb-text, #F1F5F9)'
                        : 'var(--wb-text-secondary, #94A3B8)',
                  }}
                >
                  @{branch.roleId}
                </span>
              </span>

              {branch.completedSeq !== null ? (
                <span
                  role="button"
                  tabIndex={0}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCiteSeq?.(branch.completedSeq!);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      e.stopPropagation();
                      onCiteSeq?.(branch.completedSeq!);
                    }
                  }}
                  className="rounded px-1 font-mono text-[10px] font-semibold"
                  style={{
                    backgroundColor: 'rgba(16, 185, 129, 0.16)',
                    color: 'var(--wb-emerald, #10B981)',
                  }}
                >
                  #{branch.completedSeq}
                </span>
              ) : (
                <span
                  className="text-[10px]"
                  style={{
                    color: working
                      ? 'var(--wb-cobalt, #60A5FA)'
                      : 'var(--wb-text-muted, #64748B)',
                  }}
                >
                  {working ? '研发中' : '待命'}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {/* Right Merge Cubic Bézier Branches -> Join Gate (Motion #3b) */}
      <svg
        width={42}
        height={totalH}
        viewBox={`0 0 42 ${totalH}`}
        className="shrink-0 overflow-visible"
        aria-hidden="true"
      >
        {rowCenters.map((cy, idx) => {
          const branch = branches[idx];
          const d = `M 0 ${cy} C 22 ${cy}, 20 ${midY}, 42 ${midY}`;
          return (
            <g key={branch.roleId}>
              {/* Unlit base circuit wire */}
              <path
                d={d}
                fill="none"
                stroke="var(--wb-border-strong, rgba(148,163,184,0.28))"
                strokeWidth={1.7}
                strokeDasharray={branch.completed ? undefined : '3 3'}
              />
              {/* Animated emerald branch beam: pathLength=1, strokeDashoffset 1 -> 0 (420ms) */}
              <motion.path
                d={d}
                fill="none"
                stroke="var(--wb-emerald, #10B981)"
                strokeWidth={2.2}
                strokeLinecap="round"
                pathLength={1}
                initial={false}
                animate={{ strokeDashoffset: branch.completed ? 0 : 1 }}
                transition={{
                  duration: reducedMotion ? 0 : 0.42,
                  ease: CIRCUIT_EASE,
                }}
                style={{ strokeDasharray: 1 }}
              />
            </g>
          );
        })}
      </svg>

      {/* Join Barrier Gate Node + Status Pill */}
      <div className="relative flex flex-col items-center">
        <motion.div
          key={justUnlocked ? `gate-unlocked-${unlockStamp}` : 'gate-steady'}
          initial={false}
          animate={
            !reducedMotion && isUnlocked && justUnlocked
              ? { scale: [1, 1.28, 1] }
              : { scale: 1 }
          }
          transition={{
            duration: reducedMotion ? 0 : 0.24,
            delay: !reducedMotion && justUnlocked ? 0.34 : 0,
            ease: CIRCUIT_EASE,
          }}
          className="relative flex h-7 w-7 items-center justify-center rounded-full"
          style={{
            backgroundColor: isUnlocked
              ? 'rgba(16, 185, 129, 0.16)'
              : completedCount > 0
                ? 'rgba(245, 158, 11, 0.14)'
                : 'var(--wb-surface, rgba(30,41,59,0.7))',
          }}
          title={
            isUnlocked
              ? `汇合门禁已解锁 (${completedCount}/${totalCount})`
              : `并行汇合门禁：${completedCount}/${totalCount} 已完成，等待 ${pendingRoles.map((r) => `@${r}`).join('、')}`
          }
        >
          {/* Half-lit / full-lit SVG progress ring */}
          <svg
            width={28}
            height={28}
            viewBox="0 0 28 28"
            className="absolute inset-0"
            aria-hidden="true"
          >
            <circle
              cx={14}
              cy={14}
              r={12}
              fill="none"
              stroke="var(--wb-border-strong, rgba(148,163,184,0.3))"
              strokeWidth={2}
            />
            <motion.circle
              cx={14}
              cy={14}
              r={12}
              fill="none"
              stroke="var(--wb-emerald, #10B981)"
              strokeWidth={2.2}
              strokeLinecap="round"
              pathLength={1}
              transform="rotate(-90 14 14)"
              initial={false}
              animate={{ strokeDashoffset: 1 - ratio }}
              transition={{
                duration: reducedMotion ? 0 : 0.42,
                ease: CIRCUIT_EASE,
              }}
              style={{ strokeDasharray: 1 }}
            />
          </svg>

          {isUnlocked ? (
            <ShieldCheck
              className="relative h-3.5 w-3.5"
              style={{ color: 'var(--wb-emerald, #10B981)' }}
            />
          ) : (
            <Lock
              className="relative h-3 w-3"
              style={{
                color:
                  completedCount > 0
                    ? 'var(--wb-amber, #F59E0B)'
                    : 'var(--wb-text-muted, #64748B)',
              }}
            />
          )}
        </motion.div>

        <span
          className="mt-0.5 whitespace-nowrap rounded px-1.5 py-0.5 text-[9.5px] font-medium leading-none"
          style={{
            backgroundColor: isUnlocked
              ? 'rgba(16, 185, 129, 0.12)'
              : completedCount > 0
                ? 'rgba(245, 158, 11, 0.12)'
                : 'transparent',
            color: isUnlocked
              ? 'var(--wb-emerald, #10B981)'
              : completedCount > 0
                ? 'var(--wb-amber, #F59E0B)'
                : 'var(--wb-text-muted, #64748B)',
          }}
        >
          {isUnlocked
            ? `${completedCount}/${totalCount} 已汇合`
            : completedCount > 0
              ? `${completedCount}/${totalCount} 已汇合 · 等 @${pendingRoles[0]}`
              : `汇合门禁 0/${totalCount}`}
        </span>
      </div>

      {/* Downstream Trunk Beam (shoots 260ms after Join Gate unlocks!) */}
      {!isLast ? (
        <svg
          width={34}
          height={totalH}
          viewBox={`0 0 34 ${totalH}`}
          className="shrink-0 overflow-visible"
          aria-hidden="true"
        >
          <path
            d={`M 0 ${midY} L 28 ${midY}`}
            fill="none"
            stroke="var(--wb-border-strong, rgba(148,163,184,0.28))"
            strokeWidth={1.8}
            strokeLinecap="round"
          />
          <motion.path
            d={`M 0 ${midY} L 28 ${midY}`}
            fill="none"
            stroke="var(--wb-emerald, #10B981)"
            strokeWidth={2.4}
            strokeLinecap="round"
            pathLength={1}
            initial={false}
            animate={{ strokeDashoffset: isUnlocked ? 0 : 1 }}
            transition={{
              duration: reducedMotion ? 0 : 0.26,
              delay: !reducedMotion && isUnlocked && justUnlocked ? 0.54 : 0,
              ease: CIRCUIT_EASE,
            }}
            style={{ strokeDasharray: 1 }}
          />
          <path
            d={`M 24 ${midY - 3.8} L 30 ${midY} L 24 ${midY + 3.8}`}
            fill="none"
            stroke={
              isUnlocked
                ? 'var(--wb-emerald, #10B981)'
                : 'var(--wb-border-strong, rgba(148,163,184,0.34))'
            }
            strokeWidth={1.8}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      ) : null}
    </div>
  );
}
