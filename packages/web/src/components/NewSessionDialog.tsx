import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  Loader2,
  SlidersHorizontal,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import {
  resolveSwarmStyle,
  type BoardStartRunRequest,
  type BoardStartRunResponse,
  type OfferedProject,
  type ProviderCapability,
  type RoleProfile,
  type WorkflowPreset,
} from '@whiteboard/protocol';
import { whiteboardApi } from '../api/client';
import {
  CAPABILITY_BETA_TOOLTIP,
  countWorkflowExperts,
  filterRolesForWorkflow,
  getSwarmStyleLabel,
  orderWorkflowPresets,
} from '../api/swarmUi';
import { CapabilityBetaBadge } from './CapabilityBetaBadge';
import { WorkflowPipelinePreview } from './WorkflowPipelinePreview';

function normalizePathKey(p: string): string {
  return p.trim().replace(/[\\/]+$/, '').toLowerCase();
}

export interface NewSessionDialogProps {
  open: boolean;
  initialProjectId?: string;
  offeredProjects: OfferedProject[];
  workflows: WorkflowPreset[];
  roles: RoleProfile[];
  providers: ProviderCapability[];
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  desktopDragOver?: { active: boolean; count: number } | null;
  droppedFolderPath?: { path: string; nonce: number } | null;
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
  desktopDragOver = null,
  droppedFolderPath = null,
  onClose,
  onOpenWorkflowSettings,
  onStartRun,
}: NewSessionDialogProps) {
  const visibleProjects = useMemo(
    () =>
      offeredProjects.filter(
        (p) =>
          !(p as { archived?: boolean }).archived ||
          p.projectId === initialProjectId,
      ),
    [offeredProjects, initialProjectId],
  );

  const orderedWorkflows = useMemo(
    () => orderWorkflowPresets(workflows),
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
  const [pickingFolder, setPickingFolder] = useState(false);
  const [presetId, setPresetId] = useState(defaultPresetId);
  const [workflowExpanded, setWorkflowExpanded] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const wasOpenRef = useRef(false);
  const prevInitialProjectRef = useRef(initialProjectId);
  const lastDroppedFolderNonceRef = useRef<number>(0);
  const submittingRef = useRef(false);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
    };
  }, []);

  const handleDismiss = useCallback(() => {
    if (submittingRef.current) return;
    onClose();
  }, [onClose]);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const initialChanged =
      open && initialProjectId !== prevInitialProjectRef.current;
    wasOpenRef.current = open;
    prevInitialProjectRef.current = initialProjectId;

    if (!justOpened && !initialChanged) return;
    if (submittingRef.current) return;

    if (initialProjectId) {
      setSelectedProject(initialProjectId);
      setUseCustomPath(false);
      setCustomPath('');
    } else if (justOpened) {
      if (visibleProjects[0]) {
        setSelectedProject(visibleProjects[0].projectId);
        setUseCustomPath(false);
        setCustomPath('');
      } else {
        setUseCustomPath(true);
      }
    }
    setErrorMsg(null);
  }, [open, initialProjectId, visibleProjects]);

  useEffect(() => {
    if (!open || useCustomPath || submittingRef.current) return;
    if (
      visibleProjects.length > 0 &&
      !visibleProjects.some((p) => p.projectId === selectedProject)
    ) {
      setSelectedProject(visibleProjects[0].projectId);
    }
  }, [open, useCustomPath, visibleProjects, selectedProject]);

  useEffect(() => {
    if (!open) return;
    if (
      orderedWorkflows[0] &&
      !orderedWorkflows.some((w) => w.presetId === presetId)
    ) {
      setPresetId(defaultPresetId);
    }
  }, [open, orderedWorkflows, presetId, defaultPresetId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submittingRef.current) handleDismiss();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, handleDismiss]);

  const selectedWorkflow = useMemo(
    () =>
      orderedWorkflows.find((w) => w.presetId === presetId) ??
      orderedWorkflows[0] ??
      null,
    [orderedWorkflows, presetId],
  );
  const selectedWorkflowRoles = useMemo(
    () => filterRolesForWorkflow(roles, selectedWorkflow),
    [roles, selectedWorkflow],
  );
  const selectedSwarmStyle = resolveSwarmStyle(selectedWorkflow);

  const activeInitialFolder = useMemo(() => {
    if (useCustomPath && customPath.trim()) return customPath.trim();
    const matched = visibleProjects.find((p) => p.projectId === selectedProject);
    return matched?.workspaceCwd;
  }, [useCustomPath, customPath, visibleProjects, selectedProject]);

  const applyFolderPath = useCallback(
    (folderPath: string) => {
      const normalizedPicked = normalizePathKey(folderPath);
      const existing = visibleProjects.find(
        (p) => normalizePathKey(p.workspaceCwd) === normalizedPicked,
      );
      if (existing) {
        setSelectedProject(existing.projectId);
        setUseCustomPath(false);
        setCustomPath('');
      } else {
        setCustomPath(folderPath);
        setUseCustomPath(true);
      }
      setErrorMsg(null);
    },
    [visibleProjects],
  );

  useEffect(() => {
    if (
      !open ||
      !droppedFolderPath ||
      droppedFolderPath.nonce === lastDroppedFolderNonceRef.current ||
      submittingRef.current
    ) {
      return;
    }
    lastDroppedFolderNonceRef.current = droppedFolderPath.nonce;
    applyFolderPath(droppedFolderPath.path);
  }, [open, droppedFolderPath, applyFolderPath]);

  const handlePickFolder = useCallback(async () => {
    if (submittingRef.current || pickingFolder) return;
    setErrorMsg(null);
    setPickingFolder(true);
    try {
      const res = await whiteboardApi.pickFolder(activeInitialFolder);
      if (unmountedRef.current) return;
      if (!res.path) return;
      applyFolderPath(res.path);
    } catch (err) {
      if (unmountedRef.current) return;
      setUseCustomPath(true);
      setErrorMsg(
        err instanceof Error
          ? err.message
          : '无法打开系统文件夹选择器，请直接输入路径',
      );
    } finally {
      if (!unmountedRef.current) {
        setPickingFolder(false);
      }
    }
  }, [pickingFolder, activeInitialFolder, applyFolderPath]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || pickingFolder) return;
    const projectVal = useCustomPath ? customPath.trim() : selectedProject;
    if (!projectVal) {
      setErrorMsg('请选择项目文件夹');
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onStartRun({
        project: projectVal,
        presetId,
        originSurface: 'hub_sheet',
      });
      if (res.ok && !unmountedRef.current) {
        setSubmitting(false);
        onClose();
      }
    } catch (err) {
      if (!unmountedRef.current) {
        setErrorMsg(err instanceof Error ? err.message : '创建失败');
      }
    } finally {
      submittingRef.current = false;
      if (!unmountedRef.current) {
        setSubmitting(false);
      }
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
            onClick={handleDismiss}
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
            {desktopDragOver?.active && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-2 rounded-[28px] p-6 text-center"
                style={{
                  backgroundColor: 'var(--md-sys-color-primary-container)',
                  color: 'var(--md-sys-color-on-primary-container)',
                  border: '2px dashed var(--md-sys-color-primary)',
                  opacity: 0.96,
                }}
              >
                <Upload size={22} />
                <div className="text-[14.5px] font-medium">
                  松开将拖入的文件夹设为项目目录
                </div>
              </div>
            )}
            <div className="flex items-center justify-between px-6 pt-6 pb-3">
              <h2 className="text-[18px] font-medium">新建会话</h2>
              <button
                type="button"
                disabled={submitting}
                onClick={handleDismiss}
                className="m3-interactive flex h-9 w-9 items-center justify-center rounded-full disabled:opacity-45"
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
              {/* Project selector + Native Folder Picker */}
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span
                    className="text-[12.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    项目
                  </span>
                  <button
                    type="button"
                    data-testid="new-session-pick-folder-btn"
                    disabled={submitting || pickingFolder}
                    onClick={() => void handlePickFolder()}
                    className="m3-interactive inline-flex items-center gap-1 rounded-[12px] px-2 py-0.5 text-[12px] font-medium disabled:opacity-45"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  >
                    {pickingFolder ? (
                      <Loader2 size={12} className="wb-animate-spin" />
                    ) : (
                      <FolderOpen size={12} />
                    )}
                    <span>{pickingFolder ? '正在打开…' : '选择文件夹'}</span>
                  </button>
                </div>

                {visibleProjects.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    {visibleProjects.map((proj) => {
                      const active =
                        !useCustomPath && selectedProject === proj.projectId;
                      return (
                        <button
                          key={proj.projectId}
                          type="button"
                          disabled={submitting}
                          onClick={() => {
                            if (submittingRef.current) return;
                            setSelectedProject(proj.projectId);
                            setUseCustomPath(false);
                            setErrorMsg(null);
                          }}
                          className="m3-interactive inline-flex h-9 items-center gap-1.5 border px-3.5 text-[13px] font-medium disabled:opacity-60"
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
                          title={proj.workspaceCwd}
                        >
                          {active ? <Check size={14} /> : <Folder size={14} />}
                          <span>{proj.name}</span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {useCustomPath && (
                  <div
                    className={`flex items-center gap-2 ${
                      visibleProjects.length > 0 ? 'mt-2.5' : ''
                    }`}
                  >
                    <div
                      className="flex min-w-0 flex-1 items-center gap-2 border px-3 py-2"
                      style={{
                        borderRadius: '12px',
                        backgroundColor: 'var(--md-sys-color-surface-container)',
                        borderColor: 'var(--md-sys-color-primary)',
                      }}
                    >
                      <FolderOpen
                        size={14}
                        className="shrink-0"
                        style={{ color: 'var(--md-sys-color-primary)' }}
                      />
                      <input
                        type="text"
                        data-testid="new-session-custom-path-input"
                        disabled={submitting}
                        value={customPath}
                        onChange={(e) => {
                          if (submittingRef.current) return;
                          setCustomPath(e.target.value);
                          setErrorMsg(null);
                        }}
                        placeholder="点击右侧按钮选择文件夹，或输入目录路径…"
                        className="wb-mono wb-plain-input min-w-0 flex-1 bg-transparent text-[13px] focus:outline-none disabled:opacity-60"
                        style={{
                          color: 'var(--md-sys-color-on-surface)',
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      disabled={submitting || pickingFolder}
                      onClick={() => void handlePickFolder()}
                      className="m3-interactive inline-flex h-[38px] shrink-0 items-center gap-1.5 border px-3 text-[12.5px] font-medium disabled:opacity-50"
                      style={{
                        borderRadius: '12px',
                        backgroundColor: 'var(--md-sys-color-surface-container)',
                        borderColor: 'var(--md-sys-color-outline-variant)',
                        color: 'var(--md-sys-color-on-surface)',
                      }}
                    >
                      <FolderOpen size={13} />
                      <span>浏览</span>
                    </button>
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
                      disabled={submitting}
                      onClick={() => {
                        if (submittingRef.current) return;
                        handleDismiss();
                        onOpenWorkflowSettings();
                      }}
                      className="inline-flex items-center gap-1 text-[12px] font-medium disabled:opacity-45"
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
                    const swarmStyle = resolveSwarmStyle(wf);
                    const isSwarmPreset = swarmStyle !== null;
                    const isCapabilityPreset = swarmStyle === 'capability';
                    const expertCount = isSwarmPreset
                      ? countWorkflowExperts(wf, roles)
                      : 0;
                    const fallbackCoordinator = isCapabilityPreset
                      ? 'neon'
                      : 'tech-lead';
                    return (
                      <button
                        key={wf.presetId}
                        type="button"
                        data-testid={`new-session-preset-${wf.presetId}`}
                        disabled={submitting}
                        title={
                          isCapabilityPreset
                            ? CAPABILITY_BETA_TOOLTIP
                            : wf.description
                        }
                        onClick={() => {
                          if (submittingRef.current) return;
                          setPresetId(wf.presetId);
                        }}
                        className={`m3-interactive border p-3 text-left disabled:opacity-60 ${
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
                            {isCapabilityPreset && (
                              <CapabilityBetaBadge
                                size="xs"
                                testId={`new-session-beta-badge-${wf.presetId}`}
                              />
                            )}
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
                              ? `${getSwarmStyleLabel(swarmStyle)} · ${expertCount} 位专家`
                              : `${wf.stages.length} 阶段`}
                          </span>
                        </div>
                        <div
                          className="mt-1 truncate text-[11px]"
                          style={{ opacity: 0.78 }}
                        >
                          {isCapabilityPreset
                            ? wf.description ||
                              `Beta 测试功能：主导人 @${wf.coordinatorRoleId ?? fallbackCoordinator} 按模型能力与擅长动态派工，成员可直接交接与返工`
                            : isSwarmPreset
                              ? wf.description ||
                                `主导人 @${wf.coordinatorRoleId ?? fallbackCoordinator} 按岗位职责动态拆解任务组、按需并行调度并由主导人裁决`
                              : wf.stages
                                  .map((s) => s.title.replace(/^\d+\.\s*/, ''))
                                  .join(' → ')}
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
                            : selectedSwarmStyle === 'capability'
                              ? `展开查看「${selectedWorkflow.name}」主导人与能力卡池（Beta 测试功能）`
                              : selectedSwarmStyle === 'roles'
                                ? `展开查看「${selectedWorkflow.name}」主导人与岗位专家池`
                                : `展开查看「${selectedWorkflow.name}」各阶段与成员分工`}
                        </span>
                      </span>
                      <span
                        className="wb-tnum flex shrink-0 items-center gap-1.5 text-[11px]"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {selectedSwarmStyle === 'capability' ? (
                          <>
                            <span>能力编排</span>
                            <CapabilityBetaBadge size="xs" />
                          </>
                        ) : selectedSwarmStyle === 'roles' ? (
                          <span>岗位编排</span>
                        ) : (
                          <span>{selectedWorkflow.stages.length} 阶段</span>
                        )}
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
                            roles={selectedWorkflowRoles}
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
              <div className="flex items-center justify-between gap-3 pt-1">
                <span
                  className="text-[12px]"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  进入会话后直接输入需求，标题将自动生成
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={submitting}
                    onClick={handleDismiss}
                    className="m3-interactive h-10 px-4 text-[13.5px] font-medium disabled:opacity-45"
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
                    disabled={submitting || pickingFolder}
                    className="m3-interactive inline-flex h-10 items-center gap-1.5 px-5 text-[13.5px] font-medium disabled:opacity-60"
                    style={{
                      borderRadius: '20px',
                      backgroundColor: 'var(--md-sys-color-primary)',
                      color: 'var(--md-sys-color-on-primary)',
                    }}
                  >
                    {submitting && (
                      <Loader2 size={14} className="wb-animate-spin" />
                    )}
                    <span>创建</span>
                  </button>
                </div>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
