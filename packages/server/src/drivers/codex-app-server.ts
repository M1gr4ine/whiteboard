import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import type { LiveStepKind, ProviderCapability } from '@whiteboard/protocol';
import { StdioRpc } from './rpc.js';
import { attachmentPrompt, selectReasoningEffort } from './types.js';
import type { AgentDriver, DriverProgressEvent, DriverSessionRequest, DriverTurnCompletion, DriverTurnHandle, DriverTurnRequest } from './types.js';

type Model = { model: string; displayName: string; isDefault: boolean; supportedReasoningEfforts?: (string | { reasoningEffort: string; description?: string })[]; defaultReasoningEffort?: string | null };
type TurnState = {
  turnId?: string;
  finalText?: string;
  lastUnphasedText?: string;
  tokensTotal?: number;
  onProgress?: (event: DriverProgressEvent) => void;
  reasoningByItem: Map<string, string>;
  commentaryItemIds: Set<string>;
  commentaryByItem: Map<string, string>;
  stepCounter: number;
  resolve: (value: DriverTurnCompletion) => void;
  reject: (error: Error) => void;
};
type ThreadResponse = { thread: { id: string }; model: string; sandbox: { type: string } };

function inferCodexToolKind(name: string): LiveStepKind {
  const lower = name.toLowerCase();
  if (/(?:read|view|get_file|cat)/.test(lower)) return 'read';
  if (/(?:search|grep|glob|find|list|query)/.test(lower)) return 'search';
  if (/(?:write|edit|patch|replace|create|delete)/.test(lower)) return 'edit';
  if (/(?:exec|cmd|command|shell|bash|pwsh|run)/.test(lower)) return 'command';
  return 'tool';
}

function extractCodexReasoningText(item: Record<string, unknown>): string {
  const summary = item.summary;
  if (typeof summary === 'string') return summary;
  if (Array.isArray(summary)) {
    const joined = summary
      .map((part) => (typeof part === 'string' ? part : typeof (part as { text?: unknown })?.text === 'string' ? (part as { text: string }).text : ''))
      .filter(Boolean)
      .join('\n');
    if (joined) return joined;
  }
  if (typeof item.text === 'string') return item.text;
  if (typeof item.content === 'string') return item.content;
  return '';
}

function describeCodexItemStep(
  item: Record<string, unknown>,
  state: TurnState,
): { stepId: string; kind: LiveStepKind; target: string } | null {
  const type = typeof item.type === 'string' ? item.type : '';
  const stepId = typeof item.id === 'string' && item.id ? item.id : `codex-step-${++state.stepCounter}`;
  if (type === 'commandExecution') {
    const rawCmd = item.command ?? item.cmd ?? item.parsedCmd;
    const target = Array.isArray(rawCmd)
      ? rawCmd.map(String).join(' ')
      : typeof rawCmd === 'string'
        ? rawCmd
        : 'command';
    return { stepId, kind: 'command', target: target || 'command' };
  }
  if (type === 'fileChange') {
    const changes = Array.isArray(item.changes) ? item.changes : [];
    const paths = changes
      .map((c) => (c && typeof c === 'object' ? (c as { path?: unknown }).path : undefined))
      .filter((p): p is string => typeof p === 'string' && p.length > 0);
    const fallback = typeof item.path === 'string' ? item.path : typeof item.file === 'string' ? item.file : '';
    const target = paths.length > 0 ? paths.slice(0, 2).join(', ') : fallback || 'file';
    return { stepId, kind: 'edit', target };
  }
  if (type === 'webSearch') {
    const query = typeof item.query === 'string' && item.query.trim() ? item.query : 'Web search';
    return { stepId, kind: 'search', target: query };
  }
  if (type === 'mcpToolCall') {
    const tool = typeof item.tool === 'string' ? item.tool : typeof item.name === 'string' ? item.name : 'tool';
    const args = item.arguments && typeof item.arguments === 'object' ? (item.arguments as Record<string, unknown>) : null;
    const rawTarget = args?.path ?? args?.file_path ?? args?.AbsolutePath ?? args?.TargetFile ?? args?.query ?? args?.pattern ?? args?.command;
    const serverPrefix = typeof item.server === 'string' && item.server ? `${item.server}.${tool}` : tool;
    const target = typeof rawTarget === 'string' && rawTarget.trim() ? rawTarget : serverPrefix;
    return { stepId, kind: inferCodexToolKind(tool), target };
  }
  return null;
}

