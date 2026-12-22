import { useMemo, useState } from 'react';
import { safeStorage } from '../api/safeStorage';
import { Search, PanelLeftClose } from 'lucide-react';
import { useReducedMotion } from 'motion/react';
import {
  Archive,
  ChevronDown,
  ChevronRight,
  Folder,
  MoreHorizontal,
  PictureInPicture2,
  Pin,
  Plus,
  Settings,
} from 'lucide-react';
import type { OfferedProject, RunSummaryCard } from '@whiteboard/protocol';
import { formatRelativeTime } from '../api/format';
import whiteboardIconUrl from '../assets/whiteboard-icon.png';
import {
  ConfirmDeleteModal,
  RenameModal,
  SidebarContextMenu,
  type ContextMenuTarget,
  type SidebarContextMenuState,
} from './SidebarContextMenu';

export type MainAreaRoute =
  | { kind: 'chat'; runId: string | null }
  | {
      kind: 'settings';
      tab?:
        | 'roles'
        | 'workflows'
        | 'integrations'
        | 'usage'
        | 'appearance'
        | 'debug';
    };

export interface SidebarProps {
  onFind?: () => void;
  onToggleProjects?: () => void;
  route: MainAreaRoute;
  offeredProjects: OfferedProject[];
  runs: RunSummaryCard[];
  pendingDecisionCount: number;
  reducedMotion?: boolean;
  onSelectRun: (runId: string) => void;
  onOpenNewSession: (projectId?: string) => void;
  onEnterHudMode: () => void;
  onOpenSettings: () => void;
  onUpdateRun: (
    runId: string,
    patch: {
      title?: string;
      pinned?: boolean;
      unread?: boolean;
      archived?: boolean;
      status?: 'paused' | 'running';
    },
  ) => Promise<unknown>;
  onDeleteRun: (runId: string) => Promise<unknown>;
  onUpdateWorkspace: (
    projectId: string,
    patch: { name?: string; pinned?: boolean; archived?: boolean },
  ) => Promise<unknown>;
  onDeleteWorkspace: (projectId: string) => Promise<unknown>;
  onCopyText: (label: string, value: string) => void;
}

interface WorkspaceGroup {
  projectId: string;
  name: string;
  workspaceCwd: string;
  pinned: boolean;
  archived: boolean;
  runs: RunSummaryCard[];
  archivedRuns: RunSummaryCard[];
}

