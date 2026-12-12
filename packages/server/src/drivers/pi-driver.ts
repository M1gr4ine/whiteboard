import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ProviderCapability } from '@whiteboard/protocol';
import { normalizedPath, resolveAppDataDir, resolvePluginAssetsDir } from '../config.js';
import { piCommand } from './host-cli.js';
import { killProcessTree } from './rpc.js';
import { attachmentPrompt, selectReasoningEffort, type AgentDriver, type DriverSessionRequest, type DriverTurnHandle,
  type DriverTurnRequest } from './types.js';

const efforts = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
type PiModel = { id: string; provider: string; name?: string; input?: string[]; contextWindow?: number; reasoning?: boolean };
type PiState = { sessionId?: string; model?: PiModel; thinkingLevel?: string };
type PiFrame = {
  type: string; id?: string; success?: boolean; error?: string; data?: unknown; aborted?: boolean;
  message?: { role: string; stopReason?: string; errorMessage?: string; content?: { type: string; text?: string }[] };
  assistantMessageEvent?: { type: string; delta?: string };
  toolCallId?: string; toolName?: string; args?: { path?: string; pattern?: string }; isError?: boolean;
};

const modelId = (model?: PiModel) => model?.provider && model.id && model.id !== 'unknown' ? model.provider + '/' + model.id : '';
const guard = () => join(resolvePluginAssetsDir(), 'pi', 'workspace-guard.mjs');

// One isolated, short-lived RPC process per turn. Pi reopens the same session
// from disk; the newline protocol is not JSON-RPC and commands are serialized.
class PiProcess {
  private readonly child;
  private readonly lines: AsyncIterator<string>;
  private readonly exited: Promise<void>;
  private failure?: Error;
  private closing?: Promise<void>;
  private active = false;
  private settled = false;
  private last?: PiFrame['message'];
  private thought = '';

  constructor(private readonly request?: DriverTurnRequest) {
    const bin = piCommand();
    const args = [...bin.args, '--mode', 'rpc', '--no-approve', '--no-extensions', '--no-mcp', '--no-skills',
      '--no-themes', '--no-prompt-templates', '--no-context-files', '--extension', guard()];
    if (request) {
      const scope = createHash('sha256').update(normalizedPath(request.workspaceCwd) + '\0' + request.sandboxMode).digest('hex').slice(0, 24);
      args.push('--session-dir', join(resolveAppDataDir(), 'pi-sessions', scope), '--session-id', request.sessionId,
        '--tools', request.sandboxMode === 'read-only' ? 'read,grep,find,ls' : 'read,grep,find,ls,write,edit');
      if (request.model) args.push('--model', request.model);
      const effort = selectReasoningEffort(request.reasoningEffort, efforts);
      if (effort) args.push('--thinking', effort);
    } else args.push('--no-session', '--no-tools');
    const child = this.child = spawn(bin.command, args, { cwd: request?.workspaceCwd, windowsHide: true,
      detached: process.platform !== 'win32', stdio: 'pipe',
      env: { ...process.env, PI_OFFLINE: '1', WHITEBOARD_PI_ACCESS: request?.sandboxMode ?? 'read-only' } });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.lines = lines[Symbol.asyncIterator]();
    const fail = (error: Error) => { this.failure ??= error; lines.close(); };
    child.once('error', fail);
    child.stdin.on('error', fail);
    lines.on('error', fail);
    child.stderr.resume();
    this.exited = new Promise(resolve => child.once('close', () => resolve()));
  }

  private async next(): Promise<PiFrame> {
    const frame = await this.lines.next();
    if (this.failure) throw this.failure;
    if (frame.done) throw new Error('Pi exited before completion. Check the Pi version and model configuration.');
    return JSON.parse(frame.value);
  }

  private observe(event: PiFrame) {
    const progress = this.request?.onProgress;
    if (event.type === 'message_end' && event.message?.role === 'assistant') {
      this.last = event.message;
      this.thought = '';
    } else if (event.type === 'message_update') {
      const chunk = event.assistantMessageEvent;
      if (chunk?.type === 'text_delta') progress?.({ type: 'composing' });
      if (chunk?.type === 'thinking_delta') {
        this.thought += chunk.delta ?? '';
        progress?.({ type: 'thought', text: this.thought });
      }
    } else if (event.type === 'tool_execution_start' && event.toolCallId) {
      const tool = event.toolName ?? 'tool';
      progress?.({ type: 'step_started', stepId: event.toolCallId, target: event.args?.path ?? event.args?.pattern ?? tool,
        kind: tool === 'read' ? 'read' : ['edit', 'write'].includes(tool) ? 'edit' : 'search' });
    } else if (event.type === 'tool_execution_end' && event.toolCallId) {
      progress?.({ type: 'step_updated', stepId: event.toolCallId, status: event.isError ? 'error' : 'done' });
    } else if (event.type === 'agent_settled') {
      this.settled = true;
      if (event.aborted) throw new Error('Pi turn cancelled');
    }
  }

  async ask<T>(type: string, fields: object = {}): Promise<T> {
    if (this.failure) throw this.failure;
    const id = randomUUID();
    this.child.stdin.write(JSON.stringify({ id, type, ...fields }) + '\n');
    const timer = setTimeout(() => {
      this.failure = new Error('Pi RPC timed out: ' + type);
      // The owner awaits the same cleanup in its finally block.
      void this.close().catch(() => {});
    }, 15_000);
    try {
      for (;;) {
        const event = await this.next();
        if (event.type !== 'response') { this.observe(event); continue; }
        if (event.id !== id) continue;
        if (!event.success) throw new Error(event.error ?? 'Pi rejected ' + type);
        return event.data as T;
      }
    } finally { clearTimeout(timer); }
  }

