import { useEffect, useMemo, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  Loader2,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  BoardStartRunRequest,
  BoardStartRunResponse,
  OfferedProject,
  ProviderCapability,
  RoleProfile,
  WorkflowPreset,
} from '@whiteboard/protocol';
import { WorkflowPipelinePreview } from './WorkflowPipelinePreview';

export interface NewSessionDialogProps {
  open: boolean;
  initialProjectId?: string;
  offeredProjects: OfferedProject[];
  workflows: WorkflowPreset[];
  roles: RoleProfile[];
  providers: ProviderCapability[];
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  onClose: () => void;
  onOpenWorkflowSettings?: () => void;
  onStartRun: (input: BoardStartRunRequest) => Promise<BoardStartRunResponse>;
}

export function NewSessionDialog({
  open,
  initialProjectId,
  offeredProjects,
  workflows,
  roles,
  providers,
  theme,
  reducedMotion,
  onClose,
  onOpenWorkflowSettings,
  onStartRun,
}: NewSessionDialogProps) {
  const visibleProjects = useMemo(
    () =>
      offeredProjects.filter(
        (p) => !(p as { archived?: boolean }).archived || p.projectId === initialProjectId,
      ),
    [offeredProjects, initialProjectId],
  );

  const orderedWorkflows = useMemo(
    () =>
      [...workflows].sort((a, b) => {
        const aSwarm = a.mode === 'swarm' ? 1 : 0;
        const bSwarm = b.mode === 'swarm' ? 1 : 0;
        return bSwarm - aSwarm;
      }),
    [workflows],
  );
  const defaultPresetId =
    orderedWorkflows.find((w) => w.presetId === 'swarm-auto')?.presetId ??
    orderedWorkflows[0]?.presetId ??
    'swarm-auto';

  const [selectedProject, setSelectedProject] = useState(
    initialProjectId ?? visibleProjects[0]?.projectId ?? 'whiteboard',
  );
  const [useCustomPath, setUseCustomPath] = useState(false);
  const [customPath, setCustomPath] = useState('');
  const [presetId, setPresetId] = useState(defaultPresetId);
  const [workflowExpanded, setWorkflowExpanded] = useState(false);
  const [title, setTitle] = useState('');
  const [requirement, setRequirement] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    if (initialProjectId) {
      setSelectedProject(initialProjectId);
      setUseCustomPath(false);
    } else if (visibleProjects[0]) {
      setSelectedProject(visibleProjects[0].projectId);
    } else {
      setUseCustomPath(true);
    }
    if (orderedWorkflows[0] && !orderedWorkflows.some((w) => w.presetId === presetId)) {
      setPresetId(defaultPresetId);
    }
    setErrorMsg(null);
  }, [open, initialProjectId, visibleProjects, orderedWorkflows, presetId, defaultPresetId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const selectedWorkflow = useMemo(
    () => workflows.find((w) => w.presetId === presetId) ?? workflows[0] ?? null,
    [workflows, presetId],
  );

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    const cleanReq = requirement.trim();
    const projectVal = useCustomPath ? customPath.trim() : selectedProject;
    if (!projectVal) {
      setErrorMsg('请选择项目目录');
      return;
    }
    if (!cleanTitle || !cleanReq) {
      setErrorMsg('请填写主题与简报说明');
      return;
    }

    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onStartRun({
        title: cleanTitle,
        requirement: cleanReq,
        project: projectVal,
        presetId,
        originSurface: 'hub_sheet',
      });
      if (res.ok) {
        setTitle('');
        setRequirement('');
        onClose();
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : '创建失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-label="新建会话"
          data-testid="new-session-dialog"
        >
          {/* Opacity-only scrim */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: reducedMotion ? 0 : 0.15 }}
            onClick={onClose}
            className="absolute inset-0 bg-black/45"
          />

          <motion.div
            initial={
              reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.96, y: 8 }
            }
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={
              reducedMotion ? { opacity: 0 } : { opacity: 0, scale: 0.97, y: 6 }
            }
            transition={{
              duration: reducedMotion ? 0 : 0.22,
              ease: [0.2, 0.9, 0.2, 1],
            }}
            className="relative flex max-h-[88vh] w-full max-w-[560px] flex-col overflow-hidden"
            style={{
              borderRadius: '28px',
              backgroundColor: 'var(--md-sys-color-surface-container-high)',
              color: 'var(--md-sys-color-on-surface)',
              boxShadow: 'var(--md-sys-elevation-level3)',
            }}
          >
            {/* Header */}
            <div className="flex items-center justify-between px-6 pt-6 pb-3">
              <h2 className="text-[18px] font-medium">新建会话</h2>
              <button
                type="button"
                onClick={onClose}
                className="m3-interactive flex h-9 w-9 items-center justify-center rounded-full"
                style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                aria-label="关闭"
              >
                <X size={18} />
              </button>
            </div>

            <form
              onSubmit={(e) => void handleSubmit(e)}
              className="flex-1 space-y-5 overflow-y-auto px-6 pb-6"
            >
              {/* Project selector */}
              <div>
                <div className="mb-2 flex items-center justify-between">
                  <span
                    className="text-[12.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    项目
                  </span>
                  {visibleProjects.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setUseCustomPath((v) => !v)}
                      className="text-[12px] font-medium"
                      style={{ color: 'var(--md-sys-color-primary)' }}
                    >
                      {useCustomPath ? '选择已有项目' : '自定义路径'}
                    </button>
                  )}
                </div>

                {useCustomPath ? (
                  <input
                    type="text"
                    value={customPath}
                    onChange={(e) => setCustomPath(e.target.value)}
                    placeholder="E:\whiteboard"
                    className="wb-mono w-full border px-3.5 py-2.5 text-[13px] focus:outline-none"
                    style={{
                      borderRadius: '12px',
                      backgroundColor: 'var(--md-sys-color-surface-container)',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                      color: 'var(--md-sys-color-on-surface)',
                    }}
                  />
                ) : (
                  <div className="flex flex-wrap gap-2">
                    {visibleProjects.map((proj) => {
                      const active = selectedProject === proj.projectId;
                      return (
                        <button
                          key={proj.projectId}
                          type="button"
                          onClick={() => setSelectedProject(proj.projectId)}
                          className="m3-interactive inline-flex h-9 items-center gap-1.5 border px-3.5 text-[13px] font-medium"
                          style={{
                            borderRadius: '18px',
                            backgroundColor: active
                              ? 'var(--md-sys-color-secondary-container)'
                              : 'transparent',
                            borderColor: active
                              ? 'transparent'
                              : 'var(--md-sys-color-outline-variant)',
                            color: active
                              ? 'var(--md-sys-color-on-secondary-container)'
                              : 'var(--md-sys-color-on-surface)',
                          }}
                        >
                          {active ? <Check size={14} /> : <Folder size={14} />}
                          <span>{proj.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Workflow preset + Expandable pipeline preview */}
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span
                    className="text-[12.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    协作流程
                  </span>
                  {onOpenWorkflowSettings && (
                    <button
                      type="button"
                      onClick={() => {
                        onClose();
                        onOpenWorkflowSettings();
                      }}
                      className="inline-flex items-center gap-1 text-[12px] font-medium"
                      style={{ color: 'var(--md-sys-color-primary)' }}
                    >
                      <SlidersHorizontal size={12} />
                      <span>在设置中调整</span>
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-2">
                  {orderedWorkflows.map((wf) => {
                    const active = wf.presetId === presetId;
                    const isSwarmPreset = wf.mode === 'swarm';
                    const enabledRoleCount = roles.filter((r) => r.enabled).length;
                    return (
                      <button
                        key={wf.presetId}
                        type="button"
                        onClick={() => setPresetId(wf.presetId)}
                        className={`m3-interactive border p-3 text-left ${
                          isSwarmPreset ? 'col-span-2' : ''
                        }`}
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
                        <div className="flex items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-1.5 truncate text-[12.5px] font-medium">
                            {isSwarmPreset && (
                              <Sparkles
                                size={13}
                                className="shrink-0"
                                style={{ color: 'var(--md-sys-color-primary)' }}
                              />
                            )}
                            <span className="truncate">{wf.name}</span>
                          </span>
                          <span
                            className="wb-tnum shrink-0 px-1.5 py-0.5 text-[10.5px]"
                            style={{
                              borderRadius: '6px',
                              backgroundColor: isSwarmPreset
                                ? 'var(--md-sys-color-primary-container)'
                                : 'transparent',
                              color: isSwarmPreset
                                ? 'var(--md-sys-color-on-primary-container)'
                                : undefined,
                              opacity: isSwarmPreset ? 1 : 0.72,
                            }}
                          >
                            {isSwarmPreset
                              ? `智能编排 · ${wf.includeAllEnabledRoles ? enabledRoleCount : wf.stages[0]?.roleIds.length ?? 0} 位专家`
                              : `${wf.stages.length} 阶段`}
                          </span>
                        </div>
                        <div
                          className="mt-1 truncate text-[11px]"
                          style={{ opacity: 0.78 }}
                        >
                          {isSwarmPreset
                            ? `主导人 @${wf.coordinatorRoleId ?? 'tech-lead'} 按角色擅长动态拆解任务组、按需并行调度并实时展示流转`
                            : wf.stages.map((s) => s.title.replace(/^\d+\.\s*/, '')).join(' → ')}
                        </div>
                      </button>
                    );
                  })}
                </div>

                {selectedWorkflow && (
                  <div
                    className="mt-2.5 overflow-hidden border"
                    style={{
                      borderRadius: '16px',
                      backgroundColor: 'var(--md-sys-color-surface-container)',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                    }}
                  >
                    <button
                      type="button"
                      data-testid="new-session-workflow-toggle"
                      aria-expanded={workflowExpanded}
                      onClick={() => setWorkflowExpanded((v) => !v)}
                      className="m3-interactive flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left text-[12px] font-medium"
                      style={{ color: 'var(--md-sys-color-on-surface)' }}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        {workflowExpanded ? (
                          <ChevronDown size={14} className="shrink-0" />
                        ) : (
                          <ChevronRight size={14} className="shrink-0" />
                        )}
                        <span className="truncate">
                          {workflowExpanded
                            ? `收起「${selectedWorkflow.name}」编排详情`
                            : selectedWorkflow.mode === 'swarm'
                              ? `展开查看「${selectedWorkflow.name}」主导人与专家池`
                              : `展开查看「${selectedWorkflow.name}」各阶段与成员分工`}
                        </span>
                      </span>
                      <span
                        className="wb-tnum shrink-0 text-[11px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {selectedWorkflow.mode === 'swarm'
                          ? 'Swarm 模式'
                          : `${selectedWorkflow.stages.length} 阶段`}
                      </span>
                    </button>

                    <div
                      className="wb-accordion"
                      data-collapsed={workflowExpanded ? 'false' : 'true'}
                    >
                      <div className="wb-accordion-inner">
                        <div
                          className="border-t px-3.5 py-3"
                          style={{
                            borderColor: 'var(--md-sys-color-outline-variant)',
                          }}
                        >
                          <WorkflowPipelinePreview
                            workflow={selectedWorkflow}
                            roles={roles}
                            providers={providers}
                            theme={theme}
                            compact
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Title & Description */}
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span
                    className="text-[12.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    需求内容
                  </span>
                </div>

                <input
                  type="text"
                  data-testid="new-session-title-input"
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="会话标题"
                  className="w-full border px-3.5 py-2.5 text-[14px] focus:outline-none"
                  style={{
                    borderRadius: '12px',
                    backgroundColor: 'var(--md-sys-color-surface-container)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                />

                <textarea
                  rows={4}
                  data-testid="new-session-requirement-input"
                  value={requirement}
                  onChange={(e) => setRequirement(e.target.value)}
                  placeholder="简述目标与约束…"
                  className="mt-2.5 w-full resize-none border px-3.5 py-2.5 text-[13.5px] leading-relaxed focus:outline-none"
                  style={{
                    borderRadius: '12px',
                    backgroundColor: 'var(--md-sys-color-surface-container)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                />
              </div>

              {errorMsg && (
                <div
                  className="px-3.5 py-2.5 text-[12.5px]"
                  style={{
                    borderRadius: '12px',
                    backgroundColor: 'var(--md-sys-color-error-container)',
                    color: 'var(--md-sys-color-on-error-container)',
                  }}
                >
                  {errorMsg}
                </div>
              )}

              {/* Footer Actions */}
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  onClick={onClose}
                  className="m3-interactive h-10 px-4 text-[13.5px] font-medium"
                  style={{
                    borderRadius: '20px',
                    color: 'var(--md-sys-color-primary)',
                  }}
                >
                  取消
                </button>
                <button
                  type="submit"
                  data-testid="new-session-submit"
                  disabled={submitting}
                  className="m3-interactive inline-flex h-10 items-center gap-1.5 px-5 text-[13.5px] font-medium disabled:opacity-60"
                  style={{
                    borderRadius: '20px',
                    backgroundColor: 'var(--md-sys-color-primary)',
                    color: 'var(--md-sys-color-on-primary)',
                  }}
                >
                  {submitting && <Loader2 size={14} className="wb-animate-spin" />}
                  <span>创建</span>
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
