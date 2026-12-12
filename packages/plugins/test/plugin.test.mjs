import assert from 'node:assert/strict';
import { execFile, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { promisify } from 'node:util';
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
