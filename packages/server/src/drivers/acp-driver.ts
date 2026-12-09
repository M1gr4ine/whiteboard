import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, lstat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LiveStepKind, ProviderCapability } from '@whiteboard/protocol';
import { RpcError, StdioRpc } from './rpc.js';
import { attachmentPrompt, selectReasoningEffort } from './types.js';
import type { AgentDriver, DriverProgressEvent, DriverSessionRequest, DriverTurnHandle, DriverTurnRequest } from './types.js';

type ModelState = {
  models?: { currentModelId?: string; availableModels?: { modelId: string }[] };
  modes?: { currentModeId?: string; availableModes?: { id: string; name?: string }[] };
  configOptions?: { id: string; category?: string; currentValue?: string; options?: { value?: string; name?: string; description?: string; options?: { value: string; name?: string; description?: string }[] }[] }[];
};
type Session = { cwd: string; sandboxMode: DriverSessionRequest['sandboxMode']; model: string | null; defaultModel: string | null; modelConfigId?: string; legacyModels?: boolean; reasoningOption?: NonNullable<ModelState['configOptions']>[number]; defaultReasoning?: string; nativeAutoMode: boolean; busy: boolean };
type InitializeResult = { protocolVersion: number; agentCapabilities?: { loadSession?: boolean; promptCapabilities?: { image?: boolean }; sessionCapabilities?: { load?: object; resume?: object; close?: object } } };
type AcpTool = { title?: string; name?: string; kind?: string; status?: string; rawInput?: Record<string, unknown>; locations?: Array<{ path?: string }> };
type AcpTurn = {
  text: string;
  thoughtText: string;
  thoughtMessageId?: string;
  sawToolSinceThought: boolean;
  messageId?: string;
  denied?: string;
  active: boolean;
  tools: Map<string, AcpTool>;
  onProgress?: (event: DriverProgressEvent) => void;
};

function classifyAcpTool(tool: AcpTool): { kind: LiveStepKind; target: string } {
  const rawName = (tool.name ?? tool.title ?? '').toLowerCase();
  let kind: LiveStepKind = 'tool';
  if (tool.kind === 'read' || /^(?:read|view_file|view_file_outline|view_code_item|read_file)/.test(rawName)) {
    kind = 'read';
  } else if (tool.kind === 'search' || tool.kind === 'fetch' || /(?:search|grep|find_by_name|glob|list_dir|web_search|fetch)/.test(rawName)) {
    kind = 'search';
  } else if (tool.kind === 'edit' || tool.kind === 'delete' || tool.kind === 'move' || /(?:write|edit|replace_file|multi_replace)/.test(rawName)) {
    kind = 'edit';
  } else if (tool.kind === 'execute' || /(?:run_command|pwsh|bash|shell|exec|command)/.test(rawName)) {
    kind = 'command';
  }

  const input = tool.rawInput ?? {};
  const candidate =
    input.TargetFile ??
    input.AbsolutePath ??
    input.Path ??
    input.file_path ??
    input.path ??
    input.CommandLine ??
    input.command ??
    input.cmd ??
    input.Query ??
    input.query ??
    input.Pattern ??
    input.pattern ??
    input.SearchDirectory ??
    input.SearchPath ??
    input.url ??
    input.Url ??
    input.description ??
    input.Description ??
    tool.locations?.[0]?.path ??
    tool.title ??
    tool.name ??
    'tool';

  return { kind, target: typeof candidate === 'string' && candidate.trim() ? candidate : String(tool.name ?? tool.title ?? 'tool') };
}

const modelOption = (state: ModelState) => state.configOptions?.find(option => option.category === 'model' || option.id === 'model');
const reasoningOption = (state: ModelState) => state.configOptions?.find(option => option.category === 'thought_level' || option.id === 'reasoning_effort' || option.id === 'effort');
const currentModel = (state: ModelState) => modelOption(state)?.currentValue ?? state.models?.currentModelId ?? null;

