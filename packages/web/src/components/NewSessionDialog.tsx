import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  ChevronDown,
  ChevronRight,
  Code2,
  FileText,
  Folder,
  Loader2,
  Paperclip,
  SlidersHorizontal,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import type {
  BoardAttachment,
  BoardStartRunRequest,
  BoardStartRunResponse,
  OfferedProject,
  ProviderCapability,
  RoleProfile,
  WorkflowPreset,
} from '@whiteboard/protocol';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_POST,
  whiteboardApi,
} from '../api/client';
import { formatByteSize, makeCallId } from '../api/format';
import { WorkflowPipelinePreview } from './WorkflowPipelinePreview';

const LONG_PASTE_CHAR_THRESHOLD = 1500;
const LONG_PASTE_LINE_THRESHOLD = 30;

interface DialogDraftAttachment {
  localId: string;
  projectId: string;
  workspaceKey: string;
  status: 'uploading' | 'ready';
  kind: 'image' | 'file' | 'snippet';
  label: string;
  sizeBytes?: number;
  previewUrl?: string;
  attachment?: BoardAttachment;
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
        (p) =>
          !(p as { archived?: boolean }).archived ||
          p.projectId === initialProjectId,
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
  const [draftAttachments, setDraftAttachments] = useState<
    DialogDraftAttachment[]
  >([]);
  const [isDragOver, setIsDragOver] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const wasOpenRef = useRef(false);
  const prevInitialProjectRef = useRef(initialProjectId);
  const submittingRef = useRef(false);
  const closedDuringSubmitRef = useRef(false);
  const unmountedRef = useRef(false);
  const workspaceEpochRef = useRef(0);
  const objectUrlsRef = useRef<Set<string>>(new Set());
  const activeLocalIdsRef = useRef<Set<string>>(new Set());
  const cancelledLocalIdsRef = useRef<Set<string>>(new Set());
  const deletedServerKeysRef = useRef<Set<string>>(new Set());
  const draftAttachmentsRef = useRef<DialogDraftAttachment[]>([]);
  draftAttachmentsRef.current = draftAttachments;

  const deleteServerAttachmentOnce = useCallback(
    (projectId: string | undefined, attId: string | undefined) => {
      if (!projectId || !attId) return;
      const key = `${projectId}:${attId}`;
      if (deletedServerKeysRef.current.has(key)) return;
      deletedServerKeysRef.current.add(key);
      void whiteboardApi
        .deleteWorkspaceAttachment(projectId, attId)
        .catch(() => {});
    },
    [],
  );

  const releaseDraftItem = useCallback(
    (item: DialogDraftAttachment) => {
      if (item.previewUrl) {
        URL.revokeObjectURL(item.previewUrl);
        objectUrlsRef.current.delete(item.previewUrl);
      }
      deleteServerAttachmentOnce(item.projectId, item.attachment?.id);
    },
    [deleteServerAttachmentOnce],
  );

  const cleanupUnclaimedDrafts = useCallback(
    (items: DialogDraftAttachment[]) => {
      for (const id of activeLocalIdsRef.current) {
        cancelledLocalIdsRef.current.add(id);
      }
      activeLocalIdsRef.current.clear();
      for (const item of items) {
        cancelledLocalIdsRef.current.add(item.localId);
        releaseDraftItem(item);
      }
    },
    [releaseDraftItem],
  );

  const invalidateWorkspaceDrafts = useCallback(() => {
    if (submittingRef.current) return;
    workspaceEpochRef.current += 1;
    if (
      draftAttachmentsRef.current.length > 0 ||
      activeLocalIdsRef.current.size > 0
    ) {
      cleanupUnclaimedDrafts(draftAttachmentsRef.current);
      draftAttachmentsRef.current = [];
      setDraftAttachments([]);
    }
  }, [cleanupUnclaimedDrafts]);

