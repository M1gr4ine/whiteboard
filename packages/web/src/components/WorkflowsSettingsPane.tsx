import { useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cpu,
  GitBranch,
  Layers,
  ShieldCheck,
  Sliders,
} from 'lucide-react';
import type {
  ClientKind,
  ProviderCapability,
  RoleProfile,
  UpdateRoleProfileRequest,
  WorkflowPreset,
} from '@whiteboard/protocol';
import { getClientMeta, quotaColor } from '../api/format';

export interface WorkflowsSettingsPaneProps {
  roles: RoleProfile[];
  workflows: WorkflowPreset[];
  providers: ProviderCapability[];
  onUpdateRole: (
    roleId: string,
    patch: Omit<UpdateRoleProfileRequest, 'roleId'>,
  ) => Promise<unknown>;
}

export function WorkflowsSettingsPane({
  roles,
  workflows,
  providers,
  onUpdateRole,
}: WorkflowsSettingsPaneProps) {
  const [busyRoleId, setBusyRoleId] = useState<string | null>(null);

  const handlePatchRole = async (
    roleId: string,
    patch: Omit<UpdateRoleProfileRequest, 'roleId'>,
  ) => {
    setBusyRoleId(roleId);
    try {
      await onUpdateRole(roleId, patch);
    } finally {
      setBusyRoleId(null);
    }
  };

  return (
    <div
      className="flex h-full flex-1 flex-col overflow-y-auto p-5 space-y-6"
      style={{ backgroundColor: 'var(--wb-canvas)' }}
      data-testid="settings-view"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2">
            <Sliders size={16} style={{ color: 'var(--wb-cobalt)' }} />
            <h1
              className="text-[16px] font-semibold"
              style={{ color: 'var(--wb-text)' }}
            >
              岗位编排与工作流设置
            </h1>
          </div>
          <p
            className="mt-0.5 text-[12px]"
            style={{ color: 'var(--wb-text-secondary)' }}
          >
            数据驱动的可伸缩研发角色槽位（关闭岗位后看板将通过 `ROLE_DISABLED_IN_WORKFLOW` 拦截误唤醒），如实对齐各客户端模型与配额能力。
          </p>
        </div>
      </div>

      {/* Section 1: Extensible Role Profiles */}
      <section
        className="rounded-2xl border overflow-hidden"
        style={{
          backgroundColor: 'var(--wb-surface)',
          borderColor: 'var(--wb-border)',
        }}
      >
        <div
          className="flex items-center justify-between border-b px-4 py-3"
          style={{ borderColor: 'var(--wb-border)' }}
        >
          <div className="flex items-center gap-2">
            <Cpu size={14} style={{ color: 'var(--wb-emerald)' }} />
            <h2
              className="text-[13px] font-semibold"
              style={{ color: 'var(--wb-text)' }}
            >
              可伸缩软件工程岗位 (board_role_profiles)
            </h2>
          </div>
          <span
            className="wb-tnum text-[11px]"
            style={{ color: 'var(--wb-text-muted)' }}
          >
            已启用 {roles.filter((r) => r.enabled).length} / {roles.length}
          </span>
        </div>

        <div className="divide-y" style={{ borderColor: 'var(--wb-border)' }}>
          {roles.map((role) => {
            const provider = providers.find((p) => p.client === role.client);
            const meta = getClientMeta(role.client);
            const isBusy = busyRoleId === role.roleId;
            const isWindowsCodexCustom =
              role.client === 'codex' &&
              provider?.requiresHoldConfirmForCustomModel &&
              role.model !== null &&
              role.model !== provider.defaultModel;

            return (
              <div
                key={role.roleId}
                className="flex flex-wrap items-center justify-between gap-4 px-4 py-3.5 transition-opacity"
                style={{
                  opacity: role.enabled ? 1 : 0.62,
                  borderColor: 'var(--wb-border)',
                }}
              >
                <div className="min-w-[240px] flex-1">
                  <div className="flex items-center gap-2">
                    <span
                      className="h-2.5 w-2.5 rounded-full"
                      style={{
                        backgroundColor: role.accentColor ?? meta.color,
                      }}
                    />
                    <span
                      className="wb-mono text-[13px] font-semibold"
                      style={{ color: 'var(--wb-text)' }}
                    >
                      @{role.roleId}
                    </span>
                    <span
                      className="text-[12px] font-medium"
                      style={{ color: 'var(--wb-text-secondary)' }}
                    >
                      {role.title}
                    </span>
                    <span
                      className="wb-mono rounded px-1.5 py-0.5 text-[10px]"
                      style={{
                        backgroundColor: 'var(--wb-hover)',
                        color: 'var(--wb-text-muted)',
                      }}
                    >
                      {role.workspaceMode}
                    </span>
                  </div>
                  <p
                    className="mt-1 text-[11.5px]"
                    style={{ color: 'var(--wb-text-muted)' }}
                  >
                    {role.responsibilities}
                  </p>
                  {isWindowsCodexCustom && (
                    <div
                      className="mt-1.5 inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10.5px]"
                      style={{
                        backgroundColor: 'var(--wb-amber-soft)',
                        color: 'var(--wb-amber)',
                      }}
                    >
                      <AlertTriangle size={11} />
                      <span>
                        Windows 端 Codex 指定非默认子型号将在启动前弹出 hold_confirm 拍板卡
                      </span>
                    </div>
                  )}
                </div>

                {/* Controls: Client + Model + Enable Switch */}
                <div className="flex flex-wrap items-center gap-2.5">
                  <select
                    aria-label={`${role.roleId} 客户端`}
                    disabled={isBusy}
                    value={role.client}
                    onChange={(e) => {
                      const nextClient = e.target.value as ClientKind;
                      const nextProv = providers.find(
                        (p) => p.client === nextClient,
                      );
                      void handlePatchRole(role.roleId, {
                        client: nextClient,
                        model:
                          nextClient === 'codex'
                            ? null
                            : nextProv?.defaultModel ?? null,
                      });
                    }}
                    className="rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium focus:outline-none"
                    style={{
                      backgroundColor: 'var(--wb-card-subtle)',
                      borderColor: 'var(--wb-border-strong)',
                      color: 'var(--wb-text)',
                    }}
                  >
                    {providers.map((p) => (
                      <option key={p.client} value={p.client}>
                        {p.displayName}
                      </option>
                    ))}
                  </select>

                  <select
                    aria-label={`${role.roleId} 模型`}
                    disabled={isBusy}
                    value={role.model ?? '__default__'}
                    onChange={(e) => {
                      const val = e.target.value;
                      void handlePatchRole(role.roleId, {
                        model: val === '__default__' ? null : val,
                      });
                    }}
                    className="wb-mono rounded-lg border px-2.5 py-1.5 text-[11px] focus:outline-none"
                    style={{
                      backgroundColor: 'var(--wb-card-subtle)',
                      borderColor: 'var(--wb-border-strong)',
                      color: 'var(--wb-text)',
                    }}
                  >
                    <option value="__default__">
                      {role.client === 'codex'
                        ? `客户端默认 (${provider?.defaultModel ?? 'gpt-6.2-astra'})`
                        : `默认 (${provider?.defaultModel ?? 'default'})`}
                    </option>
                    {(provider?.models ?? []).map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.label}
                        {m.quota ? ` (${m.quota.left}%)` : ''}
                      </option>
                    ))}
                  </select>

                  <button
                    type="button"
                    role="switch"
                    aria-checked={role.enabled}
                    disabled={isBusy}
                    onClick={() =>
                      void handlePatchRole(role.roleId, {
                        enabled: !role.enabled,
                      })
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11px] font-semibold transition-colors"
                    style={{
                      backgroundColor: role.enabled
                        ? 'var(--wb-emerald-soft)'
                        : 'var(--wb-hover)',
                      borderColor: role.enabled
                        ? 'var(--wb-emerald-border)'
                        : 'var(--wb-border)',
                      color: role.enabled
                        ? 'var(--wb-emerald)'
                        : 'var(--wb-text-muted)',
                    }}
                  >
                    {role.enabled ? <Check size={12} /> : null}
                    <span>{role.enabled ? '已启用' : '已禁用'}</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Section 2: Honest Provider Capabilities Matrix */}
      <section
        className="rounded-2xl border overflow-hidden"
        style={{
          backgroundColor: 'var(--wb-surface)',
          borderColor: 'var(--wb-border)',
        }}
      >
        <div
          className="flex items-center gap-2 border-b px-4 py-3"
          style={{ borderColor: 'var(--wb-border)' }}
        >
          <ShieldCheck size={14} style={{ color: 'var(--wb-cobalt)' }} />
          <h2
            className="text-[13px] font-semibold"
            style={{ color: 'var(--wb-text)' }}
          >
            真实客户端模型能力与配额对齐
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-3 p-4 md:grid-cols-2 xl:grid-cols-3">
          {providers.map((p) => {
            const meta = getClientMeta(p.client);
            return (
              <div
                key={p.client}
                className="rounded-xl border p-3.5"
                style={{
                  backgroundColor: 'var(--wb-card-subtle)',
                  borderColor: 'var(--wb-border)',
                }}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className="flex h-6 w-6 items-center justify-center rounded-md text-[11px] font-bold"
                      style={{
                        backgroundColor: meta.softBg,
                        color: meta.color,
                        border: `1px solid ${meta.borderColor}`,
                      }}
                    >
                      {meta.monogram}
                    </span>
                    <div>
                      <div
                        className="text-[12.5px] font-semibold"
                        style={{ color: 'var(--wb-text)' }}
                      >
                        {p.displayName}
                      </div>
                      <div
                        className="wb-mono text-[10.5px]"
                        style={{ color: 'var(--wb-text-muted)' }}
                      >
                        默认：{p.defaultModel}
                      </div>
                    </div>
                  </div>
                  {p.quota && (
                    <span
                      className="wb-mono rounded-md px-2 py-0.5 text-[11px] font-semibold"
                      style={{
                        backgroundColor: 'var(--wb-hover)',
                        color: quotaColor(p.quota.left),
                      }}
                    >
                      {p.quota.left}% 余量
                    </span>
                  )}
                </div>

                <div className="mt-2.5 flex flex-wrap gap-1.5 text-[10.5px]">
                  <span
                    className="rounded px-1.5 py-0.5"
                    style={{
                      backgroundColor: p.atStart
                        ? 'var(--wb-emerald-soft)'
                        : 'var(--wb-hover)',
                      color: p.atStart
                        ? 'var(--wb-emerald)'
                        : 'var(--wb-text-muted)',
                    }}
                  >
                    启动锁模型：{p.atStart ? '支持' : '遵循客户端默认'}
                  </span>
                  <span
                    className="rounded px-1.5 py-0.5"
                    style={{
                      backgroundColor: p.perMessage
                        ? 'var(--wb-cobalt-soft)'
                        : 'var(--wb-hover)',
                      color: p.perMessage
                        ? 'var(--wb-cobalt)'
                        : 'var(--wb-text-muted)',
                    }}
                  >
                    单轮切模型：{p.perMessage ? '支持' : '固定'}
                  </span>
                </div>

                {p.honestDefaultNotice && (
                  <p
                    className="mt-2 text-[11px] leading-relaxed"
                    style={{ color: 'var(--wb-text-secondary)' }}
                  >
                    {p.honestDefaultNotice}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Section 3: Workflow Presets */}
      <section
        className="rounded-2xl border overflow-hidden"
        style={{
          backgroundColor: 'var(--wb-surface)',
          borderColor: 'var(--wb-border)',
        }}
      >
        <div
          className="flex items-center gap-2 border-b px-4 py-3"
          style={{ borderColor: 'var(--wb-border)' }}
        >
          <GitBranch size={14} style={{ color: 'var(--wb-amber)' }} />
          <h2
            className="text-[13px] font-semibold"
            style={{ color: 'var(--wb-text)' }}
          >
            内置工作流阶段编排 (board_workflow_presets)
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-3 p-4 lg:grid-cols-3">
          {workflows.map((wf) => (
            <div
              key={wf.presetId}
              className="rounded-xl border p-3.5"
              style={{
                backgroundColor: 'var(--wb-card-subtle)',
                borderColor: 'var(--wb-border)',
              }}
            >
              <div className="flex items-center justify-between">
                <h3
                  className="text-[13px] font-semibold"
                  style={{ color: 'var(--wb-text)' }}
                >
                  {wf.name}
                </h3>
                <span
                  className="wb-mono text-[10.5px]"
                  style={{ color: 'var(--wb-text-muted)' }}
                >
                  自驱上限 {wf.maxAutonomousTurns}
                </span>
              </div>
              <p
                className="mt-1 text-[11.5px]"
                style={{ color: 'var(--wb-text-secondary)' }}
              >
                {wf.description}
              </p>

              <div className="mt-3 space-y-1.5">
                {wf.stages.map((st) => (
                  <div
                    key={st.id}
                    className="flex items-center justify-between gap-2 rounded-lg border px-2.5 py-1.5 text-[11px]"
                    style={{
                      backgroundColor: 'var(--wb-elevated)',
                      borderColor: 'var(--wb-border)',
                    }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <Layers size={11} style={{ color: 'var(--wb-cobalt)' }} />
                      <span
                        className="truncate font-medium"
                        style={{ color: 'var(--wb-text)' }}
                      >
                        {st.title}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {st.roleIds.map((rid) => (
                        <span
                          key={rid}
                          className="wb-mono rounded px-1.5 py-0.5 text-[10px]"
                          style={{
                            backgroundColor:
                              st.roleIds.length > 1
                                ? 'var(--wb-emerald-soft)'
                                : 'var(--wb-hover)',
                            color:
                              st.roleIds.length > 1
                                ? 'var(--wb-emerald)'
                                : 'var(--wb-text-secondary)',
                          }}
                        >
                          @{rid}
                        </span>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}
