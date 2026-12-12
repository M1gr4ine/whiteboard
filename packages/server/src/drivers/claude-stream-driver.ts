import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { LiveStepKind, ProviderCapability } from '@whiteboard/protocol';
import { claudeCommand } from './host-cli.js';
import { attachmentPrompt, selectReasoningEffort } from './types.js';
import type { AgentDriver, DriverSessionRequest, DriverTurnCompletion, DriverTurnHandle, DriverTurnRequest } from './types.js';

type ClaudeContentBlock = {
  type?: string;
  thinking?: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  is_error?: boolean;
};

type ClaudeEvent = {
  type: string;
  subtype?: string;
  session_id?: string;
  result?: string;
  is_error?: boolean;
  message?: { role?: string; content?: ClaudeContentBlock[] };
  content?: ClaudeContentBlock[];
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
};

function classifyClaudeTool(name: string | undefined, input: Record<string, unknown> | undefined): { kind: LiveStepKind; target: string } {
  const toolName = name?.trim() || 'tool';
  const lower = toolName.toLowerCase();
  let kind: LiveStepKind = 'tool';
  if (['read', 'view', 'notebookread'].includes(lower)) kind = 'read';
  else if (['grep', 'glob', 'websearch', 'webfetch', 'ls', 'search'].includes(lower)) kind = 'search';
  else if (['edit', 'write', 'multiedit', 'notebookedit'].includes(lower)) kind = 'edit';
  else if (['bash', 'killshell'].includes(lower)) kind = 'command';

  const candidate =
    input?.file_path ??
    input?.path ??
    input?.notebook_path ??
    input?.command ??
    input?.description ??
    input?.pattern ??
    input?.query ??
    input?.url ??
    toolName;
  return { kind, target: typeof candidate === 'string' && candidate.trim() ? candidate : toolName };
}

export class ClaudeStreamDriver implements AgentDriver {
  readonly client = 'claude' as const;
  private readonly newSessions = new Set<string>();
  private readonly sessionTokens = new Map<string, number>();
  private readonly processes = new Map<string, ChildProcessWithoutNullStreams>();
  private capability?: Promise<ProviderCapability>;
  private closed = false;
  private efforts: string[] = [];
  private supportsAutoMode = false;

  constructor(private readonly command = claudeCommand() ?? 'claude', private readonly commandArgs: string[] = []) {}

  async detectCapabilities(): Promise<ProviderCapability> {
    this.capability ??= this.probeCapabilities();
    return this.capability;
  }

