import type { BoardAttachment } from '@whiteboard/protocol';

export interface DraftAttachmentItem {
  localId: string;
  status: 'uploading' | 'ready' | 'failed';
  kind: 'image' | 'file' | 'snippet';
  label: string;
  sizeBytes?: number;
  previewUrl?: string;
  snippetContent?: string;
  file?: File;
  attachment?: BoardAttachment;
}

export interface RunDraft {
  text: string;
  attachments: DraftAttachmentItem[];
  replyTo?: number;
}

const emptyDraft: RunDraft = { text: '', attachments: [] };
const drafts = new Map<string, RunDraft>();
const listeners = new Set<() => void>();

export function getRunDraft(runId: string): RunDraft {
  return drafts.get(runId) ?? emptyDraft;
}

export function subscribeDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function updateRunDraft(runId: string, update: (current: RunDraft) => RunDraft): void {
  const next = update(getRunDraft(runId));
  if (!next.text && next.attachments.length === 0 && next.replyTo === undefined) drafts.delete(runId);
  else drafts.set(runId, next);
  listeners.forEach((listener) => listener());
}
