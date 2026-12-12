import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  Loader2,
  Minus,
  RotateCcw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import type {
  AgentIntegrationStatus,
  ClientKind,
  IntegrationInstallStatus,
  IntegrationSupportTier,
} from '@whiteboard/protocol';
import { AgentBotAvatar } from '../hud-bots';
import { whiteboardApi } from '../api/client';
import { safeCopyToClipboard } from '../api/safeStorage';

export interface IntegrationsSettingsPanelProps {
  isLight: boolean;
  reducedMotion: boolean;
  onShowToast?: (
    message: string,
    tone?: 'info' | 'emerald' | 'amber' | 'rose',
  ) => void;
}

const TIER_ORDER: Record<IntegrationSupportTier, number> = {
  full: 0,
  compact: 1,
  skill_only: 2,
  roadmap: 3,
  unsupported: 4,
};

export function isHostDetected(item: AgentIntegrationStatus): boolean {
  return Boolean(
    item.cliAvailable || item.configDirDetected || item.detectedPath,
  );
}

export function isIntegrationInstallable(item: AgentIntegrationStatus): boolean {
  return (
    (item.supportTier === 'full' || item.supportTier === 'compact' || item.supportTier === 'skill_only') &&
    item.installStatus !== 'unsupported' &&
    isHostDetected(item)
  );
}

function getTierMeta(tier: IntegrationSupportTier): {
  label: string;
  bg: string;
  fg: string;
} {
  switch (tier) {
    case 'full':
      return {
        label: '完整插件 + 侧边看板',
        bg: 'var(--md-sys-color-primary-container)',
        fg: 'var(--md-sys-color-on-primary-container)',
      };
    case 'compact':
      return {
        label: '技能 + 只读看板',
        bg: 'var(--md-sys-color-secondary-container)',
        fg: 'var(--md-sys-color-on-secondary-container)',
      };
    case 'skill_only':
      return {
        label: '仅技能 (Skill Only)',
        bg: 'var(--md-sys-color-secondary-container)',
        fg: 'var(--md-sys-color-on-secondary-container)',
      };
    case 'roadmap':
      return {
        label: 'ROADMAP 规划中',
        bg: 'var(--m3-status-waiting-container)',
        fg: 'var(--m3-status-waiting)',
      };
    default:
      return {
        label: '暂不支持',
        bg: 'var(--md-sys-color-surface-container-high)',
        fg: 'var(--md-sys-color-on-surface-variant)',
      };
  }
}

function getInstallStatusMeta(
  status: IntegrationInstallStatus,
  installedVersion: string | null,
  bundledVersion: string | null,
): { label: string; bg: string; fg: string } {
  switch (status) {
    case 'installed':
      return {
        label: installedVersion ? `已安装 v${installedVersion}` : '已安装',
        bg: 'var(--m3-status-done-container)',
        fg: 'var(--m3-status-done)',
      };
    case 'outdated':
      return {
        label:
          installedVersion && bundledVersion
            ? `可更新 v${installedVersion} → v${bundledVersion}`
            : '可更新',
        bg: 'var(--m3-status-waiting-container)',
        fg: 'var(--m3-status-waiting)',
      };
    case 'partial':
      return {
        label: '部分安装 / 待完成注册',
        bg: 'var(--m3-status-waiting-container)',
        fg: 'var(--m3-status-waiting)',
      };
    case 'not_installed':
      return {
        label: '未安装',
        bg: 'var(--md-sys-color-surface-container-high)',
        fg: 'var(--md-sys-color-on-surface-variant)',
      };
    default:
      return {
        label: '未支持',
        bg: 'var(--md-sys-color-surface-container-high)',
        fg: 'var(--md-sys-color-on-surface-variant)',
      };
  }
}

