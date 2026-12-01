import { useRef, useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  Moon,
  Pencil,
  Plus,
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
  type DemoAction,
  type ProviderCapability,
  type RoleProfile,
  type StandaloneSessionInfo,
  type UpdateRoleProfileRequest,
} from '@whiteboard/protocol';
import {
  AgentBotAvatar,
  UsageRing,
  markTrack,
  simpleRingSpec,
} from '../hud-bots';
import {
  formatRelativeTime,
  getClientMeta,
  getRoleDisplayName,
  quotaColor,
} from '../api/format';
import {
  resizeAvatarFileToDataUrl,
  type HudEdge,
  type HudPrefs,
  type HudScale,
} from '../api/hudPrefs';

export type SettingsTab = 'roles' | 'usage' | 'appearance' | 'debug';

export interface SettingsViewProps {
  roles: RoleProfile[];
  providers: ProviderCapability[];
  standaloneSessions: StandaloneSessionInfo[];
  dbPath?: string;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  hudPrefs: HudPrefs;
  userAvatarUrl: string | null;
  busyDemoAction: DemoAction | null;
  onThemeChange: (theme: 'dark' | 'light') => void;
  onReducedMotionChange: (reduced: boolean) => void;
  onHudPrefsChange: (next: HudPrefs) => void;
  onUserAvatarChange: (dataUrl: string | null) => void;
  onUpdateRole: (
    roleId: string,
    patch: Omit<UpdateRoleProfileRequest, 'roleId'>,
  ) => Promise<unknown>;
  onCreateRole: (input: CreateRoleProfileRequest) => Promise<unknown>;
  onDeleteRole: (roleId: string) => Promise<unknown>;
  onRunDemoAction: (action: DemoAction) => Promise<unknown>;
}

const TABS: Array<{ id: SettingsTab; label: string }> = [
  { id: 'roles', label: '角色与模型' },
  { id: 'usage', label: '用量与会话' },
  { id: 'appearance', label: '外观' },
  { id: 'debug', label: '调试' },
];

const DEMO_TRIGGERS: Array<{ action: DemoAction; label: string }> = [
  { action: 'pull', label: '模拟取阅' },
  { action: 'join', label: '并行汇合' },
  { action: 'decision', label: '弹出决策' },
  { action: 'flight', label: '交接消息' },
  { action: 'timeliness', label: '撤回与覆盖' },
];

const HUD_SCALE_OPTIONS: Array<{ id: HudScale; label: string }> = [
  { id: 'sm', label: '小' },
  { id: 'md', label: '标准' },
  { id: 'lg', label: '大' },
];

const HUD_EDGE_OPTIONS: Array<{ id: HudEdge; label: string }> = [
  { id: 'top', label: '顶部' },
  { id: 'bottom', label: '底部' },
  { id: 'left', label: '左侧' },
  { id: 'right', label: '右侧' },
];

const RING_SPEC = simpleRingSpec(48, 3.5);

