import type { BoardDeltaEvent } from '@whiteboard/protocol';
import { proposalMarkdown } from './exportMarkdown.ts';
import { cleanHumanBriefText, isLongBoardText } from './planText.ts';
import { getInvoke, isTauriDesktop } from './tauriHud.ts';

export interface PlanArchiveOptions {
  enabled: boolean;
  location: 'app' | 'documents';
  retentionDays: 0 | 7 | 30 | 90;
}

export interface PlanArchiveSettings extends PlanArchiveOptions {
  directory: string;
}

export function isPlanArchiveWindow(): boolean {
  return isTauriDesktop() && window.location.pathname === '/' && !window.location.search;
}

async function invokeArchive<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const invoke = getInvoke();
  if (!invoke || !isPlanArchiveWindow()) throw new Error('仅限白板桌面主窗口');
  return invoke<T>(command, args);
}

// The sidecar port may change across launches. Keep preferences in the desktop
// shell and share the in-flight read between settings and the SSE subscriber.
let settings: Promise<PlanArchiveSettings> | undefined;
let enabledSince = 0;

export function getPlanArchiveSettings(): Promise<PlanArchiveSettings> {
  return settings ??= invokeArchive<PlanArchiveSettings>('get_plan_archive_settings')
    .catch(error => { settings = undefined; throw error; });
}

export async function setPlanArchiveSettings(options: PlanArchiveOptions) {
  const previous = await getPlanArchiveSettings();
  const requestedAt = Date.now();
  const saved = await invokeArchive<PlanArchiveSettings>('set_plan_archive_settings', { options });
  if (saved.enabled && !previous.enabled) enabledSince = requestedAt;
  settings = Promise.resolve(saved);
  return saved;
}

export function cleanupPlanArchive(): Promise<number> {
  return invokeArchive<number>('cleanup_plan_archive');
}

export async function archivePlanDelta(event: BoardDeltaEvent): Promise<void> {
  // DecisionRequested and PostSuperseded each accompany a PostCreated.
  if (event.type !== 'PostCreated' && event.type !== 'PostEdited') return;
  const { post, runId } = event;
  if (!isPlanArchiveWindow() || runId !== post.runId || post.isDeadChain ||
      post.supersededBySeq != null || (post.status !== 'active' && post.status !== 'edited') ||
      (post.expiresAtMs != null && post.expiresAtMs <= Date.now())) return;
  if (post.kind !== 'deliverable' && !(post.kind === 'decision' && post.decision)) return;
  // Ignore buffered events from a disconnect that predates the opt-in.
  if (!(await getPlanArchiveSettings()).enabled || event.timestampMs < enabledSince) return;
  if (post.kind === 'deliverable' && !isLongBoardText(cleanHumanBriefText(post.body))) return;
  await invokeArchive('archive_plan', { runId, seq: post.seq, markdown: proposalMarkdown(post) });
}
