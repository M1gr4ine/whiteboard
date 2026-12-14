import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { createInterface } from 'node:readline';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { storeUpload } from '../src/attachments.js';
import { LiveActivityHub } from '../src/drivers/live-activity.js';
import { BoardEngine } from '@whiteboard/engine';
import {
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
  type LiveActivitySseEvent,
  type RunDetail,
  type UpdateRoleProfileResponse,
} from '@whiteboard/protocol';
import {
  createHttpServer,
  createMcpServer,
  resolveDbPath,
  startWhiteboardServer,
} from '../src/index.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(THIS_DIR, '..');
const CLI_MCP_DIST = path.join(SERVER_ROOT, 'dist', 'cli-mcp.js');
const CLI_MCP_SRC = path.join(SERVER_ROOT, 'src', 'cli-mcp.ts');

interface ParsedSseFrame {
  id: string | null;
  event: BoardDeltaEvent;
}

class SseTestClient {
  readonly syncs: Array<{ revision: number; after: number }> = [];
  readonly activities: Array<{ type: string; roleId: string; afterSync: boolean }> = [];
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
      if (lines.includes('event: synced')) {
        const { revision } = JSON.parse(dataLines.join('\n')) as { revision: number };
        this.syncs.push({ revision, after: this.events.length });
      } else if (lines.includes('event: live_activity')) {
        const event = JSON.parse(dataLines.join('\n')) as LiveActivitySseEvent;
        const { roleId } = event.type === 'clear' ? event : event.activity;
        this.activities.push({ type: event.type, roleId, afterSync: this.syncs.length > 0 });
      } else {
        const parsed = JSON.parse(dataLines.join('\n')) as BoardDeltaEvent;
        this.events.push({ id, event: parsed });
      }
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

test('an attach rollback never reaches SSE or consumes the next committed event ID', async t => {
  const engine = new BoardEngine({ transport: null, offeredProjects: [] });
  const httpServer = createHttpServer(engine, { host: '127.0.0.1', port: 0, bridgeToken: 'local-test' });
  const { url } = await httpServer.listen();
  const before = engine.getLatestChangeRevision();
  const client = new SseTestClient(url + '/events?since=' + before);
  t.after(async () => { client.close(); await httpServer.close(); engine.close(); });
  await client.connected;
  const observed: boolean[] = [];
  engine.subscribe(() => observed.push(engine.store.db.isTransaction));
  const fail = t.mock.method(engine.store, 'saveIdempotentResponse', () => { throw new Error('attach receipt failed'); });
  const response = await fetch(url + '/api/bridge/agent/attach', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Whiteboard-Bridge-Token': 'local-test' },
    body: JSON.stringify({ client: 'codex', externalSessionId: 'rollback', workspaceCwd: os.tmpdir(), requirement: 'never public', callId: 'bad' }) });
  fail.mock.restore();
  assert.equal(response.status, 500);
  assert.equal(engine.store.countRuns(), 0);
  assert.deepEqual(observed, []);
  assert.equal(engine.getLatestChangeRevision(), before);
  engine.createWorkspace({ workspaceCwd: os.tmpdir(), name: 'committed workspace' });
  await client.waitFor(frames => frames.some(f => f.event.type === 'WorkspacesUpdated'));
  assert.deepEqual(client.received.map(f => [f.id, f.event.type]), [[String(before + 1), 'WorkspacesUpdated']]);
  assert.deepEqual(observed, [false]);
});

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

test('HTTP rejects malformed and oversized bodies with JSON errors before creating a run', async t => {
  const engine = new BoardEngine({ dbPath: ':memory:', transport: null, offeredProjects: [] });
  const server = createHttpServer(engine, { port: 0 });
  t.after(async () => { await server.close(); engine.close(); });
  const { url } = await server.listen();
  const oversized = JSON.stringify({ requirement: '界'.repeat(700_000) });
  for (const [body, expected] of [['{', 400], ['[]', 400], ['null', 400], [oversized, 413]] as const) {
    const { status, data } = await fetchJson<{ code: string }>(url + '/api/runs', { method: 'POST', body });
    assert.equal(status, expected);
    assert.equal(data.code, 'INVALID_ARGUMENT');
  }
  assert.equal(engine.store.countRuns(), 0);
});

