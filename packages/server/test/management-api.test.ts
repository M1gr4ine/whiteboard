import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BoardEngine, InMemoryDoorbellTransport } from '@whiteboard/engine';
import {
  DEFAULT_PROVIDER_CAPABILITIES, DEFAULT_WORKFLOW_PRESETS, type BoardApiError, type BoardStartRunResponse,
  type DeleteWorkspaceResponse, type ListModelsResponse, type ProviderUsageSnapshot, type RunDetail,
  type UpdateRunResponse, type WorkflowPresetMutationResponse, type WorkspaceMutationResponse,
} from '@whiteboard/protocol';
import { createHttpServer, startWhiteboardServer } from '../src/index.js';
import { applyProviderUsage } from '../src/usage/index.js';

test('HTTP preset edits preserve enrolled stages; deleting boards removes their mirrors only', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-management-'));
  const engine = new BoardEngine({ dbPath: ':memory:', offeredProjects: [], transport: null });
  const server = createHttpServer(engine, { port: 0 });
  t.after(async () => { await server.close(); engine.close(); await rm(cwd, { recursive: true, force: true }); });
  const { url } = await server.listen();
  async function request<T>(method: string, route: string, body?: object, expected = 200) {
    const res = await fetch(url + '/api' + route, {
      method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const result = await res.json();
    assert.equal(res.status, expected, JSON.stringify(result));
    return result as T;
  }

  const { workspace } = await request<WorkspaceMutationResponse>('POST', '/workspaces', { name: 'Project', workspaceCwd: cwd }, 201);
  const workspaceRoute = '/workspaces/' + encodeURIComponent(workspace.projectId);
  assert.equal((await request<WorkspaceMutationResponse>('PATCH', workspaceRoute, { pinned: true })).workspace.pinned, true);
  const stages = DEFAULT_WORKFLOW_PRESETS[0].stages.slice(0, 2);
  const body = { name: 'Pair', stages, callId: 'create-once' };
  const { workflow } = await request<WorkflowPresetMutationResponse>('POST', '/workflows', body, 201);
  assert.equal((await request<WorkflowPresetMutationResponse>('POST', '/workflows', body, 201)).workflow.presetId, workflow.presetId);
  const presetRoute = '/workflows/' + workflow.presetId;
  const start = () => request<BoardStartRunResponse>('POST', '/runs', {
    title: 'Scoped work', requirement: 'Check stages', project: workspace.projectId, presetId: workflow.presetId,
  }, 201);
  const { run: first } = await start();
  const { run: second } = await start();
  await request('PATCH', presetRoute, { stages: stages.slice(1), name: 'Renamed' });
  await request('DELETE', presetRoute);
  assert.deepEqual((await request<RunDetail>('GET', '/runs/' + first.runId)).preset.stages, stages);
  const builtin = DEFAULT_WORKFLOW_PRESETS[0];
  await request('PATCH', '/workflows/' + builtin.presetId, { name: 'Edited' });
  assert.deepEqual((await request<WorkflowPresetMutationResponse>('POST', '/workflows/' + builtin.presetId + '/reset')).workflow, builtin);
  assert.equal((await request<BoardApiError>('DELETE', '/workflows/' + builtin.presetId, undefined, 400)).code, 'INVALID_ARGUMENT');
  for (const invalid of [{ stages: [] }, { stages: [{ ...stages[0], roleIds: ['unknown'] }] },
    { stages: [{ ...stages[0], handoff: 'never' }] }, { maxAutonomousTurns: 101 }, { name: ' ' }]) {
    await request('PATCH', '/workflows/' + builtin.presetId, invalid, 400);
  }
  const archived = await request<UpdateRunResponse>('PATCH', '/runs/' + first.runId, { title: 'First', archived: true });
  assert.equal(archived.run.status, 'archived');
  assert.equal(archived.run.preArchiveStatus, 'running');
  assert.equal((await request<UpdateRunResponse>('PATCH', '/runs/' + first.runId, { archived: false })).run.status, 'running');
  const mirrorDir = path.join(cwd, '.whiteboard');
  await mkdir(mirrorDir);
  const mirror = (id: string) => path.join(mirrorDir, 'run-' + id + '.md');
  await Promise.all([writeFile(mirror(first.runId), 'first'), writeFile(mirror(second.runId), 'second'), writeFile(path.join(cwd, 'project.txt'), 'keep')]);
  await request('DELETE', '/runs/' + first.runId);
  await assert.rejects(readFile(mirror(first.runId)), { code: 'ENOENT' });
  assert.equal(await readFile(mirror(second.runId), 'utf8'), 'second');
  assert.deepEqual((await request<DeleteWorkspaceResponse>('DELETE', workspaceRoute)).deletedRunIds, [second.runId]);
  await assert.rejects(readFile(mirror(second.runId)), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(cwd, 'project.txt'), 'utf8'), 'keep');
});

