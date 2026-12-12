import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { startWhiteboardServer } from '../src/index.js';
import { normalizedPath } from '../src/config.js';
import { publishInstance } from '../src/instance.js';
import { HostAgentTransport } from '../src/drivers/host-transport.js';
import { LocalBridge } from '../src/bridge.js';
import { BoardEngine } from '@whiteboard/engine';
import type { AgentIntegrationStatus, BoardRun, BoardRunMember, BoardReadResponse, BoardPostSuccessResponse,
  BoardAskUserResponse, BoardDecisionResolution, BoardDeltaEvent, RunDetail, InstallIntegrationClientResult,
  InstallIntegrationsResponse } from '@whiteboard/protocol';

type AgentReplies = {
  'agent/attach': { run: BoardRun; member: BoardRunMember; team: string[]; mirrorPath: string; created: boolean };
  'agent/state': { updated: boolean };
};
type PanelReplies = { bootstrap: { revision: number; activeRunDetail: RunDetail }; postNote: BoardPostSuccessResponse;
  changes: { events: BoardDeltaEvent[]; latestRevision: number; hasMore: boolean }; answerCard: { resolution: BoardDecisionResolution }; pauseRun: { run: BoardRun };
  recoverRun: { wokenRoleIds: string[] }; attachment: { textContent?: string; truncated?: boolean } };
type RpcReplies = { read: BoardReadResponse; post: BoardPostSuccessResponse; askUser: BoardAskUserResponse };

