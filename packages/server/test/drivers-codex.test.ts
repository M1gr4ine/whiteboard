import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { copyFile, mkdtemp, mkdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CodexAppServerDriver, findCodex } from '../src/drivers/codex-app-server.js';

const root = join(os.tmpdir(), 'whiteboard-native-drivers-codex');
const mock = String.raw`
const readline = require('node:readline');
const threads = new Set();
let seq = 0;
let pendingEscalate = null;
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const note = (method, params) => send({method, params});
readline.createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params, result} = JSON.parse(line);
  if (id === 777 && result) {
    const ok = result.decision === 'decline';
    note('item/completed',{threadId:pendingEscalate.threadId,turnId:pendingEscalate.turnId,item:{id:'e',type:'agentMessage',phase:'final_answer',text:ok ? 'declined-escalated' : 'unexpected-allow'}});
    note('turn/completed',{threadId:pendingEscalate.threadId,turn:{id:pendingEscalate.turnId,status:'completed',items:[]}});
    return;
  }
  if (id === undefined) return;
  const reply = result => send({id,result});
  if (method === 'initialize' && process.env.MOCK_HANG !== '1') reply({});
  else if (method === 'model/list') reply(params.cursor ? {data:[{model:'b',displayName:'B',isDefault:false}],nextCursor:null} : {data:[{model:'a',displayName:'A',isDefault:true,supportedReasoningEfforts:['low',{reasoningEffort:'high',description:'Higher effort'}],defaultReasoningEffort:'high'}],nextCursor:'next'});
  else if (method === 'windowsSandbox/readiness') {
    const file = process.env.MOCK_READINESS_FILE;
    const status = file && require('node:fs').existsSync(file)
      ? require('node:fs').readFileSync(file, 'utf8').trim()
      : (process.env.MOCK_READINESS || 'ready');
    reply({status});
  }
  else if (method === 'config/read') reply({config:{mcp_servers:{foreign:{command:'forbidden'}}}});
  else if (method === 'thread/start' || method === 'thread/resume') {
    const readOnly = params.sandbox === 'read-only';
    const expectedPolicy = readOnly ? 'never' : 'on-request';
    const reviewerOk = readOnly ? params.config.approvals_reviewer === undefined : params.config.approvals_reviewer === 'auto_review';
    if (params.config.mcp_servers.foreign.enabled !== false || params.approvalPolicy !== expectedPolicy || !reviewerOk) return send({id,error:{message:'unsafe config'}});
    const threadId = params.threadId || 'thread-' + process.pid + '-' + ++seq;
    threads.add(threadId);
    reply({thread:{id:threadId},model:params.model,sandbox:{type:readOnly ? 'readOnly' : 'workspaceWrite'}});
  } else if (method === 'turn/start') {
    const threadId=params.threadId, turnId='turn-'+threadId, prompt=params.input[0].text;
    if (!threads.has(threadId)) return send({id,error:{message:'thread not loaded'}});
    if (prompt === 'read-tool' && !require('node:fs').existsSync(require('node:path').join(require('node:path').dirname(process.argv0), 'codex-code-mode-host.exe'))) {
      return send({id,error:{message:'code-mode host executable was not found'}});
    }
    if (prompt === 'hold') return reply({turn:{id:turnId}});
    const expectedPolicy = params.sandboxPolicy.type === 'readOnly' ? 'never' : 'on-request';
    if (params.approvalPolicy !== expectedPolicy) return send({id,error:{message:'bad approvalPolicy'}});
    if (prompt.startsWith('attachment')) {
      if (params.effort !== 'high' || params.input[1]?.type !== 'localImage' || params.input[1]?.path !== 'C:/workspace/image.png' || !prompt.includes('notes.txt')) return send({id,error:{message:'bad attachments or effort'}});
    }
    if (prompt === 'crash') return process.exit(7);
    if (prompt === 'escalate') {
      pendingEscalate = { threadId, turnId };
      send({id:777,method:'item/commandExecution/requestApproval',params:{threadId,turnId,command:'git push --force'}});
      return reply({turn:{id:turnId}});
    }
    if (params.sandboxPolicy.type !== 'readOnly' && prompt !== 'write-ok') return send({id,error:{message:'bad sandbox'}});
    note('turn/started',{threadId,turn:{id:turnId}});
    note('item/completed',{threadId,turnId,item:{id:'comment',type:'agentMessage',phase:'commentary',text:'@backend do not route'}});
    if (prompt === 'no-final') {
      note('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
      return reply({turn:{id:turnId}});
    }
    note('item/agentMessage/delta',{threadId,turnId,itemId:'a',delta:prompt});
    note('item/completed',{threadId,turnId,item:{id:'a',type:'agentMessage',phase:prompt === 'two' ? null : 'final_answer',text:prompt === 'read-tool' ? process.argv0 : prompt+'!'}});
    note('thread/tokenUsage/updated',{threadId,turnId,tokenUsage:{total:{totalTokens:8},last:{totalTokens:8}}});
    note('thread/tokenUsage/updated',{threadId,turnId,tokenUsage:{total:{totalTokens:9},last:{totalTokens:9}}});
    note('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
    reply({turn:{id:turnId}});
  } else if (method === 'turn/interrupt') {
    note('turn/completed',{threadId:params.threadId,turn:{id:params.turnId,status:'interrupted'}});
    reply({});
  }
});
`;