test('HTTP API endpoints, CORS, static UI, and Demo Director actions', async () => {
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
    const catalog = started.engine.listWorkflows({ includeDisabledRoles: true });
    assert.deepEqual(boot.data.workflows.map(w => w.presetId), catalog.presets.map(w => w.presetId));
    assert.deepEqual(boot.data.roles.map(r => r.roleId), catalog.roles.map(r => r.roleId));
    assert.deepEqual(boot.data.providers.map(p => p.client), catalog.providers.map(p => p.client));
    const activeRunId = boot.data.activeRunDetail?.run.runId;
    assert.ok(boot.data.runs.some(run => run.runId === activeRunId));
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
          presetId: 'swarm-auto',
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
          presetId: 'swarm-auto',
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
        asRoleId: 'tech-lead',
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
      `${started.url}/api/roles/reviewer`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          title: '审查与自动化验收工程师',
          responsibilities: '代码审查、事实核查与自动化回归测试',
          avatarUrl: avatarPng,
        }),
      },
    );
    assert.equal(roleUpdated.status, 200);
    assert.equal(roleUpdated.data.role.title, '审查与自动化验收工程师');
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
      `${started.url}/api/roles/reviewer`,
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
      assert.deepEqual(client.syncs, [{ revision: tip, after: 1 }]);
    }
    assert.deepEqual(valid.syncs, [{ revision: tip, after: 0 }]);
  } finally {
    for (const client of clients) client.close();
    await started.close();
  }
});

test('SSE drains large replay frames in order before the initial live activity snapshot', async t => {
  const engine = new BoardEngine({ dbPath: ':memory:', transport: null, offeredProjects: [] });
  const liveActivity = new LiveActivityHub({ throttleMs: 0 });
  const server = createHttpServer(engine, { port: 0, liveActivity, ssePageSize: 2 });
  const since = engine.getLatestChangeRevision();
  const workspaces = [{ projectId: 'test', name: 'x'.repeat(128 * 1024), workspaceCwd: os.tmpdir() }];
  for (let i = 0; i < 3; i++) {
    engine.store.appendChange(null, { type: 'WorkspacesUpdated', workspaces,
      globalRevision: engine.getGlobalRevision(), timestampMs: i }, i);
  }
  liveActivity.beginTurn('run', 'backend', os.tmpdir());
  liveActivity.beginTurn('run', 'frontend', os.tmpdir());
  // The first replay frame exceeds the socket high water mark. Change activity before drain.
  server.server.once('request', () => {
    liveActivity.markThinking('run', 'frontend', 'Finishing');
    liveActivity.clear('run', 'frontend');
  });
  const { url } = await server.listen();
  const client = new SseTestClient(url + '/events?since=' + since);
  t.after(async () => { client.close(); await server.close(); liveActivity.close(); engine.close(); });
  await client.waitFor(() => client.activities.length >= 2);
  assert.deepEqual(client.received.map(event => event.id), [1, 2, 3].map(i => String(since + i)));
  assert.deepEqual(client.syncs, [{ revision: since + 3, after: 3 }]);
  assert.deepEqual(client.activities.toSorted((a, b) => a.roleId.localeCompare(b.roleId)), [
    { type: 'upsert', roleId: 'backend', afterSync: true },
    { type: 'clear', roleId: 'frontend', afterSync: true },
  ]);
});

test('SSE sends synced once before live events when the replay target is deleted between pages', async t => {
  for (const liveAlreadyQueued of [false, true]) {
    await t.test(liveAlreadyQueued ? 'page crosses the deleted target' : 'history query returns empty', async t => {
      const engine = new BoardEngine({ dbPath: ':memory:', transport: null });
      const server = createHttpServer(engine, { host: '127.0.0.1', port: 0, ssePageSize: 1, walPollIntervalMs: 20 });
      const append = () => engine.store.appendChange(null, { type: 'WorkspacesUpdated', workspaces: [],
        timestampMs: 1, globalRevision: engine.getGlobalRevision() }, 1);
      const since = engine.getLatestChangeRevision();
      append();
      const retained = engine.getLatestChangeRevision();
      append();
      const target = engine.getLatestChangeRevision();
      const readPage = engine.getChangesSince.bind(engine);
      t.mock.method(engine, 'getChangesSince', (cursor: number, limit?: number) => {
        if (cursor === retained) {
          engine.store.db.prepare('DELETE FROM board_changes WHERE revision = ?').run(target);
          if (liveAlreadyQueued) append();
        }
        return readPage(cursor, limit);
      });
      const { url } = await server.listen();
      const client = new SseTestClient(url + '/events?since=' + since);
      try {
        await client.waitFor(() => client.syncs.length > 0);
        if (!liveAlreadyQueued) append();
        const live = engine.getLatestChangeRevision();
        assert.ok(live > target);
        await client.waitFor(events => events.some(e => e.id === String(live)));
        assert.deepEqual(client.received.map(e => e.id), [String(retained), String(live)]);
        assert.deepEqual(client.syncs, [{ revision: target, after: 1 }]);
      } finally {
        client.close();
        await server.close();
        engine.close();
      }
    });
  }
});