function recordCompletedItem(state: TurnState, item: { type: string; phase?: string | null; text?: string }) {
  if (item.type !== 'agentMessage' || typeof item.text !== 'string') return;
  if (item.phase === 'final_answer') state.finalText = item.text;
  else if (item.phase == null) state.lastUnphasedText = item.text;
}

const storePackagePath = /[\\/]WindowsApps[\\/]OpenAI\.Codex_/i;
// Shared with the fresh driver created by the periodic Codex usage probe.
let registeredStoreCodex: string | undefined;
let storeProbe: Promise<string | undefined> | undefined;

export async function findCodex(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const explicit = env.WHITEBOARD_CODEX_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;

  const names = process.platform === 'win32' ? ['codex.exe', 'codex.cmd'] : ['codex'];
  let storePathEntry: string | undefined;
  for (const directory of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!directory) continue;
    for (const name of names) {
      const candidate = join(directory, name);
      if (!existsSync(candidate)) continue;
      if (process.platform === 'win32' && storePackagePath.test(candidate)) {
        storePathEntry = candidate;
        break;
      }
      return candidate;
    }
    if (storePathEntry) break;
  }

  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (!storePathEntry && localAppData) {
      const standalone = join(localAppData, 'Programs', 'Codex', 'resources', 'codex.exe');
      if (existsSync(standalone)) return standalone;
    }

    storeProbe ??= new Promise<string | undefined>(resolvePath => {
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        "(Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending | Select-Object -First 1).InstallLocation"],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 }, (error, stdout) => {
        const installDir = stdout?.trim();
        if (!error && installDir) {
          registeredStoreCodex = ['app/resources/codex.exe', 'resources/codex.exe', 'codex.exe']
            .map(relative => join(installDir, relative)).find(existsSync);
        }
        resolvePath(registeredStoreCodex && existsSync(registeredStoreCodex) ? registeredStoreCodex : undefined);
      });
    }).finally(() => { storeProbe = undefined; });
    const currentPackage = await storeProbe;
    if (currentPackage) return currentPackage;
    if (storePathEntry) return storePathEntry;
  }

  throw new Error('Codex CLI not found on PATH or Windows OpenAI.Codex app package');
}

export class CodexAppServerDriver implements AgentDriver {
  readonly client = 'codex' as const;
  private connection?: Promise<StdioRpc>;
  private rpc?: StdioRpc;
  private windowsExecutable?: string;
  private followsStore = false;
  private closed = false;
  private replacing?: Promise<void>;
  private readonly inFlight = new Set<Promise<unknown>>();
  private readonly modelLists = new WeakMap<StdioRpc, Promise<Model[]>>();
  private readonly readiness = new WeakMap<StdioRpc, Promise<void>>();
  private readonly loaded = new Map<string, { cwd: string; model: string }>();
  private readonly loading = new Map<string, Promise<void>>();
  private readonly turns = new Map<string, TurnState>();

  constructor(private readonly options: { command?: string; args?: string[]; env?: NodeJS.ProcessEnv } = {}) {}

