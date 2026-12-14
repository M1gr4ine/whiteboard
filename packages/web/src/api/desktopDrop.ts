import { getInvoke, isTauriDesktop } from './tauriHud.ts';

export type DesktopDragEventDetail =
  | { phase: 'enter'; count: number }
  | { phase: 'leave' }
  | { phase: 'drop'; dropId: string; count: number };

export type InspectedDropItem =
  | {
      index: number;
      kind: 'workspace_file';
      label: string;
      relPath: string;
      sizeBytes: number;
    }
  | {
      index: number;
      kind: 'workspace_image';
      label: string;
      relPath: string;
      sizeBytes: number;
      mimeType: string;
    }
  | {
      index: number;
      kind: 'workspace_dir';
      label: string;
      relPath: string;
      fullPath: string;
    }
  | {
      index: number;
      kind: 'external_file';
      label: string;
      sizeBytes: number;
      mimeType?: string | null;
    }
  | {
      index: number;
      kind: 'external_dir';
      label: string;
      fullPath: string;
    }
  | {
      index: number;
      kind: 'error';
      label: string;
      message: string;
    };

export interface InspectDropResult {
  dropId: string;
  items: InspectedDropItem[];
}

export type WorkspaceFileDropItem = Extract<
  InspectedDropItem,
  { kind: 'workspace_file' | 'workspace_image' }
>;

export type ExternalFileDropItem = Extract<
  InspectedDropItem,
  { kind: 'external_file' }
>;

export interface SessionDropPlan {
  workspaceFiles: WorkspaceFileDropItem[];
  externalFiles: ExternalFileDropItem[];
  workspaceDirs: string[];
  externalDirs: string[];
  errors: string[];
  skippedDuplicates: number;
  overflowCount: number;
}

export const DESKTOP_DRAG_EVENT = 'whiteboard-desktop-drag';

export function isDesktopDropWindow(): boolean {
  return (
    typeof window !== 'undefined' &&
    isTauriDesktop() &&
    window.location.pathname === '/' &&
    !window.location.search
  );
}

function invokeDrop<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const invoke = getInvoke();
  if (!invoke || !isDesktopDropWindow()) {
    return Promise.reject(new Error('仅限白板桌面主窗口处理文件拖入'));
  }
  return invoke<T>(command, args).catch((error) => {
    throw error instanceof Error ? error : new Error(String(error));
  });
}

function parseDragDetail(raw: unknown): DesktopDragEventDetail | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.phase === 'enter') {
    const count = typeof obj.count === 'number' && Number.isFinite(obj.count) && obj.count >= 0 ? obj.count : 0;
    return { phase: 'enter', count };
  }
  if (obj.phase === 'leave') {
    return { phase: 'leave' };
  }
  if (obj.phase === 'drop' && typeof obj.dropId === 'string' && obj.dropId.length > 0) {
    const count = typeof obj.count === 'number' && Number.isFinite(obj.count) && obj.count >= 0 ? obj.count : 0;
    return { phase: 'drop', dropId: obj.dropId, count };
  }
  return null;
}

export function subscribeDesktopDrag(
  listener: (detail: DesktopDragEventDetail) => void,
): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const detail = parseDragDetail((event as CustomEvent<unknown>).detail);
    if (detail) listener(detail);
  };
  window.addEventListener(DESKTOP_DRAG_EVENT, handler);
  return () => {
    window.removeEventListener(DESKTOP_DRAG_EVENT, handler);
  };
}

export function inspectDroppedPaths(
  dropId: string,
  workspaceCwd?: string | null,
): Promise<InspectDropResult> {
  return invokeDrop<InspectDropResult>('inspect_dropped_paths', {
    dropId,
    workspaceCwd: workspaceCwd?.trim() || null,
  });
}

export async function readDroppedFile(
  dropId: string,
  index: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const raw = await invokeDrop<ArrayBuffer | ArrayBufferView | number[]>(
    'read_dropped_file',
    { dropId, index },
  );
  if (raw instanceof ArrayBuffer) {
    return new Uint8Array(raw);
  }
  if (ArrayBuffer.isView(raw)) {
    const copy = new Uint8Array(raw.byteLength);
    copy.set(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength));
    return copy;
  }
  if (Array.isArray(raw)) {
    return Uint8Array.from(raw);
  }
  throw new Error('读取拖入文件响应格式异常');
}

export async function discardDroppedPaths(dropId: string): Promise<void> {
  if (!isDesktopDropWindow()) return;
  try {
    await invokeDrop<void>('discard_dropped_paths', { dropId });
  } catch {
    // Ticket may have already expired or been discarded.
  }
}