test('retry requeues an already pulled sequence once and waits for verified idle', async t => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ transport });
  const server = createHttpServer(engine, { port: 0 });
  t.after(async () => { await server.close(); engine.close(); });
  const { url } = await server.listen();
  const participantKey = 'codex:external';
  const { run } = engine.startRun({ title: 'Retry', requirement: 'Verify', presetId: 'quick-fix', bindCallerAs: 'backend' },
    { participantKey, roleId: 'backend', client: 'codex' });
  const state = { participantKey, client: 'codex' as const, openRequestCount: 0, activeSubagentCount: 0 };
  engine.observeSession({ ...state, state: 'unverified' });
  const before = transport.deliveries.length;
  for (let attempt = 0; attempt < 2; attempt++) {
    const retry = await fetch(url + '/api/runs/' + run.runId + '/members/backend/retry', { method: 'POST' });
    assert.equal(retry.status, 200);
  }
  assert.equal(transport.deliveries.length, before);
  engine.observeSession({ ...state, state: 'idle' });
  assert.equal(transport.deliveries.length, before + 1);
  assert.equal(transport.deliveries.at(-1)?.throughSeq, run.nextSeq - 1);
  assert.equal(engine.store.getMember(run.runId, 'backend')!.lastPulledSeq, 1);
});

test('startup and both HTTP refresh paths share an in-flight usage read; WAL contains the new windows', async t => {
  const snapshot: ProviderUsageSnapshot = {
    windows: [
      { id: 'gemini-5h', label: '5h', usedPercent: 100, leftPercent: 0, disabled: true, modelFamilies: ['gemini'] },
      { id: 'gemini-weekly', label: '周', usedPercent: 25, leftPercent: 75, modelFamilies: ['gemini'] },
      { id: '3p-5h', label: '5h', usedPercent: 65, leftPercent: 35, modelFamilies: ['claude', 'gpt'] },
    ], billing: [], observedAtMs: 12345,
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  const server = await startWhiteboardServer({
    dbPath: ':memory:', port: 0, collectUsage: async () => { reads++; await gate; return { antigravity: snapshot }; },
  });
  t.after(() => server.close());
  const manual = server.refreshUsage(), models = server.refreshModels();
  release();
  await Promise.all([manual, models]);
  assert.equal(reads, 1);
  for (const [method, route] of [['POST', '/api/usage/refresh'], ['GET', '/api/models?refresh=true']]) {
    const res = await fetch(server.url + route, { method });
    const { providers } = await res.json() as ListModelsResponse;
    const agy = providers.find(p => p.client === 'antigravity')!;
    assert.equal(agy.quota?.left, 75);
    assert.equal(agy.models.find(m => m.id.startsWith('claude'))?.quota?.left, 35);
  }
  assert.equal(reads, 3);
  const changes = server.engine.getChangesSince(0).filter(c => c.delta.type === 'ProvidersUpdated');
  assert.equal(changes.length, 1);
  assert.ok(DEFAULT_PROVIDER_CAPABILITIES.every(p => !p.quota && p.models.every(m => !m.quota)));
  const cleared = applyProviderUsage(server.engine.listModels().providers, { antigravity: { ...snapshot, windows: [] } });
  assert.equal(cleared.find(p => p.client === 'antigravity')!.quota, undefined);
  const rounded = applyProviderUsage(server.engine.listModels().providers, {
    antigravity: {
      windows: [{ id: 'gemini-5h', label: '5h', usedPercent: 62.279289960861206, leftPercent: 37.720710039138794, modelFamilies: ['gemini'] }],
      billing: [], observedAtMs: 12345,
    },
  });
  assert.equal(rounded.find(p => p.client === 'antigravity')!.quota?.left, 38);
  assert.equal(rounded.find(p => p.client === 'antigravity')!.models.find(m => m.id.startsWith('gemini'))?.quota?.left, 38);
});
