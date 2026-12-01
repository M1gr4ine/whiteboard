import { useState } from 'react';
import { motion } from 'motion/react';
import {
  AlertCircle,
  BookOpenCheck,
  Check,
  ExternalLink,
  Loader2,
  Sparkles,
} from 'lucide-react';
import {
  formatCostUsd,
  formatTokensShort,
  type BoardRunMember,
  type ProviderCapability,
  type RoleProfile,
} from '@whiteboard/protocol';
import {
  formatModelBadge,
  getClientVisual,
  getRoleAccent,
  getRoleProfile,
} from './runUtils';

const SLICE_SPRING = {
  type: 'spring',
  stiffness: 380,
  damping: 32,
  mass: 0.9,
} as const;

export interface KanbanSliceCardProps {
  runId: string;
  stageId: string;
  member: BoardRunMember;
  roles: RoleProfile[];
  providers: ProviderCapability[];
  stageStatus: 'completed' | 'active' | 'pending';
  completedSeq: number | null;
  latestSeq: number;
  isPrimaryLayoutId: boolean;
  isCatchingFlight: boolean;
  justPulled: boolean;
  reducedMotion: boolean;
  onPullBoard: (roleId: string) => Promise<unknown>;
  onCiteSeq?: (seq: number) => void;
  onOpenSession?: (member: BoardRunMember) => void;
}

