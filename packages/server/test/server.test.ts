import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createInterface } from 'node:readline';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { storeUpload } from '../src/attachments.js';
import { BoardEngine } from '@whiteboard/engine';
import {
  MCP_TOOL_NAMES,
  type AnswerCardResponse,
  type BoardDeltaEvent,
  type BoardEditResponse,
  type BoardPostResponse,
  type BoardReadResponse,
  type BoardRetractResponse,
  type BoardStartRunResponse,
  type BoardUndoRetractResponse,
  type BootstrapResponse,
  type CreateRoleProfileResponse,
  type DeleteRoleProfileResponse,
  type DemoActionResponse,
  type HealthResponse,
  type RunDetail,
  type UpdateRoleProfileResponse,
} from '@whiteboard/protocol';
import {
  createHttpServer,
  createMcpServer,
  resolveDbPath,
  startWhiteboardServer,
} from '../src/index.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(THIS_DIR, '..');
const CLI_MCP_DIST = path.join(SERVER_ROOT, 'dist', 'cli-mcp.js');
const CLI_MCP_SRC = path.join(SERVER_ROOT, 'src', 'cli-mcp.ts');

interface ParsedSseFrame {
  id: string | null;
  event: BoardDeltaEvent;
}

class SseTestClient {
  private readonly req: http.ClientRequest;
  private readonly events: ParsedSseFrame[] = [];
  private readonly waiters: Array<() => void> = [];
  private buffer = '';
  readonly connected: Promise<void>;

