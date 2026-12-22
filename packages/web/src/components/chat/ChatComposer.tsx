import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type SetStateAction,
} from 'react';
import { createPortal } from 'react-dom';
import { ProcessingGlow } from './AgentActivity';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowUp,
  AtSign,
  Code2,
  FileCode2,
  FileText,
  Loader2,
  Maximize2,
  Minimize2,
  Paperclip,
  RotateCcw,
  Sparkles,
  Square,
  Upload,
  Users,
  X,
} from 'lucide-react';
import type {
  BoardAttachment,
  BoardPost,
  BoardPostRequest,
  BoardRunMember,
  RoleProfile,
  WorkspaceFileEntry,
} from '@whiteboard/protocol';
import {
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS_PER_POST,
  whiteboardApi,
} from '../../api/client';
import {
  appendDirReferencesToText,
  discardDroppedPaths,
  extractBrowserDroppedFiles,
  formatDropFeedback,
  inspectDroppedPaths,
  makeAttachmentId,
  planSessionDrop,
  readDroppedFile,
} from '../../api/desktopDrop';
import { formatByteSize, makeCallId } from '../../api/format';
import {
  ChatAvatar,
  cleanHumanBriefText,
  getRoleAvatarUrl,
  getSpeakerName,
} from './chatUtils';
import { getRunDraft, subscribeDrafts, updateRunDraft, type DraftAttachmentItem } from './draftStore';
import { describeMentionedMember, resolveMentionPreview } from './mentionPreview';

const LONG_PASTE_CHAR_THRESHOLD = 1500;
const LONG_PASTE_LINE_THRESHOLD = 30;

const selectionByRun = new Map<string, [number, number]>();
const draftObjectUrls = new Set<string>();

type MentionCandidate =
  | {
      key: string;
      type: 'member';
      roleId: string;
      name: string;
      subtitle?: string;
      client?: string;
      avatarUrl?: string | null;
      isAll?: boolean;
      isCloneSpawn?: boolean;
    }
  | {
      key: string;
      type: 'file';
      file: WorkspaceFileEntry;
    };

interface ActiveAtTrigger {
  start: number;
  end: number;
  query: string;
}