  private async withConnection<T>(work: (rpc: StdioRpc) => Promise<T>, until?: (value: T) => Promise<unknown>): Promise<T> {
    // A Store update can remove the CLI and its sibling tools while the old app-server is still answering RPC.
    if (this.windowsExecutable && (!existsSync(this.windowsExecutable) ||
        (this.followsStore && registeredStoreCodex && this.windowsExecutable !== registeredStoreCodex))) {
      this.replacing ??= Promise.allSettled(this.inFlight).then(() => this.rpc?.close()).finally(() => {
        this.replacing = undefined;
      });
    }
    if (this.replacing) await this.replacing;
    if (this.closed) throw new Error('Codex driver is closed');
    const result = this.connect().then(work);
    const settled = until ? result.then(until) : result;
    this.inFlight.add(settled);
    const release = () => this.inFlight.delete(settled);
    void settled.then(release, release);
    return result;
  }

  private connect(): Promise<StdioRpc> {
    if (this.connection) return this.connection;
    const opening = (async () => {
      const effectiveEnv = this.options.env ?? process.env;
      const executable = this.options.command ?? await findCodex(effectiveEnv);
      if (this.closed) throw new Error('Codex driver is closed');
      this.windowsExecutable = process.platform === 'win32' && isAbsolute(executable) ? executable : undefined;
      this.followsStore = !this.options.command && executable !== effectiveEnv.WHITEBOARD_CODEX_BIN?.trim() &&
        (executable === registeredStoreCodex || storePackagePath.test(executable));
      const baseArgs = [...(this.options.args ?? []), 'app-server', '-c', 'features.plugins=false', '-c', 'features.apps=false', '-c', 'approvals_reviewer=auto_review'];
      let command = executable;
      let args = baseArgs;
      let verbatim = false;
      if (process.platform === 'win32' && /\.cmd$/i.test(executable)) {
        if (/[%!&|<>^"\r\n]/.test(executable)) throw new Error('Unsupported characters in Codex command path');
        command = effectiveEnv.ComSpec ?? process.env.ComSpec ?? 'cmd.exe';
        args = ['/d', '/s', '/c', `""${executable}" ${baseArgs.join(' ')}"`];
        verbatim = true;
      }
      const child = spawn(command, args, {
        stdio: 'pipe',
        env: effectiveEnv,
        windowsHide: true,
        ...(verbatim ? { windowsVerbatimArguments: true } : {}),
      });
      const rpc = new StdioRpc(child, (method, params) => this.notification(method, params), error => {
        if (this.connection === opening) {
          this.connection = undefined;
          this.rpc = undefined;
          this.windowsExecutable = undefined;
          this.loaded.clear();
          this.loading.clear();
          for (const turn of this.turns.values()) turn.reject(error);
          this.turns.clear();
        }
      }, async (method) => {
        // Fail-closed handler for any approval request escalated past Codex's native auto_review.
        if (method === 'item/permissions/requestApproval') return { permissions: {} };
        if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
          return { decision: 'decline' };
        }
        if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
          return { decision: 'denied' };
        }
        throw new Error(`Unsupported Codex server request: ${method}`);
      });
      this.rpc = rpc;
      try {
        await rpc.request('initialize', { clientInfo: { name: 'whiteboard', title: 'Whiteboard', version: '1.0.1' }, capabilities: null });
        rpc.notify('initialized');
        return rpc;
      } catch (error) {
        await rpc.close();
        throw error;
      }
    })();
    this.connection = opening;
    void opening.catch(() => { if (this.connection === opening) this.connection = undefined; });
    return opening;
  }