export function makeAttachmentId(): string {
  const bytes = new Uint8Array(6);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `att_${hex}`;
}

export function planSessionDrop(
  items: readonly InspectedDropItem[],
  existingRelPaths: ReadonlySet<string>,
  remainingSlots: number,
): SessionDropPlan {
  const plan: SessionDropPlan = {
    workspaceFiles: [],
    externalFiles: [],
    workspaceDirs: [],
    externalDirs: [],
    errors: [],
    skippedDuplicates: 0,
    overflowCount: 0,
  };

  const seenRelPaths = new Set<string>(existingRelPaths);
  const seenDirs = new Set<string>();
  let slots = Math.max(0, remainingSlots);

  for (const item of items) {
    if (item.kind === 'workspace_file' || item.kind === 'workspace_image') {
      if (seenRelPaths.has(item.relPath)) {
        plan.skippedDuplicates += 1;
        continue;
      }
      if (slots <= 0) {
        plan.overflowCount += 1;
        continue;
      }
      seenRelPaths.add(item.relPath);
      slots -= 1;
      plan.workspaceFiles.push(item);
      continue;
    }

    if (item.kind === 'external_file') {
      if (slots <= 0) {
        plan.overflowCount += 1;
        continue;
      }
      slots -= 1;
      plan.externalFiles.push(item);
      continue;
    }

    if (item.kind === 'workspace_dir') {
      const normalized = item.relPath === '.' ? './' : `${item.relPath.replace(/\/+$/, '')}/`;
      if (!seenDirs.has(normalized)) {
        seenDirs.add(normalized);
        plan.workspaceDirs.push(normalized);
      }
      continue;
    }

    if (item.kind === 'external_dir') {
      plan.externalDirs.push(item.label);
      continue;
    }

    plan.errors.push(`「${item.label}」${item.message}`);
  }

  return plan;
}

export function appendDirReferencesToText(
  currentText: string,
  dirPaths: readonly string[],
): string {
  const toInsert = dirPaths
    .map((dir) => `\`${dir}\``)
    .filter((token) => !currentText.includes(token));
  if (toInsert.length === 0) return currentText;
  const chunk = toInsert.join(' ');
  if (!currentText) return `${chunk} `;
  const separator = /[\s\n]$/.test(currentText) ? '' : ' ';
  return `${currentText}${separator}${chunk} `;
}

export function formatDropFeedback(
  plan: SessionDropPlan,
  maxAttachments: number,
): string | null {
  const parts: string[] = [];
  if (plan.overflowCount > 0) {
    parts.push(`超出单条消息上限（最多 ${maxAttachments} 个附件），已跳过 ${plan.overflowCount} 个文件`);
  }
  if (plan.errors.length > 0) {
    parts.push(plan.errors.slice(0, 2).join('；') + (plan.errors.length > 2 ? ` 等 ${plan.errors.length} 个文件` : ''));
  }
  if (plan.externalDirs.length > 0) {
    const names = plan.externalDirs.slice(0, 2).map((name) => `「${name}」`).join('、');
    parts.push(`暂不支持直接拖入工作区外文件夹 ${names}（请拖入具体文件，或在新建会话时拖入项目目录）`);
  }
  const addedAnything =
    plan.workspaceFiles.length > 0 ||
    plan.externalFiles.length > 0 ||
    plan.workspaceDirs.length > 0;
  if (!addedAnything && parts.length === 0 && plan.skippedDuplicates > 0) {
    parts.push('所拖入的工作区文件已在附件栏中');
  }
  return parts.length > 0 ? parts.join('；') : null;
}

export function extractBrowserDroppedFiles(dataTransfer: DataTransfer): {
  files: File[];
  ignoredDirCount: number;
} {
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : [];
  if (items.length > 0) {
    const files: File[] = [];
    let ignoredDirCount = 0;
    for (const item of items) {
      if (item.kind !== 'file') continue;
      const entry =
        typeof (item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }).webkitGetAsEntry === 'function'
          ? (item as DataTransferItem & { webkitGetAsEntry: () => { isDirectory?: boolean } | null }).webkitGetAsEntry()
          : null;
      if (entry?.isDirectory) {
        ignoredDirCount += 1;
        continue;
      }
      const file = item.getAsFile();
      if (file) files.push(file);
    }
    if (files.length > 0 || ignoredDirCount > 0) {
      return { files, ignoredDirCount };
    }
  }
  return {
    files: dataTransfer.files ? Array.from(dataTransfer.files) : [],
    ignoredDirCount: 0,
  };
}
