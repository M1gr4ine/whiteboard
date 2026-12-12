import { createContext, useContext } from 'react';
import type {
  AnswerCardRequest,
  AnswerCardResponse,
  BoardAttachment,
  BoardDeltaEvent,
  BoardPostRequest,
  BoardPostResponse,
  BootstrapResponse,
  ClientKind,
  LiveActivitySseEvent,
  MemberLiveActivity,
  RetryRunMemberResponse,
  RunDetail, RunPage, RunPageOptions, SwarmPlanEdit,
  UpdateRunRequest,
  UpdateRunResponse,
} from '@whiteboard/protocol';
import { whiteboardApi, type RecoverRunPayload } from './client.ts';
import { makeCallId } from './format.ts';

export type TransportConnectionState =
  | 'connecting'
  | 'live'
  | 'reconnecting'
  | 'offline';

export interface FetchedAttachmentContent {
  attachmentId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  kind: 'image' | 'text' | 'binary';
  dataUrl?: string;
  textContent?: string;
  workspaceRelPath?: string;
  truncated?: boolean;
}

export interface WhiteboardPanelMeta {
  token: string;
  runId: string;
  client?: ClientKind;
  sessionId?: string;
  workspaceCwd?: string;
}

export interface EmbedPanelBindingState {
  phase: 'initializing' | 'unattached' | 'bound' | 'teardown' | 'error';
  panel: WhiteboardPanelMeta | null;
  message: string | null;
}

export interface DeltaEventMeta {
  isReconnectCatchup: boolean;
}

export type TransportDeltaEvent = BoardDeltaEvent & {
  isReconnectCatchup?: boolean;
};

export interface DeltaSubscriptionHandlers {
  getSinceRevision: () => number | null;
  onConnectionStateChange: (state: TransportConnectionState) => void;
  onDelta: (event: TransportDeltaEvent, meta?: DeltaEventMeta) => void;
  onLiveActivity?: (event: LiveActivitySseEvent) => void;
  onLiveActivitiesSnapshot?: (activities: MemberLiveActivity[]) => void;
  onReconnect: () => void;
  onCatchupStateChange?: (isCatchingUp: boolean) => void;
}

export interface BoardDataTransport {
  readonly mode: 'http' | 'mcp-app';
  readonly canSwitchRuns: boolean;

  getBootstrap(runId?: string | null, paged?: boolean): Promise<BootstrapResponse & { boundRunId?: string | null }>;
  getRunPage?(runId: string, options?: RunPageOptions & { all?: boolean }): Promise<RunPage>;
  editPlan?(runId: string, edit: SwarmPlanEdit): Promise<BoardPostResponse>;
  getRunDetail(runId: string): Promise<RunDetail>;
  subscribeDeltas(handlers: DeltaSubscriptionHandlers): () => void;

  answerDecision(
    runId: string,
    seq: number,
    payload: Pick<
      AnswerCardRequest,
      'selectedOptionIds' | 'freeformText' | 'surface'
    > & { optionLabel?: string },
  ): Promise<AnswerCardResponse>;

  postMessage(
    runId: string,
    input: Omit<BoardPostRequest, 'runId'>,
  ): Promise<BoardPostResponse>;

  updateRun(
    runId: string,
    patch: UpdateRunRequest & { reason?: string },
  ): Promise<UpdateRunResponse & { notice?: string }>;

  recoverRun(runId: string): Promise<RecoverRunPayload>;
  retryMember(runId: string, roleId: string): Promise<RetryRunMemberResponse>;

  fetchAttachment(
    runId: string,
    attachmentId: string,
    att?: BoardAttachment,
    postSeq?: number,
  ): Promise<FetchedAttachmentContent>;

  getBindingState?(): EmbedPanelBindingState;
  subscribeBinding?(
    listener: (state: EmbedPanelBindingState) => void,
  ): () => void;
  subscribeTheme?(listener: (theme: 'dark' | 'light') => void): () => void;
  canSendHostMessage?(): boolean;
  sendHostMessage?(text: string): Promise<boolean>;
  dispose?(): void;
}

export interface ExternalWakeupCandidate {
  runId: string;
  roleId: string;
  seq: number;
  message: string;
}

export function resolveExternalCoordinatorWakeup(params: {
  detail: RunDetail | null;
  panel: WhiteboardPanelMeta | null;
  isReconnectCatchup: boolean;
  lastWokenSeqByRun: ReadonlyMap<string, number>;
}): ExternalWakeupCandidate | null {
  const { detail, panel, isReconnectCatchup, lastWokenSeqByRun } = params;
  if (!detail || isReconnectCatchup || detail.run.status !== 'running') {
    return null;
  }
  if (panel && detail.run.runId !== panel.runId) {
    return null;
  }

  const expectedKey =
    panel?.client && panel?.sessionId
      ? `${panel.client}:${panel.sessionId}`
      : null;
  const externalMember =
    (expectedKey
      ? detail.members.find(
          (m) =>
            m.executionMode === 'external' && m.participantKey === expectedKey,
        )
      : null) ??
    detail.members.find((m) => m.executionMode === 'external') ??
    null;

  if (!externalMember || externalMember.sessionState !== 'idle') {
    return null;
  }

  const seq = externalMember.awaitingExternalSeq ?? null;
  if (
    seq === null ||
    seq <= 0 ||
    seq <= externalMember.lastPulledSeq ||
    externalMember.pointPulledSeqs.includes(seq)
  ) {
    return null;
  }

  if (seq <= (lastWokenSeqByRun.get(detail.run.runId) ?? 0)) {
    return null;
  }

  const post = detail.posts.find((p) => p.seq === seq);
  const snippet = post
    ? (post.summary?.trim() || post.body.trim()).replace(/\s+/g, ' ').slice(0, 120)
    : '';
  const message =
    post && snippet
      ? `[Whiteboard] #${seq} (@${post.authorRole}) 待核对：${snippet}。请调用 whiteboard_read 查看。`
      : `[Whiteboard] #${seq} 有新进展待核对，请调用 whiteboard_read 查看。`;

  return {
    runId: detail.run.runId,
    roleId: externalMember.roleId,
    seq,
    message,
  };
}