  constructor(url: string, headers: Record<string, string> = {}) {
    let resolveConnected!: () => void;
    let rejectConnected!: (err: Error) => void;
    this.connected = new Promise((resolve, reject) => {
      resolveConnected = resolve;
      rejectConnected = reject;
    });

    this.req = http.get(url, { headers }, (res) => {
      if (res.statusCode !== 200) {
        rejectConnected(new Error(`SSE failed with status ${res.statusCode}`));
        return;
      }
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        this.buffer += chunk;
        let idx = this.buffer.indexOf('\n\n');
        while (idx !== -1) {
          const rawFrame = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 2);
          this.parseFrame(rawFrame, resolveConnected);
          idx = this.buffer.indexOf('\n\n');
        }
      });
    });

    this.req.on('error', (err) => {
      rejectConnected(err);
    });
  }

  private parseFrame(rawFrame: string, onConnected: () => void): void {
    const lines = rawFrame.split(/\r?\n/);
    let id: string | null = null;
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith(':')) {
        if (line.includes('connected')) {
          onConnected();
        }
        continue;
      }
      if (line.startsWith('id:')) {
        id = line.slice(3).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trim());
      }
    }
    if (dataLines.length > 0) {
      onConnected();
      const parsed = JSON.parse(dataLines.join('\n')) as BoardDeltaEvent;
      this.events.push({ id, event: parsed });
      const pending = this.waiters.splice(0, this.waiters.length);
      for (const wake of pending) {
        wake();
      }
    }
  }

  get received(): ParsedSseFrame[] {
    return this.events;
  }

  async waitFor(
    predicate: (frames: ParsedSseFrame[]) => boolean,
    timeoutMs = 5_000,
  ): Promise<ParsedSseFrame[]> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this.events)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for SSE event. Received ${this.events.length} frames: ${JSON.stringify(
            this.events.map((f) => ({ id: f.id, type: f.event.type })),
          )}`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return this.events;
  }

  close(): void {
    this.req.destroy();
  }
}

async function fetchJson<T>(
  url: string,
  init?: RequestInit,
): Promise<{ status: number; data: T; headers: Headers }> {
  const res = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = (await res.json()) as T;
  return { status: res.status, data, headers: res.headers };
}

test('1. HTTP API endpoints, CORS, static UI, and Demo Director actions', async () => {
  const started = await startWhiteboardServer({
    dbPath: ':memory:',
    host: '127.0.0.1',
    port: 0,
    autoSeed: true,
    walPollIntervalMs: 100,
  });

  try {
    // CORS preflight
    const preflight = await fetch(`${started.url}/api/health`, {
      method: 'OPTIONS',
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(preflight.status, 204);
    assert.equal(
      preflight.headers.get('access-control-allow-origin'),
      'http://localhost:5173',
    );

    // GET /api/health
    const health = await fetchJson<HealthResponse>(`${started.url}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);
    assert.equal(health.data.dbPath, ':memory:');
    assert.ok(health.data.globalRevision > 0);

    // GET /api/bootstrap (atomic snapshot + revision watermark)
    const boot = await fetchJson<BootstrapResponse>(
      `${started.url}/api/bootstrap`,
    );
    assert.equal(boot.status, 200);
    assert.equal(typeof boot.data.revision, 'number');
    assert.ok((boot.data.revision ?? -1) >= 0);
    assert.ok(boot.data.serverInfo.globalRevision > 0);
    assert.ok(boot.data.workflows.length >= 3);
    assert.ok(boot.data.roles.length >= 6);
    assert.ok(boot.data.providers.length >= 4);
    assert.ok(boot.data.runs.length >= 3);
    assert.ok(boot.data.activeRunDetail !== null);
    assert.ok(boot.data.projection.standingApprovals.length >= 1);

    // POST /api/runs + idempotency
    const callId = 'http-test-start-run-1';
    const created1 = await fetchJson<BoardStartRunResponse>(
      `${started.url}/api/runs`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: 'HTTP E2E Verification Run',
          requirement: 'Verify REST lifecycle and timeliness over HTTP',
          project: 'whiteboard',
          presetId: 'parallel-feature',
          callId,
        }),
      },
    );
    assert.equal(created1.status, 201);
    assert.equal(created1.data.ok, true);
    const createdRunId = created1.data.run.runId;

    const createdReplay = await fetchJson<BoardStartRunResponse>(
      `${started.url}/api/runs`,
      {
        method: 'POST',
        body: JSON.stringify({
          title: 'HTTP E2E Verification Run',
          requirement: 'Verify REST lifecycle and timeliness over HTTP',
          project: 'whiteboard',
          presetId: 'parallel-feature',
          callId,
        }),
      },
    );
    assert.equal(createdReplay.status, 200);
    assert.equal(createdReplay.data.run.runId, createdRunId);
    assert.equal(createdReplay.data.idempotentReplay, true);

    // Exercise the UI's simulated role operations on an owned demo fixture.
    const runId = 'run_auth_refresh';
    const detail = await fetchJson<RunDetail>(
      `${started.url}/api/runs/${encodeURIComponent(runId)}`,
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.data.run.runId, runId);

    // POST /api/runs/:runId/posts -> PATCH edit -> DELETE retract -> POST undo -> read -> ALREADY_PULLED
    const posted = await fetchJson<BoardPostResponse>(
      `${started.url}/api/runs/${encodeURIComponent(runId)}/posts`,
      {
        method: 'POST',
        body: JSON.stringify({
          text: '@backend 请同步实现 WAL 增量游标',
          kind: 'note',
        }),
      },
    );
    assert.equal(posted.status, 201);
    assert.equal(posted.data.posted, true);
    const seq = posted.data.post.seq;

    const edited = await fetchJson<BoardEditResponse>(
      `${started.url}/api/runs/${encodeURIComponent(runId)}/posts/${seq}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          text: '@backend 请同步实现 WAL 增量游标（补充测试）',
        }),
      },
    );
    assert.equal(edited.status, 200);
    assert.equal(edited.data.ok, true);
    assert.match(edited.data.post.body, /补充测试/);

    const retracted = await fetchJson<BoardRetractResponse>(
      `${started.url}/api/runs/${encodeURIComponent(runId)}/posts/${seq}`,
      { method: 'DELETE' },
    );
    assert.equal(retracted.status, 200);
    assert.equal(retracted.data.ok, true);

    const undone = await fetchJson<BoardUndoRetractResponse>(
      `${started.url}/api/runs/${encodeURIComponent(runId)}/posts/${seq}/undo`,
      { method: 'POST', body: '{}' },
    );
    assert.equal(undone.status, 200);
    assert.equal(undone.data.ok, true);

    const readResp = await fetchJson<BoardReadResponse>(
      `${started.url}/api/runs/${encodeURIComponent(runId)}/read`,
      {
        method: 'POST',
        body: JSON.stringify({ asRoleId: 'backend' }),
      },
    );
    assert.equal(readResp.status, 200);
    assert.equal(readResp.data.ok, true);
    assert.ok(readResp.data.lastPulledSeq >= seq);

    const editAfterPull = await fetchJson<BoardEditResponse>(
      `${started.url}/api/runs/${encodeURIComponent(runId)}/posts/${seq}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ text: 'too late to edit' }),
      },
    );
    assert.equal(editAfterPull.data.ok, false);
    assert.equal(editAfterPull.data.code, 'ALREADY_PULLED');

    // Decision ask + atomic answer + race loser
    const asked = await fetchJson<{
      ok: true;
      post: { seq: number };
      decisionId: string;
    }>(`${started.url}/api/runs/${encodeURIComponent(runId)}/decisions`, {
      method: 'POST',
      body: JSON.stringify({
        asRoleId: 'architect',
        question: 'SSE 增量同步是否使用 board_changes 表？',
        whyAsking: '决定跨进程 WAL 事件粒度',
        options: [
          { id: 'changes', label: '使用 board_changes 精确增量', recommended: true },
          { id: 'reset', label: '仅全量快照刷新' },
        ],
      }),
    });
    assert.equal(asked.status, 201);
    const decisionSeq = asked.data.post.seq;

    const winner = await fetchJson<AnswerCardResponse>(
      `${started.url}/api/runs/${encodeURIComponent(runId)}/decisions/${decisionSeq}/answer`,
      {
        method: 'POST',
        body: JSON.stringify({
          selectedOptionIds: ['changes'],
          surface: 'hud',
        }),
      },
    );
    assert.equal(winner.data.ok, true);

    const loser = await fetchJson<AnswerCardResponse>(
      `${started.url}/api/runs/${encodeURIComponent(runId)}/decisions/${decisionSeq}/answer`,
      {
        method: 'POST',
        body: JSON.stringify({
          selectedOptionIds: ['reset'],
          surface: 'hub',
        }),
      },
    );
    assert.equal(loser.data.ok, false);
    assert.equal(loser.data.code, 'DECISION_ALREADY_RESOLVED');

    // PATCH /api/roles/:roleId + POST /api/roles + DELETE /api/roles/:roleId
    const avatarPng =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const roleUpdated = await fetchJson<UpdateRoleProfileResponse>(
      `${started.url}/api/roles/qa`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          title: 'QA 与自动化验收工程师',
          responsibilities: '自动化验收与回归测试',
          avatarUrl: avatarPng,
        }),
      },
    );
    assert.equal(roleUpdated.status, 200);
    assert.equal(roleUpdated.data.role.title, 'QA 与自动化验收工程师');
    assert.equal(roleUpdated.data.role.avatarUrl, avatarPng);
    assert.equal(roleUpdated.data.role.builtin, true);

    const roleCreated = await fetchJson<CreateRoleProfileResponse>(
      `${started.url}/api/roles`,
      {
        method: 'POST',
        body: JSON.stringify({
          roleId: 'sec-auditor',
          title: '安全审计',
          responsibilities: '依赖漏洞与权限边界审计',
          client: 'codex',
          avatarUrl: avatarPng,
        }),
      },
    );
    assert.equal(roleCreated.status, 201);
    assert.equal(roleCreated.data.role.roleId, 'sec-auditor');
    assert.equal(roleCreated.data.role.builtin, false);

    const builtinDel = await fetchJson<{ ok: false; code: string }>(
      `${started.url}/api/roles/qa`,
      { method: 'DELETE' },
    );
    assert.equal(builtinDel.status, 400);
    assert.equal(builtinDel.data.code, 'INVALID_ARGUMENT');

    const customDel = await fetchJson<DeleteRoleProfileResponse>(
      `${started.url}/api/roles/sec-auditor`,
      { method: 'DELETE' },
    );
    assert.equal(customDel.status, 200);
    assert.deepEqual(customDel.data, { ok: true, roleId: 'sec-auditor' });

    // Non-reset demo action targeting a real run -> 403 NOT_AUTHOR (D1)
    const badDemo = await fetchJson<{ ok: false; code: string }>(
      `${started.url}/api/demo/pull`,
      { method: 'POST', body: JSON.stringify({ runId: createdRunId }) },
    );
    assert.equal(badDemo.status, 403);
    assert.equal(badDemo.data.code, 'NOT_AUTHOR');

    // POST /api/demo/reset ignores real runId and preserves real production runs (C8, C9, D1)
    const resetRes = await fetchJson<DemoActionResponse>(
      `${started.url}/api/demo/reset`,
      { method: 'POST', body: JSON.stringify({ runId: createdRunId }) },
    );
    assert.equal(resetRes.status, 200);
    assert.equal(resetRes.data.ok, true);
    assert.equal(resetRes.data.action, 'reset');

    const survived = await fetchJson<RunDetail>(
      `${started.url}/api/runs/${encodeURIComponent(createdRunId)}`,
    );
    assert.equal(survived.status, 200);
    assert.equal(survived.data.run.title, 'HTTP E2E Verification Run');

    // Root GET / (either built SPA index.html or landing HTML)
    const rootRes = await fetch(`${started.url}/`);
    assert.equal(rootRes.status, 200);
    assert.match(rootRes.headers.get('content-type') ?? '', /text\/html/);
  } finally {
    await started.close();
  }
});