test('published instance, real HTTP model/human channels and durable restart binding', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-plugin-bridge-'));
  const data = path.join(root, 'app-data'), work = path.join(root, 'work');
  fs.mkdirSync(work);
  const config = { dbPath: path.join(root, 'board.sqlite'), appDataDir: data, port: 0, enableHostDrivers: false };
  let server = await startWhiteboardServer(config);
  t.after(async () => { await server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const hash = createHash('sha256').update(normalizedPath(config.dbPath)).digest('hex').slice(0, 16);
  const instanceFile = path.join(data, 'instances', 'inst-' + hash + '.json');
  const instance = () => JSON.parse(fs.readFileSync(instanceFile, 'utf8'));
  const identity = { client: 'codex', externalSessionId: 'T-123' };
  const headers = () => ({ 'Content-Type': 'application/json', 'X-Whiteboard-Bridge-Token': instance().bridgeToken });
  const request = async <T>(route: string, body: object): Promise<T> => {
    const res = await fetch(server.url + '/api/bridge/' + route, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
    const result = await res.json();
    assert.equal(res.status, 200, JSON.stringify(result));
    return result as T;
  };
  const api = <K extends keyof AgentReplies>(route: K, body: object) => request<AgentReplies[K]>(route, body);
  const health = await (await fetch(server.url + '/api/health')).json() as { app: string; port: number; dbPath: string };
  assert.equal(health.app, 'whiteboard');
  assert.equal(health.port, instance().port);
  assert.equal(health.dbPath, config.dbPath);
  assert.equal('bridgeToken' in health, false);
  assert.equal((await fetch(server.url + '/api/bridge/agent/pending')).status, 403);
  assert.equal((await fetch(server.url + '/api/bridge/agent/pending', { headers: { ...headers(), Origin: server.url } })).status, 403);
  const pending = async (runId = '') => (await fetch(server.url + '/api/bridge/agent/pending?' + new URLSearchParams({ ...identity, runId }), { headers: headers() })).json() as Promise<{ attached: boolean; unreadCount: number }>;
  assert.equal((await pending()).attached, false);
  assert.equal(server.engine.store.countRuns(), 0);
  const start = { ...identity, workspaceCwd: work, model: 'original-model', modelSource: 'host_hook', requirement: 'bridge fixture', callId: 'start' };
  const first = await api('agent/attach', start);
  const runId = first.run.runId;
  assert.equal(first.created, true);
  assert.ok(Array.isArray(first.team) && first.team.some((t: string) => t.startsWith('@investigator(')) && first.team.some((t: string) => t.startsWith('@advisor(')) && first.team.some((t: string) => t.startsWith('@reviewer(')));
  assert.ok(fs.readFileSync(first.mirrorPath, 'utf8').includes('bridge fixture'));
  assert.equal((await api('agent/attach', start)).created, false);
  const reused = { ...start, callId: 'attach-existing', model: 'switched' };
  assert.equal((await api('agent/attach', reused)).member.effectiveModel, 'switched');
  const transport = new HostAgentTransport(server.engine, { drivers: [], onError() {} });
  try {
    for (const isLazySpawn of [true, false]) {
      await assert.rejects(transport.spawnSession({ runId, runTitle: first.run.title, roleId: 'tech-lead',
        participantKey: first.member.participantKey, client: 'codex', model: 'switched', codexLaunchMode: 'auto',
        workspaceCwd: work, throughSeq: 1, lastPulledSeq: 0, doorbellText: 'test', isLazySpawn }), /not managed/);
    }
  } finally { await transport.close(); }
  const rpc = <K extends keyof RpcReplies>(method: K, params: object = {}) => request<RpcReplies[K]>('agent/rpc', { ...identity, runId, method, params });
  const ui = <K extends keyof PanelReplies>(action: K, payload: object = {}) => request<PanelReplies[K]>('ui/rpc', { runId, action, payload: { ...payload, runId } });
  const before = (await ui('bootstrap')).revision;
  const panelNote = { body: 'input from panel', roleId: 'tech-lead', callId: 'panel-retry' };
  const note = await ui('postNote', panelNote);
  assert.equal((await ui('postNote', panelNote)).post.seq, note.post.seq);
  assert.equal(note.post.authorRole, 'user');
  assert.equal((await pending(runId)).unreadCount, 1);
  assert.equal((await ui('bootstrap')).activeRunDetail.members.find(m => m.roleId === 'tech-lead')?.lastPulledSeq, 1);
  assert.ok((await ui('changes', { since: before })).events.some((e: { type: string }) => e.type === 'PostCreated'));
  assert.equal((await rpc('read', { asRoleId: 'user' })).roleId, 'tech-lead');
  assert.equal((await pending(runId)).unreadCount, 0);
  const posted = await rpc('post', { text: 'working', participantKey: 'user', roleId: 'backend', sessionTitle: 'bridge task',
    swarmPlan: { goal: 'verify', groups: [{ id: 'g', title: 'work', ownerRoleIds: ['backend'], status: 'pending' }] } });
  assert.equal(posted.post.authorRole, 'tech-lead');
  assert.equal((await ui('bootstrap')).activeRunDetail.run.swarmPlan?.goal, 'verify');
  const dispatch = await rpc('post', { text: 'two reviews', mentions: ['backend', 'frontend'], waitFor: ['backend', 'frontend'], expectedPlanSeq: posted.post.seq, callId: 'two-reviews' });
  for (const role of ['backend', 'frontend']) {
    server.engine.read({ runId, asRoleId: role });
    const report = server.engine.post({ runId, asRoleId: role, text: 'review complete', statusTag: 'done',
      expectedStageEpoch: 1, replyTo: dispatch.post.seq, callId: 'wave-' + role });
    assert.ok(report.posted);
    assert.equal((await pending(runId)).unreadCount, role === 'backend' ? 0 : 2);
  }
  await rpc('read');
  const card = await rpc('askUser', { question: 'Proceed?', whyAsking: 'panel check', options: [{ id: 'yes', label: 'Yes' }] });
  const answer = await ui('answerCard', { seq: card.post.seq, optionLabel: 'Yes', surface: 'hub' });
  assert.equal(answer.resolution.decidedBySurface, 'embed');
  const multi = await rpc('askUser', { question: 'Which?', whyAsking: 'multi', multiSelect: true,
    options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] });
  await ui('answerCard', { seq: multi.post.seq, selectedOptionIds: ['b','a'] });
  assert.deepEqual(server.engine.store.getPost(runId, multi.post.seq)?.decision?.resolution?.selectedOptionIds, ['b','a']);
  fs.writeFileSync(path.join(work, 'notes.txt'), 'attached text');
  const firstFile = await rpc('post', { text: 'attachment', attachments: [{ id: 'readme', kind: 'file', label: 'notes', path: 'notes.txt' }] });
  assert.equal((await ui('attachment', { attachmentId: 'readme' })).textContent, 'attached text');
  fs.writeFileSync(path.join(work, 'notes.txt'), '\t'.repeat(1024 * 1024));
  assert.equal((await ui('attachment', { attachmentId: 'readme' })).truncated, true);
  fs.writeFileSync(path.join(work, 'notes.txt'), Buffer.alloc(2 * 1024 * 1024 + 1));
  assert.equal((await ui('attachment', { attachmentId: 'readme' })).truncated, true);
  fs.writeFileSync(path.join(work, 'other.txt'), 'other post');
  const otherFile = await rpc('post', { text: 'second file', attachments: [{ id: 'readme', kind: 'file', label: 'other', path: 'other.txt' }] });
  assert.equal((await ui('attachment', { postSeq: otherFile.post.seq, attachmentId: 'readme' })).textContent, 'other post');
  assert.equal((await ui('attachment', { postSeq: firstFile.post.seq, attachmentId: 'readme' })).truncated, true);
  for (const [payload, status] of [[{}, 400], [{ postSeq: 0 }, 400], [{ postSeq: 1 }, 404]] as const) {
    const res = await fetch(server.url + '/api/bridge/ui/rpc', { method: 'POST', headers: headers(), body: JSON.stringify({
      runId, action: 'attachment', payload: { attachmentId: 'readme', ...payload },
    }) });
    assert.equal(res.status, status);
  }
  const denied = await fetch(server.url + '/api/bridge/agent/rpc', { method: 'POST', headers: headers(),
    body: JSON.stringify({ ...identity, externalSessionId: 'different', runId, method: 'read' }) });
  assert.equal(denied.status, 403);
  const state = await api('agent/state', { ...identity, runId, activitySummary: 'in host', sessionState: 'working' });
  assert.ok(state.updated);
  await ui('pauseRun');
  assert.equal((await ui('recoverRun')).wokenRoleIds.length, 0);
  const previousToken = instance().bridgeToken;
  await server.close();
  assert.equal(fs.existsSync(instanceFile), false);
  server = await startWhiteboardServer(config);
  assert.notEqual(instance().bridgeToken, previousToken);
  assert.equal((await pending(runId)).attached, true);
  assert.equal((await api('agent/attach', { ...start, callId: 'fresh', forceNew: true })).created, true);
  assert.equal((await api('agent/attach', start)).run.runId, runId);
  assert.equal((await api('agent/attach', reused)).run.runId, runId);
  const conflict = await fetch(server.url + '/api/bridge/agent/attach', { method: 'POST', headers: headers(),
    body: JSON.stringify({ ...start, forceNew: true }) });
  assert.equal(conflict.status, 409);
  const otherCwd = path.join(root, 'private-workspace');
  fs.mkdirSync(otherCwd);
  server.engine.createWorkspace({ workspaceCwd: otherCwd, name: 'private-workspace' });
  const other = await api('agent/attach', { client: 'antigravity', externalSessionId: 'private-thread',
    workspaceCwd: otherCwd, title: 'private-task', requirement: 'private-post' });
  await request('agent/rpc', { client: 'antigravity', externalSessionId: 'private-thread', runId: other.run.runId,
    method: 'askUser', params: { question: 'private-decision', whyAsking: 'test', options: [{ id: 'x', label: 'X' }] } });
  const scoped = await ui('bootstrap');
  assert.equal(scoped.activeRunDetail.run.runId, runId);
  assert.doesNotMatch(JSON.stringify(scoped), /private-(workspace|task|post|thread|decision)/);
  const changes = (await ui('changes', { since: 0 })).events;
  assert.ok(changes.some(e => e.type === 'RunCreated' && e.run.runId === runId));
  assert.ok(!changes.some(e => e.type === 'WorkspacesUpdated'));
  assert.ok(!JSON.stringify(changes).includes(other.run.runId));
  const unbound = await request<{ runs: BoardRun[]; offeredProjects: unknown[] }>('ui/rpc', { action: 'bootstrap', payload: { runId } });
  assert.deepEqual([unbound.runs, unbound.offeredProjects], [[], []]);
  const since = server.engine.getLatestChangeRevision();
  server.engine.store.withWriteTransaction(() => {
    const now = Date.now(), globalRevision = server.engine.getGlobalRevision();
    for (let i = 0; i < 500; i++) server.engine.store.appendChange(null,
      { type: 'WorkspacesUpdated', workspaces: [], timestampMs: now, globalRevision }, now);
  });
  const endOfPage = server.engine.getLatestChangeRevision();
  const next = await ui('postNote', { body: 'first visible event on next page' });
  const empty = await ui('changes', { since });
  assert.deepEqual(empty.events, []);
  assert.equal(empty.latestRevision, endOfPage);
  assert.equal(empty.hasMore, true);
  const nextPage = await ui('changes', { since: empty.latestRevision });
  assert.ok(nextPage.events.some(e => e.type === 'PostCreated' && e.post.seq === next.post.seq));
  assert.equal(nextPage.hasMore, false);
  server.engine.updateWorkflowPreset({ presetId: 'swarm-auto', coordinatorRoleId: 'backend' });
  assert.equal((await api('agent/attach', start)).run.runId, runId);
  assert.equal((await api('agent/attach', { ...start, runId, callId: undefined })).member.roleId, 'tech-lead');
  const customIdentity = { client: 'codex', externalSessionId: 'custom' };
  const customStart = { ...customIdentity, workspaceCwd: work, requirement: 'custom coordinator', callId: 'custom-start',
    model: 'coordinator-model', modelSource: 'host_hook' };
  const custom = await api('agent/attach', customStart);
  assert.equal(custom.member.roleId, 'backend');
  assert.equal(custom.member.executionMode, 'external');
  assert.equal(custom.member.effectiveModel, 'coordinator-model');
  assert.equal(custom.member.modelSource, 'host_hook');
  assert.deepEqual(server.engine.store.listOutboxRecords({ runId: custom.run.runId }), []);
  server.engine.resetWorkflowPreset('swarm-auto');
  assert.equal((await api('agent/attach', customStart)).run.runId, custom.run.runId);
  assert.equal((await api('agent/attach', { ...customStart, callId: undefined })).member.roleId, 'backend');
  assert.equal((await request<BoardReadResponse>('agent/rpc', { ...customIdentity, runId: custom.run.runId, method: 'read' })).roleId, 'backend');

  const legacyStart = { ...start, externalSessionId: 'old-pipeline', callId: 'old-pipeline-start' };
  const legacy = await api('agent/attach', legacyStart);
  server.engine.updateWorkflowPreset({ presetId: 'swarm-auto', mode: 'pipeline' });
  const pipeline = server.engine.store.getWorkflowPreset('swarm-auto')!;
  // A pre-fix Pipeline has both an external binding and a successful attach receipt.
  server.engine.store.db.prepare('UPDATE board_runs SET workflow_snapshot_json=? WHERE run_id=?')
    .run(JSON.stringify(pipeline), legacy.run.runId);
  const rejectPipeline = async (body: object) => {
    const res = await fetch(server.url + '/api/bridge/agent/attach', { method: 'POST', headers: headers(), body: JSON.stringify(body) });
    assert.equal(res.status, 400);
    assert.match(await res.text(), /Swarm/);
  };
  const blockedAt = server.engine.getLatestChangeRevision();
  await rejectPipeline({ ...start, externalSessionId: 'new-thread', callId: 'new-pipeline' });
  await rejectPipeline({ ...customStart, forceNew: true, callId: 'force-pipeline' });
  await rejectPipeline(legacyStart);
  await rejectPipeline({ ...legacyStart, callId: undefined });
  assert.equal(server.engine.getLatestChangeRevision(), blockedAt, 'refusals must not start runs or queue work');
  assert.equal(server.engine.store.getWorkflowPreset('swarm-auto')!.mode, 'pipeline');
  assert.equal((await api('agent/attach', customStart)).member.roleId, 'backend');
  assert.equal((await api('agent/attach', { ...customStart, callId: undefined })).run.runId, custom.run.runId);
  server.engine.resetWorkflowPreset('swarm-auto');
  await rejectPipeline(legacyStart);
  const fresh = await api('agent/attach', { ...legacyStart, callId: 'replacement-swarm' });
  assert.notEqual(fresh.run.runId, legacy.run.runId);
  assert.equal(server.engine.store.getRunPreset(fresh.run.runId)!.mode, 'swarm');
});

test('external coordinators respect preset, session, workspace, run and panel scope', async t => {
  const engine = new BoardEngine({ dbPath: ':memory:' });
  t.after(() => engine.close());
  const bridge = new LocalBridge(engine, async () => 'memory-mirror');
  const workspaceCwd = process.cwd();
  const identity = { client: 'codex', externalSessionId: 'scoped-thread', workspaceCwd };
  const attach = async (extra: object = {}) => await bridge.agent('attach', { ...identity, requirement: 'isolation', ...extra }) as {
    run: BoardRun; member: BoardRunMember; created: boolean;
  };
  const roles = await attach({ callId: 'role-attach' });
  assert.equal(roles.run.presetId, 'swarm-auto');
  assert.equal(roles.member.roleId, 'tech-lead');
  await assert.rejects(attach({ runId: roles.run.runId, presetId: 'swarm-capability' }), /其他编排/);
  assert.equal((await attach({ callId: 'role-attach' })).run.runId, roles.run.runId);
  await assert.rejects(attach({ callId: 'role-attach', workspaceCwd: path.dirname(workspaceCwd) }), (error: { code?: string }) => error.code === 'IDEMPOTENCY_CONFLICT');
  await assert.rejects(attach({ callId: 'role-attach', presetId: 'swarm-capability' }), (error: { code?: string }) => error.code === 'IDEMPOTENCY_CONFLICT');

  engine.updateWorkflowPreset({ presetId: 'swarm-capability', coordinatorRoleId: 'carbon' });
  const capability = await attach({ presetId: 'swarm-capability', forceNew: true, callId: 'cap-attach' });
  assert.equal(capability.run.presetId, 'swarm-capability');
  assert.equal(capability.member.roleId, 'carbon');
  assert.equal(capability.member.executionMode, 'external');
  assert.equal((await attach({ presetId: 'swarm-capability', forceNew: true, callId: 'cap-attach' })).run.runId, capability.run.runId);
  await assert.rejects(attach(), /多个 Swarm/);
  assert.equal((await attach({ runId: capability.run.runId })).run.runId, capability.run.runId);

  for (const { run, member } of [roles, capability]) {
    const status = await bridge.agent('pending', { ...identity, runId: run.runId }) as { attached: boolean; runId: string };
    assert.equal(status.attached, true);
    assert.equal(status.runId, run.runId);
    const read = await bridge.agent('rpc', { ...identity, runId: run.runId, method: 'read', params: {} }) as BoardReadResponse;
    assert.equal(read.roleId, member.roleId);
    const owner = run.presetId === 'swarm-auto' ? 'backend' : 'terra';
    const edit = { expectedPlanSeq: 0, reason: '用户核对', groups: [{ id: 'group', title: '目标', ownerRoleIds: [owner], status: 'pending' }], callId: `edit-${run.runId}` };
    const result = await bridge.ui({ runId: run.runId, action: 'editPlan', payload: { runId: run.runId, ...edit } }) as BoardPostSuccessResponse;
    assert.equal(result.post.authorRole, 'user');
    assert.equal(result.post.planSnapshot?.groups[0].id, 'group');
    assert.equal((await bridge.ui({ runId: run.runId, action: 'editPlan', payload: { runId: run.runId, ...edit } }) as BoardPostSuccessResponse).post.seq, result.post.seq);
    await assert.rejects(bridge.ui({ runId: run.runId, action: 'editPlan', payload: { runId: run.runId, ...edit, callId: `stale-${run.runId}` } }), /最新规划/);
    const snapshot = await bridge.ui({ runId: run.runId, action: 'bootstrap', payload: { runId: run.runId, paged: true } }) as { activeRunPage: { detail: RunDetail }; activeRunDetail: RunDetail | null };
    assert.equal(snapshot.activeRunDetail, null);
    assert.equal(snapshot.activeRunPage.detail.run.runId, run.runId);
    const page = await bridge.ui({ runId: run.runId, action: 'runPage', payload: { runId: run.runId, limit: 2 } }) as { detail: RunDetail };
    assert.equal(page.detail.run.runId, run.runId);
    assert.doesNotMatch(JSON.stringify(snapshot), new RegExp(run.runId === roles.run.runId ? capability.run.runId : roles.run.runId));
  }
  const other = { ...identity, externalSessionId: 'other-thread', runId: capability.run.runId };
  assert.equal((await bridge.agent('pending', other) as { attached: boolean }).attached, false);
  await assert.rejects(bridge.agent('rpc', { ...other, method: 'read', params: {} }), /not bound/);
  await assert.rejects(bridge.agent('attach', { ...other, requirement: 'not mine' }), /未绑定/);
  assert.equal((await bridge.agent('pending', { ...identity, runId: capability.run.runId, workspaceCwd: path.dirname(workspaceCwd) }) as { attached: boolean }).attached, false);
  for (const action of ['bootstrap', 'runPage', 'editPlan']) {
    await assert.rejects(bridge.ui({ runId: roles.run.runId, action, payload: { runId: capability.run.runId, paged: true, callId: 'cross', expectedPlanSeq: 0, reason: 'x' } }), /mismatch/);
  }
});

test('registration uses physical paths and closing old, foreign or damaged records never stops cleanup', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-register-'));
  const physical = path.join(root, 'real'), alias = path.join(root, 'alias');
  fs.mkdirSync(physical);
  fs.symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const opts = { appDataDir: root, port: 0, enableHostDrivers: false };
  assert.equal(normalizedPath(path.join(alias, 'new/board')), normalizedPath(path.join(physical, 'new/board')));
  const db = path.join(physical, 'db.sqlite');
  const a = await startWhiteboardServer({ ...opts, dbPath: db });
  const b = await startWhiteboardServer({ ...opts, dbPath: path.join(alias, 'db.sqlite') });
  t.after(async () => { await a.close(); await b.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const entries = fs.readdirSync(path.join(root, 'instances')).filter(name => /^inst-[a-f0-9]{16}\.json$/.test(name));
  assert.equal(entries.length, 1);
  const record = path.join(root, 'instances', entries[0]);
  await a.close();
  const owner = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(owner.port, b.config.port);
  fs.writeFileSync(record, JSON.stringify({ ...owner, pid: process.pid + 1 }));
  await b.close();
  assert.ok(fs.existsSync(record));
  const c = await startWhiteboardServer({ ...opts, dbPath: db });
  fs.writeFileSync(record, '{');
  await c.close();
  assert.throws(() => c.engine.getGlobalRevision());
  await assert.rejects(fetch(c.url + '/api/health'));
});

test('publishing, replacing and removing an instance are independent of a held board WAL writer', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-registry-writer-'));
  const dbPath = path.join(root, 'board.sqlite');
  const writer = new DatabaseSync(dbPath);
  t.after(() => { writer.close(); fs.rmSync(root, { recursive: true, force: true }); });
  writer.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE');
  const info = { host: '127.0.0.1', port: 4318, dbPath, webDistDir: root,
    version: 'test', bridgeToken: 'first', startedAtMs: 1 };
  const first = publishInstance(info, root);
  const second = publishInstance({ ...info, bridgeToken: 'second' }, root);
  const hash = createHash('sha256').update(normalizedPath(dbPath)).digest('hex').slice(0, 16);
  const file = path.join(root, 'instances', `inst-${hash}.json`);
  first();
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).bridgeToken, 'second');
  second();
  assert.equal(fs.existsSync(file), false);
  assert.ok(writer.isTransaction);
});

