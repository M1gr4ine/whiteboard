import path from 'node:path';
import type {
  LiveActivitySseEvent,
  LiveStepKind,
  MemberLiveActivity,
  MemberLiveStep,
} from '@whiteboard/protocol';
import type { DriverProgressEvent } from './types.js';

const MAX_THOUGHT_CHARS = 120;
const MAX_TARGET_CHARS = 120;
const MAX_STEPS_PER_MEMBER = 10;
const DEFAULT_THROTTLE_MS = 90;

export const COMPOSING_THOUGHT_LINE = '正在汇总结论并生成看板简报…';
export const SPAWNING_THOUGHT_LINE = '正在唤醒会话并加载看板上下文…';
export const REVIEWING_THOUGHT_LINE = '正在复核完成前的未读更新…';

export const STEP_KIND_LABELS: Record<LiveStepKind, string> = {
  read: '读取',
  search: '搜索',
  edit: '编辑',
  command: '命令',
  tool: '工具',
};

function truncateText(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Normalizes file paths or command arguments relative to `workspaceCwd` and strips
 * private tokens/newlines so live tool trails remain compact and readable.
 */
export function normalizeStepTarget(
  kind: LiveStepKind,
  rawTarget: string,
  workspaceCwd: string,
): string {
  const cleaned = rawTarget
    .replace(/\back_[a-f0-9]{12,}\b/gi, '[token]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return STEP_KIND_LABELS[kind];

  const resolvedRoot = path.resolve(workspaceCwd);

  if (kind === 'command') {
    // Strip leading `cd <workspace> &&` boilerplate when present
    const normalizedCmd = cleaned.replace(
      /^(?:cd|Set-Location)\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*/i,
      '',
    );
    return truncateText(normalizedCmd || cleaned, MAX_TARGET_CHARS);
  }

  // Handle comma-separated paths (e.g. multi-file edits)
  if (cleaned.includes(', ')) {
    const parts = cleaned
      .split(', ')
      .map((part) => normalizeSinglePath(part, resolvedRoot))
      .filter(Boolean);
    if (parts.length > 0) {
      return truncateText(parts.join(', '), MAX_TARGET_CHARS);
    }
  }

  return truncateText(normalizeSinglePath(cleaned, resolvedRoot), MAX_TARGET_CHARS);
}

function normalizeSinglePath(candidate: string, resolvedRoot: string): string {
  const trimmed = candidate.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return '';
  if (!/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(trimmed)) {
    return trimmed.replace(/\\/g, '/');
  }

  const normalizedCandidate = path.resolve(trimmed);
  const cmpRoot = process.platform === 'win32' ? resolvedRoot.toLowerCase() : resolvedRoot;
  const cmpCand = process.platform === 'win32' ? normalizedCandidate.toLowerCase() : normalizedCandidate;

  if (cmpCand === cmpRoot) return '.';
  const sep = process.platform === 'win32' ? '\\' : path.sep;
  if (cmpCand.startsWith(cmpRoot.endsWith(sep) ? cmpRoot : `${cmpRoot}${sep}`)) {
    const rel = normalizedCandidate.slice(resolvedRoot.length).replace(/^[\\/]+/, '');
    return rel ? rel.replace(/\\/g, '/') : '.';
  }
  return trimmed.replace(/\\/g, '/');
}

/**
 * Extracts a single clean, safe thought headline (`<= 120` chars) from streaming
 * agent reasoning or commentary, stripping code fences, receipts, tokens, and
 * pure `@mention` routing lines.
 */
export function sanitizeThoughtLine(rawText: string): string {
  if (!rawText) return '';

  // Strip `<details>...</details>`, closed code blocks, and trailing unclosed code fences
  const stripped = rawText
    .replace(/<details[\s\S]*?<\/details>/gi, '\n')
    .replace(/```[\s\S]*?```/g, '\n')
    .replace(/```[\s\S]*$/g, '\n')
    .replace(/\back_[a-f0-9]{12,}\b/gi, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

  const lines = stripped.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    let line = lines[i].trim();
    if (!line) continue;
    if (/^[-*_]{3,}$/.test(line)) continue;
    if (/^\|.*\|$/.test(line)) continue;
    if (/^<\/?(?:details|summary)[^>]*>$/i.test(line)) continue;
    if (/whiteboard-receipt|pullAckToken/i.test(line)) continue;
    if (/^\{\s*"action"\s*:/.test(line)) continue;
    if (/^(?:(?:@[a-z0-9][a-z0-9_-]{0,23}|at-all)\s*)+$/i.test(line)) continue;

    // Strip markdown heading / list / quote markers and inline bold/code ticks
    line = line
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:[-*+]\s+|\d+\.\s+|>\s+)/, '')
      .replace(/\*\*([^*\n]+)\*\*/g, '$1')
      .replace(/`([^`\n]+)`/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();

    if (!line) continue;
    return truncateText(line, MAX_THOUGHT_CHARS);
  }

  return '';
}

function cloneActivity(activity: MemberLiveActivity): MemberLiveActivity {
  return {
    ...activity,
    steps: activity.steps.map((step) => ({ ...step })),
  };
}

interface HubEntry {
  workspaceCwd: string;
  activity: MemberLiveActivity;
  timer: NodeJS.Timeout | null;
}

export interface LiveActivityHubOptions {
  throttleMs?: number;
  now?: () => number;
}

/**
 * Pure in-memory hub tracking live per-member thinking headlines and tool steps
 * with trailing throttling. Never writes to SQLite.
 */
export class LiveActivityHub {
  private readonly entries = new Map<string, HubEntry>();
  private readonly listeners = new Set<(event: LiveActivitySseEvent) => void>();
  private readonly throttleMs: number;
  private readonly now: () => number;

  constructor(options: LiveActivityHubOptions = {}) {
    this.throttleMs = options.throttleMs ?? DEFAULT_THROTTLE_MS;
    this.now = options.now ?? (() => Date.now());
  }

  private key(runId: string, roleId: string): string {
    return `${runId}\0${roleId}`;
  }

  private emit(event: LiveActivitySseEvent): void {
    for (const listener of Array.from(this.listeners)) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from driver turns
      }
    }
  }

  private scheduleEmit(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (this.throttleMs <= 0) {
      this.emit({ type: 'upsert', activity: cloneActivity(entry.activity) });
      return;
    }
    if (entry.timer) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const latest = this.entries.get(key);
      if (!latest) return;
      this.emit({ type: 'upsert', activity: cloneActivity(latest.activity) });
    }, this.throttleMs);
    entry.timer.unref();
  }

  subscribe(listener: (event: LiveActivitySseEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  listSnapshot(runId?: string | null): MemberLiveActivity[] {
    const result: MemberLiveActivity[] = [];
    for (const entry of this.entries.values()) {
      if (runId && entry.activity.runId !== runId) continue;
      result.push(cloneActivity(entry.activity));
    }
    result.sort((a, b) => a.startedAtMs - b.startedAtMs);
    return result;
  }

  beginTurn(
    runId: string,
    roleId: string,
    workspaceCwd: string,
    thoughtLine = SPAWNING_THOUGHT_LINE,
  ): void {
    const k = this.key(runId, roleId);
    const prev = this.entries.get(k);
    if (prev?.timer) {
      clearTimeout(prev.timer);
      prev.timer = null;
    }
    const ts = this.now();
    const activity: MemberLiveActivity = {
      runId,
      roleId,
      startedAtMs: ts,
      updatedAtMs: ts,
      phase: 'spawning',
      thoughtLine: sanitizeThoughtLine(thoughtLine) || SPAWNING_THOUGHT_LINE,
      steps: [],
      totalSteps: 0,
    };
    this.entries.set(k, { workspaceCwd, activity, timer: null });
    // Immediate emit on initial spawning so the UI opens promptly
    this.emit({ type: 'upsert', activity: cloneActivity(activity) });
  }

  markThinking(runId: string, roleId: string, thoughtLine: string): void {
    const k = this.key(runId, roleId);
    const entry = this.entries.get(k);
    if (!entry) return;
    if (entry.activity.phase !== 'spawning') return;
    const clean = sanitizeThoughtLine(thoughtLine);
    entry.activity.phase = 'thinking';
    if (clean) {
      entry.activity.thoughtLine = clean;
    }
    entry.activity.updatedAtMs = this.now();
    this.scheduleEmit(k);
  }

  setReviewing(runId: string, roleId: string): void {
    const k = this.key(runId, roleId);
    const entry = this.entries.get(k);
    if (!entry) return;
    entry.activity.phase = 'thinking';
    entry.activity.thoughtLine = REVIEWING_THOUGHT_LINE;
    entry.activity.updatedAtMs = this.now();
    this.scheduleEmit(k);
  }

  applyProgress(runId: string, roleId: string, event: DriverProgressEvent): void {
    const k = this.key(runId, roleId);
    const entry = this.entries.get(k);
    if (!entry) return;
    const ts = this.now();
    const { activity, workspaceCwd } = entry;
    activity.updatedAtMs = ts;

    switch (event.type) {
      case 'thought': {
        const clean = sanitizeThoughtLine(event.text);
        if (!clean) return;
        activity.thoughtLine = clean;
        const hasRunningStep = activity.steps.some((s) => s.status === 'running');
        if (!hasRunningStep) {
          activity.phase = 'thinking';
        }
        break;
      }
      case 'step_started': {
        const target = normalizeStepTarget(event.kind, event.target, workspaceCwd);
        const label = event.label?.trim() || STEP_KIND_LABELS[event.kind];
        const existing = activity.steps.find((s) => s.id === event.stepId);
        if (existing) {
          existing.kind = event.kind;
          existing.label = label;
          existing.target = target;
          existing.status = 'running';
          existing.updatedAtMs = ts;
        } else {
          const nextStep: MemberLiveStep = {
            id: event.stepId,
            kind: event.kind,
            label,
            target,
            status: 'running',
            updatedAtMs: ts,
          };
          activity.totalSteps += 1;
          activity.steps = [...activity.steps, nextStep].slice(-MAX_STEPS_PER_MEMBER);
        }
        activity.phase = 'tool';
        break;
      }
      case 'step_updated': {
        const existing = activity.steps.find((s) => s.id === event.stepId);
        if (existing) {
          if (event.kind) existing.kind = event.kind;
          if (event.label?.trim()) existing.label = event.label.trim();
          if (event.target !== undefined) {
            existing.target = normalizeStepTarget(
              existing.kind,
              event.target,
              workspaceCwd,
            );
          }
          if (event.status) existing.status = event.status;
          existing.updatedAtMs = ts;
        } else if (event.kind || event.target) {
          const kind = event.kind ?? 'tool';
          const target = normalizeStepTarget(kind, event.target ?? '', workspaceCwd);
          const label = event.label?.trim() || STEP_KIND_LABELS[kind];
          activity.totalSteps += 1;
          activity.steps = [
            ...activity.steps,
            {
              id: event.stepId,
              kind,
              label,
              target,
              status: event.status ?? 'done',
              updatedAtMs: ts,
            },
          ].slice(-MAX_STEPS_PER_MEMBER);
        }
        if (activity.phase === 'spawning') {
          activity.phase = 'tool';
        }
        break;
      }
      case 'composing': {
        activity.phase = 'composing';
        activity.thoughtLine = COMPOSING_THOUGHT_LINE;
        break;
      }
    }

    this.scheduleEmit(k);
  }

  clear(runId: string, roleId: string): void {
    const k = this.key(runId, roleId);
    const entry = this.entries.get(k);
    if (!entry) return;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    this.entries.delete(k);
    this.emit({ type: 'clear', runId, roleId });
  }

  clearRun(runId: string): void {
    const matchingRoleIds: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.activity.runId === runId) {
        matchingRoleIds.push(entry.activity.roleId);
      }
    }
    for (const roleId of matchingRoleIds) {
      this.clear(runId, roleId);
    }
  }

  close(): void {
    for (const entry of this.entries.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
    this.entries.clear();
    this.listeners.clear();
  }
}