test('a future or malformed SSE cursor resets only its own connection and resumes at the current tip', async () => {
  const started = await startWhiteboardServer({ dbPath: ':memory:', port: 0, autoSeed: true });
  const clients: SseTestClient[] = [];
  try {
    const boot = await fetchJson<BootstrapResponse>(`${started.url}/api/bootstrap`);
    const tip = boot.data.revision!;
    const runId = boot.data.activeRunDetail!.run.runId;
    const open = (cursor: string) => {
      const client = new SseTestClient(`${started.url}/events`, { 'Last-Event-ID': cursor });
      clients.push(client);
      return client;
    };
    const valid = open(String(tip));
    await valid.connected;
    for (const cursor of [String(tip + 1000), '3x']) {
      const client = open(cursor);
      await client.waitFor(frames => frames.length > 0);
      assert.equal(client.received[0].event.type, 'SnapshotReset');
      assert.equal(client.received[0].id, String(tip));
    }
    await fetchJson(`${started.url}/api/runs/${runId}/posts`, {
      method: 'POST', body: JSON.stringify({ text: 'after cursor recovery' }),
    });
    await Promise.all(clients.map(client => client.waitFor(frames => frames.some(f => f.event.type === 'PostCreated'))));
    assert.ok(valid.received.every(f => f.event.type !== 'SnapshotReset'));
    for (const client of clients.slice(1)) {
      assert.deepEqual(client.received.find(f => f.event.type === 'PostCreated'), valid.received.find(f => f.event.type === 'PostCreated'));
    }
  } finally {
    for (const client of clients) client.close();
    await started.close();
  }
});