test('installer uses isolated homes, preserves unrelated files, and reports manual Codex registration honestly', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-integration-homes-'));
  const temp = (file: string) => path.join(root, file);
  const originals = new Map<string, string | undefined>();
  const override = (key: string, value: string) => { originals.set(key, process.env[key]); process.env[key] = value; };
  for (const key of ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'CODEX_HOME', 'DSH_HOME', 'WHITEBOARD_APP_DATA_DIR',
    'PI_CODING_AGENT_DIR', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME']) {
    override(key, temp(key)); fs.mkdirSync(process.env[key]!);
  }
  override('WHITEBOARD_CODEX_BIN', process.execPath); // version probe succeeds, but this executable has no Codex plugin subcommand
  override('PATH', temp('empty-path'));
  override('WHITEBOARD_DSH_ENTRY', temp('dsh-version.mjs'));
  fs.writeFileSync(process.env.WHITEBOARD_DSH_ENTRY!, "console.log('test-dsh-1.0')");
  const assets = temp('assets');
  fs.cpSync(path.resolve(import.meta.dirname, '../../plugins'), assets, { recursive: true });
  fs.writeFileSync(path.join(assets, 'whiteboard-embed.html'), '<html>isolated panel</html>');
  override('WHITEBOARD_PLUGINS_DIR', assets);
  fs.mkdirSync(temp('HOME/.gemini'), { recursive: true });
  fs.mkdirSync(temp('XDG_CONFIG_HOME/opencode'));
  const old = temp('DSH_HOME/skills/whiteboard');
  fs.mkdirSync(old, { recursive: true });
  fs.writeFileSync(path.join(old, 'SKILL.md'), 'previous skill');
  fs.writeFileSync(path.join(old, '.whiteboard-install.json'), JSON.stringify({
    registered: true, version: '1.0.0', files: { 'SKILL.md': createHash('sha256').update('previous skill').digest('hex') },
  }));
  fs.writeFileSync(temp('CODEX_HOME/config.toml'), '# keep me');
  t.after(() => {
    for (const [key, value] of originals) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const server = await startWhiteboardServer({ dbPath: ':memory:', port: 0, enableHostDrivers: false });
  t.after(() => server.close());
  const api = async (route: string, data?: object) => (await fetch(server.url + '/api/integrations' + route,
    data ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) } : {})).json();
  const { integrations } = await api('?refresh=true') as { integrations: AgentIntegrationStatus[] };
  assert.equal(integrations.length, 6);
  assert.equal(integrations.find(c => c.client === 'deepseek')?.installStatus, 'outdated');
  const compact = integrations.filter(c => c.supportTier === 'compact');
  assert.deepEqual(compact.map(c => c.client).sort(), ['claude', 'deepseek', 'opencode', 'pi']);
  assert.ok(compact.every(c => !c.capabilities.hooks && !c.capabilities.autoModelDetect && c.loadedInSession === null &&
    (c.client === 'pi' ? c.capabilities.widget && !c.capabilities.sidePanel : c.capabilities.sidePanel)));
  const clients = ['antigravity', 'deepseek', 'codex', 'pi', 'claude', 'opencode'];
  const { results } = await api('/install', { clients }) as InstallIntegrationsResponse;
  assert.deepEqual(results.map(r => r.status.installStatus), ['installed', 'installed', 'partial', 'installed', 'installed', 'installed']);
  for (const name of ['DSH_HOME/skills/whiteboard/panel/package.json', 'CLAUDE_CONFIG_DIR/skills/whiteboard/.claude-plugin/plugin.json',
    'CLAUDE_CONFIG_DIR/skills/whiteboard/shared/compact-board.mjs', 'PI_CODING_AGENT_DIR/extensions/whiteboard/index.ts',
    'PI_CODING_AGENT_DIR/skills/whiteboard/SKILL.md', 'XDG_CONFIG_HOME/opencode/plugins/whiteboard/tui.tsx',
    'XDG_CONFIG_HOME/opencode/skills/whiteboard/SKILL.md']) assert.ok(fs.statSync(temp(name)).isFile(), name);
  assert.match(fs.readFileSync(path.join(old, 'panel/client.js'), 'utf8'), /function compactBoard/);
  assert.ok(!fs.existsSync(temp('PI_CODING_AGENT_DIR/extensions/whiteboard/workspace-guard.mjs')));
  assert.ok(!fs.existsSync(path.join(results[0].status.targetPaths[0], 'shared/compact-board.mjs')));
  const manifest = JSON.parse(fs.readFileSync(temp('XDG_CONFIG_HOME/opencode/plugins/whiteboard/package.json'), 'utf8'));
  assert.equal(manifest.exports['./tui'], './tui.tsx');
  const piSkill = temp('PI_CODING_AGENT_DIR/skills/whiteboard/SKILL.md');
  fs.writeFileSync(piSkill, 'hand edited');
  const repair = await api('/install', { clients: ['pi'] }) as InstallIntegrationsResponse;
  assert.equal(repair.results[0].ok, false);
  for (const client of ['pi', 'opencode', 'claude']) {
    assert.ok(((await api('/' + client + '/uninstall', {})) as InstallIntegrationClientResult).ok);
  }
  assert.equal(fs.readFileSync(piSkill, 'utf8'), 'hand edited');
  assert.ok(!fs.existsSync(temp('PI_CODING_AGENT_DIR/extensions/whiteboard')));
  assert.ok(!fs.existsSync(temp('XDG_CONFIG_HOME/opencode/skills/whiteboard/SKILL.md')));
  const ag = results[0].status.targetPaths[0];
  assert.equal(fs.readFileSync(path.join(ag, 'shared/whiteboard-embed.html'), 'utf8'), '<html>isolated panel</html>');
  for (const file of ['plugin.json','mcp_config.json','hooks.json','skills/whiteboard/SKILL.md']) assert.ok(fs.statSync(path.join(ag, file)).isFile());
  assert.ok(fs.statSync(temp('DSH_HOME/skills/whiteboard/SKILL.md')).isFile());
  assert.equal(results[2].status.hooksTrusted, null);
  fs.writeFileSync(path.join(ag, 'my-file'), 'unrelated');
  assert.equal(((await api('/antigravity/uninstall', {})) as InstallIntegrationClientResult).status.installStatus, 'not_installed');
  assert.ok(fs.existsSync(path.join(ag, 'my-file')));
  assert.equal(fs.existsSync(path.join(ag, 'hooks.json')), false);
  const catalogPath = temp('CODEX_HOME/whiteboard-marketplace/.agents/plugins/marketplace.json');
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  const userPlugin = { name: 'other', source: { source: 'local', path: './plugins/other' } };
  catalog.plugins.push(userPlugin);
  fs.writeFileSync(catalogPath, JSON.stringify(catalog));
  assert.equal(((await api('/codex/uninstall', {})) as InstallIntegrationClientResult).ok, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(catalogPath, 'utf8')).plugins, [userPlugin]);
  assert.equal(fs.readFileSync(temp('CODEX_HOME/config.toml'), 'utf8'), '# keep me');
  fs.writeFileSync(path.join(ag, '.whiteboard-install.json'), '{');
  const mixed = await api('/install', { clients: ['antigravity', 'deepseek'] }) as InstallIntegrationsResponse;
  assert.deepEqual(mixed.results.map(r => [r.ok, r.status.installStatus]), [[false, 'partial'], [true, 'installed']]);
});
