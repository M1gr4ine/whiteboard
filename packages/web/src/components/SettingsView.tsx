import { useState } from 'react';
import {
  Check,
  Copy,
  Loader2,
  Moon,
  RotateCcw,
  Sun,
} from 'lucide-react';
import {
  formatCostUsd,
  formatTokensShort,
  type ClientKind,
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

export type SettingsTab = 'roles' | 'usage' | 'appearance' | 'debug';

export interface SettingsViewProps {
  roles: RoleProfile[];
  providers: ProviderCapability[];
  standaloneSessions: StandaloneSessionInfo[];
  dbPath?: string;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  busyDemoAction: DemoAction | null;
  onThemeChange: (theme: 'dark' | 'light') => void;
  onReducedMotionChange: (reduced: boolean) => void;
  onUpdateRole: (
    roleId: string,
    patch: Omit<UpdateRoleProfileRequest, 'roleId'>,
  ) => Promise<unknown>;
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

const RING_SPEC = simpleRingSpec(48, 3.5);

export function SettingsView({
  roles,
  providers,
  standaloneSessions,
  dbPath,
  theme,
  reducedMotion,
  busyDemoAction,
  onThemeChange,
  onReducedMotionChange,
  onUpdateRole,
  onRunDemoAction,
}: SettingsViewProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>('roles');
  const [busyRoleId, setBusyRoleId] = useState<string | null>(null);
  const [copiedMcp, setCopiedMcp] = useState(false);

  const isLight = theme === 'light';
  const ringTrack = markTrack(isLight);

  const mcpSnippet = JSON.stringify(
    {
      mcpServers: {
        whiteboard: {
          command: 'node',
          args: ['f:\\Applications\\whiteboard\\packages\\server\\dist\\cli-mcp.js'],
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

  const handleCopyMcp = async () => {
    try {
      await navigator.clipboard.writeText(mcpSnippet);
      setCopiedMcp(true);
      window.setTimeout(() => setCopiedMcp(false), 1800);
    } catch {
      // Clipboard unavailable in restricted context
    }
  };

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

        {/* M3 Segmented Tab Bar */}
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
        <div className="mx-auto max-w-[760px] space-y-5">
          {/* TAB 1: 角色与模型 */}
          {activeTab === 'roles' && (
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
                  const provider = providers.find((p) => p.client === role.client);
                  const isBusy = busyRoleId === role.roleId;
                  return (
                    <div
                      key={role.roleId}
                      className="flex flex-wrap items-center justify-between gap-4 px-5 py-4"
                      style={{
                        borderColor: 'var(--md-sys-color-outline-variant)',
                        opacity: role.enabled ? 1 : 0.62,
                      }}
                    >
                      <div className="flex min-w-[220px] flex-1 items-center gap-3.5">
                        <AgentBotAvatar
                          client={role.client}
                          size={34}
                          activity={role.enabled ? 'idle' : 'done'}
                          light={isLight}
                          reducedMotion={reducedMotion}
                        />
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span
                              className="text-[14px] font-medium"
                              style={{ color: 'var(--md-sys-color-on-surface)' }}
                            >
                              {getRoleDisplayName(role.roleId, roles)}
                            </span>
                            <span
                              className="wb-mono text-[11.5px]"
                              style={{
                                color: 'var(--md-sys-color-on-surface-variant)',
                              }}
                            >
                              @{role.roleId}
                            </span>
                          </div>
                          <div
                            className="mt-0.5 truncate text-[12px]"
                            style={{
                              color: 'var(--md-sys-color-on-surface-variant)',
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
                          className="h-9 border px-2.5 text-[12.5px] focus:outline-none"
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
                          aria-label={`${role.roleId} 模型`}
                          disabled={isBusy}
                          value={role.model ?? '__default__'}
                          onChange={(e) => {
                            const val = e.target.value;
                            void handlePatchRole(role.roleId, {
                              model: val === '__default__' ? null : val,
                            });
                          }}
                          className="wb-mono h-9 border px-2.5 text-[12px] focus:outline-none"
                          style={{
                            borderRadius: '10px',
                            backgroundColor:
                              'var(--md-sys-color-surface-container)',
                            borderColor: 'var(--md-sys-color-outline-variant)',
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

                        {/* M3 Switch */}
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
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>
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
                      <div className="flex items-center gap-3.5 min-w-0">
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
                          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                            <AgentBotAvatar
                              client={p.client}
                              size={26}
                              activity="idle"
                              light={isLight}
                              reducedMotion={reducedMotion}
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

                      <div className="text-right shrink-0">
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
                        <div className="flex items-center gap-3 min-w-0">
                          <AgentBotAvatar
                            client={sess.client}
                            size={26}
                            activity={
                              sess.state === 'working' ? 'working' : 'idle'
                            }
                            light={isLight}
                            reducedMotion={reducedMotion}
                          />
                          <div className="min-w-0">
                            <div
                              className="text-[13px] font-medium truncate"
                              style={{
                                color: 'var(--md-sys-color-on-surface)',
                              }}
                            >
                              {sess.projectName} · {sess.model}
                            </div>
                            <div
                              className="wb-mono text-[11px] truncate"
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

          {/* TAB 3: 外观 */}
          {activeTab === 'appearance' && (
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
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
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
