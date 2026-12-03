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
  else if (method === 'windowsSandbox/readiness') reply({status:process.env.MOCK_READINESS || 'ready'});
  else if (method === 'config/read') reply({config:{mcp_servers:{foreign:{command:'forbidden'}}}});
  else if (method === 'thread/start' || method === 'thread/resume') {
    const readOnly = params.sandbox === 'read-only';
    const expectedPolicy = readOnly ? 'never' : 'on-request';
    const reviewerOk = readOnly ? params.config.approvals_reviewer === undefined : params.config.approvals_reviewer === 'auto_review';
    if (params.config.mcp_servers.foreign.enabled !== false || params.approvalPolicy !== expectedPolicy || !reviewerOk) return send({id,error:{message:'unsafe config'}});
    reply({thread:{id:params.threadId || 'thread-' + ++seq},model:params.model,sandbox:{type:readOnly ? 'readOnly' : 'workspaceWrite'}});
  } else if (method === 'turn/start') {
    const threadId=params.threadId, turnId='turn-'+threadId, prompt=params.input[0].text;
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