export function KanbanSliceCard({
  runId,
  stageId,
  member,
  roles,
  providers,
  stageStatus,
  completedSeq,
  latestSeq,
  isPrimaryLayoutId,
  isCatchingFlight,
  justPulled,
  reducedMotion,
  onPullBoard,
  onCiteSeq,
  onOpenSession,
}: KanbanSliceCardProps) {
  const [pulling, setPulling] = useState(false);

  const profile = getRoleProfile(member.roleId, roles);
  const clientVis = getClientVisual(member.effectiveClient);
  const accent = getRoleAccent(member.roleId, roles, member.effectiveClient);
  const modelInfo = formatModelBadge(member, providers);

  const isDone = completedSeq !== null || stageStatus === 'completed';
  const isStandby = member.materialization === 'standby' && !isDone;
  const isSpawning = member.materialization === 'spawning';
  const isNeedsAttention = member.materialization === 'needs_attention';
  const isWorking =
    !isDone &&
    member.materialization === 'bound' &&
    (member.sessionState === 'working' || stageStatus === 'active');

  const unreadDelta = Math.max(0, latestSeq - member.lastPulledSeq);
  const contextPct = Math.max(0, Math.min(100, member.contextUsagePct ?? 0));

  // Border style tightens from dashed -> crisp solid when catching a landing paper plane!
  const dashedBorder = isStandby && !isCatchingFlight;

  const borderColor = isCatchingFlight
    ? 'var(--wb-cobalt, #3B82F6)'
    : isNeedsAttention
      ? 'rgba(245, 158, 11, 0.55)'
      : isDone
        ? 'rgba(16, 185, 129, 0.38)'
        : isWorking
          ? 'rgba(59, 130, 246, 0.42)'
          : 'var(--wb-border-strong, rgba(148,163,184,0.28))';

  const cardBg = isCatchingFlight
    ? 'rgba(59, 130, 246, 0.11)'
    : isDone
      ? 'rgba(16, 185, 129, 0.06)'
      : isNeedsAttention
        ? 'rgba(245, 158, 11, 0.08)'
        : 'var(--wb-surface, rgba(22,28,39,0.88))';

  const handleManualPull = async () => {
    if (pulling) return;
    setPulling(true);
    try {
      await onPullBoard(member.roleId);
    } finally {
      setPulling(false);
    }
  };

  return (
    <motion.div
      layout={!reducedMotion}
      layoutId={
        isPrimaryLayoutId
          ? `slice:${runId}:${member.roleId}`
          : `slice:${runId}:${stageId}:${member.roleId}`
      }
      transition={reducedMotion ? { duration: 0 } : SLICE_SPRING}
      data-flight-role-id={member.roleId}
      className={`relative overflow-hidden rounded-xl p-3 transition-colors ${
        dashedBorder ? 'border-dashed' : 'border-solid'
      }`}
      style={{
        borderWidth: isCatchingFlight ? 1.5 : 1,
        borderColor,
        backgroundColor: cardBg,
        opacity: isStandby && !isCatchingFlight ? 0.78 : 1,
      }}
    >
      {/* Subtle catch highlight sweep when paper plane arrives (GPU opacity only) */}
      {isCatchingFlight && (
        <motion.div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 rounded-xl"
          style={{
            background:
              'linear-gradient(120deg, transparent 0%, rgba(59, 130, 246, 0.16) 50%, transparent 100%)',
          }}
          initial={{ opacity: 0 }}
          animate={{ opacity: [0, 1, 0.25] }}
          transition={{ duration: reducedMotion ? 0 : 0.42 }}
        />
      )}

      {/* Row 1: Avatar + @role + Client/Model + Materialization badge */}
      <div className="relative flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2.5">
          {/* Avatar with working pulse ring or crisp done check */}
          <div className="relative flex h-8 w-8 shrink-0 items-center justify-center">
            {isWorking && !reducedMotion && (
              <motion.span
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 rounded-full"
                style={{ border: `1.5px solid ${accent}` }}
                animate={{ scale: [1, 1.46], opacity: [0.65, 0] }}
                transition={{ duration: 1.8, repeat: Infinity, ease: 'easeOut' }}
              />
            )}
            <div
              className="relative flex h-8 w-8 items-center justify-center rounded-full font-mono text-[11px] font-bold"
              style={{
                backgroundColor: clientVis.softBg,
                color: clientVis.color,
                border: `1px solid ${clientVis.softBorder}`,
              }}
            >
              {clientVis.short}
            </div>

            {isDone && (
              <motion.span
                initial={reducedMotion ? false : { scale: 0.4, opacity: 0 }}
                animate={{ scale: [0.4, 1.18, 1], opacity: 1 }}
                transition={{
                  duration: reducedMotion ? 0 : 0.28,
                  ease: [0.22, 1, 0.36, 1],
                }}
                className="absolute -bottom-0.5 -right-0.5 flex h-4 w-4 items-center justify-center rounded-full"
                style={{
                  backgroundColor: 'var(--wb-emerald, #10B981)',
                  color: '#FFFFFF',
                  border: '1.5px solid var(--wb-surface, #0F172A)',
                }}
              >
                <Check className="h-2.5 w-2.5" strokeWidth={3} />
              </motion.span>
            )}
          </div>

          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span
                className="truncate font-mono text-[12.5px] font-bold"
                style={{ color: 'var(--wb-text, #F1F5F9)' }}
              >
                @{member.roleId}
              </span>
              {profile?.title ? (
                <span
                  className="truncate text-[11px]"
                  style={{ color: 'var(--wb-text-muted, #64748B)' }}
                >
                  {profile.title}
                </span>
              ) : null}
            </div>
            <div
              className="mt-0.5 flex flex-wrap items-center gap-1 text-[10.5px]"
              title={modelInfo.tooltip}
            >
              <span
                className="font-semibold"
                style={{ color: clientVis.color }}
              >
                {clientVis.label}
              </span>
              <span style={{ color: 'var(--wb-text-muted, #64748B)' }}>·</span>
              <span
                className="truncate font-mono"
                style={{ color: 'var(--wb-text-secondary, #94A3B8)' }}
              >
                {modelInfo.label}
              </span>
            </div>
          </div>
        </div>

        {/* Materialization / Stage State Pill */}
        <div className="shrink-0">
          {isDone ? (
            <button
              type="button"
              disabled={completedSeq === null}
              onClick={() => completedSeq !== null && onCiteSeq?.(completedSeq)}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 font-mono text-[10.5px] font-semibold"
              style={{
                backgroundColor: 'rgba(16, 185, 129, 0.14)',
                color: 'var(--wb-emerald, #10B981)',
                border: '1px solid rgba(16, 185, 129, 0.34)',
              }}
            >
              <Check className="h-3 w-3" strokeWidth={2.5} />
              {completedSeq !== null ? `已交付 #${completedSeq}` : '已完成'}
            </button>
          ) : isNeedsAttention ? (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold"
              style={{
                backgroundColor: 'rgba(245, 158, 11, 0.16)',
                color: 'var(--wb-amber, #F59E0B)',
                border: '1px solid rgba(245, 158, 11, 0.36)',
              }}
            >
              <AlertCircle className="h-3 w-3" />
              待拍板
            </span>
          ) : isSpawning ? (
            <motion.span
              animate={reducedMotion ? undefined : { opacity: [0.55, 1, 0.55] }}
              transition={{ duration: 1.6, repeat: Infinity }}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium"
              style={{
                backgroundColor: 'rgba(59, 130, 246, 0.14)',
                color: 'var(--wb-cobalt, #60A5FA)',
                border: '1px solid rgba(59, 130, 246, 0.3)',
              }}
            >
              <Sparkles className="h-2.5 w-2.5" />
              具象化中
            </motion.span>
          ) : isStandby ? (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium"
              style={{
                backgroundColor: isCatchingFlight
                  ? 'rgba(59, 130, 246, 0.16)'
                  : 'var(--wb-elevated, rgba(148,163,184,0.1))',
                color: isCatchingFlight
                  ? 'var(--wb-cobalt, #60A5FA)'
                  : 'var(--wb-text-muted, #64748B)',
                border: `1px solid ${
                  isCatchingFlight
                    ? 'rgba(59, 130, 246, 0.42)'
                    : 'var(--wb-border, rgba(148,163,184,0.2))'
                }`,
              }}
            >
              {isCatchingFlight ? '正在接棒' : '虚线待命'}
            </span>
          ) : (
            <span
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium"
              style={{
                backgroundColor: isWorking
                  ? 'rgba(59, 130, 246, 0.14)'
                  : 'var(--wb-elevated, rgba(148,163,184,0.12))',
                color: isWorking
                  ? 'var(--wb-cobalt, #60A5FA)'
                  : 'var(--wb-text-secondary, #94A3B8)',
                border: `1px solid ${
                  isWorking
                    ? 'rgba(59, 130, 246, 0.32)'
                    : 'var(--wb-border, rgba(148,163,184,0.2))'
                }`,
              }}
            >
              <span
                className="h-1.5 w-1.5 rounded-full"
                style={{
                  backgroundColor: isWorking
                    ? 'var(--wb-cobalt, #3B82F6)'
                    : 'var(--wb-emerald, #10B981)',
                }}
              />
              {isWorking ? '运行中' : '空闲'}
            </span>
          )}
        </div>
      </div>

      {/* Row 2: Current activity line */}
      <div
        className="mt-2 truncate text-[11.5px] leading-snug"
        style={{
          color: isStandby
            ? 'var(--wb-text-muted, #64748B)'
            : 'var(--wb-text-secondary, #CBD5E1)',
        }}
        title={member.currentActivity ?? member.statusReason ?? undefined}
      >
        {member.currentActivity ??
          member.statusReason ??
          (isDone
            ? '本阶段产物已写入白板并通知下游'
            : isStandby
              ? '按需懒加载 · 轮到本阶段时自动拉起会话'
              : '等待下个检查点主动调用 board_read')}
      </div>

      {/* Row 3: Context bar + tokens/cost (shown when bound or has telemetry) */}
      {(member.materialization !== 'standby' || member.tokensTotal > 0 || contextPct > 0) && (
        <div className="mt-2.5 flex items-center gap-2">
          <div className="flex flex-1 items-center gap-1.5">
            <span
              className="shrink-0 text-[10px]"
              style={{ color: 'var(--wb-text-muted, #64748B)' }}
            >
              上下文
            </span>
            <div
              className="relative h-1.5 flex-1 overflow-hidden rounded-full"
              style={{ backgroundColor: 'var(--wb-active, rgba(148,163,184,0.16))' }}
            >
              <div
                className="h-full w-full origin-left rounded-full"
                style={{
                  transform: `scaleX(${Math.max(0.03, contextPct / 100)})`,
                  backgroundColor:
                    contextPct > 80
                      ? 'var(--wb-amber, #F59E0B)'
                      : isDone
                        ? 'var(--wb-emerald, #10B981)'
                        : accent,
                  transition: reducedMotion
                    ? 'none'
                    : 'transform 340ms cubic-bezier(0.22, 1, 0.36, 1)',
                }}
              />
            </div>
            <span
              className="w-7 shrink-0 text-right font-mono text-[10px]"
              style={{ color: 'var(--wb-text-secondary, #94A3B8)' }}
            >
              {Math.round(contextPct)}%
            </span>
          </div>

          {member.tokensTotal > 0 && (
            <span
              className="shrink-0 font-mono text-[10px]"
              style={{ color: 'var(--wb-text-muted, #64748B)' }}
            >
              {formatTokensShort(member.tokensTotal)} · {formatCostUsd(member.costMicrosUsd)}
            </span>
          )}
        </div>
      )}

      {/* Row 4: Pull horizon badge + Quick `模拟取阅 (board_read)` button */}
      <div
        className="mt-2.5 flex items-center justify-between gap-2 pt-2"
        style={{
          borderTop: '1px solid var(--wb-border, rgba(148,163,184,0.12))',
        }}
      >
        <motion.span
          animate={
            justPulled && !reducedMotion
              ? { scale: [1, 1.1, 1] }
              : { scale: 1 }
          }
          transition={{ duration: 0.28 }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10.5px]"
          style={{
            backgroundColor: justPulled
              ? 'rgba(16, 185, 129, 0.18)'
              : 'var(--wb-card-subtle, rgba(148,163,184,0.1))',
            color: justPulled
              ? 'var(--wb-emerald, #10B981)'
              : 'var(--wb-text-secondary, #94A3B8)',
            border: '1px solid var(--wb-border, rgba(148,163,184,0.16))',
          }}
        >
          已取阅 #{member.lastPulledSeq}
          {member.doorbellSeq > member.lastPulledSeq ? (
            <span
              className="ml-0.5 text-[9.5px]"
              style={{ color: 'var(--wb-amber, #F59E0B)' }}
              title={`门铃已入队至 #${member.doorbellSeq}，取阅前仍可编辑/撤回`}
            >
              · 门铃 #{member.doorbellSeq}
            </span>
          ) : null}
        </motion.span>

        <div className="flex items-center gap-1.5">
          {member.materialization !== 'standby' && (
            <button
              type="button"
              onClick={handleManualPull}
              disabled={pulling}
              className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[10.5px] font-medium transition-transform active:scale-95 disabled:opacity-60"
              style={{
                backgroundColor:
                  unreadDelta > 0
                    ? 'rgba(59, 130, 246, 0.16)'
                    : 'var(--wb-elevated, rgba(148,163,184,0.12))',
                color:
                  unreadDelta > 0
                    ? 'var(--wb-cobalt, #60A5FA)'
                    : 'var(--wb-text-secondary, #94A3B8)',
                border: `1px solid ${
                  unreadDelta > 0
                    ? 'rgba(59, 130, 246, 0.36)'
                    : 'var(--wb-border, rgba(148,163,184,0.2))'
                }`,
              }}
              title="模拟此角色在自然检查点调用 board_read 主动取阅最新群聊帖子"
            >
              {pulling ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <BookOpenCheck className="h-3 w-3" />
              )}
              <span>
                模拟取阅
                {unreadDelta > 0 ? ` (+${unreadDelta})` : ''}
              </span>
            </button>
          )}

          {onOpenSession && member.participantKey ? (
            <button
              type="button"
              onClick={() => onOpenSession(member)}
              className="inline-flex items-center justify-center rounded-md p-1 transition-colors"
              style={{
                color: 'var(--wb-text-muted, #64748B)',
              }}
              title={`打开客户端会话 ${member.participantKey}`}
            >
              <ExternalLink className="h-3 w-3" />
            </button>
          ) : null}
        </div>
      </div>
    </motion.div>
  );
}