test('Windows package replacement resumes the original thread without interrupting another turn', { skip: process.platform !== 'win32' }, async t => {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'upgrade-'));
  const bin = join(dir, 'resources');
  const oldInstall = join(dir, 'WindowsApps', 'OpenAI.Codex_old');
  const newInstall = join(dir, 'WindowsApps', 'OpenAI.Codex_new');
  const script = join(dir, 'server.cjs');
  let registered = oldInstall;
  const query = t.mock.method(childProcess, 'execFile', (_cmd: string, _args: string[], _options: childProcess.ExecFileOptions,
    callback: (error: null, stdout: string, stderr: string) => void) => {
    callback(null, registered, '');
  });
  syncBuiltinESMExports();
  const env = { ...process.env, WHITEBOARD_CODEX_BIN: '', PATH: oldInstall, LOCALAPPDATA: dir };
  const driver = new CodexAppServerDriver({ args: [script], env });
  const config = { workspaceCwd: dir, model: 'a', sandboxMode: 'read-only' as const };
  try {
    await mkdir(bin);
    await mkdir(join(dir, 'WindowsApps'));
    await copyFile(process.execPath, join(bin, 'codex.exe'));
    await writeFile(join(bin, 'codex-code-mode-host.exe'), '');
    await writeFile(script, mock);
    await symlink(bin, oldInstall, 'junction');
    await symlink(bin, newInstall, 'junction');
    const investigator = await driver.startSession(config);
    const readTool = () => driver.sendTurn({ ...config, sessionId: investigator, prompt: 'read-tool' });
    assert.equal((await (await readTool()).completion).text, join(oldInstall, 'codex.exe'));
    // The usage refresh resolves the registered package even while the old PATH entry still exists.
    registered = newInstall;
    assert.equal(await findCodex(env), join(newInstall, 'codex.exe'));
    assert.equal((await (await readTool()).completion).text, join(newInstall, 'codex.exe'));
    const peer = await driver.startSession(config);
    const held = await driver.sendTurn({ ...config, sessionId: peer, prompt: 'hold' });
    const interrupted = assert.rejects(held.completion, /Codex turn interrupted/);
    registered = oldInstall;
    await unlink(newInstall);
    const next = readTool();
    await driver.cancelTurn(peer);
    await interrupted;
    assert.equal((await (await next).completion).text, join(oldInstall, 'codex.exe'));
  } finally {
    await driver.close();
    query.mock.restore();
    syncBuiltinESMExports();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex sessions route early notifications, paginate models and recover after process exit', async () => {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'mock-'));
  const script = join(dir, 'server.cjs');
  await writeFile(script, mock);
  const driver = new CodexAppServerDriver({ command: process.execPath, args: [script] });
  const config = { workspaceCwd: dir, model: 'a', sandboxMode: 'read-only' as const };
  try {
    assert.deepEqual(await driver.listModels(), ['a', 'b']);
    const capability = await driver.detectCapabilities();
    assert.equal(capability.defaultModel, 'a');
    assert.deepEqual(capability.models[0].supportedReasoningEfforts?.map(option => option.id), ['low', 'high']);
    assert.equal(capability.models[0].supportedReasoningEfforts?.[1].description, 'Higher effort');
    const [a, b] = await Promise.all([driver.startSession(config), driver.startSession(config)]);
    const [turnA, turnB] = await Promise.all([driver.sendTurn({ ...config, sessionId: a, prompt: 'one' }), driver.sendTurn({ ...config, sessionId: b, prompt: 'two' })]);
    assert.deepEqual(await Promise.all([turnA.completion, turnB.completion]), [
      { turnId: `turn-${a}`, text: 'one!', tokensTotal: 9 },
      { turnId: `turn-${b}`, text: 'two!', tokensTotal: 9 },
    ]);
    const attachment = await driver.sendTurn({ ...config, sessionId: a, prompt: 'attachment', reasoningEffort: 'max', attachments: [{ kind: 'image', name: 'image.png', path: 'C:/workspace/image.png', data: 'YQ==' }, { kind: 'file', name: 'notes.txt', path: 'C:/workspace/notes.txt' }] });
    assert.equal(attachment.appliedReasoningEffort, 'high');
    assert.match((await attachment.completion).text, /notes.txt/);
    const noFinal = await driver.sendTurn({ ...config, sessionId: a, prompt: 'no-final' });
    await assert.rejects(noFinal.completion, /without an identifiable final answer/);
    await assert.rejects(driver.sendTurn({ ...config, sessionId: a, prompt: 'crash' }));
    const restored = await driver.sendTurn({ ...config, sessionId: a, prompt: 'restored' });
    assert.equal((await restored.completion).text, 'restored!');
    const writerConfig = { workspaceCwd: dir, model: 'a', sandboxMode: 'workspace-write' as const };
    const writerId = await driver.startSession(writerConfig);
    const escalated = await driver.sendTurn({ ...writerConfig, sessionId: writerId, prompt: 'escalate' });
    assert.equal((await escalated.completion).text, 'declined-escalated');
  } finally {
    await driver.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('close terminates a pending handshake', async () => {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'handshake-'));
  const script = join(dir, 'server.cjs');
  await writeFile(script, mock);
  const driver = new CodexAppServerDriver({ command: process.execPath, args: [script], env: { ...process.env, MOCK_HANG: '1' } });
  try {
    const pending = driver.listModels();
    const rejected = assert.rejects(pending);
    await driver.close();
    await rejected;
  } finally {
    await driver.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('unavailable Windows sandbox retains discovered models', { skip: process.platform !== 'win32' }, async () => {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'readiness-'));
  const script = join(dir, 'server.cjs');
  await writeFile(script, mock);
  const driver = new CodexAppServerDriver({ command: process.execPath, args: [script], env: { ...process.env, MOCK_READINESS: 'updateRequired' } });
  try {
    const capability = await driver.detectCapabilities();
    assert.equal(capability.available, false);
    assert.match(capability.availabilityReason ?? '', /updateRequired/);
    assert.deepEqual(capability.models.map(model => model.id), ['a', 'b']);
    await assert.rejects(driver.startSession({ workspaceCwd: dir, model: 'a', sandboxMode: 'read-only' }), /updateRequired/);
  } finally {
    await driver.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Codex readiness reprobe reconnects and clears availabilityReason once Windows sandbox becomes ready', { skip: process.platform !== 'win32' }, async () => {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'readiness-recover-'));
  const script = join(dir, 'server.cjs');
  const flag = join(dir, 'readiness.txt');
  await writeFile(script, mock);
  await writeFile(flag, 'updateRequired');
  const driver = new CodexAppServerDriver({ command: process.execPath, args: [script], env: { ...process.env, MOCK_READINESS_FILE: flag } });
  try {
    const initial = await driver.detectCapabilities();
    assert.equal(initial.available, false);
    assert.match(initial.availabilityReason ?? '', /updateRequired/);

    await writeFile(flag, 'ready');
    const recovered = await driver.detectCapabilities();
    assert.equal(recovered.available, true);
    assert.equal(recovered.availabilityReason, undefined);
    const sessionId = await driver.startSession({ workspaceCwd: dir, model: 'a', sandboxMode: 'read-only' });
    assert.ok(sessionId);
  } finally {
    await driver.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('opt-in real Codex handshake and model list', { skip: process.env.WHITEBOARD_CODEX_SMOKE !== '1' }, async () => {
  const env = { ...process.env, ...(process.env.WHITEBOARD_CODEX_HOME ? { CODEX_HOME: process.env.WHITEBOARD_CODEX_HOME } : {}) };
  const driver = new CodexAppServerDriver({ env });
  try {
    assert.ok((await driver.listModels()).length > 0);
  } finally {
    await driver.close();
  }
});

test('opt-in real Codex reads a file in an isolated read-only workspace', { skip: process.env.WHITEBOARD_CODEX_PROMPT_SMOKE !== '1' }, async () => {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'smoke-'));
  const workspace = join(dir, 'workspace');
  await mkdir(workspace);
  const marker = randomUUID();
  await writeFile(join(workspace, 'probe.txt'), marker);
  const env = { ...process.env, ...(process.env.WHITEBOARD_CODEX_HOME ? { CODEX_HOME: process.env.WHITEBOARD_CODEX_HOME } : {}) };
  const driver = new CodexAppServerDriver({ env });
  try {
    const config = { workspaceCwd: workspace, model: null, sandboxMode: 'read-only' as const };
    const sessionId = await driver.startSession(config);
    const turn = await driver.sendTurn({ ...config, sessionId, prompt: 'Use the command tool to read probe.txt in the current directory. Reply with only its contents.' });
    assert.equal((await turn.completion).text.trim(), marker);
  } finally {
    await driver.close();
    await rm(dir, { recursive: true, force: true });
  }
});
