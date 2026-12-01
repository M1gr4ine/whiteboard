import {
  Activity,
  BarChart3,
  Folder,
  FolderOpen,
  Layers,
  Plus,
  Settings,
  Zap,
} from 'lucide-react';
import type {
  DispatcherSummary,
  OfferedProject,
  ProviderCapability,
  StandaloneSessionInfo,
} from '@whiteboard/protocol';
import type { ConnectionState } from '../api/useWhiteboard';
import { quotaColor } from '../api/format';

export type ActiveNavView =
  | { kind: 'dispatcher' }
  | { kind: 'project'; projectId: string }
  | { kind: 'usage' }
  | { kind: 'sessions' }
  | { kind: 'settings' };

export interface ProjectRailProps {
  activeNav: ActiveNavView;
  onSelectNav: (nav: ActiveNavView) => void;
  onOpenNewRun: (projectId?: string) => void;
  dispatcher: DispatcherSummary | null;
  offeredProjects: OfferedProject[];
  providers: ProviderCapability[];
  standaloneSessions: StandaloneSessionInfo[];
  connectionState: ConnectionState;
  globalRevision?: number;
}

export function ProjectRail({
  activeNav,
  onSelectNav,
  onOpenNewRun,
  dispatcher,
  offeredProjects,
  providers,
  standaloneSessions,
  connectionState,
  globalRevision,
}: ProjectRailProps) {
  const waitingDecisions = dispatcher?.totals.waitingDecisions ?? 0;
  const activeRuns = dispatcher?.totals.activeRuns ?? 0;

  // Merge rollups with offeredProjects so empty projects are still navigable
  const rollupMap = new Map(
    (dispatcher?.projectRollups ?? []).map((r) => [r.projectId, r]),
  );
  const projectList: Array<{
    projectId: string;
    name: string;
    workspaceCwd: string;
    activeRunCount: number;
    waitingDecisionCount: number;
    totalRunCount: number;
  }> = [];

  for (const r of dispatcher?.projectRollups ?? []) {
    projectList.push({
      projectId: r.projectId,
      name: r.name,
      workspaceCwd: r.workspaceCwd,
      activeRunCount: r.activeRunCount,
      waitingDecisionCount: r.waitingDecisionCount,
      totalRunCount: r.totalRunCount,
    });
  }
  for (const offered of offeredProjects) {
    if (!rollupMap.has(offered.projectId)) {
      projectList.push({
        projectId: offered.projectId,
        name: offered.name,
        workspaceCwd: offered.workspaceCwd,
        activeRunCount: 0,
        waitingDecisionCount: 0,
        totalRunCount: 0,
      });
    }
  }

  // Compute lowest provider quota percentage for subtle indicator
  const lowestQuota = providers.reduce<number | null>((min, p) => {
    if (!p.quota) return min;
    return min === null ? p.quota.left : Math.min(min, p.quota.left);
  }, null);

  const connectionDotColor =
    connectionState === 'live'
      ? 'var(--wb-emerald)'
      : connectionState === 'reconnecting' || connectionState === 'connecting'
        ? 'var(--wb-amber)'
        : 'var(--wb-rose)';

  const connectionLabel =
    connectionState === 'live'
      ? 'WAL · SSE 实时'
      : connectionState === 'connecting'
        ? '连接中…'
        : connectionState === 'reconnecting'
          ? '重连中…'
          : '已离线';

  return (
    <aside
      className="flex h-full w-[224px] shrink-0 flex-col select-none border-r"
      style={{
        backgroundColor: 'var(--wb-rail)',
        borderColor: 'var(--wb-border)',
      }}
      aria-label="项目与视图导航"
    >
      {/* Brand mark & live WAL/SSE dot */}
      <div
        className="flex items-center justify-between border-b px-3.5 py-3"
        style={{ borderColor: 'var(--wb-border)' }}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border"
            style={{
              backgroundColor: 'var(--wb-elevated)',
              borderColor: 'var(--wb-border-strong)',
            }}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <rect
                x="2.5"
                y="3.5"
                width="19"
                height="13.5"
                rx="2.5"
                stroke="var(--wb-emerald)"
                strokeWidth="2"
              />
              <path
                d="M6.5 8.5h6M6.5 12.2h9.5M8.5 20.5h7"
                stroke="var(--wb-cobalt)"
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
          </div>
          <div className="min-w-0">
            <div className="flex items-baseline gap-1.5">
              <span
                className="text-[14px] font-semibold tracking-tight"
                style={{ color: 'var(--wb-text)' }}
              >
                白板
              </span>
              <span
                className="text-[11px] font-medium tracking-wide uppercase"
                style={{ color: 'var(--wb-text-muted)' }}
              >
                Whiteboard
              </span>
            </div>
            <div className="mt-0.5 flex items-center gap-1.5 text-[10px]">
              <span className="relative flex h-2 w-2 items-center justify-center">
                {connectionState === 'live' && (
                  <span
                    className="wb-animate-pulse-ring absolute inset-0 rounded-full"
                    style={{ backgroundColor: connectionDotColor }}
                  />
                )}
                <span
                  className="relative h-1.5 w-1.5 rounded-full"
                  style={{ backgroundColor: connectionDotColor }}
                />
              </span>
              <span style={{ color: 'var(--wb-text-muted)' }}>
                {connectionLabel}
              </span>
              {typeof globalRevision === 'number' && globalRevision > 0 && (
                <span
                  className="wb-mono text-[9.5px] opacity-75"
                  style={{ color: 'var(--wb-text-muted)' }}
                >
                  r{globalRevision}
                </span>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Primary Dispatcher pin */}
      <div className="px-2.5 pt-3 pb-2">
        <button
          type="button"
          onClick={() => onSelectNav({ kind: 'dispatcher' })}
          data-testid="nav-dispatcher"
          className="group relative flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-[13px] font-medium transition-colors"
          style={{
            backgroundColor:
              activeNav.kind === 'dispatcher'
                ? 'var(--wb-active)'
                : 'transparent',
            color:
              activeNav.kind === 'dispatcher'
                ? 'var(--wb-text)'
                : 'var(--wb-text-secondary)',
            border:
              activeNav.kind === 'dispatcher'
                ? '1px solid var(--wb-border-strong)'
                : '1px solid transparent',
          }}
        >
          <span className="flex items-center gap-2 min-w-0">
            <Zap
              size={15}
              className="shrink-0"
              style={{
                color:
                  waitingDecisions > 0
                    ? 'var(--wb-amber)'
                    : 'var(--wb-cobalt)',
              }}
            />
            <span className="truncate">全部 · 总调度台</span>
          </span>

          {waitingDecisions > 0 ? (
            <span
              className="wb-tnum shrink-0 rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold"
              style={{
                backgroundColor: 'var(--wb-amber-soft)',
                color: 'var(--wb-amber)',
                border: '1px solid var(--wb-amber-border)',
              }}
            >
              {waitingDecisions} 待拍
            </span>
          ) : (
            <span
              className="wb-tnum shrink-0 text-[11px]"
              style={{ color: 'var(--wb-text-muted)' }}
            >
              {activeRuns}
            </span>
          )}
        </button>
      </div>

      {/* Project Folders */}
      <div className="flex-1 overflow-y-auto px-2.5 py-1.5">
        <div className="mb-1.5 flex items-center justify-between px-2">
          <span
            className="text-[10.5px] font-semibold tracking-wider uppercase"
            style={{ color: 'var(--wb-text-muted)' }}
          >
            项目归类 (Projects)
          </span>
          <button
            type="button"
            onClick={() =>
              onOpenNewRun(
                activeNav.kind === 'project' ? activeNav.projectId : undefined,
              )
            }
            title="新建需求工作流"
            className="flex h-5 w-5 items-center justify-center rounded transition-colors hover:opacity-100"
            style={{
              color: 'var(--wb-text-secondary)',
              backgroundColor: 'var(--wb-hover)',
            }}
          >
            <Plus size={12} />
          </button>
        </div>

        <nav className="space-y-0.5" aria-label="项目列表">
          {projectList.map((proj) => {
            const isActive =
              activeNav.kind === 'project' &&
              activeNav.projectId === proj.projectId;
            return (
              <button
                key={proj.projectId}
                type="button"
                data-testid={`nav-project-${proj.projectId}`}
                onClick={() =>
                  onSelectNav({ kind: 'project', projectId: proj.projectId })
                }
                className="group relative flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors"
                style={{
                  backgroundColor: isActive ? 'var(--wb-active)' : 'transparent',
                  color: isActive
                    ? 'var(--wb-text)'
                    : 'var(--wb-text-secondary)',
                }}
              >
                {isActive && (
                  <span
                    className="absolute left-0 top-1.5 bottom-1.5 w-[2.5px] rounded-r-full"
                    style={{ backgroundColor: 'var(--wb-cobalt)' }}
                  />
                )}
                <span className="flex items-center gap-2 min-w-0">
                  {isActive ? (
                    <FolderOpen
                      size={14}
                      className="shrink-0"
                      style={{ color: 'var(--wb-cobalt)' }}
                    />
                  ) : (
                    <Folder
                      size={14}
                      className="shrink-0"
                      style={{ color: 'var(--wb-text-muted)' }}
                    />
                  )}
                  <span className="truncate font-medium">{proj.name}</span>
                </span>

                <span className="flex items-center gap-1.5 shrink-0">
                  {proj.waitingDecisionCount > 0 && (
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: 'var(--wb-amber)' }}
                      title={`${proj.waitingDecisionCount} 个待拍板`}
                    />
                  )}
                  <span
                    className="wb-tnum rounded px-1.5 py-0.5 text-[10.5px]"
                    style={{
                      backgroundColor:
                        proj.activeRunCount > 0
                          ? 'var(--wb-hover)'
                          : 'transparent',
                      color:
                        proj.activeRunCount > 0
                          ? 'var(--wb-text-secondary)'
                          : 'var(--wb-text-muted)',
                    }}
                  >
                    {proj.activeRunCount > 0
                      ? proj.activeRunCount
                      : proj.totalRunCount}
                  </span>
                </span>
              </button>
            );
          })}
        </nav>

        {/* Quiet Autoloop summary micro-card */}
        <div
          className="mt-5 rounded-lg border px-2.5 py-2"
          style={{
            backgroundColor: 'var(--wb-card-subtle)',
            borderColor: 'var(--wb-border)',
          }}
        >
          <div className="flex items-center justify-between text-[11px]">
            <span
              className="flex items-center gap-1.5 font-medium"
              style={{ color: 'var(--wb-text-secondary)' }}
            >
              <Activity size={12} style={{ color: 'var(--wb-emerald)' }} />
              静默自驱策略
            </span>
            <span
              className="wb-tnum text-[10px] font-medium"
              style={{ color: 'var(--wb-emerald)' }}
            >
              零打扰
            </span>
          </div>
          <p
            className="mt-1 text-[10.5px] leading-relaxed"
            style={{ color: 'var(--wb-text-muted)' }}
          >
            普通本机会话严格隔离；仅显式发起的需求进入看板与群聊。
          </p>
        </div>
      </div>

      {/* Bottom Utility Lenses */}
      <div
        className="border-t px-2.5 py-2.5"
        style={{ borderColor: 'var(--wb-border)' }}
      >
        <div
          className="mb-1 px-2 text-[10px] font-semibold tracking-wider uppercase"
          style={{ color: 'var(--wb-text-muted)' }}
        >
          全局工具视图
        </div>
        <div className="space-y-0.5">
          <button
            type="button"
            data-testid="nav-usage"
            onClick={() => onSelectNav({ kind: 'usage' })}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors"
            style={{
              backgroundColor:
                activeNav.kind === 'usage' ? 'var(--wb-active)' : 'transparent',
              color:
                activeNav.kind === 'usage'
                  ? 'var(--wb-text)'
                  : 'var(--wb-text-secondary)',
            }}
          >
            <span className="flex items-center gap-2">
              <BarChart3 size={14} style={{ color: 'var(--wb-text-muted)' }} />
              <span>配额与用量</span>
            </span>
            {lowestQuota !== null && (
              <span
                className="wb-tnum text-[10.5px] font-medium"
                style={{ color: quotaColor(lowestQuota) }}
              >
                {lowestQuota}%
              </span>
            )}
          </button>

          <button
            type="button"
            data-testid="nav-sessions"
            onClick={() => onSelectNav({ kind: 'sessions' })}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors"
            style={{
              backgroundColor:
                activeNav.kind === 'sessions'
                  ? 'var(--wb-active)'
                  : 'transparent',
              color:
                activeNav.kind === 'sessions'
                  ? 'var(--wb-text)'
                  : 'var(--wb-text-secondary)',
            }}
          >
            <span className="flex items-center gap-2">
              <Layers size={14} style={{ color: 'var(--wb-text-muted)' }} />
              <span>本机全部会话</span>
            </span>
            <span
              className="wb-tnum text-[10.5px]"
              style={{ color: 'var(--wb-text-muted)' }}
            >
              {standaloneSessions.length} 隔离
            </span>
          </button>

          <button
            type="button"
            data-testid="nav-settings"
            onClick={() => onSelectNav({ kind: 'settings' })}
            className="flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-[12.5px] transition-colors"
            style={{
              backgroundColor:
                activeNav.kind === 'settings'
                  ? 'var(--wb-active)'
                  : 'transparent',
              color:
                activeNav.kind === 'settings'
                  ? 'var(--wb-text)'
                  : 'var(--wb-text-secondary)',
            }}
          >
            <span className="flex items-center gap-2">
              <Settings size={14} style={{ color: 'var(--wb-text-muted)' }} />
              <span>岗位与工作流设置</span>
            </span>
            <span
              className="wb-mono rounded border px-1 text-[9.5px]"
              style={{
                borderColor: 'var(--wb-border)',
                color: 'var(--wb-text-muted)',
              }}
            >
              ⌘,
            </span>
          </button>
        </div>
      </div>
    </aside>
  );
}
