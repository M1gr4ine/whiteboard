import { useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  Crown,
  GitBranch,
  GitMerge,
  Loader2,
  Pencil,
  Plus,
  RotateCcw,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import {
  profileKindForStyle,
  resolveSwarmStyle,
  type ProviderCapability,
  type RoleProfile,
  type StageHandoff,
  type SwarmStyle,
  type WorkflowMode,
  type WorkflowPreset,
  type WorkflowStage,
} from '@whiteboard/protocol';
import { getEffectiveModelLabel, getRoleDisplayName } from '../api/format';
import {
  CAPABILITY_BETA_TOOLTIP,
  filterRolesByKind,
  getSwarmStyleLabel,
  orderWorkflowPresets,
  reconcileSwarmStyleSelection,
  resolveRoleKind,
} from '../api/swarmUi';
import { CapabilityBetaBadge } from './CapabilityBetaBadge';
import { M3SegmentedControl } from './M3SegmentedControl';
import { WorkflowPipelinePreview } from './WorkflowPipelinePreview';

export interface WorkflowPresetDraftInput {
  presetId?: string;
  name: string;
  description?: string;
  mode?: WorkflowMode;
  swarmStyle?: SwarmStyle;
  coordinatorRoleId?: string;
  includeAllEnabledRoles?: boolean;
  maxAutonomousTurns: number;
  stages: WorkflowStage[];
}

export interface WorkflowSettingsPanelProps {
  workflows: WorkflowPreset[];
  roles: RoleProfile[];
  providers: ProviderCapability[];
  theme: 'dark' | 'light';
  onCreateWorkflow: (input: WorkflowPresetDraftInput) => Promise<unknown>;
  onUpdateWorkflow: (
    presetId: string,
    patch: Omit<WorkflowPresetDraftInput, 'presetId'>,
  ) => Promise<unknown>;
  onDeleteWorkflow: (presetId: string) => Promise<unknown>;
  onResetWorkflow: (presetId: string) => Promise<unknown>;
}

function makeEmptyStage(index: number, fallbackRoleId: string): WorkflowStage {
  return {
    id: `stage-${Date.now().toString(36)}-${index}`,
    title: `${index + 1}. 新阶段`,
    description: '',
    roleIds: fallbackRoleId ? [fallbackRoleId] : [],
    handoff: 'auto_on_done',
  };
}

function cloneStages(stages: WorkflowStage[]): WorkflowStage[] {
  return stages.map((s) => ({
    ...s,
    description: s.description ?? '',
    roleIds: [...s.roleIds],
  }));
}

interface StageListEditorProps {
  stages: WorkflowStage[];
  roles: RoleProfile[];
  onChange: (next: WorkflowStage[]) => void;
}

function StageListEditor({ stages, roles, onChange }: StageListEditorProps) {
  const defaultRoleId =
    roles.find((r) => r.enabled)?.roleId ?? roles[0]?.roleId ?? 'backend';

  const updateStage = (idx: number, patch: Partial<WorkflowStage>) => {
    onChange(stages.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const toggleRole = (idx: number, roleId: string) => {
    const stage = stages[idx];
    const has = stage.roleIds.includes(roleId);
    const nextRoles = has
      ? stage.roleIds.filter((r) => r !== roleId)
      : [...stage.roleIds, roleId];
    updateStage(idx, { roleIds: nextRoles });
  };

  const moveStage = (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= stages.length) return;
    const next = [...stages];
    const [moved] = next.splice(idx, 1);
    next.splice(target, 0, moved);
    onChange(next);
  };

  const removeStage = (idx: number) => {
    if (stages.length <= 1) return;
    onChange(stages.filter((_, i) => i !== idx));
  };

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between">
        <span
          className="text-[12px] font-medium"
          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
        >
          阶段编排（单阶段选多个角色将自动并行执行并汇合）
        </span>
        <button
          type="button"
          onClick={() =>
            onChange([...stages, makeEmptyStage(stages.length, defaultRoleId)])
          }
          className="m3-interactive inline-flex h-8 items-center gap-1 px-3 text-[12px] font-medium"
          style={{
            borderRadius: '16px',
            backgroundColor: 'var(--md-sys-color-secondary-container)',
            color: 'var(--md-sys-color-on-secondary-container)',
          }}
        >
          <Plus size={13} />
          <span>添加阶段</span>
        </button>
      </div>

      {stages.map((stage, idx) => (
        <div
          key={`${stage.id}-${idx}`}
          className="space-y-2.5 border p-3.5"
          style={{
            borderRadius: '16px',
            backgroundColor: 'var(--md-sys-color-surface-container)',
            borderColor: 'var(--md-sys-color-outline-variant)',
          }}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <span
                className="wb-tnum flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-semibold"
                style={{
                  backgroundColor: 'var(--md-sys-color-primary-container)',
                  color: 'var(--md-sys-color-on-primary-container)',
                }}
              >
                {idx + 1}
              </span>
              <input
                type="text"
                value={stage.title}
                onChange={(e) => updateStage(idx, { title: e.target.value })}
                placeholder="阶段名称，例如 1. 方案设计"
                className="h-9 min-w-[160px] flex-1 border px-3 text-[13px]"
                style={{
                  borderRadius: '10px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              />
            </div>

            <div className="flex items-center gap-1">
              <select
                aria-label={`第 ${idx + 1} 阶段交接方式`}
                value={stage.handoff}
                onChange={(e) =>
                  updateStage(idx, { handoff: e.target.value as StageHandoff })
                }
                className="h-9 border px-2.5 text-[12px]"
                style={{
                  borderRadius: '10px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              >
                <option value="auto_on_done">完成后自动流转</option>
                <option value="user_gate">人工确认后放行</option>
              </select>

              <button
                type="button"
                disabled={idx === 0}
                onClick={() => moveStage(idx, -1)}
                title="上移阶段"
                className="m3-interactive flex h-8 w-8 items-center justify-center rounded-full disabled:opacity-35"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                <ArrowUp size={14} />
              </button>
              <button
                type="button"
                disabled={idx === stages.length - 1}
                onClick={() => moveStage(idx, 1)}
                title="下移阶段"
                className="m3-interactive flex h-8 w-8 items-center justify-center rounded-full disabled:opacity-35"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                <ArrowDown size={14} />
              </button>
              <button
                type="button"
                disabled={stages.length <= 1}
                onClick={() => removeStage(idx)}
                title="删除阶段"
                className="m3-interactive flex h-8 w-8 items-center justify-center rounded-full disabled:opacity-35"
                style={{ color: 'var(--md-sys-color-error)' }}
              >
                <Trash2 size={14} />
              </button>
            </div>
          </div>

          <input
            type="text"
            value={stage.description ?? ''}
            onChange={(e) => updateStage(idx, { description: e.target.value })}
            placeholder="阶段说明与产出预期（可选）"
            className="h-9 w-full border px-3 text-[12.5px]"
            style={{
              borderRadius: '10px',
              backgroundColor: 'var(--md-sys-color-surface-container-low)',
              borderColor: 'var(--md-sys-color-outline-variant)',
              color: 'var(--md-sys-color-on-surface)',
            }}
          />

          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-[11.5px]">
              <span style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
                参与角色
              </span>
              {stage.roleIds.length > 1 && (
                <span
                  className="inline-flex items-center gap-1 text-[11px] font-medium"
                  style={{ color: 'var(--md-sys-color-tertiary)' }}
                >
                  <GitMerge size={11} />
                  <span>{stage.roleIds.length} 个角色并行汇合</span>
                </span>
              )}
            </div>
            <div className="flex flex-wrap gap-1.5">
              {roles.map((role) => {
                const selected = stage.roleIds.includes(role.roleId);
                return (
                  <button
                    key={role.roleId}
                    type="button"
                    onClick={() => toggleRole(idx, role.roleId)}
                    className="m3-interactive inline-flex h-8 items-center gap-1.5 border px-2.5 text-[12px] font-medium"
                    style={{
                      borderRadius: '12px',
                      backgroundColor: selected
                        ? 'var(--md-sys-color-secondary-container)'
                        : 'var(--md-sys-color-surface-container-low)',
                      borderColor: selected
                        ? 'var(--md-sys-color-primary)'
                        : 'var(--md-sys-color-outline-variant)',
                      color: selected
                        ? 'var(--md-sys-color-on-secondary-container)'
                        : 'var(--md-sys-color-on-surface-variant)',
                      opacity: role.enabled ? 1 : 0.55,
                    }}
                  >
                    {selected && <Check size={12} />}
                    <span>{getRoleDisplayName(role.roleId, roles)}</span>
                    <span className="wb-mono text-[10.5px] opacity-75">
                      @{role.roleId}
                    </span>
                    {resolveRoleKind(role) === 'capability' && (
                      <span
                        className="rounded-[5px] px-1 py-0 text-[9.5px]"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-tertiary-container)',
                          color: 'var(--md-sys-color-on-tertiary-container)',
                        }}
                      >
                        能力卡
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ))}
    </div>
  );
}

interface SwarmConfigEditorProps {
  swarmStyle: SwarmStyle;
  coordinatorRoleId: string;
  includeAllEnabledRoles: boolean;
  poolRoleIds: string[];
  handoff: StageHandoff;
  roles: RoleProfile[];
  providers: ProviderCapability[];
  onChangeSwarmStyle: (style: SwarmStyle) => void;
  onChangeCoordinator: (roleId: string) => void;
  onChangeIncludeAll: (next: boolean) => void;
  onChangePoolRoles: (roleIds: string[]) => void;
  onChangeHandoff: (handoff: StageHandoff) => void;
}

function SwarmConfigEditor({
  swarmStyle,
  coordinatorRoleId,
  includeAllEnabledRoles,
  poolRoleIds,
  handoff,
  roles,
  providers,
  onChangeSwarmStyle,
  onChangeCoordinator,
  onChangeIncludeAll,
  onChangePoolRoles,
  onChangeHandoff,
}: SwarmConfigEditorProps) {
  const isCapability = swarmStyle === 'capability';
  const matchingKind = profileKindForStyle(swarmStyle);
  const matchingRoles = filterRolesByKind(roles, matchingKind);
  const enabledMatchingRoles = matchingRoles.filter((r) => r.enabled);
  const coordinatorOptions = matchingRoles.filter(
    (r) => r.enabled || r.roleId === coordinatorRoleId,
  );
  const selectedCoordValid = coordinatorOptions.some(
    (r) => r.roleId === coordinatorRoleId,
  );

  const togglePoolRole = (roleId: string) => {
    if (roleId === coordinatorRoleId) return;
    const has = poolRoleIds.includes(roleId);
    onChangePoolRoles(
      has
        ? poolRoleIds.filter((r) => r !== roleId)
        : [...poolRoleIds, roleId],
    );
  };

  return (
    <div
      className="space-y-3 border p-4"
      style={{
        borderRadius: '16px',
        backgroundColor: 'var(--md-sys-color-surface-container)',
        borderColor: 'var(--md-sys-color-outline-variant)',
      }}
    >
      {/* M3 Segmented Button: 岗位编排 / 能力编排 (Beta) */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-[12px]">
          <span
            className="font-medium"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            Swarm 编排方式
          </span>
          <span
            className="text-[11px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {isCapability ? '仅从「能力卡」池调度' : '仅从「岗位」池调度'}
          </span>
        </div>

        <M3SegmentedControl<SwarmStyle>
          ariaLabel="选择 Swarm 编排方式"
          testId="swarm-style-segmented"
          size="sm"
          value={swarmStyle}
          onChange={onChangeSwarmStyle}
          options={[
            {
              value: 'roles',
              label: '岗位编排',
              title: '按岗位职责分工，审查意见统一由主导人裁决',
              testId: 'swarm-style-roles',
            },
            {
              value: 'capability',
              label: '能力编排',
              badge: <CapabilityBetaBadge size="xs" />,
              title: CAPABILITY_BETA_TOOLTIP,
              testId: 'swarm-style-capability',
            },
          ]}
        />

        {isCapability && (
          <div
            data-testid="swarm-capability-beta-hint"
            className="flex flex-wrap items-center gap-2 rounded-[10px] border px-3 py-2 text-[11.5px]"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container-low)',
              borderColor: 'var(--md-sys-color-outline-variant)',
              color: 'var(--md-sys-color-on-surface-variant)',
            }}
          >
            <CapabilityBetaBadge showFullLabel size="xs" />
            <span>
              按模型能力卡动态派工，成员间可直接交接与返工；可在下方自由更换主导人，或在「角色与模型」调整各能力卡模型与思考等级。
            </span>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-[12px]">
          <span
            className="flex items-center gap-1 font-medium"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            <Crown size={12} style={{ color: 'var(--md-sys-color-primary)' }} />
            <span>
              {isCapability
                ? '主导人能力卡（Coordinator）'
                : '主导人（Coordinator）'}
            </span>
          </span>
          <select
            data-testid="swarm-coordinator-select"
            value={selectedCoordValid ? coordinatorRoleId : ''}
            onChange={(e) => {
              const nextCoord = e.target.value;
              onChangeCoordinator(nextCoord);
              if (nextCoord && !poolRoleIds.includes(nextCoord)) {
                onChangePoolRoles([nextCoord, ...poolRoleIds]);
              }
            }}
            className="h-9 w-full border px-2.5 text-[12.5px]"
            style={{
              borderRadius: '10px',
              backgroundColor: 'var(--md-sys-color-surface-container-low)',
              borderColor: 'var(--md-sys-color-outline-variant)',
              color: 'var(--md-sys-color-on-surface)',
            }}
          >
            {!selectedCoordValid && (
              <option value="">
                {enabledMatchingRoles.length > 0
                  ? isCapability
                    ? '请选择主导能力卡…'
                    : '请选择主导岗位…'
                  : isCapability
                    ? '暂无已启用能力卡'
                    : '暂无已启用岗位'}
              </option>
            )}
            {coordinatorOptions.map((r) => {
              const modelLabel = getEffectiveModelLabel(
                r.client,
                r.model,
                providers,
              );
              const disabledSuffix = r.enabled ? '' : ' · 已停用';
              return (
                <option key={r.roleId} value={r.roleId}>
                  {isCapability
                    ? `@${r.roleId} · ${r.title} (${modelLabel})${disabledSuffix}`
                    : `${r.title} (@${r.roleId})${disabledSuffix}`}
                </option>
              );
            })}
          </select>
        </label>

        <label className="space-y-1 text-[12px]">
          <span
            className="block font-medium"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            主导人汇总交付方式
          </span>
          <select
            value={handoff}
            onChange={(e) => onChangeHandoff(e.target.value as StageHandoff)}
            className="h-9 w-full border px-2.5 text-[12.5px]"
            style={{
              borderRadius: '10px',
              backgroundColor: 'var(--md-sys-color-surface-container-low)',
              borderColor: 'var(--md-sys-color-outline-variant)',
              color: 'var(--md-sys-color-on-surface)',
            }}
          >
            <option value="user_gate">主导人汇总后由我确认交付</option>
            <option value="auto_on_done">主导人标记完成后自动结束</option>
          </select>
        </label>
      </div>

      <div className="flex items-center justify-between gap-3 pt-1">
        <div className="text-[12px]">
          <div
            className="font-medium"
            style={{ color: 'var(--md-sys-color-on-surface)' }}
          >
            {isCapability ? '自动纳入全部已启用能力卡' : '自动纳入全部已启用岗位'}
          </div>
          <div
            className="text-[11px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {isCapability
              ? '开启后只需在「角色与模型」维护能力卡的模型与擅长，新能力卡会自动进入能力编排调度池'
              : '开启后只需在「角色与模型」维护岗位职责，新岗位会自动进入岗位编排调度池'}
          </div>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={includeAllEnabledRoles}
          onClick={() => onChangeIncludeAll(!includeAllEnabledRoles)}
          className="relative inline-flex h-7 w-12 shrink-0 items-center rounded-full border p-0.5 transition-colors"
          style={{
            backgroundColor: includeAllEnabledRoles
              ? 'var(--md-sys-color-primary)'
              : 'var(--md-sys-color-surface-container-highest)',
            borderColor: includeAllEnabledRoles
              ? 'var(--md-sys-color-primary)'
              : 'var(--md-sys-color-outline)',
          }}
        >
          <span
            className="inline-block h-5 w-5 rounded-full transition-transform"
            style={{
              backgroundColor: includeAllEnabledRoles
                ? 'var(--md-sys-color-on-primary)'
                : 'var(--md-sys-color-outline)',
              transform: includeAllEnabledRoles
                ? 'translateX(20px)'
                : 'translateX(2px)',
            }}
          />
        </button>
      </div>

      {!includeAllEnabledRoles && (
        <div className="space-y-1.5 pt-1">
          <div
            className="text-[11.5px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            {isCapability
              ? '选择允许主导人调度的能力卡池（主导人必选）'
              : '选择允许主导人调度的岗位专家池（主导人必选）'}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {matchingRoles.map((role) => {
              const isCoord = role.roleId === coordinatorRoleId;
              const selected = isCoord || poolRoleIds.includes(role.roleId);
              const modelLabel = isCapability
                ? getEffectiveModelLabel(role.client, role.model, providers)
                : null;
              return (
                <button
                  key={role.roleId}
                  type="button"
                  disabled={isCoord}
                  onClick={() => togglePoolRole(role.roleId)}
                  className="m3-interactive inline-flex h-8 items-center gap-1.5 border px-2.5 text-[12px] font-medium"
                  style={{
                    borderRadius: '12px',
                    backgroundColor: selected
                      ? 'var(--md-sys-color-secondary-container)'
                      : 'var(--md-sys-color-surface-container-low)',
                    borderColor: selected
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline-variant)',
                    color: selected
                      ? 'var(--md-sys-color-on-secondary-container)'
                      : 'var(--md-sys-color-on-surface-variant)',
                    opacity: role.enabled ? 1 : 0.55,
                  }}
                >
                  {isCoord ? (
                    <Crown size={12} />
                  ) : selected ? (
                    <Check size={12} />
                  ) : null}
                  <span>{getRoleDisplayName(role.roleId, roles)}</span>
                  <span className="wb-mono text-[10.5px] opacity-75">
                    @{role.roleId}
                  </span>
                  {modelLabel && (
                    <span className="wb-mono text-[10px] opacity-70">
                      ({modelLabel})
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}

export function WorkflowSettingsPanel({
  workflows,
  roles,
  providers,
  theme,
  onCreateWorkflow,
  onUpdateWorkflow,
  onDeleteWorkflow,
  onResetWorkflow,
}: WorkflowSettingsPanelProps) {
  const orderedWorkflows = orderWorkflowPresets(workflows);
  const defaultRoleProfiles = filterRolesByKind(roles, 'role');
  const [expandedId, setExpandedId] = useState<string | null>(
    orderedWorkflows[0]?.presetId ?? null,
  );
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState('');
  const [draftDesc, setDraftDesc] = useState('');
  const [draftMode, setDraftMode] = useState<WorkflowMode>('pipeline');
  const [draftSwarmStyle, setDraftSwarmStyle] = useState<SwarmStyle>('roles');
  const [draftCoordinator, setDraftCoordinator] = useState('tech-lead');
  const [draftIncludeAll, setDraftIncludeAll] = useState(true);
  const [draftMaxTurns, setDraftMaxTurns] = useState(12);
  const [draftStages, setDraftStages] = useState<WorkflowStage[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [newDesc, setNewDesc] = useState('');
  const [newMode, setNewMode] = useState<WorkflowMode>('swarm');
  const [newSwarmStyle, setNewSwarmStyle] = useState<SwarmStyle>('roles');
  const [newCoordinator, setNewCoordinator] = useState(
    defaultRoleProfiles.find((r) => r.roleId === 'tech-lead')?.roleId ??
      defaultRoleProfiles.find((r) => r.enabled)?.roleId ??
      'tech-lead',
  );
  const [newIncludeAll, setNewIncludeAll] = useState(true);
  const [newMaxTurns, setNewMaxTurns] = useState(12);
  const [newStages, setNewStages] = useState<WorkflowStage[]>(() => [
    {
      id: 'swarm-collab',
      title: '岗位编排',
      description: '由主导人按岗位职责动态拆解与并行调度',
      roleIds: defaultRoleProfiles.filter((r) => r.enabled).map((r) => r.roleId),
      handoff: 'user_gate',
    },
  ]);
  const [createError, setCreateError] = useState<string | null>(null);
  const [submittingCreate, setSubmittingCreate] = useState(false);

  const validateDraft = (
    name: string,
    mode: WorkflowMode,
    swarmStyle: SwarmStyle,
    coordinator: string,
    maxTurns: number,
    stages: WorkflowStage[],
  ): string | null => {
    if (!name.trim()) return '请填写流程名称';
    if (!Number.isInteger(maxTurns) || maxTurns < 0 || maxTurns > 100) {
      return '自驱轮次上限需为 0（不限）或 1–100 之间的整数';
    }
    if (mode === 'swarm') {
      const targetKind = profileKindForStyle(swarmStyle);
      const validIds = new Set(
        filterRolesByKind(roles, targetKind).map((r) => r.roleId),
      );
      if (!coordinator || !validIds.has(coordinator)) {
        return swarmStyle === 'capability'
          ? '请选择一个能力卡作为主导人'
          : '请选择一个岗位作为主导人';
      }
    }
    if (stages.length === 0) return '至少需要保留一个阶段';
    for (let i = 0; i < stages.length; i++) {
      const s = stages[i];
      if (!s.title.trim()) return `第 ${i + 1} 阶段名称不能为空`;
      if (s.roleIds.length === 0) {
        return `第 ${i + 1} 阶段（${s.title}）至少选择一个参与成员`;
      }
    }
    return null;
  };

  const beginEdit = (wf: WorkflowPreset) => {
    const resolvedStyle = resolveSwarmStyle(wf) ?? 'roles';
    setExpandedId(wf.presetId);
    setEditingId(wf.presetId);
    setDraftName(wf.name);
    setDraftDesc(wf.description ?? '');
    setDraftMode(wf.mode ?? 'pipeline');
    setDraftSwarmStyle(resolvedStyle);
    setDraftCoordinator(
      wf.coordinatorRoleId ??
        wf.stages[0]?.roleIds[0] ??
        (resolvedStyle === 'capability' ? 'neon' : 'tech-lead'),
    );
    setDraftIncludeAll(Boolean(wf.includeAllEnabledRoles));
    setDraftMaxTurns(wf.maxAutonomousTurns);
    setDraftStages(cloneStages(wf.stages));
    setFormError(null);
  };

  const handleChangeNewSwarmStyle = (nextStyle: SwarmStyle) => {
    const reconciled = reconcileSwarmStyleSelection(
      nextStyle,
      newCoordinator,
      newStages[0]?.roleIds ?? [],
      roles,
    );
    setNewSwarmStyle(nextStyle);
    setNewCoordinator(reconciled.coordinatorRoleId);
    setNewStages((prev) => [
      {
        ...(prev[0] ?? {
          id: 'swarm-collab',
          title: getSwarmStyleLabel(nextStyle),
          handoff: 'user_gate',
        }),
        title: getSwarmStyleLabel(nextStyle),
        roleIds: reconciled.poolRoleIds,
      },
    ]);
    setCreateError(null);
  };

  const handleChangeDraftSwarmStyle = (nextStyle: SwarmStyle) => {
    const reconciled = reconcileSwarmStyleSelection(
      nextStyle,
      draftCoordinator,
      draftStages[0]?.roleIds ?? [],
      roles,
    );
    setDraftSwarmStyle(nextStyle);
    setDraftCoordinator(reconciled.coordinatorRoleId);
    setDraftStages((prev) => [
      {
        ...(prev[0] ?? {
          id: 'swarm-collab',
          title: getSwarmStyleLabel(nextStyle),
          handoff: 'user_gate',
        }),
        roleIds: reconciled.poolRoleIds,
      },
    ]);
    setFormError(null);
  };

  const buildPayloadStages = (
    mode: WorkflowMode,
    swarmStyle: SwarmStyle,
    coordinator: string,
    includeAll: boolean,
    stages: WorkflowStage[],
  ): WorkflowStage[] => {
    if (mode === 'swarm') {
      const base = stages[0];
      const matchingKind = profileKindForStyle(swarmStyle);
      const matchingRoles = filterRolesByKind(roles, matchingKind);
      const matchingSet = new Set(matchingRoles.map((r) => r.roleId));
      const poolRoles = includeAll
        ? Array.from(
            new Set(
              [
                coordinator,
                ...matchingRoles.filter((r) => r.enabled).map((r) => r.roleId),
              ].filter((id) => Boolean(id) && matchingSet.has(id)),
            ),
          )
        : Array.from(
            new Set(
              [coordinator, ...(base?.roleIds ?? [])].filter(
                (id) => Boolean(id) && matchingSet.has(id),
              ),
            ),
          );
      return [
        {
          id: base?.id?.trim() || 'swarm-collab',
          title: base?.title?.trim() || getSwarmStyleLabel(swarmStyle),
          description:
            base?.description?.trim() ||
            (swarmStyle === 'capability'
              ? '主导人按模型能力动态拆解、并行派发并收敛验收'
              : '主导人按岗位职责动态拆解工作组并并行调度'),
          roleIds: poolRoles,
          handoff: base?.handoff ?? 'user_gate',
        },
      ];
    }
    return stages.map((s, idx) => ({
      id: s.id.trim() || `stage-${idx + 1}`,
      title: s.title.trim(),
      description: s.description?.trim() || undefined,
      roleIds: [...s.roleIds],
      handoff: s.handoff,
    }));
  };

  const handleSaveEdit = async (presetId: string) => {
    const normalizedStages = buildPayloadStages(
      draftMode,
      draftSwarmStyle,
      draftCoordinator,
      draftIncludeAll,
      draftStages,
    );
    const err = validateDraft(
      draftName,
      draftMode,
      draftSwarmStyle,
      draftCoordinator,
      draftMaxTurns,
      normalizedStages,
    );
    if (err) {
      setFormError(err);
      return;
    }
    setBusyId(presetId);
    setFormError(null);
    try {
      const res = await onUpdateWorkflow(presetId, {
        name: draftName.trim(),
        description: draftDesc.trim() || undefined,
        mode: draftMode,
        ...(draftMode === 'swarm'
          ? {
              swarmStyle: draftSwarmStyle,
              coordinatorRoleId: draftCoordinator,
              includeAllEnabledRoles: draftIncludeAll,
            }
          : {}),
        maxAutonomousTurns: draftMaxTurns,
        stages: normalizedStages,
      });
      if (res) {
        setEditingId(null);
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const normalizedStages = buildPayloadStages(
      newMode,
      newSwarmStyle,
      newCoordinator,
      newIncludeAll,
      newStages,
    );
    const err = validateDraft(
      newName,
      newMode,
      newSwarmStyle,
      newCoordinator,
      newMaxTurns,
      normalizedStages,
    );
    if (err) {
      setCreateError(err);
      return;
    }
    setSubmittingCreate(true);
    setCreateError(null);
    try {
      const res = await onCreateWorkflow({
        name: newName.trim(),
        description: newDesc.trim() || undefined,
        mode: newMode,
        ...(newMode === 'swarm'
          ? {
              swarmStyle: newSwarmStyle,
              coordinatorRoleId: newCoordinator,
              includeAllEnabledRoles: newIncludeAll,
            }
          : {}),
        maxAutonomousTurns: newMaxTurns,
        stages: normalizedStages,
      });
      if (res) {
        const resetRoles = filterRolesByKind(roles, 'role');
        setCreating(false);
        setNewName('');
        setNewDesc('');
        setNewMode('swarm');
        setNewSwarmStyle('roles');
        setNewCoordinator(
          resetRoles.find((r) => r.roleId === 'tech-lead')?.roleId ??
            resetRoles.find((r) => r.enabled)?.roleId ??
            'tech-lead',
        );
        setNewMaxTurns(12);
        setNewStages([
          {
            id: 'swarm-collab',
            title: '岗位编排',
            description: '由主导人按岗位职责动态拆解与并行调度',
            roleIds: resetRoles.filter((r) => r.enabled).map((r) => r.roleId),
            handoff: 'user_gate',
          },
        ]);
      }
    } finally {
      setSubmittingCreate(false);
    }
  };

  const handleReset = async (presetId: string) => {
    setBusyId(presetId);
    try {
      await onResetWorkflow(presetId);
      if (editingId === presetId) {
        setEditingId(null);
      }
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (presetId: string) => {
    setBusyId(presetId);
    try {
      await onDeleteWorkflow(presetId);
      if (editingId === presetId) setEditingId(null);
      if (expandedId === presetId) setExpandedId(null);
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4" data-testid="workflow-settings-panel">
      <div className="flex items-center justify-between gap-3">
        <div>
          <div
            className="text-[13.5px] font-medium"
            style={{ color: 'var(--md-sys-color-on-surface)' }}
          >
            协作流程预设 ({workflows.length})
          </div>
          <div
            className="mt-0.5 text-[12px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            自定义各阶段参与角色、并行汇合门禁与流转方式；新建会话时可直接展开查看
          </div>
        </div>

        <button
          type="button"
          data-testid="create-workflow-toggle-btn"
          onClick={() => {
            setCreating((v) => !v);
            setCreateError(null);
          }}
          className="m3-interactive inline-flex h-9 shrink-0 items-center gap-1.5 px-3.5 text-[12.5px] font-medium"
          style={{
            borderRadius: '18px',
            backgroundColor: 'var(--md-sys-color-primary-container)',
            color: 'var(--md-sys-color-on-primary-container)',
          }}
        >
          {creating ? <X size={14} /> : <Plus size={14} />}
          <span>{creating ? '收起' : '新建流程'}</span>
        </button>
      </div>

      {/* Create New Custom Workflow Form */}
      {creating && (
        <form
          onSubmit={(e) => void handleCreate(e)}
          data-testid="create-workflow-form"
          className="space-y-4 border p-5"
          style={{
            borderRadius: '20px',
            backgroundColor: 'var(--md-sys-color-surface-container-low)',
            borderColor: 'var(--md-sys-color-primary)',
          }}
        >
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <input
              type="text"
              value={newName}
              onChange={(e) => setNewName(e.target.value)}
              placeholder="流程名称，例如 架构评审专项"
              className="h-10 border px-3 text-[13px] sm:col-span-2"
              style={{
                borderRadius: '10px',
                backgroundColor: 'var(--md-sys-color-surface-container)',
                borderColor: 'var(--md-sys-color-outline-variant)',
                color: 'var(--md-sys-color-on-surface)',
              }}
            />
            <label className="flex items-center gap-2 text-[12px]">
              <span
                className="shrink-0"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                最大轮次(0不限)
              </span>
              <input
                type="number"
                min={0}
                max={100}
                value={newMaxTurns}
                onChange={(e) => {
                  const parsed = Number.parseInt(e.target.value, 10);
                  setNewMaxTurns(Number.isNaN(parsed) ? 0 : Math.max(0, Math.min(100, parsed)));
                }}
                className="wb-mono h-10 w-full border px-3 text-[13px]"
                style={{
                  borderRadius: '10px',
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              />
            </label>
          </div>

          <input
            type="text"
            value={newDesc}
            onChange={(e) => setNewDesc(e.target.value)}
            placeholder="简要说明该流程的适用场景（可选）"
            className="h-10 w-full border px-3 text-[13px]"
            style={{
              borderRadius: '10px',
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderColor: 'var(--md-sys-color-outline-variant)',
              color: 'var(--md-sys-color-on-surface)',
            }}
          />

          <div className="grid grid-cols-2 gap-2">
            {(
              [
                {
                  id: 'swarm' as const,
                  label: 'Swarm 智能编排',
                  sub: '主导人按角色擅长动态拆解并行调度',
                },
                {
                  id: 'pipeline' as const,
                  label: '固定阶段流水线',
                  sub: '按预设阶段顺序与门禁逐步流转',
                },
              ] as const
            ).map((opt) => {
              const active = newMode === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setNewMode(opt.id);
                    if (opt.id === 'swarm') {
                      const reconciled = reconcileSwarmStyleSelection(
                        newSwarmStyle,
                        newCoordinator,
                        newStages[0]?.roleIds ?? [],
                        roles,
                      );
                      setNewCoordinator(reconciled.coordinatorRoleId);
                      setNewStages((prev) => [
                        {
                          ...(prev[0] ?? {
                            id: 'swarm-collab',
                            title: getSwarmStyleLabel(newSwarmStyle),
                            handoff: 'user_gate',
                          }),
                          id: 'swarm-collab',
                          title: getSwarmStyleLabel(newSwarmStyle),
                          roleIds: reconciled.poolRoleIds,
                        },
                      ]);
                    } else if (
                      opt.id === 'pipeline' &&
                      newStages.length === 1 &&
                      newStages[0].id === 'swarm-collab'
                    ) {
                      setNewStages([
                        makeEmptyStage(
                          0,
                          roles.find((r) => r.enabled)?.roleId ?? 'backend',
                        ),
                      ]);
                    }
                  }}
                  className="m3-interactive border px-3 py-2 text-left"
                  style={{
                    borderRadius: '12px',
                    backgroundColor: active
                      ? 'var(--md-sys-color-secondary-container)'
                      : 'var(--md-sys-color-surface-container)',
                    borderColor: active
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline-variant)',
                    color: active
                      ? 'var(--md-sys-color-on-secondary-container)'
                      : 'var(--md-sys-color-on-surface)',
                  }}
                >
                  <div className="flex items-center gap-1.5 text-[12.5px] font-medium">
                    {opt.id === 'swarm' ? (
                      <Sparkles size={13} />
                    ) : (
                      <GitBranch size={13} />
                    )}
                    <span>{opt.label}</span>
                  </div>
                  <div className="mt-0.5 text-[11px] opacity-80">{opt.sub}</div>
                </button>
              );
            })}
          </div>

          {newMode === 'swarm' ? (
            <SwarmConfigEditor
              swarmStyle={newSwarmStyle}
              coordinatorRoleId={newCoordinator}
              includeAllEnabledRoles={newIncludeAll}
              poolRoleIds={newStages[0]?.roleIds ?? []}
              handoff={newStages[0]?.handoff ?? 'user_gate'}
              roles={roles}
              providers={providers}
              onChangeSwarmStyle={handleChangeNewSwarmStyle}
              onChangeCoordinator={setNewCoordinator}
              onChangeIncludeAll={setNewIncludeAll}
              onChangePoolRoles={(roleIds) =>
                setNewStages((prev) => [
                  {
                    ...(prev[0] ?? {
                      id: 'swarm-collab',
                      title: getSwarmStyleLabel(newSwarmStyle),
                      handoff: 'user_gate',
                    }),
                    roleIds,
                  },
                ])
              }
              onChangeHandoff={(handoff) =>
                setNewStages((prev) => [
                  {
                    ...(prev[0] ?? {
                      id: 'swarm-collab',
                      title: getSwarmStyleLabel(newSwarmStyle),
                      roleIds: newCoordinator ? [newCoordinator] : [],
                    }),
                    handoff,
                  },
                ])
              }
            />
          ) : (
            <StageListEditor
              stages={newStages}
              roles={roles}
              onChange={setNewStages}
            />
          )}

          {createError && (
            <div
              className="px-3 py-2 text-[12px]"
              style={{
                borderRadius: '10px',
                backgroundColor: 'var(--md-sys-color-error-container)',
                color: 'var(--md-sys-color-on-error-container)',
              }}
            >
              {createError}
            </div>
          )}

          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => setCreating(false)}
              className="m3-interactive h-9 px-3.5 text-[12.5px]"
              style={{
                borderRadius: '18px',
                color: 'var(--md-sys-color-on-surface-variant)',
              }}
            >
              取消
            </button>
            <button
              type="submit"
              disabled={submittingCreate}
              className="m3-interactive inline-flex h-9 items-center gap-1.5 px-4 text-[12.5px] font-medium disabled:opacity-60"
              style={{
                borderRadius: '18px',
                backgroundColor: 'var(--md-sys-color-primary)',
                color: 'var(--md-sys-color-on-primary)',
              }}
            >
              {submittingCreate && (
                <Loader2 size={13} className="wb-animate-spin" />
              )}
              <span>创建流程</span>
            </button>
          </div>
        </form>
      )}

      {/* Existing Workflow Presets */}
      <div className="space-y-3">
        {orderedWorkflows.map((wf) => {
          const isExpanded = expandedId === wf.presetId;
          const isEditing = editingId === wf.presetId;
          const isBusy = busyId === wf.presetId;
          const wfSwarmStyle = resolveSwarmStyle(wf);
          const isCapabilityPreset = wfSwarmStyle === 'capability';
          const coordId =
            wf.coordinatorRoleId ??
            wf.stages[0]?.roleIds[0] ??
            (isCapabilityPreset ? 'neon' : 'tech-lead');
          const coordProfile = roles.find((r) => r.roleId === coordId);
          const coordModel =
            isCapabilityPreset && coordProfile
              ? getEffectiveModelLabel(
                  coordProfile.client,
                  coordProfile.model,
                  providers,
                )
              : null;
          const budgetLabel =
            wf.maxAutonomousTurns > 0
              ? `上限 ${wf.maxAutonomousTurns} 轮`
              : '不限轮次';

          return (
            <section
              key={wf.presetId}
              data-testid={`workflow-card-${wf.presetId}`}
              className="overflow-hidden border"
              style={{
                borderRadius: '20px',
                backgroundColor: 'var(--md-sys-color-surface-container-low)',
                borderColor: isEditing
                  ? 'var(--md-sys-color-primary)'
                  : 'var(--md-sys-color-outline-variant)',
              }}
            >
              {/* Card Header */}
              <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5">
                <button
                  type="button"
                  onClick={() =>
                    setExpandedId((cur) =>
                      cur === wf.presetId ? null : wf.presetId,
                    )
                  }
                  className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
                >
                  {isExpanded ? (
                    <ChevronDown
                      size={16}
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    />
                  ) : (
                    <ChevronRight
                      size={16}
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    />
                  )}
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="text-[14px] font-medium"
                        style={{ color: 'var(--md-sys-color-on-surface)' }}
                      >
                        {wf.name}
                      </span>
                      <span
                        className="px-2 py-0.5 text-[10.5px]"
                        style={{
                          borderRadius: '8px',
                          backgroundColor:
                            wfSwarmStyle !== null
                              ? 'var(--md-sys-color-primary-container)'
                              : wf.builtin
                                ? 'var(--md-sys-color-surface-container-high)'
                                : 'var(--md-sys-color-secondary-container)',
                          color:
                            wfSwarmStyle !== null
                              ? 'var(--md-sys-color-on-primary-container)'
                              : wf.builtin
                                ? 'var(--md-sys-color-on-surface-variant)'
                                : 'var(--md-sys-color-on-secondary-container)',
                        }}
                      >
                        {wfSwarmStyle !== null
                          ? getSwarmStyleLabel(wfSwarmStyle)
                          : wf.builtin
                            ? '内置流水线'
                            : '自定义流水线'}
                      </span>
                      {isCapabilityPreset && (
                        <CapabilityBetaBadge
                          size="xs"
                          testId={`workflow-beta-badge-${wf.presetId}`}
                        />
                      )}
                      <span
                        className="wb-tnum text-[11.5px]"
                        style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                      >
                        {wfSwarmStyle !== null
                          ? `主导 @${coordId}${coordModel ? ` (${coordModel})` : ''} · ${budgetLabel}`
                          : `${wf.stages.length} 个阶段 · ${budgetLabel}`}
                      </span>
                    </div>
                    {!isExpanded && (
                      <div
                        className="mt-0.5 truncate text-[12px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {isCapabilityPreset
                          ? wf.description ||
                            '按模型能力动态派工，成员间可直接交接与返工（Beta 测试功能）'
                          : wfSwarmStyle === 'roles'
                            ? wf.description ||
                              '主导人按岗位职责动态拆解并按需并行调度专家池'
                            : wf.stages.map((s) => s.title).join(' → ')}
                      </div>
                    )}
                  </div>
                </button>

                <div className="flex shrink-0 items-center gap-1.5">
                  {!isEditing && (
                    <button
                      type="button"
                      disabled={isBusy}
                      data-testid={`edit-workflow-${wf.presetId}`}
                      onClick={() => beginEdit(wf)}
                      className="m3-interactive inline-flex h-8 items-center gap-1 px-3 text-[12px] font-medium"
                      style={{
                        borderRadius: '16px',
                        backgroundColor:
                          'var(--md-sys-color-surface-container-high)',
                        color: 'var(--md-sys-color-on-surface)',
                      }}
                    >
                      <Pencil size={12} />
                      <span>调整流程</span>
                    </button>
                  )}
                  {wf.builtin ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleReset(wf.presetId)}
                      title="恢复内置默认阶段配置"
                      className="m3-interactive inline-flex h-8 items-center gap-1 px-2.5 text-[12px]"
                      style={{
                        borderRadius: '16px',
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      <RotateCcw size={12} />
                      <span>恢复默认</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDelete(wf.presetId)}
                      title="删除自定义流程"
                      className="m3-interactive flex h-8 w-8 items-center justify-center rounded-full"
                      style={{ color: 'var(--md-sys-color-error)' }}
                      aria-label={`删除 ${wf.name}`}
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
              </div>

              {/* Expanded Preview or Editor */}
              <div
                className="wb-accordion"
                data-collapsed={isExpanded ? 'false' : 'true'}
              >
                <div className="wb-accordion-inner">
                  <div
                    className="border-t px-5 py-4"
                    style={{
                      borderColor: 'var(--md-sys-color-outline-variant)',
                    }}
                  >
                    {isEditing ? (
                      <div className="space-y-4">
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                          <input
                            type="text"
                            value={draftName}
                            onChange={(e) => setDraftName(e.target.value)}
                            placeholder="流程名称"
                            className="h-10 border px-3 text-[13px] sm:col-span-2"
                            style={{
                              borderRadius: '10px',
                              backgroundColor:
                                'var(--md-sys-color-surface-container)',
                              borderColor:
                                'var(--md-sys-color-outline-variant)',
                              color: 'var(--md-sys-color-on-surface)',
                            }}
                          />
                          <label className="flex items-center gap-2 text-[12px]">
                            <span
                              className="shrink-0"
                              style={{
                                color: 'var(--md-sys-color-on-surface-variant)',
                              }}
                            >
                              最大轮次(0不限)
                            </span>
                            <input
                              type="number"
                              min={0}
                              max={100}
                              value={draftMaxTurns}
                              onChange={(e) => {
                                const parsed = Number.parseInt(e.target.value, 10);
                                setDraftMaxTurns(
                                  Number.isNaN(parsed)
                                    ? 0
                                    : Math.max(0, Math.min(100, parsed)),
                                );
                              }}
                              className="wb-mono h-10 w-full border px-3 text-[13px]"
                              style={{
                                borderRadius: '10px',
                                backgroundColor:
                                  'var(--md-sys-color-surface-container)',
                                borderColor:
                                  'var(--md-sys-color-outline-variant)',
                                color: 'var(--md-sys-color-on-surface)',
                              }}
                            />
                          </label>
                        </div>

                        <input
                          type="text"
                          value={draftDesc}
                          onChange={(e) => setDraftDesc(e.target.value)}
                          placeholder="流程说明"
                          className="h-10 w-full border px-3 text-[13px]"
                          style={{
                            borderRadius: '10px',
                            backgroundColor:
                              'var(--md-sys-color-surface-container)',
                            borderColor: 'var(--md-sys-color-outline-variant)',
                            color: 'var(--md-sys-color-on-surface)',
                          }}
                        />

                        <div className="grid grid-cols-2 gap-2">
                          {(
                            [
                              {
                                id: 'swarm' as const,
                                label: 'Swarm 智能编排',
                              },
                              {
                                id: 'pipeline' as const,
                                label: '固定阶段流水线',
                              },
                            ] as const
                          ).map((opt) => {
                            const active = draftMode === opt.id;
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                onClick={() => {
                                  setDraftMode(opt.id);
                                  if (opt.id === 'swarm') {
                                    const reconciled =
                                      reconcileSwarmStyleSelection(
                                        draftSwarmStyle,
                                        draftCoordinator,
                                        draftStages[0]?.roleIds ?? [],
                                        roles,
                                      );
                                    setDraftCoordinator(
                                      reconciled.coordinatorRoleId,
                                    );
                                    setDraftStages((prev) => [
                                      {
                                        ...(prev[0] ?? {
                                          id: 'swarm-collab',
                                          title:
                                            getSwarmStyleLabel(draftSwarmStyle),
                                          handoff: 'user_gate',
                                        }),
                                        roleIds: reconciled.poolRoleIds,
                                      },
                                    ]);
                                  }
                                }}
                                className="m3-interactive inline-flex h-9 items-center justify-center gap-1.5 border text-[12.5px] font-medium"
                                style={{
                                  borderRadius: '12px',
                                  backgroundColor: active
                                    ? 'var(--md-sys-color-secondary-container)'
                                    : 'var(--md-sys-color-surface-container)',
                                  borderColor: active
                                    ? 'var(--md-sys-color-primary)'
                                    : 'var(--md-sys-color-outline-variant)',
                                  color: active
                                    ? 'var(--md-sys-color-on-secondary-container)'
                                    : 'var(--md-sys-color-on-surface)',
                                }}
                              >
                                {opt.id === 'swarm' ? (
                                  <Sparkles size={13} />
                                ) : (
                                  <GitBranch size={13} />
                                )}
                                <span>{opt.label}</span>
                              </button>
                            );
                          })}
                        </div>

                        {draftMode === 'swarm' ? (
                          <SwarmConfigEditor
                            swarmStyle={draftSwarmStyle}
                            coordinatorRoleId={draftCoordinator}
                            includeAllEnabledRoles={draftIncludeAll}
                            poolRoleIds={draftStages[0]?.roleIds ?? []}
                            handoff={draftStages[0]?.handoff ?? 'user_gate'}
                            roles={roles}
                            providers={providers}
                            onChangeSwarmStyle={handleChangeDraftSwarmStyle}
                            onChangeCoordinator={setDraftCoordinator}
                            onChangeIncludeAll={setDraftIncludeAll}
                            onChangePoolRoles={(roleIds) =>
                              setDraftStages((prev) => [
                                {
                                  ...(prev[0] ?? {
                                    id: 'swarm-collab',
                                    title: getSwarmStyleLabel(draftSwarmStyle),
                                    handoff: 'user_gate',
                                  }),
                                  roleIds,
                                },
                              ])
                            }
                            onChangeHandoff={(handoff) =>
                              setDraftStages((prev) => [
                                {
                                  ...(prev[0] ?? {
                                    id: 'swarm-collab',
                                    title: getSwarmStyleLabel(draftSwarmStyle),
                                    roleIds: draftCoordinator
                                      ? [draftCoordinator]
                                      : [],
                                  }),
                                  handoff,
                                },
                              ])
                            }
                          />
                        ) : (
                          <StageListEditor
                            stages={draftStages}
                            roles={roles}
                            onChange={setDraftStages}
                          />
                        )}

                        {formError && (
                          <div
                            className="px-3 py-2 text-[12px]"
                            style={{
                              borderRadius: '10px',
                              backgroundColor:
                                'var(--md-sys-color-error-container)',
                              color: 'var(--md-sys-color-on-error-container)',
                            }}
                          >
                            {formError}
                          </div>
                        )}

                        <div className="flex items-center justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingId(null);
                              setFormError(null);
                            }}
                            className="m3-interactive h-9 px-3.5 text-[12.5px]"
                            style={{
                              borderRadius: '18px',
                              color: 'var(--md-sys-color-on-surface-variant)',
                            }}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            data-testid={`save-workflow-${wf.presetId}`}
                            onClick={() => void handleSaveEdit(wf.presetId)}
                            className="m3-interactive inline-flex h-9 items-center gap-1.5 px-4 text-[12.5px] font-medium disabled:opacity-60"
                            style={{
                              borderRadius: '18px',
                              backgroundColor: 'var(--md-sys-color-primary)',
                              color: 'var(--md-sys-color-on-primary)',
                            }}
                          >
                            {isBusy && (
                              <Loader2 size={13} className="wb-animate-spin" />
                            )}
                            <span>保存修改</span>
                          </button>
                        </div>
                      </div>
                    ) : (
                      <WorkflowPipelinePreview
                        workflow={wf}
                        roles={roles}
                        providers={providers}
                        theme={theme}
                      />
                    )}
                  </div>
                </div>
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
