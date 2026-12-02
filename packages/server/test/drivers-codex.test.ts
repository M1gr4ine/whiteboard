import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { CodexAppServerDriver } from '../src/drivers/codex-app-server.js';

const root = join(os.tmpdir(), 'whiteboard-native-drivers-codex');
const mock = String.raw`
const readline = require('node:readline');
let seq = 0;
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
const note = (method, params) => send({method, params});
readline.createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line); if (id === undefined) return;
  const reply = result => send({id,result});
  if (method === 'initialize' && process.env.MOCK_HANG !== '1') reply({});
  else if (method === 'model/list') reply(params.cursor ? {data:[{model:'b',displayName:'B',isDefault:false}],nextCursor:null} : {data:[{model:'a',displayName:'A',isDefault:true}],nextCursor:'next'});
  else if (method === 'windowsSandbox/readiness') reply({status:process.env.MOCK_READINESS || 'ready'});
  else if (method === 'config/read') reply({config:{mcp_servers:{foreign:{command:'forbidden'}}}});
  else if (method === 'thread/start' || method === 'thread/resume') {
    if (params.config.mcp_servers.foreign.enabled !== false || params.approvalPolicy !== 'never') return send({id,error:{message:'unsafe config'}});
    reply({thread:{id:params.threadId || 'thread-' + ++seq},model:params.model,sandbox:{type:params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite'}});
  } else if (method === 'turn/start') {
    const threadId=params.threadId, turnId='turn-'+threadId, prompt=params.input[0].text;
    if (prompt === 'crash') return process.exit(7);
    if (params.sandboxPolicy.type !== 'readOnly') return send({id,error:{message:'bad sandbox'}});
    note('turn/started',{threadId,turn:{id:turnId}});
    note('item/completed',{threadId,turnId,item:{id:'comment',type:'agentMessage',phase:'commentary',text:'@backend do not route'}});
    if (prompt === 'no-final') {
      note('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
      return reply({turn:{id:turnId}});
    }
    note('item/agentMessage/delta',{threadId,turnId,itemId:'a',delta:prompt});
    note('item/completed',{threadId,turnId,item:{id:'a',type:'agentMessage',phase:prompt === 'two' ? null : 'final_answer',text:prompt+'!'}});
    note('thread/tokenUsage/updated',{threadId,turnId,tokenUsage:{total:{totalTokens:8},last:{totalTokens:8}}});
    note('thread/tokenUsage/updated',{threadId,turnId,tokenUsage:{total:{totalTokens:9},last:{totalTokens:9}}});
    note('turn/completed',{threadId,turn:{id:turnId,status:'completed',items:[]}});
    reply({turn:{id:turnId}});
  }
});
`;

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
    const [a, b] = await Promise.all([driver.startSession(config), driver.startSession(config)]);
    const [turnA, turnB] = await Promise.all([driver.sendTurn({ ...config, sessionId: a, prompt: 'one' }), driver.sendTurn({ ...config, sessionId: b, prompt: 'two' })]);
    assert.deepEqual(await Promise.all([turnA.completion, turnB.completion]), [
      { turnId: `turn-${a}`, text: 'one!', tokensTotal: 9 },
      { turnId: `turn-${b}`, text: 'two!', tokensTotal: 9 },
    ]);
    const noFinal = await driver.sendTurn({ ...config, sessionId: a, prompt: 'no-final' });
    await assert.rejects(noFinal.completion, /without an identifiable final answer/);
    await assert.rejects(driver.sendTurn({ ...config, sessionId: a, prompt: 'crash' }));
    const restored = await driver.sendTurn({ ...config, sessionId: a, prompt: 'restored' });
    assert.equal((await restored.completion).text, 'restored!');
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

test('opt-in real Codex handshake and model list', { skip: process.env.WHITEBOARD_CODEX_SMOKE !== '1' }, async () => {
  const env = { ...process.env, ...(process.env.WHITEBOARD_CODEX_HOME ? { CODEX_HOME: process.env.WHITEBOARD_CODEX_HOME } : {}) };
  const driver = new CodexAppServerDriver({ env });
  try {
    assert.ok((await driver.listModels()).length > 0);
  } finally {
    await driver.close();
  }
});

test('opt-in real Codex prompt uses an isolated workspace', { skip: process.env.WHITEBOARD_CODEX_PROMPT_SMOKE !== '1' }, async () => {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'smoke-'));
  const workspace = join(dir, 'workspace');
  await mkdir(workspace);
  const env = { ...process.env, ...(process.env.WHITEBOARD_CODEX_HOME ? { CODEX_HOME: process.env.WHITEBOARD_CODEX_HOME } : {}) };
  const driver = new CodexAppServerDriver({ env });
  try {
    const config = { workspaceCwd: workspace, model: null, sandboxMode: 'read-only' as const };
    const sessionId = await driver.startSession(config);
    const turn = await driver.sendTurn({ ...config, sessionId, prompt: 'Reply with exactly OK.' });
    assert.match((await turn.completion).text, /OK/i);
  } finally {
    await driver.close();
    await rm(dir, { recursive: true, force: true });
  }
});