  useEffect(() => {
    unmountedRef.current = false;
    const urls = objectUrlsRef.current;
    return () => {
      unmountedRef.current = true;
      workspaceEpochRef.current += 1;
      if (submittingRef.current) {
        closedDuringSubmitRef.current = true;
        return;
      }
      cleanupUnclaimedDrafts(draftAttachmentsRef.current);
      draftAttachmentsRef.current = [];
      urls.forEach((u) => URL.revokeObjectURL(u));
      urls.clear();
    };
  }, [cleanupUnclaimedDrafts]);

  useEffect(() => {
    if (open) {
      closedDuringSubmitRef.current = false;
      return;
    }
    if (submittingRef.current) {
      closedDuringSubmitRef.current = true;
      return;
    }
    invalidateWorkspaceDrafts();
  }, [open, invalidateWorkspaceDrafts]);

  const handleDismiss = useCallback(() => {
    if (submittingRef.current) return;
    invalidateWorkspaceDrafts();
    setIsDragOver(false);
    onClose();
  }, [invalidateWorkspaceDrafts, onClose]);

  useEffect(() => {
    const justOpened = open && !wasOpenRef.current;
    const initialChanged =
      open && initialProjectId !== prevInitialProjectRef.current;
    wasOpenRef.current = open;
    prevInitialProjectRef.current = initialProjectId;

    if (!justOpened && !initialChanged) return;
    if (submittingRef.current) return;

    if (initialProjectId) {
      if (
        (!justOpened && initialProjectId !== selectedProject) ||
        useCustomPath
      ) {
        invalidateWorkspaceDrafts();
      }
      setSelectedProject(initialProjectId);
      setUseCustomPath(false);
    } else if (justOpened) {
      if (visibleProjects[0]) {
        setSelectedProject(visibleProjects[0].projectId);
        setUseCustomPath(false);
      } else {
        setUseCustomPath(true);
      }
    }
    setErrorMsg(null);
  }, [
    open,
    initialProjectId,
    visibleProjects,
    selectedProject,
    useCustomPath,
    invalidateWorkspaceDrafts,
  ]);

  useEffect(() => {
    if (!open || useCustomPath || submittingRef.current) return;
    if (
      visibleProjects.length > 0 &&
      !visibleProjects.some((p) => p.projectId === selectedProject)
    ) {
      invalidateWorkspaceDrafts();
      setSelectedProject(visibleProjects[0].projectId);
    }
  }, [
    open,
    useCustomPath,
    visibleProjects,
    selectedProject,
    invalidateWorkspaceDrafts,
  ]);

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

  const resolveUploadProjectId = useCallback(async (): Promise<string> => {
    if (!useCustomPath) {
      if (!selectedProject) throw new Error('请先选择项目');
      return selectedProject;
    }
    const trimmed = customPath.trim();
    if (!trimmed) {
      throw new Error('请先填写项目目录路径，再上传附件');
    }
    const existing = offeredProjects.find(
      (p) =>
        p.workspaceCwd.toLowerCase() === trimmed.toLowerCase() && !p.archived,
    );
    if (existing) return existing.projectId;
    const created = await whiteboardApi.createWorkspace({
      workspaceCwd: trimmed,
    });
    return created.workspace.projectId;
  }, [useCustomPath, selectedProject, customPath, offeredProjects]);

  const currentWorkspaceKey = useMemo(
    () =>
      useCustomPath
        ? `path:${customPath.trim().toLowerCase()}`
        : `proj:${selectedProject}`,
    [useCustomPath, customPath, selectedProject],
  );
  const currentWorkspaceKeyRef = useRef(currentWorkspaceKey);
  currentWorkspaceKeyRef.current = currentWorkspaceKey;

  const removeDraftAttachment = useCallback(
    (localId: string) => {
      if (submittingRef.current) return;
      cancelledLocalIdsRef.current.add(localId);
      activeLocalIdsRef.current.delete(localId);
      const currentTarget = draftAttachmentsRef.current.find(
        (item) => item.localId === localId,
      );
      if (currentTarget) {
        releaseDraftItem(currentTarget);
      }
      setDraftAttachments((prev) => {
        const target = prev.find((item) => item.localId === localId);
        if (target) {
          releaseDraftItem(target);
        }
        const next = prev.filter((item) => item.localId !== localId);
        draftAttachmentsRef.current = next;
        return next;
      });
    },
    [releaseDraftItem],
  );