  private notification(method: string, params: any): void {
    const state = this.turns.get(params?.threadId);
    if (!state) return;
    if (state.turnId && params.turnId && state.turnId !== params.turnId) return;
    if (method === 'turn/started') state.turnId = params.turn.id;
    if (method === 'item/started' && params?.item && typeof params.item === 'object') {
      const item = params.item as Record<string, unknown>;
      if (item.type === 'reasoning') {
        const id = typeof item.id === 'string' ? item.id : '__default__';
        const initial = extractCodexReasoningText(item);
        state.reasoningByItem.set(id, initial);
        if (initial) state.onProgress?.({ type: 'thought', text: initial });
      } else if (item.type === 'agentMessage') {
        if (item.phase === 'commentary' && typeof item.id === 'string') {
          state.commentaryItemIds.add(item.id);
          state.commentaryByItem.set(item.id, '');
        } else if (item.phase === 'final_answer') {
          state.onProgress?.({ type: 'composing' });
        }
      } else {
        const step = describeCodexItemStep(item, state);
        if (step) state.onProgress?.({ type: 'step_started', ...step });
      }
    } else if (method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta') {
      const id = typeof params?.itemId === 'string' ? params.itemId : '__default__';
      const delta = typeof params?.delta === 'string' ? params.delta : typeof params?.text === 'string' ? params.text : '';
      if (delta) {
        const next = (state.reasoningByItem.get(id) ?? '') + delta;
        state.reasoningByItem.set(id, next);
        state.onProgress?.({ type: 'thought', text: next });
      }
    } else if (method === 'item/agentMessage/delta') {
      const id = typeof params?.itemId === 'string' ? params.itemId : '';
      const delta = typeof params?.delta === 'string' ? params.delta : typeof params?.text === 'string' ? params.text : '';
      if (id && state.commentaryItemIds.has(id)) {
        const next = (state.commentaryByItem.get(id) ?? '') + delta;
        state.commentaryByItem.set(id, next);
        state.onProgress?.({ type: 'thought', text: next });
      } else {
        state.onProgress?.({ type: 'composing' });
      }
    } else if (method === 'item/completed') {
      recordCompletedItem(state, params.item);
      const item = params?.item as Record<string, unknown> | undefined;
      if (item && typeof item === 'object') {
        if (item.type === 'reasoning') {
          const text = extractCodexReasoningText(item);
          if (text) state.onProgress?.({ type: 'thought', text });
        } else if (item.type === 'agentMessage') {
          if (item.phase === 'commentary' && typeof item.text === 'string') {
            state.onProgress?.({ type: 'thought', text: item.text });
          } else if (item.phase === 'final_answer') {
            state.onProgress?.({ type: 'composing' });
          }
        } else {
          const step = describeCodexItemStep(item, state);
          if (step) {
            const failed =
              item.status === 'failed' ||
              item.status === 'declined' ||
              item.status === 'error' ||
              (typeof item.exitCode === 'number' && item.exitCode !== 0);
            state.onProgress?.({
              type: 'step_updated',
              stepId: step.stepId,
              kind: step.kind,
              target: step.target,
              status: failed ? 'error' : 'done',
            });
          }
        }
      }
    } else if (method === 'thread/tokenUsage/updated') {
      state.tokensTotal = params.tokenUsage.total.totalTokens;
    } else if (method === 'turn/completed') {
      if (state.turnId && state.turnId !== params.turn.id) return;
      this.turns.delete(params.threadId);
      const turn = params.turn;
      if (turn.status !== 'completed') {
        state.reject(new Error(turn.error?.message ?? `Codex turn ${turn.status}`));
      } else {
        for (const item of turn.items ?? []) recordCompletedItem(state, item);
        const text = state.finalText ?? state.lastUnphasedText;
        if (text === undefined) {
          state.reject(new Error('Codex completed without an identifiable final answer'));
          return;
        }
        state.resolve({ turnId: turn.id, text, ...(state.tokensTotal === undefined ? {} : { tokensTotal: state.tokensTotal }) });
      }
    }
  }

  private async models(rpc: StdioRpc): Promise<Model[]> {
    let pending = this.modelLists.get(rpc);
    if (!pending) {
      pending = this.fetchModels(rpc).catch(error => { this.modelLists.delete(rpc); throw error; });
      this.modelLists.set(rpc, pending);
    }
    return pending;
  }

