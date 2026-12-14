import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cp, link, mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { boardIds, boardLines, compactBoard, maxMirrorBytes } from '../shared/compact-board.mjs';
import { workspaceBoard } from '../shared/workspace-board.mjs';
import workspaceGuard from '../pi/workspace-guard.mjs';
import { dbPath, discoverInstance, ensureInstance, instancePath, withStartLock, writeJson } from '../shared/bridge-client.mjs';
import { evaluateHook } from '../shared/hook.mjs';
import { loadSession, recordHook, saveBinding } from '../shared/session-store.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
async function isolate(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wb-plugin-'));
  const previous = [process.env.WHITEBOARD_APP_DATA_DIR, process.env.WHITEBOARD_DB_PATH];
  process.env.WHITEBOARD_APP_DATA_DIR = dir;
  process.env.WHITEBOARD_DB_PATH = path.join(dir, 'database', 'target.sqlite');
  t.after(async () => {
    for (const [i, key] of ['WHITEBOARD_APP_DATA_DIR', 'WHITEBOARD_DB_PATH'].entries()) {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    }
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function fixture(t, handle) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    let body = '';
    for await (const chunk of req) body += chunk;
    const data = body ? JSON.parse(body) : Object.fromEntries(url.searchParams);
    calls.push({ url: url.pathname, data, headers: req.headers });
    const value = handle(url.pathname, data);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const entry = { host: '127.0.0.1', port: server.address().port, dbPath: dbPath(), bridgeToken: 'test-secret' };
  await writeJson(instancePath(), entry);
  return { entry, calls };
}
const healthy = () => ({ ok: true, app: 'whiteboard', dbPath: dbPath() });

const mirror = id => [
  '# 联调 (' + id + ')', 'Mode: swarm · Coordinator: @neon · epoch 1 · waiting_decision', 'Team: @sol(idle)',
  '## Swarm 当前任务组 · 发布\nexpectedPlanSeq: 5\n- {"title":"接口","ownerRoleIds":["astra"],"status":"in_progress"}\n- {"title":"旧组","mergedInto":"api"}',
  '## #2 · @neon · note\ntaskId: api\n@astra\n实现登录\nAttachments:\n- [snippet] secret code',
  '## #3 · @sol · status [changes-requested]\n@astra @neon\n修复\u001b[31m并发\u202e',
  '## 活跃拍板卡 #4\n选择上线时间\n原因\n- 明天',
].join('\n\n');

test('compact boards show only the selected run, omit attachments and neutralize terminal control sequences', async t => {
  const cwd = await isolate(t);
  const dir = path.join(cwd, '.whiteboard');
  assert.deepEqual(await workspaceBoard(cwd), { ids: [] });
  await mkdir(dir);
  const first = path.join(dir, 'run-run_one.md');
  await writeFile(first, mirror('run_one').replaceAll('\n', '\r\n'));
  assert.equal((await workspaceBoard(cwd)).board, undefined);
  const { board } = await workspaceBoard(cwd, 'run_one');
  assert.deepEqual(board.tasks, ['进行中 · 接口 @astra']);
  assert.deepEqual(board.decisions, ['待拍板 #4 选择上线时间']);
  assert.deepEqual(boardLines(board, 1), ['联调 · 等待拍板', ...board.decisions, ...board.tasks, board.posts[0]]);
  assert.match(board.posts[0], /^#3 @sol · 请求修改/);
  assert.doesNotMatch(board.posts.join(''), /[\u001b\u202e]|taskId|secret code/);
  assert.throws(() => compactBoard('run_other', mirror('run_one')), /不符/);
  assert.deepEqual(boardIds(['../run-run_one.md', 'run-run_one.md.bak', 'run-run_!.md', 'run-run_one.md'].map(
    name => ({ name, kind: 'file', isLink: name === 'run-run_one.md' }))), []);
  await writeFile(path.join(dir, 'run-run_two.md'), '# 流程 (run_two)\n\nStage: build · epoch 1 · paused\n');
  assert.deepEqual(await workspaceBoard(cwd, '../../target'), { ids: ['run_one', 'run_two'] });
  assert.equal((await workspaceBoard(cwd)).board, undefined);
  assert.equal((await workspaceBoard(cwd, 'run_two')).board.status, '暂停');
  await truncate(first, maxMirrorBytes + 1);
  await assert.rejects(workspaceBoard(cwd, 'run_one'), /8 MiB/);
  const nested = path.join(cwd, 'project');
  await mkdir(nested);
  await symlink(dir, path.join(nested, '.whiteboard'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(workspaceBoard(nested), /实体目录/);
});

test('compact posts hide mirror routing rows but keep authored mentions, questions and replies', () => {
  const text = [
    '# 离线阅读 (run_demo)', 'Mode: swarm · Coordinator: @neon · epoch 1 · waiting_decision',
    '## #1 · @user · spec\nat-all\n支持断点续读',
    '## #2 · @neon · note\ntaskId: cache\n@astra @sol\n@astra 做离线存储，@sol 验证',
    '## #3 · @astra · note\n@sol 请复核',
    '## #4 · @neon · decision\n@user\n缓存保留多久？',
    '## #5 · @sol · note\n@astra\n@astra\n请补交复测结果',
    '## #6 · @user · note\n@neon',
  ].join('\n\n');
  assert.deepEqual(compactBoard('run_demo', text).posts, [
    '#6 @user @neon', '#5 @sol @astra 请补交复测结果', '#4 @neon 缓存保留多久？',
    '#3 @astra @sol 请复核', '#2 @neon @astra 做离线存储，@sol 验证', '#1 @user 支持断点续读',
  ]);
});

test('DSH registers a session-scoped tab and rejects stale pages and cross-workspace reads', async () => {
  const read = file => readFile(path.join(root, file), 'utf8');
  const reader = (await read('shared/compact-board.mjs')).replace(/^export /gm, '');
  const script = (await read('deepseek/panel/client.js')).replace('/* @whiteboard/compact-board */', () => reader);
  let module, slot, tab;
  const sources = new Map();
  const requests = [], opened = [];
  runInNewContext(script, {
    window: { __ModuleLoader__: { load: value => { module = value; } } }, crypto, EventTarget, CustomEvent,
    fetch: async (path, init) => {
      requests.push([path, init.body]);
      return Response.json({ url: 'http://127.0.0.1:4111/?mode=embed&bound=1&runId=run_demo' });
    },
  });
  const plugin = module.factory(name => { assert.equal(name, 'react'); return {}; });
  const cwd = 'C:\\我的项目';
  const absolutePath = cwd + '\\.whiteboard\\run-run_one.md';
  const metadata = { absolutePath, version: 'same', bytes: 1024 };
  const lines = mirror('run_one').split('\n');
  const offsets = [];
  const files = {
    async list(session, folder) {
      assert.equal(session, 'active');
      assert.equal(folder, '.whiteboard');
      return { ok: true, value: { entries: [{ name: 'run-run_one.md', type: 'file' }] } };
    },
    async stat(session, file) {
      assert.equal(session, 'active');
      assert.equal(file, '.whiteboard/run-run_one.md');
      return { ok: true, value: metadata };
    },
    async read(session, file, { offset }, signal) {
      assert.equal(session, 'active');
      assert.equal(file, '.whiteboard/run-run_one.md');
      assert.equal(signal.aborted, false);
      offsets.push(offset);
      const data = lines.slice(offset - 1, offset + 4);
      return { ok: true, value: { ...metadata, lines: data.length, eof: offset + data.length > lines.length, text: data.join('\n') } };
    },
  };
  plugin.apply({
    remote: { workspaceFiles: files }, effect: setup => setup(),
    inputTriggers: { registerSource: value => sources.set(value.trigger, value) },
    sidebarRight: { openTabIn: (...args) => opened.push(args) },
    sidebarRightTabs: { register: value => { tab = value; } },
    slots: { inject: (name, fn) => { assert.equal(name, 'sidebar.right.pane.tab'); return fn(); },
      register: (value, component) => { slot = value; assert.equal(typeof component, 'function'); } },
  });
  assert.equal(tab.id, 'whiteboard-dsh');
  assert.equal(slot.key, tab.id);
  const { readBoard } = slot.inject('active');
  const { signal } = new AbortController();
  const session = { sessionId: 'active' };
  const command = sources.get('/');
  const picked = sources.get('@').onPick().text;
  assert.equal(picked, '/whiteboard ');
  await command.matchEnter(session, '普通对话提到 /whiteboard 不启动', signal);
  assert.equal(requests.length, 0);
  await command.matchEnter(session, picked + '实现导出\n保留换行', signal);
  assert.deepEqual(requests, [['/whiteboard/session?sessionId=active', '实现导出\n保留换行']]);
  assert.deepEqual(opened, [['active', 'whiteboard']]);
  assert.equal((await readBoard(cwd, undefined, signal)).board, undefined);
  const result = await readBoard(cwd, 'run_one', signal);
  assert.deepEqual(Array.from(result.board.posts), compactBoard('run_one', mirror('run_one')).posts);
  assert.deepEqual(offsets.slice(0, 3), [1, 6, 11]);
  await assert.rejects(readBoard('C:\\other', 'run_one', signal), /Whiteboard/);
  assert.equal((await readBoard(cwd, 'run_other', signal)).board, undefined);
  await assert.rejects(readBoard(cwd, 'run_one', AbortSignal.abort()), /abort/i);
  files.read = async () => ({ ok: true, value: { ...metadata, version: 'changed', text: '', eof: true } });
  await assert.rejects(readBoard(cwd, 'run_one', signal), /变化/);
});

test('managed Pi restricts tool calls by role, workspace, protected paths and links', async t => {
  const cwd = await isolate(t);
  const previous = process.env.WHITEBOARD_PI_ACCESS;
  t.after(() => {
    if (previous === undefined) delete process.env.WHITEBOARD_PI_ACCESS;
    else process.env.WHITEBOARD_PI_ACCESS = previous;
  });
  let check;
  workspaceGuard({ registerCommand: name => assert.equal(name, 'whiteboard-scope'), on: (type, fn) => {
    assert.equal(type, 'tool_call');
    check = (toolName, target) => fn({ toolName, input: { path: target } }, { cwd });
  } });
  const real = path.join(cwd, 'actual');
  await mkdir(real);
  await symlink(real, path.join(cwd, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  await writeFile(path.join(real, 'file'), 'original');
  await link(path.join(real, 'file'), path.join(cwd, 'hardlink'));
  process.env.WHITEBOARD_PI_ACCESS = 'read-only';
  assert.equal(await check('grep'), undefined);
  assert.equal(await check('read', '.whiteboard/run-run_one.md'), undefined);
  assert.ok((await check('write', 'inside.txt')).block);
  process.env.WHITEBOARD_PI_ACCESS = 'workspace-write';
  assert.equal(await check('edit', 'src/inside.ts'), undefined);
  for (const target of ['../outside', '~/.config', '@/profile', '.git/config', '.whiteboard/run-run_one.md', 'alias/item', 'hardlink']) {
    assert.ok((await check('write', target)).block, target);
  }
  assert.ok((await check('bash', 'inside.txt')).block);
  assert.ok((await check('read', '../outside.txt')).block);
});

test('the DB and its uncreated descendants have one discovery key through a directory junction', async t => {
  const dir = await isolate(t);
  const real = path.join(dir, 'real'), alias = path.join(dir, 'alias');
  await mkdir(real);
  await symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const db = path.join(real, 'nested', 'db.sqlite');
  const throughAlias = path.join(alias, 'nested', 'db.sqlite');
  const keyBeforeCreation = instancePath(db);
  assert.equal(instancePath(throughAlias), keyBeforeCreation);
  await mkdir(path.dirname(db));
  await writeFile(db, '');
  assert.equal(instancePath(db), keyBeforeCreation);
  assert.equal(instancePath(throughAlias), keyBeforeCreation);
  process.env.WHITEBOARD_DB_PATH = db;
  const { entry } = await fixture(t, healthy);
  assert.deepEqual(await discoverInstance(throughAlias), entry);
});

test('expiration transfers ownership and an old owner cannot release the replacement lease', async t => {
  await isolate(t);
  const lock = instancePath() + '.lock';
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const started = Promise.withResolvers(), replaced = Promise.withResolvers();
  const firstDone = Promise.withResolvers(), secondDone = Promise.withResolvers();
  const first = withStartLock(dbPath(), async () => { started.resolve(); await firstDone.promise; });
  await started.promise;
  const owner = JSON.parse(await readFile(lock, 'utf8'));
  try {
    assert.equal(owner.pid, process.pid);
    assert.ok(owner.startedAtMs > 0);
    // Model a suspended owner resuming after its 30-second lease expired.
    t.mock.timers.tick(31_000);
    const second = withStartLock(dbPath(), async () => { replaced.resolve(); await secondDone.promise; });
    try {
      await Promise.race([replaced.promise, second]);
      firstDone.resolve();
      await first;
      assert.equal(JSON.parse(await readFile(lock, 'utf8')).pid, process.pid);
    } finally { secondDone.resolve(); await second; }
  } finally { firstDone.resolve(); await first; }
  await assert.rejects(readFile(lock), { code: 'ENOENT' });
});

test('only the matching loopback instance with a verified health response is selected', async t => {
  await isolate(t);
  let health = healthy();
  const { entry, calls } = await fixture(t, () => health);
  assert.deepEqual(await discoverInstance(), entry);
  assert.equal(calls[0].headers['x-whiteboard-bridge-token'], undefined);
  health = { ...health, dbPath: dbPath() + '.other' };
  assert.equal(await discoverInstance(), null);
  health = { ...healthy(), ok: false };
  assert.equal(await discoverInstance(), null);
  await writeJson(instancePath(), { ...entry, host: '192.0.2.1' });
  assert.equal(await discoverInstance(), null);
  assert.equal(calls.length, 3);
});

test('models are attributed to the current host and turn, not a Codex child or last user input', async t => {
  const cwd = await isolate(t);
  const transcript = path.join(cwd, 'rollout.jsonl');
  const agy = { conversationId: 'a', workspacePaths: [cwd], transcriptPath: transcript, modelName: 'auto' };
  const saveRows = rows => writeFile(transcript, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  assert.equal((await recordHook('antigravity', agy)).modelSource, 'host_auto');
  await saveRows([{ type: 'PLANNER_RESPONSE', model: 'old' }, { type: 'PLANNER_RESPONSE', model: 'last' }, { type: 'USER_INPUT', model: 'ignore' }]);
  const recovered = await recordHook('antigravity', agy);
  assert.equal(recovered.modelSource, 'host_transcript');
  assert.equal(recovered.model, 'last');
  assert.equal((await recordHook('antigravity', { ...agy, modelName: 'chosen' })).model, 'chosen');
  await saveRows([{ type: 'session_meta', payload: { id: 'c' } },
    { type: 'turn_context', payload: { turn_id: 't1', model: 'first' } },
    { type: 'turn_context', payload: { turn_id: 't2', model: 'second' } }]);
  const codex = { session_id: 'c', turn_id: 't1', cwd, transcript_path: transcript };
  assert.equal((await recordHook('codex', codex)).model, 'first');
  assert.equal((await recordHook('codex', { ...codex, model: 'chosen' })).modelSource, 'host_hook');
  assert.equal(await recordHook('codex', { ...codex, agent_id: 'child', model: 'other' }), null);
  await saveRows([{ type: 'session_meta', payload: { id: 'child', source: { subagent: {} } } }]);
  assert.equal(await recordHook('codex', { ...codex, model: 'other' }), null);
  assert.equal((await loadSession('codex', 'c')).model, 'chosen');
  await saveRows([{ type:'session_meta', payload:{id:'c', base_instructions:'x'.repeat(20_000)} },
    { type:'event_msg', payload:'y'.repeat(90_000) }, {type:'turn_context',payload:{turn_id:'t1',model:'tail'}}]);
  assert.equal((await recordHook('codex', codex)).model, 'tail');
});

test('each installed hook works from the host command, and pending is only peeked after attachment', async t => {
  const cwd = await isolate(t);
  const { calls } = await fixture(t, route => route === '/api/health' ? healthy()
    : route.endsWith('/state') ? { updated: true } : { attached: true, runStatus: 'running', unreadCount: 1, unreadSummaries: [{ seq: 7, summary: '待核对' }] });
  for (const host of ['antigravity', 'codex']) {
    const install = path.join(cwd, host);
    await cp(path.join(root, host), install, { recursive: true });
    await cp(path.join(root, 'shared'), path.join(install, 'shared'), { recursive: true });
    const event = host === 'codex' ? 'UserPromptSubmit' : 'PreInvocation';
    const payload = host === 'codex' ? { session_id: 's', cwd, model: 'c', hook_event_name: event } : { conversationId: 's', cwd, modelName: 'a' };
    const before = calls.length;
    assert.deepEqual(await evaluateHook(host, event, payload), {});
    assert.equal(calls.length, before);
    await saveBinding(await loadSession(host, 's'), 'r1');
    const exe = await readFile(path.join(install, 'hooks.json'), 'utf8').then(JSON.parse);
    const command = host === 'codex' ? exe.hooks[event][0].hooks[0].command : exe.whiteboard[event][0].command;
    const proc = spawn(command, { cwd, shell: true, env: { ...process.env, PLUGIN_ROOT: install } });
    const ended = once(proc, 'close');
    proc.stdin.end(JSON.stringify(payload));
    let output = '';
    for await (const b of proc.stdout) output += b;
    assert.equal((await ended)[0], 0);
    assert.match(output, /#7 待核对/);
    assert.match(output, host === 'codex' ? /additionalContext/ : /injectSteps/);
    assert.deepEqual(calls.slice(before).map(c => c.url), ['/api/health', '/api/bridge/agent/state', '/api/bridge/agent/pending']);
    assert.deepEqual(await evaluateHook(host, 'Stop', { ...payload, continuationActive: true, stop_hook_active: true }), {});
    if (host === 'antigravity') {
      assert.deepEqual(await evaluateHook(host, 'Stop', { ...payload, terminationReason: 'USER_CANCELED' }), {});
      assert.deepEqual(await evaluateHook(host, 'Stop', { ...payload, terminationReason: 'ERROR' }), {});
    }
  }
  await rm(instancePath(), { force: true });
  assert.deepEqual(await evaluateHook('antigravity', 'PreInvocation', { conversationId: 's', cwd, modelName: 'a' }), {});
});

test('MCP stdio handshakes, resource metadata, opt-in start and session/run isolation', async t => {
  const cwd = await isolate(t);
  const { calls } = await fixture(t, (route, data) => {
    if (route === '/api/health') return healthy();
    if (route.endsWith('/attach')) return { run: { runId: 'r1' }, member: {}, mirrorPath: 'mirror.md', created: true };
    if (route.endsWith('/pending')) return { attached: true, runId: 'r1', unreadCount: 2 };
    if (data.method === 'read') return { stageEpoch: 1, runStatus: 'running', lastPulledSeq: 2, posts: [
      { seq: 2, authorRole: 'backend', kind: 'note', summary: 'brief', body: 'full body', attachments: [], mentions: [], canEditInPlace: true }
    ] };
    if (data.method === 'post') return { posted: true, post: {seq: 3, stageEpoch: 1, body: data.params.text}, doorbellTargets: [] };
    return { runId: data.runId, accepted: true };
  });
  for (const client of ['codex', 'antigravity']) {
    const payload = client === 'codex' ? { session_id: 'a', cwd, model: 'current' } : { conversationId: 'a', cwd, modelName: 'current' };
    await recordHook(client, payload);
    const html = path.join(cwd, 'board.html');
    if (client === 'antigravity') await writeFile(html, '<p>embedded fixture</p>');
    const proc = spawn(process.execPath, [path.join(root, 'shared/whiteboard-plugin-mcp.mjs'), client], {
      env: { ...process.env, WHITEBOARD_EMBED_HTML_PATH: html }, stdio: ['pipe', 'pipe', 'inherit'],
    });
    const ended = once(proc, 'exit');
    try {
      const responses = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
      let id = 0;
      const rpc = async (method, params) => {
        proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
        const response = JSON.parse((await responses.next()).value);
        assert.equal(response.id, id);
        assert.equal(response.error, undefined);
        return response.result;
      };
      const call = (name, args = {}, session = 'a', metaOverride) => rpc('tools/call', { name: 'whiteboard_' + name, arguments: args,
        _meta: metaOverride !== undefined ? metaOverride : client === 'codex'
          ? { threadId: session, sessionId: 'parent-family' }
          : { 'antigravity.google/conversation_id': session, 'antigravity.google/root_conversation_id': session } });
      assert.equal((await rpc('initialize', { protocolVersion: '2025-06-18' })).protocolVersion, '2025-06-18');
      proc.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
      const { tools } = await rpc('tools/list', {});
      assert.equal(tools.length, 9);
      const openTool = tools.find(tool => tool.name === 'whiteboard_open_board');
      const startTool = tools.find(tool => tool.name === 'whiteboard_start_swarm');
      assert.deepEqual(startTool.inputSchema.properties.presetId.enum, ['swarm-auto', 'swarm-capability']);
      const meta = openTool._meta;
      assert.equal(openTool.title, 'Whiteboard');
      assert.equal(meta['openai/ui'].entrypoints[0].type, 'thread');
      assert.equal(meta['com.google.antigravity/ui'].entrypoints[0].type, 'aux_pane');
      assert.equal(meta['com.google.antigravity/ui'].entrypoints[0].title, 'Whiteboard');
      assert.equal(startTool._meta, undefined);
      assert.deepEqual(
        tools.filter(tool => tool._meta?.['openai/ui']?.entrypoints || tool._meta?.['com.google.antigravity/ui']?.entrypoints).map(tool => tool.name),
        ['whiteboard_open_board'],
      );
      assert.deepEqual(tools.find(tool => tool.name === 'whiteboard_ui_request')._meta.ui.visibility, ['app']);
      const { contents: [resource] } = await rpc('resources/read', { uri: meta.ui.resourceUri });
      assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
      assert.deepEqual(resource._meta.ui.csp.connectDomains, []);
      assert.match(resource.text, client === 'codex' ? /尚未构建/ : /embedded fixture/);
      const before = calls.length;
      const unboundOpen = await call('open_board');
      assert.notEqual(unboundOpen.isError, true);
      assert.equal(unboundOpen._meta, undefined);
      assert.match(unboundOpen.content[0].text, /尚未绑定白板/);
      assert.equal((await call('start_swarm', {})).isError, true);
      assert.equal((await call('start_swarm', { requirement: 'test', externalSessionId: 'fake' })).isError, true);
      if (client === 'antigravity') {
        assert.equal((await call('start_swarm', { requirement: 'subagent' }, 'a', {
          'antigravity.google/conversation_id': 'sub-1',
          'antigravity.google/root_conversation_id': 'a',
        })).isError, true);
      }
      assert.equal(calls.length, before);
      const started = await call('start_swarm', { requirement: 'test' });
      assert.equal(started.isError, undefined);
      assert.equal(started._meta, undefined);
      const attach = calls.at(-1);
      assert.equal(attach.data.model, 'current');
      assert.equal(attach.data.workspaceCwd, cwd);
      assert.equal(attach.data.externalSessionId, 'a');
      assert.equal(attach.headers['x-whiteboard-bridge-token'], 'test-secret');
      const capability = await call('start_swarm', { requirement: 'capability', presetId: 'swarm-capability', forceNew: true });
      assert.equal(capability.isError, undefined);
      assert.equal(calls.at(-1).data.presetId, 'swarm-capability');
      assert.equal(calls.at(-1).data.runId, undefined);
      assert.equal((await call('start_swarm', { requirement: 'capability', presetId: 'swarm-capability' })).isError, undefined);
      assert.equal(calls.at(-1).data.runId, 'r1');
      const opened = await call('open_board');
      const { token } = opened._meta.whiteboardPanel;
      assert.match(token, /^[0-9a-f]{64}$/);
      assert.ok(!JSON.stringify(opened.content).includes(token));
      assert.ok(calls.at(-1).url.endsWith('/pending'));
      const ui = { action: 'bootstrap', token, payload: {} };
      assert.equal((await call('ui_request', ui, 'other')).structuredContent.status, 403);
      assert.equal((await call('ui_request', { ...ui, token: 'f'.repeat(64) })).structuredContent.status, 403);
      assert.equal((await call('ui_request', { ...ui, payload: { runId: 'other' } })).structuredContent.status, 400);
      assert.equal((await call('ui_request', ui)).structuredContent.status, 200);
      assert.equal((await call('ui_request', ui, 'a', {})).structuredContent.status, 200);
      assert.deepEqual(calls.at(-1).data, { runId: 'r1', action: 'bootstrap', payload: { runId: 'r1' } });
      for (const action of ['runPage', 'editPlan']) {
        assert.equal((await call('ui_request', { ...ui, action, payload: { runId: 'other' } })).structuredContent.status, 400);
        assert.equal((await call('ui_request', { ...ui, action, payload: { paged: true } })).structuredContent.status, 200);
        assert.deepEqual(calls.at(-1).data, { runId: 'r1', action, payload: { paged: true, runId: 'r1' } });
      }
      assert.ok((await call('post', { text: 'ok', participantKey: 'fake' })).isError);
      const brief = JSON.parse((await call('read', {summaryOnly:true})).content[0].text);
      assert.equal(calls.at(-1).data.params.relevantOnly, true);
      assert.deepEqual(brief.posts, [{ seq: 2, author: 'backend', kind:'note', summary:'brief' }]);
      const posted = JSON.parse((await call('post', {text:'full body'})).content[0].text);
      assert.deepEqual(posted, {posted:true,seq:3,stageEpoch:1});
      const point = JSON.parse((await call('read', { seqs: [2] })).content[0].text);
      assert.equal(point.posts[0].body, 'full body');
      assert.deepEqual(calls.at(-1).data, { client, externalSessionId: 'a', runId: 'r1', method: 'read', params: { seqs: [2] } });
    } finally {
      proc.stdin.end();
      await ended;
    }
  }
});

test('independent cold starts reclaim an exited PID, launch once, and desktop reuses that process', async t => {
  const dir = await isolate(t);
  const install = path.join(dir, 'install.json'), script = path.join(dir, 'test-server.mjs');
  await writeJson(install, { nodeExe: process.execPath, serverScript: script, webDistDir: dir });
  await assert.rejects(ensureInstance(), /启动一次 Whiteboard.exe/);
  const clientUrl = pathToFileURL(path.join(root, 'shared/bridge-client.mjs')).href;
  await writeFile(script, `
    import http from 'node:http'; import {appendFileSync} from 'node:fs';
    import {dbPath, instancePath, writeJson} from ${JSON.stringify(clientUrl)};
    appendFileSync(${JSON.stringify(path.join(dir, 'starts'))}, process.pid+'\\n');
    const server = http.createServer((req,res) => {
      if (req.url === '/stop') { res.setHeader('Connection', 'close'); server.close(); }
      res.end(JSON.stringify({ok:true,app:'whiteboard',dbPath:process.env.WHITEBOARD_DB_PATH}));
    });
    server.listen(0,'127.0.0.1', async () => {
      await writeJson(instancePath(), {pid:process.pid,dbPath:dbPath(),port:server.address().port,host:'127.0.0.1',bridgeToken:'test'});
    });
  `);
  const retired = spawnSync(process.execPath, ['-e', ''], { windowsHide: true });
  assert.equal(retired.status, 0);
  await writeJson(instancePath() + '.lock', { pid: retired.pid, startedAtMs: Date.now() });
  const start = `import {ensureInstance} from ${JSON.stringify(clientUrl)}; console.log((await ensureInstance()).pid);`;
  const realDir = path.dirname(dbPath()), aliasDir = path.join(dir, 'database-alias');
  await mkdir(realDir);
  await symlink(realDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
  const env = { ...process.env, WHITEBOARD_DB_PATH: path.join(aliasDir, path.basename(dbPath())) };
  const exec = promisify(execFile);
  const startedAt = performance.now();
  const [a, ...others] = await Promise.all([ensureInstance(), ...Array.from({ length: 3 }, () =>
    exec(process.execPath, ['--input-type=module', '-e', start], { env, windowsHide: true }))]);
  try {
    assert.ok(performance.now() - startedAt < 18_000, 'a dead PID must not wait for lease expiry');
    assert.ok(others.every(result => Number(result.stdout) === a.pid));
    assert.equal((await readFile(path.join(dir, 'starts'), 'utf8')).trim(), String(a.pid));
    const proc = spawn(process.execPath, [path.join(root, 'shared/desktop-discovery.mjs'),
      'dev', script, dir, root, 'desktop-test', 'test-version', '1234'], { stdio: ['pipe','pipe','inherit'] });
    const ended = once(proc, 'exit');
    let out = '';
    for await (const chunk of proc.stdout) out += chunk;
    assert.equal((await ended)[0], 0);
    assert.equal(Number(out), a.port);
    assert.equal(JSON.parse(await readFile(install,'utf8')).pluginsDir, root);
    assert.equal((await discoverInstance()).pid, a.pid);
  } finally {
    await fetch('http://127.0.0.1:' + a.port + '/stop');
    // A detached server's cwd remains locked on Windows until the process actually exits.
    await new Promise((resolve, reject) => {
      const until = Date.now() + 5000;
      const timer = setInterval(() => {
        try { process.kill(a.pid, 0); }
        catch (err) { clearInterval(timer); return err.code === 'ESRCH' ? resolve() : reject(err); }
        if (Date.now() >= until) { clearInterval(timer); reject(new Error('Test server did not exit')); }
      }, 25);
    });
  }
});