test('MCP validates file references and preserves idempotent replays', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-mcp-files-'));
  fs.writeFileSync(path.join(dir, 'local.txt'), 'local');
  const engine = new BoardEngine({ dbPath: ':memory:', autoSeedIfEmpty: false,
    offeredProjects: [{ projectId: 'project', name: 'project', workspaceCwd: dir }] });
  const mcp = createMcpServer(engine, { defaultCaller: { participantKey: 'codex:mcp-files', client: 'codex' } });
  const call = (name: string, args: object) => {
    const response = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.ok(response?.result);
    return response.result as { isError: boolean; structuredContent: any };
  };
  const local = { id: 'local', kind: 'file', label: 'local', path: 'local.txt' };
  const start = { title: 'files', requirement: '', project: 'project', presetId: 'parallel-feature', bindCallerAs: 'architect', callId: 'files-start', attachments: [local] };
  try {
    const invalid = call('board_start_run', { ...start, callId: 'invalid-start', attachments: [{ ...local, path: 'missing.txt' }] });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent.code, 'INVALID_ARGUMENT');
    const created = call('board_start_run', start);
    assert.equal(created.isError, false);
    const runId = created.structuredContent.run.runId as string;
    const uploaded = await storeUpload(dir, runId, 'file', 'uploaded.txt', 'application/octet-stream', Buffer.from('uploaded'));
    const post = { runId, text: '', callId: 'file-post', attachments: [uploaded] };
    assert.equal(call('board_post', post).structuredContent.posted, true);
    const wrongRun = { ...uploaded, relPath: `.whiteboard/attachments/run_aaaaaaaaaaaa/${uploaded.id}` };
    assert.equal(call('board_post', { runId, text: 'bad', attachments: [wrongRun] }).structuredContent.code, 'INVALID_ARGUMENT');
    assert.equal(call('board_start_run', { ...start, callId: 'inbox-start', attachments: [{ ...uploaded, relPath: `.whiteboard/attachments/_inbox/${uploaded.id}` }] }).structuredContent.code, 'INVALID_ARGUMENT');
    assert.equal(call('board_post', { text: 'snippet', attachments: [{ id: 's', kind: 'snippet', label: 's', content: 'plain text' }] }).structuredContent.posted, true);
    fs.unlinkSync(path.join(dir, 'local.txt'));
    fs.unlinkSync(path.join(dir, uploaded.relPath!));
    assert.equal(call('board_start_run', start).structuredContent.idempotentReplay, true);
    assert.equal(call('board_post', post).structuredContent.idempotentReplay, true);
    assert.equal(call('board_post', { ...post, text: 'changed' }).structuredContent.code, 'IDEMPOTENCY_CONFLICT');
  } finally {
    engine.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. MCP stdio server protocol roundtrip (all 8 tools, <10ms latency, chunked UTF-8)', async () => {
  const engine = new BoardEngine({
    dbPath: ':memory:',
    autoSeedIfEmpty: false,
  });

  try {
    const mcp = createMcpServer(engine, {
      env: {
        WHITEBOARD_PARTICIPANT_KEY: 'claude:test-session-1',
        WHITEBOARD_CALLER_CLIENT: 'claude',
        WHITEBOARD_CALLER_ROLE: 'tech-lead',
      },
    });

    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const attached = mcp.attachStdio(stdin, stdout);

    const receivedLines: string[] = [];
    let outBuf = '';
    stdout.on('data', (chunk: Buffer) => {
      outBuf += chunk.toString('utf8');
      let nl = outBuf.indexOf('\n');
      while (nl !== -1) {
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (line) {
          receivedLines.push(line);
        }
        nl = outBuf.indexOf('\n');
      }
    });

    const sendRpc = (payload: Record<string, unknown>, chunkSplit = false) => {
      const before = receivedLines.length;
      const bytes = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
      const t0 = performance.now();
      if (chunkSplit && bytes.length > 20) {
        // Deliberately split inside a UTF-8 sequence to test buffer framing
        stdin.write(bytes.subarray(0, 17));
        stdin.write(bytes.subarray(17));
      } else {
        stdin.write(bytes);
      }
      const elapsedMs = performance.now() - t0;
      const responseLine =
        receivedLines.length > before ? receivedLines[before] : null;
      return {
        elapsedMs,
        response: responseLine
          ? (JSON.parse(responseLine) as {
              jsonrpc: string;
              id: unknown;
              result?: Record<string, unknown>;
              error?: { code: number; message: string };
            })
          : null,
      };
    };

    // 1) initialize
    const initRes = sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test' } },
    });
    assert.ok(initRes.response?.result);
    assert.equal(initRes.response.result.protocolVersion, '2025-03-26');
    const instructions = String(initRes.response.result.instructions ?? '');
    assert.match(instructions, /on_wake/);
    assert.match(instructions, /pre_edit/);
    assert.match(instructions, /pre_verify/);
    assert.match(instructions, /pre_handoff/);
    assert.match(instructions, /board_ask_user/);

    // 2) notifications/initialized (must NOT emit response)
    const notifRes = sendRpc({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notifRes.response, null);

    // 3) ping
    const pingRes = sendRpc({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(pingRes.response?.result, {});

    // 4) tools/list
    const listRes = sendRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const tools = (listRes.response?.result?.tools ?? []) as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
    }>;
    assert.equal(tools.length, MCP_TOOL_NAMES.length);
    for (const expectedName of MCP_TOOL_NAMES) {
      assert.ok(
        tools.some((t) => t.name === expectedName),
        `Missing MCP tool: ${expectedName}`,
      );
    }
    const wfTool = tools.find((t) => t.name === 'board_list_workflows');
    const runsTool = tools.find((t) => t.name === 'board_list_runs');
    const askTool = tools.find((t) => t.name === 'board_ask_user') as
      | { inputSchema?: { properties?: { category?: { enum?: string[] } } } }
      | undefined;
    assert.equal(wfTool?.annotations?.readOnlyHint, true);
    assert.equal(runsTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(askTool?.inputSchema?.properties?.category?.enum, ['ambiguity']);

    // 5) tools/call across all 8 tools (including snake_case + _meta call_id + UTF-8 split)
    const callTool = (
      id: number,
      name: string,
      args: Record<string, unknown>,
      meta?: Record<string, unknown>,
      chunkSplit = false,
    ) => {
      const rpc = sendRpc(
        {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            ...(meta ? { _meta: meta } : {}),
          },
        },
        chunkSplit,
      );
      assert.ok(rpc.response?.result, `Tool ${name} returned no result`);
      assert.equal(rpc.response.result.isError, false, `Tool ${name} failed`);
      const content = rpc.response.result.content as Array<{ text: string }>;
      return {
        elapsedMs: rpc.elapsedMs,
        data: JSON.parse(content[0].text) as Record<string, unknown>,
      };
    };

    const r1 = callTool(10, 'board_list_workflows', {});
    assert.ok(Array.isArray(r1.data.presets));

    const r2 = callTool(
      11,
      'board_start_run',
      {
        title: '中文 MCP 联调测试',
        requirement: '验证 8 个 <10ms 工具与幂等 call_id',
        preset_id: 'parallel-feature',
        bind_caller_as: 'architect',
      },
      { call_id: 'mcp-idemp-start-1' },
      true,
    );
    const run = r2.data.run as { runId: string };
    assert.ok(run.runId);

    // Replay same _meta.call_id -> idempotentReplay: true
    const r2Replay = callTool(
      12,
      'board_start_run',
      {
        title: '中文 MCP 联调测试',
        requirement: '验证 8 个 <10ms 工具与幂等 call_id',
        preset_id: 'parallel-feature',
        bind_caller_as: 'architect',
      },
      { call_id: 'mcp-idemp-start-1' },
    );
    assert.equal(r2Replay.data.idempotentReplay, true);

    const r3 = callTool(13, 'board_list_runs', { only_mine: true });
    assert.equal(r3.data.total, 1);

    const r4 = callTool(
      14,
      'board_post',
      {
        text: '@backend 请实现接口。示例 `@backend-2`：\n```ts\n// @reviewer @all\n```',
        summary: '接口已交接',
        kind: 'note',
        call_id: 'mcp-post-1',
      },
    );
    assert.equal(r4.data.posted, true);
    const { seq: postSeq, summary, mentions } = r4.data.post as { seq: number; summary: string; mentions: string[] };
    assert.equal(summary, '接口已交接');
    assert.deepEqual(mentions, ['@backend']);

    const r5 = callTool(15, 'board_edit', {
      seq: postSeq,
      text: '@backend 请在阶段二实现核心接口（已修订）',
      summary: '接口范围已修订',
    });
    assert.equal(r5.data.ok, true);
    assert.equal((r5.data.post as { summary: string }).summary, '接口范围已修订');

    const r6 = callTool(16, 'board_retract', { seq: postSeq });
    assert.equal(r6.data.ok, true);

    const r7 = callTool(17, 'board_read', { since: 0 });
    assert.equal(r7.data.ok, true);

    const r8 = callTool(18, 'board_ask_user', {
      question: '是否开启严格幂等校验？',
      why_asking: '需要确认默认策略',
      options: [
        { id: 'yes', label: '开启', recommended: true },
        { id: 'no', label: '关闭' },
      ],
      call_id: 'mcp-ask-1',
    });
    assert.equal(r8.data.ok, true);

    // D9: malformed trailing-garbage integer string "3x" must be rejected as invalid params
    const badIntRpc = sendRpc({
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: { name: 'board_edit', arguments: { seq: '3x', text: 'bad' } },
    });
    assert.equal(badIntRpc.response?.error?.code, -32602);

    // Assert <10ms latency on warmed MCP tool calls
    const latencies = [
      r1.elapsedMs,
      r3.elapsedMs,
      r4.elapsedMs,
      r5.elapsedMs,
      r6.elapsedMs,
      r7.elapsedMs,
      r8.elapsedMs,
    ];
    for (const ms of latencies) {
      assert.ok(
        ms < 10,
        `Expected MCP tool call <10ms, got ${ms.toFixed(2)}ms (all: ${latencies
          .map((v) => v.toFixed(2))
          .join(', ')})`,
      );
    }

    attached.detach();
  } finally {
    engine.close();
  }
});