test('MCP validates file references and preserves idempotent replays', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'whiteboard-mcp-files-'));
  fs.writeFileSync(path.join(dir, 'local.txt'), 'local');
  const engine = new BoardEngine({ dbPath: ':memory:', autoSeedIfEmpty: false,
    offeredProjects: [{ projectId: 'project', name: 'project', workspaceCwd: dir }] });
  installLegacyPresets(engine);
  const mcp = createMcpServer(engine, { defaultCaller: { participantKey: 'codex:mcp-files', client: 'codex' } });
  const call = (name: string, args: object) => {
    const response = mcp.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.ok(response?.result);
    return response.result as { isError: boolean; structuredContent: any };
  };
  const local = { id: 'local', kind: 'file', label: 'local', path: 'local.txt' };
  const start = { title: 'files', requirement: '', project: 'project', presetId: 'parallel-feature', bindCallerAs: 'tech-lead', callId: 'files-start', attachments: [local] };
  try {
    const invalid = call('board_start_run', { ...start, callId: 'invalid-start', attachments: [{ ...local, path: 'missing.txt' }] });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent.code, 'INVALID_ARGUMENT');
    const created = call('board_start_run', start);
    assert.equal(created.isError, false);
    const runId = created.structuredContent.run.runId as string;
    const uploaded = await storeUpload(dir, runId, 'file', 'uploaded.txt', 'application/octet-stream', Buffer.from('uploaded'));
    const post = { text: '', callId: 'file-post', attachments: [uploaded] };
    const first = call('board_post', post).structuredContent;
    assert.equal(first.posted, true);
    assert.equal(first.post.runId, runId);
    const wrongRun = { ...uploaded, relPath: `.whiteboard/attachments/run_aaaaaaaaaaaa/${uploaded.id}` };
    assert.equal(call('board_post', { runId, text: 'bad', attachments: [wrongRun] }).structuredContent.code, 'INVALID_ARGUMENT');
    assert.equal(call('board_start_run', { ...start, callId: 'inbox-start', attachments: [{ ...uploaded, relPath: `.whiteboard/attachments/_inbox/${uploaded.id}` }] }).structuredContent.code, 'INVALID_ARGUMENT');
    assert.equal(call('board_post', { text: 'snippet', attachments: [{ id: 's', kind: 'snippet', label: 's', content: 'plain text' }] }).structuredContent.posted, true);
    const second = call('board_start_run', { ...start, project: dir, callId: 'files-start-2' });
    assert.notEqual(second.structuredContent.run.runId, runId);
    assert.equal(call('board_post', { ...post, callId: 'new-file-post' }).structuredContent.code, 'AMBIGUOUS_RUN');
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
  installLegacyPresets(engine);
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
        method: 'POST', headers: { Connection: 'close' },
        body: JSON.stringify({ text: `local-${i}`, kind: 'note', callId: `wal-local-${i}` }),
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
    assert.equal(second.syncs.length, 1);
    const boundary = second.syncs[0];
    assert.ok(boundary.after > 500 && boundary.after < second.received.length);
    assert.equal(second.received[boundary.after - 1].id, String(boundary.revision));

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
  installLegacyPresets(engine);
  const children: Array<ReturnType<typeof spawn>> = [];
  try {
    const run = engine.startRun({ title: 'CAS race', requirement: 'One winner', presetId: 'parallel-feature' });
    const runId = run.run.runId;
    const decision = engine.askUser({
      runId, asRoleId: 'tech-lead', question: 'Choose one?', whyAsking: 'Race test',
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