const DANGEROUS_SHELL_PATTERNS: RegExp[] = [
  // Mutating or destructive git operations (commits, pushes, resets, clean, rebase, config/remote edits, branch/tag/stash deletion)
  /\bgit(?:\s+(?:-C\s+(?:"[^"]+"|'[^']+'|\S+)|--git-dir(?:=|\s+)(?:"[^"]+"|'[^']+'|\S+)|--work-tree(?:=|\s+)(?:"[^"]+"|'[^']+'|\S+)|-c\s+(?:"[^"]+"|'[^']+'|\S+)))*\s+(?:push|reset|clean|rebase|commit|merge|cherry-pick|revert|am|apply|checkout\s+(?:--|-f\b|--force\b|\.(?:\s|$))|switch\s+(?:-f\b|--force\b|--discard-changes\b)|restore|remote|config|filter-branch|filter-repo|gc|prune|reflog\s+(?:expire|delete)|branch\s+-(?:D|d|f|m|M)|tag\s+-d|stash\s+(?:drop|clear))\b/i,
  // Destructive database operations
  /\b(?:drop\s+(?:database|table|schema|index|view)|truncate\s+table|delete\s+from|flushall|flushdb|prisma\s+migrate\s+reset|db:reset|db:drop)\b/i,
  // Recursive/forced file removal & disk operations
  /(?:\brm\s+(?:-[a-z]*[rf][a-z]*\s+|--recursive|--force)|\b(?:remove-item|ri|del|erase)\b[^\n]*(?:-recurse|-force|\/s\b|\/q\b)|\b(?:rd|rmdir)\b[^\n]*(?:\/s\b|-r)|\b(?:format(?:\.com)?\s+[a-z]:|format-volume|diskpart|clear-disk|remove-partition|mkfs|dd\s+if=)\b)/i,
  // Remote pipe-to-shell & privilege escalation
  /(?:\b(?:curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod)\b[^\n]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|invoke-expression)\b|\b(?:sudo|runas)\b)/i,
];

function isDangerousShellCommand(command: string): boolean {
  return DANGEROUS_SHELL_PATTERNS.some(pattern => pattern.test(command));
}

async function workspaceFile(cwd: string, target: unknown): Promise<boolean> {
  if (typeof target !== 'string' || !target) return false;
  const local = relative(cwd, resolve(cwd, target));
  if (!local || isAbsolute(local)) return false;
  const parts = local.split(sep);
  if (parts.some(part => part === '..' || part.includes(':') || /^\.(git|codex|agents)$/i.test(part))) return false;
  let current = cwd;
  for (const part of parts) {
    current = join(current, part);
    try { if ((await lstat(current)).isSymbolicLink()) return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') break; throw error; }
  }
  return true;
}

async function mayRunWorkspaceTool(client: 'antigravity' | 'deepseek', cwd: string, tool: AcpTool, nativeAutoMode: boolean) {
  const input = tool.rawInput ?? {};
  if (input.BypassSandbox || (input.sandbox_permissions && input.sandbox_permissions !== 'workspace-write')) return false;
  if (client === 'antigravity') {
    // When native ACP `auto` mode is active, safe sandboxed commands are already approved by agy;
    // any execute request escalated to session/request_permission was flagged as risky and must fail closed.
    if (tool.kind === 'execute' && tool.name === 'run_command' && typeof input.CommandLine === 'string') {
      if (nativeAutoMode || isDangerousShellCommand(input.CommandLine)) return false;
      return input.Cwd === undefined || (typeof input.Cwd === 'string' &&
        (resolve(cwd, input.Cwd) === cwd || await workspaceFile(cwd, input.Cwd)));
    }
    const name = tool.name;
    if (name === 'view_file') return workspaceFile(cwd, input.AbsolutePath);
    if (name === 'read_file') return workspaceFile(cwd, input.Path);
    if (['write_to_file', 'replace_file_content', 'multi_replace_file_content'].includes(name ?? '') && !input.IsArtifact) {
      return workspaceFile(cwd, input.TargetFile);
    }
    if (['write_file', 'edit_file'].includes(name ?? '') && !input.ArtifactMetadata) {
      return workspaceFile(cwd, input.Path);
    }
    return false;
  }
  if (['read', 'write', 'edit'].includes(tool.title ?? '')) return workspaceFile(cwd, input.file_path);
  if (tool.title !== 'pwsh' && tool.title !== 'bash' || typeof input.command !== 'string') return false;
  if (isDangerousShellCommand(input.command)) return false;
  if (input.workdir !== undefined && (typeof input.workdir !== 'string' ||
      (resolve(cwd, input.workdir) !== cwd && !await workspaceFile(cwd, input.workdir)))) return false;
  return input.sandbox_permissions === 'workspace-write' || (/^git status(?: --short)?$/.test(input.command.trim())
    && Object.keys(input).every(key => ['command', 'workdir', 'description', 'timeoutMs'].includes(key)));
}

export function findAgy(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.WHITEBOARD_AGY_BIN?.trim();
  if (explicit && existsSync(explicit)) return explicit;
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy.bat'] : ['agy'];
  for (const directory of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!directory) continue;
    for (const name of names) {
      const candidate = join(directory, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) {
      const installed = join(localAppData, 'agy', 'bin', 'agy.exe');
      if (existsSync(installed)) return installed;
    }
  } else {
    const home = env.HOME?.trim();
    if (home) {
      const installed = join(home, '.local', 'bin', 'agy');
      if (existsSync(installed)) return installed;
    }
  }
  throw new Error('spawn agy ENOENT');
}

export async function dshEntry(): Promise<string> {
  const paths = process.env.WHITEBOARD_DSH_ENTRY ? [process.env.WHITEBOARD_DSH_ENTRY] : [...(process.env.PATH ?? '').split(delimiter).flatMap(dir => [
    join(dir, '..', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
    join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'),
  ]), 'E:/dshwxbot/dsh-clean/runtime/node_modules/@deepseek-ai/dsh/lib/bin.js'];
  for (const path of paths) {
    try { await access(path); return resolve(path); } catch { /* Try the next installed CLI location. */ }
  }
  throw new Error('DSH CLI entry not found; add its installation to PATH or set WHITEBOARD_DSH_ENTRY');
}

export class AcpDriver implements AgentDriver {
  private rpc?: StdioRpc;
  private starting?: Promise<void>;
  private resumeMethod?: 'session/load' | 'session/resume';
  private supportsClose = false;
  private closed = false;
  private readonly sessions = new Map<string, Session>();
  private readonly turns = new Map<string, AcpTurn>();
  private models: string[] = [];
  private defaultModel = '';
  private modelSelection = false;
  private imagePrompts = false;
  private modelEfforts = new Map<string, NonNullable<ModelState['configOptions']>[number]>();

  constructor(readonly client: 'antigravity' | 'deepseek') {}

  private async connect(): Promise<void> {
    if (this.closed) throw new Error('ACP driver is closed');
    if (this.starting) return this.starting;
    if (this.rpc) return;
    this.starting = (async () => {
      const entry = this.client === 'deepseek' ? await dshEntry() : undefined;
      const command = entry ? process.execPath : findAgy();
      const args = this.client === 'antigravity'
        ? ['acp', '--sandbox', '--process-per-session']
        : [entry!, '--profile', 'acp'];
      const child = spawn(command, args, { stdio: 'pipe', windowsHide: true,
        env: entry ? { ...process.env, DSH_PERMISSION_MODE: 'workspace-write' } : process.env });
      const rpc = new StdioRpc(child, (method, params) => {
        if (method !== 'session/update') return;
        const turn = this.turns.get(params.sessionId);
        if (!turn) return;
        turn.active = true;
        const update = params.update;
        if (update?.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text' && typeof update.content.text === 'string') {
          if ((update.messageId && turn.thoughtMessageId && update.messageId !== turn.thoughtMessageId) || turn.sawToolSinceThought) {
            turn.thoughtText = '';
            turn.sawToolSinceThought = false;
          }
          turn.thoughtMessageId = update.messageId;
          turn.thoughtText += update.content.text;
          turn.onProgress?.({ type: 'thought', text: turn.thoughtText });
        } else if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
          turn.sawToolSinceThought = true;
          const merged: AcpTool = { ...turn.tools.get(update.toolCallId), ...update };
          turn.tools.set(update.toolCallId, merged);
          const stepId = typeof update.toolCallId === 'string' && update.toolCallId ? update.toolCallId : 'acp-tool';
          const { kind, target } = classifyAcpTool(merged);
          const status = update.status === 'completed'
            ? 'done'
            : update.status === 'failed' || update.status === 'cancelled' || update.status === 'error'
              ? 'error'
              : update.status === 'pending' || update.status === 'in_progress'
                ? 'running'
                : undefined;
          if (update.sessionUpdate === 'tool_call') {
            turn.text = '';
            turn.messageId = undefined;
            turn.onProgress?.({ type: 'step_started', stepId, kind, target });
            if (status && status !== 'running') {
              turn.onProgress?.({ type: 'step_updated', stepId, kind, target, status });
            }
          } else {
            turn.onProgress?.({ type: 'step_updated', stepId, kind, target, ...(status ? { status } : {}) });
          }
        } else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          if (update.messageId && turn.messageId && update.messageId !== turn.messageId) turn.text = '';
          turn.messageId = update.messageId;
          turn.text += update.content.text;
          turn.onProgress?.({ type: 'composing' });
        }
      }, () => {
        if (this.rpc === rpc) {
          this.rpc = undefined;
          this.sessions.clear();
        }
      }, async (method, params) => {
        if (method !== 'session/request_permission') throw new Error(`Unsupported ACP client request: ${method}`);
        const session = this.sessions.get(params.sessionId);
        const turn = this.turns.get(params.sessionId);
        if (turn) turn.active = true;
        const tool: AcpTool = { ...turn?.tools.get(params.toolCall?.toolCallId), ...params.toolCall };
        const permitted = turn && session?.busy && session.sandboxMode === 'workspace-write'
          && await mayRunWorkspaceTool(this.client, session.cwd, tool, session.nativeAutoMode);
        const allow = permitted && params.options.find((option: { kind: string }) => option.kind === 'allow_once');
        if (!allow && turn) {
          turn.denied = `ACP 工具 ${tool.name ?? tool.kind ?? '调用'} 需要额外授权${tool.rawInput?.BypassSandbox ? '（请求在沙箱外执行）' : ''}`;
          const stepId = typeof params.toolCall?.toolCallId === 'string' && params.toolCall.toolCallId ? params.toolCall.toolCallId : 'permission';
          turn.onProgress?.({ type: 'step_updated', stepId, status: 'error', target: turn.denied });
        }
        const reject = params.options.find((option: { kind: string }) => option.kind === 'reject_once');
        const selected = allow || reject;
        return selected ? { outcome: { outcome: 'selected', optionId: selected.optionId } } : { outcome: { outcome: 'cancelled' } };
      });
      this.rpc = rpc;
      let timer: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          rpc.request<InitializeResult>('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'whiteboard', version: '0.2.1' } }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('ACP initialize timed out')), 25000); timer.unref(); }),
        ]);
        if (result.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${result.protocolVersion}`);
        const caps = result.agentCapabilities;
        this.imagePrompts = caps?.promptCapabilities?.image === true;
        this.resumeMethod = caps?.sessionCapabilities?.resume ? 'session/resume' : caps?.loadSession || caps?.sessionCapabilities?.load ? 'session/load' : undefined;
        this.supportsClose = Boolean(caps?.sessionCapabilities?.close);
        if (this.closed) throw new Error('ACP driver is closed');
      } catch (error) {
        if (this.rpc === rpc) this.rpc = undefined;
        await rpc.close();
        throw error;
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    try { await this.starting; } finally { this.starting = undefined; }
  }

  private rememberModels(state: ModelState): void {
    const model = modelOption(state);
    this.modelSelection = Boolean(model || state.models);
    const values = model?.options?.flatMap(option => option.value ? [option.value] : option.options?.map(item => item.value) ?? []);
    this.models = values ?? state.models?.availableModels?.map(model => model.modelId) ?? [];
    this.defaultModel = currentModel(state) ?? '';
    const reasoning = reasoningOption(state);
    if (this.defaultModel && reasoning) this.modelEfforts.set(this.defaultModel, reasoning);
  }

  async detectCapabilities(): Promise<ProviderCapability> {
    let available = false;
    let availabilityReason: string | undefined;
    try {
      await this.listModels();
      available = true;
    } catch (error) {
      availabilityReason = error instanceof Error ? error.message : String(error);
    }
    return {
      client: this.client,
      displayName: this.client === 'deepseek' ? 'DeepSeek Harness' : 'Antigravity',
      atStart: this.modelSelection,
      perMessage: this.modelSelection,
      defaultModel: this.defaultModel,
      available,
      availabilityReason,
      models: this.models.map(id => {
        const option = this.modelEfforts.get(id);
        const values = option?.options?.flatMap(item => item.value !== undefined ? [{ value: item.value, name: item.name, description: item.description }] : item.options ?? []).filter(item => item.value) ?? [];
        return { id, label: id, client: this.client, isDefault: id === this.defaultModel,
          supportedReasoningEfforts: values.map(item => ({ id: item.value, label: item.name ?? item.value, description: item.description })),
          defaultReasoningEffort: option?.currentValue || null };
      }),
    };
  }

  async listModels(): Promise<string[]> {
    await this.connect();
    const result = await this.rpc!.request<ModelState & { sessionId: string }>('session/new', { cwd: process.cwd(), mcpServers: [] });
    try {
      this.modelEfforts.clear();
      this.rememberModels(result);
      const modelOption = result.configOptions?.find(option => option.category === 'model' || option.id === 'model');
      const modelIds = [...this.models];
      const defaultModel = this.defaultModel;
      if (modelOption) {
        for (const model of modelIds) {
          if (model === defaultModel) continue;
          const state = await this.rpc!.request<ModelState>('session/set_config_option', { sessionId: result.sessionId, configId: modelOption.id, value: model });
          this.rememberModels(state);
        }
        this.models = modelIds;
        this.defaultModel = defaultModel;
      }
      return [...this.models];
    } finally {
      if (this.supportsClose) await this.rpc!.request('session/close', { sessionId: result.sessionId });
    }
  }

  private async enableNativeAutoMode(sessionId: string, state: ModelState): Promise<boolean> {
    const modeOption = state.configOptions?.find(option => option.category === 'mode' || option.id === 'mode');
    if (modeOption) {
      const values = modeOption.options?.flatMap(item => item.value !== undefined ? [item.value] : item.options?.map(child => child.value) ?? []) ?? [];
      if (values.includes('auto')) {
        if (modeOption.currentValue === 'auto') return true;
        try {
          const updated = await this.rpc!.request<ModelState>('session/set_config_option', { sessionId, configId: modeOption.id, value: 'auto' });
          const nextMode = updated.configOptions?.find(option => option.id === modeOption.id || option.category === 'mode');
          return nextMode ? nextMode.currentValue === 'auto' : true;
        } catch {
          return false;
        }
      }
    }
    if (state.modes?.availableModes?.some(mode => mode.id === 'auto')) {
      if (state.modes.currentModeId === 'auto') return true;
      try {
        await this.rpc!.request('session/set_mode', { sessionId, modeId: 'auto' });
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  async startSession(request: DriverSessionRequest): Promise<string> {
    if (request.sandboxMode === 'read-only') throw new Error(`${this.client} ACP has no verified read-only execution mode`);
    await this.connect();
    const cwd = resolve(request.workspaceCwd);
    const result = await this.rpc!.request<ModelState & { sessionId: string }>('session/new', { cwd, mcpServers: [] });
    this.rememberModels(result);
    const nativeAutoMode = await this.enableNativeAutoMode(result.sessionId, result);
    this.sessions.set(result.sessionId, { cwd, sandboxMode: request.sandboxMode, model: currentModel(result), defaultModel: currentModel(result), modelConfigId: modelOption(result)?.id, legacyModels: Boolean(result.models), reasoningOption: reasoningOption(result), defaultReasoning: reasoningOption(result)?.currentValue, nativeAutoMode, busy: false });
    if (request.model) {
      try { await this.setModel(result.sessionId, request.model); } catch (error) {
        this.sessions.delete(result.sessionId);
        if (this.supportsClose) await this.rpc!.request('session/close', { sessionId: result.sessionId });
        throw error;
      }
    }
    return result.sessionId;
  }

  private async setModel(sessionId: string, model: string): Promise<void> {
    const session = this.sessions.get(sessionId)!;
    if (session.modelConfigId) {
      const state = await this.rpc!.request<ModelState>('session/set_config_option', { sessionId, configId: session.modelConfigId, value: model });
      this.rememberModels(state);
      session.model = currentModel(state);
      session.reasoningOption = reasoningOption(state);
      session.defaultReasoning = session.reasoningOption?.currentValue;
    } else if (session.legacyModels) {
      await this.rpc!.request('session/set_model', { sessionId, modelId: model });
      session.model = model;
    } else throw new Error(`${this.client} ACP did not advertise model selection`);
  }

  async sendTurn(request: DriverTurnRequest): Promise<DriverTurnHandle> {
    if (request.sandboxMode === 'read-only') throw new Error(`${this.client} ACP has no verified read-only execution mode`);
    await this.connect();
    let session = this.sessions.get(request.sessionId);
    if (!session) {
      if (!this.resumeMethod) throw new Error(`${this.client} ACP does not advertise session resume or load`);
      const cwd = resolve(request.workspaceCwd);
      session = { cwd, sandboxMode: request.sandboxMode, model: null, defaultModel: null, nativeAutoMode: false, busy: true };
      this.sessions.set(request.sessionId, session);
      try {
        const state = await this.rpc!.request<ModelState>(this.resumeMethod, { sessionId: request.sessionId, cwd, mcpServers: [] });
        this.rememberModels(state);
        session.nativeAutoMode = await this.enableNativeAutoMode(request.sessionId, state);
        session.model = currentModel(state);
        session.defaultModel = currentModel(state);
        session.modelConfigId = modelOption(state)?.id;
        session.legacyModels = Boolean(state.models);
        session.reasoningOption = reasoningOption(state);
        session.defaultReasoning = session.reasoningOption?.currentValue;
      } catch (error) {
        this.sessions.delete(request.sessionId);
        throw error;
      }
    } else {
      if (session.busy) throw new Error('ACP session already has an active turn');
      if (resolve(request.workspaceCwd) !== session.cwd || request.sandboxMode !== session.sandboxMode) throw new Error('ACP session workspace or sandbox mode cannot change');
      session.busy = true;
    }
    try {
      const requestedModel = request.model ?? session.defaultModel;
      if (requestedModel && requestedModel !== session.model) await this.setModel(request.sessionId, requestedModel);
      if (!requestedModel && session.model) throw new Error('ACP did not advertise a default model to restore');
      const option = session.reasoningOption;
      const values = option?.options?.flatMap(item => item.value !== undefined ? [item.value] : item.options?.map(child => child.value) ?? []) ?? [];
      const effort = selectReasoningEffort(request.reasoningEffort, values);
      const desired = effort ?? session.defaultReasoning;
      if (option && desired !== undefined && desired !== option.currentValue) {
        const state = await this.rpc!.request<ModelState>('session/set_config_option', { sessionId: request.sessionId, configId: option.id, value: desired });
        session.reasoningOption = reasoningOption(state);
      }
      const turn: AcpTurn = { text: '', thoughtText: '', sawToolSinceThought: false, active: false, tools: new Map(), onProgress: request.onProgress };
      this.turns.set(request.sessionId, turn);
      const turnId = randomUUID();
      const prompt = (images: boolean) => [
        { type: 'text', text: attachmentPrompt(request.prompt, request.attachments) },
        ...(images ? (request.attachments ?? []).filter(item => item.kind === 'image' && item.data && item.mimeType).map(item => ({ type: 'image', mimeType: item.mimeType, data: item.data })) : []),
        ...(request.attachments ?? []).filter(item => item.kind !== 'image' || !images || !item.data || !item.mimeType)
          .map(item => ({ type: 'resource_link', name: item.name, uri: pathToFileURL(item.path).href, ...(item.mimeType ? { mimeType: item.mimeType } : {}) })),
      ];
      const initialPrompt = prompt(this.imagePrompts);
      const send = (content: ReturnType<typeof prompt>) => this.rpc!.request<{ stopReason: string }>('session/prompt', { sessionId: request.sessionId, prompt: content });
      const completion = send(initialPrompt).catch(error => {
        // DSH raises this exact admission error before queuing the prompt.
        if (this.client !== 'deepseek' || turn.active || !initialPrompt.some(item => item.type === 'image') ||
            !(error instanceof RpcError) || error.code !== -32602 ||
            !/^Invalid params: model ".+" does not declare image input$/.test(error.message)) throw error;
        return send(prompt(false));
      }).then(result => {
        if (turn.denied && !turn.text.trim()) throw new Error(turn.denied);
        if (result.stopReason !== 'end_turn') throw new Error(`ACP turn ended: ${result.stopReason}`);
        return { turnId, text: turn.text };
      }).finally(() => {
        this.turns.delete(request.sessionId);
        session.busy = false;
      });
      void completion.catch(() => {});
      return { completion, appliedReasoningEffort: effort ? session.reasoningOption?.currentValue ?? null : null };
    } catch (error) {
      session.busy = false;
      throw error;
    }
  }

  async cancelTurn(sessionId: string): Promise<void> {
    if (!this.rpc || !this.turns.has(sessionId)) return;
    try {
      this.rpc.notify('session/cancel', { sessionId });
    } catch {
      // Ignore cancel notification failure if transport already closed.
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.starting) await this.starting.catch(() => {});
    const rpc = this.rpc;
    this.rpc = undefined;
    if (rpc) await rpc.close();
    this.sessions.clear();
  }
}

export default AcpDriver;