export function SettingsView({
  roles,
  providers,
  standaloneSessions,
  dbPath,
  theme,
  reducedMotion,
  hudPrefs,
  userAvatarUrl,
  busyDemoAction,
  onThemeChange,
  onReducedMotionChange,
  onHudPrefsChange,
  onUserAvatarChange,
  onUpdateRole,
  onCreateRole,
  onDeleteRole,
  onRunDemoAction,
}: SettingsViewProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>('roles');
  const [busyRoleId, setBusyRoleId] = useState<string | null>(null);
  const [copiedMcp, setCopiedMcp] = useState(false);

  // User avatar upload
  const userFileRef = useRef<HTMLInputElement | null>(null);

  // Inline edit state for any role (preset or custom)
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editResp, setEditResp] = useState('');

  // Inline Create Role form
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [newRoleId, setNewRoleId] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newResp, setNewResp] = useState('');
  const [newClient, setNewClient] = useState<ClientKind>('claude');
  const [newModel, setNewModel] = useState<string>('__default__');
  const [newAvatarUrl, setNewAvatarUrl] = useState<string | null>(null);
  const [createError, setCreateError] = useState<string | null>(null);
  const [creatingRole, setCreatingRole] = useState(false);
  const newRoleFileRef = useRef<HTMLInputElement | null>(null);

  const isLight = theme === 'light';
  const ringTrack = markTrack(isLight);

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        whiteboard: {
          command: 'node',
          args: [
            'f:\\Applications\\whiteboard\\packages\\server\\dist\\cli-mcp.js',
          ],
        },
      },
    },
    null,
    2,
  );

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

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const id = newRoleId.trim().toLowerCase();
    const title = newTitle.trim();
    const resp = newResp.trim() || `${title}相关职责`;

    if (!ROLE_ID_REGEX.test(id)) {
      setCreateError('角色标识需为小写字母/数字开头（1–24位，支持 - 和 _）');
      return;
    }
    if (!title) {
      setCreateError('请填写角色名称');
      return;
    }
    if (roles.some((r) => r.roleId === id)) {
      setCreateError(`@${id} 已存在`);
      return;
    }

    setCreatingRole(true);
    setCreateError(null);
    try {
      const res = await onCreateRole({
        roleId: id,
        title,
        responsibilities: resp,
        client: newClient,
        model: newModel === '__default__' ? null : newModel,
        avatarUrl: newAvatarUrl,
        enabled: true,
      });
      if (res) {
        setNewRoleId('');
        setNewTitle('');
        setNewResp('');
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
    try {
      await navigator.clipboard.writeText(mcpSnippet);
      setCopiedMcp(true);
      window.setTimeout(() => setCopiedMcp(false), 1800);
    } catch {
      // Clipboard unavailable
    }
  };

  const selectedNewClientProvider = providers.find(
    (p) => p.client === newClient,
  );

  return (
    <div
      className="flex h-full flex-1 flex-col overflow-hidden"
      style={{ backgroundColor: 'var(--md-sys-color-surface)' }}
      data-testid="settings-view"
    >
      {/* Top App Bar (56px) */}
      <header
        className="flex h-14 shrink-0 items-center justify-between border-b px-6"
        style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
      >
        <h1
          className="text-[16px] font-semibold"
          style={{ color: 'var(--md-sys-color-on-surface)' }}
        >
          设置
        </h1>

        <div
          className="inline-flex items-center gap-1 p-1"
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
                className="m3-interactive h-8 px-3.5 text-[12.5px] font-medium"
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

              {/* Roles Header + Add Role Action */}
              <div className="flex items-center justify-between pt-1">
                <span
                  className="text-[13px] font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  协作角色 ({roles.length})
                </span>
                <button
                  type="button"
                  data-testid="add-role-toggle-btn"
                  onClick={() => {
                    setShowCreateForm((v) => !v);
                    setCreateError(null);
                  }}
                  className="m3-interactive inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium"
                  style={{
                    borderRadius: '18px',
                    backgroundColor: 'var(--md-sys-color-primary-container)',
                    color: 'var(--md-sys-color-on-primary-container)',
                  }}
                >
                  {showCreateForm ? <X size={14} /> : <Plus size={14} />}
                  <span>{showCreateForm ? '收起' : '添加角色'}</span>
                </button>
              </div>

              {/* Inline Create Custom Role Form */}
              {showCreateForm && (
                <form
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
                    <input
                      type="text"
                      data-testid="create-role-id-input"
                      value={newRoleId}
                      onChange={(e) => setNewRoleId(e.target.value)}
                      placeholder="角色标识，例如 devops"
                      className="wb-mono h-10 border px-3 text-[13px]"
                      style={{
                        borderRadius: '10px',
                        backgroundColor: 'var(--md-sys-color-surface-container)',
                        borderColor: 'var(--md-sys-color-outline-variant)',
                        color: 'var(--md-sys-color-on-surface)',
                      }}
                    />
                    <input
                      type="text"
                      data-testid="create-role-title-input"
                      value={newTitle}
                      onChange={(e) => setNewTitle(e.target.value)}
                      placeholder="显示名称，例如 运维工程师"
                      className="h-10 border px-3 text-[13px]"
                      style={{
                        borderRadius: '10px',
                        backgroundColor: 'var(--md-sys-color-surface-container)',
                        borderColor: 'var(--md-sys-color-outline-variant)',
                        color: 'var(--md-sys-color-on-surface)',
                      }}
                    />
                  </div>

                  <input
                    type="text"
                    data-testid="create-role-resp-input"
                    value={newResp}
                    onChange={(e) => setNewResp(e.target.value)}
                    placeholder="职责描述，例如 部署流水线、环境监控与发布验证"
                    className="h-10 w-full border px-3 text-[13px]"
                    style={{
                      borderRadius: '10px',
                      backgroundColor: 'var(--md-sys-color-surface-container)',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                      color: 'var(--md-sys-color-on-surface)',
                    }}
                  />

                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={newClient}
                        onChange={(e) => {
                          setNewClient(e.target.value as ClientKind);
                          setNewModel('__default__');
                        }}
                        className="h-9 border px-2.5 text-[12.5px]"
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
                        value={newModel}
                        onChange={(e) => setNewModel(e.target.value)}
                        className="wb-mono h-9 border px-2.5 text-[12px]"
                        style={{
                          borderRadius: '10px',
                          backgroundColor:
                            'var(--md-sys-color-surface-container)',
                          borderColor: 'var(--md-sys-color-outline-variant)',
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                      >
                        <option value="__default__">
                          默认 · {selectedNewClientProvider?.defaultModel ?? 'default'}
                        </option>
                        {(selectedNewClientProvider?.models ?? []).map((m) => (
                          <option key={m.id} value={m.id}>
                            {m.label}
                          </option>
                        ))}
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

              {/* Role Profile List */}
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
                  {roles.map((role) => {
                    const provider = providers.find(
                      (p) => p.client === role.client,
                    );
                    const isBusy = busyRoleId === role.roleId;
                    const isEditing = editingRoleId === role.roleId;
                    const isCustom = role.builtin === false;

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
                                backgroundColor:
                                  'var(--md-sys-color-surface-container-high)',
                              }}
                              title="点击上传角色头像"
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
                                  {role.title ||
                                    getRoleDisplayName(role.roleId, roles)}
                                </span>
                                <span
                                  className="wb-mono text-[11.5px]"
                                  style={{
                                    color:
                                      'var(--md-sys-color-on-surface-variant)',
                                  }}
                                >
                                  @{role.roleId}
                                </span>
                                {isCustom && (
                                  <span
                                    className="px-2 py-0.5 text-[10px]"
                                    style={{
                                      borderRadius: '8px',
                                      backgroundColor:
                                        'var(--md-sys-color-secondary-container)',
                                      color:
                                        'var(--md-sys-color-on-secondary-container)',
                                    }}
                                  >
                                    自定义
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() =>
                                    isEditing
                                      ? setEditingRoleId(null)
                                      : beginEditRole(role)
                                  }
                                  className="m3-interactive inline-flex h-6 w-6 items-center justify-center rounded-full"
                                  style={{
                                    color:
                                      'var(--md-sys-color-on-surface-variant)',
                                  }}
                                  title="编辑名称与职责"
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
                                      color:
                                        'var(--md-sys-color-on-surface-variant)',
                                    }}
                                  >
                                    恢复默认头像
                                  </button>
                                )}
                              </div>
                              <div
                                className="mt-0.5 truncate text-[12px]"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                              >
                                {role.responsibilities}
                              </div>
                            </div>
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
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
                              className="h-9 border px-2.5 text-[12.5px]"
                              style={{
                                borderRadius: '10px',
                                backgroundColor:
                                  'var(--md-sys-color-surface-container)',
                                borderColor:
                                  'var(--md-sys-color-outline-variant)',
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
                                void handlePatchRole(role.roleId, {
                                  model: val === '__default__' ? null : val,
                                });
                              }}
                              className="wb-mono h-9 border px-2.5 text-[12px]"
                              style={{
                                borderRadius: '10px',
                                backgroundColor:
                                  'var(--md-sys-color-surface-container)',
                                borderColor:
                                  'var(--md-sys-color-outline-variant)',
                                color: 'var(--md-sys-color-on-surface)',
                              }}
                            >
                              <option value="__default__">
                                默认 · {provider?.defaultModel ?? 'default'}
                              </option>
                              {(provider?.models ?? []).map((m) => (
                                <option key={m.id} value={m.id}>
                                  {m.label}
                                  {m.quota ? ` (${m.quota.left}%)` : ''}
                                </option>
                              ))}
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
                                onClick={() =>
                                  void handleDeleteCustomRole(role.roleId)
                                }
                                title="删除自定义角色"
                                className="m3-interactive flex h-8 w-8 items-center justify-center rounded-full disabled:opacity-50"
                                style={{ color: 'var(--md-sys-color-error)' }}
                                aria-label={`删除 ${role.roleId}`}
                              >
                                <Trash2 size={14} />
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Inline Name & Responsibilities Editor */}
                        {isEditing && (
                          <div
                            className="flex flex-wrap items-center gap-2 pt-1"
                            style={{
                              borderTop:
                                '1px solid var(--md-sys-color-outline-variant)',
                            }}
                          >
                            <input
                              type="text"
                              value={editTitle}
                              onChange={(e) => setEditTitle(e.target.value)}
                              placeholder="角色名称"
                              className="h-9 w-40 border px-3 text-[12.5px]"
                              style={{
                                borderRadius: '10px',
                                backgroundColor:
                                  'var(--md-sys-color-surface-container)',
                                borderColor:
                                  'var(--md-sys-color-outline-variant)',
                                color: 'var(--md-sys-color-on-surface)',
                              }}
                            />
                            <input
                              type="text"
                              value={editResp}
                              onChange={(e) => setEditResp(e.target.value)}
                              placeholder="职责说明"
                              className="h-9 min-w-[200px] flex-1 border px-3 text-[12.5px]"
                              style={{
                                borderRadius: '10px',
                                backgroundColor:
                                  'var(--md-sys-color-surface-container)',
                                borderColor:
                                  'var(--md-sys-color-outline-variant)',
                                color: 'var(--md-sys-color-on-surface)',
                              }}
                            />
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
                                color:
                                  'var(--md-sys-color-on-surface-variant)',
                              }}
                            >
                              取消
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            </>
          )}

          {/* TAB 2: 用量与会话 */}
          {activeTab === 'usage' && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                {providers.map((p) => {
                  const meta = getClientMeta(p.client);
                  const left = p.quota?.left ?? 100;
                  const used = Math.max(0, Math.min(100, 100 - left));
                  return (
                    <div
                      key={p.client}
                      className="flex items-center justify-between gap-4 border p-4"
                      style={{
                        borderRadius: '20px',
                        backgroundColor:
                          'var(--md-sys-color-surface-container-low)',
                        borderColor: 'var(--md-sys-color-outline-variant)',
                      }}
                    >
                      <div className="flex min-w-0 items-center gap-3.5">
                        <div className="relative flex h-12 w-12 shrink-0 items-center justify-center">
                          <UsageRing
                            style="rings"
                            items={[
                              {
                                percent: p.quota ? used : 0,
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
                          <div
                            className="text-[14px] font-medium"
                            style={{ color: 'var(--md-sys-color-on-surface)' }}
                          >
                            {p.displayName}
                          </div>
                          <div
                            className="wb-mono mt-0.5 truncate text-[11.5px]"
                            style={{
                              color: 'var(--md-sys-color-on-surface-variant)',
                            }}
                          >
                            {p.defaultModel}
                          </div>
                          {p.quota && (
                            <div
                              className="mt-0.5 text-[11px]"
                              style={{
                                color: 'var(--md-sys-color-on-surface-variant)',
                              }}
                            >
                              {p.quota.resetsAt} 后重置
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="shrink-0 text-right">
                        <div
                          className="wb-mono text-[15px] font-semibold"
                          style={{
                            color: p.quota
                              ? quotaColor(left)
                              : 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {p.quota ? `${left}%` : '可用'}
                        </div>
                        <div
                          className="text-[11px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {p.quota ? '剩余' : '本地'}
                        </div>
                      </div>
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
                              reducedMotion={
                                reducedMotion || sess.state !== 'working'
                              }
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

          {/* TAB 3: 外观 (+ HUD 悬浮窗大小与边缘吸附) */}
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
                    主题
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <button
                      type="button"
                      data-testid="theme-option-dark"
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

              {/* HUD 悬浮窗大小与边缘吸附 */}
              <section
                className="space-y-5 border p-5"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
                data-testid="hud-prefs-section"
              >
                <div
                  className="text-[14px] font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface)' }}
                >
                  HUD 悬浮窗
                </div>

                {/* 悬浮窗大小 */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div
                      className="text-[13.5px] font-medium"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      悬浮窗大小
                    </div>
                    <div
                      className="mt-0.5 text-[12px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      调整悬浮条与图标环的整体比例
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

                {/* 屏幕边缘吸附 */}
                <div
                  className="border-t pt-4"
                  style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
                >
                  <div
                    className="text-[13.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface)' }}
                  >
                    屏幕边缘吸附
                  </div>
                  <div
                    className="mt-0.5 mb-2.5 text-[12px]"
                    style={{
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    拖动悬浮窗靠近左右边缘自动切换为竖列，靠近顶部或底部自动切换为横排；双击悬浮窗可展开主窗口
                  </div>
                  <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
                    {HUD_EDGE_OPTIONS.map((opt) => {
                      const active = hudPrefs.edge === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          data-testid={`hud-edge-${opt.id}`}
                          onClick={() =>
                            onHudPrefsChange({ ...hudPrefs, edge: opt.id })
                          }
                          className="m3-interactive flex h-10 items-center justify-center gap-1.5 border text-[13px] font-medium"
                          style={{
                            borderRadius: '14px',
                            backgroundColor: active
                              ? 'var(--md-sys-color-secondary-container)'
                              : 'var(--md-sys-color-surface-container)',
                            borderColor: active
                              ? 'var(--md-sys-color-primary)'
                              : 'transparent',
                            color: active
                              ? 'var(--md-sys-color-on-secondary-container)'
                              : 'var(--md-sys-color-on-surface)',
                          }}
                        >
                          {active && <Check size={14} />}
                          <span>{opt.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </section>
            </>
          )}

          {/* TAB 4: 调试 */}
          {activeTab === 'debug' && (
            <>
              <section
                className="space-y-3 border p-5"
                style={{
                  borderRadius: '20px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: 'var(--md-sys-color-outline-variant)',
                }}
              >
                <div
                  className="text-[13.5px] font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface)' }}
                >
                  演示事件触发
                </div>
                <div className="flex flex-wrap gap-2">
                  {DEMO_TRIGGERS.map((item) => {
                    const isBusy = busyDemoAction === item.action;
                    return (
                      <button
                        key={item.action}
                        type="button"
                        data-testid={`debug-demo-${item.action}`}
                        disabled={busyDemoAction !== null}
                        onClick={() => void onRunDemoAction(item.action)}
                        className="m3-interactive inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium disabled:opacity-50"
                        style={{
                          borderRadius: '18px',
                          backgroundColor:
                            'var(--md-sys-color-surface-container-high)',
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                      >
                        {isBusy && (
                          <Loader2 size={13} className="wb-animate-spin" />
                        )}
                        <span>{item.label}</span>
                      </button>
                    );
                  })}

                  <button
                    type="button"
                    data-testid="debug-demo-reset"
                    disabled={busyDemoAction !== null}
                    onClick={() => void onRunDemoAction('reset')}
                    className="m3-interactive inline-flex h-9 items-center gap-1.5 border px-3.5 text-[12.5px] font-medium disabled:opacity-50"
                    style={{
                      borderRadius: '18px',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    <RotateCcw size={13} />
                    <span>重置演示</span>
                  </button>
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
                    MCP 配置与数据路径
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
                    <span>{copiedMcp ? '已复制' : '复制配置'}</span>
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

function M3Switch({
  checked,
  disabled,
  label,
  testId,
  onToggle,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  testId?: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      data-testid={testId}
      disabled={disabled}
      onClick={onToggle}
      className="relative inline-flex h-7 w-12 shrink-0 items-center border transition-colors disabled:opacity-50"
      style={{
        borderRadius: '14px',
        backgroundColor: checked
          ? 'var(--md-sys-color-primary)'
          : 'var(--md-sys-color-surface-container-highest)',
        borderColor: checked
          ? 'var(--md-sys-color-primary)'
          : 'var(--md-sys-color-outline)',
      }}
    >
      <span
        className="inline-block h-5 w-5 rounded-full transition-transform duration-150"
        style={{
          backgroundColor: checked
            ? 'var(--md-sys-color-on-primary)'
            : 'var(--md-sys-color-outline)',
          transform: checked ? 'translateX(22px)' : 'translateX(3px)',
        }}
      />
    </button>
  );
}
