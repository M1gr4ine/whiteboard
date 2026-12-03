import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

export class RpcError extends Error {
  constructor(message: string, readonly code: number, readonly data?: unknown) {
    super(message);
    this.name = 'RpcError';
  }
}

/** Newline-delimited JSON-RPC over a single owned child process. */
export class StdioRpc {
  private nextId = 0;
  private readonly pending = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (error: Error) => void;
  }>();
  private failure?: Error;
  private readonly exited: Promise<void>;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    onNotification: (method: string, params: any) => void,
    onClose: (error: Error) => void,
    onRequest?: (method: string, params: any) => unknown | Promise<unknown>,
  ) {
    const fail = (error: Error) => {
      if (this.failure) return;
      this.failure = error;
      for (const request of this.pending.values()) request.reject(error);
      this.pending.clear();
      child.kill();
      onClose(error);
    };
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2048); });
    this.exited = new Promise(resolve => child.once('close', (code, signal) => {
      fail(new Error(`Agent process exited (${signal ?? code}): ${stderr.trim()}`));
      resolve();
    }));
    child.on('error', fail);
    child.stdin.on('error', fail);
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('error', fail);
    lines.on('line', line => {
      if (this.failure || !line.trim()) return;
      try {
        const frame = JSON.parse(line);
        if (typeof frame.method === 'string') {
          if (frame.id === undefined) {
            onNotification(frame.method, frame.params);
          } else {
            const { id, method, params } = frame;
            const reply = (fields: object) => {
              if (!this.failure) this.write({ id, ...fields });
            };
            if (!onRequest) reply({ error: { code: -32601, message: 'Unsupported client method: ' + method } });
            else void Promise.resolve().then(() => onRequest(method, params)).then(
              result => reply({ result: result ?? null }),
              error => reply({ error: { code: -32603, message: String(error) } }),
            ).catch(fail);
          }
          return;
        }
        const request = this.pending.get(frame.id);
        if (!request) return;
        this.pending.delete(frame.id);
        if (frame.error) request.reject(new RpcError(frame.error.message, frame.error.code, frame.error.data));
        else request.resolve(frame.result);
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private write(frame: object): void {
    if (this.failure) throw this.failure;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n');
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.write({ id, method, params });
      this.pending.set(id, { resolve: value => resolve(value as T), reject });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write({ method, params });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    this.child.kill();
    const force = setTimeout(() => this.child.kill('SIGKILL'), 1000);
    try { await this.exited; }
    finally { clearTimeout(force); }
  }
}
