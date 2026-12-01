import { useMemo, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Folder,
  PictureInPicture2,
  Plus,
  Settings,
} from 'lucide-react';
import type { OfferedProject, RunSummaryCard } from '@whiteboard/protocol';
import { formatRelativeTime } from '../api/format';

export type MainAreaRoute =
  | { kind: 'chat'; runId: string | null }
  | { kind: 'settings' };

export interface SidebarProps {
  route: MainAreaRoute;
  offeredProjects: OfferedProject[];
  runs: RunSummaryCard[];
  pendingDecisionCount: number;
  onSelectRun: (runId: string) => void;
  onOpenNewSession: (projectId?: string) => void;
  onEnterHudMode: () => void;
  onOpenSettings: () => void;
}

export function Sidebar({
  route,
  offeredProjects,
  runs,
  pendingDecisionCount,
  onSelectRun,
  onOpenNewSession,
  onEnterHudMode,
  onOpenSettings,
}: SidebarProps) {
  const [collapsedProjects, setCollapsedProjects] = useState<
    Record<string, boolean>
  >({});

  const projectGroups = useMemo(() => {
    const map = new Map<
      string,
      { projectId: string; name: string; runs: RunSummaryCard[] }
    >();

    for (const proj of offeredProjects) {
      map.set(proj.projectId, {
        projectId: proj.projectId,
        name: proj.name,
        runs: [],
      });
    }

    for (const run of runs) {
      let group = map.get(run.projectId);
      if (!group) {
        group = {
          projectId: run.projectId,
          name: run.projectId,
          runs: [],
        };
        map.set(run.projectId, group);
      }
      group.runs.push(run);
    }

    // Sort sessions inside each project by most recently updated
    for (const group of map.values()) {
      group.runs.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
    }

    return Array.from(map.values());
  }, [offeredProjects, runs]);

  const toggleProject = (projectId: string) => {
    setCollapsedProjects((prev) => ({
      ...prev,
      [projectId]: !prev[projectId],
    }));
  };

  const activeRunId = route.kind === 'chat' ? route.runId : null;
  const isSettingsActive = route.kind === 'settings';

  return (
    <aside
      className="flex h-full w-[260px] shrink-0 flex-col select-none border-r"
      style={{
        backgroundColor: 'var(--md-sys-color-surface-container-low)',
        borderColor: 'var(--md-sys-color-outline-variant)',
      }}
      aria-label="项目与会话导航"
      data-testid="sidebar"
    >
      {/* Top Header: 白板 + 新建 */}
      <div className="flex h-14 shrink-0 items-center justify-between px-4">
        <div className="flex items-center gap-2.5 min-w-0">
          <div
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg"
            style={{
              backgroundColor: 'var(--md-sys-color-primary-container)',
              color: 'var(--md-sys-color-on-primary-container)',
            }}
          >
            <svg
              width="15"
              height="15"
              viewBox="0 0 24 24"
              fill="none"
              aria-hidden="true"
            >
              <rect
                x="3"
                y="4"
                width="18"
                height="13"
                rx="2.5"
                stroke="currentColor"
                strokeWidth="2.1"
              />
              <path
                d="M7 9h6M7 12.5h9M9 20h6"
                stroke="currentColor"
                strokeWidth="2.1"
                strokeLinecap="round"
              />
            </svg>
          </div>
          <span
            className="text-[15px] font-semibold tracking-tight"
            style={{ color: 'var(--md-sys-color-on-surface)' }}
          >
            白板
          </span>
        </div>

        <button
          type="button"
          data-testid="new-session-button"
          onClick={() => onOpenNewSession()}
          className="m3-interactive inline-flex h-8 items-center gap-1 px-3 text-[12.5px] font-medium"
          style={{
            borderRadius: '16px',
            backgroundColor: 'var(--md-sys-color-primary-container)',
            color: 'var(--md-sys-color-on-primary-container)',
          }}
        >
          <Plus size={14} strokeWidth={2.2} />
          <span>新建</span>
        </button>
      </div>

      {/* Scrollable Projects -> Nested Sessions */}
      <nav
        className="flex-1 overflow-y-auto px-3 py-1 space-y-3"
        aria-label="项目列表"
      >
        {projectGroups.map((group) => {
          const isCollapsed = Boolean(collapsedProjects[group.projectId]);
          return (
            <div key={group.projectId}>
              {/* Project Folder Header */}
              <div className="group flex items-center justify-between px-2 py-1">
                <button
                  type="button"
                  onClick={() => toggleProject(group.projectId)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left text-[12px] font-medium"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  {isCollapsed ? (
                    <ChevronRight size={13} className="shrink-0 opacity-75" />
                  ) : (
                    <ChevronDown size={13} className="shrink-0 opacity-75" />
                  )}
                  <Folder size={13} className="shrink-0 opacity-80" />
                  <span className="truncate">{group.name}</span>
                </button>

                <button
                  type="button"
                  title={`在 ${group.name} 新建会话`}
                  onClick={() => onOpenNewSession(group.projectId)}
                  className="m3-interactive flex h-6 w-6 shrink-0 items-center justify-center rounded-full opacity-0 transition-opacity group-hover:opacity-100 focus:opacity-100"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  aria-label={`在 ${group.name} 新建`}
                >
                  <Plus size={13} />
                </button>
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
                    group.runs.map((run) => {
                      const isActive = activeRunId === run.runId;
                      const dotColor =
                        run.status === 'waiting_decision'
                          ? 'var(--m3-status-waiting)'
                          : run.status === 'completed'
                            ? 'var(--m3-status-done)'
                            : run.status === 'running'
                              ? 'var(--m3-status-active)'
                              : 'var(--md-sys-color-outline)';

                      return (
                        <button
                          key={run.runId}
                          type="button"
                          data-testid={`sidebar-session-${run.runId}`}
                          onClick={() => onSelectRun(run.runId)}
                          className="m3-interactive flex w-full items-center justify-between gap-2 px-3 py-2 text-left"
                          style={{
                            borderRadius: '20px',
                            backgroundColor: isActive
                              ? 'var(--md-sys-color-secondary-container)'
                              : 'transparent',
                            color: isActive
                              ? 'var(--md-sys-color-on-secondary-container)'
                              : 'var(--md-sys-color-on-surface)',
                          }}
                        >
                          <span className="flex min-w-0 items-center gap-2.5">
                            <span
                              className="h-[7px] w-[7px] shrink-0 rounded-full"
                              style={{ backgroundColor: dotColor }}
                              aria-hidden="true"
                            />
                            <span
                              className={`truncate text-[13px] ${
                                isActive ? 'font-semibold' : 'font-normal'
                              }`}
                            >
                              {run.title}
                            </span>
                          </span>
                          <span
                            className="wb-tnum shrink-0 text-[11px]"
                            style={{
                              color: isActive
                                ? 'var(--md-sys-color-on-secondary-container)'
                                : 'var(--md-sys-color-on-surface-variant)',
                              opacity: 0.78,
                            }}
                          >
                            {formatRelativeTime(run.updatedAtMs)}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      {/* Bottom Bar: ONLY HUD & 设置 */}
      <div
        className="grid shrink-0 grid-cols-2 gap-2 border-t p-3"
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
    </aside>
  );
}
