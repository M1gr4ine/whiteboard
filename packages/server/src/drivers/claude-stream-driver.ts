import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import type { ProviderCapability } from '@whiteboard/protocol';
import type { AgentDriver, DriverSessionRequest, DriverTurnCompletion, DriverTurnHandle, DriverTurnRequest } from './types.js';

type ClaudeEvent = {
  type: string;
  subtype?: string;
  session_id?: string;
  result?: string;
  is_error?: boolean;
  usage?: { input_tokens?: number; output_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number };
};

export class ClaudeStreamDriver implements AgentDriver {
  readonly client = 'claude' as const;
  private readonly newSessions = new Set<string>();
  private readonly sessionTokens = new Map<string, number>();
  private readonly processes = new Map<string, ChildProcessWithoutNullStreams>();
  private capability?: Promise<ProviderCapability>;
  private closed = false;

  constructor(private readonly command = 'claude', private readonly commandArgs: string[] = []) {}

  async detectCapabilities(): Promise<ProviderCapability> {
    this.capability ??= this.probeCapabilities();
    return this.capability;
  }

  private async probeCapabilities(): Promise<ProviderCapability> {
    let available = false;
    let availabilityReason: string | undefined;
    try {
      const help = await new Promise<string>((resolve, reject) => {
        const child = spawn(this.command, [...this.commandArgs, '--help'], { stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        child.once('error', reject);
        child.once('close', code => code === 0 ? resolve(output) : reject(new Error(`Claude --help exited with code ${code}: ${output}`)));
      });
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
      honestDefaultNotice: '使用 Claude CLI 当前默认模型；CLI 未提供模型列表命令',
      available,
      availabilityReason,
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
    if (request.sandboxMode === 'read-only') {
      args.push('--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk');
    } else {
      args.push('--permission-mode', 'acceptEdits');
    }

    const child = spawn(this.command, args, { cwd: request.workspaceCwd, stdio: 'pipe' });
    this.processes.set(request.sessionId, child);
    const turnId = randomUUID();
    let stderr = '';
    let result: DriverTurnCompletion | undefined;
    let failure: Error | undefined;
    let sawResult = false;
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
          child.stdin.end(`${JSON.stringify({ type: 'user', message: { role: 'user', content: request.prompt } })}\n`, resolve);
        });
      });
    } catch (error) {
      child.kill();
      throw error;
    }
    return { completion };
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
