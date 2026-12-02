import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, lstat } from 'node:fs/promises';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { ProviderCapability } from '@whiteboard/protocol';
import { StdioRpc } from './rpc.js';
import type { AgentDriver, DriverSessionRequest, DriverTurnHandle, DriverTurnRequest } from './types.js';

type ModelState = {
  models?: { currentModelId?: string; availableModels?: { modelId: string }[] };
  configOptions?: { id: string; category?: string; currentValue?: string; options?: { value?: string; options?: { value: string }[] }[] }[];
};
type Session = { cwd: string; sandboxMode: DriverSessionRequest['sandboxMode']; model: string | null; defaultModel: string | null; modelConfigId?: string; legacyModels?: boolean; busy: boolean };
type InitializeResult = { protocolVersion: number; agentCapabilities?: { loadSession?: boolean; sessionCapabilities?: { load?: object; resume?: object; close?: object } } };
type AcpTool = { title?: string; name?: string; kind?: string; rawInput?: Record<string, unknown> };
type AcpTurn = { text: string; messageId?: string; denied?: string; tools: Map<string, AcpTool> };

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

async function mayRunWorkspaceTool(client: 'antigravity' | 'deepseek', cwd: string, tool: AcpTool) {
  const input = tool.rawInput ?? {};
  if (input.BypassSandbox || (input.sandbox_permissions && input.sandbox_permissions !== 'workspace-write')) return false;
  if (client === 'antigravity') {
    // agy is started with its native terminal sandbox. A request to leave it is separate.
    if (tool.kind === 'execute' && tool.name === 'run_command' && typeof input.CommandLine === 'string') {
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
  if (input.workdir !== undefined && (typeof input.workdir !== 'string' ||
      (resolve(cwd, input.workdir) !== cwd && !await workspaceFile(cwd, input.workdir)))) return false;
  return input.sandbox_permissions === 'workspace-write' || (/^git status(?: --short)?$/.test(input.command.trim())
    && Object.keys(input).every(key => ['command', 'workdir', 'description', 'timeoutMs'].includes(key)));
}

async function dshEntry(): Promise<string> {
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

  constructor(readonly client: 'antigravity' | 'deepseek') {}

  private async connect(): Promise<void> {
    if (this.closed) throw new Error('ACP driver is closed');
    if (this.starting) return this.starting;
    if (this.rpc) return;
    this.starting = (async () => {
      const entry = this.client === 'deepseek' ? await dshEntry() : undefined;
      const command = entry ? process.execPath : 'agy';
      const args = this.client === 'antigravity'
        ? ['acp', '--sandbox', '--process-per-session']
        : [entry!, '--profile', 'acp'];
      const child = spawn(command, args, { stdio: 'pipe', windowsHide: true,
        env: entry ? { ...process.env, DSH_PERMISSION_MODE: 'workspace-write' } : process.env });
      const rpc = new StdioRpc(child, (method, params) => {
        if (method !== 'session/update') return;
        const turn = this.turns.get(params.sessionId);
        if (!turn) return;
        const update = params.update;
        if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
          if (update.sessionUpdate === 'tool_call') {
            turn.text = '';
            turn.messageId = undefined;
          }
          turn.tools.set(update.toolCallId, { ...turn.tools.get(update.toolCallId), ...update });
        } else if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          if (update.messageId && turn.messageId && update.messageId !== turn.messageId) turn.text = '';
          turn.messageId = update.messageId;
          turn.text += update.content.text;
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
        const tool: AcpTool = { ...turn?.tools.get(params.toolCall?.toolCallId), ...params.toolCall };
        const permitted = turn && session?.busy && session.sandboxMode === 'workspace-write'
          && await mayRunWorkspaceTool(this.client, session.cwd, tool);
        const allow = permitted && params.options.find((option: { kind: string }) => option.kind === 'allow_once');
        if (!allow && turn) turn.denied = `ACP 工具 ${tool.name ?? tool.kind ?? '调用'} 需要额外授权${tool.rawInput?.BypassSandbox ? '（请求在沙箱外执行）' : ''}`;
        const reject = params.options.find((option: { kind: string }) => option.kind === 'reject_once');
        const selected = allow || reject;
        return selected ? { outcome: { outcome: 'selected', optionId: selected.optionId } } : { outcome: { outcome: 'cancelled' } };
      });
      this.rpc = rpc;
      let timer: NodeJS.Timeout | undefined;
      try {
        const result = await Promise.race([
          rpc.request<InitializeResult>('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'whiteboard', version: '0.1.0' } }),
          new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('ACP initialize timed out')), 25000); timer.unref(); }),
        ]);
        if (result.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${result.protocolVersion}`);
        const caps = result.agentCapabilities;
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
    const modelOption = state.configOptions?.find(option => option.category === 'model' || option.id === 'model');
    this.modelSelection = Boolean(modelOption || state.models);
    const values = modelOption?.options?.flatMap(option => option.value ? [option.value] : option.options?.map(item => item.value) ?? []);
    this.models = values ?? state.models?.availableModels?.map(model => model.modelId) ?? [];
    this.defaultModel = modelOption?.currentValue ?? state.models?.currentModelId ?? '';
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
      models: this.models.map(id => ({ id, label: id, client: this.client, isDefault: id === this.defaultModel })),
    };
  }

  async listModels(): Promise<string[]> {
    await this.connect();
    const result = await this.rpc!.request<ModelState & { sessionId: string }>('session/new', { cwd: process.cwd(), mcpServers: [] });
    this.rememberModels(result);
    if (this.supportsClose) await this.rpc!.request('session/close', { sessionId: result.sessionId });
    return [...this.models];
  }

  async startSession(request: DriverSessionRequest): Promise<string> {
    if (request.sandboxMode === 'read-only') throw new Error(`${this.client} ACP has no verified read-only execution mode`);
    await this.connect();
    const cwd = resolve(request.workspaceCwd);
    const result = await this.rpc!.request<ModelState & { sessionId: string }>('session/new', { cwd, mcpServers: [] });
    this.rememberModels(result);
    this.sessions.set(result.sessionId, { cwd, sandboxMode: request.sandboxMode, model: this.defaultModel || null, defaultModel: this.defaultModel || null, modelConfigId: result.configOptions?.find(option => option.category === 'model' || option.id === 'model')?.id, legacyModels: Boolean(result.models), busy: false });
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
    } else if (session.legacyModels) {
      await this.rpc!.request('session/set_model', { sessionId, modelId: model });
    } else throw new Error(`${this.client} ACP did not advertise model selection`);
    session.model = model;
  }

  async sendTurn(request: DriverTurnRequest): Promise<DriverTurnHandle> {
    if (request.sandboxMode === 'read-only') throw new Error(`${this.client} ACP has no verified read-only execution mode`);
    await this.connect();
    let session = this.sessions.get(request.sessionId);
    if (!session) {
      if (!this.resumeMethod) throw new Error(`${this.client} ACP does not advertise session resume or load`);
      const cwd = resolve(request.workspaceCwd);
      session = { cwd, sandboxMode: request.sandboxMode, model: null, defaultModel: null, busy: true };
      this.sessions.set(request.sessionId, session);
      try {
        const state = await this.rpc!.request<ModelState>(this.resumeMethod, { sessionId: request.sessionId, cwd, mcpServers: [] });
        this.rememberModels(state);
        session.model = this.defaultModel || null;
        session.defaultModel = this.defaultModel || null;
        session.modelConfigId = state.configOptions?.find(option => option.category === 'model' || option.id === 'model')?.id;
        session.legacyModels = Boolean(state.models);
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
      const turn: AcpTurn = { text: '', tools: new Map() };
      this.turns.set(request.sessionId, turn);
      const turnId = randomUUID();
      const completion = this.rpc!.request<{ stopReason: string }>('session/prompt', { sessionId: request.sessionId, prompt: [{ type: 'text', text: request.prompt }] }).then(result => {
        if (turn.denied && !turn.text.trim()) throw new Error(turn.denied);
        if (result.stopReason !== 'end_turn') throw new Error(`ACP turn ended: ${result.stopReason}`);
        return { turnId, text: turn.text };
      }).finally(() => {
        this.turns.delete(request.sessionId);
        session.busy = false;
      });
      void completion.catch(() => {});
      return { completion };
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