test('2-process Windows SQLite WAL sync: cli-mcp writes & two SSE clients reconcile 500+ paginated interleaved deltas', async () => {
  // Verify canonical workspace-anchored DB path resolution does not drift with cwd
  const savedEnvDb = process.env.WHITEBOARD_DB_PATH;
  delete process.env.WHITEBOARD_DB_PATH;
  try {
    const dbA = resolveDbPath();
    assert.equal(path.isAbsolute(dbA), true);
    assert.match(dbA.replace(/\\/g, '/'), /\/\.whiteboard\/whiteboard\.sqlite$/);
  } finally {
    if (savedEnvDb !== undefined) {
      process.env.WHITEBOARD_DB_PATH = savedEnvDb;
    }
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-sse-ledger-'));
  const dbPath = path.join(tmpDir, 'board.sqlite');
  const engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
  const server = createHttpServer(engine, {
    host: '127.0.0.1', port: 0, dbPath, walPollIntervalMs: 20, ssePageSize: 53,
  });
  let first: SseTestClient | undefined;
  let second: SseTestClient | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const bound = await server.listen();
    first = new SseTestClient(`${bound.url}/events?since=0`);
    await first.connected;

    // Spawn real separate OS process running cli-mcp from an unrelated cwd (os.tmpdir())
    const spawnArgs = fs.existsSync(CLI_MCP_DIST)
      ? [CLI_MCP_DIST]
      : ['--import', 'tsx', CLI_MCP_SRC];
    child = spawn(process.execPath, spawnArgs, {
      cwd: os.tmpdir(),
      env: {
        ...process.env, WHITEBOARD_DB_PATH: dbPath, WHITEBOARD_AUTO_SEED: 'false',
        WHITEBOARD_PARTICIPANT_KEY: 'codex:ledger-child', WHITEBOARD_CALLER_CLIENT: 'codex',
        WHITEBOARD_CALLER_ROLE: 'backend',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let childError = '';
    child.stderr!.on('data', (chunk) => { childError += String(chunk); });
    const lines = createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    let rpcId = 1;
    const sendChild = async (msg: Record<string, unknown>, expectResponse = true) => {
      child!.stdin!.write(`${JSON.stringify(msg)}\n`);
      if (!expectResponse) return null;
      let timer: NodeJS.Timeout | undefined;
      const line = await Promise.race([
        lines.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`MCP worker timed out: ${childError}`)), 10_000);
        }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
      assert.equal(line.done, false, childError);
      return JSON.parse(line.value!) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } };
    };

    const init = await sendChild({ jsonrpc: '2.0', id: rpcId++, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
    assert.ok(init?.result);
    await sendChild({ jsonrpc: '2.0', method: 'notifications/initialized' }, false);

    // Child MCP process creates the run via WAL
    const startRpc = await sendChild({
      jsonrpc: '2.0', id: rpcId++, method: 'tools/call',
      params: {
        name: 'board_start_run',
        arguments: {
          title: 'Cross-Process WAL Ledger Run',
          requirement: 'Written by external cli-mcp process and reconciled via paginated SSE',
          presetId: 'parallel-feature',
          bindCallerAs: 'backend',
          callId: 'ledger-start',
        },
      },
    });
    assert.equal(startRpc?.result?.isError, false, JSON.stringify(startRpc));
    const startData = startRpc?.result?.structuredContent as unknown as BoardStartRunResponse;
    assert.equal(startData.ok, true);
    const runId = startData.run.runId;
    const cursor = engine.getLatestChangeRevision();

    const callChildPost = async (i: number) => {
      const rpc = await sendChild({
        jsonrpc: '2.0', id: rpcId++, method: 'tools/call',
        params: {
          name: 'board_post',
          arguments: { runId, text: `external-${i}`, kind: 'note', callId: `wal-external-${i}` },
        },
      });
      assert.equal(rpc?.result?.isError, false, JSON.stringify(rpc));
      assert.equal(rpc?.result?.structuredContent?.posted, true);
    };
    const postLocal = async (i: number) => {
      const response = await fetchJson<BoardPostResponse>(`${bound.url}/api/runs/${runId}/posts`, {
        method: 'POST', body: JSON.stringify({ text: `local-${i}`, kind: 'note', callId: `wal-local-${i}` }),
      });
      assert.equal(response.status, 201, JSON.stringify(response.data));
    };

    for (let i = 0; i < 270; i++) {
      await callChildPost(i);
      await postLocal(i);
    }
    assert.ok(engine.getLatestChangeRevision() - cursor > 500);
    second = new SseTestClient(`${bound.url}/events?since=0`, { 'Last-Event-ID': String(cursor) });
    await second.connected;
    for (let i = 270; i < 280; i++) {
      await callChildPost(i);
      await postLocal(i);
    }

    // Child MCP process calls board_read -> persists MemberPulled into WAL
    const readRpc = await sendChild({
      jsonrpc: '2.0', id: rpcId++, method: 'tools/call',
      params: { name: 'board_read', arguments: { runId } },
    });
    assert.equal(readRpc?.result?.isError, false, JSON.stringify(readRpc));
    assert.equal((readRpc?.result?.structuredContent as unknown as BoardReadResponse).ok, true);

    const collectExpected = (fromRev: number) => {
      const items: Array<{ id: string; event: BoardDeltaEvent }> = [];
      let readCursor = fromRev;
      while (true) {
        const page = engine.getChangesSince(readCursor, 71);
        if (!page.length) break;
        for (const change of page) {
          items.push({ id: String(change.revision), event: { ...change.delta, revision: change.revision } });
          readCursor = change.revision;
        }
      }
      return items;
    };

    const expectedAll = collectExpected(0);
    const expectedFromCursor = collectExpected(cursor);
    assert.ok(expectedFromCursor.length > 500);
    assert.ok(expectedAll.some((f) => f.event.type === 'RunCreated' && f.event.run.runId === runId));
    assert.ok(expectedAll.some((f) => f.event.type === 'MemberPulled' && f.event.runId === runId && f.event.roleId === 'backend'));

    const finalId = expectedAll.at(-1)!.id;
    await Promise.all([first, second].map((client) =>
      client!.waitFor((frames) => frames.some((frame) => frame.id === finalId), 20_000),
    ));
    assert.deepEqual(first.received.filter((frame) => frame.id !== null), expectedAll);
    assert.deepEqual(second.received.filter((frame) => frame.id !== null), expectedFromCursor);

    // Parent HTTP GET /api/runs/:runId immediately reflects external WAL commits
    const detail = await fetchJson<RunDetail>(`${bound.url}/api/runs/${encodeURIComponent(runId)}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.data.run.title, 'Cross-Process WAL Ledger Run');
    assert.ok(detail.data.posts.some((p) => p.body === 'external-0'));
    const reader = detail.data.members.find((m) => m.roleId === 'backend');
    assert.ok((reader?.lastPulledSeq ?? 0) >= 2);
  } finally {
    first?.close();
    second?.close();
    if (child && child.exitCode === null) {
      child.stdin?.end();
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { child?.kill(); resolve(); }, 2_000);
        child!.once('exit', () => { clearTimeout(timer); resolve(); });
      });
    }
    await server.close();
    engine.close();
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Windows WAL file handle release grace
    }
  }
});

test('two separate processes race to resolve the same decision card once', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-cas-race-'));
  const dbPath = path.join(tmpDir, 'board.sqlite');
  const engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
  const children: Array<ReturnType<typeof spawn>> = [];
  try {
    const run = engine.startRun({ title: 'CAS race', requirement: 'One winner', presetId: 'parallel-feature' });
    const runId = run.run.runId;
    const decision = engine.askUser({
      runId, asRoleId: 'architect', question: 'Choose one?', whyAsking: 'Race test',
      options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    });
    assert.ok(engine.getProjection().standingApprovals.some(card => card.runId === runId && card.seq === decision.post.seq));
    const workerCode = `
      import { BoardEngine } from '@whiteboard/engine';
      import { createInterface } from 'node:readline';
      const engine = new BoardEngine({ dbPath: process.argv[1], autoSeedIfEmpty: false });
      const rl = createInterface({ input: process.stdin });
      process.stdout.write('ready\\n');
      rl.once('line', () => {
        try {
          const result = engine.answerCard({ runId: process.argv[2], seq: Number(process.argv[3]),
            selectedOptionIds: [process.argv[4]], surface: 'hub', callId: 'race-' + process.argv[4] });
          process.stdout.write(JSON.stringify(result) + '\\n');
        } catch (err) {
          process.stdout.write(JSON.stringify({ error: String(err) }) + '\\n');
        } finally { rl.close(); engine.close(); }
      });
    `;
    const nextLine = async (iterator: AsyncIterator<string>, label: string) => {
      let timer: NodeJS.Timeout | undefined;
      const result = await Promise.race([
        iterator.next(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`Timeout waiting for ${label}`)), 10_000);
        }),
      ]).finally(() => { if (timer) clearTimeout(timer); });
      assert.equal(result.done, false, label);
      return result.value!;
    };
    const readers = ['a', 'b'].map(option => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode,
        dbPath, runId, String(decision.post.seq), option], {
        cwd: SERVER_ROOT, stdio: ['pipe', 'pipe', 'pipe'],
      });
      children.push(child);
      return createInterface({ input: child.stdout! })[Symbol.asyncIterator]();
    });
    assert.deepEqual(await Promise.all(readers.map(r => nextLine(r, 'worker ready'))), ['ready', 'ready']);
    for (const child of children) child.stdin!.write('go\n');
    const results = await Promise.all(readers.map(async r =>
      JSON.parse(await nextLine(r, 'decision result')) as AnswerCardResponse,
    ));
    assert.equal(results.filter(r => r.ok).length, 1, JSON.stringify(results));
    const loser = results.find(r => !r.ok);
    assert.equal(loser && !loser.ok && loser.code, 'DECISION_ALREADY_RESOLVED');
    const winner = results.find(r => r.ok);
    assert.ok(winner?.ok);
    assert.ok(!engine.getProjection().standingApprovals.some(card => card.runId === runId && card.seq === decision.post.seq));
    const detail = engine.getRunDetail(runId)!;
    const card = detail.posts.find(p => p.seq === decision.post.seq)!;
    assert.deepEqual(card.decision?.resolution?.selectedOptionIds, winner.resolution.selectedOptionIds);
    assert.equal(detail.posts.filter(p => p.seq === winner.resolution.replySeq).length, 1);
    assert.equal(detail.posts.filter(p => p.replyToSeq === decision.post.seq).length, 1);
  } finally {
    for (const child of children) {
      child.stdin?.end();
      if (child.exitCode === null) {
        await new Promise<void>(resolve => {
          const timer = setTimeout(() => { child.kill(); resolve(); }, 2_000);
          child.once('exit', () => { clearTimeout(timer); resolve(); });
        });
      }
    }
    engine.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