export function IntegrationsSettingsPanel({
  isLight,
  reducedMotion,
  onShowToast,
}: IntegrationsSettingsPanelProps) {
  const [items, setItems] = useState<AgentIntegrationStatus[]>([]);
  const [loading, setLoading] = useState(true);
  const [rescanning, setRescanning] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<ClientKind>>(() => new Set());
  const [hasInitializedSelection, setHasInitializedSelection] = useState(false);
  const [installingBatch, setInstallingBatch] = useState(false);
  const [busyClient, setBusyClient] = useState<ClientKind | null>(null);
  const [clientErrors, setClientErrors] = useState<
    Partial<Record<ClientKind, string>>
  >({});
  const [expandedCards, setExpandedCards] = useState<Set<ClientKind>>(
    () => new Set(),
  );
  const [copiedPathKey, setCopiedPathKey] = useState<string | null>(null);

  const loadIntegrations = useCallback(
    async (refresh = false) => {
      if (refresh) setRescanning(true);
      else setLoading(true);
      try {
        const res = await whiteboardApi.fetchIntegrations(refresh);
        const list = Array.isArray(res.integrations) ? res.integrations : [];
        setItems(list);
        setLoadError(null);

        setSelected((prev) => {
          const validInstallable = new Set(
            list.filter(isIntegrationInstallable).map((i) => i.client),
          );
          if (!hasInitializedSelection) {
            const autoPick = list
              .filter(
                (i) =>
                  isIntegrationInstallable(i) &&
                  i.installStatus !== 'installed',
              )
              .map((i) => i.client);
            return new Set(autoPick);
          }
          const kept = new Set<ClientKind>();
          for (const c of prev) {
            if (validInstallable.has(c)) kept.add(c);
          }
          return kept;
        });
        setHasInitializedSelection(true);

        if (refresh) {
          onShowToast?.('已重新扫描本机智能体环境', 'emerald');
        }
      } catch (err) {
        const msg =
          err instanceof Error ? err.message : '扫描本机智能体失败';
        setLoadError(msg);
        if (refresh) {
          onShowToast?.(msg, 'rose');
        }
      } finally {
        setLoading(false);
        setRescanning(false);
      }
    },
    [hasInitializedSelection, onShowToast],
  );

  useEffect(() => {
    void loadIntegrations(false);
  }, [loadIntegrations]);

  const sortedItems = useMemo(() => {
    return [...items].sort((a, b) => {
      const aDet = isHostDetected(a) ? 0 : 1;
      const bDet = isHostDetected(b) ? 0 : 1;
      if (aDet !== bDet) return aDet - bDet;
      return TIER_ORDER[a.supportTier] - TIER_ORDER[b.supportTier];
    });
  }, [items]);

  const installableClients = useMemo(
    () => sortedItems.filter(isIntegrationInstallable).map((i) => i.client),
    [sortedItems],
  );

  const selectedList = useMemo(
    () => installableClients.filter((c) => selected.has(c)),
    [installableClients, selected],
  );

  const allInstallableSelected =
    installableClients.length > 0 &&
    selectedList.length === installableClients.length;

  const toggleSelectAll = () => {
    if (allInstallableSelected) {
      setSelected(new Set());
    } else {
      setSelected(new Set(installableClients));
    }
  };

  const toggleClientCheckbox = (client: ClientKind) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(client)) next.delete(client);
      else next.add(client);
      return next;
    });
  };

  const toggleExpanded = (client: ClientKind) => {
    setExpandedCards((prev) => {
      const next = new Set(prev);
      if (next.has(client)) next.delete(client);
      else next.add(client);
      return next;
    });
  };

  const applyResults = (
    results: Array<{
      client: ClientKind;
      ok: boolean;
      status: AgentIntegrationStatus;
      error?: string;
    }>,
  ) => {
    const statusMap = new Map(results.map((r) => [r.client, r.status]));
    setItems((prev) =>
      prev.map((item) => statusMap.get(item.client) ?? item),
    );
    setClientErrors((prev) => {
      const next = { ...prev };
      for (const r of results) {
        if (r.ok) {
          delete next[r.client];
        } else if (r.error) {
          next[r.client] = r.error;
        }
      }
      return next;
    });
    setExpandedCards((prev) => {
      const next = new Set(prev);
      for (const r of results) {
        if (
          r.status.postInstallSteps.length > 0 ||
          r.status.installStatus === 'partial' ||
          !r.ok
        ) {
          next.add(r.client);
        }
      }
      return next;
    });
  };

  const handleBatchInstall = async () => {
    if (selectedList.length === 0 || installingBatch || busyClient) return;
    setInstallingBatch(true);
    try {
      const res = await whiteboardApi.installIntegrations(selectedList);
      applyResults(res.results);
      const okCount = res.results.filter((r) => r.ok).length;
      const failCount = res.results.length - okCount;
      if (failCount === 0) {
        onShowToast?.(`已成功安装 ${okCount} 个智能体白板插件/技能`, 'emerald');
      } else {
        onShowToast?.(
          `已完成 ${okCount} 个，${failCount} 个需查看卡片提示`,
          'amber',
        );
      }
    } catch (err) {
      onShowToast?.(
        err instanceof Error ? err.message : '批量安装失败',
        'rose',
      );
    } finally {
      setInstallingBatch(false);
    }
  };

  const handleSingleInstall = async (client: ClientKind) => {
    if (installingBatch || busyClient) return;
    setBusyClient(client);
    try {
      const res = await whiteboardApi.installIntegrations([client]);
      applyResults(res.results);
      const first = res.results[0];
      if (first?.ok) {
        onShowToast?.(`已安装 ${first.status.displayName} 白板插件/技能`, 'emerald');
      } else if (first?.error) {
        onShowToast?.(first.error, 'rose');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '安装失败';
      setClientErrors((prev) => ({ ...prev, [client]: msg }));
      onShowToast?.(msg, 'rose');
    } finally {
      setBusyClient(null);
    }
  };

  const handleSingleUninstall = async (client: ClientKind) => {
    if (installingBatch || busyClient) return;
    setBusyClient(client);
    try {
      const res = await whiteboardApi.uninstallIntegration(client);
      applyResults([res]);
      if (res.ok) {
        onShowToast?.(`已卸载 ${res.status.displayName} 白板插件/技能`, 'info');
      } else if (res.error) {
        onShowToast?.(res.error, 'rose');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : '卸载失败';
      setClientErrors((prev) => ({ ...prev, [client]: msg }));
      onShowToast?.(msg, 'rose');
    } finally {
      setBusyClient(null);
    }
  };

  const handleCopyPath = async (key: string, value: string) => {
    if (await safeCopyToClipboard(value)) {
      setCopiedPathKey(key);
      window.setTimeout(() => {
        setCopiedPathKey((prev) => (prev === key ? null : prev));
      }, 1500);
    }
  };

  return (
    <div data-testid="settings-integrations-panel" className="space-y-4">
      {/* Top Overview & Batch Action Bar */}
      <section
        className="space-y-3.5 border p-5"
        style={{
          borderRadius: '20px',
          backgroundColor: 'var(--md-sys-color-surface-container-low)',
          borderColor: 'var(--md-sys-color-outline-variant)',
        }}
      >
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="max-w-[500px]">
            <div
              className="text-[14.5px] font-semibold"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            >
              本机智能体白板插件与技能
            </div>
            <p
              className="mt-1 text-[12.5px] leading-relaxed"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              完整插件可从对话发起 Swarm 并实时协作。只读看板显示当前项目的任务、帖子和待拍板事项，按需刷新。
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="integrations-rescan-btn"
              disabled={rescanning || loading || installingBatch}
              onClick={() => void loadIntegrations(true)}
              className="m3-interactive inline-flex h-9 items-center gap-1.5 px-3.5 text-[12.5px] font-medium disabled:opacity-50"
              style={{
                borderRadius: '18px',
                backgroundColor: 'var(--md-sys-color-surface-container-high)',
                color: 'var(--md-sys-color-on-surface)',
              }}
            >
              {rescanning ? (
                <Loader2 size={13} className="wb-animate-spin" />
              ) : (
                <RotateCcw size={13} />
              )}
              <span>{rescanning ? '扫描中…' : '重新扫描本机智能体'}</span>
            </button>

            <button
              type="button"
              data-testid="integrations-install-selected-btn"
              disabled={
                selectedList.length === 0 ||
                installingBatch ||
                busyClient !== null
              }
              onClick={() => void handleBatchInstall()}
              className="m3-interactive inline-flex h-9 items-center gap-1.5 px-4 text-[12.5px] font-medium disabled:opacity-40"
              style={{
                borderRadius: '18px',
                backgroundColor: 'var(--md-sys-color-primary)',
                color: 'var(--md-sys-color-on-primary)',
              }}
            >
              {installingBatch ? (
                <Loader2 size={13} className="wb-animate-spin" />
              ) : (
                <Download size={13} />
              )}
              <span>
                {installingBatch
                  ? '正在安装…'
                  : `一键安装已选（${selectedList.length}）`}
              </span>
            </button>
          </div>
        </div>

        {installableClients.length > 0 && (
          <div
            className="flex items-center justify-between border-t pt-3 text-[12px]"
            style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
          >
            <label className="inline-flex cursor-pointer items-center gap-2 select-none">
              <input
                type="checkbox"
                data-testid="integrations-select-all"
                checked={allInstallableSelected}
                onChange={toggleSelectAll}
                className="h-4 w-4 cursor-pointer accent-[var(--md-sys-color-primary)]"
              />
              <span style={{ color: 'var(--md-sys-color-on-surface)' }}>
                全选可安装的已检测智能体（{selectedList.length} /{' '}
                {installableClients.length}）
              </span>
            </label>
            <span
              className="text-[11.5px]"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              安装前自动备份原配置；卸载仅移除 Whiteboard 自有文件
            </span>
          </div>
        )}
      </section>

      {loadError && (
        <div
          className="flex items-center justify-between gap-3 rounded-[16px] border px-4 py-3 text-[12.5px]"
          style={{
            backgroundColor: 'var(--md-sys-color-error-container)',
            borderColor: 'var(--md-sys-color-error)',
            color: 'var(--md-sys-color-on-error-container)',
          }}
        >
          <span className="flex items-center gap-2">
            <AlertTriangle size={15} />
            <span>{loadError}</span>
          </span>
          <button
            type="button"
            onClick={() => void loadIntegrations(true)}
            className="font-medium underline"
          >
            重试
          </button>
        </div>
      )}

      {loading && items.length === 0 ? (
        <div
          className="flex items-center justify-center gap-2 rounded-[20px] border py-12 text-[13px]"
          style={{
            backgroundColor: 'var(--md-sys-color-surface-container-low)',
            borderColor: 'var(--md-sys-color-outline-variant)',
            color: 'var(--md-sys-color-on-surface-variant)',
          }}
        >
          <Loader2
            size={17}
            className="wb-animate-spin"
            style={{ color: 'var(--md-sys-color-primary)' }}
          />
          <span>正在探测本机已安装的智能体与配置目录…</span>
        </div>
      ) : (
        <div className="space-y-3">
          {sortedItems.map((item) => {
            const detected = isHostDetected(item);
            const installable = isIntegrationInstallable(item);
            const checked = selected.has(item.client);
            const tierMeta = getTierMeta(item.supportTier);
            const statusMeta = getInstallStatusMeta(
              item.installStatus,
              item.installedVersion,
              item.bundledVersion,
            );
            const isBusy =
              busyClient === item.client ||
              (installingBatch && selected.has(item.client));
            const cardError = clientErrors[item.client];
            const isExpanded = expandedCards.has(item.client);
            const hasDetails =
              item.targetPaths.length > 0 || item.postInstallSteps.length > 0;

            const canUninstall =
              installable &&
              (item.installStatus === 'installed' ||
                item.installStatus === 'outdated' ||
                item.installStatus === 'partial');

            const actionLabel =
              item.installStatus === 'outdated'
                ? '更新'
                : item.installStatus === 'partial'
                  ? '修复安装'
                  : item.installStatus === 'installed'
                    ? '重新同步'
                    : '安装';

            const capabilityItems: Array<{ label: string; enabled: boolean }> =
              [
                { label: '技能 (Skill)', enabled: item.capabilities.skill },
                {
                  label: item.capabilities.widget ? '编辑器上方看板' : '侧边看板',
                  enabled: item.capabilities.sidePanel || !!item.capabilities.widget,
                },
                {
                  label: '自动识别模型',
                  enabled: item.capabilities.autoModelDetect,
                },
                { label: 'Hook 门铃', enabled: item.capabilities.hooks },
              ];

            return (
              <section
                key={item.client}
                data-testid={`integration-card-${item.client}`}
                className="border p-4 transition-colors"
                style={{
                  borderRadius: '18px',
                  backgroundColor: 'var(--md-sys-color-surface-container-low)',
                  borderColor: checked
                    ? 'var(--md-sys-color-primary)'
                    : 'var(--md-sys-color-outline-variant)',
                  opacity: detected ? 1 : 0.72,
                }}
              >
                <div className="flex items-start gap-3.5">
                  {/* Selection Checkbox */}
                  <div className="pt-2">
                    <input
                      type="checkbox"
                      data-testid={`integration-checkbox-${item.client}`}
                      aria-label={`选择 ${item.displayName}`}
                      disabled={!installable || isBusy}
                      checked={installable && checked}
                      onChange={() => toggleClientCheckbox(item.client)}
                      className="h-4 w-4 cursor-pointer disabled:cursor-not-allowed disabled:opacity-35 accent-[var(--md-sys-color-primary)]"
                    />
                  </div>

                  {/* Static Agent Bot Avatar (`activity="idle"` + `reducedMotion`) */}
                  <div
                    className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[12px] border"
                    style={{
                      backgroundColor: 'var(--md-sys-color-surface-container)',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                    }}
                  >
                    <AgentBotAvatar
                      client={item.client}
                      size={24}
                      activity="idle"
                      light={isLight}
                      reducedMotion
                    />
                  </div>

                  <div className="min-w-0 flex-1 space-y-2.5">
                    {/* Row 1: Name + Tier + Install Status + Card Buttons */}
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className="text-[14px] font-semibold"
                          style={{ color: 'var(--md-sys-color-on-surface)' }}
                        >
                          {item.displayName}
                        </span>

                        <span
                          className="rounded-[8px] px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: tierMeta.bg,
                            color: tierMeta.fg,
                          }}
                        >
                          {tierMeta.label}
                        </span>

                        <span
                          data-testid={`integration-status-${item.client}`}
                          className="wb-mono rounded-[8px] px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor: statusMeta.bg,
                            color: statusMeta.fg,
                          }}
                        >
                          {statusMeta.label}
                        </span>
                      </div>

                      {/* Single-Card Install / Update / Uninstall Actions */}
                      <div className="flex items-center gap-1.5">
                        {installable && (
                          <button
                            type="button"
                            data-testid={`integration-install-${item.client}`}
                            disabled={isBusy || installingBatch}
                            onClick={() => void handleSingleInstall(item.client)}
                            className="m3-interactive inline-flex h-8 items-center gap-1.5 px-3 text-[12px] font-medium disabled:opacity-45"
                            style={{
                              borderRadius: '16px',
                              backgroundColor:
                                item.installStatus === 'installed'
                                  ? 'var(--md-sys-color-surface-container-high)'
                                  : 'var(--md-sys-color-primary-container)',
                              color:
                                item.installStatus === 'installed'
                                  ? 'var(--md-sys-color-on-surface)'
                                  : 'var(--md-sys-color-on-primary-container)',
                            }}
                          >
                            {isBusy ? (
                              <Loader2 size={12} className="wb-animate-spin" />
                            ) : (
                              <Download size={12} />
                            )}
                            <span>{actionLabel}</span>
                          </button>
                        )}

                        {canUninstall && (
                          <button
                            type="button"
                            data-testid={`integration-uninstall-${item.client}`}
                            disabled={isBusy || installingBatch}
                            onClick={() =>
                              void handleSingleUninstall(item.client)
                            }
                            className="m3-interactive inline-flex h-8 items-center gap-1 px-2.5 text-[12px] disabled:opacity-45"
                            style={{
                              borderRadius: '16px',
                              backgroundColor:
                                'var(--md-sys-color-surface-container)',
                              color: 'var(--md-sys-color-on-surface-variant)',
                            }}
                            title="仅移除 Whiteboard 写入的插件与技能文件"
                          >
                            <Trash2 size={12} />
                            <span>卸载</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {/* Row 2: CLI & Config Directory Detection Status */}
                    <div
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      <span className="inline-flex items-center gap-1">
                        <span
                          className="h-1.5 w-1.5 rounded-full"
                          style={{
                            backgroundColor: item.cliAvailable
                              ? 'var(--m3-status-done)'
                              : item.detectedPath
                                ? 'var(--md-sys-color-primary)'
                                : 'var(--md-sys-color-outline)',
                          }}
                        />
                        <span>
                          {item.cliAvailable
                            ? `CLI 可用${item.cliVersion ? ` (${item.cliVersion})` : ''}`
                            : item.detectedPath
                              ? '已探测到客户端程序'
                              : '未探测到可执行 CLI'}
                        </span>
                      </span>

                      <span>·</span>

                      <span>
                        {item.configDirDetected
                          ? '配置目录已就绪'
                          : '配置目录未发现'}
                      </span>

                      {item.detectedPath && (
                        <>
                          <span>·</span>
                          <span
                            className="wb-mono max-w-[320px] truncate text-[11px]"
                            title={item.detectedPath}
                          >
                            {item.detectedPath}
                          </span>
                        </>
                      )}
                    </div>

                    {/* Row 3: Capability Capsules (Skill / Side Panel / Auto Model / Hooks) */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      {capabilityItems.map((cap) => (
                        <span
                          key={cap.label}
                          className="inline-flex items-center gap-1 rounded-[7px] border px-2 py-0.5 text-[11px]"
                          style={{
                            backgroundColor: cap.enabled
                              ? 'var(--md-sys-color-surface-container)'
                              : 'transparent',
                            borderColor: 'var(--md-sys-color-outline-variant)',
                            color: cap.enabled
                              ? 'var(--md-sys-color-on-surface)'
                              : 'var(--md-sys-color-on-surface-variant)',
                            opacity: cap.enabled ? 1 : 0.6,
                          }}
                        >
                          {cap.enabled ? (
                            <Check
                              size={11}
                              style={{ color: 'var(--m3-status-done)' }}
                            />
                          ) : (
                            <Minus size={11} />
                          )}
                          <span>{cap.label}</span>
                        </span>
                      ))}

                      {item.requiresHostRestart && installable && (
                        <span
                          className="rounded-[7px] px-2 py-0.5 text-[11px]"
                          style={{
                            backgroundColor:
                              'var(--md-sys-color-surface-container-high)',
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          需重启宿主生效
                        </span>
                      )}

                      {item.requiresUserTrustConfirm && (
                        <span
                          className="inline-flex items-center gap-1 rounded-[7px] px-2 py-0.5 text-[11px] font-medium"
                          style={{
                            backgroundColor:
                              'var(--m3-status-waiting-container)',
                            color: 'var(--m3-status-waiting)',
                          }}
                        >
                          <ShieldAlert size={11} />
                          <span>{item.client === 'codex' ? '需在宿主审阅并信任 Hook' : '需在宿主确认启用'}</span>
                        </span>
                      )}
                    </div>

                    {/* Codex 3-State Honest Session / Hook Trust Telemetry */}
                    {item.client === 'codex' &&
                      item.installStatus !== 'not_installed' && (
                        <div
                          className="flex flex-wrap items-center gap-2 text-[11px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          <span
                            className="rounded-[6px] px-2 py-0.5"
                            style={{
                              backgroundColor:
                                'var(--md-sys-color-surface-container)',
                            }}
                          >
                            当前会话加载：
                            {item.loadedInSession === true
                              ? '已加载'
                              : item.loadedInSession === false
                                ? '待重开会话加载'
                                : '宿主未上报（请重开会话）'}
                          </span>
                          <span
                            className="rounded-[6px] px-2 py-0.5"
                            style={{
                              backgroundColor:
                                'var(--md-sys-color-surface-container)',
                            }}
                          >
                            Hook 信任审阅：
                            {item.hooksTrusted === true
                              ? '已受信任'
                              : item.hooksTrusted === false
                                ? '待用户审阅确认'
                                : '由 Codex 会话内确认'}
                          </span>
                        </div>
                      )}

                    {item.notice && (
                      <div
                        className="text-[12px] leading-relaxed"
                        style={{
                          color:
                            item.supportTier === 'roadmap'
                              ? 'var(--m3-status-waiting)'
                              : 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {item.notice}
                      </div>
                    )}

                    {/* Per-Card Error Alert */}
                    {cardError && (
                      <div
                        className="flex items-start gap-2 rounded-[10px] px-3 py-2 text-[12px]"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-error-container)',
                          color: 'var(--md-sys-color-on-error-container)',
                        }}
                      >
                        <AlertTriangle size={14} className="mt-0.5 shrink-0" />
                        <span className="break-all">{cardError}</span>
                      </div>
                    )}

                    {/* Expandable Target Paths & Post-Install Steps (GPU Accordion) */}
                    {hasDetails && (
                      <div>
                        <button
                          type="button"
                          data-testid={`integration-details-toggle-${item.client}`}
                          onClick={() => toggleExpanded(item.client)}
                          className="inline-flex items-center gap-1 text-[11.5px] font-medium"
                          style={{ color: 'var(--md-sys-color-primary)' }}
                        >
                          {isExpanded ? (
                            <ChevronDown size={13} />
                          ) : (
                            <ChevronRight size={13} />
                          )}
                          <span>
                            {isExpanded
                              ? '收起落盘路径与启用步骤'
                              : '查看落盘路径与启用步骤'}
                          </span>
                        </button>

                        <div
                          className="wb-accordion"
                          data-collapsed={isExpanded ? 'false' : 'true'}
                          style={{
                            transition: reducedMotion ? 'none' : undefined,
                          }}
                        >
                          <div className="wb-accordion-inner">
                            <div
                              className="mt-2 space-y-2 rounded-[12px] border p-3 text-[11.5px]"
                              style={{
                                backgroundColor:
                                  'var(--md-sys-color-surface-container)',
                                borderColor:
                                  'var(--md-sys-color-outline-variant)',
                              }}
                            >
                              {item.targetPaths.length > 0 && (
                                <div className="space-y-1">
                                  <div
                                    className="font-medium"
                                    style={{
                                      color:
                                        'var(--md-sys-color-on-surface-variant)',
                                    }}
                                  >
                                    安装目录：
                                  </div>
                                  {item.targetPaths.map((tp) => {
                                    const pKey = `${item.client}:${tp}`;
                                    return (
                                      <div
                                        key={tp}
                                        className="flex items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5"
                                        style={{
                                          backgroundColor:
                                            'var(--md-sys-color-surface-container-low)',
                                        }}
                                      >
                                        <span className="wb-mono select-all break-all">
                                          {tp}
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() =>
                                            void handleCopyPath(pKey, tp)
                                          }
                                          className="m3-interactive inline-flex shrink-0 items-center gap-1 rounded-[6px] px-2 py-0.5 text-[11px]"
                                          style={{
                                            color:
                                              'var(--md-sys-color-primary)',
                                          }}
                                        >
                                          {copiedPathKey === pKey ? (
                                            <>
                                              <Check size={11} />
                                              <span>已复制</span>
                                            </>
                                          ) : (
                                            <>
                                              <Copy size={11} />
                                              <span>复制</span>
                                            </>
                                          )}
                                        </button>
                                      </div>
                                    );
                                  })}
                                </div>
                              )}

                              {item.postInstallSteps.length > 0 && (
                                <div className="space-y-1">
                                  <div
                                    className="font-medium"
                                    style={{
                                      color:
                                        'var(--md-sys-color-on-surface-variant)',
                                    }}
                                  >
                                    后续步骤：
                                  </div>
                                  <ol
                                    className="list-decimal space-y-1 pl-4"
                                    style={{
                                      color: 'var(--md-sys-color-on-surface)',
                                    }}
                                  >
                                    {item.postInstallSteps.map((step, idx) => (
                                      <li key={idx} className="wb-mono break-all">
                                        {step}
                                      </li>
                                    ))}
                                  </ol>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default IntegrationsSettingsPanel;
