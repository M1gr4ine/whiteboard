import type { BoardPostRequest, SwarmPlan, SwarmWorkGroup } from '@whiteboard/protocol';

type Input = NonNullable<BoardPostRequest['swarmPlan']>;

function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('缺少' + name);
  return value.trim();
}

export function tasks(plan?: SwarmPlan | null): SwarmWorkGroup[] {
  return plan?.groups.flatMap(group => [group, ...group.children ?? []]) ?? [];
}

/** Shape checks shared by the driver and engine. Never drop invalid groups from a dispatch. */
export function parsePlan(raw: Input): Input {
  const goal = required(raw?.goal, '规划目标');
  if (!Array.isArray(raw.groups) || !raw.groups.length) throw new Error('规划至少需要一个工作组');
  const ids = new Set<string>();
  function parseTask(item: SwarmWorkGroup, child = false): SwarmWorkGroup {
    const id = required(item?.id, '稳定任务 ID');
    if (ids.has(id)) throw new Error('重复任务 ID ' + id);
    ids.add(id);
    if (!Array.isArray(item.ownerRoleIds)) throw new Error('任务负责人须为数组');
    const owners = item.ownerRoleIds.map(role => required(role, '成员 ID').toLowerCase().replace(/^@/, ''));
    if (!['pending', 'in_progress', 'done', 'blocked'].includes(item.status)
      || (item.priority !== undefined && !['high', 'normal', 'low'].includes(item.priority))
      || (item.locked !== undefined && typeof item.locked !== 'boolean')
      || (item.summary !== undefined && typeof item.summary !== 'string')
      || (item.children !== undefined && (!Array.isArray(item.children) || (child && item.children.length)))
      || (child && item.mergedInto !== undefined)) throw new Error('任务字段无效 ' + id);
    return {
      id, title: required(item.title, '任务标题'), ownerRoleIds: [...new Set(owners)], status: item.status,
      ...(item.summary?.trim() ? { summary: item.summary.trim() } : {}),
      ...(item.priority ? { priority: item.priority } : {}),
      ...(item.locked ? { locked: true } : {}),
      ...(item.mergedInto !== undefined ? { mergedInto: required(item.mergedInto, '合并目标') } : {}),
      ...(item.children?.length ? { children: item.children.map(t => parseTask(t, true)) } : {}),
    };
  }
  const groups = raw.groups.map(g => parseTask(g));
  const active = new Set(groups.filter(g => !g.mergedInto).map(g => g.id));
  if (groups.some(g => g.mergedInto && !active.has(g.mergedInto))) throw new Error('合并目标必须是有效的一级工作组');
  if (raw.expectedPlanSeq !== undefined && (!Number.isSafeInteger(raw.expectedPlanSeq) || raw.expectedPlanSeq < 0)) {
    throw new Error('规划版本无效');
  }
  return { goal, groups, ...(raw.expectedPlanSeq != null ? { expectedPlanSeq: raw.expectedPlanSeq } : {}),
    ...(raw.changeReason !== undefined ? { changeReason: required(raw.changeReason, '变更依据') } : {}) };
}

function structure(task: SwarmWorkGroup) {
  return JSON.stringify([task.title, [...task.ownerRoleIds].sort(), task.priority ?? 'normal',
    task.mergedInto, task.children?.map(t => t.id).sort() ?? []]);
}

export function revisePlan(raw: Input, previous: SwarmPlan | null | undefined, roles: Set<string>,
  user: boolean, seq: number, now: number): SwarmPlan {
  const { expectedPlanSeq, ...input } = parsePlan(raw);
  const version = previous?.updatedBySeq ?? 0;
  if ((expectedPlanSeq ?? 0) !== version || (previous && expectedPlanSeq === undefined)) {
    throw new Error('规划已更新，请读取当前版本 #' + version + ' 后重试');
  }
  const result = { ...input, updatedBySeq: seq, updatedAtMs: now };
  const before = new Map(tasks(previous).map(t => [t.id, t]));
  const after = new Map(tasks(result).map(t => [t.id, t]));
  const parents = (plan?: SwarmPlan | null) => new Map(plan?.groups.flatMap(g => (g.children ?? []).map(t => [t.id, g.id] as const)));
  const oldParents = parents(previous), newParents = parents(result);
  const locked = new Set(previous?.groups.filter(g => g.locked).flatMap(g => [g.id, ...g.children?.map(c => c.id) ?? []]));
  let changed = previous && (previous.goal !== result.goal || before.size !== after.size);
  for (const [id, old] of before) {
    const next = after.get(id);
    if (!next) throw new Error('不能移除历史任务，请沿用 ID 或用 mergedInto 标记合并 ' + id);
    const reshaped = structure(old) !== structure(next) || oldParents.get(id) !== newParents.get(id);
    if (!user && (old.locked || locked.has(id)) && reshaped) throw new Error('任务已锁定 ' + id);
    if (reshaped || (old.status === 'done' && next.status !== 'done')) changed = true;
  }
  for (const [id, task] of after) {
    const old = before.get(id);
    if (!user && !!old?.locked !== !!task.locked) throw new Error('只有用户可以修改锁定 ' + id);
    for (const role of task.ownerRoleIds) if (!roles.has(role) && !old?.ownerRoleIds.includes(role)) {
      throw new Error('未加入当前会话的负责人 ' + role);
    }
  }
  if (changed && !input.changeReason) throw new Error('调整任务、返工或改派需要说明变更依据 changeReason');
  return result;
}
