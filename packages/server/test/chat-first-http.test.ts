import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { BoardEngine } from '@whiteboard/engine';
import { HostAgentTransport } from '../src/drivers/host-transport.js';
import { parseAgentTurnOutput } from '../src/drivers/receipt.js';
import type { AgentDriver, DriverTurnRequest } from '../src/drivers/types.js';
import { createHttpServer } from '../src/http.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

test('parseAgentTurnOutput parses optional sessionTitle for post and ask_user receipts', () => {
  const postOut = parseAgentTurnOutput(
    '开始处理。\n```whiteboard-receipt\n{"action":"post","kind":"note","sessionTitle":"支付回调幂等修复"}\n```',
  );
  assert.equal(postOut.receipt.action, 'post');
  assert.equal(postOut.receipt.sessionTitle, '支付回调幂等修复');

  const askOut = parseAgentTurnOutput(
    '先确认一下范围。\n```whiteboard-receipt\n{"action":"ask_user","question":"包含历史数据吗？","whyAsking":"确认迁移范围","options":[{"id":"y","label":"包含"}],"sessionTitle":"订单归档迁移"}\n```',
  );
  assert.equal(askOut.receipt.action, 'ask_user');
  assert.equal(askOut.receipt.sessionTitle, '订单归档迁移');
});

test('HostAgentTransport requests sessionTitle for auto-titled sessions and updates run title', async () => {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'wb-chat-first-'));
  const prompts: string[] = [];
  let turnCount = 0;
  const driver: AgentDriver = {
    client: 'codex',
    async detectCapabilities() {
      return {
        client: 'codex',
        displayName: 'Codex',
        atStart: true,
        perMessage: true,
        defaultModel: 'mock-codex',
        available: true,
        models: [{ id: 'mock-codex', label: 'Mock Codex', client: 'codex', isDefault: true }],
      };
    },
    async listModels() {
      return ['mock-codex'];
    },
    async startSession() {
      return 'mock-sess-1';
    },
    async sendTurn(req: DriverTurnRequest) {
      prompts.push(req.prompt);
      turnCount += 1;
      return {
        turnId: `t-${turnCount}`,
        completion: Promise.resolve({
          turnId: `t-${turnCount}`,
          text: '已收到需求，正在分析。\n```whiteboard-receipt\n{"action":"post","kind":"note","sessionTitle":"暗黑模式主题切换"}\n```',
        }),
      };
    },
    async close() {},
  };

  let transport!: HostAgentTransport;
  const engine = new BoardEngine({
    dbPath: ':memory:',
    transport: {
      spawnSession: (p) => transport.spawnSession(p),
      enqueueDoorbell: (p) => transport.enqueueDoorbell(p),
      hasActiveTurn: (runId) => transport.hasActiveTurn(runId),
    },
  });
  installLegacyPresets(engine);
  transport = new HostAgentTransport(engine, { drivers: [driver] });

  try {
    const started = engine.startRun({
      project: cwd,
      presetId: 'quick-fix',
      rolesOverride: { backend: { client: 'codex', model: 'mock-codex' } },
    });
    assert.equal(started.run.title, '新会话');
    assert.equal(started.run.titleAuto, true);
    assert.equal(prompts.length, 0);

    engine.post({
      runId: started.run.runId,
      kind: 'note',
      text: '给应用加上暗黑/浅色主题自动切换开关',
    });

    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const current = engine.store.getRun(started.run.runId)!;
      if (current.title === '暗黑模式主题切换' && !current.titleAuto) break;
      await new Promise((r) => setTimeout(r, 20));
    }

    const updated = engine.store.getRun(started.run.runId)!;
    assert.equal(updated.title, '暗黑模式主题切换');
    assert.equal(updated.titleAuto, false);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /sessionTitle/);
  } finally {
    await transport.close();
    engine.close();
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test('POST /api/workspaces/pick-folder returns selected path and cancelled flag', async () => {
  const engine = new BoardEngine({ dbPath: ':memory:' });
  let nextResult: string | null = 'E:\\projects\\demo-app';
  const receivedInitialPaths: Array<string | undefined> = [];
  const server = createHttpServer(engine, {
    host: '127.0.0.1',
    port: 0,
    onPickFolder: async (opts) => {
      receivedInitialPaths.push(opts?.initialPath);
      return nextResult;
    },
  });
  const started = await server.listen();

  try {
    const res1 = await fetch(`${started.url}/api/workspaces/pick-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ initialPath: 'E:\\projects' }),
    });
    assert.equal(res1.status, 200);
    const data1 = (await res1.json()) as { ok: boolean; path: string | null; cancelled: boolean };
    assert.deepEqual(data1, { ok: true, path: 'E:\\projects\\demo-app', cancelled: false });
    assert.deepEqual(receivedInitialPaths, ['E:\\projects']);

    nextResult = null;
    const res2 = await fetch(`${started.url}/api/workspaces/pick-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(res2.status, 200);
    const data2 = (await res2.json()) as { ok: boolean; path: string | null; cancelled: boolean };
    assert.deepEqual(data2, { ok: true, path: null, cancelled: true });
  } finally {
    await server.close();
    engine.close();
  }
});
