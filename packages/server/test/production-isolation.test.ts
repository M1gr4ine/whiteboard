import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { BoardEngine } from '@whiteboard/engine';
import { createHttpServer, createMcpServer, resolveDbPath, resolveServerConfig, resolveWorkspaceRoot, startWhiteboardServer } from '../src/index.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

test('normal HTTP service does not fabricate standalone session observations', async () => {
  const server = await startWhiteboardServer({ dbPath: ':memory:', port: 0, autoSeed: false });
  try {
    const response = await fetch(`${server.url}/api/bootstrap`);
    const data = await response.json() as { standaloneSessions: unknown[] };
    assert.deepEqual(data.standaloneSessions, []);
  } finally {
    await server.close();
  }
});

test('production MCP rejects reserved caller identities', () => {
  const engine = new BoardEngine({ dbPath: ':memory:' });
  try {
    for (const participantKey of ['user', 'system', 'sim:backend']) {
      assert.throws(() => createMcpServer(engine, { defaultCaller: { participantKey } }), /participant|caller|identity/i);
    }
  } finally {
    engine.close();
  }
});

test('MCP rejects role and participant claims supplied in tool arguments and metadata', () => {
  const engine = new BoardEngine({ dbPath: ':memory:' });
  try {
    const mcp = createMcpServer(engine, { defaultCaller: { participantKey: 'codex:security-test', client: 'codex' } });
    for (const claim of [{ asRoleId: 'backend' }, { roleId: 'backend' }, { participantKey: 'codex:other' }, { _meta: { roleId: 'backend' } }]) {
      const response = mcp.handleMessage({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'board_list_workflows', arguments: claim },
      });
      assert.ok(response?.error || (response?.result as { isError?: boolean } | undefined)?.isError, JSON.stringify(claim));
    }
  } finally {
    engine.close();
  }
});

test('HTTP rejects role impersonation and user bindCallerAs on production runs', async () => {
  const engine = new BoardEngine({ dbPath: ':memory:', autoSeedIfEmpty: false });
  installLegacyPresets(engine);
  const run = engine.startRun({ title: 'Production', requirement: 'Protect role', presetId: 'parallel-feature' });
  const server = createHttpServer(engine, { port: 0 });
  try {
    const { url } = await server.listen();
    const before = engine.getRunDetail(run.run.runId)!.posts.length;
    const res = await fetch(`${url}/api/runs/${run.run.runId}/posts`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'impersonated', asRoleId: 'backend' }),
    });
    assert.equal(res.status, 403);
    assert.equal(engine.getRunDetail(run.run.runId)!.posts.length, before);

    const bindRes = await fetch(`${url}/api/runs`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Hijack', requirement: 'Try binding', bindCallerAs: 'backend' }),
    });
    assert.equal(bindRes.status, 403);
  } finally {
    await server.close();
    engine.close();
  }
});

test('relative database and explicit web paths are anchored to the workspace', () => {
  const originalCwd = process.cwd();
  const root = resolveWorkspaceRoot();
  try {
    process.chdir(os.tmpdir());
    assert.equal(resolveDbPath('test-data/board.sqlite'), path.join(root, 'test-data', 'board.sqlite'));
    assert.equal(resolveServerConfig({ webDistDir: 'test-ui' }).webDistDir, path.join(root, 'test-ui'));
  } finally {
    process.chdir(originalCwd);
  }
});