  private async probeCapabilities(): Promise<ProviderCapability> {
    let available = false;
    let availabilityReason: string | undefined;
    try {
      const help = await new Promise<string>((resolve, reject) => {
        const child = spawn(this.command, [...this.commandArgs, '--help'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
        let output = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve(output) : reject(new Error(`Claude --help exited with code ${code}: ${output}`)));
      });
      const effortLine = help.match(/--effort\s+<[^>]+>[\s\S]*?\(([^)]+)\)/);
      this.efforts = effortLine ? effortLine[1].split(',').map(value => value.trim()).filter(value => /^[a-z][a-z0-9_-]*$/.test(value)) : [];
      const modeSection = help.match(/--permission-mode[^\n]*(?:\n\s+[^\n]*){0,4}/)?.[0] ?? '';
      this.supportsAutoMode = /["'\s,(]auto["'\s,)]/.test(modeSection);
      const required = ['--input-format', '--output-format', 'stream-json', '--session-id', '--resume', '--model', '--strict-mcp-config', '--safe-mode', '--tools', '--permission-mode', '--permission-prompts', 'dontAsk', 'acceptEdits'];
      const missing = required.filter(flag => !help.includes(flag));
      available = missing.length === 0;
      if (!available) availabilityReason = `Claude CLI does not support required flags: ${missing.join(', ')}`;
    } catch (error) {
      availabilityReason = error instanceof Error ? error.message : String(error);
    }
    return {
      client: this.client,
      displayName: 'Claude Code',
      atStart: true,
      perMessage: true,
      defaultModel: '',
      honestDefaultNotice: this.supportsAutoMode
        ? '使用 Claude CLI 当前默认模型（可写岗位默认开启自动审核 --permission-mode auto）'
        : '使用 Claude CLI 当前默认模型；CLI 未提供模型列表命令',
      available,
      availabilityReason,
      supportedReasoningEfforts: this.efforts.map(id => ({ id, label: id })),
      reasoningEffortNotice: this.efforts.length ? '通过 Claude CLI --effort 传递，实际支持范围取决于所选模型' : undefined,
      models: [],
    };
  }

  async listModels(): Promise<string[]> {
    return [];
  }

  async startSession(_request: DriverSessionRequest): Promise<string> {
    if (this.closed) throw new Error('Claude driver is closed');
    const capability = await this.detectCapabilities();
    if (!capability.available) throw new Error(capability.availabilityReason);
    if (this.closed) throw new Error('Claude driver is closed');
    const sessionId = randomUUID();
    this.newSessions.add(sessionId);
    this.sessionTokens.set(sessionId, 0);
    return sessionId;
  }

  async sendTurn(request: DriverTurnRequest): Promise<DriverTurnHandle> {
    if (this.closed) throw new Error('Claude driver is closed');
    if (this.processes.has(request.sessionId)) throw new Error('Claude session already has an active turn');
    const capability = await this.detectCapabilities();
    if (!capability.available) throw new Error(capability.availabilityReason);
    if (this.closed) throw new Error('Claude driver is closed');
    if (this.processes.has(request.sessionId)) throw new Error('Claude session already has an active turn');

    const isNew = this.newSessions.has(request.sessionId);
    const args = [...this.commandArgs, '-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
      isNew ? '--session-id' : '--resume', request.sessionId, '--strict-mcp-config', '--safe-mode', '--permission-prompts', 'none'];
    if (request.model) args.push('--model', request.model);
    const effort = selectReasoningEffort(request.reasoningEffort, this.efforts);
    if (effort) args.push('--effort', effort);
    if (request.sandboxMode === 'read-only') {
      args.push('--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk');
    } else {
      args.push('--permission-mode', this.supportsAutoMode ? 'auto' : 'acceptEdits');
    }

    request.signal?.throwIfAborted();
    const child = spawn(this.command, args, { cwd: request.workspaceCwd, stdio: 'pipe', windowsHide: true });
    this.processes.set(request.sessionId, child);
    const turnId = randomUUID();
    let stderr = '';
    let result: DriverTurnCompletion | undefined;
    let failure: Error | undefined;
    let sawResult = false;
    let stepSeq = 0;
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
    child.stdin.on('error', error => { failure = error; });
    const lines = createInterface({ input: child.stdout });
    const completion = new Promise<DriverTurnCompletion>((resolve, reject) => {
      lines.on('line', line => {
        let event: ClaudeEvent;
        try {
          event = JSON.parse(line) as ClaudeEvent;
        } catch {
          failure = new Error(`Invalid Claude stream-json event: ${line}`);
          child.kill();
          return;
        }
        if (event.type === 'system' && event.subtype === 'init') this.newSessions.delete(request.sessionId);
        if (event.type === 'assistant' && request.onProgress) {
          const blocks = Array.isArray(event.message?.content)
            ? event.message!.content!
            : Array.isArray(event.content)
              ? event.content!
              : [];
          for (const block of blocks) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'thinking') {
              const text = block.thinking ?? block.text ?? '';
              if (text) request.onProgress({ type: 'thought', text });
            } else if (block.type === 'tool_use') {
              const { kind, target } = classifyClaudeTool(block.name, block.input);
              const stepId = typeof block.id === 'string' && block.id ? block.id : `claude-step-${++stepSeq}`;
              request.onProgress({ type: 'step_started', stepId, kind, target });
            } else if (block.type === 'text' && block.text?.trim()) {
              request.onProgress({ type: 'composing' });
            }
          }
        }
        if (event.type === 'user' && request.onProgress) {
          const blocks = Array.isArray(event.message?.content)
            ? event.message!.content!
            : Array.isArray(event.content)
              ? event.content!
              : [];
          for (const block of blocks) {
            if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id) {
              request.onProgress({ type: 'step_updated', stepId: block.tool_use_id, status: block.is_error ? 'error' : 'done' });
            }
          }
        }
        if (event.type !== 'result') return;
        sawResult = true;
        const previousTokens = this.sessionTokens.get(request.sessionId);
        if (event.usage && typeof event.usage.input_tokens === 'number' && typeof event.usage.output_tokens === 'number' && previousTokens !== undefined) {
          const usage = event.usage;
          this.sessionTokens.set(request.sessionId, previousTokens + (usage.input_tokens ?? 0) + (usage.output_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0));
        } else {
          this.sessionTokens.delete(request.sessionId);
        }
        if (event.is_error || event.subtype !== 'success') {
          failure = new Error(event.result || `Claude turn failed: ${event.subtype}`);
          return;
        }
        result = { turnId, text: event.result ?? '' };
        const tokensTotal = this.sessionTokens.get(request.sessionId);
        if (tokensTotal !== undefined) result.tokensTotal = tokensTotal;
      });
      child.once('error', error => { failure = error; });
      child.once('close', (code, signal) => {
        this.processes.delete(request.sessionId);
        lines.close();
        if (failure) {
          if (!sawResult) this.sessionTokens.delete(request.sessionId);
          reject(failure);
        } else if (code !== 0 || !result) {
          this.sessionTokens.delete(request.sessionId);
          reject(new Error(`Claude exited without a successful result (code ${code}, signal ${signal}): ${stderr.trim()}`));
        } else resolve(result);
      });
    });
    // A child can fail before the caller receives the handle.
    void completion.catch(() => {});
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('error', reject);
        child.stdin.once('error', reject);
        child.once('spawn', () => {
          const text = attachmentPrompt(request.prompt, request.attachments);
          const images = (request.attachments ?? []).filter(item => item.kind === 'image' && item.data && item.mimeType);
          const content = images.length ? [{ type: 'text', text }, ...images.map(item => ({ type: 'image', source: { type: 'base64', media_type: item.mimeType, data: item.data } }))] : text;
          child.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`, resolve);
        });
      });
    } catch (error) {
      child.kill();
      throw error;
    }
    return { completion, appliedReasoningEffort: effort ?? null };
  }

  async cancelTurn(sessionId: string): Promise<void> {
    this.processes.get(sessionId)?.kill();
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.processes.values()].map(child => new Promise<void>(resolve => {
      child.once('close', () => resolve());
      child.kill();
    })));
    this.newSessions.clear();
    this.sessionTokens.clear();
  }
}

export default ClaudeStreamDriver;