function findActiveAtTrigger(
  value: string,
  cursorPos: number,
): ActiveAtTrigger | null {
  const before = value.slice(0, cursorPos);
  const match = /(?:^|[\s([{"'，。！？、；：])@([^\s@]*)$/.exec(before);
  if (!match) return null;
  const query = match[1];
  const atIndex = cursorPos - query.length - 1;
  return {
    start: atIndex,
    end: cursorPos,
    query,
  };
}

export interface ChatComposerProps {
  runId: string;
  workspaceCwd?: string;
  defaultRecipients?: readonly string[];
  postBySeq?: ReadonlyMap<number, BoardPost>;
  isSwarm?: boolean;
  isEmptySession?: boolean;
  members: BoardRunMember[];
  roles: RoleProfile[];
  supersedeTarget: BoardPost | null;
  onClearSupersede: (expectedSeq?: number) => void;
  pendingMention?: { token: string; nonce: number } | null;
  pendingDraft?: { runId: string; text: string; nonce: number; replyTo?: number } | null;
  pendingDesktopDrop?: { dropId: string; runId: string; nonce: number } | null;
  pendingDroppedFiles?: { runId: string; files: File[]; ignoredDirCount: number; nonce: number } | null;
  paneDropManaged?: boolean;
  isWorking?: boolean;
  canRecover?: boolean;
  interruptedReason?: string | null;
  onStopRun?: () => Promise<unknown> | void;
  onRecoverRun?: () => Promise<unknown> | void;
  isLight: boolean;
  reducedMotion: boolean;
  topDockSlot?: ReactNode;
  onSubmitPost: (input: Omit<BoardPostRequest, 'runId'>) => Promise<unknown>;
}

export function ChatComposer({
  runId,
  workspaceCwd,
  defaultRecipients,
  postBySeq,
  isSwarm = false,
  isEmptySession = false,
  members,
  roles,
  supersedeTarget,
  onClearSupersede,
  pendingMention,
  pendingDraft,
  pendingDesktopDrop,
  pendingDroppedFiles,
  paneDropManaged = false,
  isWorking = false,
  canRecover = false,
  interruptedReason = null,
  onStopRun,
  onRecoverRun,
  isLight,
  reducedMotion,
  topDockSlot,
  onSubmitPost,
}: ChatComposerProps) {
  const readDraft = () => getRunDraft(runId);
  const draft = useSyncExternalStore(subscribeDrafts, readDraft, readDraft);
  const text = draft.text;
  const draftAttachments = draft.attachments;
  const setText = useCallback((update: SetStateAction<string>) => {
    updateRunDraft(runId, (current) => {
      const next = typeof update === 'function' ? update(current.text) : update;
      return { ...current, text: next };
    });
  }, [runId]);
  const setDraftAttachments = useCallback((update: SetStateAction<DraftAttachmentItem[]>) => {
    updateRunDraft(runId, (current) => {
      const next = typeof update === 'function' ? update(current.attachments) : update;
      return { ...current, attachments: next };
    });
  }, [runId]);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [mentionMenuOpen, setMentionMenuOpen] = useState(false);
  const [atTrigger, setAtTrigger] = useState<ActiveAtTrigger | null>(null);
  const [activeCandidateIdx, setActiveCandidateIdx] = useState(0);
  const [fileResults, setFileResults] = useState<WorkspaceFileEntry[]>([]);
  const [searchingFiles, setSearchingFiles] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [previewItem, setPreviewItem] = useState<DraftAttachmentItem | null>(
    null,
  );

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const isComposingRef = useRef(false);
  const dragDepthRef = useRef(0);
  const lastMentionNonceRef = useRef<number>(0);
  const lastDraftNonceRef = useRef<number>(0);
  const lastDesktopDropNonceRef = useRef<number>(0);
  const lastBrowserDropNonceRef = useRef<number>(0);
  const objectUrlsRef = useRef(draftObjectUrls);
  const prevRunIdRef = useRef<string>(runId);

  // Reset draft attachments and menus when switching sessions
  useEffect(() => {
    if (prevRunIdRef.current !== runId) {
      prevRunIdRef.current = runId;
      setComposerError(null);
      setMentionMenuOpen(false);
      setAtTrigger(null);
      setPreviewItem(null);
    }
    const selection = selectionByRun.get(runId);
    if (selection) window.requestAnimationFrame(() => textareaRef.current?.setSelectionRange(...selection));
  }, [runId]);

  useEffect(() => {
    if (!pendingDraft || pendingDraft.runId !== runId || pendingDraft.nonce === lastDraftNonceRef.current) return;
    lastDraftNonceRef.current = pendingDraft.nonce;
    if (pendingDraft.text) setText((previous) => previous ? `${previous}\n\n${pendingDraft.text}` : pendingDraft.text);
    if (pendingDraft.replyTo !== undefined) updateRunDraft(runId, (current) => ({ ...current, replyTo: pendingDraft.replyTo }));
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [pendingDraft, runId, setText]);

  // Auto-focus composer when entering a freshly created empty session
  useEffect(() => {
    if (!isEmptySession) return;
    const frame = window.requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [runId, isEmptySession]);

  useEffect(() => {
    if (!pendingMention || pendingMention.nonce === lastMentionNonceRef.current) {
      return;
    }
    lastMentionNonceRef.current = pendingMention.nonce;
    const token = pendingMention.token;
    setText((prev) => {
      const trimmedEnd = prev.trimEnd();
      if (!trimmedEnd) return `${token} `;
      if (trimmedEnd.includes(token)) return prev;
      return `${trimmedEnd} ${token} `;
    });
    textareaRef.current?.focus();
  }, [pendingMention]);

  // Close mention popup on outside click
  useEffect(() => {
    if (!mentionMenuOpen) return;
    const handlePointerDown = (e: MouseEvent) => {
      if (
        containerRef.current &&
        !containerRef.current.contains(e.target as Node)
      ) {
        setMentionMenuOpen(false);
      }
    };
    window.addEventListener('mousedown', handlePointerDown);
    return () => window.removeEventListener('mousedown', handlePointerDown);
  }, [mentionMenuOpen]);

  // Reflow long drafts when the side panels change the available line width.
  const fitDraft = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(expanded ? 420 : 136, Math.max(24, el.scrollHeight))}px`;
  }, [expanded]);
  useLayoutEffect(fitDraft, [fitDraft, text, isEmptySession, supersedeTarget]);
  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (width === el.clientWidth) return;
      width = el.clientWidth;
      fitDraft();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [fitDraft]);

  // 150ms debounced workspace file search when `@` menu is open
  const mentionQuery = atTrigger?.query ?? '';
  useEffect(() => {
    if (!mentionMenuOpen || !runId) {
      setFileResults([]);
      setSearchingFiles(false);
      return;
    }

    const controller = new AbortController();
    setSearchingFiles(true);
    const timer = window.setTimeout(() => {
      void whiteboardApi
        .listRunFiles(runId, mentionQuery.trim(), 10, controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setFileResults(res.files ?? []);
            setSearchingFiles(false);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            setFileResults([]);
            setSearchingFiles(false);
          }
        });
    }, 150);

    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [mentionMenuOpen, runId, mentionQuery]);

  // Combined Member + Clone Instance + Workspace File candidates
  const candidates = useMemo<MentionCandidate[]>(() => {
    if (!mentionMenuOpen) return [];
    const q = mentionQuery.trim().toLowerCase();
    const list: MentionCandidate[] = [];

    for (const member of members) {
      const name = getSpeakerName(
        member.roleId,
        roles,
        member.templateRoleId,
      );
      if (
        !q ||
        member.roleId.toLowerCase().includes(q) ||
        name.toLowerCase().includes(q)
      ) {
        list.push({
          key: `m:${member.roleId}`,
          type: 'member',
          roleId: member.roleId,
          name,
          subtitle: `@${member.roleId}`,
          client: member.effectiveClient,
          avatarUrl: getRoleAvatarUrl(
            member.roleId,
            roles,
            member.templateRoleId,
          ),
        });
      }
    }

    // Swarm concurrent instance suggestions when user types e.g. `@backend-` or `@investigator-2`
    if (isSwarm && q) {
      const shardMatch = /^([a-z0-9][a-z0-9_-]{0,20})-([1-6]?)$/.exec(q);
      if (shardMatch) {
        const baseId = shardMatch[1];
        const numFilter = shardMatch[2];
        const baseEnrolled = members.find(
          (m) => m.roleId === baseId && !m.templateRoleId,
        );
        const baseRole = roles.find((r) => r.roleId === baseId && r.enabled);
        if (baseEnrolled && baseRole) {
          const indices = numFilter
            ? [Number(numFilter)]
            : [1, 2, 3];
          for (const n of indices) {
            const cloneId = `${baseId}-${n}`;
            if (members.some((m) => m.roleId === cloneId)) continue;
            list.push({
              key: `clone:${cloneId}`,
              type: 'member',
              roleId: cloneId,
              name: `${getSpeakerName(baseId, roles)} #${n}`,
              subtitle: `并发分片 @${cloneId}`,
              client: baseEnrolled.effectiveClient,
              avatarUrl: getRoleAvatarUrl(baseId, roles),
              isCloneSpawn: true,
            });
          }
        }
      }
    }

    if (!q || 'all'.includes(q) || '全体成员'.includes(q)) {
      list.push({
        key: 'm:all',
        type: 'member',
        roleId: 'all',
        name: '全体成员',
        subtitle: '@all',
        isAll: true,
      });
    }

    for (const file of fileResults) {
      list.push({
        key: `f:${file.path}`,
        type: 'file',
        file,
      });
    }

    return list;
  }, [mentionMenuOpen, mentionQuery, members, roles, isSwarm, fileResults]);

  useEffect(() => {
    setActiveCandidateIdx(0);
  }, [mentionQuery, fileResults.length, mentionMenuOpen]);

  const removeDraftItem = useCallback((localId: string) => {
    setDraftAttachments((prev) => {
      const target = prev.find((item) => item.localId === localId);
      if (target?.previewUrl) {
        URL.revokeObjectURL(target.previewUrl);
        objectUrlsRef.current.delete(target.previewUrl);
      }
      return prev.filter((item) => item.localId !== localId);
    });
  }, [setDraftAttachments]);

  const uploadFilesForRun = useCallback(
    async (
      targetRunId: string,
      incoming: File[],
      options?: { preserveError?: boolean },
    ) => {
      if (incoming.length === 0) return;
      if (!options?.preserveError && prevRunIdRef.current === targetRunId) {
        setComposerError(null);
      }

      const remainingSlots =
        MAX_ATTACHMENTS_PER_POST - getRunDraft(targetRunId).attachments.length;
      if (remainingSlots <= 0) {
        if (prevRunIdRef.current === targetRunId) {
          setComposerError(
            `单条消息最多添加 ${MAX_ATTACHMENTS_PER_POST} 个附件`,
          );
        }
        return;
      }

      const accepted = incoming.slice(0, remainingSlots);
      if (incoming.length > remainingSlots && prevRunIdRef.current === targetRunId) {
        setComposerError(
          `已超出上限，仅保留前 ${remainingSlots} 个附件（最多 ${MAX_ATTACHMENTS_PER_POST} 个）`,
        );
      }

      for (const file of accepted) {
        const label =
          file.name?.trim() ||
          `paste-${new Date().toISOString().replace(/[:.]/g, '-')}.png`;
        if (file.size <= 0) {
          if (prevRunIdRef.current === targetRunId) {
            setComposerError(`「${label}」为空文件，无法上传`);
          }
          continue;
        }
        if (file.size > MAX_ATTACHMENT_BYTES) {
          if (prevRunIdRef.current === targetRunId) {
            setComposerError(`「${label}」超过 10 MB 大小限制`);
          }
          continue;
        }
        const isImg = /^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type);
        const previewUrl = isImg ? URL.createObjectURL(file) : undefined;
        if (previewUrl) objectUrlsRef.current.add(previewUrl);

        const localId = makeCallId('draft_att');

        updateRunDraft(targetRunId, (current) => ({
          ...current,
          attachments: [
            ...current.attachments,
            {
              localId,
              status: 'uploading',
              kind: isImg ? 'image' : 'file',
              label,
              sizeBytes: file.size,
              previewUrl,
              file,
            },
          ],
        }));

        try {
          const res = await whiteboardApi.uploadRunAttachment(
            targetRunId,
            file,
            label,
          );
          updateRunDraft(targetRunId, (current) => ({
            ...current,
            attachments: current.attachments.map((item) =>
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
            ),
          }));
        } catch (err) {
          updateRunDraft(targetRunId, (current) => ({
            ...current,
            attachments: current.attachments.map((item) =>
              item.localId === localId ? { ...item, status: 'failed' } : item,
            ),
          }));
          if (prevRunIdRef.current === targetRunId) {
            setComposerError(
              err instanceof Error ? err.message : `上传「${label}」失败`,
            );
          }
        }
      }
    },
    [],
  );

  const uploadFiles = useCallback(
    (incoming: File[]) => uploadFilesForRun(runId, incoming),
    [runId, uploadFilesForRun],
  );

  // Consume native Tauri desktop file drops routed to this session
  useEffect(() => {
    if (
      !pendingDesktopDrop ||
      pendingDesktopDrop.runId !== runId ||
      pendingDesktopDrop.nonce === lastDesktopDropNonceRef.current
    ) {
      return;
    }
    lastDesktopDropNonceRef.current = pendingDesktopDrop.nonce;

    const targetRunId = pendingDesktopDrop.runId;
    const dropId = pendingDesktopDrop.dropId;
    const targetWorkspaceCwd = workspaceCwd;

    void (async () => {
      const readErrors: string[] = [];
      let externalUploads: File[] = [];
      let feedback: string | null = null;
      let insertedDirs = false;

      try {
        const inspected = await inspectDroppedPaths(dropId, targetWorkspaceCwd);
        const currentDraft = getRunDraft(targetRunId);
        const existingRelPaths = new Set<string>();
        for (const item of currentDraft.attachments) {
          const rel = item.attachment?.relPath ?? item.attachment?.path;
          if (rel) existingRelPaths.add(rel);
        }
        const remainingSlots = Math.max(
          0,
          MAX_ATTACHMENTS_PER_POST - currentDraft.attachments.length,
        );
        const plan = planSessionDrop(
          inspected.items,
          existingRelPaths,
          remainingSlots,
        );

        const readyWorkspaceDrafts: DraftAttachmentItem[] = [];
        for (const wsItem of plan.workspaceFiles) {
          let previewUrl: string | undefined;
          if (wsItem.kind === 'workspace_image') {
            try {
              const bytes = await readDroppedFile(dropId, wsItem.index);
              previewUrl = URL.createObjectURL(
                new Blob([bytes], { type: wsItem.mimeType }),
              );
              objectUrlsRef.current.add(previewUrl);
            } catch {
              // Thumbnail preview is optional; keep the workspace image reference.
            }
          }
          const att: BoardAttachment = {
            id: makeAttachmentId(),
            kind: wsItem.kind === 'workspace_image' ? 'image' : 'file',
            label: wsItem.label,
            path: wsItem.relPath,
            relPath: wsItem.relPath,
            sizeBytes: wsItem.sizeBytes,
            ...(wsItem.kind === 'workspace_image'
              ? { mimeType: wsItem.mimeType }
              : {}),
          };
          readyWorkspaceDrafts.push({
            localId: makeCallId('draft_ws'),
            status: 'ready',
            kind: wsItem.kind === 'workspace_image' ? 'image' : 'file',
            label: wsItem.label,
            sizeBytes: wsItem.sizeBytes,
            previewUrl,
            attachment: att,
          });
        }

        if (readyWorkspaceDrafts.length > 0 || plan.workspaceDirs.length > 0) {
          insertedDirs = plan.workspaceDirs.length > 0;
          updateRunDraft(targetRunId, (current) => ({
            ...current,
            text:
              plan.workspaceDirs.length > 0
                ? appendDirReferencesToText(current.text, plan.workspaceDirs)
                : current.text,
            attachments:
              readyWorkspaceDrafts.length > 0
                ? [...current.attachments, ...readyWorkspaceDrafts]
                : current.attachments,
          }));
        }

        const loadedExternal: File[] = [];
        for (const extItem of plan.externalFiles) {
          try {
            const bytes = await readDroppedFile(dropId, extItem.index);
            loadedExternal.push(
              new File([bytes], extItem.label, {
                type: extItem.mimeType || 'application/octet-stream',
              }),
            );
          } catch (err) {
            readErrors.push(
              `「${extItem.label}」${err instanceof Error ? err.message : '读取失败'}`,
            );
          }
        }
        externalUploads = loadedExternal;

        const baseFeedback = formatDropFeedback(plan, MAX_ATTACHMENTS_PER_POST);
        const combined = [baseFeedback, ...readErrors].filter(Boolean);
        feedback = combined.length > 0 ? combined.join('；') : null;
      } catch (err) {
        feedback = err instanceof Error ? err.message : '处理拖入文件失败';
      } finally {
        void discardDroppedPaths(dropId);
      }

      if (prevRunIdRef.current === targetRunId) {
        setComposerError(feedback);
        window.requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus();
          if (insertedDirs) {
            const end = el.value.length;
            el.setSelectionRange(end, end);
          }
        });
      }

      if (externalUploads.length > 0) {
        await uploadFilesForRun(targetRunId, externalUploads, {
          preserveError: Boolean(feedback),
        });
      }
    })();
  }, [pendingDesktopDrop, runId, workspaceCwd, uploadFilesForRun]);

  // Consume pane-wide browser HTML5 file drops routed from GroupChatPane
  useEffect(() => {
    if (
      !pendingDroppedFiles ||
      pendingDroppedFiles.runId !== runId ||
      pendingDroppedFiles.nonce === lastBrowserDropNonceRef.current
    ) {
      return;
    }
    lastBrowserDropNonceRef.current = pendingDroppedFiles.nonce;
    const { files, ignoredDirCount } = pendingDroppedFiles;
    const dirNotice =
      ignoredDirCount > 0
        ? files.length > 0
          ? `已忽略 ${ignoredDirCount} 个文件夹（便携桌面版支持拖入工作区文件夹引用）`
          : '浏览器模式暂不支持直接拖入文件夹，请拖入具体文件'
        : null;
    if (dirNotice) {
      setComposerError(dirNotice);
    }
    if (files.length > 0) {
      void uploadFilesForRun(pendingDroppedFiles.runId, files, {
        preserveError: Boolean(dirNotice),
      });
    }
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  }, [pendingDroppedFiles, runId, uploadFilesForRun]);

  const foldLongPasteAsSnippet = useCallback(
    async (pastedText: string) => {
      if (getRunDraft(runId).attachments.length >= MAX_ATTACHMENTS_PER_POST) {
        setComposerError(
          `单条消息最多添加 ${MAX_ATTACHMENTS_PER_POST} 个附件`,
        );
        return;
      }
      const bytes = new TextEncoder().encode(pastedText);
      if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
        setComposerError('粘贴内容超过 10 MB 上限');
        return;
      }

      setComposerError(null);
      const lineCount = pastedText.split(/\r?\n/).length;
      const label = `粘贴片段 (${lineCount} 行 · ${formatByteSize(bytes.byteLength)})`;
      const localId = makeCallId('draft_snip');

      setDraftAttachments((prev) => [
        ...prev,
        {
          localId,
          status: 'uploading',
          kind: 'snippet',
          label,
          sizeBytes: bytes.byteLength,
          snippetContent: pastedText,
        },
      ]);

      try {
        const uploaded = await whiteboardApi.uploadSnippetAttachment(
          { runId },
          pastedText,
          label,
        );
        setDraftAttachments((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? {
                  ...item,
                  status: 'ready',
                  attachment: uploaded,
                }
              : item,
          ),
        );
      } catch (err) {
        setDraftAttachments((prev) =>
          prev.map((item) => item.localId === localId ? { ...item, status: 'failed' } : item),
        );
        if (prevRunIdRef.current === runId) setComposerError(
          err instanceof Error ? err.message : '粘贴片段保存失败',
        );
      }
    },
    [draftAttachments.length, runId, setDraftAttachments],
  );

  const retryDraftItem = useCallback(async (item: DraftAttachmentItem) => {
    if (getRunDraft(runId).attachments.find((entry) => entry.localId === item.localId)?.status !== 'failed') return;
    setDraftAttachments((prev) => prev.map((entry) => entry.localId === item.localId ? { ...entry, status: 'uploading' } : entry));
    setComposerError(null);
    try {
      const attachment = item.kind === 'snippet' && item.snippetContent !== undefined
        ? await whiteboardApi.uploadSnippetAttachment({ runId }, item.snippetContent, item.label)
        : item.file ? (await whiteboardApi.uploadRunAttachment(runId, item.file, item.label)).attachment : null;
      if (!attachment) throw new Error('原文件不可用，请重新添加');
      setDraftAttachments((prev) => prev.map((entry) => entry.localId === item.localId ? { ...entry, status: 'ready', attachment } : entry));
    } catch (err) {
      setDraftAttachments((prev) => prev.map((entry) => entry.localId === item.localId ? { ...entry, status: 'failed' } : entry));
      if (prevRunIdRef.current === runId) setComposerError(err instanceof Error ? err.message : `上传「${item.label}」失败`);
    }
  }, [runId, setDraftAttachments]);

  const selectCandidate = useCallback(
    (candidate: MentionCandidate) => {
      const el = textareaRef.current;
      if (candidate.type === 'member') {
        const token = `@${candidate.roleId}`;
        setText((prev) => {
          if (atTrigger) {
            const prefix = prev.slice(0, atTrigger.start);
            const suffix = prev.slice(atTrigger.end);
            const nextVal = `${prefix}${token} ${suffix.replace(/^\s+/, '')}`;
            const nextCursor = prefix.length + token.length + 1;
            window.requestAnimationFrame(() => {
              el?.focus();
              el?.setSelectionRange(nextCursor, nextCursor);
            });
            return nextVal;
          }
          const trimmed = prev.trimEnd();
          return trimmed ? `${trimmed} ${token} ` : `${token} `;
        });
      } else {
        // Attach workspace file reference chip cleanly & strip `@query` trigger
        if (draftAttachments.length >= MAX_ATTACHMENTS_PER_POST) {
          setComposerError(
            `单条消息最多添加 ${MAX_ATTACHMENTS_PER_POST} 个附件`,
          );
        } else if (
          !draftAttachments.some(
            (d) => d.attachment?.path === candidate.file.path,
          )
        ) {
          const att: BoardAttachment = {
            id: makeAttachmentId(),
            kind: 'file',
            label: candidate.file.name,
            path: candidate.file.path,
            relPath: candidate.file.path,
          };
          setDraftAttachments((prev) => [
            ...prev,
            {
              localId: makeCallId('draft_file'),
              status: 'ready',
              kind: 'file',
              label: candidate.file.name,
              attachment: att,
            },
          ]);
        }

        if (atTrigger) {
          setText((prev) => {
            const prefix = prev.slice(0, atTrigger.start);
            const suffix = prev.slice(atTrigger.end);
            const nextVal = `${prefix}${suffix}`;
            window.requestAnimationFrame(() => {
              el?.focus();
              el?.setSelectionRange(prefix.length, prefix.length);
            });
            return nextVal;
          });
        }
      }

      setMentionMenuOpen(false);
      setAtTrigger(null);
      el?.focus();
    },
    [atTrigger, draftAttachments, setDraftAttachments, setText],
  );

  const syncAtTriggerFromInput = (
    value: string,
    cursorPos: number | null | undefined,
  ) => {
    const pos = cursorPos ?? value.length;
    const found = findActiveAtTrigger(value, pos);
    if (found) {
      setAtTrigger(found);
      setMentionMenuOpen(true);
    } else {
      setAtTrigger(null);
      if (mentionMenuOpen) {
        setMentionMenuOpen(false);
      }
    }
  };

  const handleToggleAtButton = () => {
    if (mentionMenuOpen) {
      setMentionMenuOpen(false);
      setAtTrigger(null);
      return;
    }
    const el = textareaRef.current;
    const pos = el?.selectionStart ?? text.length;
    const existing = findActiveAtTrigger(text, pos);
    if (existing) {
      setAtTrigger(existing);
      setMentionMenuOpen(true);
      el?.focus();
      return;
    }
    const needLeadingSpace =
      pos > 0 && !/[\s([{"'，。！？、；：]/.test(text[pos - 1]);
    const insert = needLeadingSpace ? ' @' : '@';
    const nextVal = `${text.slice(0, pos)}${insert}${text.slice(pos)}`;
    const nextCursor = pos + insert.length;
    setText(nextVal);
    setAtTrigger({
      start: nextCursor - 1,
      end: nextCursor,
      query: '',
    });
    setMentionMenuOpen(true);
    window.requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const readyAttachments = useMemo(
    () =>
      draftAttachments
        .filter(
          (item): item is DraftAttachmentItem & { attachment: BoardAttachment } =>
            item.status === 'ready' && Boolean(item.attachment),
        )
        .map((item) => item.attachment),
    [draftAttachments],
  );

  const isUploading = draftAttachments.some((d) => d.status === 'uploading');
  const hasFailedAttachment = draftAttachments.some((d) => d.status === 'failed');
  const hasSendableContent =
    text.trim().length > 0 || readyAttachments.length > 0;
  const mentionPreview = useMemo(() => resolveMentionPreview(text, members, {
    defaults: defaultRecipients ?? [], replyTo: draft.replyTo,
    replyAuthor: draft.replyTo !== undefined ? postBySeq?.get(draft.replyTo)?.authorRole : undefined,
  }), [text, members, defaultRecipients, draft.replyTo, postBySeq]);

  const handleSubmit = async () => {
    const trimmed = text.trim();
    if ((!trimmed && readyAttachments.length === 0) || sending || isUploading || hasFailedAttachment) {
      return;
    }
    setSending(true);
    setMentionMenuOpen(false);
    setAtTrigger(null);
    setComposerError(null);
    try {
      const res = await onSubmitPost({
        text: trimmed,
        kind: 'note',
        supersedes: supersedeTarget?.seq,
        replyTo: draft.replyTo,
        ...(readyAttachments.length > 0
          ? { attachments: readyAttachments }
          : {}),
      });
      if (res !== null && !(res && typeof res === 'object' && (('ok' in res && res.ok === false) || ('posted' in res && res.posted === false)))) {
        setText((current) => current === text ? '' : current);
        const submittedIds = new Set(draftAttachments.map((item) => item.localId));
        for (const item of draftAttachments) {
          if (item.previewUrl) {
            URL.revokeObjectURL(item.previewUrl);
            objectUrlsRef.current.delete(item.previewUrl);
          }
        }
        setDraftAttachments((current) => current.filter((item) => !submittedIds.has(item.localId)));
        updateRunDraft(runId, (current) => current.replyTo === draft.replyTo ? { ...current, replyTo: undefined } : current);
        const remaining = getRunDraft(runId);
        if (supersedeTarget && !remaining.text && remaining.attachments.length === 0) onClearSupersede(supersedeTarget.seq);
      }
    } finally {
      setSending(false);
    }
  };

  const handleStop = async () => {
    if (!onStopRun || stopping) return;
    setStopping(true);
    try {
      await onStopRun();
    } finally {
      setStopping(false);
    }
  };

  const handleRecover = async () => {
    if (!onRecoverRun || recovering) return;
    setRecovering(true);
    try {
      await onRecoverRun();
    } finally {
      setRecovering(false);
    }
  };

  const hasAnyDraft = text.trim().length > 0 || draftAttachments.length > 0;
  const showStopButton = Boolean(
    isWorking && onStopRun && !hasAnyDraft && !sending && !isUploading,
  );
  const showRecoverButton = Boolean(
    !showStopButton &&
      canRecover &&
      onRecoverRun &&
      !hasAnyDraft &&
      !sending &&
      !isUploading,
  );

  const memberCandidates = candidates.filter((c) => c.type === 'member');
  const fileCandidates = candidates.filter((c) => c.type === 'file');

  return (
    <div
      ref={containerRef}
      className={`wb-chat-composer relative w-full max-w-[920px] shrink-0 pb-4 pl-4 pr-10 ${
        topDockSlot ? 'pt-1.5' : 'pt-2'
      }`}
    >
      {/* Hidden native file input */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = e.target.files ? Array.from(e.target.files) : [];
          if (picked.length > 0) {
            void uploadFiles(picked);
          }
          e.target.value = '';
        }}
      />

      {/* Flush Top Dock Tier (LiveWorkingFolderStack sits 0px onto the flat top edge of the 24px-radius composer) */}
      {topDockSlot ? (
        <div data-testid="composer-top-dock" className="px-6">
          {topDockSlot}
        </div>
      ) : null}

      <div className="relative">
        {/* Dual-Mode `@` Autocomplete Popup (floats above composer without breaking top dock seam) */}
        <AnimatePresence>
          {mentionMenuOpen && (
            <motion.div
              role="listbox"
              aria-label="提及成员或引用工作区文件"
              data-testid="chat-mention-menu"
              initial={reducedMotion ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? undefined : { opacity: 0, y: 4 }}
              transition={{ duration: reducedMotion ? 0 : 0.14 }}
              className="absolute inset-x-0 bottom-full z-50 mb-2 max-h-[280px] overflow-y-auto rounded-[16px] p-2"
              style={{
                backgroundColor: 'var(--md-sys-color-surface-container-high)',
                border: '1px solid var(--md-sys-color-outline-variant)',
                boxShadow: 'var(--md-sys-elevation-level2)',
              }}
            >
            {memberCandidates.length > 0 && (
              <div>
                <div
                  className="px-2 pb-1 pt-0.5 text-[10.5px] font-semibold uppercase tracking-[0.06em]"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  团队成员
                </div>
                <div className="flex flex-wrap items-center gap-1.5 px-1 pb-1.5">
                  {memberCandidates.map((cand) => {
                    if (cand.type !== 'member') return null;
                    const flatIdx = candidates.findIndex(
                      (c) => c.key === cand.key,
                    );
                    const isActive = flatIdx === activeCandidateIdx;
                    return (
                      <button
                        key={cand.key}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        onMouseEnter={() => setActiveCandidateIdx(flatIdx)}
                        onClick={() => selectCandidate(cand)}
                        className="m3-interactive inline-flex items-center gap-1.5 rounded-[12px] px-2.5 py-1 text-[12.5px] font-medium"
                        style={{
                          backgroundColor: cand.isAll
                            ? 'var(--md-sys-color-secondary-container)'
                            : isActive
                              ? 'var(--md-sys-color-primary-container)'
                              : 'var(--md-sys-color-surface-container-lowest)',
                          color: cand.isAll
                            ? 'var(--md-sys-color-on-secondary-container)'
                            : isActive
                              ? 'var(--md-sys-color-on-primary-container)'
                              : 'var(--md-sys-color-on-surface)',
                          border: `1px solid ${
                            isActive
                              ? 'var(--md-sys-color-primary)'
                              : 'var(--md-sys-color-outline-variant)'
                          }`,
                        }}
                      >
                        {cand.isAll ? (
                          <Users size={13} />
                        ) : cand.isCloneSpawn ? (
                          <Sparkles size={12} />
                        ) : (
                          <ChatAvatar
                            client={cand.client}
                            avatarUrl={cand.avatarUrl}
                            name={cand.name}
                            frameSize={20}
                            botSize={16}
                            activity="idle"
                            isLight={isLight}
                            reducedMotion={reducedMotion}
                            borderColor="transparent"
                            backgroundColor="transparent"
                          />
                        )}
                        <span>{cand.name}</span>
                        {cand.isCloneSpawn && (
                          <span className="wb-mono text-[10.5px] opacity-75">
                            @{cand.roleId}
                          </span>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Workspace Files Section */}
            <div
              className={memberCandidates.length > 0 ? 'border-t pt-1.5' : ''}
              style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
            >
              <div className="flex items-center justify-between px-2 pb-1 text-[10.5px] font-semibold uppercase tracking-[0.06em]">
                <span
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  工作区文件引用
                </span>
                {searchingFiles && (
                  <Loader2
                    size={11}
                    className="wb-animate-spin"
                    style={{ color: 'var(--md-sys-color-primary)' }}
                  />
                )}
              </div>

              {fileCandidates.length === 0 ? (
                <div
                  className="px-2 py-1 text-[11.5px]"
                  style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                >
                  {searchingFiles
                    ? '正在检索文件…'
                    : mentionQuery
                      ? '未找到匹配的工作区文件'
                      : '继续输入文件名以检索引用…'}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {fileCandidates.map((cand) => {
                    if (cand.type !== 'file') return null;
                    const flatIdx = candidates.findIndex(
                      (c) => c.key === cand.key,
                    );
                    const isActive = flatIdx === activeCandidateIdx;
                    return (
                      <button
                        key={cand.key}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        onMouseEnter={() => setActiveCandidateIdx(flatIdx)}
                        onClick={() => selectCandidate(cand)}
                        className="m3-interactive flex w-full items-center justify-between gap-3 rounded-[10px] px-2.5 py-1.5 text-left text-[12px]"
                        style={{
                          backgroundColor: isActive
                            ? 'var(--md-sys-color-secondary-container)'
                            : 'transparent',
                          color: isActive
                            ? 'var(--md-sys-color-on-secondary-container)'
                            : 'var(--md-sys-color-on-surface)',
                        }}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <FileCode2
                            size={13}
                            className="shrink-0"
                            style={{ color: 'var(--md-sys-color-primary)' }}
                          />
                          <span className="truncate font-medium">
                            {cand.file.name}
                          </span>
                        </span>
                        <span
                          className="wb-mono max-w-[55%] truncate text-[11px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {cand.file.path}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Main M3 Composer Container — supports drag-and-drop & paste */}
      <div
        onDragEnter={
          paneDropManaged
            ? undefined
            : (e) => {
                if (!Array.from(e.dataTransfer.types).includes('Files')) return;
                e.preventDefault();
                dragDepthRef.current += 1;
                setIsDragOver(true);
              }
        }
        onDragOver={
          paneDropManaged
            ? undefined
            : (e) => {
                if (!Array.from(e.dataTransfer.types).includes('Files')) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'copy';
              }
        }
        onDragLeave={
          paneDropManaged
            ? undefined
            : (e) => {
                if (!Array.from(e.dataTransfer.types).includes('Files')) return;
                e.preventDefault();
                dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                if (dragDepthRef.current === 0) {
                  setIsDragOver(false);
                }
              }
        }
        onDrop={
          paneDropManaged
            ? undefined
            : (e) => {
                if (!Array.from(e.dataTransfer.types).includes('Files')) return;
                e.preventDefault();
                dragDepthRef.current = 0;
                setIsDragOver(false);
                const { files, ignoredDirCount } = extractBrowserDroppedFiles(
                  e.dataTransfer,
                );
                if (ignoredDirCount > 0) {
                  setComposerError(
                    files.length > 0
                      ? `已忽略 ${ignoredDirCount} 个文件夹（便携桌面版支持拖入工作区文件夹引用）`
                      : '浏览器模式暂不支持直接拖入文件夹，请拖入具体文件',
                  );
                }
                if (files.length > 0) {
                  void uploadFilesForRun(runId, files, {
                    preserveError: ignoredDirCount > 0,
                  });
                }
              }
        }
        className="wb-composer-surface relative overflow-hidden rounded-[24px] px-3.5 py-2.5"
        style={{
          backgroundColor: 'var(--wb-composer-bg, var(--md-sys-color-surface-container-high))',
          border: `1px solid ${
            isDragOver && !paneDropManaged
              ? 'var(--md-sys-color-primary)'
              : isFocused
                ? 'var(--md-sys-color-outline)'
                : 'var(--md-sys-color-outline-variant)'
          }`,
        }}
      >
        {(sending || isUploading || isWorking) && (
          <ProcessingGlow isLight={isLight} reducedMotion={reducedMotion} />
        )}
        {/* Pure-Opacity Drag Overlay (ZERO filter / backdrop-filter blur) */}
        {!paneDropManaged && (
          <div
            aria-hidden={!isDragOver}
            className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-2 rounded-[23px] text-[13px] font-medium"
            style={{
              backgroundColor: 'var(--md-sys-color-primary-container)',
              color: 'var(--md-sys-color-on-primary-container)',
              border: '1.5px dashed var(--md-sys-color-primary)',
              opacity: isDragOver ? 0.96 : 0,
              transition: reducedMotion ? 'none' : 'opacity 140ms ease',
            }}
          >
            <Upload size={16} />
            <span>松开添加图片或文件（最多 8 个，单个 ≤ 10MB）</span>
          </div>
        )}

        {/* Slim Supersede Banner */}
        <AnimatePresence initial={false}>
          {supersedeTarget && (
            <motion.div
              initial={reducedMotion ? false : { opacity: 0, y: 4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={reducedMotion ? undefined : { opacity: 0, y: 4 }}
              transition={{ duration: reducedMotion ? 0 : 0.15 }}
              className="mb-2 flex items-center justify-between gap-2 rounded-[12px] px-3 py-1.5 text-[12px]"
              style={{
                backgroundColor: 'var(--md-sys-color-secondary-container)',
                color: 'var(--md-sys-color-on-secondary-container)',
              }}
            >
              <span className="truncate">
                更新原简报：
                {cleanHumanBriefText(supersedeTarget.body).slice(0, 52)}
              </span>
              <button
                type="button"
                onClick={() => onClearSupersede()}
                className="shrink-0 rounded-[10px] p-0.5 hover:opacity-80"
                aria-label="取消更新"
              >
                <X size={14} />
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Top Attachment Tray (56x56 Image Thumbnails + File/Snippet Pill Chips) */}
        {draftAttachments.length > 0 && (
          <div
            data-testid="composer-attachment-tray"
            className="mb-2 flex flex-wrap items-center gap-2 pt-0.5"
          >
            {draftAttachments.map((item) => {
              const imgSrc = item.previewUrl || item.attachment?.url;
              if (item.kind === 'image' && imgSrc) {
                return (
                  <div
                    key={item.localId}
                    className="group relative h-14 w-14 shrink-0 overflow-hidden rounded-[12px] border"
                    style={{
                      borderColor: 'var(--md-sys-color-outline-variant)',
                      backgroundColor:
                        'var(--md-sys-color-surface-container-lowest)',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setPreviewItem(item)}
                      className="block h-full w-full"
                      title={`${item.label} · 点击放大预览`}
                    >
                      <img
                        src={imgSrc}
                        alt={item.label}
                        className="h-full w-full object-cover"
                      />
                    </button>

                    {item.status === 'uploading' && (
                      <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-black/45">
                        <Loader2
                          size={16}
                          className="wb-animate-spin text-white"
                        />
                      </div>
                    )}
                    {item.status === 'failed' && <button type="button" onClick={() => void retryDraftItem(item)} className="absolute inset-x-0 bottom-0 bg-black/75 text-[11px] text-white" aria-label={`重试上传 ${item.label}`}>重试</button>}

                    <button
                      type="button"
                      onClick={() => removeDraftItem(item.localId)}
                      aria-label={`移除 ${item.label}`}
                      className="absolute right-1 top-1 flex h-4.5 w-4.5 items-center justify-center rounded-full bg-black/65 text-white opacity-90 transition-opacity hover:opacity-100"
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              }

              const Icon =
                item.kind === 'snippet'
                  ? Code2
                  : item.attachment?.path
                    ? FileCode2
                    : FileText;

              return (
                <div
                  key={item.localId}
                  className="inline-flex max-w-[260px] items-center gap-1.5 rounded-[12px] border py-1 pl-2.5 pr-1.5 text-[12px]"
                  style={{
                    backgroundColor:
                      'var(--md-sys-color-surface-container-lowest)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                >
                  {item.status === 'uploading' ? (
                    <Loader2
                      size={13}
                      className="wb-animate-spin shrink-0"
                      style={{ color: 'var(--md-sys-color-primary)' }}
                    />
                  ) : (
                    <Icon
                      size={13}
                      className="shrink-0"
                      style={{ color: 'var(--md-sys-color-primary)' }}
                    />
                  )}
                  <button
                    type="button"
                    disabled={!item.snippetContent}
                    onClick={() => {
                      if (item.snippetContent) setPreviewItem(item);
                    }}
                    className="min-w-0 flex-1 truncate text-left font-medium disabled:cursor-default"
                    title={
                      item.attachment?.path
                        ? `工作区引用：${item.attachment.path}`
                        : item.label
                    }
                  >
                    {item.label}
                  </button>
                  {item.sizeBytes && item.kind !== 'snippet' ? (
                    <span
                      className="wb-mono shrink-0 text-[10.5px]"
                      style={{
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {formatByteSize(item.sizeBytes)}
                    </span>
                  ) : null}
                  {item.status === 'failed' && <button type="button" onClick={() => void retryDraftItem(item)} className="font-medium underline" style={{ color: 'var(--md-sys-color-error)' }}>重试</button>}
                  <button
                    type="button"
                    onClick={() => removeDraftItem(item.localId)}
                    aria-label={`移除 ${item.label}`}
                    className="m3-interactive flex h-5 w-5 shrink-0 items-center justify-center rounded-full"
                    style={{
                      color: 'var(--md-sys-color-on-surface-variant)',
                    }}
                  >
                    <X size={12} />
                  </button>
                </div>
              );
            })}
          </div>
        )}

        {/* Inline Attachment Validation Notice */}
        {composerError && (
          <div
            className="mb-2 flex items-center justify-between gap-2 rounded-[10px] px-2.5 py-1 text-[12px]"
            style={{
              backgroundColor: 'var(--md-sys-color-error-container)',
              color: 'var(--md-sys-color-on-error-container)',
            }}
          >
            <span className="truncate">{composerError}</span>
            <button
              type="button"
              onClick={() => setComposerError(null)}
              aria-label="关闭提示"
              className="shrink-0 opacity-80 hover:opacity-100"
            >
              <X size={13} />
            </button>
          </div>
        )}

        {(draft.replyTo !== undefined || text.trim() || draftAttachments.length > 0) && <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px]" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
          {draft.replyTo !== undefined && <button type="button" onClick={() => updateRunDraft(runId, (current) => ({ ...current, replyTo: undefined }))} aria-label={`取消回复 #${draft.replyTo}`}>回复 #{draft.replyTo} ×</button>}
          <span className="max-h-20 overflow-y-auto break-words">
            {mentionPreview.members.length ? <>
              {mentionPreview.broadcast ? '广播给 ' : mentionPreview.implicit ? '预计发给 ' : '已提及 '}
              {mentionPreview.members.map(member =>
                `@${getSpeakerName(member.roleId, roles, member.templateRoleId)}（${describeMentionedMember(member)}）`).join('、')}
              。实际唤醒由工作流和会话状态决定。
            </> : mentionPreview.mentionsUser ? '已提及 @user' : '接收对象待工作流确认'}
          </span>
        </div>}
        {/* Input Row */}
        <div className="wb-composer-row relative flex items-end gap-1.5">
          <button
            type="button"
            data-testid="composer-attach-btn"
            onClick={() => fileInputRef.current?.click()}
            className="m3-interactive flex h-9 w-9 shrink-0 items-center justify-center rounded-[18px]"
            style={{
              color: 'var(--md-sys-color-on-surface-variant)',
            }}
            title="添加图片或本地文件（支持 Ctrl+V 粘贴与拖拽）"
            aria-label="添加附件"
          >
            <Paperclip size={17} />
          </button>

          <button
            type="button"
            onClick={handleToggleAtButton}
            aria-expanded={mentionMenuOpen}
            className="m3-interactive flex h-9 w-9 shrink-0 items-center justify-center rounded-[18px]"
            style={{
              backgroundColor: mentionMenuOpen
                ? 'var(--md-sys-color-secondary-container)'
                : 'transparent',
              color: mentionMenuOpen
                ? 'var(--md-sys-color-on-secondary-container)'
                : 'var(--md-sys-color-on-surface-variant)',
            }}
            title="提及成员或引用工作区文件 (@)"
            aria-label="提及成员或工作区文件"
          >
            <AtSign size={17} />
          </button>

          <textarea
            ref={textareaRef}
            value={text}
            onSelect={(e) => selectionByRun.set(runId, [e.currentTarget.selectionStart, e.currentTarget.selectionEnd])}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              syncAtTriggerFromInput(
                e.currentTarget.value,
                e.currentTarget.selectionStart,
              );
            }}
            onChange={(e) => {
              const val = e.target.value;
              setText(val);
              if (!isComposingRef.current) {
                syncAtTriggerFromInput(val, e.target.selectionStart);
              }
            }}
            onPaste={(e) => {
              const dt = e.clipboardData;
              if (!dt) return;

              // 1. Clipboard files / pasted screenshots take priority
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

              // 2. Fold super-long pasted text/logs/code into a clean snippet chip
              const pasted = dt.getData('text/plain');
              if (pasted) {
                const lineCount = pasted.split(/\r?\n/).length;
                if (
                  pasted.length >= LONG_PASTE_CHAR_THRESHOLD ||
                  lineCount >= LONG_PASTE_LINE_THRESHOLD
                ) {
                  e.preventDefault();
                  void foldLongPasteAsSnippet(pasted);
                }
              }
            }}
            onFocus={() => setIsFocused(true)}
            onBlur={() => setIsFocused(false)}
            rows={1}
            placeholder={
              supersedeTarget
                ? '输入更新后的简报内容…'
                : isEmptySession
                  ? '描述需求，按 Enter 发送…'
                  : '输入消息，@ 提及成员或文件…'
            }
            aria-label="输入消息，可 @ 提及成员或文件，支持粘贴或拖入文件"
            className="wb-plain-input min-h-[24px] min-w-0 flex-1 resize-none bg-transparent py-1.5 text-[14px] leading-[1.5] outline-none focus:outline-none focus-visible:outline-none"
            style={{
              color: 'var(--md-sys-color-on-surface)',
              maxHeight: expanded ? 420 : 136,
              outline: 'none',
              boxShadow: 'none',
            }}
            onKeyDown={(e) => {
              // Strictly protect CJK IME composition state
              if (e.nativeEvent.isComposing || isComposingRef.current) {
                return;
              }

              if (mentionMenuOpen) {
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setMentionMenuOpen(false);
                  setAtTrigger(null);
                  return;
                }
                if (candidates.length > 0) {
                  if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setActiveCandidateIdx((i) => (i + 1) % candidates.length);
                    return;
                  }
                  if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setActiveCandidateIdx(
                      (i) => (i - 1 + candidates.length) % candidates.length,
                    );
                    return;
                  }
                  if (e.key === 'Enter' || e.key === 'Tab') {
                    e.preventDefault();
                    const picked =
                      candidates[activeCandidateIdx] ?? candidates[0];
                    if (picked) selectCandidate(picked);
                    return;
                  }
                }
              }

              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
              }
            }}
          />

          {(expanded || text.length > 150 || text.split('\n').length > 3) && <button type="button" onClick={() => setExpanded((value) => !value)} aria-label={expanded ? '收起输入框' : '展开输入框'} aria-pressed={expanded} className="m3-interactive flex h-9 w-9 shrink-0 items-center justify-center rounded-full" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>{expanded ? <Minimize2 size={15} /> : <Maximize2 size={15} />}</button>}

          {isWorking && onStopRun && !showStopButton ? (
            <button type="button" onClick={() => void handleStop()} disabled={stopping} aria-label="停止当前执行" title="停止当前执行，保留草稿" className="m3-interactive flex h-9 w-9 shrink-0 items-center justify-center rounded-full" style={{ color: 'var(--md-sys-color-error)' }}><Square size={13} fill="currentColor" /></button>
          ) : null}
          {showStopButton ? (
            <button
              type="button"
              data-testid="chat-stop-run"
              disabled={stopping}
              onClick={() => void handleStop()}
              className="wb-compose-action m3-interactive inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[18px] px-4 text-[13px] font-medium disabled:opacity-60"
              style={{
                backgroundColor: 'var(--md-sys-color-error-container)',
                color: 'var(--md-sys-color-on-error-container)',
              }}
              title="立即停止本会话的后台派发与当前执行回合"
            >
              {stopping ? (
                <Loader2 size={14} className="wb-animate-spin" />
              ) : (
                <Square size={12} fill="currentColor" />
              )}
              <span>停止</span>
            </button>
          ) : showRecoverButton ? (
            <button
              type="button"
              data-testid="chat-recover-run"
              disabled={recovering}
              onClick={() => void handleRecover()}
              className="wb-compose-action m3-interactive inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[18px] px-4 text-[13px] font-medium disabled:opacity-60"
              style={{
                backgroundColor: 'var(--md-sys-color-primary-container)',
                color: 'var(--md-sys-color-on-primary-container)',
              }}
              title={
                interruptedReason
                  ? `${interruptedReason} · 点击校准状态并唤醒负责人恢复推进`
                  : '会话已中断或暂停，点击校准成员状态并唤醒负责人统筹续跑'
              }
            >
              <RotateCcw
                size={14}
                className={recovering ? 'wb-animate-spin' : ''}
              />
              <span>{recovering ? '恢复中…' : '恢复进程'}</span>
            </button>
          ) : (
            <button
              type="button"
              data-testid="chat-send-message"
              disabled={sending || isUploading || hasFailedAttachment || !hasSendableContent}
              onClick={() => void handleSubmit()}
              className="wb-compose-action m3-interactive inline-flex h-9 shrink-0 items-center gap-1.5 rounded-[18px] px-4 text-[13px] font-medium disabled:opacity-40"
              style={{
                backgroundColor: 'var(--md-sys-color-primary)',
                color: 'var(--md-sys-color-on-primary)',
              }}
            >
              {sending || isUploading ? (
                <Loader2 size={14} className="wb-animate-spin" />
              ) : (
                <ArrowUp size={15} strokeWidth={2.3} />
              )}
              <span>{isUploading ? '上传中' : '发送'}</span>
            </button>
          )}
        </div>
      </div>
      </div>

      {/* Pure GPU Draft Preview Modal (Image or Folded Snippet) */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {previewItem && (
              <div
                className="fixed inset-0 z-[80] flex items-center justify-center p-6"
                role="dialog"
                aria-modal="true"
                aria-label={previewItem.label}
              >
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: reducedMotion ? 0 : 0.15 }}
                  onClick={() => setPreviewItem(null)}
                  className="absolute inset-0"
                  style={{ backgroundColor: 'rgb(0 0 0 / 0.8)' }}
                />

                <motion.div
                  initial={
                    reducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.96 }
                  }
                  animate={{ opacity: 1, scale: 1 }}
                  exit={
                    reducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.97 }
                  }
                  transition={{ duration: reducedMotion ? 0 : 0.18 }}
                  className="relative z-10 flex max-h-[82vh] max-w-[86vw] flex-col items-center"
                >
                  <button
                    type="button"
                    onClick={() => setPreviewItem(null)}
                    className="mb-2 self-end rounded-full bg-white/15 p-2 text-white hover:bg-white/25"
                    aria-label="关闭预览"
                  >
                    <X size={18} />
                  </button>

                  {previewItem.kind === 'image' &&
                  (previewItem.previewUrl || previewItem.attachment?.url) ? (
                    <img
                      src={previewItem.previewUrl || previewItem.attachment?.url}
                      alt={previewItem.label}
                      className="max-h-[75vh] max-w-[84vw] rounded-[14px] object-contain"
                    />
                  ) : (
                    <div
                      className="max-h-[72vh] w-[min(680px,84vw)] overflow-auto rounded-[16px] border p-4"
                      style={{
                        backgroundColor:
                          'var(--md-sys-color-surface-container-lowest)',
                        borderColor: 'var(--md-sys-color-outline-variant)',
                        color: 'var(--md-sys-color-on-surface)',
                      }}
                    >
                      <div className="mb-2 text-[13px] font-medium">
                        {previewItem.label}
                      </div>
                      <pre className="wb-mono m-0 whitespace-pre-wrap break-words text-[12px] leading-relaxed">
                        {previewItem.snippetContent ?? ''}
                      </pre>
                    </div>
                  )}
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}