  private async fetchModels(rpc: StdioRpc): Promise<Model[]> {
    const models: Model[] = [];
    let cursor: string | null = null;
    do {
      const page: { data: Model[]; nextCursor: string | null } = await rpc.request('model/list', { cursor, limit: 100 });
      models.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return models;
  }

  async listModels(): Promise<string[]> {
    return (await this.withConnection(rpc => this.models(rpc))).map(model => model.model);
  }

  async detectCapabilities(): Promise<ProviderCapability> {
    if (process.platform === 'win32' && !this.options.command && this.followsStore) {
      await findCodex(this.options.env ?? process.env).catch(() => undefined);
    }
    let models: Model[];
    try {
      models = await this.withConnection(rpc => this.models(rpc));
    } catch (error) {
      return { client: this.client, displayName: 'Codex', atStart: true, perMessage: true, defaultModel: '', available: false,
        availabilityReason: error instanceof Error ? error.message : String(error), models: [] };
    }
    let availabilityReason: string | undefined;
    try {
      await this.withConnection(rpc => this.checkReadiness(rpc));
    } catch (error) {
      availabilityReason = error instanceof Error ? error.message : String(error);
      if (!this.turns.size && !this.loaded.size && !this.inFlight.size) {
        await this.rpc?.close().catch(() => {});
      }
    }
    return {
      client: this.client, displayName: 'Codex', atStart: true, perMessage: true,
      defaultModel: models.find(model => model.isDefault)?.model ?? '', available: availabilityReason === undefined,
      availabilityReason, requiresHoldConfirmForCustomModel: false,
      models: models.map(model => ({ id: model.model, label: model.displayName, client: this.client, isDefault: model.isDefault,
        supportedReasoningEfforts: model.supportedReasoningEfforts?.map(option => typeof option === 'string'
          ? { id: option, label: option }
          : { id: option.reasoningEffort, label: option.reasoningEffort, description: option.description }),
        defaultReasoningEffort: model.defaultReasoningEffort })),
    };
  }

  private async checkReadiness(rpc: StdioRpc): Promise<void> {
    if (process.platform !== 'win32') return;
    let pending = this.readiness.get(rpc);
    if (!pending) {
      pending = rpc.request<{ status: string }>('windowsSandbox/readiness', {}).then(result => {
        if (result.status !== 'ready') throw new Error(`Codex Windows sandbox unavailable: ${result.status}`);
      }).catch(error => { this.readiness.delete(rpc); throw error; });
      this.readiness.set(rpc, pending);
    }
    return pending;
  }

  async readUsage(): Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]> {
    return this.withConnection(rpc => Promise.allSettled([
      rpc.request('account/rateLimits/read', {}),
      rpc.request('account/read', {}),
    ] as const));
  }

  private async threadParams(rpc: StdioRpc, request: DriverSessionRequest): Promise<object> {
    await this.checkReadiness(rpc);
    const config = await rpc.request<{ config: { mcp_servers?: Record<string, unknown> } }>('config/read', { cwd: request.workspaceCwd });
    const servers = Object.fromEntries(Object.keys(config.config.mcp_servers ?? {}).map(name => [name, { enabled: false }]));
    const readOnly = request.sandboxMode === 'read-only';
    return {
      cwd: request.workspaceCwd,
      model: request.model,
      sandbox: request.sandboxMode,
      approvalPolicy: readOnly ? 'never' : 'on-request',
      config: {
        mcp_servers: servers,
        ...(readOnly ? {} : { approvals_reviewer: 'auto_review' }),
      },
    };
  }

  async startSession(request: DriverSessionRequest): Promise<string> {
    return this.withConnection(async rpc => {
      const params = await this.threadParams(rpc, request);
      const response = await rpc.request<ThreadResponse>('thread/start', params);
      this.checkThread(request, response);
      this.loaded.set(response.thread.id, { cwd: resolve(request.workspaceCwd), model: response.model });
      return response.thread.id;
    });
  }

  private checkThread(request: DriverSessionRequest, response: ThreadResponse): void {
    const expected = request.sandboxMode === 'read-only' ? 'readOnly' : 'workspaceWrite';
    if (response.sandbox.type !== expected) throw new Error(`Codex sandbox mismatch: expected ${expected}, received ${response.sandbox.type}`);
    if (request.model && response.model !== request.model) throw new Error(`Codex model mismatch: expected ${request.model}, received ${response.model}`);
  }

