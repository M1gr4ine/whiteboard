import { useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  Moon,
  Pencil,
  Plus,
  Power,
  RotateCcw,
  Sun,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import {
  formatCostUsd,
  formatTokensShort,
  ROLE_ID_REGEX,
  type ClientKind,
  type CreateRoleProfileRequest,
  type ProviderCapability,
  type RoleProfile,
  type RoleProfileKind,
  type StandaloneSessionInfo,
  type UpdateRoleProfileRequest,
  type WorkflowPreset,
} from '@whiteboard/protocol';
import {
  AgentBotAvatar,
  UsageRing,
  markTrack,
  simpleRingSpec,
} from '../hud-bots';
import {
  formatCurrencyBalance,
  formatReasoningEffortLabel,
  formatReasoningEffortShort,
  formatRelativeTime,
  formatResetCountdown,
  getClientMeta,
  getDefaultModelLabel,
  getRoleDisplayName,
  quotaColor,
  resolveModelReasoningCapability,
} from '../api/format';
import {
  resizeAvatarFileToDataUrl,
  type HudPrefs,
  type HudScale,
} from '../api/hudPrefs';
import {
  cleanupPlanArchive,
  getPlanArchiveSettings,
  isPlanArchiveWindow,
  setPlanArchiveSettings,
  type PlanArchiveOptions,
  type PlanArchiveSettings,
} from '../api/planArchive';
import { safeCopyToClipboard } from '../api/safeStorage';
import {
  CLOSE_TO_TRAY_STORAGE_KEY,
  getCloseToTray,
  isTauriDesktop,
  quitDesktopApp,
  setCloseToTray,
} from '../api/tauriHud';
import {
  filterRolesByKind,
  resolveRoleKind,
  suggestUniqueCapabilityRoleId,
} from '../api/swarmUi';
import { CapabilityBetaBadge } from './CapabilityBetaBadge';
import { IntegrationsSettingsPanel } from './IntegrationsSettingsPanel';
import { M3SegmentedControl } from './M3SegmentedControl';
import { M3Switch } from './M3Switch';
import type { WorkspaceStyle } from './workspaceStyle';
import {
  WorkflowSettingsPanel,
  type WorkflowPresetDraftInput,
} from './WorkflowSettingsPanel';

export type SettingsTab =
  | 'roles'
  | 'workflows'
  | 'integrations'
  | 'usage'
  | 'appearance'
  | 'debug';

export interface SettingsViewProps {
  initialTab?: SettingsTab;
  workflows: WorkflowPreset[];
  roles: RoleProfile[];
  providers: ProviderCapability[];
  standaloneSessions: StandaloneSessionInfo[];
  dbPath?: string;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  hudPrefs: HudPrefs;
  userAvatarUrl: string | null;
  onThemeChange: (theme: 'dark' | 'light') => void;
  workspaceStyle: WorkspaceStyle;
  onWorkspaceStyleChange: (style: WorkspaceStyle) => void;
  onReducedMotionChange: (reduced: boolean) => void;
  onHudPrefsChange: (next: HudPrefs) => void;
  onUserAvatarChange: (dataUrl: string | null) => void;
  onUpdateRole: (
    roleId: string,
    patch: Omit<UpdateRoleProfileRequest, 'roleId'>,
  ) => Promise<unknown>;
  onCreateRole: (input: CreateRoleProfileRequest) => Promise<unknown>;
  onDeleteRole: (roleId: string) => Promise<unknown>;
  onCreateWorkflow: (input: WorkflowPresetDraftInput) => Promise<unknown>;
  onUpdateWorkflow: (
    presetId: string,
    patch: Omit<WorkflowPresetDraftInput, 'presetId'>,
  ) => Promise<unknown>;
  onDeleteWorkflow: (presetId: string) => Promise<unknown>;
  onResetWorkflow: (presetId: string) => Promise<unknown>;
  onRefreshModels: () => Promise<unknown>;
  onRefreshUsage?: () => Promise<unknown>;
  onShowToast?: (
    message: string,
    tone?: 'info' | 'emerald' | 'amber' | 'rose',
  ) => void;
}

const TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'roles', label: '角色与模型' },
  { id: 'workflows', label: '协作流程' },
  { id: 'integrations', label: '智能体插件' },
  { id: 'usage', label: '用量与会话' },
  { id: 'appearance', label: '外观' },
  { id: 'debug', label: '宿主与调试' },
];

const HUD_SCALE_OPTIONS: Array<{ id: HudScale; label: string }> = [
  { id: 'sm', label: '小' },
  { id: 'md', label: '标准' },
  { id: 'lg', label: '大' },
];

const RING_SPEC = simpleRingSpec(48, 3.5);