  const uploadFiles = useCallback(
    async (incoming: File[]) => {
      if (incoming.length === 0 || !openRef.current || submittingRef.current) {
        return;
      }
      const startEpoch = workspaceEpochRef.current;
      const startWorkspaceKey = currentWorkspaceKeyRef.current;
      setErrorMsg(null);

      const remaining =
        MAX_ATTACHMENTS_PER_POST - draftAttachmentsRef.current.length;
      if (remaining <= 0) {
        setErrorMsg(`最多可添加 ${MAX_ATTACHMENTS_PER_POST} 个附件`);
        return;
      }

      let projectId: string;
      try {
        projectId = await resolveUploadProjectId();
      } catch (err) {
        if (openRef.current && workspaceEpochRef.current === startEpoch) {
          setErrorMsg(err instanceof Error ? err.message : '无法解析工作区');
        }
        return;
      }
      if (
        !openRef.current ||
        submittingRef.current ||
        workspaceEpochRef.current !== startEpoch ||
        currentWorkspaceKeyRef.current !== startWorkspaceKey
      ) {
        return;
      }

      for (const file of incoming.slice(0, remaining)) {
        if (
          !openRef.current ||
          submittingRef.current ||
          workspaceEpochRef.current !== startEpoch ||
          currentWorkspaceKeyRef.current !== startWorkspaceKey
        ) {
          break;
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          setErrorMsg(`「${file.name}」超过 10 MB 大小限制`);
          continue;
        }
        const isImg = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type);
        const previewUrl = isImg ? URL.createObjectURL(file) : undefined;
        if (previewUrl) objectUrlsRef.current.add(previewUrl);
        const localId = makeCallId('ns_att');
        const label =
          file.name?.trim() ||
          `paste-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;

        activeLocalIdsRef.current.add(localId);
        setDraftAttachments((prev) => {
          const next: DialogDraftAttachment[] = [
            ...prev,
            {
              localId,
              projectId,
              workspaceKey: startWorkspaceKey,
              status: 'uploading',
              kind: isImg ? 'image' : 'file',
              label,
              sizeBytes: file.size,
              previewUrl,
            },
          ];
          draftAttachmentsRef.current = next;
          return next;
        });

        try {
          const res = await whiteboardApi.uploadWorkspaceAttachment(
            projectId,
            file,
            label,
          );
          const abortedByScope =
            !openRef.current ||
            submittingRef.current ||
            workspaceEpochRef.current !== startEpoch ||
            currentWorkspaceKeyRef.current !== startWorkspaceKey;
          if (
            abortedByScope ||
            cancelledLocalIdsRef.current.has(localId) ||
            !activeLocalIdsRef.current.has(localId)
          ) {
            cancelledLocalIdsRef.current.delete(localId);
            activeLocalIdsRef.current.delete(localId);
            if (previewUrl) {
              URL.revokeObjectURL(previewUrl);
              objectUrlsRef.current.delete(previewUrl);
            }
            deleteServerAttachmentOnce(projectId, res.attachment.id);
            setDraftAttachments((prev) => {
              const next = prev.filter((item) => item.localId !== localId);
              draftAttachmentsRef.current = next;
              return next;
            });
            if (abortedByScope) break;
            continue;
          }
          setDraftAttachments((prev) => {
            const next: DialogDraftAttachment[] = prev.map((item) =>
              item.localId === localId
                ? {
                    ...item,
                    status: 'ready',
                    kind:
                      res.attachment.kind === 'image' ? 'image' : 'file',
                    label: res.attachment.label,
                    sizeBytes: res.attachment.sizeBytes,
                    attachment: res.attachment,
                  }
                : item,
            );
            draftAttachmentsRef.current = next;
            return next;
          });
        } catch (err) {
          cancelledLocalIdsRef.current.delete(localId);
          activeLocalIdsRef.current.delete(localId);
          if (previewUrl) {
            URL.revokeObjectURL(previewUrl);
            objectUrlsRef.current.delete(previewUrl);
          }
          setDraftAttachments((prev) => {
            const next = prev.filter((item) => item.localId !== localId);
            draftAttachmentsRef.current = next;
            return next;
          });
          if (openRef.current && workspaceEpochRef.current === startEpoch) {
            setErrorMsg(err instanceof Error ? err.message : '附件上传失败');
          } else {
            break;
          }
        }
      }
    },
    [deleteServerAttachmentOnce, resolveUploadProjectId],
  );

  const foldSnippet = useCallback(
    async (pasted: string) => {
      if (!openRef.current || submittingRef.current) return;
      const startEpoch = workspaceEpochRef.current;
      const startWorkspaceKey = currentWorkspaceKeyRef.current;
      if (draftAttachmentsRef.current.length >= MAX_ATTACHMENTS_PER_POST) {
        setErrorMsg(`最多可添加 ${MAX_ATTACHMENTS_PER_POST} 个附件`);
        return;
      }
      const bytes = new TextEncoder().encode(pasted);
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        setErrorMsg('粘贴内容超过 10 MB 上限');
        return;
      }

      let projectId: string;
      try {
        projectId = await resolveUploadProjectId();
      } catch (err) {
        if (openRef.current && workspaceEpochRef.current === startEpoch) {
          setErrorMsg(err instanceof Error ? err.message : '无法解析工作区');
        }
        return;
      }
      if (
        !openRef.current ||
        submittingRef.current ||
        workspaceEpochRef.current !== startEpoch ||
        currentWorkspaceKeyRef.current !== startWorkspaceKey
      ) {
        return;
      }

      setErrorMsg(null);
      const lineCount = pasted.split(/\r?\n/).length;
      const label = `粘贴片段 (${lineCount} 行 · ${formatByteSize(bytes.byteLength)})`;
      const localId = makeCallId('ns_snip');

      activeLocalIdsRef.current.add(localId);
      setDraftAttachments((prev) => {
        const next: DialogDraftAttachment[] = [
          ...prev,
          {
            localId,
            projectId,
            workspaceKey: startWorkspaceKey,
            status: 'uploading',
            kind: 'snippet',
            label,
            sizeBytes: bytes.byteLength,
          },
        ];
        draftAttachmentsRef.current = next;
        return next;
      });

      try {
        const uploaded = await whiteboardApi.uploadSnippetAttachment(
          { projectId },
          pasted,
          label,
        );
        if (
          !openRef.current ||
          submittingRef.current ||
          workspaceEpochRef.current !== startEpoch ||
          currentWorkspaceKeyRef.current !== startWorkspaceKey ||
          cancelledLocalIdsRef.current.has(localId) ||
          !activeLocalIdsRef.current.has(localId)
        ) {
          cancelledLocalIdsRef.current.delete(localId);
          activeLocalIdsRef.current.delete(localId);
          deleteServerAttachmentOnce(projectId, uploaded.id);
          setDraftAttachments((prev) => {
            const next = prev.filter((item) => item.localId !== localId);
            draftAttachmentsRef.current = next;
            return next;
          });
          return;
        }
        setDraftAttachments((prev) => {
          const next: DialogDraftAttachment[] = prev.map((item) =>
            item.localId === localId
              ? { ...item, status: 'ready', attachment: uploaded }
              : item,
          );
          draftAttachmentsRef.current = next;
          return next;
        });
      } catch (err) {
        cancelledLocalIdsRef.current.delete(localId);
        activeLocalIdsRef.current.delete(localId);
        setDraftAttachments((prev) => {
          const next = prev.filter((item) => item.localId !== localId);
          draftAttachmentsRef.current = next;
          return next;
        });
        if (openRef.current && workspaceEpochRef.current === startEpoch) {
          setErrorMsg(err instanceof Error ? err.message : '粘贴片段保存失败');
        }
      }
    },
    [deleteServerAttachmentOnce, resolveUploadProjectId],
  );

  const selectedWorkflow = useMemo(
    () => workflows.find((w) => w.presetId === presetId) ?? workflows[0] ?? null,
    [workflows, presetId],
  );

  const readyAttachments = useMemo(
    () =>
      draftAttachments
        .filter(
          (
            item,
          ): item is DialogDraftAttachment & { attachment: BoardAttachment } =>
            item.status === 'ready' &&
            Boolean(item.attachment) &&
            item.workspaceKey === currentWorkspaceKey &&
            (useCustomPath || item.projectId === selectedProject),
        )
        .map((item) => item.attachment),
    [draftAttachments, currentWorkspaceKey, useCustomPath, selectedProject],
  );
  const isUploading = draftAttachments.some((d) => d.status === 'uploading');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || isUploading) return;
    const cleanTitle = title.trim();
    const cleanReq = requirement.trim();
    const projectVal = useCustomPath ? customPath.trim() : selectedProject;
    if (!projectVal) {
      setErrorMsg('请选择项目目录');
      return;
    }
    if (!cleanTitle || (!cleanReq && readyAttachments.length === 0)) {
      setErrorMsg('请填写主题与简报说明（或附上参考文件）');
      return;
    }

    const claimingSnapshot = [...draftAttachmentsRef.current];
    submittingRef.current = true;
    closedDuringSubmitRef.current = false;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const res = await onStartRun({
        title: cleanTitle,
        requirement: cleanReq,
        project: projectVal,
        presetId,
        originSurface: 'hub_sheet',
        ...(readyAttachments.length > 0
          ? { attachments: readyAttachments }
          : {}),
      });
      if (res.ok) {
        submittingRef.current = false;
        closedDuringSubmitRef.current = false;
        activeLocalIdsRef.current.clear();
        cancelledLocalIdsRef.current.clear();
        draftAttachmentsRef.current = [];
        objectUrlsRef.current.forEach((u) => URL.revokeObjectURL(u));
        objectUrlsRef.current.clear();
        if (!unmountedRef.current) {
          setDraftAttachments([]);
          setTitle('');
          setRequirement('');
          setSubmitting(false);
          onClose();
        }
        return;
      }
      submittingRef.current = false;
      if (
        closedDuringSubmitRef.current ||
        unmountedRef.current ||
        !openRef.current
      ) {
        cleanupUnclaimedDrafts(claimingSnapshot);
        draftAttachmentsRef.current = [];
        if (!unmountedRef.current) {
          setDraftAttachments([]);
        }
      }
    } catch (err) {
      submittingRef.current = false;
      if (
        closedDuringSubmitRef.current ||
        unmountedRef.current ||
        !openRef.current
      ) {
        cleanupUnclaimedDrafts(claimingSnapshot);
        draftAttachmentsRef.current = [];
        if (!unmountedRef.current) {
          setDraftAttachments([]);
        }
      } else {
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
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => {
                const picked = e.target.files ? Array.from(e.target.files) : [];
                if (picked.length > 0) void uploadFiles(picked);
                e.target.value = '';
              }}
            />

            {/* Header */}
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
                      disabled={submitting}
                      onClick={() => {
                        if (submittingRef.current) return;
                        invalidateWorkspaceDrafts();
                        setUseCustomPath((v) => !v);
                      }}
                      className="text-[12px] font-medium disabled:opacity-45"
                      style={{ color: 'var(--md-sys-color-primary)' }}
                    >
                      {useCustomPath ? '选择已有项目' : '自定义路径'}
                    </button>
                  )}
                </div>

                {useCustomPath ? (
                  <input
                    type="text"
                    disabled={submitting}
                    value={customPath}
                    onChange={(e) => {
                      if (submittingRef.current) return;
                      const nextPath = e.target.value;
                      if (
                        nextPath.trim().toLowerCase() !==
                        customPath.trim().toLowerCase()
                      ) {
                        invalidateWorkspaceDrafts();
                      }
                      setCustomPath(nextPath);
                    }}
                    placeholder="E:\whiteboard"
                    className="wb-mono w-full border px-3.5 py-2.5 text-[13px] focus:outline-none disabled:opacity-60"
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
                          disabled={submitting}
                          onClick={() => {
                            if (submittingRef.current) return;
                            if (proj.projectId !== selectedProject) {
                              invalidateWorkspaceDrafts();
                            }
                            setSelectedProject(proj.projectId);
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
                    const isSwarmPreset = wf.mode === 'swarm';
                    const enabledRoleCount = roles.filter((r) => r.enabled).length;
                    return (
                      <button
                        key={wf.presetId}
                        type="button"
                        disabled={submitting}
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

              {/* Title, Description & Lightweight Attachment Tray */}
              <div
                onDragEnter={(e) => {
                  if (!Array.from(e.dataTransfer.types).includes('Files')) return;
                  e.preventDefault();
                  dragDepthRef.current += 1;
                  setIsDragOver(true);
                }}
                onDragOver={(e) => {
                  if (!Array.from(e.dataTransfer.types).includes('Files')) return;
                  e.preventDefault();
                }}
                onDragLeave={(e) => {
                  if (!Array.from(e.dataTransfer.types).includes('Files')) return;
                  e.preventDefault();
                  dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                  if (dragDepthRef.current === 0) setIsDragOver(false);
                }}
                onDrop={(e) => {
                  if (!Array.from(e.dataTransfer.types).includes('Files')) return;
                  e.preventDefault();
                  dragDepthRef.current = 0;
                  setIsDragOver(false);
                  const dropped = Array.from(e.dataTransfer.files);
                  if (dropped.length > 0) void uploadFiles(dropped);
                }}
                className="relative"
              >
                <div className="mb-2 flex items-center justify-between gap-2">
                  <span
                    className="text-[12.5px] font-medium"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    需求内容
                  </span>
                  <button
                    type="button"
                    disabled={submitting}
                    data-testid="new-session-attach-btn"
                    onClick={() => {
                      if (submittingRef.current) return;
                      fileInputRef.current?.click();
                    }}
                    className="m3-interactive inline-flex items-center gap-1 rounded-[12px] px-2 py-0.5 text-[12px] font-medium disabled:opacity-45"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  >
                    <Paperclip size={12} />
                    <span>添加附件</span>
                  </button>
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

                <div className="relative mt-2.5">
                  {/* Pure-opacity drag overlay */}
                  <div
                    aria-hidden={!isDragOver}
                    className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-[12px] text-[12.5px] font-medium"
                    style={{
                      backgroundColor: 'var(--md-sys-color-primary-container)',
                      color: 'var(--md-sys-color-on-primary-container)',
                      border: '1.5px dashed var(--md-sys-color-primary)',
                      opacity: isDragOver ? 0.96 : 0,
                      transition: reducedMotion ? 'none' : 'opacity 140ms ease',
                    }}
                  >
                    <Upload size={15} />
                    <span>松开添加参考截图或文件</span>
                  </div>

                  <textarea
                    rows={4}
                    data-testid="new-session-requirement-input"
                    value={requirement}
                    onChange={(e) => setRequirement(e.target.value)}
                    onPaste={(e) => {
                      const dt = e.clipboardData;
                      if (!dt) return;
                      const files: File[] = [];
                      if (dt.files && dt.files.length > 0) {
                        files.push(...Array.from(dt.files));
                      } else if (dt.items) {
                        for (const item of Array.from(dt.items)) {
                          if (item.kind === 'file') {
                            const f = item.getAsFile();
                            if (f) files.push(f);
                          }
                        }
                      }
                      if (files.length > 0) {
                        e.preventDefault();
                        void uploadFiles(files);
                        return;
                      }
                      const pasted = dt.getData('text/plain');
                      if (pasted) {
                        const lines = pasted.split(/\r?\n/).length;
                        if (
                          pasted.length >= LONG_PASTE_CHAR_THRESHOLD ||
                          lines >= LONG_PASTE_LINE_THRESHOLD
                        ) {
                          e.preventDefault();
                          void foldSnippet(pasted);
                        }
                      }
                    }}
                    placeholder="简述目标与约束（支持 Ctrl+V 粘贴截图或拖拽文件）…"
                    className="w-full resize-none border px-3.5 py-2.5 text-[13.5px] leading-relaxed focus:outline-none"
                    style={{
                      borderRadius: '12px',
                      backgroundColor: 'var(--md-sys-color-surface-container)',
                      borderColor: 'var(--md-sys-color-outline-variant)',
                      color: 'var(--md-sys-color-on-surface)',
                    }}
                  />
                </div>

                {/* Lightweight Attachment Tray */}
                {draftAttachments.length > 0 && (
                  <div
                    data-testid="new-session-attachment-tray"
                    className="mt-2 flex flex-wrap items-center gap-2"
                  >
                    {draftAttachments.map((item) => {
                      const imgSrc = item.previewUrl || item.attachment?.url;
                      if (item.kind === 'image' && imgSrc) {
                        return (
                          <div
                            key={item.localId}
                            className="relative h-12 w-12 shrink-0 overflow-hidden rounded-[10px] border"
                            style={{
                              borderColor:
                                'var(--md-sys-color-outline-variant)',
                              backgroundColor:
                                'var(--md-sys-color-surface-container-lowest)',
                            }}
                          >
                            <img
                              src={imgSrc}
                              alt={item.label}
                              className="h-full w-full object-cover"
                            />
                            {item.status === 'uploading' && (
                              <div className="absolute inset-0 flex items-center justify-center bg-black/45">
                                <Loader2
                                  size={14}
                                  className="wb-animate-spin text-white"
                                />
                              </div>
                            )}
                            <button
                              type="button"
                              disabled={submitting}
                              onClick={() =>
                                removeDraftAttachment(item.localId)
                              }
                              aria-label={`移除 ${item.label}`}
                              className="absolute right-0.5 top-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-black/65 text-white disabled:opacity-40"
                            >
                              <X size={10} />
                            </button>
                          </div>
                        );
                      }

                      const Icon =
                        item.kind === 'snippet' ? Code2 : FileText;
                      return (
                        <span
                          key={item.localId}
                          className="inline-flex max-w-[230px] items-center gap-1.5 rounded-[10px] border py-1 pl-2.5 pr-1.5 text-[12px]"
                          style={{
                            backgroundColor:
                              'var(--md-sys-color-surface-container)',
                            borderColor:
                              'var(--md-sys-color-outline-variant)',
                            color: 'var(--md-sys-color-on-surface)',
                          }}
                        >
                          {item.status === 'uploading' ? (
                            <Loader2
                              size={12}
                              className="wb-animate-spin shrink-0"
                              style={{ color: 'var(--md-sys-color-primary)' }}
                            />
                          ) : (
                            <Icon
                              size={12}
                              className="shrink-0"
                              style={{ color: 'var(--md-sys-color-primary)' }}
                            />
                          )}
                          <span className="truncate">{item.label}</span>
                          <button
                            type="button"
                            disabled={submitting}
                            onClick={() => removeDraftAttachment(item.localId)}
                            aria-label={`移除 ${item.label}`}
                            className="rounded-full p-0.5 opacity-75 hover:opacity-100 disabled:opacity-35"
                          >
                            <X size={11} />
                          </button>
                        </span>
                      );
                    })}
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
              <div className="flex items-center justify-end gap-2 pt-1">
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
                  disabled={submitting || isUploading}
                  className="m3-interactive inline-flex h-10 items-center gap-1.5 px-5 text-[13.5px] font-medium disabled:opacity-60"
                  style={{
                    borderRadius: '20px',
                    backgroundColor: 'var(--md-sys-color-primary)',
                    color: 'var(--md-sys-color-on-primary)',
                  }}
                >
                  {(submitting || isUploading) && (
                    <Loader2 size={14} className="wb-animate-spin" />
                  )}
                  <span>{isUploading ? '上传中…' : '创建'}</span>
                </button>
              </div>
            </form>
          </motion.div>
        </div>
      )}
    </AnimatePresence>
  );
}
