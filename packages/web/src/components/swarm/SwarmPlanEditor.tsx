import { useEffect, useState } from 'react';
import type { BoardRunMember, SwarmPlan, SwarmPlanEdit, SwarmWorkGroup } from '@whiteboard/protocol';

interface Props {
  plan: SwarmPlan | null | undefined;
  members: BoardRunMember[];
  onEditPlan: (edit: SwarmPlanEdit) => Promise<void>;
}

/** Edits are proposals confirmed by the engine, never local dispatches. */
export function SwarmPlanEditor({ plan, members, onEditPlan }: Props) {
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<SwarmWorkGroup[]>(() => structuredClone(plan?.groups ?? []));
  const [baseSeq, setBaseSeq] = useState(plan?.updatedBySeq ?? 0);
  const [reason, setReason] = useState('');
  const [childTitles, setChildTitles] = useState<Record<string, string>>({});
  const [confirming, setConfirming] = useState<'edit' | 'replan' | null>(null);
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      setGroups(structuredClone(plan?.groups ?? []));
      setBaseSeq(plan?.updatedBySeq ?? 0);
    }
  }, [open, plan]);

  const update = (id: string, patch: Partial<SwarmWorkGroup>) =>
    setGroups((current) => current.map((group) => group.id === id ? { ...group, ...patch } : group));
  const setChild = (parent: SwarmWorkGroup, child: SwarmWorkGroup, patch: Partial<SwarmWorkGroup>) =>
    update(parent.id, { children: parent.children?.map(item => item.id === child.id ? { ...item, ...patch } : item) });
  const active = groups.filter((group) => !group.mergedInto);
  const duplicateTitles = active.filter((group, index) =>
    active.findIndex((other) => other.title.trim().toLocaleLowerCase() === group.title.trim().toLocaleLowerCase()) !== index);
  const unassigned = active.flatMap(group => [group, ...group.children ?? []]).filter(task => !task.ownerRoleIds.length);
  const errors = [
    ...(duplicateTitles.length ? [`有 ${duplicateTitles.length} 个重复标题，请核对是否应合并。`] : []),
    ...(unassigned.length ? [`有 ${unassigned.length} 个任务尚未指定负责人。`] : []),
    ...(active.length > 6 ? ['工作组超过 6 个，请检查是否过度拆分。'] : []),
  ];
  const apply = async () => {
    if (!confirming || !reason.trim()) return;
    setBusy(true);
    setNotice('');
    try {
      await onEditPlan({ expectedPlanSeq: baseSeq, reason: reason.trim(),
        ...(confirming === 'edit' ? { groups } : {}) });
      setNotice(confirming === 'edit' ? '计划已由后端确认，并通知主 Agent 复核。' : '已请求主 Agent 重新规划。');
      setConfirming(null);
      setOpen(false);
      setReason('');
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
      setConfirming(null);
    } finally { setBusy(false); }
  };

  return <section className="rounded-xl border p-3 text-xs" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
    <div className="flex items-center justify-between gap-2">
      <strong>任务规划</strong>
      <button type="button" onClick={() => setOpen(!open)} aria-expanded={open}>{open ? '收起' : '调整计划'}</button>
    </div>
    {plan?.changeReason && <p className="mt-1">最近变更：{plan.changeReason}</p>}
    {errors.map((warning) => <p key={warning} className="mt-1">{warning}</p>)}
    {notice && <p role="status" className="mt-2">{notice}</p>}
    {open && <div className="mt-3 space-y-3">
      {(plan?.updatedBySeq ?? 0) !== baseSeq && <p role="alert">计划已更新，请收起并重新打开后再编辑。</p>}
      {active.map((group) => <fieldset key={group.id} className="space-y-2 rounded-lg border p-2"
        style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
        <legend>{group.title}</legend>
        <div>负责人
          <div className="mt-1 flex flex-wrap gap-2">
            {members.map((member) => <label key={member.roleId}>
              <input type="checkbox" checked={group.ownerRoleIds.includes(member.roleId)}
                onChange={(event) => update(group.id, { ownerRoleIds: event.target.checked
                  ? [...group.ownerRoleIds, member.roleId]
                  : group.ownerRoleIds.filter((id) => id !== member.roleId) })} /> {member.roleId}
            </label>)}
          </div>
        </div>
        <label>优先级{' '}
          <select value={group.priority ?? 'normal'} onChange={(event) => update(group.id, { priority: event.target.value as 'high' | 'normal' | 'low' })}>
            <option value="high">高</option><option value="normal">普通</option><option value="low">低</option>
          </select>
        </label>{' '}
        <label><input type="checkbox" checked={!!group.locked}
          onChange={(event) => update(group.id, { locked: event.target.checked })} /> 锁定计划结构</label>
        <label className="block">合并到{' '}
          <select value="" onChange={(event) => {
            const target = event.target.value;
            if (target) setGroups(current => current.map(item =>
              item.id === group.id || item.mergedInto === group.id ? { ...item, mergedInto: target } : item));
          }}>
            <option value="">选择目标</option>
            {active.filter((other) => other.id !== group.id).map((other) => <option key={other.id} value={other.id}>{other.title}</option>)}
          </select>
        </label>
        {group.children?.map(child => <details key={child.id}>
          <summary className="cursor-pointer break-words">{child.title} · {child.ownerRoleIds.join('、') || '未指派'}</summary>
          <div className="my-2 flex flex-wrap gap-2">
            {members.map(member => <label key={member.roleId}>
              <input type="checkbox" checked={child.ownerRoleIds.includes(member.roleId)}
                onChange={e => setChild(group, child, { ownerRoleIds: e.target.checked
                  ? [...child.ownerRoleIds, member.roleId] : child.ownerRoleIds.filter(id => id !== member.roleId) })} /> {member.roleId}
            </label>)}
            <label>优先级{' '}
              <select value={child.priority ?? 'normal'} onChange={e => setChild(group, child, { priority: e.target.value as SwarmWorkGroup['priority'] })}>
                <option value="high">高</option><option value="normal">普通</option><option value="low">低</option>
              </select>
            </label>
            <label><input type="checkbox" checked={!!child.locked} onChange={e => setChild(group, child, { locked: e.target.checked })} /> 仅锁定此项</label>
          </div>
        </details>)}
        <label className="block">新子任务标题
          <input className="ml-1 rounded border px-2 py-1" value={childTitles[group.id] ?? ''}
            onChange={(event) => setChildTitles((titles) => ({ ...titles, [group.id]: event.target.value }))} />
        </label>
        <button type="button" disabled={!childTitles[group.id]?.trim()} onClick={() => {
          const title = childTitles[group.id]?.trim();
          if (!title) return;
          const id = `task-${crypto.randomUUID()}`;
          update(group.id, { children: [...(group.children ?? []), {
            id, title, ownerRoleIds: [...group.ownerRoleIds], status: 'pending',
          }] });
          setChildTitles((titles) => ({ ...titles, [group.id]: '' }));
        }}>拆分：添加子任务</button>
      </fieldset>)}
      {groups.filter((group) => group.mergedInto).map((group) => <p key={group.id}>
        {group.title} → {groups.find((item) => item.id === group.mergedInto)?.title ?? group.mergedInto}
        {' '}<button type="button" onClick={() => update(group.id, { mergedInto: undefined })}>撤销合并</button>
      </p>)}
      <label className="block">调整依据
        <textarea className="mt-1 w-full rounded border px-2 py-1" value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>
      <div className="flex flex-wrap gap-3">
        <button type="button" disabled={!reason.trim() || busy || !active.length} onClick={() => setConfirming('edit')}>预览并提交调整</button>
        <button type="button" disabled={!reason.trim() || busy} onClick={() => setConfirming('replan')}>要求重新规划</button>
      </div>
      {confirming && <div role="alert" className="space-y-2 rounded-lg border p-2">
        <p>{confirming === 'edit'
          ? '改派或合并将撤销原负责人尚未读取、带任务 ID 的主 Agent 派工通知。已送达、进行中或没有任务 ID 的工作不会自动停止。新派工由主 Agent 复核后发出。合并保留原组历史。'
          : '将通知主 Agent 根据以上依据重新规划。'}</p>
        {confirming === 'edit' && <ul className="list-disc pl-4">
          {groups.filter((group) => JSON.stringify(group) !== JSON.stringify(plan?.groups.find((old) => old.id === group.id))).map((group) =>
            <li key={group.id}>{group.title}：{group.mergedInto
              ? `合并至 ${groups.find((other) => other.id === group.mergedInto)?.title ?? group.mergedInto}`
              : `负责人 ${group.ownerRoleIds.join('、') || '未指定'}；优先级 ${group.priority ?? 'normal'}；${group.locked ? '锁定' : '未锁定'}；子任务 ${group.children?.map(child => `${child.title}（${child.ownerRoleIds.join('、') || '未指派'} · ${child.priority ?? 'normal'}${child.locked ? ' · 锁定' : ''}）`).join('、') || '无'}`}</li>)}
        </ul>}
        <p>依据：{reason}</p>
        <button type="button" disabled={busy || (plan?.updatedBySeq ?? 0) !== baseSeq} onClick={() => void apply()}>确认提交</button>{' '}
        <button type="button" disabled={busy} onClick={() => setConfirming(null)}>返回修改</button>
      </div>}
    </div>}
  </section>;
}