export function SettingsView({
  initialTab,
  workflows,
  roles,
  providers,
  standaloneSessions,
  dbPath,
  theme,
  reducedMotion,
  hudPrefs,
  userAvatarUrl,
  onThemeChange,
  workspaceStyle,
  onWorkspaceStyleChange,
  onReducedMotionChange,
  onHudPrefsChange,
  onUserAvatarChange,
  onUpdateRole,
  onCreateRole,
  onDeleteRole,
  onCreateWorkflow,
  onUpdateWorkflow,
  onDeleteWorkflow,
  onResetWorkflow,
  onRefreshModels,
  onRefreshUsage,
  onShowToast,
}: SettingsViewProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>(initialTab ?? 'roles');
  const [busyRoleId, setBusyRoleId] = useState<string | null>(null);
  const [refreshingModels, setRefreshingModels] = useState(false);
  const [refreshingUsage, setRefreshingUsage] = useState(false);
  const [copiedMcp, setCopiedMcp] = useState(false);
  const [closeToTray, setCloseToTrayState] = useState<boolean>(true);
  const [savingCloseToTray, setSavingCloseToTray] = useState(false);
  const [quittingApp, setQuittingApp] = useState(false);
  const inDesktop = isTauriDesktop();

  useEffect(() => {
    let active = true;
    const syncTrayPref = () => {
      void getCloseToTray().then((enabled) => {
        if (active) setCloseToTrayState(enabled);
      });
    };
    syncTrayPref();
    const onStorage = (e: StorageEvent) => {
      if (e.key === CLOSE_TO_TRAY_STORAGE_KEY) syncTrayPref();
    };
    window.addEventListener('focus', syncTrayPref);
    window.addEventListener('whiteboard-tray-prefs-changed', syncTrayPref);
    window.addEventListener('storage', onStorage);
    return () => {
      active = false;
      window.removeEventListener('focus', syncTrayPref);
      window.removeEventListener('whiteboard-tray-prefs-changed', syncTrayPref);
      window.removeEventListener('storage', onStorage);
    };
  }, []);

  const handleToggleCloseToTray = async () => {
    if (savingCloseToTray) return;
    const next = !closeToTray;
    setSavingCloseToTray(true);
    setCloseToTrayState(next);
    try {
      const saved = await setCloseToTray(next);
      setCloseToTrayState(saved);
    } finally {
      setSavingCloseToTray(false);
    }
  };

  const handleQuitApp = async () => {
    if (!inDesktop || quittingApp) return;
    setQuittingApp(true);
    try {
      await quitDesktopApp();
    } finally {
      setQuittingApp(false);
    }
  };

  useEffect(() => {
    if (initialTab) {
      setActiveTab(initialTab);
    }
  }, [initialTab]);

  // User avatar upload
  const userFileRef = useRef<HTMLInputElement | null>(null);

  // Inline edit state for any role (preset or custom)
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editResp, setEditResp] = useState('');

  // Inline Create Role / Capability Card form
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newKind, setNewKind] = useState<RoleProfileKind>('role');
  const [newRoleId, setNewRoleId] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newResp, setNewResp] = useState('');
  const [newClient, setNewClient] = useState<ClientKind>('claude');
  const [newModel, setNewModel] = useState<string>('__default__');
  const [newReasoningEffort, setNewReasoningEffort] =
    useState<string>('__default__');
  const [newSandboxMode, setNewSandboxMode] = useState<
    'workspace-write' | 'read-only'
  >('workspace-write');
  const [newAvatarUrl, setNewAvatarUrl] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creatingRole, setCreatingRole] = useState(false);
  const newRoleFileRef = useRef<HTMLInputElement | null>(null);
  const createFormRef = useRef<HTMLFormElement | null>(null);
  const roleIdManualRef = useRef(false);

  const isLight = theme === 'light';
  const ringTrack = markTrack(isLight);

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        whiteboard: {
          command: 'node',
          args: [
            'E:\\whiteboard\\release\\Whiteboard\\resources\\server\\whiteboard-mcp.mjs',
          ],
        },
      },
    },
    null,
    2,
  );

  const handleRefreshModels = async () => {
    setRefreshingModels(true);
    try {
      await onRefreshModels();
    } finally {
      setRefreshingModels(false);
    }
  };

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

  const handleRoleAvatarUpload = async (
    roleId: string,
    file: File | undefined,
  ) => {
    if (!file) return;
    setBusyRoleId(roleId);
    try {
      const dataUrl = await resizeAvatarFileToDataUrl(file);
      await onUpdateRole(roleId, { avatarUrl: dataUrl });
    } catch {
      // Errors handled gracefully
    } finally {
      setBusyRoleId(null);
    }
  };

  const handleUserAvatarUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const dataUrl = await resizeAvatarFileToDataUrl(file);
      onUserAvatarChange(dataUrl);
    } catch {
      // Ignore invalid files
    }
  };

  const beginEditRole = (role: RoleProfile) => {
    setEditingRoleId(role.roleId);
    setEditTitle(role.title);
    setEditResp(role.responsibilities);
  };

  const saveEditRole = async (roleId: string) => {
    const cleanTitle = editTitle.trim();
    if (!cleanTitle) return;
    await handlePatchRole(roleId, {
      title: cleanTitle,
      responsibilities: editResp.trim(),
    });
    setEditingRoleId(null);
  };

  const getSuggestedCapabilityId = (
    client: ClientKind,
    modelChoice: string,
  ): string => {
    const prov = providers.find((p) => p.client === client);
    const effectiveModel =
      modelChoice === '__default__' ? prov?.defaultModel : modelChoice;
    return suggestUniqueCapabilityRoleId(
      effectiveModel || client,
      roles.map((r) => r.roleId),
    );
  };

  const openCreateFormForKind = (kind: RoleProfileKind) => {
    setShowCreateForm(true);
    setNewKind(kind);
    setCreateError(null);
    if (kind === 'capability') {
      if (!roleIdManualRef.current) {
        setNewRoleId(getSuggestedCapabilityId(newClient, newModel));
      }
    } else if (!roleIdManualRef.current) {
      setNewRoleId('');
    }
    window.requestAnimationFrame(() => {
      createFormRef.current?.scrollIntoView({
        behavior: reducedMotion ? 'auto' : 'smooth',
        block: 'nearest',
      });
    });
  };

  const handleSelectNewKind = (kind: RoleProfileKind) => {
    setNewKind(kind);
    setCreateError(null);
    if (kind === 'capability') {
      if (!roleIdManualRef.current) {
        setNewRoleId(getSuggestedCapabilityId(newClient, newModel));
      }
    } else if (!roleIdManualRef.current) {
      setNewRoleId('');
    }
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = newRoleId.trim().toLowerCase();
    const title = newTitle.trim();
    const isCapabilityCreate = newKind === 'capability';
    const resp =
      newResp.trim() ||
      (isCapabilityCreate ? `${title}核心擅长方向` : `${title}相关职责`);

    if (!ROLE_ID_REGEX.test(id)) {
      setCreateError(
        `${isCapabilityCreate ? '能力卡' : '角色'}标识需为小写字母/数字开头（1–24位，支持 - 和 _）`,
      );
      return;
    }
    if (!title) {
      setCreateError(
        isCapabilityCreate ? '请填写能力卡名称' : '请填写角色名称',
      );
      return;
    }
    if (roles.some((r) => r.roleId === id)) {
      setCreateError(`@${id} 已存在`);
      return;
    }

    setCreatingRole(true);
    setCreateError(null);
    try {
      const newCap = resolveModelReasoningCapability(
        newClient,
        newModel === '__default__' ? null : newModel,
        providers,
      );
      const effectiveEffort =
        newCap.supported &&
        newReasoningEffort !== '__default__' &&
        newCap.options.some((o) => o.id === newReasoningEffort)
          ? newReasoningEffort
          : null;
      const effectiveSandbox =
        newClient === 'antigravity' || newClient === 'deepseek'
          ? 'workspace-write'
          : newSandboxMode;

      const res = await onCreateRole({
        roleId: id,
        kind: newKind,
        title,
        responsibilities: resp,
        client: newClient,
        model: newModel === '__default__' ? null : newModel,
        reasoningEffort: effectiveEffort,
        sandboxMode: effectiveSandbox,
        avatarUrl: newAvatarUrl,
        enabled: true,
      });
      if (res) {
        roleIdManualRef.current = false;
        setNewRoleId('');
        setNewTitle('');
        setNewResp('');
        setNewReasoningEffort('__default__');
        setNewSandboxMode('workspace-write');
        setNewAvatarUrl(null);
        setShowCreateForm(false);
      }
    } finally {
      setCreatingRole(false);
    }
  };

  const handleDeleteCustomRole = async (roleId: string) => {
    setBusyRoleId(roleId);
    try {
      await onDeleteRole(roleId);
    } finally {
      setBusyRoleId(null);
    }
  };

  const handleCopyMcp = async () => {
    if (await safeCopyToClipboard(mcpSnippet)) {
      setCopiedMcp(true);
      window.setTimeout(() => setCopiedMcp(false), 1800);
    }
  };

  const selectedNewClientProvider = providers.find(
    (p) => p.client === newClient,
  );
  const newRoleReasoningCap = resolveModelReasoningCapability(
    newClient,
    newModel === '__default__' ? null : newModel,
    providers,
  );
  const newRoleForbidsReadOnly =
    newClient === 'antigravity' || newClient === 'deepseek';
  const roleProfiles = filterRolesByKind(roles, 'role');
  const capabilityProfiles = filterRolesByKind(roles, 'capability');

  const renderRoleRow = (role: RoleProfile) => {
    const provider = providers.find((p) => p.client === role.client);
    const reasoningCap = resolveModelReasoningCapability(
      role.client,
      role.model,
      providers,
    );
    const forbidsReadOnly =
      role.client === 'antigravity' || role.client === 'deepseek';
    const isBusy = busyRoleId === role.roleId;
    const isEditing = editingRoleId === role.roleId;
    const isCustom = role.builtin === false;
    const isCapabilityCard = resolveRoleKind(role) === 'capability';
    const selectedModelInfo = role.model
      ? provider?.models.find((m) => m.id === role.model)
      : undefined;
    const selectedModelTitle = role.model
      ? `${selectedModelInfo?.label ?? role.model}${selectedModelInfo?.quota ? ` (${Math.round(selectedModelInfo.quota.left)}%)` : ''}`
      : getDefaultModelLabel(provider);

    return (
      <div
        key={role.roleId}
        data-testid={`role-row-${role.roleId}`}
        className="px-5 py-4 space-y-3"
        style={{
          borderColor: 'var(--md-sys-color-outline-variant)',
          opacity: role.enabled ? 1 : 0.62,
        }}
      >
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex min-w-[220px] flex-1 items-center gap-3.5">
            {/* Avatar frame (38×38 overflow-hidden, inset 22px bot or uploaded img) */}
            <label
              className="group relative flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center overflow-hidden rounded-full"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container-high)',
              }}
              title="点击上传头像"
            >
              {role.avatarUrl ? (
                <img
                  src={role.avatarUrl}
                  alt={role.title}
                  className="h-full w-full rounded-full object-cover"
                />
              ) : (
                <AgentBotAvatar
                  client={role.client}
                  size={22}
                  activity="idle"
                  light={isLight}
                  reducedMotion
                />
              )}
              <span className="absolute inset-0 flex items-center justify-center bg-black/45 opacity-0 transition-opacity group-hover:opacity-100">
                <Upload size={13} className="text-white" />
              </span>
              <input
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  void handleRoleAvatarUpload(
                    role.roleId,
                    e.target.files?.[0],
                  );
                  e.target.value = '';
                }}
              />
            </label>

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="text-[14px] font-medium"
                  style={{
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                >
                  {role.title || getRoleDisplayName(role.roleId, roles)}
                </span>
                <span
                  className="wb-mono text-[11.5px]"
                  style={{
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  @{role.roleId}
                </span>
                {isCustom && (
                  <span
                    className="px-2 py-0.5 text-[10px]"
                    style={{
                      borderRadius: '8px',
                      backgroundColor: 'var(--md-sys-color-secondary-container)',
                      color: 'var(--md-sys-color-on-secondary-container)',
                    }}
                  >
                    自定义
                  </span>
                )}
                <button
                  type="button"
                  onClick={() =>
                    isEditing ? setEditingRoleId(null) : beginEditRole(role)
                  }
                  className="m3-interactive inline-flex h-6 w-6 items-center justify-center rounded-full"
                  style={{
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                  title={isCapabilityCard ? '编辑名称与擅长' : '编辑名称与职责'}
                  aria-label={`编辑 ${role.roleId}`}
                >
                  <Pencil size={12} />
                </button>
                {role.avatarUrl && (
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() =>
                      void handlePatchRole(role.roleId, {
                        avatarUrl: null,
                      })
                    }
                    className="text-[11px]"
                    style={{
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    恢复默认头像
                  </button>
                )}
              </div>
              <div
                className="mt-0.5 truncate text-[12px]"
                style={{
                  color: 'var(--md-sys-color-on-surface-variant)',
                }}
                title={role.responsibilities}
              >
                {isCapabilityCard ? `擅长：${role.responsibilities}` : role.responsibilities}
              </div>
            </div>
          </div>

          <div className="flex w-full flex-wrap items-center gap-2">
            <select
              aria-label={`${role.roleId} 客户端`}
              disabled={isBusy}
              value={role.client}
              onChange={(e) => {
                const nextClient = e.target.value as ClientKind;
                const nextProv = providers.find((p) => p.client === nextClient);
                const nextModel = nextProv?.requiresHoldConfirmForCustomModel
                  ? null
                  : (nextProv?.defaultModel || null);
                const nextCap = resolveModelReasoningCapability(
                  nextClient,
                  nextModel,
                  providers,
                );
                const nextForbidsReadOnly =
                  nextClient === 'antigravity' || nextClient === 'deepseek';
                const keepEffort =
                  role.reasoningEffort &&
                  nextCap.options.some((o) => o.id === role.reasoningEffort);

                void handlePatchRole(role.roleId, {
                  client: nextClient,
                  model: nextModel,
                  ...(role.reasoningEffort && !keepEffort
                    ? { reasoningEffort: null }
                    : {}),
                  ...(nextForbidsReadOnly && role.sandboxMode === 'read-only'
                    ? { sandboxMode: 'workspace-write' }
                    : {}),
                });
              }}
              className="h-9 w-[126px] max-w-full truncate border px-2.5 text-[12.5px]"
              style={{
                borderRadius: '10px',
                backgroundColor: 'var(--md-sys-color-surface-container)',
                borderColor: 'var(--md-sys-color-outline-variant)',
                color: 'var(--md-sys-color-on-surface)',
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
                const nextModel = val === '__default__' ? null : val;
                const nextCap = resolveModelReasoningCapability(
                  role.client,
                  nextModel,
                  providers,
                );
                const keepEffort =
                  role.reasoningEffort &&
                  nextCap.options.some((o) => o.id === role.reasoningEffort);
                void handlePatchRole(role.roleId, {
                  model: nextModel,
                  ...(role.reasoningEffort && !keepEffort
                    ? { reasoningEffort: null }
                    : {}),
                });
              }}
              className="wb-mono h-9 w-[208px] max-w-full truncate border px-2.5 text-[12px]"
              style={{
                borderRadius: '10px',
                backgroundColor: 'var(--md-sys-color-surface-container)',
                borderColor: 'var(--md-sys-color-outline-variant)',
                color: 'var(--md-sys-color-on-surface)',
              }}
              title={selectedModelTitle}
            >
              <option value="__default__">
                {getDefaultModelLabel(provider)}
              </option>
              {(provider?.models ?? []).map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                  {m.quota ? ` (${Math.round(m.quota.left)}%)` : ''}
                </option>
              ))}
            </select>

            {reasoningCap.supported ? (
              <select
                aria-label={`${role.roleId} 思考等级`}
                data-testid={`role-effort-${role.roleId}`}
                disabled={isBusy}
                value={role.reasoningEffort ?? '__default__'}
                onChange={(e) => {
                  const val = e.target.value;
                  void handlePatchRole(role.roleId, {
                    reasoningEffort: val === '__default__' ? null : val,
                  });
                }}
                className="h-9 w-[126px] max-w-full truncate border px-2.5 text-[12px]"
                style={{
                  borderRadius: '10px',
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
                title={
                  reasoningCap.notice ||
                  (isCapabilityCard
                    ? '设置该能力卡的推理/思考等级'
                    : '设置该岗位的推理/思考等级')
                }
              >
                <option value="__default__">
                  默认思考
                  {reasoningCap.defaultEffort
                    ? ` · ${formatReasoningEffortShort(reasoningCap.defaultEffort)}`
                    : ''}
                </option>
                {role.reasoningEffort &&
                  !reasoningCap.options.some(
                    (o) => o.id === role.reasoningEffort,
                  ) && (
                    <option value={role.reasoningEffort}>
                      {formatReasoningEffortLabel(role.reasoningEffort)}
                    </option>
                  )}
                {reasoningCap.options.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))}
              </select>
            ) : (
              <select
                aria-label={`${role.roleId} 思考等级`}
                data-testid={`role-effort-${role.roleId}`}
                disabled
                value=""
                className="h-9 w-[126px] max-w-full truncate border px-2.5 text-[12px] disabled:opacity-60"
                style={{
                  borderRadius: '10px',
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface-variant)',
                }}
                title={
                  reasoningCap.notice ||
                  '当前模型未暴露自定义思考等级，由模型自动托管'
                }
              >
                <option value="">自动（模型托管）</option>
              </select>
            )}

            <select
              aria-label={`${role.roleId} 沙箱权限`}
              disabled={isBusy}
              value={
                forbidsReadOnly
                  ? 'workspace-write'
                  : (role.sandboxMode ??
                    (role.roleId === 'reviewer' ||
                    role.roleId === 'fact-checker' ||
                    role.roleId === 'investigator' ||
                    role.roleId === 'advisor' ||
                    role.roleId === 'sol' ||
                    role.roleId === 'terra'
                      ? 'read-only'
                      : 'workspace-write'))
              }
              onChange={(e) => {
                const val = e.target.value as 'workspace-write' | 'read-only';
                void handlePatchRole(role.roleId, {
                  sandboxMode: val,
                });
              }}
              className="h-9 w-[114px] max-w-full truncate border px-2 text-[12px]"
              style={{
                borderRadius: '10px',
                backgroundColor: 'var(--md-sys-color-surface-container)',
                borderColor: 'var(--md-sys-color-outline-variant)',
                color: 'var(--md-sys-color-on-surface)',
              }}
              title={
                forbidsReadOnly
                  ? 'Antigravity 和 DeepSeek 仅支持工作区读写。只读角色可选 Codex、Claude Code、Pi 或 OpenCode。'
                  : '沙箱权限：只读适合调研与审查，工作区读写适合开发实现'
              }
            >
              <option value="workspace-write">工作区读写</option>
              <option value="read-only" disabled={forbidsReadOnly}>
                {forbidsReadOnly ? '只读沙箱（当前客户端不支持）' : '只读沙箱'}
              </option>
            </select>

            <M3Switch
              checked={role.enabled}
              disabled={isBusy}
              label={`启用 ${role.roleId}`}
              onToggle={() =>
                void handlePatchRole(role.roleId, {
                  enabled: !role.enabled,
                })
              }
            />

            {isCustom && (
              <button
                type="button"
                data-testid={`delete-role-${role.roleId}`}
                disabled={isBusy}
                onClick={() => void handleDeleteCustomRole(role.roleId)}
                title={isCapabilityCard ? '删除自定义能力卡' : '删除自定义角色'}
                className="m3-interactive flex h-8 w-8 items-center justify-center rounded-full disabled:opacity-50"
                style={{ color: 'var(--md-sys-color-error)' }}
                aria-label={`删除 ${role.roleId}`}
              >
                <Trash2 size={14} />
              </button>
            )}
          </div>
        </div>

        {/* Inline Name & Responsibilities / Strengths Editor (kind is immutable after creation) */}
        {isEditing && (
          <div
            className="space-y-2 pt-2"
            style={{
              borderTop: '1px solid var(--md-sys-color-outline-variant)',
            }}
          >
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={editTitle}
                onChange={(e) => setEditTitle(e.target.value)}
                placeholder={isCapabilityCard ? '能力卡名称' : '角色名称'}
                aria-label={isCapabilityCard ? '能力卡名称' : '角色名称'}
                className="h-9 w-40 border px-3 text-[12.5px]"
                style={{
                  borderRadius: '10px',
                  backgroundColor: 'var(--md-sys-color-surface-container)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                  color: 'var(--md-sys-color-on-surface)',
                }}
              />
              <label className="flex min-w-[200px] flex-1 items-center gap-2">
                <span
                  className="shrink-0 text-[12px] font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  {isCapabilityCard ? '擅长' : '职责'}
                </span>
                <input
                  type="text"
                  value={editResp}
                  onChange={(e) => setEditResp(e.target.value)}
                  placeholder={isCapabilityCard ? '擅长方向' : '职责说明'}
                  className="h-9 min-w-0 flex-1 border px-3 text-[12.5px]"
                  style={{
                    borderRadius: '10px',
                    backgroundColor: 'var(--md-sys-color-surface-container)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                />
              </label>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => void saveEditRole(role.roleId)}
                className="m3-interactive h-9 px-3.5 text-[12px] font-medium"
                style={{
                  borderRadius: '18px',
                  backgroundColor: 'var(--md-sys-color-primary)',
                  color: 'var(--md-sys-color-on-primary)',
                }}
              >
                保存
              </button>
              <button
                type="button"
                onClick={() => setEditingRoleId(null)}
                className="m3-interactive h-9 px-3 text-[12px]"
                style={{
                  borderRadius: '18px',
                  color: 'var(--md-sys-color-on-surface-variant)',
                }}
              >
                取消
              </button>
            </div>
            {isCapabilityCard && (
              <div
                className="text-[11.5px]"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
              >
                提示：更换模型后记得同步更新擅长与名称
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div
      className="flex h-full flex-1 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--md-sys-color-surface)' }}
      data-testid="settings-view"
    >
      {/* Top App Bar (56px) */}
      <header
        className="flex h-14 shrink-0 items-center justify-between gap-3 border-b px-6"
        style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
      >
        <h1
          className="shrink-0 text-[16px] font-semibold"
          style={{ color: 'var(--md-sys-color-on-surface)' }}
        >
          设置
        </h1>

        <div
          className="inline-flex max-w-full items-center gap-1 overflow-x-auto p-1"
          style={{
            borderRadius: '20px',
            backgroundColor: 'var(--md-sys-color-surface-container)',
          }}
          role="tablist"
          aria-label="设置分类"
        >
          {TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-testid={`settings-tab-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
                className="m3-interactive h-8 shrink-0 whitespace-nowrap px-3.5 text-[12.5px] font-medium"
                style={{
                  borderRadius: '16px',
                  backgroundColor: active
                    ? 'var(--md-sys-color-secondary-container)'
                    : 'transparent',
                  color: active
                    ? 'var(--md-sys-color-on-secondary-container)'
                    : 'var(--md-sys-color-on-surface-variant)',
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </div>
      </header>

      {/* Scrollable Tab Content */}
      <div className="flex-1 overflow-y-auto px-6 py-6">
        <div className="mx-auto max-w-[780px] space-y-5">
          {/* TAB 1: 角色与模型 */}
          {activeTab === 'roles' && (
            <>
              {/* 我的头像 Card */}
              <section
                className="flex items-center justify-between gap-4 border px-5 py-4"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
                data-testid="user-avatar-card"
              >
                <div className="flex items-center gap-3.5">
                  <div
                    className="flex h-11 w-11 shrink-0 items-center justify-center overflow-hidden rounded-full text-[15px] font-semibold"
                    style={{
                      backgroundColor: 'var(--md-sys-color-primary-container)',
                      color: 'var(--md-sys-color-on-primary-container)',
                    }}
                  >
                    {userAvatarUrl ? (
                      <img
                        src={userAvatarUrl}
                        alt="我的头像"
                        className="h-full w-full rounded-full object-cover"
                      />
                    ) : (
                      <span>你</span>
                    )}
                  </div>
                  <div>
                    <div
                      className="text-[14px] font-medium"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      我的头像
                    </div>
                    <div
                      className="mt-0.5 text-[12px]"
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    >
                      在群聊中显示为你发出的消息头像
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2">
                  <input
                    ref={userFileRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(e) => {
                      void handleUserAvatarUpload(e.target.files?.[0]);
                      e.target.value = '';
                    }}
                  />
                  <button
                    type="button"
                    data-testid="upload-user-avatar-btn"
                    onClick={() => userFileRef.current?.click()}
                    className="m3-interactive inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium"
                    style={{
                      borderRadius: '18px',
                      backgroundColor:
                        'var(--md-sys-color-surface-container-high)',
                      color: 'var(--md-sys-color-on-surface)',
                    }}
                  >
                    <Upload size={13} />
                    <span>上传头像</span>
                  </button>
                  {userAvatarUrl && (
                    <button
                      type="button"
                      onClick={() => onUserAvatarChange(null)}
                      className="m3-interactive h-9 px-3 text-[12px]"
                      style={{
                        borderRadius: '18px',
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      恢复默认
                    </button>
                  )}
                </div>
              </section>

              {/* Roles & Capability Cards Header + Probe Models + Add Action */}
              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span
                  className="text-[13px] font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  岗位与能力卡 ({roles.length})
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={refreshingModels}
                    data-testid="refresh-role-models-btn"
                    onClick={() => void handleRefreshModels()}
                    className="m3-interactive inline-flex h-9 items-center gap-1.5 px-3.5 text-[12px] font-medium disabled:opacity-50"
                    style={{
                      borderRadius: '18px',
                      backgroundColor:
                        'var(--md-sys-color-surface-container-high)',
                      color: 'var(--md-sys-color-on-surface)',
                    }}
                    title="实时探测本机各客户端模型列表与真实支持的思考等级档位"
                  >
                    {refreshingModels ? (
                      <Loader2 size={13} className="wb-animate-spin" />
                    ) : (
                      <RotateCcw size={13} />
                    )}
                    <span>
                      {refreshingModels ? '探测中…' : '刷新模型与档位'}
                    </span>
                  </button>
                  <button
                    type="button"
                    data-testid="add-role-toggle-btn"
                    onClick={() => {
                      if (showCreateForm) {
                        setShowCreateForm(false);
                        setCreateError(null);
                      } else {
                        openCreateFormForKind(newKind);
                      }
                    }}
                    className="m3-interactive inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium"
                    style={{
                      borderRadius: '18px',
                      backgroundColor: 'var(--md-sys-color-primary-container)',
                      color: 'var(--md-sys-color-on-primary-container)',
                    }}
                  >
                    {showCreateForm ? <X size={14} /> : <Plus size={14} />}
                    <span>{showCreateForm ? '收起' : '添加岗位 / 能力卡'}</span>
                  </button>
                </div>
              </div>

              {/* Inline Create Custom Role / Capability Card Form */}
              {showCreateForm && (
                <form
                  ref={createFormRef}
                  onSubmit={(e) => void handleCreateSubmit(e)}
                  data-testid="create-role-form"
                  className="space-y-3.5 border p-5"
                  style={{
                    borderRadius: '20px',
                    backgroundColor:
                      'var(--md-sys-color-surface-container-low)',
                    borderColor: 'var(--md-sys-color-primary)',
                  }}
                >
                  {/* Kind Selector (only selectable on creation; immutable afterwards) */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span
                        className="text-[12px] font-medium"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        类型（创建后不可更改）
                      </span>
                      {newKind === 'capability' && (
                        <span
                          className="text-[11px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          能力编排（Beta 测试功能）
                        </span>
                      )}
                    </div>
                    <M3SegmentedControl<RoleProfileKind>
                      ariaLabel="选择新建类型"
                      testId="create-role-kind-segmented"
                      size="sm"
                      value={newKind}
                      onChange={handleSelectNewKind}
                      options={[
                        {
                          value: 'role',
                          label: '岗位（岗位编排）',
                          testId: 'create-role-kind-role',
                        },
                        {
                          value: 'capability',
                          label: '能力卡（能力编排）',
                          badge: <CapabilityBetaBadge size="xs" />,
                          testId: 'create-role-kind-capability',
                        },
                      ]}
                    />
                  </div>

                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3">
                      <div
                        className="flex h-10 w-10 shrink-0 items-center justify-center overflow-hidden rounded-full"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-surface-container-high)',
                        }}
                      >
                        {newAvatarUrl ? (
                          <img
                            src={newAvatarUrl}
                            alt="新角色头像"
                            className="h-full w-full rounded-full object-cover"
                          />
                        ) : (
                          <AgentBotAvatar
                            client={newClient}
                            size={22}
                            activity="idle"
                            light={isLight}
                            reducedMotion
                          />
                        )}
                      </div>
                      <input
                        ref={newRoleFileRef}
                        type="file"
                        accept="image/*"
                        className="hidden"
                        onChange={async (e) => {
                          const file = e.target.files?.[0];
                          if (file) {
                            try {
                              setNewAvatarUrl(
                                await resizeAvatarFileToDataUrl(file),
                              );
                            } catch {
                              // Ignore
                            }
                          }
                          e.target.value = '';
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => newRoleFileRef.current?.click()}
                        className="m3-interactive inline-flex h-8 items-center gap-1 px-3 text-[12px]"
                        style={{
                          borderRadius: '16px',
                          backgroundColor:
                            'var(--md-sys-color-surface-container-high)',
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                      >
                        <Upload size={12} />
                        <span>{newAvatarUrl ? '更换头像' : '上传头像'}</span>
                      </button>
                      {newAvatarUrl && (
                        <button
                          type="button"
                          onClick={() => setNewAvatarUrl(null)}
                          className="text-[11.5px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          清除
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <label className="space-y-1">
                      <span
                        className="block text-[11.5px] font-medium"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {newKind === 'capability'
                          ? '能力卡标识（按模型自动生成，可改）'
                          : '岗位标识'}
                      </span>
                      <input
                        type="text"
                        data-testid="create-role-id-input"
                        value={newRoleId}
                        onChange={(e) => {
                          const val = e.target.value;
                          setNewRoleId(val);
                          roleIdManualRef.current = val.trim().length > 0;
                        }}
                        placeholder={
                          newKind === 'capability'
                            ? '例如 neon、astra、opus'
                            : '角色标识，例如 devops'
                        }
                        className="wb-mono h-10 w-full border px-3 text-[13px]"
                        style={{
                          borderRadius: '10px',
                          backgroundColor: 'var(--md-sys-color-surface-container)',
                          borderColor: 'var(--md-sys-color-outline-variant)',
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                      />
                    </label>
                    <label className="space-y-1">
                      <span
                        className="block text-[11.5px] font-medium"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {newKind === 'capability' ? '能力卡名称' : '显示名称'}
                      </span>
                      <input
                        type="text"
                        data-testid="create-role-title-input"
                        value={newTitle}
                        onChange={(e) => setNewTitle(e.target.value)}
                        placeholder={
                          newKind === 'capability'
                            ? '例如 Claude Opus 5.5'
                            : '显示名称，例如 运维工程师'
                        }
                        className="h-10 w-full border px-3 text-[13px]"
                        style={{
                          borderRadius: '10px',
                          backgroundColor: 'var(--md-sys-color-surface-container)',
                          borderColor: 'var(--md-sys-color-outline-variant)',
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                      />
                    </label>
                  </div>

                  <label className="block space-y-1">
                    <span
                      className="block text-[11.5px] font-medium"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {newKind === 'capability' ? '擅长' : '职责'}
                    </span>
                    <input
                      type="text"
                      data-testid="create-role-resp-input"
                      value={newResp}
                      onChange={(e) => setNewResp(e.target.value)}
                      placeholder={
                        newKind === 'capability'
                          ? '擅长方向，例如 复杂架构拆解、并发事务实现与代码审查'
                          : '职责描述，例如 部署流水线、环境监控与发布验证'
                      }
                      className="h-10 w-full border px-3 text-[13px]"
                      style={{
                        borderRadius: '10px',
                        backgroundColor: 'var(--md-sys-color-surface-container)',
                        borderColor: 'var(--md-sys-color-outline-variant)',
                        color: 'var(--md-sys-color-on-surface)',
                      }}
                    />
                  </label>

                  {newKind === 'capability' && (
                    <div
                      className="text-[11.5px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      提示：更换模型后记得同步更新擅长与名称
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        aria-label="新建客户端"
                        value={newClient}
                        onChange={(e) => {
                          const next = e.target.value as ClientKind;
                          setNewClient(next);
                          setNewModel('__default__');
                          if (next === 'antigravity' || next === 'deepseek') {
                            setNewSandboxMode('workspace-write');
                          }
                          if (
                            newKind === 'capability' &&
                            !roleIdManualRef.current
                          ) {
                            setNewRoleId(
                              getSuggestedCapabilityId(next, '__default__'),
                            );
                          }
                          const nextCap = resolveModelReasoningCapability(
                            next,
                            null,
                            providers,
                          );
                          if (
                            newReasoningEffort !== '__default__' &&
                            !nextCap.options.some(
                              (o) => o.id === newReasoningEffort,
                            )
                          ) {
                            setNewReasoningEffort('__default__');
                          }
                        }}
                        className="h-9 w-[126px] max-w-full truncate border px-2.5 text-[12.5px]"
                        style={{
                          borderRadius: '10px',
                          backgroundColor:
                            'var(--md-sys-color-surface-container)',
                          borderColor: 'var(--md-sys-color-outline-variant)',
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                      >
                        {providers.map((p) => (
                          <option key={p.client} value={p.client}>
                            {p.displayName}
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label="新建模型"
                        value={newModel}
                        onChange={(e) => {
                          const val = e.target.value;
                          setNewModel(val);
                          if (
                            newKind === 'capability' &&
                            !roleIdManualRef.current
                          ) {
                            setNewRoleId(
                              getSuggestedCapabilityId(newClient, val),
                            );
                          }
                          const nextCap = resolveModelReasoningCapability(
                            newClient,
                            val === '__default__' ? null : val,
                            providers,
                          );
                          if (
                            newReasoningEffort !== '__default__' &&
                            !nextCap.options.some(
                              (o) => o.id === newReasoningEffort,
                            )
                          ) {
                            setNewReasoningEffort('__default__');
                          }
                        }}
                        className="wb-mono h-9 w-[208px] max-w-full truncate border px-2.5 text-[12px]"
                        style={{
                          borderRadius: '10px',
                          backgroundColor:
                            'var(--md-sys-color-surface-container)',
                          borderColor: 'var(--md-sys-color-outline-variant)',
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                        title={
                          newModel === '__default__'
                            ? getDefaultModelLabel(selectedNewClientProvider)
                            : (selectedNewClientProvider?.models.find(
                                (m) => m.id === newModel,
                              )?.label ?? newModel)
                        }
                      >
                        <option value="__default__">
                          {getDefaultModelLabel(selectedNewClientProvider)}
                        </option>
                        {(selectedNewClientProvider?.models ?? []).map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                            {m.quota ? ` (${Math.round(m.quota.left)}%)` : ''}
                          </option>
                        ))}
                      </select>

                      {newRoleReasoningCap.supported ? (
                        <select
                          aria-label="新角色思考等级"
                          data-testid="create-role-effort-select"
                          value={newReasoningEffort}
                          onChange={(e) =>
                            setNewReasoningEffort(e.target.value)
                          }
                          className="h-9 w-[126px] max-w-full truncate border px-2.5 text-[12px]"
                          style={{
                            borderRadius: '10px',
                            backgroundColor:
                              'var(--md-sys-color-surface-container)',
                            borderColor: 'var(--md-sys-color-outline-variant)',
                            color: 'var(--md-sys-color-on-surface)',
                          }}
                          title={
                            newRoleReasoningCap.notice ||
                            (newKind === 'capability'
                              ? '设置该能力卡推理/思考等级'
                              : '设置该岗位推理/思考等级')
                          }
                        >
                          <option value="__default__">
                            默认思考
                            {newRoleReasoningCap.defaultEffort
                              ? ` · ${formatReasoningEffortShort(newRoleReasoningCap.defaultEffort)}`
                              : ''}
                          </option>
                          {newRoleReasoningCap.options.map((opt) => (
                            <option key={opt.id} value={opt.id}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <select
                          aria-label="新角色思考等级"
                          data-testid="create-role-effort-select"
                          disabled
                          value=""
                          className="h-9 w-[126px] max-w-full truncate border px-2.5 text-[12px] disabled:opacity-60"
                          style={{
                            borderRadius: '10px',
                            backgroundColor:
                              'var(--md-sys-color-surface-container)',
                            borderColor: 'var(--md-sys-color-outline-variant)',
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                          title={
                            newRoleReasoningCap.notice ||
                            '当前模型未开放自定义思考等级，由模型自动托管'
                          }
                        >
                          <option value="">自动（模型托管）</option>
                        </select>
                      )}

                      <select
                        aria-label="新角色沙箱权限"
                        value={
                          newRoleForbidsReadOnly
                            ? 'workspace-write'
                            : newSandboxMode
                        }
                        onChange={(e) =>
                          setNewSandboxMode(
                            e.target.value as 'workspace-write' | 'read-only',
                          )
                        }
                        className="h-9 w-[114px] max-w-full truncate border px-2 text-[12px]"
                        style={{
                          borderRadius: '10px',
                          backgroundColor:
                            'var(--md-sys-color-surface-container)',
                          borderColor: 'var(--md-sys-color-outline-variant)',
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                        title={
                          newRoleForbidsReadOnly
                            ? 'Antigravity 和 DeepSeek 仅支持工作区读写。只读角色可选 Codex、Claude Code、Pi 或 OpenCode。'
                            : '沙箱权限'
                        }
                      >
                        <option value="workspace-write">工作区读写</option>
                        <option
                          value="read-only"
                          disabled={newRoleForbidsReadOnly}
                        >
                          {newRoleForbidsReadOnly
                            ? '只读沙箱（当前客户端不支持）'
                            : '只读沙箱'}
                        </option>
                      </select>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setShowCreateForm(false)}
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
                        data-testid="create-role-submit-btn"
                        disabled={creatingRole}
                        className="m3-interactive inline-flex h-9 items-center gap-1.5 px-4 text-[12.5px] font-medium disabled:opacity-60"
                        style={{
                          borderRadius: '18px',
                          backgroundColor: 'var(--md-sys-color-primary)',
                          color: 'var(--md-sys-color-on-primary)',
                        }}
                      >
                        {creatingRole && (
                          <Loader2 size={13} className="wb-animate-spin" />
                        )}
                        <span>创建</span>
                      </button>
                    </div>
                  </div>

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
                </form>
              )}

              {/* Group 1: 岗位（岗位编排） */}
              <div className="space-y-2.5" data-testid="role-group-role">
                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <div>
                    <div className="flex items-center gap-2">
                      <span
                        className="text-[13.5px] font-semibold"
                        style={{ color: 'var(--md-sys-color-on-surface)' }}
                      >
                        岗位（岗位编排）
                      </span>
                      <span
                        className="wb-tnum text-[12px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {roleProfiles.length}
                      </span>
                    </div>
                    <div
                      className="mt-0.5 text-[11.5px]"
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    >
                      按岗位职责协作：用于「岗位编排」与自定义流水线
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="add-role-kind-role-btn"
                    onClick={() => openCreateFormForKind('role')}
                    className="m3-interactive inline-flex h-8 items-center gap-1 px-3 text-[12px] font-medium"
                    style={{
                      borderRadius: '16px',
                      backgroundColor:
                        'var(--md-sys-color-surface-container-high)',
                      color: 'var(--md-sys-color-on-surface)',
                    }}
                  >
                    <Plus size={13} />
                    <span>新增岗位</span>
                  </button>
                </div>

                <section
                  className="overflow-hidden border"
                  style={{
                    borderRadius: '20px',
                    backgroundColor: 'var(--md-sys-color-surface-container-low)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                  }}
                >
                  <div
                    className="divide-y"
                    style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
                  >
                    {roleProfiles.length > 0 ? (
                      roleProfiles.map((role) => renderRoleRow(role))
                    ) : (
                      <div
                        className="px-5 py-6 text-center text-[12.5px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        暂无岗位，点击上方「新增岗位」创建
                      </div>
                    )}
                  </div>
                </section>
              </div>

              {/* Group 2: 能力卡（能力编排 · Beta 测试功能） */}
              <div className="space-y-2.5" data-testid="role-group-capability">
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className="text-[13.5px] font-semibold"
                        style={{ color: 'var(--md-sys-color-on-surface)' }}
                      >
                        能力卡（能力编排）
                      </span>
                      <CapabilityBetaBadge
                        size="xs"
                        testId="settings-capability-beta-badge"
                      />
                      <span
                        className="wb-tnum text-[12px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {capabilityProfiles.length}
                      </span>
                    </div>
                    <div
                      className="mt-0.5 text-[11.5px]"
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    >
                      Beta 测试功能：以模型能力卡动态派工，可自由调整任意能力卡模型与思考等级；更换模型后记得同步更新擅长与名称
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid="add-role-kind-capability-btn"
                    onClick={() => openCreateFormForKind('capability')}
                    className="m3-interactive inline-flex h-8 items-center gap-1 px-3 text-[12px] font-medium"
                    style={{
                      borderRadius: '16px',
                      backgroundColor:
                        'var(--md-sys-color-surface-container-high)',
                      color: 'var(--md-sys-color-on-surface)',
                    }}
                  >
                    <Plus size={13} />
                    <span>新增能力卡</span>
                  </button>
                </div>

                <section
                  className="overflow-hidden border"
                  style={{
                    borderRadius: '20px',
                    backgroundColor: 'var(--md-sys-color-surface-container-low)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                  }}
                >
                  <div
                    className="divide-y"
                    style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
                  >
                    {capabilityProfiles.length > 0 ? (
                      capabilityProfiles.map((role) => renderRoleRow(role))
                    ) : (
                      <div
                        className="px-5 py-6 text-center text-[12.5px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        暂无能力卡，点击上方「新增能力卡」创建
                      </div>
                    )}
                  </div>
                </section>
              </div>
            </>
          )}

          {/* TAB 2: 协作流程 */}
          {activeTab === 'workflows' && (
            <WorkflowSettingsPanel
              workflows={workflows}
              roles={roles}
              providers={providers}
              theme={theme}
              onCreateWorkflow={onCreateWorkflow}
              onUpdateWorkflow={onUpdateWorkflow}
              onDeleteWorkflow={onDeleteWorkflow}
              onResetWorkflow={onResetWorkflow}
            />
          )}

          {/* TAB: 智能体插件 */}
          {activeTab === 'integrations' && (
            <IntegrationsSettingsPanel
              isLight={isLight}
              reducedMotion={reducedMotion}
              onShowToast={onShowToast}
            />
          )}

          {/* TAB 3: 用量与会话 */}
          {activeTab === 'usage' && (
            <>
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div
                    className="text-[13.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface)' }}
                  >
                    各平台实时用量与余额
                  </div>
                  <div
                    className="mt-0.5 text-[12px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    直接读取本机已登录的 Codex、Antigravity、Claude Code 与 DeepSeek 真实窗口配额与 API 余额
                  </div>
                </div>
                <button
                  type="button"
                  disabled={refreshingUsage}
                  data-testid="refresh-usage-btn"
                  onClick={async () => {
                    setRefreshingUsage(true);
                    try {
                      if (onRefreshUsage) {
                        await onRefreshUsage();
                      } else {
                        await onRefreshModels();
                      }
                    } finally {
                      setRefreshingUsage(false);
                    }
                  }}
                  className="m3-interactive inline-flex h-8 shrink-0 items-center gap-1.5 px-3 text-[12px] font-medium disabled:opacity-50"
                  style={{
                    borderRadius: '16px',
                    backgroundColor: 'var(--md-sys-color-secondary-container)',
                    color: 'var(--md-sys-color-on-secondary-container)',
                  }}
                >
                  {refreshingUsage ? (
                    <Loader2 size={13} className="wb-animate-spin" />
                  ) : (
                    <RotateCcw size={13} />
                  )}
                  <span>{refreshingUsage ? '刷新中…' : '刷新用量'}</span>
                </button>
              </div>

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {providers.map((p) => {
                  const meta = getClientMeta(p.client);
                  const usage = p.usage;
                  const windows = usage?.windows ?? [];
                  const billing = usage?.billing ?? [];
                  const hasQuota = p.quota !== undefined;
                  const left = hasQuota
                    ? Math.max(0, Math.min(100, Math.round(p.quota!.left)))
                    : null;
                  const used =
                    left !== null ? Math.max(0, Math.min(100, 100 - left)) : 0;
                  const primaryBilling = billing[0];

                  return (
                    <div
                      key={p.client}
                      className="space-y-3 border p-4"
                      style={{
                        borderRadius: '20px',
                        backgroundColor:
                          'var(--md-sys-color-surface-container-low)',
                        borderColor: 'var(--md-sys-color-outline-variant)',
                      }}
                    >
                      <div className="flex items-center justify-between gap-3">
                        <div className="flex min-w-0 items-center gap-3">
                          <div className="relative flex h-12 w-12 shrink-0 items-center justify-center">
                            <UsageRing
                              style="rings"
                              items={[
                                {
                                  percent: hasQuota ? used : 0,
                                  color: meta.color,
                                },
                              ]}
                              spec={RING_SPEC}
                              track={ringTrack}
                              reducedMotion={reducedMotion}
                            />
                            <div className="pointer-events-none absolute flex h-8 w-8 items-center justify-center overflow-hidden rounded-full">
                              <AgentBotAvatar
                                client={p.client}
                                size={22}
                                activity="idle"
                                light={isLight}
                                reducedMotion
                              />
                            </div>
                          </div>

                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span
                                className="truncate text-[14px] font-medium"
                                style={{
                                  color: 'var(--md-sys-color-on-surface)',
                                }}
                              >
                                {p.displayName}
                              </span>
                              {usage?.planLabel && (
                                <span
                                  className="shrink-0 px-1.5 py-0.5 text-[10px] font-medium"
                                  style={{
                                    borderRadius: '6px',
                                    backgroundColor:
                                      'var(--md-sys-color-surface-container-high)',
                                    color:
                                      'var(--md-sys-color-on-surface-variant)',
                                  }}
                                >
                                  {usage.planLabel}
                                </span>
                              )}
                              {usage?.stale && (
                                <span
                                  className="shrink-0 px-1.5 py-0.5 text-[10px]"
                                  style={{
                                    borderRadius: '6px',
                                    backgroundColor:
                                      'var(--m3-status-waiting-container)',
                                    color: 'var(--m3-status-waiting)',
                                  }}
                                >
                                  缓存
                                </span>
                              )}
                            </div>
                            <div
                              className="wb-mono mt-0.5 truncate text-[11.5px]"
                              style={{
                                color:
                                  'var(--md-sys-color-on-surface-variant)',
                              }}
                            >
                              {usage?.accountLabel || p.defaultModel || '默认通道'}
                            </div>
                            {usage?.observedAtMs ? (
                              <div
                                className="mt-0.5 text-[10.5px]"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                  opacity: 0.8,
                                }}
                              >
                                更新于 {formatRelativeTime(usage.observedAtMs)}
                              </div>
                            ) : null}
                          </div>
                        </div>

                        <div className="shrink-0 text-right">
                          <div
                            className="wb-mono text-[15px] font-semibold"
                            style={{
                              color:
                                left !== null
                                  ? quotaColor(left)
                                  : primaryBilling
                                    ? primaryBilling.available
                                      ? 'var(--m3-status-done)'
                                      : 'var(--md-sys-color-error)'
                                    : 'var(--md-sys-color-on-surface-variant)',
                            }}
                          >
                            {left !== null
                              ? `${left}%`
                              : primaryBilling
                                ? formatCurrencyBalance(
                                    primaryBilling.amount,
                                    primaryBilling.currency,
                                  )
                                : '—'}
                          </div>
                          <div
                            className="max-w-[116px] truncate text-[11px]"
                            style={{
                              color: 'var(--md-sys-color-on-surface-variant)',
                            }}
                            title={
                              left !== null
                                ? p.quota?.windowLabel || '剩余'
                                : undefined
                            }
                          >
                            {left !== null
                              ? p.quota?.windowLabel || '剩余'
                              : primaryBilling
                                ? '余额'
                                : p.available
                                  ? '无配额'
                                  : '未连接'}
                          </div>
                        </div>
                      </div>

                      {/* Real multi-window breakdown */}
                      {windows.length > 0 && (
                        <div
                          className="space-y-2 border-t pt-2.5"
                          style={{
                            borderColor: 'var(--md-sys-color-outline-variant)',
                          }}
                        >
                          {windows.map((win) => {
                            const wLeft = Math.max(
                              0,
                              Math.min(100, Math.round(win.leftPercent)),
                            );
                            const resetStr = formatResetCountdown(win.resetsAt);
                            return (
                              <div
                                key={win.id}
                                style={{ opacity: win.disabled ? 0.55 : 1 }}
                              >
                                <div className="mb-1 flex items-center justify-between gap-2 text-[11px]">
                                  <span
                                    className="truncate"
                                    style={{
                                      color:
                                        'var(--md-sys-color-on-surface-variant)',
                                    }}
                                  >
                                    {win.shortLabel || win.label}
                                  </span>
                                  <span className="wb-mono shrink-0 flex items-center gap-1.5">
                                    {resetStr && (
                                      <span
                                        style={{
                                          color:
                                            'var(--md-sys-color-on-surface-variant)',
                                        }}
                                      >
                                        {resetStr}
                                      </span>
                                    )}
                                    <span
                                      className="font-semibold"
                                      style={{
                                        color: win.disabled
                                          ? 'var(--md-sys-color-on-surface-variant)'
                                          : quotaColor(wLeft),
                                      }}
                                    >
                                      {win.disabled ? '暂停' : `${wLeft}%`}
                                    </span>
                                  </span>
                                </div>
                                <div
                                  className="h-1.5 w-full overflow-hidden rounded-full"
                                  style={{
                                    backgroundColor:
                                      'var(--md-sys-color-surface-container-highest)',
                                  }}
                                >
                                  <div
                                    className="h-full rounded-full"
                                    style={{
                                      width: `${win.disabled ? 0 : wLeft}%`,
                                      backgroundColor: quotaColor(wLeft),
                                    }}
                                  />
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {/* API Billing rows */}
                      {billing.length > 0 && (
                        <div
                          className="space-y-1.5 border-t pt-2.5"
                          style={{
                            borderColor: 'var(--md-sys-color-outline-variant)',
                          }}
                        >
                          {billing.map((row) => (
                            <div
                              key={row.id}
                              className="flex items-center justify-between gap-2 text-[12px]"
                            >
                              <span
                                className="truncate"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                              >
                                {row.label}
                              </span>
                              <span
                                className="wb-mono shrink-0 font-semibold"
                                style={{
                                  color: row.available
                                    ? 'var(--m3-status-done)'
                                    : 'var(--md-sys-color-error)',
                                }}
                              >
                                {formatCurrencyBalance(row.amount, row.currency)}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Honest status notice */}
                      {usage?.notice && (
                        <div
                          className="text-[11px] leading-snug"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {usage.notice}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {/* Local standalone sessions */}
              <section
                className="overflow-hidden border"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                <div
                  className="border-b px-5 py-3 text-[13px] font-medium"
                  style={{
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  本机独立会话 ({standaloneSessions.length})
                </div>
                {standaloneSessions.length === 0 ? (
                  <div
                    className="px-5 py-6 text-center text-[13px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    暂无活跃的本机独立会话
                  </div>
                ) : (
                  <div
                    className="divide-y"
                    style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
                  >
                    {standaloneSessions.map((sess) => (
                      <div
                        key={sess.participantKey}
                        className="flex flex-wrap items-center justify-between gap-3 px-5 py-3"
                        style={{
                          borderColor: 'var(--md-sys-color-outline-variant)',
                        }}
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div
                            className="flex h-8 w-8 shrink-0 items-center justify-center overflow-hidden rounded-full"
                            style={{
                              backgroundColor:
                                'var(--md-sys-color-surface-container-high)',
                            }}
                          >
                            <AgentBotAvatar
                              client={sess.client}
                              size={18}
                              activity={
                                sess.state === 'working' ? 'working' : 'idle'
                              }
                              light={isLight}
                              reducedMotion={reducedMotion}
                            />
                          </div>
                          <div className="min-w-0">
                            <div
                              className="truncate text-[13px] font-medium"
                              style={{
                                color: 'var(--md-sys-color-on-surface)',
                              }}
                            >
                              {sess.projectName} · {sess.model}
                            </div>
                            <div
                              className="wb-mono truncate text-[11px]"
                              style={{
                                color: 'var(--md-sys-color-on-surface-variant)',
                              }}
                            >
                              {sess.participantKey}
                            </div>
                          </div>
                        </div>

                        <div
                          className="wb-mono flex items-center gap-3 text-[11.5px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          <span>
                            {formatTokensShort(sess.tokensTotal)} ·{' '}
                            {formatCostUsd(sess.costMicrosUsd)}
                          </span>
                          <span>{formatRelativeTime(sess.lastActiveAtMs)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </>
          )}

          {/* TAB 3: 外观 (+ HUD 悬浮窗大小) */}
          {activeTab === 'appearance' && (
            <>
              <section
                className="space-y-5 border p-5"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                <div>
                  <div
                    className="mb-3 text-[13px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    工作台样式
                  </div>
                  <M3SegmentedControl<WorkspaceStyle>
                    ariaLabel="工作台样式"
                    testId="workspace-style"
                    value={workspaceStyle}
                    options={[
                      { value: 'm3', label: '原版 M3', testId: 'workspace-style-m3' },
                      { value: 'dialogue', label: '对话', testId: 'workspace-style-dialogue' },
                    ]}
                    onChange={onWorkspaceStyleChange}
                  />
                  <p className="mt-2 text-[12px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
                    {workspaceStyle === 'dialogue'
                      ? '对话使用独立的成员头像和简洁消息列表。自定义头像优先显示。'
                      : '原版 M3 使用客户端图标、圆角气泡和分层面板。'}
                  </p>
                </div>
                <div>
                  <div className="mb-3 text-[13px] font-medium" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
                    主题
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <button
                      type="button"
                      data-testid="theme-option-dark"
                      aria-pressed={theme === 'dark'}
                      onClick={() => onThemeChange('dark')}
                      className="m3-interactive flex items-center justify-between border px-4 py-3.5 text-left"
                      style={{
                        borderRadius: '16px',
                        backgroundColor:
                          theme === 'dark'
                            ? 'var(--md-sys-color-secondary-container)'
                            : 'var(--md-sys-color-surface-container)',
                        borderColor:
                          theme === 'dark'
                            ? 'var(--md-sys-color-primary)'
                            : 'transparent',
                        color:
                          theme === 'dark'
                            ? 'var(--md-sys-color-on-secondary-container)'
                            : 'var(--md-sys-color-on-surface)',
                      }}
                    >
                      <span className="flex items-center gap-2.5 text-[14px] font-medium">
                        <Moon size={16} />
                        <span>深色</span>
                      </span>
                      {theme === 'dark' && <Check size={16} />}
                    </button>

                    <button
                      type="button"
                      data-testid="theme-option-light"
                      aria-pressed={theme === 'light'}
                      onClick={() => onThemeChange('light')}
                      className="m3-interactive flex items-center justify-between border px-4 py-3.5 text-left"
                      style={{
                        borderRadius: '16px',
                        backgroundColor:
                          theme === 'light'
                            ? 'var(--md-sys-color-secondary-container)'
                            : 'var(--md-sys-color-surface-container)',
                        borderColor:
                          theme === 'light'
                            ? 'var(--md-sys-color-primary)'
                            : 'transparent',
                        color:
                          theme === 'light'
                            ? 'var(--md-sys-color-on-secondary-container)'
                            : 'var(--md-sys-color-on-surface)',
                      }}
                    >
                      <span className="flex items-center gap-2.5 text-[14px] font-medium">
                        <Sun size={16} />
                        <span>浅色</span>
                      </span>
                      {theme === 'light' && <Check size={16} />}
                    </button>
                  </div>
                </div>

                <div
                  className="flex items-center justify-between border-t pt-4"
                  style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
                >
                  <div>
                    <div
                      className="text-[14px] font-medium"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      减少动效
                    </div>
                    <div
                      className="mt-0.5 text-[12px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      停用过渡动画并切换为静态头像图标
                    </div>
                  </div>
                  <M3Switch
                    checked={reducedMotion}
                    label="减少动效"
                    testId="settings-reduced-motion-switch"
                    onToggle={() => onReducedMotionChange(!reducedMotion)}
                  />
                </div>
              </section>

              {/* HUD 悬浮窗大小（贴边方向与位置直接在屏幕上拖动调节） */}
              <section
                className="space-y-4 border p-5"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
                data-testid="hud-prefs-section"
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div
                      className="text-[14px] font-medium"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      HUD 悬浮窗大小
                    </div>
                    <div
                      className="mt-0.5 text-[12px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      调整悬浮条与图标环的整体比例；屏幕贴边与横竖排方向可直接在屏幕上拖动调整
                    </div>
                  </div>

                  <div
                    className="inline-flex items-center gap-1 p-1"
                    style={{
                      borderRadius: '18px',
                      backgroundColor: 'var(--md-sys-color-surface-container)',
                    }}
                  >
                    {HUD_SCALE_OPTIONS.map((opt) => {
                      const active = hudPrefs.scale === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          data-testid={`hud-scale-${opt.id}`}
                          onClick={() =>
                            onHudPrefsChange({ ...hudPrefs, scale: opt.id })
                          }
                          className="m3-interactive h-8 px-3.5 text-[12.5px] font-medium"
                          style={{
                            borderRadius: '14px',
                            backgroundColor: active
                              ? 'var(--md-sys-color-secondary-container)'
                              : 'transparent',
                            color: active
                              ? 'var(--md-sys-color-on-secondary-container)'
                              : 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>

              {isPlanArchiveWindow() && <PlanArchiveSettingsPanel />}

              {/* 后台常驻与系统托盘（默认开启：关闭窗口隐藏至托盘不断连） */}
              <section
                className="space-y-4 border p-5"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
                data-testid="desktop-tray-section"
              >
                <div className="flex items-center justify-between gap-4">
                  <div>
                    <div
                      className="text-[14px] font-medium"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      关闭窗口时最小化到系统托盘（保持后台常驻）
                    </div>
                    <div
                      className="mt-0.5 text-[12px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {inDesktop
                        ? '开启后点击关闭按钮将隐藏至系统托盘，保持后台服务与所有执行中的 Agent 会话不断开'
                        : '桌面客户端专属设置（当前为浏览器模式，配置已预保存）'}
                    </div>
                  </div>

                  <M3Switch
                    checked={closeToTray}
                    disabled={savingCloseToTray}
                    label="关闭窗口时最小化到系统托盘"
                    testId="settings-close-to-tray-switch"
                    onToggle={() => void handleToggleCloseToTray()}
                  />
                </div>

                {inDesktop && (
                  <div
                    className="flex flex-wrap items-center justify-between gap-3 border-t pt-3.5"
                    style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
                  >
                    <span
                      className="text-[12px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      如需彻底停止后台服务与托盘常驻进程，可点击右侧完全退出
                    </span>
                    <button
                      type="button"
                      data-testid="settings-quit-app-btn"
                      disabled={quittingApp}
                      onClick={() => void handleQuitApp()}
                      className="m3-interactive inline-flex h-9 shrink-0 items-center gap-1.5 px-3.5 text-[12.5px] font-medium disabled:opacity-60"
                      style={{
                        borderRadius: '18px',
                        backgroundColor: 'var(--md-sys-color-error-container)',
                        color: 'var(--md-sys-color-on-error-container)',
                      }}
                    >
                      {quittingApp ? (
                        <Loader2 size={13} className="wb-animate-spin" />
                      ) : (
                        <Power size={13} />
                      )}
                      <span>完全退出白板</span>
                    </button>
                  </div>
                )}
              </section>
            </>
          )}

          {/* TAB 4: 宿主与调试 */}
          {activeTab === 'debug' && (
            <>
              <section
                className="flex flex-wrap items-center justify-between gap-3 border p-5"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                <div>
                  <div
                    className="text-[13.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface)' }}
                  >
                    桌面宿主生命周期与托盘常驻
                  </div>
                  <div
                    className="mt-0.5 text-[12px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    关闭窗口进托盘：{closeToTray ? '已开启（后台保持运行）' : '已关闭（关窗即退出）'}
                  </div>
                </div>

                <div className="flex items-center gap-2.5">
                  <M3Switch
                    checked={closeToTray}
                    disabled={savingCloseToTray}
                    label="关闭窗口进托盘"
                    onToggle={() => void handleToggleCloseToTray()}
                  />
                  {inDesktop && (
                    <button
                      type="button"
                      disabled={quittingApp}
                      onClick={() => void handleQuitApp()}
                      className="m3-interactive inline-flex h-8 shrink-0 items-center gap-1.5 px-3 text-[12px] font-medium disabled:opacity-60"
                      style={{
                        borderRadius: '16px',
                        backgroundColor: 'var(--md-sys-color-error-container)',
                        color: 'var(--md-sys-color-on-error-container)',
                      }}
                    >
                      <Power size={12} />
                      <span>完全退出白板</span>
                    </button>
                  )}
                </div>
              </section>
              <section
                className="space-y-3 border p-5"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                <div className="flex items-center justify-between gap-3">
                  <div>
                    <div
                      className="text-[13.5px] font-medium"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      本机宿主原生驱动（零全局 MCP）
                    </div>
                    <div
                      className="mt-0.5 text-[12px]"
                      style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    >
                      白板直接驱动本机 Codex / Antigravity 等原生协议进程，无需在客户端全局安装任何插件。
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={refreshingModels}
                    onClick={() => void handleRefreshModels()}
                    className="m3-interactive inline-flex h-8 shrink-0 items-center gap-1.5 px-3 text-[12px] font-medium disabled:opacity-50"
                    style={{
                      borderRadius: '16px',
                      backgroundColor:
                        'var(--md-sys-color-secondary-container)',
                      color: 'var(--md-sys-color-on-secondary-container)',
                    }}
                  >
                    {refreshingModels ? (
                      <Loader2 size={13} className="wb-animate-spin" />
                    ) : (
                      <RotateCcw size={13} />
                    )}
                    <span>{refreshingModels ? '探测中…' : '刷新本机模型'}</span>
                  </button>
                </div>

                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {providers.slice(0, 4).map((prov) => (
                    <div
                      key={prov.client}
                      className="flex items-center justify-between gap-2 border px-3.5 py-2.5"
                      style={{
                        borderRadius: '14px',
                        backgroundColor: 'var(--md-sys-color-surface-container)',
                        borderColor: 'var(--md-sys-color-outline-variant)',
                      }}
                    >
                      <div className="min-w-0">
                        <div
                          className="text-[13px] font-medium"
                          style={{ color: 'var(--md-sys-color-on-surface)' }}
                        >
                          {prov.displayName}
                        </div>
                        <div
                          className="wb-mono truncate text-[11px]"
                          style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                        >
                          {prov.available
                            ? `${prov.models.length} 个模型 · ${getDefaultModelLabel(prov)}`
                            : prov.availabilityReason || '未就绪'}
                        </div>
                      </div>
                      <span
                        className="shrink-0 px-2 py-0.5 text-[11px] font-medium"
                        style={{
                          borderRadius: '10px',
                          backgroundColor: prov.available
                            ? 'var(--m3-status-done-container)'
                            : 'var(--md-sys-color-surface-container-high)',
                          color: prov.available
                            ? 'var(--m3-status-done)'
                            : 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {prov.available ? '已就绪' : '未连接'}
                      </span>
                    </div>
                  ))}
                </div>
              </section>

              <section
                className="space-y-3 border p-5"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                <div className="flex items-center justify-between">
                  <span
                    className="text-[13.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface)' }}
                  >
                    数据路径与可选单会话 MCP
                  </span>
                  <button
                    type="button"
                    onClick={() => void handleCopyMcp()}
                    className="m3-interactive inline-flex h-8 items-center gap-1.5 px-3 text-[12px] font-medium"
                    style={{
                      borderRadius: '16px',
                      backgroundColor:
                        'var(--md-sys-color-secondary-container)',
                      color: 'var(--md-sys-color-on-secondary-container)',
                    }}
                  >
                    {copiedMcp ? <Check size={13} /> : <Copy size={13} />}
                    <span>{copiedMcp ? '已复制' : '复制可选配置'}</span>
                  </button>
                </div>

                {dbPath && (
                  <div
                    className="wb-mono text-[11.5px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    数据文件：{dbPath}
                  </div>
                )}

                <pre
                  className="wb-mono overflow-x-auto p-3.5 text-[11.5px] leading-relaxed"
                  style={{
                    borderRadius: '12px',
                    backgroundColor: 'var(--md-sys-color-surface-container)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                >
                  {mcpSnippet}
                </pre>
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

function PlanArchiveSettingsPanel() {
  const [saved, setSaved] = useState<PlanArchiveSettings | null>(null);
  const [draft, setDraft] = useState<PlanArchiveOptions | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

  const load = async () => {
    setLoading(true);
    setMessage(null);
    try {
      const settings = await getPlanArchiveSettings();
      setSaved(settings);
      setDraft({ enabled: settings.enabled, location: settings.location, retentionDays: settings.retentionDays });
    } catch (error) {
      setMessage({ text: `读取设置失败，${String(error)}`, error: true });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void load(); }, []);

  const dirty = Boolean(saved && draft && (
    saved.enabled !== draft.enabled ||
    saved.location !== draft.location ||
    saved.retentionDays !== draft.retentionDays
  ));
  const changeDraft = (patch: Partial<PlanArchiveOptions>) => {
    setDraft((current) => current ? { ...current, ...patch } : current);
    setMessage(null);
  };

  const save = async () => {
    if (!draft || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      const settings = await setPlanArchiveSettings(draft);
      setSaved(settings);
      setDraft({ enabled: settings.enabled, location: settings.location, retentionDays: settings.retentionDays });
      setMessage({ text: '设置已保存', error: false });
    } catch (error) {
      setMessage({ text: `保存失败，${String(error)}`, error: true });
    } finally {
      setBusy(false);
    }
  };

  const cleanup = async () => {
    if (busy || dirty || !saved || saved.retentionDays === 0) return;
    setBusy(true);
    setMessage(null);
    try {
      const count = await cleanupPlanArchive();
      setMessage({ text: `已清理 ${count} 份过期自动归档`, error: false });
    } catch (error) {
      setMessage({ text: `清理失败，${String(error)}`, error: true });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      className="space-y-4 border p-5"
      style={{
        borderRadius: '20px',
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        borderColor: 'var(--md-sys-color-outline-variant)',
      }}
      data-testid="plan-archive-settings"
    >
      <div className="flex items-start justify-between gap-4">
        <div>
          <div className="text-[14px] font-medium" style={{ color: 'var(--md-sys-color-on-surface)' }}>
            长方案自动归档
          </div>
          <p className="mt-1 text-[12px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            在线时，将各会话新收到或修订的决策卡和长篇交付保存为 Markdown。开启前的历史消息不会补存。
          </p>
        </div>
        <M3Switch
          checked={draft?.enabled ?? false}
          disabled={loading || busy || !draft}
          label="长方案自动归档"
          testId="plan-archive-enabled"
          onToggle={() => changeDraft({ enabled: !draft?.enabled })}
        />
      </div>

      {loading ? (
        <p className="text-[12px]" role="status">正在读取归档设置…</p>
      ) : draft && saved ? (
        <>
          <div className="flex flex-wrap gap-x-5 gap-y-3">
            <label className="flex flex-col gap-1 text-[12px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
              存储位置
              <select
                aria-label="自动归档存储位置"
                data-testid="plan-archive-location"
                disabled={busy}
                value={draft.location}
                onChange={(event) => changeDraft({ location: event.target.value as PlanArchiveOptions['location'] })}
                className="h-9 min-w-36 rounded-[10px] border px-2.5 text-[12.5px]"
                style={{ backgroundColor: 'var(--md-sys-color-surface-container)', borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface)' }}
              >
                <option value="app">应用数据</option>
                <option value="documents">文档</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[12px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
              保留时间
              <select
                aria-label="自动归档保留时间"
                data-testid="plan-archive-retention"
                disabled={busy}
                value={draft.retentionDays}
                onChange={(event) => changeDraft({ retentionDays: Number(event.target.value) as PlanArchiveOptions['retentionDays'] })}
                className="h-9 min-w-36 rounded-[10px] border px-2.5 text-[12.5px]"
                style={{ backgroundColor: 'var(--md-sys-color-surface-container)', borderColor: 'var(--md-sys-color-outline-variant)', color: 'var(--md-sys-color-on-surface)' }}
              >
                <option value={0}>永久保留</option>
                <option value={7}>7 天</option>
                <option value={30}>30 天</option>
                <option value={90}>90 天</option>
              </select>
            </label>
          </div>
          <p className="break-all text-[12px]" data-testid="plan-archive-directory" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            当前目录 <span className="wb-mono select-text">{saved.directory}</span>
          </p>
          <p className="text-[12px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
            开启归档后，启动应用或保存新归档时会清理当前目录中过期的副本。手动导出和修改过的文件会保留。
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              data-testid="plan-archive-save"
              disabled={busy || !dirty}
              onClick={() => void save()}
              className="m3-interactive h-9 rounded-[18px] px-4 text-[12.5px] font-medium disabled:opacity-50"
              style={{ backgroundColor: 'var(--md-sys-color-primary)', color: 'var(--md-sys-color-on-primary)' }}
            >
              保存设置
            </button>
            <button
              type="button"
              data-testid="plan-archive-cleanup"
              disabled={busy || dirty || saved.retentionDays === 0}
              onClick={() => void cleanup()}
              className="m3-interactive h-9 rounded-[18px] border px-4 text-[12.5px] font-medium disabled:opacity-50"
              style={{ borderColor: 'var(--md-sys-color-outline)', color: 'var(--md-sys-color-on-surface)' }}
              title={dirty ? '请先保存设置' : saved.retentionDays === 0 ? '永久保留时没有过期归档' : undefined}
            >
              清理过期归档
            </button>
          </div>
        </>
      ) : (
        <button type="button" onClick={() => void load()} className="text-[12px] underline" style={{ color: 'var(--md-sys-color-primary)' }}>
          重试读取设置
        </button>
      )}
      {message && (
        <p role={message.error ? 'alert' : 'status'} className="text-[12px]" style={{ color: message.error ? 'var(--md-sys-color-error)' : 'var(--md-sys-color-on-surface-variant)' }}>
          {message.text}
        </p>
      )}
    </section>
  );
}