export function Sidebar({
  onFind, onToggleProjects,
  route,
  offeredProjects,
  runs,
  pendingDecisionCount,
  reducedMotion = false,
  onSelectRun,
  onOpenNewSession,
  onEnterHudMode,
  onOpenSettings,
  onUpdateRun,
  onDeleteRun,
  onUpdateWorkspace,
  onDeleteWorkspace,
  onCopyText,
}: SidebarProps) {
  const osReducedMotion = useReducedMotion();
  const effectiveReducedMotion = Boolean(reducedMotion || osReducedMotion);

  const [collapsedProjects, setCollapsedProjects] = useState<
    Record<string, boolean>
  >(() => {
    try { return JSON.parse(safeStorage.getItem('whiteboard.project.folders') ?? '{}') ?? {}; }
    catch { return {}; }
  });
  const [archivedDrawerOpen, setArchivedDrawerOpen] = useState(false);
  const [contextMenu, setContextMenu] =
    useState<SidebarContextMenuState | null>(null);
  const [renameTarget, setRenameTarget] = useState<ContextMenuTarget | null>(
    null,
  );
  const [deleteTarget, setDeleteTarget] = useState<ContextMenuTarget | null>(
    null,
  );

  const { activeGroups, archivedWorkspaces, archivedStandaloneRuns } =
    useMemo(() => {
      const map = new Map<string, WorkspaceGroup>();

      for (const proj of offeredProjects) {
        map.set(proj.projectId, {
          projectId: proj.projectId,
          name: proj.name,
          workspaceCwd: proj.workspaceCwd,
          pinned: Boolean(proj.pinned),
          archived: Boolean(proj.archived),
          runs: [],
          archivedRuns: [],
        });
      }

      for (const run of runs) {
        let group = map.get(run.projectId);
        if (!group) {
          group = {
            projectId: run.projectId,
            name: run.projectId,
            workspaceCwd: run.workspaceCwd,
            pinned: false,
            archived: false,
            runs: [],
            archivedRuns: [],
          };
          map.set(run.projectId, group);
        }
        if (run.status === 'archived') {
          group.archivedRuns.push(run);
        } else {
          group.runs.push(run);
        }
      }

      const sortRuns = (list: RunSummaryCard[]) =>
        list.sort((a, b) => {
          const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
          if (pinDiff !== 0) return pinDiff;
          return b.updatedAtMs - a.updatedAtMs;
        });

      const active: WorkspaceGroup[] = [];
      const archivedWs: WorkspaceGroup[] = [];
      const archivedRunsFlat: Array<{ run: RunSummaryCard; projectName: string }> =
        [];

      for (const group of map.values()) {
        sortRuns(group.runs);
        sortRuns(group.archivedRuns);
        if (group.archived) {
          archivedWs.push(group);
        } else {
          active.push(group);
          for (const run of group.archivedRuns) {
            archivedRunsFlat.push({ run, projectName: group.name });
          }
        }
      }

      active.sort((a, b) => {
        const pinDiff = Number(b.pinned) - Number(a.pinned);
        if (pinDiff !== 0) return pinDiff;
        return 0;
      });

      archivedRunsFlat.sort((a, b) => b.run.updatedAtMs - a.run.updatedAtMs);

      return {
        activeGroups: active,
        archivedWorkspaces: archivedWs,
        archivedStandaloneRuns: archivedRunsFlat,
      };
    }, [offeredProjects, runs]);

  const totalArchivedCount =
    archivedWorkspaces.length + archivedStandaloneRuns.length;

  const toggleProject = (projectId: string) => {
    const next = { ...collapsedProjects, [projectId]: !collapsedProjects[projectId] };
    safeStorage.setItem('whiteboard.project.folders', JSON.stringify(next));
    setCollapsedProjects(next);
  };

  const openRunMenu = (
    x: number,
    y: number,
    run: RunSummaryCard,
    projectName: string,
  ) => {
    setContextMenu({
      x,
      y,
      target: {
        kind: 'run',
        runId: run.runId,
        title: run.title,
        projectId: run.projectId,
        projectName,
        pinned: Boolean(run.pinned),
        unread: Boolean(run.unread),
        archived: run.status === 'archived',
        status: run.status,
      },
    });
  };

  const openWorkspaceMenu = (x: number, y: number, group: WorkspaceGroup) => {
    setContextMenu({
      x,
      y,
      target: {
        kind: 'workspace',
        projectId: group.projectId,
        name: group.name,
        workspaceCwd: group.workspaceCwd,
        pinned: group.pinned,
        archived: group.archived,
        runCount: group.runs.length + group.archivedRuns.length,
      },
    });
  };

  const activeRunId = route.kind === 'chat' ? route.runId : null;
  const isSettingsActive = route.kind === 'settings';

  const renderProgressRing = (sizePx: number, label: string) => {
    const strokeW = sizePx <= 12 ? 1.65 : 1.75;
    if (effectiveReducedMotion) {
      return (
        <svg
          width={sizePx}
          height={sizePx}
          viewBox="0 0 14 14"
          className="shrink-0"
          aria-label={label}
        >
          <circle
            cx="7"
            cy="7"
            r="5.2"
            fill="none"
            stroke="var(--md-sys-color-primary)"
            strokeOpacity={0.35}
            strokeWidth={strokeW}
          />
          <circle
            cx="7"
            cy="7"
            r="2.4"
            fill="var(--md-sys-color-primary)"
          />
        </svg>
      );
    }
    return (
      <svg
        width={sizePx}
        height={sizePx}
        viewBox="0 0 14 14"
        className="wb-animate-spin shrink-0"
        style={{ transformOrigin: '50% 50%' }}
        aria-label={label}
      >
        <circle
          cx="7"
          cy="7"
          r="5"
          fill="none"
          stroke="var(--md-sys-color-primary)"
          strokeOpacity={0.22}
          strokeWidth={strokeW}
        />
        <circle
          cx="7"
          cy="7"
          r="5"
          fill="none"
          stroke="var(--md-sys-color-primary)"
          strokeWidth={strokeW}
          strokeLinecap="round"
          strokeDasharray="23.56 7.85"
        />
      </svg>
    );
  };

  const renderSessionRow = (
    run: RunSummaryCard,
    projectName: string,
    isArchivedRow = false,
  ) => {
    const isActive = activeRunId === run.runId;
    const isPinned = Boolean(run.pinned);
    const isUnread = Boolean(run.unread) && !isActive;
    const workingCount = run.workingRoleIds?.length ?? 0;
    const isActuallyWorking = run.status === 'running' && workingCount > 0;
    const isWaitingDecision = run.status === 'waiting_decision';
    const isCompleted = run.status === 'completed';

    const leadingIndicator = isActuallyWorking ? (
      renderProgressRing(14, `${workingCount} 位成员执行中`)
    ) : isWaitingDecision ? (
      <span
        className="inline-flex h-[11px] w-[11px] items-center justify-center rounded-full"
        style={{
          border: '1.5px solid var(--m3-status-waiting)',
        }}
        aria-label="待你拍板"
      >
        <span
          className="h-[5px] w-[5px] rounded-full"
          style={{ backgroundColor: 'var(--m3-status-waiting)' }}
        />
      </span>
    ) : isUnread ? (
      <span
        className="h-[7.5px] w-[7.5px] rounded-full"
        style={{ backgroundColor: 'var(--md-sys-color-primary)' }}
        aria-label="未读"
      />
    ) : isCompleted ? (
      <span
        className="h-[7px] w-[7px] rounded-full"
        style={{ backgroundColor: 'var(--m3-status-done)' }}
        aria-label="已完成"
      />
    ) : (
      <span
        className="h-[7px] w-[7px] rounded-full"
        style={{ backgroundColor: 'var(--md-sys-color-outline)' }}
        aria-hidden="true"
      />
    );

    return (
      <div
        key={run.runId}
        className="group relative flex items-center"
        onContextMenu={(e) => {
          e.preventDefault();
          openRunMenu(e.clientX, e.clientY, run, projectName);
        }}
      >
        <button
          type="button"
          data-testid={`sidebar-session-${run.runId}`}
          aria-current={isActive ? 'page' : undefined}
          onClick={() => onSelectRun(run.runId)}
          title={
            run.swarmStyle === 'capability'
              ? `${run.title} · 能力编排（Beta 测试功能）`
              : run.title
          }
          className="wb-session m3-interactive flex w-full items-center justify-between gap-2 px-3 py-2 pr-8 text-left"
          style={{
            borderRadius: 'var(--wb-nav-radius, 20px)',
            backgroundColor: isActive
              ? 'var(--md-sys-color-secondary-container)'
              : 'transparent',
            color: isActive
              ? 'var(--md-sys-color-on-secondary-container)'
              : 'var(--md-sys-color-on-surface)',
            opacity: isArchivedRow && !isActive ? 0.78 : 1,
          }}
        >
          <span className="flex min-w-0 items-center gap-2">
            <span
              className="flex h-[14px] w-[14px] shrink-0 items-center justify-center"
              data-testid={`sidebar-session-indicator-${run.runId}`}
            >
              {leadingIndicator}
            </span>
            {isPinned && (
              <Pin
                size={11}
                className="shrink-0 opacity-75"
                style={{ color: 'var(--md-sys-color-primary)' }}
                aria-label="已置顶"
              />
            )}
            <span
              className={`truncate text-[13px] ${
                isActive || isUnread ? 'font-semibold' : 'font-normal'
              }`}
            >
              {run.title}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1.5">
            {isWaitingDecision && <span className="text-[11px] font-medium" style={{ color: 'var(--m3-status-waiting)' }}>待确认</span>}
            {isActuallyWorking && workingCount >= 2 ? (
              <span
                className="wb-tnum rounded-[8px] px-1.5 py-0.5 text-[10.5px] font-medium group-hover:opacity-0"
                style={{
                  backgroundColor: isActive
                    ? 'var(--md-sys-color-surface)'
                    : 'var(--md-sys-color-primary-container)',
                  color: isActive
                    ? 'var(--md-sys-color-primary)'
                    : 'var(--md-sys-color-on-primary-container)',
                }}
              >
                {workingCount} 执行
              </span>
            ) : (
              <>
                {isUnread && (
                  <span
                    className="h-1.5 w-1.5 rounded-full group-hover:opacity-0"
                    style={{ backgroundColor: 'var(--md-sys-color-primary)' }}
                    title="未读"
                  />
                )}
                <span
                  className="wb-tnum text-[11px] group-hover:opacity-0"
                  style={{
                    color: isActive
                      ? 'var(--md-sys-color-on-secondary-container)'
                      : 'var(--md-sys-color-on-surface-variant)',
                    opacity: 0.78,
                  }}
                >
                  {formatRelativeTime(run.updatedAtMs)}
                </span>
              </>
            )}
          </span>
        </button>

        <button
          type="button"
          aria-label={`更多操作：${run.title}`}
          data-testid={`sidebar-session-more-${run.runId}`}
          onClick={(e) => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            openRunMenu(rect.right - 8, rect.bottom + 4, run, projectName);
          }}
          className="m3-interactive absolute right-1.5 flex h-6 w-6 items-center justify-center rounded-full opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
          style={{
            color: isActive
              ? 'var(--md-sys-color-on-secondary-container)'
              : 'var(--md-sys-color-on-surface-variant)',
          }}
        >
          <MoreHorizontal size={14} />
        </button>
      </div>
    );
  };

  return (
    <aside
      className="wb-projects flex h-full w-[260px] shrink-0 flex-col select-none border-r"
      style={{
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        borderColor: 'var(--md-sys-color-outline-variant)',
      }}
      aria-label="项目与会话导航"
      data-testid="sidebar"
    >
      {/* Top Header: 白板 + 新建 */}
      <div className="wb-brand-row flex h-14 shrink-0 items-center justify-between px-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <img
            src={whiteboardIconUrl}
            alt="白板"
            width={26}
            height={26}
            className="h-[26px] w-[26px] shrink-0 object-contain"
            draggable={false}
            data-testid="brand-icon"
          />
          <span
            className="text-[15px] font-semibold tracking-tight"
            style={{ color: 'var(--md-sys-color-on-surface)' }}
          >
            <span className="wb-brand-original">白板</span>
            <span className="wb-brand-dialogue">Whiteboard</span>
          </span>
        </div>

        <button
          type="button"
          data-testid="new-session-button"
          onClick={() => onOpenNewSession()}
          className="wb-new m3-interactive inline-flex h-9 items-center gap-1.5 px-3.5 text-[13px] font-medium"
          style={{
            borderRadius: 'var(--wb-nav-radius, 18px)',
            backgroundColor: 'var(--md-sys-color-primary)',
            color: 'var(--md-sys-color-on-primary)',
          }}
        >
          <Plus size={16} strokeWidth={2.2} />
          <span>新建<span className="wb-brand-dialogue">协作</span></span>
        </button>
      </div>

      <div className="wb-find-row mx-3 mb-2 flex items-center gap-2">
        <button onClick={onFind} type="button" className="m3-interactive flex flex-1 items-center gap-2 rounded-2xl px-3 py-2 text-xs"
          style={{ background: 'var(--md-sys-color-surface-container-high)', color: 'var(--md-sys-color-on-surface-variant)' }}>
          <Search size={14} /> 快捷查找 <kbd className="ml-auto">Ctrl K</kbd>
        </button>
        <button type="button" onClick={onToggleProjects} title="收起项目栏" aria-label="收起项目栏"
          className="m3-interactive rounded-full p-2"><PanelLeftClose size={15} /></button>
      </div>
      <nav
        className="flex-1 overflow-y-auto px-3 py-1 space-y-3"
        aria-label="项目列表"
      >
        {activeGroups.map((group) => {
          const isCollapsed = Boolean(collapsedProjects[group.projectId]);
          const folderHasWorking =
            isCollapsed &&
            group.runs.some(
              (r) =>
                r.status === 'running' && (r.workingRoleIds?.length ?? 0) > 0,
            );
          const folderHasWaiting =
            isCollapsed &&
            !folderHasWorking &&
            group.runs.some((r) => r.status === 'waiting_decision');
          return (
            <div key={group.projectId}>
              {/* Project Folder Header */}
              <div
                className="group flex items-center justify-between px-2 py-1"
                data-testid={`sidebar-workspace-${group.projectId}`}
                onContextMenu={(e) => {
                  e.preventDefault();
                  openWorkspaceMenu(e.clientX, e.clientY, group);
                }}
              >
                <button
                  type="button"
                  onClick={() => toggleProject(group.projectId)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  title={group.workspaceCwd}
                >
                  {isCollapsed ? (
                    <ChevronRight size={13} className="shrink-0 opacity-75" />
                  ) : (
                    <ChevronDown size={13} className="shrink-0 opacity-75" />
                  )}
                  <Folder size={13} className="shrink-0 opacity-80" />
                  {group.pinned && (
                    <Pin
                      size={11}
                      className="shrink-0"
                      style={{ color: 'var(--md-sys-color-primary)' }}
                    />
                  )}
                  <span className="truncate">{group.name}</span>
                  {folderHasWorking && (
                    <span
                      className="ml-1 inline-flex shrink-0 items-center"
                      data-testid={`sidebar-workspace-working-${group.projectId}`}
                    >
                      {renderProgressRing(12, `${group.name} 有成员执行中`)}
                    </span>
                  )}
                  {folderHasWaiting && (
                    <span
                      className="ml-1 h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: 'var(--m3-status-waiting)' }}
                      data-testid={`sidebar-workspace-waiting-${group.projectId}`}
                      aria-label={`${group.name} 有待确认决策`}
                    />
                  )}
                </button>

                <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                  <button
                    type="button"
                    title={`在 ${group.name} 新建会话`}
                    onClick={() => onOpenNewSession(group.projectId)}
                    className="m3-interactive flex h-6 w-6 items-center justify-center rounded-full"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    aria-label={`在 ${group.name} 新建`}
                  >
                    <Plus size={13} />
                  </button>
                  <button
                    type="button"
                    title={`工作区菜单：${group.name}`}
                    data-testid={`sidebar-workspace-more-${group.projectId}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      const rect = e.currentTarget.getBoundingClientRect();
                      openWorkspaceMenu(rect.right - 8, rect.bottom + 4, group);
                    }}
                    className="m3-interactive flex h-6 w-6 items-center justify-center rounded-full"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                    aria-label={`工作区操作：${group.name}`}
                  >
                    <MoreHorizontal size={13} />
                  </button>
                </div>
              </div>

              {/* Nested Sessions */}
              {!isCollapsed && (
                <div className="mt-0.5 space-y-0.5">
                  {group.runs.length === 0 ? (
                    <div
                      className="px-7 py-1.5 text-[11.5px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                        opacity: 0.65,
                      }}
                    >
                      暂无会话
                    </div>
                  ) : (
                    group.runs.map((run) => renderSessionRow(run, group.name))
                  )}
                </div>
              )}
            </div>
          );
        })}

        {/* Collapsible Archived Drawer */}
        {totalArchivedCount > 0 && (
          <div
            className="border-t pt-2.5"
            style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
            data-testid="sidebar-archived-section"
          >
            <button
              type="button"
              onClick={() => setArchivedDrawerOpen((v) => !v)}
              className="m3-interactive flex w-full items-center justify-between gap-2 rounded-[12px] px-2 py-1.5 text-left text-[12px] font-medium"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            >
              <span className="flex items-center gap-1.5">
                {archivedDrawerOpen ? (
                  <ChevronDown size={13} />
                ) : (
                  <ChevronRight size={13} />
                )}
                <Archive size={13} className="opacity-80" />
                <span>已归档</span>
              </span>
              <span className="wb-tnum text-[11px] opacity-75">
                {totalArchivedCount}
              </span>
            </button>

            {archivedDrawerOpen && (
              <div className="mt-1 space-y-1">
                {archivedWorkspaces.map((ws) => (
                  <div
                    key={`arch-ws-${ws.projectId}`}
                    className="group flex items-center justify-between rounded-[14px] px-2.5 py-1.5"
                    style={{
                      color: 'var(--md-sys-color-on-surface-variant)',
                      opacity: 0.85,
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      openWorkspaceMenu(e.clientX, e.clientY, ws);
                    }}
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-[12px]">
                      <Folder size={12} className="shrink-0 opacity-75" />
                      <span className="truncate">{ws.name}</span>
                      <span className="wb-tnum shrink-0 text-[10.5px] opacity-70">
                        ({ws.runs.length + ws.archivedRuns.length})
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        const rect = e.currentTarget.getBoundingClientRect();
                        openWorkspaceMenu(rect.right - 8, rect.bottom + 4, ws);
                      }}
                      className="m3-interactive flex h-6 w-6 shrink-0 items-center justify-center rounded-full opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
                      aria-label={`已归档工作区操作：${ws.name}`}
                    >
                      <MoreHorizontal size={13} />
                    </button>
                  </div>
                ))}

                {archivedStandaloneRuns.map(({ run, projectName }) =>
                  renderSessionRow(run, projectName, true),
                )}
              </div>
            )}
          </div>
        )}
      </nav>

      <div
        className="wb-nav-actions grid shrink-0 grid-cols-2 gap-2 border-t p-3"
        style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
      >
        <button
          type="button"
          data-testid="sidebar-hud-button"
          onClick={onEnterHudMode}
          className="m3-interactive relative flex h-10 items-center justify-center gap-2 text-[13px] font-medium"
          style={{
            borderRadius: '20px',
            backgroundColor: 'var(--md-sys-color-surface-container-high)',
            color: 'var(--md-sys-color-on-surface)',
          }}
        >
          <PictureInPicture2 size={15} />
          <span>HUD</span>
          {pendingDecisionCount > 0 && (
            <span
              className="h-2 w-2 rounded-full"
              style={{ backgroundColor: 'var(--m3-status-waiting)' }}
              aria-label={`${pendingDecisionCount} 项待确认`}
            />
          )}
        </button>

        <button
          type="button"
          data-testid="sidebar-settings-button"
          aria-current={isSettingsActive ? 'page' : undefined}
          onClick={onOpenSettings}
          className="m3-interactive flex h-10 items-center justify-center gap-2 text-[13px] font-medium"
          style={{
            borderRadius: '20px',
            backgroundColor: isSettingsActive
              ? 'var(--md-sys-color-secondary-container)'
              : 'var(--md-sys-color-surface-container-high)',
            color: isSettingsActive
              ? 'var(--md-sys-color-on-secondary-container)'
              : 'var(--md-sys-color-on-surface)',
          }}
        >
          <Settings size={15} />
          <span>设置</span>
        </button>
      </div>

      {/* M3 Context Menu (Rename / Pin / Mark Unread / Copy > / Archive / Delete) */}
      <SidebarContextMenu
        menu={contextMenu}
        onClose={() => setContextMenu(null)}
        onRename={(target) => setRenameTarget(target)}
        onTogglePin={(target) => {
          if (target.kind === 'run') {
            void onUpdateRun(target.runId, { pinned: !target.pinned });
          } else {
            void onUpdateWorkspace(target.projectId, { pinned: !target.pinned });
          }
        }}
        onToggleUnread={(runId, nextUnread) => {
          void onUpdateRun(runId, { unread: nextUnread });
        }}
        onToggleRunPause={(runId, nextStatus) => {
          void onUpdateRun(runId, { status: nextStatus });
        }}
        onCopy={onCopyText}
        onToggleArchive={(target) => {
          if (target.kind === 'run') {
            void onUpdateRun(target.runId, { archived: !target.archived });
          } else {
            void onUpdateWorkspace(target.projectId, {
              archived: !target.archived,
            });
          }
        }}
        onDelete={(target) => setDeleteTarget(target)}
        onNewSessionInWorkspace={(projectId) => onOpenNewSession(projectId)}
      />

      {/* Rename Modal */}
      <RenameModal
        open={renameTarget !== null}
        title={renameTarget?.kind === 'workspace' ? '重命名工作区' : '重命名会话'}
        initialValue={
          renameTarget?.kind === 'workspace'
            ? renameTarget.name
            : (renameTarget?.title ?? '')
        }
        placeholder={
          renameTarget?.kind === 'workspace' ? '输入工作区显示名称' : '输入会话标题'
        }
        onCancel={() => setRenameTarget(null)}
        onConfirm={async (nextName) => {
          if (!renameTarget) return;
          if (renameTarget.kind === 'run') {
            await onUpdateRun(renameTarget.runId, { title: nextName });
          } else {
            await onUpdateWorkspace(renameTarget.projectId, { name: nextName });
          }
          setRenameTarget(null);
        }}
      />

      {/* Confirm Delete Modal */}
      <ConfirmDeleteModal
        open={deleteTarget !== null}
        title={
          deleteTarget?.kind === 'workspace'
            ? `删除工作区「${deleteTarget.name}」？`
            : `删除会话「${deleteTarget?.title ?? ''}」？`
        }
        description={
          deleteTarget?.kind === 'workspace'
            ? `将从白板移除该工作区及其 ${deleteTarget.runCount} 个关联会话记录（不会删除你硬盘上的任何项目源码文件）。`
            : '将永久删除该会话及其全部消息与协作记录，操作不可撤销。'
        }
        confirmLabel={deleteTarget?.kind === 'workspace' ? '移除工作区' : '删除会话'}
        onCancel={() => setDeleteTarget(null)}
        onConfirm={async () => {
          if (!deleteTarget) return;
          if (deleteTarget.kind === 'run') {
            await onDeleteRun(deleteTarget.runId);
          } else {
            await onDeleteWorkspace(deleteTarget.projectId);
          }
          setDeleteTarget(null);
        }}
      />
    </aside>
  );
}