  async ready() {
    const { commands } = await this.ask<{ commands: { name: string; source: string; sourceInfo?: { path?: string } }[] }>('get_commands');
    if (!commands.some(c => c.name === 'whiteboard-scope' && c.source === 'extension' && c.sourceInfo?.path &&
        normalizedPath(c.sourceInfo.path) === normalizedPath(guard()))) throw new Error('Pi workspace guard did not load');
    return this.ask<PiState>('get_state');
  }

  async send(request: DriverTurnRequest) {
    const state = await this.ready();
    if (state.sessionId !== request.sessionId) throw new Error('Pi opened a different session');
    if (!modelId(state.model)) throw new Error('Pi 没有可用模型，请在 Pi 中配置提供方。');
    if (request.model && ![modelId(state.model), state.model?.id].includes(request.model)) throw new Error('Pi selected a different model');
    request.signal?.throwIfAborted();
    const images = state.model?.input?.includes('image') ? (request.attachments ?? []).flatMap(a =>
      a.kind === 'image' && a.data && a.mimeType ? [{ type: 'image', data: a.data, mimeType: a.mimeType }] : []) : [];
    this.active = true;
    const result = await this.ask<{ disposition: string }>('prompt', {
      message: attachmentPrompt(request.prompt, request.attachments), ...(images.length ? { images } : {}),
    });
    if (result?.disposition !== 'started') throw new Error('Pi did not start the requested turn');
    return state.thinkingLevel ?? null;
  }

  async complete() {
    // agent_end can be followed by compaction or an automatic retry.
    while (!this.settled) this.observe(await this.next());
    if (this.last?.stopReason !== 'stop') throw new Error(this.last?.errorMessage ?? 'Pi did not finish normally');
    const text = this.last.content?.filter(c => c.type === 'text').map(c => c.text).join('') ?? '';
    const stats = await this.ask<{ tokens?: { total?: number } }>('get_session_stats');
    return { turnId: randomUUID(), text, tokensTotal: stats.tokens?.total };
  }

  close(cancel = false): Promise<void> {
    if (this.closing) return this.closing;
    if (cancel) this.failure ??= new Error('Pi turn cancelled');
    if (this.active && !this.settled && this.child.stdin.writable) this.child.stdin.write('{"type":"abort"}\n');
    this.child.stdin.end();
    return this.closing = this.stop();
  }

  private async stop() {
    const wait = async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([this.exited.then(() => true), new Promise<false>(resolve => {
          timer = setTimeout(() => resolve(false), 2500);
        })]);
      } finally { if (timer) clearTimeout(timer); }
    };
    if (await wait()) return;
    const error = await killProcessTree(this.child);
    if (await wait()) return;
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.child.stdin.destroy();
    if (this.child.exitCode === null && this.child.signalCode === null) {
      throw new Error('Pi process tree did not stop', { cause: error });
    }
  }
}

export class PiDriver implements AgentDriver {
  readonly client = 'pi';
  private readonly processes = new Map<string, PiProcess>();
  private closed = false;

  async detectCapabilities(): Promise<ProviderCapability> {
    if (this.closed) throw new Error('Pi driver is closed');
    const key = randomUUID();
    let child: PiProcess | undefined;
    try {
      child = new PiProcess();
      this.processes.set(key, child);
      const state = await child.ready();
      const { models } = await child.ask<{ models: PiModel[] }>('get_available_models');
      const available = models.filter(m => modelId(m));
      return { client: this.client, displayName: 'Pi Coding Agent', available: !!available.length,
        availabilityReason: available.length ? undefined : '请先在 Pi 中配置模型或登录。',
        atStart: true, perMessage: true, defaultModel: modelId(state.model),
        honestDefaultNotice: 'Pi RPC 仅允许工作区文件和搜索工具，不执行终端命令。',
        models: available.map(m => ({ id: modelId(m), label: m.name || modelId(m), client: this.client,
          contextWindow: m.contextWindow, isDefault: modelId(m) === modelId(state.model),
          supportedReasoningEfforts: m.reasoning ? efforts.map(id => ({ id, label: id })) : [] })) };
    } catch (error) {
      return { client: this.client, displayName: 'Pi Coding Agent', available: false,
        availabilityReason: error instanceof Error ? error.message : String(error),
        atStart: true, perMessage: true, defaultModel: '', models: [] };
    } finally { this.processes.delete(key); await child?.close(); }
  }

  async listModels() { return (await this.detectCapabilities()).models.map(m => m.id); }

  async startSession(_request: DriverSessionRequest) {
    if (this.closed) throw new Error('Pi driver is closed');
    piCommand();
    return randomUUID();
  }

  async sendTurn(request: DriverTurnRequest): Promise<DriverTurnHandle> {
    if (this.closed) throw new Error('Pi driver is closed');
    request.signal?.throwIfAborted();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(request.sessionId)) throw new Error('Invalid Pi session ID');
    if (request.model?.startsWith('-')) throw new Error('Invalid Pi model ID');
    if (this.processes.has(request.sessionId)) throw new Error('Pi session already has an active turn');
    const child = new PiProcess(request);
    this.processes.set(request.sessionId, child);
    const finish = async () => {
      try { await child.close(); }
      finally { this.processes.delete(request.sessionId); }
    };
    try {
      const appliedReasoningEffort = await child.send(request);
      const completion = child.complete().finally(finish);
      void completion.catch(() => {});
      return { appliedReasoningEffort, completion };
    } catch (error) {
      await finish();
      throw error;
    }
  }

  async cancelTurn(sessionId: string) { await this.processes.get(sessionId)?.close(true); }

  async close() {
    this.closed = true;
    await Promise.all([...this.processes.values()].map(child => child.close(true)));
  }
}