const STRUCTURED_ERROR_CODES = new Set<string>([
  'UNREAD_BOARD_UPDATES',
  'ALREADY_PULLED',
  'DECISION_ALREADY_RESOLVED',
  'ROLE_DISABLED_IN_WORKFLOW',
  'STALE_STAGE',
  'UNDO_WINDOW_EXPIRED',
  'IDEMPOTENCY_CONFLICT',
  'CALL_ID_REQUIRED',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const REQUIRED_BOOTSTRAP_ARRAYS = [
  'workflows',
  'roles',
  'providers',
  'offeredProjects',
  'runs',
  'standaloneSessions',
] as const;

function normalizeBootstrapPayload(
  raw: unknown,
  fallbackRunId?: string | null,
): BootstrapResponse & { boundRunId?: string | null } {
  if (
    !isRecord(raw) ||
    typeof raw.revision !== 'number' ||
    !Number.isFinite(raw.revision) ||
    raw.revision < 0 ||
    !REQUIRED_BOOTSTRAP_ARRAYS.every((key) => Array.isArray(raw[key])) ||
    !isRecord(raw.dispatcher) ||
    !isRecord(raw.projection) ||
    (raw.activeRunDetail !== null && !isRecord(raw.activeRunDetail)) ||
    !isRecord(raw.serverInfo) ||
    typeof raw.serverInfo.globalRevision !== 'number'
  ) {
    throw new Error('Invalid bootstrap payload');
  }

  const boundRunId =
    typeof raw.boundRunId === 'string' || raw.boundRunId === null
      ? raw.boundRunId
      : (fallbackRunId ?? undefined);

  return {
    ...(raw as unknown as BootstrapResponse),
    ...(boundRunId !== undefined ? { boundRunId } : {}),
  };
}

/* -------------------------------------------------------------------------- */
/* 1. HttpSseTransport (Main Window, HUD & Browser `?mode=embed`)             */
/* -------------------------------------------------------------------------- */

export interface HttpSseTransportOptions {
  eventSourceFactory?: (url: string) => EventSource;
  timerHost?: {
    setTimeout: (fn: () => void, ms: number) => number;
    clearTimeout: (id: number) => void;
  };
}

export class HttpSseTransport implements BoardDataTransport {
  readonly mode = 'http' as const;
  readonly canSwitchRuns = true;
  private readonly eventSourceFactory: ((url: string) => EventSource) | null;
  private readonly timerHost: {
    setTimeout: (fn: () => void, ms: number) => number;
    clearTimeout: (id: number) => void;
  } | null;

  constructor(options?: HttpSseTransportOptions) {
    this.eventSourceFactory = options?.eventSourceFactory ?? null;
    this.timerHost = options?.timerHost ?? null;
  }

  getBootstrap(runId?: string | null, paged = false) {
    return whiteboardApi.getBootstrap(runId, paged);
  }

  getRunPage = whiteboardApi.getRunPage;
  editPlan = whiteboardApi.editPlan;

  getRunDetail(runId: string): Promise<RunDetail> {
    return whiteboardApi.getRunDetail(runId);
  }

  subscribeDeltas(handlers: DeltaSubscriptionHandlers): () => void {
    const createEs =
      this.eventSourceFactory ??
      (typeof window !== 'undefined' && typeof EventSource !== 'undefined'
        ? (url: string) => new EventSource(url)
        : null);
    const timers =
      this.timerHost ??
      (typeof window !== 'undefined'
        ? {
            setTimeout: (fn: () => void, ms: number) =>
              window.setTimeout(fn, ms),
            clearTimeout: (id: number) => window.clearTimeout(id),
          }
        : null);
    if (!createEs || !timers) {
      return () => {};
    }

    let closed = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;
    let isReconnectCatchup = false;

    const setCatchup = (next: boolean) => {
      if (isReconnectCatchup !== next) {
        isReconnectCatchup = next;
        handlers.onCatchupStateChange?.(next);
      }
    };

    const connect = () => {
      if (closed) return;
      handlers.onConnectionStateChange('connecting');

      const since = handlers.getSinceRevision();
      const sinceParam =
        since !== null ? `?since=${encodeURIComponent(String(since))}` : '';
      const es = createEs(`/events${sinceParam}`);
      source = es;

      es.onopen = () => {
        if (closed || source !== es) return;
        handlers.onConnectionStateChange('live');
      };

      es.addEventListener('synced', () => {
        if (closed || source !== es) return;
        setCatchup(false);
      });
      es.addEventListener('live_activity', (evt) => {
        if (closed || source !== es) return;
        const rawData = (evt as MessageEvent<string>).data;
        if (!rawData) return;
        try {
          const parsed = JSON.parse(rawData) as LiveActivitySseEvent;
          if (parsed && typeof parsed === 'object' && 'type' in parsed) {
            handlers.onLiveActivity?.(parsed);
          }
        } catch {
          // Ignore malformed live_activity SSE frame
        }
      });

      es.onmessage = (evt) => {
        if (closed || source !== es || !evt.data) return;
        try {
          const parsed = JSON.parse(evt.data) as BoardDeltaEvent;
          if (parsed && typeof parsed === 'object' && 'type' in parsed) {
            const eventIsCatchup = isReconnectCatchup;
            const delivered: TransportDeltaEvent = eventIsCatchup
              ? { ...parsed, isReconnectCatchup: true }
              : parsed;
            handlers.onDelta(delivered, { isReconnectCatchup: eventIsCatchup });
          }
        } catch {
          // Ignore non-JSON keepalive comments or heartbeats
        }
      };

      es.onerror = () => {
        if (closed || source !== es) return;
        setCatchup(true);
        handlers.onConnectionStateChange('reconnecting');
        es.close();
        source = null;
        if (reconnectTimer !== null) timers.clearTimeout(reconnectTimer);
        reconnectTimer = timers.setTimeout(() => {
          connect();
          handlers.onReconnect();
        }, 2500);
      };
    };

    connect();

    return () => {
      closed = true;
      if (reconnectTimer !== null) timers.clearTimeout(reconnectTimer);
      if (isReconnectCatchup) {
        isReconnectCatchup = false;
        handlers.onCatchupStateChange?.(false);
      }
      source?.close();
    };
  }

  answerDecision(
    runId: string,
    seq: number,
    payload: Pick<
      AnswerCardRequest,
      'selectedOptionIds' | 'freeformText' | 'surface'
    >,
  ): Promise<AnswerCardResponse> {
    return whiteboardApi.answerDecision(runId, seq, payload);
  }

  postMessage(
    runId: string,
    input: Omit<BoardPostRequest, 'runId'>,
  ): Promise<BoardPostResponse> {
    return whiteboardApi.postMessage(runId, input);
  }

  updateRun(
    runId: string,
    patch: UpdateRunRequest,
  ): Promise<UpdateRunResponse & { notice?: string }> {
    return whiteboardApi.updateRun(runId, patch);
  }

  recoverRun(runId: string): Promise<RecoverRunPayload> {
    return whiteboardApi.recoverRun(runId);
  }

  retryMember(runId: string, roleId: string): Promise<RetryRunMemberResponse> {
    return whiteboardApi.retryMember(runId, roleId);
  }

  async fetchAttachment(
    runId: string,
    attachmentId: string,
    att?: BoardAttachment,
    postSeq?: number,
  ): Promise<FetchedAttachmentContent> {
    const customUrl = att?.url?.trim();
    const baseUrl =
      customUrl ||
      `/api/runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(attachmentId)}`;
    const url =
      !customUrl && postSeq !== undefined
        ? `${baseUrl}?postSeq=${encodeURIComponent(String(postSeq))}`
        : baseUrl;
    const isImage =
      att?.kind === 'image' ||
      Boolean(att?.mimeType?.toLowerCase().startsWith('image/'));
    if (isImage) {
      return {
        attachmentId,
        filename: att?.label || attachmentId,
        mimeType: att?.mimeType || 'image/png',
        sizeBytes: att?.sizeBytes ?? 0,
        kind: 'image',
        dataUrl: url,
        workspaceRelPath: att?.relPath ?? att?.path,
      };
    }

    const text = await whiteboardApi.fetchAttachmentText(url);
    return {
      attachmentId,
      filename: att?.label || attachmentId,
      mimeType: att?.mimeType || 'text/plain',
      sizeBytes: att?.sizeBytes ?? text.length,
      kind: 'text',
      textContent: text,
      workspaceRelPath: att?.relPath ?? att?.path,
    };
  }
}

export const defaultHttpTransport: BoardDataTransport = new HttpSseTransport();

/* -------------------------------------------------------------------------- */
/* 2. McpAppPostMessageTransport (Antigravity App + Codex MCP Apps `ui://`)   */
/* -------------------------------------------------------------------------- */

interface PendingRpcCall {
  timeout: number;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

interface ChangesPayload {
  events?: BoardDeltaEvent[];
  latestRevision?: number;
  hasMore?: boolean;
  resetRequired?: boolean;
  liveActivities?: MemberLiveActivity[];
}

export class McpAppPostMessageTransport implements BoardDataTransport {
  readonly mode = 'mcp-app' as const;
  readonly canSwitchRuns = false;

  private bindingState: EmbedPanelBindingState = {
    phase: 'initializing',
    panel: null,
    message: '正在连接当前会话的白板侧边栏…',
  };

  private readonly bindingListeners = new Set<
    (state: EmbedPanelBindingState) => void
  >();
  private readonly themeListeners = new Set<
    (theme: 'dark' | 'light') => void
  >();
  private readonly pendingCalls = new Map<number | string, PendingRpcCall>();

  private readonly hostWindow: Window | null;
  private nextId = 0;
  private ready = false;
  private closed = false;
  private supportsHostMessage = false;
  private resultTimeout: number | null = null;
  private queuedToolResult: Record<string, unknown> | null = null;
  private lastBootstrapRevision: number | null = null;
  private cleanupResize: (() => void) | null = null;
  private wakePoll: (() => void) | null = null;

  constructor(
    hostWindow: Window | null = typeof window !== 'undefined' ? window : null,
  ) {
    this.hostWindow = hostWindow;
    this.installBridge();
  }

  getBindingState(): EmbedPanelBindingState {
    return this.bindingState;
  }

  subscribeBinding(
    listener: (state: EmbedPanelBindingState) => void,
  ): () => void {
    this.bindingListeners.add(listener);
    listener(this.bindingState);
    return () => {
      this.bindingListeners.delete(listener);
    };
  }

  subscribeTheme(listener: (theme: 'dark' | 'light') => void): () => void {
    this.themeListeners.add(listener);
    return () => {
      this.themeListeners.delete(listener);
    };
  }

  canSendHostMessage(): boolean {
    return this.ready && !this.closed && this.supportsHostMessage;
  }

  async sendHostMessage(text: string): Promise<boolean> {
    const trimmed = text.trim();
    if (!trimmed || !this.canSendHostMessage()) return false;
    try {
      const res = await this.callHost('ui/message', {
        role: 'user',
        content: [{ type: 'text', text: trimmed }],
      });
      if (isRecord(res) && res.isError === true) return false;
      return true;
    } catch {
      return false;
    }
  }

  private setBindingState(next: EmbedPanelBindingState): void {
    this.bindingState = next;
    for (const listener of this.bindingListeners) {
      listener(next);
    }
  }

  private applyHostContext(ctx: unknown): void {
    if (!isRecord(ctx)) return;
    const rawTheme = ctx.theme;
    if (rawTheme === 'light' || rawTheme === 'dark') {
      if (this.hostWindow?.document?.documentElement) {
        const root = this.hostWindow.document.documentElement;
        root.style.setProperty('color-scheme', rawTheme);
        root.classList.remove('dark', 'light');
        root.classList.add(rawTheme);
        root.dataset.theme = rawTheme;
      }
      for (const listener of this.themeListeners) {
        listener(rawTheme);
      }
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    const win = this.hostWindow;
    if (!win || !win.parent || win.parent === win) {
      throw new Error('未检测到 MCP 宿主窗口');
    }
    win.parent.postMessage({ jsonrpc: '2.0', ...payload }, '*');
  }

  private notifyHost(method: string, params: Record<string, unknown> = {}): void {
    try {
      this.sendRaw({ method, params });
    } catch {
      // Ignore notification errors during teardown
    }
  }

  private finishPending(
    id: number | string,
    outcome: { result?: unknown; error?: unknown },
  ): void {
    const req = this.pendingCalls.get(id);
    if (!req) return;
    if (this.hostWindow) {
      this.hostWindow.clearTimeout(req.timeout);
    }
    this.pendingCalls.delete(id);
    if (outcome.error !== undefined) {
      const msg =
        outcome.error instanceof Error
          ? outcome.error.message
          : isRecord(outcome.error) && typeof outcome.error.message === 'string'
            ? outcome.error.message
            : 'MCP 宿主请求失败';
      req.reject(new Error(msg));
    } else {
      req.resolve(outcome.result);
    }
  }

  private callHost(
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const win = this.hostWindow;
    if (!win || this.closed) {
      return Promise.reject(new Error('白板面板已关闭'));
    }
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timeout = win.setTimeout(() => {
        this.finishPending(id, { error: new Error('宿主响应超时，请稍后重试。') });
      }, 30_000);
      this.pendingCalls.set(id, { timeout, resolve, reject });
      try {
        this.sendRaw({ id, method, params });
      } catch (err) {
        this.finishPending(id, { error: err });
      }
    });
  }

  private extractResultText(result: unknown): string | null {
    if (!isRecord(result)) return null;
    const directContent = Array.isArray(result.content)
      ? result.content
      : isRecord(result.result) && Array.isArray(result.result.content)
        ? result.result.content
        : null;
    if (!directContent) return null;
    for (const item of directContent) {
      if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
        const trimmed = item.text.trim();
        if (trimmed) return trimmed;
      }
    }
    return null;
  }

  private readPanelBinding(result: unknown): WhiteboardPanelMeta | null {
    if (!isRecord(result)) return null;
    const meta = isRecord(result._meta)
      ? result._meta
      : isRecord(result.result) && isRecord(result.result._meta)
        ? result.result._meta
        : null;
    const rawPanel = meta && isRecord(meta.whiteboardPanel) ? meta.whiteboardPanel : null;
    if (!rawPanel) return null;

    const token =
      typeof rawPanel.token === 'string' ? rawPanel.token.trim().toLowerCase() : '';
    const runId = typeof rawPanel.runId === 'string' ? rawPanel.runId.trim() : '';
    if (!/^[a-f0-9]{64}$/.test(token) || !runId) {
      return null;
    }

    return {
      token,
      runId,
      ...(typeof rawPanel.client === 'string'
        ? { client: rawPanel.client as ClientKind }
        : {}),
      ...(typeof rawPanel.sessionId === 'string'
        ? { sessionId: rawPanel.sessionId }
        : {}),
      ...(typeof rawPanel.workspaceCwd === 'string'
        ? { workspaceCwd: rawPanel.workspaceCwd }
        : {}),
    };
  }

  private handleToolResult(params: Record<string, unknown>): void {
    const win = this.hostWindow;
    if (this.resultTimeout !== null && win) {
      win.clearTimeout(this.resultTimeout);
      this.resultTimeout = null;
    }

    const nextPanel = this.readPanelBinding(params);
    if (!nextPanel) {
      if (this.bindingState.panel) {
        // Keep existing valid binding if an unrelated tool result notification fires
        return;
      }
      const reason =
        this.extractResultText(params) ||
        '当前会话尚未绑定白板 Swarm 任务。在对话中调用白板技能启动协作后将自动同步。';
      this.setBindingState({
        phase: 'unattached',
        panel: null,
        message: reason,
      });
      return;
    }

    const current = this.bindingState.panel;
    if (
      !current ||
      current.token !== nextPanel.token ||
      current.runId !== nextPanel.runId
    ) {
      this.lastBootstrapRevision = null;
      this.setBindingState({
        phase: 'bound',
        panel: nextPanel,
        message: null,
      });
    }
  }

  private readonly onWindowMessage = (event: MessageEvent): void => {
    const win = this.hostWindow;
    if (!win || event.source !== win.parent) return;
    const message = event.data;
    if (!isRecord(message) || message.jsonrpc !== '2.0') return;

    if (typeof message.method === 'string') {
      const params = isRecord(message.params) ? message.params : {};
      switch (message.method) {
        case 'ui/notifications/tool-result': {
          if (!this.ready) {
            this.queuedToolResult = params;
            return;
          }
          this.handleToolResult(params);
          return;
        }
        case 'ui/notifications/tool-cancelled': {
          if (!this.bindingState.panel) {
            if (this.resultTimeout !== null) {
              win.clearTimeout(this.resultTimeout);
              this.resultTimeout = null;
            }
            this.setBindingState({
              phase: 'unattached',
              panel: null,
              message: '已取消打开白板面板，可在当前对话重新调用打开。',
            });
          }
          return;
        }
        case 'ui/notifications/host-context-changed': {
          this.applyHostContext(params);
          return;
        }
        case 'ui/resource-teardown': {
          this.closed = true;
          this.ready = false;
          if (this.resultTimeout !== null) {
            win.clearTimeout(this.resultTimeout);
            this.resultTimeout = null;
          }
          if (message.id !== undefined) {
            try {
              this.sendRaw({ id: message.id, result: {} });
            } catch {
              // Ignore
            }
          }
          this.setBindingState({
            phase: 'teardown',
            panel: null,
            message: '白板侧边栏已关闭。',
          });
          this.disposeRpcOnly();
          return;
        }
        case 'ping': {
          if (message.id !== undefined) {
            try {
              this.sendRaw({ id: message.id, result: {} });
            } catch {
              // Ignore
            }
          }
          return;
        }
        default:
          return;
      }
    }

    if (
      typeof message.id === 'number' ||
      typeof message.id === 'string'
    ) {
      this.finishPending(message.id, {
        result: message.result,
        error: message.error,
      });
    }
  };

  private installBridge(): void {
    const win = this.hostWindow;
    if (!win) return;

    if (!win.parent || win.parent === win) {
      this.setBindingState({
        phase: 'unattached',
        panel: null,
        message: '请在 Antigravity 或 Codex 会话侧边栏中打开 Whiteboard 看板。',
      });
      return;
    }

    win.addEventListener('message', this.onWindowMessage);

    const reportSize = () => {
      if (this.closed || !this.ready) return;
      const width = Math.max(
        320,
        Math.round(win.document?.documentElement?.clientWidth || win.innerWidth || 440),
      );
      const height = Math.max(
        480,
        Math.round(win.innerHeight || 640),
      );
      this.notifyHost('ui/notifications/size-changed', { width, height });
    };

    let resizeRaf: number | null = null;
    const onResize = () => {
      if (resizeRaf !== null) return;
      resizeRaf = win.requestAnimationFrame(() => {
        resizeRaf = null;
        reportSize();
      });
    };
    win.addEventListener('resize', onResize);
    this.cleanupResize = () => {
      win.removeEventListener('resize', onResize);
      if (resizeRaf !== null) win.cancelAnimationFrame(resizeRaf);
    };

    this.callHost('ui/initialize', {
      appInfo: { name: 'Whiteboard', version: '0.2.2' },
      appCapabilities: {},
      protocolVersion: '2026-01-26',
    })
      .then((res) => {
        if (this.closed) return;
        if (isRecord(res)) {
          this.applyHostContext(res.hostContext);
          this.supportsHostMessage = Boolean(
            isRecord(res.hostCapabilities) && res.hostCapabilities.message,
          );
        }
        this.ready = true;
        this.notifyHost('ui/notifications/initialized', {});
        reportSize();

        if (this.queuedToolResult) {
          const queued = this.queuedToolResult;
          this.queuedToolResult = null;
          this.handleToolResult(queued);
        } else if (!this.bindingState.panel) {
          this.resultTimeout = win.setTimeout(() => {
            this.resultTimeout = null;
            if (!this.bindingState.panel && !this.closed) {
              this.setBindingState({
                phase: 'unattached',
                panel: null,
                message:
                  '当前会话尚未绑定白板 Swarm 任务。在对话中调用白板技能后将自动连接。',
              });
            }
          }, 45_000);
        }
      })
      .catch((err) => {
        if (this.closed) return;
        this.setBindingState({
          phase: 'error',
          panel: null,
          message:
            err instanceof Error
              ? err.message
              : '无法完成 MCP Apps 面板握手，请重新打开侧边栏。',
        });
        this.disposeRpcOnly();
      });
  }

  private disposeRpcOnly(): void {
    const win = this.hostWindow;
    if (win) {
      win.removeEventListener('message', this.onWindowMessage);
      if (this.resultTimeout !== null) {
        win.clearTimeout(this.resultTimeout);
        this.resultTimeout = null;
      }
    }
    this.cleanupResize?.();
    this.cleanupResize = null;
    for (const id of Array.from(this.pendingCalls.keys())) {
      this.finishPending(id, { error: new Error('白板面板已关闭。') });
    }
  }

  dispose(): void {
    this.closed = true;
    this.ready = false;
    this.disposeRpcOnly();
    this.bindingListeners.clear();
    this.themeListeners.clear();
  }

  private async requestUiAction<T>(
    action:
      | 'bootstrap'
      | 'changes'
      | 'answerCard'
      | 'postNote'
      | 'runPage'
      | 'editPlan'
      | 'pauseRun'
      | 'recoverRun'
      | 'retryMember'
      | 'attachment',
    payload: Record<string, unknown> = {},
  ): Promise<T> {
    const panel = this.bindingState.panel;
    if (!panel) {
      throw new Error(
        this.bindingState.message || '当前会话尚未绑定白板任务。',
      );
    }

    const rawResult = await this.callHost('tools/call', {
      name: 'whiteboard_ui_request',
      arguments: {
        token: panel.token,
        action,
        payload,
      },
    });

    if (isRecord(rawResult) && rawResult.isError === true) {
      throw new Error(
        this.extractResultText(rawResult) || '白板面板操作失败。',
      );
    }

    if (this.bindingState.panel?.token !== panel.token) {
      throw new Error('面板绑定已切换，正在重新同步。');
    }

    const structured =
      isRecord(rawResult) && isRecord(rawResult.structuredContent)
        ? rawResult.structuredContent
        : null;
    const status = structured?.status;
    const body = structured?.body;

    if (typeof status !== 'number' || !Number.isInteger(status)) {
      throw new Error('未收到有效的白板桥接响应。');
    }

    if (status === 401 || status === 403) {
      const msg =
        (isRecord(body) &&
          (typeof body.error === 'string'
            ? body.error
            : typeof body.message === 'string'
              ? body.message
              : null)) ||
        '面板授权已过期，请在当前对话重新打开白板面板。';
      this.setBindingState({
        phase: 'unattached',
        panel: null,
        message: msg,
      });
      throw new Error(msg);
    }

    if (status < 200 || status >= 300) {
      if (
        isRecord(body) &&
        typeof body.code === 'string' &&
        STRUCTURED_ERROR_CODES.has(body.code)
      ) {
        return body as T;
      }
      const errMsg =
        (isRecord(body) &&
          (typeof body.error === 'string'
            ? body.error
            : typeof body.message === 'string'
              ? body.message
              : null)) ||
        `白板服务请求失败 (HTTP ${status})`;
      throw new Error(errMsg);
    }

    if (
      action !== 'bootstrap' &&
      action !== 'changes' &&
      action !== 'runPage' &&
      action !== 'attachment'
    ) {
      this.wakePoll?.();
    }

    return body as T;
  }

  getRunPage(runId: string, options: RunPageOptions & { all?: boolean } = {}) {
    return this.requestUiAction<RunPage>('runPage', { runId, ...options });
  }

  editPlan(runId: string, edit: SwarmPlanEdit) {
    return this.requestUiAction<BoardPostResponse>('editPlan', { runId, ...edit, callId: makeCallId('plan') });
  }

  async getBootstrap(
    runId?: string | null,
    paged = false,
  ): Promise<BootstrapResponse & { boundRunId?: string | null }> {
    const panel = this.bindingState.panel;
    const effectiveRunId = panel?.runId ?? (runId || undefined);
    // Never pass `{ runId: null }` — whiteboard_ui_request validates `payload.runId === panel.runId` when defined.
    const raw = await this.requestUiAction<Record<string, unknown>>(
      'bootstrap',
      effectiveRunId ? { runId: effectiveRunId, ...(paged ? { paged: true } : {}) } : {},
    );
    const normalized = normalizeBootstrapPayload(raw, effectiveRunId ?? null);
    if (typeof normalized.revision === 'number') {
      this.lastBootstrapRevision =
        this.lastBootstrapRevision === null
          ? normalized.revision
          : Math.max(this.lastBootstrapRevision, normalized.revision);
    }
    return normalized;
  }

  async getRunDetail(runId: string): Promise<RunDetail> {
    const boot = await this.getBootstrap(runId);
    if (!boot.activeRunDetail) {
      throw new Error('未找到对应的白板协作会话');
    }
    return boot.activeRunDetail;
  }

  subscribeDeltas(handlers: DeltaSubscriptionHandlers): () => void {
    const win = this.hostWindow;
    if (!win) return () => {};

    let stopped = false;
    let timerId: number | null = null;
    let inFlight = false;
    let wasReconnecting = false;
    let idleStreak = 0;
    let cursor =
      this.lastBootstrapRevision ?? handlers.getSinceRevision() ?? 0;

    const isHidden = (): boolean => {
      const doc = win.document as
        | { visibilityState?: string; hidden?: boolean }
        | undefined;
      return Boolean(doc && (doc.visibilityState === 'hidden' || doc.hidden));
    };

    const scheduleNext = (delayMs: number) => {
      if (stopped || this.closed) return;
      if (timerId !== null) win.clearTimeout(timerId);
      timerId = win.setTimeout(() => {
        timerId = null;
        void pollOnce();
      }, delayMs);
    };

    const wakeNow = () => {
      if (stopped || this.closed) return;
      idleStreak = 0;
      if (!inFlight && !isHidden()) {
        scheduleNext(0);
      }
    };
    this.wakePoll = wakeNow;

    const onVisibilityChange = () => {
      if (!isHidden()) {
        wakeNow();
      }
    };
    const docWithEvents = win.document as
      | {
          addEventListener?: (t: string, fn: () => void) => void;
          removeEventListener?: (t: string, fn: () => void) => void;
        }
      | undefined;
    docWithEvents?.addEventListener?.('visibilitychange', onVisibilityChange);
    win.addEventListener?.('focus', wakeNow);

    const pollOnce = async () => {
      if (stopped || this.closed || inFlight) return;
      if (!this.bindingState.panel) {
        scheduleNext(isHidden() ? 5000 : 1200);
        return;
      }

      if (
        this.lastBootstrapRevision !== null &&
        this.lastBootstrapRevision > cursor
      ) {
        cursor = this.lastBootstrapRevision;
      }

      inFlight = true;
      try {
        const res = await this.requestUiAction<ChangesPayload>('changes', {
          since: cursor,
        });
        if (stopped || this.closed) return;

        handlers.onConnectionStateChange('live');

        if (res.resetRequired) {
          idleStreak = 0;
          const nextRev =
            typeof res.latestRevision === 'number'
              ? res.latestRevision
              : cursor;
          cursor = nextRev;
          this.lastBootstrapRevision = nextRev;
          const resetEvent: TransportDeltaEvent = {
            type: 'SnapshotReset',
            reason: 'reconnect',
            revision: nextRev,
            globalRevision: nextRev,
            timestampMs: Date.now(),
            isReconnectCatchup: true,
          };
          handlers.onDelta(resetEvent, { isReconnectCatchup: true });
          if (wasReconnecting) {
            wasReconnecting = false;
            handlers.onCatchupStateChange?.(false);
          }
          handlers.onReconnect();
          scheduleNext(isHidden() ? 5000 : 900);
          return;
        }

        const events = Array.isArray(res.events) ? res.events : [];
        const latestRev =
          typeof res.latestRevision === 'number' ? res.latestRevision : cursor;
        const batchIsCatchup = wasReconnecting;
        const cursorAdvanced = latestRev > cursor || events.length > 0;
        const hasMorePages =
          typeof res.hasMore === 'boolean'
            ? res.hasMore && cursorAdvanced
            : events.length >= 100;

        if (events.length > 0) {
          for (let i = 0; i < events.length; i++) {
            const ev = events[i];
            if (ev && typeof ev === 'object' && 'type' in ev) {
              const stampedRev =
                typeof ev.revision === 'number'
                  ? ev.revision
                  : i === events.length - 1
                    ? latestRev
                    : cursor;
              const delivered: TransportDeltaEvent = {
                ...ev,
                revision: stampedRev,
                ...(batchIsCatchup ? { isReconnectCatchup: true } : {}),
              };
              handlers.onDelta(delivered, {
                isReconnectCatchup: batchIsCatchup,
              });
            }
          }
        }

        if (latestRev > cursor) {
          cursor = latestRev;
          this.lastBootstrapRevision = Math.max(
            this.lastBootstrapRevision ?? 0,
            latestRev,
          );
        }

        const hasLiveActivities =
          Array.isArray(res.liveActivities) && res.liveActivities.length > 0;
        if (Array.isArray(res.liveActivities)) {
          handlers.onLiveActivitiesSnapshot?.(res.liveActivities);
        }

        if (wasReconnecting && !hasMorePages) {
          wasReconnecting = false;
          handlers.onCatchupStateChange?.(false);
          handlers.onReconnect();
        }

        if (hasMorePages) {
          idleStreak = 0;
          scheduleNext(30);
        } else if (isHidden()) {
          idleStreak += 1;
          scheduleNext(hasLiveActivities ? 2500 : 8000);
        } else if (events.length > 0 || hasLiveActivities) {
          idleStreak = 0;
          scheduleNext(850);
        } else {
          idleStreak += 1;
          const backoffMs =
            idleStreak <= 1
              ? 850
              : Math.min(5000, Math.round(850 * Math.pow(1.5, idleStreak - 1)));
          scheduleNext(backoffMs);
        }
      } catch {
        if (stopped || this.closed) return;
        if (!this.bindingState.panel) {
          if (wasReconnecting) {
            wasReconnecting = false;
            handlers.onCatchupStateChange?.(false);
          }
          handlers.onConnectionStateChange('offline');
          return;
        }
        if (!wasReconnecting) {
          wasReconnecting = true;
          handlers.onCatchupStateChange?.(true);
        }
        handlers.onConnectionStateChange('reconnecting');
        scheduleNext(isHidden() ? 8000 : 2200);
      } finally {
        inFlight = false;
      }
    };

    handlers.onConnectionStateChange('live');
    scheduleNext(isHidden() ? 2500 : 450);

    return () => {
      stopped = true;
      if (this.wakePoll === wakeNow) {
        this.wakePoll = null;
      }
      docWithEvents?.removeEventListener?.(
        'visibilitychange',
        onVisibilityChange,
      );
      win.removeEventListener?.('focus', wakeNow);
      if (timerId !== null) win.clearTimeout(timerId);
      if (wasReconnecting) {
        wasReconnecting = false;
        handlers.onCatchupStateChange?.(false);
      }
    };
  }

  answerDecision(
    runId: string,
    seq: number,
    payload: Pick<
      AnswerCardRequest,
      'selectedOptionIds' | 'freeformText' | 'surface'
    > & { optionLabel?: string },
  ): Promise<AnswerCardResponse> {
    const selectedOptionIds = payload.selectedOptionIds.filter(
      (id) => typeof id === 'string' && id.trim().length > 0,
    );
    return this.requestUiAction<AnswerCardResponse>('answerCard', {
      runId,
      seq,
      selectedOptionIds,
      ...(selectedOptionIds.length === 1
        ? { optionId: selectedOptionIds[0] }
        : {}),
      ...(payload.optionLabel ? { optionLabel: payload.optionLabel } : {}),
      ...(payload.freeformText !== undefined && payload.freeformText !== ''
        ? { freeText: payload.freeformText }
        : {}),
    });
  }

  postMessage(
    runId: string,
    input: Omit<BoardPostRequest, 'runId'>,
  ): Promise<BoardPostResponse> {
    return this.requestUiAction<BoardPostResponse>('postNote', {
      runId,
      body: input.text,
      ...(input.mentions && input.mentions.length > 0
        ? { mentions: input.mentions }
        : {}),
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
      ...(input.callId ? { callId: input.callId } : { callId: makeCallId('embed_post') }),
    });
  }

  async updateRun(
    runId: string,
    patch: UpdateRunRequest & { reason?: string },
  ): Promise<UpdateRunResponse & { notice?: string }> {
    if (patch.status === 'paused') {
      const res = await this.requestUiAction<{
        run: UpdateRunResponse['run'];
        notice?: string;
      }>('pauseRun', {
        runId,
        ...(patch.reason ? { reason: patch.reason } : {}),
      });
      return {
        ok: true,
        run: res.run,
        ...(res.notice ? { notice: res.notice } : {}),
      };
    }

    if (patch.status === 'running') {
      const res = await this.recoverRun(runId);
      return { ok: true, run: res.run };
    }

    const boot = await this.getBootstrap(runId);
    if (!boot.activeRunDetail) {
      throw new Error('当前未绑定可更新的会话');
    }
    return { ok: true, run: boot.activeRunDetail.run };
  }

  recoverRun(runId: string): Promise<RecoverRunPayload> {
    return this.requestUiAction<RecoverRunPayload>('recoverRun', { runId });
  }

  retryMember(runId: string, roleId: string): Promise<RetryRunMemberResponse> {
    return this.requestUiAction<RetryRunMemberResponse>('retryMember', {
      runId,
      roleId,
    });
  }

  fetchAttachment(
    runId: string,
    attachmentId: string,
    _att?: BoardAttachment,
    postSeq?: number,
  ): Promise<FetchedAttachmentContent> {
    return this.requestUiAction<FetchedAttachmentContent>('attachment', {
      runId,
      attachmentId,
      ...(postSeq !== undefined ? { postSeq } : {}),
    });
  }
}

/* -------------------------------------------------------------------------- */
/* 3. Transport Factory & React Context                                       */
/* -------------------------------------------------------------------------- */

export function createEmbedTransport(): BoardDataTransport {
  if (typeof window === 'undefined') {
    return defaultHttpTransport;
  }
  const params = new URLSearchParams(window.location.search);
  const explicit = params.get('transport');
  if (explicit === 'http') {
    return defaultHttpTransport;
  }
  if (explicit === 'mcp') {
    return new McpAppPostMessageTransport(window);
  }
  const isHttpOrigin =
    window.location.protocol === 'http:' ||
    window.location.protocol === 'https:';
  if (window.parent && window.parent !== window) {
    return new McpAppPostMessageTransport(window);
  }
  if (isHttpOrigin) {
    return defaultHttpTransport;
  }
  return new McpAppPostMessageTransport(window);
}

const BoardTransportContext =
  createContext<BoardDataTransport>(defaultHttpTransport);

export const BoardTransportProvider = BoardTransportContext.Provider;

export function useBoardTransport(): BoardDataTransport {
  return useContext(BoardTransportContext);
}
