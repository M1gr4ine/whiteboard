import type {
  BoardRunMember,
  MemberLiveActivity,
  MemberLivePhase,
  RunDetail,
} from '@whiteboard/protocol';

export interface WorkingFolderEntry {
  member: BoardRunMember;
  activity: MemberLiveActivity;
  isSynthesized: boolean;
}

export const PHASE_LABELS: Record<MemberLivePhase, string> = {
  spawning: '唤醒中',
  thinking: '思考中',
  tool: '调用工具',
  composing: '整理简报',
};

export function formatElapsedClock(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(secs).padStart(2, '0');
  return hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
}

export function synthesizeFallbackLiveActivity(
  member: BoardRunMember,
  runId: string,
  nowMs = Date.now(),
): MemberLiveActivity {
  const isSpawning = member.materialization === 'spawning';
  const startedAtMs = member.updatedAtMs > 0 ? member.updatedAtMs : nowMs;
  const thoughtLine =
    member.currentActivity?.trim() ||
    (isSpawning ? '正在唤醒会话并加载看板上下文…' : '正在处理当前看板任务…');

  return {
    runId,
    roleId: member.roleId,
    startedAtMs,
    updatedAtMs: startedAtMs,
    phase: isSpawning ? 'spawning' : 'thinking',
    thoughtLine,
    steps: [],
    totalSteps: 0,
  };
}

/**
 * Mirrors `getMemberBotActivity(member, runDetail) === 'working' || member.materialization === 'spawning'`
 * without importing JSX modules so Node's native test runner can verify it directly.
 */
export function isMemberWorkingInRun(
  member: BoardRunMember,
  runDetail: RunDetail,
): boolean {
  const hasOpenDecision = runDetail.activeDecisions.some(
    (d) => d.authorRole === member.roleId && !d.spec.resolution,
  );
  if (
    hasOpenDecision ||
    member.materialization === 'needs_attention' ||
    Boolean(member.statusReason?.trim())
  ) {
    return false;
  }

  const activeStage = runDetail.stages.find((s) => s.status === 'active');
  const inActiveStage = Boolean(
    activeStage?.stage.roleIds.includes(member.roleId) ||
      (member.templateRoleId &&
        activeStage?.stage.roleIds.includes(member.templateRoleId)),
  );
  const doneInActiveStage =
    inActiveStage && activeStage?.completedSeqs[member.roleId] !== undefined;
  if (doneInActiveStage) {
    return false;
  }

  return (
    member.sessionState === 'working' || member.materialization === 'spawning'
  );
}

/**
 * Collects actively working members for `LiveWorkingFolderStack`, preferring live
 * SSE `MemberLiveActivity` entries and synthesizing fallbacks for working/spawning
 * members (e.g. demo runs or external sessions) before SSE frames arrive.
 */
export function collectWorkingFolderEntries(
  runDetail: RunDetail,
  liveActivities?: Record<string, MemberLiveActivity>,
  nowMs = Date.now(),
): WorkingFolderEntry[] {
  const { run, members } = runDetail;
  if (
    run.status === 'paused' ||
    run.status === 'completed' ||
    run.status === 'archived'
  ) {
    return [];
  }

  const entries: WorkingFolderEntry[] = [];
  for (const member of members) {
    const live = liveActivities?.[member.roleId];
    const isWorking =
      isMemberWorkingInRun(member, runDetail) ||
      (Boolean(live) && !member.statusReason?.trim());

    if (!isWorking) continue;

    entries.push({
      member,
      activity: live ?? synthesizeFallbackLiveActivity(member, run.runId, nowMs),
      isSynthesized: !live,
    });
  }

  return entries;
}

/**
 * Keeps the currently viewed member stable while still working; advances focus
 * to the next active member only when the current one finishes.
 */
export function resolveNextFocusedRoleId(
  currentFocusedRoleId: string | null,
  entries: readonly WorkingFolderEntry[],
): string | null {
  if (entries.length === 0) return null;
  if (
    currentFocusedRoleId &&
    entries.some((entry) => entry.member.roleId === currentFocusedRoleId)
  ) {
    return currentFocusedRoleId;
  }
  return entries[0].member.roleId;
}