  private async resume(rpc: StdioRpc, request: DriverTurnRequest): Promise<void> {
    const cwd = resolve(request.workspaceCwd);
    if (this.loaded.has(request.sessionId)) {
      if (this.loaded.get(request.sessionId)?.cwd !== cwd) throw new Error('Codex session workspace cannot change');
      return;
    }
    let loading = this.loading.get(request.sessionId);
    if (!loading) {
      loading = (async () => {
        const params = await this.threadParams(rpc, request);
        const response = await rpc.request<ThreadResponse>('thread/resume', { ...params, threadId: request.sessionId });
        this.checkThread(request, response);
        this.loaded.set(request.sessionId, { cwd, model: response.model });
      })();
      this.loading.set(request.sessionId, loading);
      void loading.finally(() => { if (this.loading.get(request.sessionId) === loading) this.loading.delete(request.sessionId); }).catch(() => {});
    }
    await loading;
    if (this.loaded.get(request.sessionId)?.cwd !== cwd) throw new Error('Codex session workspace cannot change');
  }

  async sendTurn(request: DriverTurnRequest): Promise<DriverTurnHandle> {
    return this.withConnection(rpc => this.startTurn(rpc, request), turn => turn.completion);
  }

  private async startTurn(rpc: StdioRpc, request: DriverTurnRequest): Promise<DriverTurnHandle> {
    await this.resume(rpc, request);
    if (this.turns.has(request.sessionId)) throw new Error('Codex thread already has an active turn');
    const models = request.reasoningEffort ? await this.models(rpc) : [];
    const model = models.find(item => item.model === (request.model ?? this.loaded.get(request.sessionId)?.model));
    const effort = selectReasoningEffort(request.reasoningEffort, model?.supportedReasoningEfforts?.map(item => typeof item === 'string' ? item : item.reasoningEffort) ?? []);
    request.signal?.throwIfAborted();
    if (this.turns.has(request.sessionId)) throw new Error('Codex thread already has an active turn');
    let state!: TurnState;
    const completion = new Promise<DriverTurnCompletion>((resolve, reject) => {
      state = {
        onProgress: request.onProgress,
        reasoningByItem: new Map(),
        commentaryItemIds: new Set(),
        commentaryByItem: new Map(),
        stepCounter: 0,
        resolve,
        reject,
      };
    });
    void completion.catch(() => {});
    this.turns.set(request.sessionId, state);
    try {
      const response = await rpc.request<{ turn: { id: string } }>('turn/start', {
        threadId: request.sessionId, input: [
          { type: 'text', text: attachmentPrompt(request.prompt, request.attachments), text_elements: [] },
          ...(request.attachments ?? []).filter(item => item.kind === 'image' && item.data).map(item => ({ type: 'localImage', path: item.path })),
        ],
        ...(effort ? { effort } : {}),
        cwd: request.workspaceCwd, model: request.model,
        approvalPolicy: request.sandboxMode === 'read-only' ? 'never' : 'on-request',
        sandboxPolicy: request.sandboxMode === 'read-only'
          ? { type: 'readOnly', networkAccess: false }
          : { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
      });
      state.turnId = response.turn.id;
      if (request.model) this.loaded.set(request.sessionId, { cwd: resolve(request.workspaceCwd), model: request.model });
      return { completion, appliedReasoningEffort: effort ?? null };
    } catch (error) {
      if (this.turns.get(request.sessionId) === state) this.turns.delete(request.sessionId);
      throw error;
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    const state = this.turns.get(sessionId);
    if (!this.rpc || !state?.turnId) return;
    try {
      await this.rpc.request('turn/interrupt', { threadId: sessionId, turnId: state.turnId });
    } catch (error) {
      if (this.turns.get(sessionId) === state) throw error;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.rpc) await this.rpc.close();
  }
}

export default CodexAppServerDriver;
