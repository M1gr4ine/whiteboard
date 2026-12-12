import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import AcpDriver from '../src/drivers/acp-driver.js';

test('ACP keeps final output and permits only a bound safe workspace command', { timeout: 30000 }, async () => {
  const base = join(os.tmpdir(), 'whiteboard-native-drivers-acp');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'fixture-'));
  const entry = join(dir, 'fake-dsh.mjs');
  await writeFile(entry, `
import { createInterface } from 'node:readline';
let initialized = false;
let pending;
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === 900) {
    const expected = pending.params.prompt[0].text === 'safe' || pending.params.prompt[0].text === 'safe-format' ? 'yes' : 'no';
    if (m.result?.outcome?.optionId !== expected) process.exit(2);
    if (pending.params.prompt[0].text !== 'no-final') send({method:'session/update',params:{sessionId:pending.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'done'}}}});
    setTimeout(() => send({id:pending.id,result:{stopReason:'end_turn'}}), 50);
    return;
  }
  if (m.method === 'initialize') { setTimeout(() => { initialized = true; send({id:m.id,result:{protocolVersion:1,agentCapabilities:process.env.ACP_TEST_LOAD ? {loadSession:true} : {sessionCapabilities:{resume:{}}}}}); }, 50); return; }
  if (!initialized) process.exit(3);
  if (m.method === 'session/new' || m.method === 'session/resume' || m.method === 'session/load') {
    if (m.method !== 'session/new' && m.method !== (process.env.ACP_TEST_LOAD ? 'session/load' : 'session/resume')) process.exit(5);
    if (!Array.isArray(m.params.mcpServers) || m.params.mcpServers.length || !m.params.cwd) process.exit(4);
    send({id:m.id,result:{sessionId:'new',configOptions:[{id:'model',category:'model',currentValue:'provider/model',options:[{group:'p',options:[{value:'provider/model'}]}]}]}}); return;
  }
  if (m.method === 'session/set_config_option') {
    if (m.params.configId !== 'model' || m.params.value !== 'provider/other') process.exit(6);
    send({id:m.id,result:{configOptions:[{id:'model',category:'model',currentValue:'provider/other',options:[{value:'provider/other'}]}]}}); return;
  }
  if (m.method === 'session/close') { send({id:m.id,result:{}}); return; }
  if (m.method === 'session/prompt') {
    pending = m;
    if (m.params.prompt[0].text.includes('image.png')) {
      if (m.params.prompt.length !== 2 || m.params.prompt[1].type !== 'resource_link' || !m.params.prompt[1].uri.startsWith('file:')) process.exit(9);
    } else if (m.params.prompt.length !== 1) process.exit(9);
    const mode = m.params.prompt[0].text;
    const command = mode === 'safe' || mode === 'outside' || mode === 'escalated'
      ? 'git status --short'
      : mode === 'safe-format'
        ? 'pnpm run format'
      : mode === 'git-danger'
        ? 'git reset --hard HEAD~1'
        : mode === 'db-danger'
          ? 'sqlite3 app.db "DROP TABLE users;"'
          : 'git status && echo bad';
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'intermediate'}}}});
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'tool_call',toolCallId:'call-1',title:'pwsh',rawInput:{command,workdir:mode === 'outside' ? '..' : process.env.ACP_TEST_WORKDIR,...(mode === 'escalated' ? {sandbox_permissions:'require_escalated'} : mode === 'safe-format' || mode === 'git-danger' || mode === 'db-danger' ? {sandbox_permissions:'workspace-write'} : {})}}}});
    send({id:900,method:'session/request_permission',params:{sessionId:m.params.sessionId,toolCall:{toolCallId:'call-1'},options:[{kind:'allow_always',optionId:'always'},{kind:'allow_once',optionId:'yes'},{kind:'reject_once',optionId:'no'}]}});
  }
});
`);
  const previous = process.env.WHITEBOARD_DSH_ENTRY;
  const previousWorkdir = process.env.ACP_TEST_WORKDIR;
  process.env.WHITEBOARD_DSH_ENTRY = entry;
  process.env.ACP_TEST_WORKDIR = dir;
  const driver = new AcpDriver('deepseek');
  try {
    const [models, sessionId] = await Promise.all([
      driver.listModels(),
      driver.startSession({ workspaceCwd: dir, model: 'provider/other', sandboxMode: 'workspace-write' }),
    ]);
    assert.deepEqual(models, ['provider/model']);
    assert.equal(sessionId, 'new');
    const handle = await driver.sendTurn({ sessionId: 'persisted', workspaceCwd: dir, model: null, sandboxMode: 'workspace-write', prompt: 'hello' });
    let settled = false;
    void handle.completion.then(() => { settled = true; });
    assert.equal(settled, false);
    assert.deepEqual((await handle.completion).text, 'done');
    const fallback = await driver.sendTurn({ sessionId: 'persisted', workspaceCwd: dir, model: null, sandboxMode: 'workspace-write', prompt: 'hello', attachments: [{ kind: 'image', name: 'image.png', path: join(dir, 'image.png'), mimeType: 'image/png', data: 'YQ==' }] });
    assert.equal((await fallback.completion).text, 'done');
    const safe = await driver.sendTurn({ sessionId: 'persisted', workspaceCwd: dir, model: null, sandboxMode: 'workspace-write', prompt: 'safe' });
    assert.equal((await safe.completion).text, 'done');
    const safeFormat = await driver.sendTurn({ sessionId: 'persisted', workspaceCwd: dir, model: null, sandboxMode: 'workspace-write', prompt: 'safe-format' });
    assert.equal((await safeFormat.completion).text, 'done');
    for (const prompt of ['outside', 'escalated', 'git-danger', 'db-danger', 'no-final']) {
      const denied = await driver.sendTurn({ sessionId: 'persisted', workspaceCwd: dir, model: null, sandboxMode: 'workspace-write', prompt });
      if (prompt === 'no-final') await assert.rejects(denied.completion, /额外授权/);
      else assert.equal((await denied.completion).text, 'done');
    }
    process.env.ACP_TEST_LOAD = '1';
    const loadDriver = new AcpDriver('deepseek');
    try {
      const loaded = await loadDriver.sendTurn({ sessionId: 'persisted', workspaceCwd: dir, model: null, sandboxMode: 'workspace-write', prompt: 'hello' });
      assert.equal((await loaded.completion).text, 'done');
    } finally {
      await loadDriver.close();
      delete process.env.ACP_TEST_LOAD;
    }
    for (const client of ['deepseek', 'antigravity'] as const) {
      const readonly = new AcpDriver(client);
      await assert.rejects(readonly.startSession({ workspaceCwd: dir, model: null, sandboxMode: 'read-only' }), /no verified read-only/);
      await readonly.close();
    }
  } finally {
    await driver.close();
    if (previousWorkdir === undefined) delete process.env.ACP_TEST_WORKDIR;
    else process.env.ACP_TEST_WORKDIR = previousWorkdir;
    if (previous === undefined) delete process.env.WHITEBOARD_DSH_ENTRY;
    else process.env.WHITEBOARD_DSH_ENTRY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});


test('ACP selects model-specific effort and gates image blocks before dispatch', { timeout: 30000 }, async () => {
  const base = join(os.tmpdir(), 'whiteboard-native-drivers-acp');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'effort-'));
  const entry = join(dir, 'fake-dsh.mjs');
  await writeFile(entry, `
import { createInterface } from 'node:readline';
let model = 'a', effort = 'low';
const counts = {};
const opts = () => [{id:'model',category:'model',currentValue:model,options:[{value:'a'},{value:'b'}]}, {id:'reasoning_effort',category:'thought_level',currentValue:effort,options:[{value:model === 'a' ? 'low' : 'medium',name:'default'},{group:'extra',options:model === 'a' ? [{value:'high',name:'High'}] : []}]}];
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
createInterface({input:process.stdin}).on('line', line => {
 const m=JSON.parse(line); if (m.id === undefined) return;
 if (m.method === 'initialize') return send({id:m.id,result:{protocolVersion:1,agentCapabilities:{promptCapabilities:{image:true},sessionCapabilities:{close:{}}}}});
 if (m.method === 'session/new') { model='a'; effort='low'; return send({id:m.id,result:{sessionId:'s',configOptions:opts()}}); }
 if (m.method === 'session/set_config_option') {
  if (m.params.configId === 'model') { model=m.params.value; effort=model === 'a' ? 'low' : 'medium'; }
  else if (m.params.configId === 'reasoning_effort') effort=m.params.value;
  return send({id:m.id,result:{configOptions:opts()}});
 }
 if (m.method === 'session/close') return send({id:m.id,result:{}});
 if (m.method === 'session/prompt') {
  const mode = m.params.prompt[0].text.split('\\n')[0];
  if (mode.startsWith('check ')) {
    send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:String(counts[mode.slice(6)])}}}});
    return send({id:m.id,result:{stopReason:'end_turn'}});
  }
  if (['fallback','repeat','active','tool','wrong-code','other','internal'].includes(mode)) {
    counts[mode] = (counts[mode] || 0) + 1;
    if (mode === 'fallback' && counts[mode] === 2) {
      if (m.params.prompt[1]?.type !== 'resource_link' || !m.params.prompt[1].uri.startsWith('file:')) process.exit(7);
      send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'fallback ok'}}}});
      return send({id:m.id,result:{stopReason:'end_turn'}});
    }
    if (mode === 'active') send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'started'}}}});
    if (mode === 'tool') send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'tool_call',toolCallId:'t'}}});
    const message = mode === 'other' ? 'Invalid params: invalid image' : 'Invalid params: model "a" does not declare image input';
    return send({id:m.id,error:{code:mode === 'wrong-code' || mode === 'internal' ? -32603 : -32602,message,data:{detail:'retained'}}});
  }
  if (model !== 'a' || effort !== 'high' || m.params.prompt[1]?.type !== 'image' || m.params.prompt[2]?.type !== 'resource_link' || !m.params.prompt[2].uri.startsWith('file:') || m.params.prompt[2].name !== 'notes.txt' || !m.params.prompt[0].text.includes('notes.txt')) return send({id:m.id,error:{message:'bad effort or attachment'}});
  send({method:'session/update',params:{sessionId:'s',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'ok'}}}});
  return send({id:m.id,result:{stopReason:'end_turn'}});
 }
});

`);
  const previous = process.env.WHITEBOARD_DSH_ENTRY;
  process.env.WHITEBOARD_DSH_ENTRY = entry;
  const driver = new AcpDriver('deepseek');
  try {
    const caps = await driver.detectCapabilities();
    assert.deepEqual(caps.models.map(model => [model.id, model.supportedReasoningEfforts?.map(option => option.id)]), [['a', ['low', 'high']], ['b', ['medium']]]);
    const request = { workspaceCwd: dir, model: 'a', sandboxMode: 'workspace-write' as const };
    const sessionId = await driver.startSession(request);
    const turn = await driver.sendTurn({ ...request, sessionId, prompt: 'test', reasoningEffort: 'max', attachments: [{ kind: 'image', name: 'image.png', path: join(dir, 'image.png'), mimeType: 'image/png', data: 'YQ==' }, { kind: 'file', name: 'notes.txt', path: join(dir, 'notes.txt') }] });
    assert.equal(turn.appliedReasoningEffort, 'high');
    assert.equal((await turn.completion).text, 'ok');
    for (const mode of ['fallback', 'repeat', 'active', 'tool', 'wrong-code', 'other', 'internal']) {
      const rejected = await driver.sendTurn({ ...request, sessionId, prompt: mode, reasoningEffort: 'high', attachments: [{ kind: 'image', name: 'image.png', path: join(dir, 'image.png'), mimeType: 'image/png', data: 'YQ==' }] });
      if (mode === 'fallback') assert.equal((await rejected.completion).text, 'fallback ok');
      else await assert.rejects(rejected.completion, (error: Error & { code: number; data: unknown }) => {
        assert.equal(error.code, mode === 'wrong-code' || mode === 'internal' ? -32603 : -32602);
        assert.deepEqual(error.data, { detail: 'retained' });
        return true;
      });
      const count = await driver.sendTurn({ ...request, sessionId, prompt: `check ${mode}`, reasoningEffort: 'high' });
      assert.equal((await count.completion).text, mode === 'fallback' || mode === 'repeat' ? '2' : '1');
    }
  } finally {
    await driver.close();
    if (previous === undefined) delete process.env.WHITEBOARD_DSH_ENTRY;
    else process.env.WHITEBOARD_DSH_ENTRY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test('ACP enables native auto mode when advertised via configOptions or legacy modes', { timeout: 30000 }, async () => {
  const base = join(os.tmpdir(), 'whiteboard-native-drivers-acp');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'automode-'));
  const entry = join(dir, 'fake-dsh.mjs');
  await writeFile(entry, `
import { createInterface } from 'node:readline';
let mode = 'default';
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === undefined) return;
  if (m.method === 'initialize') return send({id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}}});
  if (m.method === 'session/new' || m.method === 'session/resume') {
    mode = 'default';
    if (process.env.ACP_TEST_LEGACY_MODE === '1') {
      return send({id:m.id,result:{sessionId:'legacy',modes:{currentModeId:'default',availableModes:[{id:'default',name:'Default'},{id:'auto',name:'Auto'}]}}});
    }
    return send({id:m.id,result:{sessionId:'modern',configOptions:[
      {id:'model',category:'model',currentValue:'m1',options:[{value:'m1'}]},
      {id:'mode',category:'mode',currentValue:'default',options:[{value:'default'},{value:'auto'}]},
    ]}});
  }
  if (m.method === 'session/set_config_option') {
    if (m.params.configId === 'mode') mode = m.params.value;
    return send({id:m.id,result:{configOptions:[{id:'mode',category:'mode',currentValue:mode,options:[{value:'default'},{value:'auto'}]}]}});
  }
  if (m.method === 'session/set_mode') {
    mode = m.params.modeId;
    return send({id:m.id,result:{}});
  }
  if (m.method === 'session/prompt') {
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'mode=' + mode}}}});
    return send({id:m.id,result:{stopReason:'end_turn'}});
  }
});
`);
  const previous = process.env.WHITEBOARD_DSH_ENTRY;
  process.env.WHITEBOARD_DSH_ENTRY = entry;
  const driver = new AcpDriver('deepseek');
  try {
    const id = await driver.startSession({ workspaceCwd: dir, model: null, sandboxMode: 'workspace-write' });
    const turn = await driver.sendTurn({ sessionId: id, workspaceCwd: dir, model: null, sandboxMode: 'workspace-write', prompt: 'status' });
    assert.equal((await turn.completion).text, 'mode=auto');
    process.env.ACP_TEST_LEGACY_MODE = '1';
    const legacyDriver = new AcpDriver('deepseek');
    try {
      const legacyTurn = await legacyDriver.sendTurn({ sessionId: 'persisted-legacy', workspaceCwd: dir, model: null, sandboxMode: 'workspace-write', prompt: 'status' });
      assert.equal((await legacyTurn.completion).text, 'mode=auto');
    } finally {
      await legacyDriver.close();
      delete process.env.ACP_TEST_LEGACY_MODE;
    }
  } finally {
    await driver.close();
    if (previous === undefined) delete process.env.WHITEBOARD_DSH_ENTRY;
    else process.env.WHITEBOARD_DSH_ENTRY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});


test('ACP keeps concurrent session models separate and reports confirmed effort values', { timeout: 30000 }, async () => {
  const base = join(os.tmpdir(), 'whiteboard-native-drivers-acp');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'session-state-'));
  const entry = join(dir, 'fake-dsh.mjs');
  await writeFile(entry, `
import { createInterface } from 'node:readline';
const sessions = {};
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
const opts = s => [{id:'model',category:'model',currentValue:s.model,options:[{value:'a'},{value:'b'}]}, {id:s.model === 'a' ? 'effort' : 'reasoning_effort',currentValue:s.effort,options:[{value:'low'},{value:'high'}]}, {id:'mode',category:'mode',currentValue:s.mode,options:[{value:'default'},{value:'auto'}]}];
createInterface({input:process.stdin}).on('line', line => {
 const m = JSON.parse(line);
 if (m.method === 'initialize') return send({id:m.id,result:{protocolVersion:1,agentCapabilities:{}}});
 if (m.method === 'session/new') {
  const id = 's' + process.pid, s = sessions[id] = {id,model:'a',effort:'low',mode:'default'};
  return send({id:m.id,result:{sessionId:id,configOptions:opts(s)}});
 }
 const s = sessions[m.params.sessionId];
 if (m.method === 'session/set_config_option') {
  if (m.params.configId === 'mode') { s.mode='auto'; return setTimeout(() => send({id:m.id,result:{configOptions:opts(s)}}), s.model === 'a' ? 50 : 5); }
  if (m.params.configId === 'model') { s.model=m.params.value; return send({id:m.id,result:{configOptions:opts(s)}}); }
  s.effort='low'; return send({id:m.id,result:{configOptions:opts(s)}});
 }
 if (m.method === 'session/prompt') {
  send({method:'session/update',params:{sessionId:s.id,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:s.model}}}});
  return send({id:m.id,result:{stopReason:'end_turn'}});
 }
});
`);
  const previous = process.env.WHITEBOARD_DSH_ENTRY;
  process.env.WHITEBOARD_DSH_ENTRY = entry;
  const driver = new AcpDriver('deepseek');
  try {
    const request = { workspaceCwd: dir, model: null, sandboxMode: 'workspace-write' as const };
    const ids = await Promise.all([driver.startSession(request), driver.startSession({ ...request, model: 'b' })]);
    for (const [index, sessionId] of ids.entries()) {
      const turn = await driver.sendTurn({ ...request, model: index === 0 ? 'a' : 'b', sessionId, prompt: 'test', reasoningEffort: 'high' });
      assert.equal(turn.appliedReasoningEffort, 'low');
      assert.equal((await turn.completion).text, index === 0 ? 'a' : 'b');
      const defaultTurn = await driver.sendTurn({ ...request, model: index === 0 ? 'a' : 'b', sessionId, prompt: 'default' });
      assert.equal(defaultTurn.appliedReasoningEffort, null);
      await defaultTurn.completion;
    }
  } finally {
    await driver.close();
    if (previous === undefined) delete process.env.WHITEBOARD_DSH_ENTRY;
    else process.env.WHITEBOARD_DSH_ENTRY = previous;
    await rm(dir, { recursive: true, force: true });
  }
});


test('ACP cancellation times out per session, kills descendants, and resumes in a fresh process', { timeout: 30000 }, async () => {
  const base = join(os.tmpdir(), 'whiteboard-native-drivers-acp');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'cancel-'));
  const entry = join(dir, 'fake-dsh.mjs');
  const marker = join(dir, 'child-was-not-stopped');
  await writeFile(entry, `
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
let pending;
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}}});
  if (m.method === 'session/new') return send({id:m.id,result:{sessionId:'s'+process.pid}});
  if (m.method === 'session/resume') return send({id:m.id,result:{}});
  if (m.method === 'session/cancel') {
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'late'}}}});
    if (pending?.params.prompt[0].text === 'normal') return send({id:pending.id,result:{stopReason:'cancelled'}});
    return;
  }
  if (m.method !== 'session/prompt') return;
  pending = m;
  const mode = m.params.prompt[0].text;
  if (mode === 'stuck') {
    spawn(process.execPath, ['-e', "setTimeout(() => require('node:fs').writeFileSync(process.env.ACP_CANCEL_SENTINEL, 'bad'), 1200)"], {stdio:'ignore', windowsHide:true});
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'ready'}}}});
    return;
  }
  if (mode === 'normal') {
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:String(process.pid)}}}});
    return;
  }
  const finish = () => {
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:String(process.pid)}}}});
    send({id:m.id,result:{stopReason:'end_turn'}});
  };
  if (mode === 'healthy') setTimeout(finish, 1600);
  else finish();
});
`);
  const previous = process.env.WHITEBOARD_DSH_ENTRY;
  const previousMarker = process.env.ACP_CANCEL_SENTINEL;
  process.env.WHITEBOARD_DSH_ENTRY = entry;
  process.env.ACP_CANCEL_SENTINEL = marker;
  const driver = new AcpDriver('deepseek', 100);
  const request = { workspaceCwd: dir, model: null, sandboxMode: 'workspace-write' as const };
  try {
    const [stuckId, healthyId, normalId] = await Promise.all([
      driver.startSession(request), driver.startSession(request), driver.startSession(request),
    ]);
    assert.equal(new Set([stuckId, healthyId, normalId]).size, 3);
    const progress: string[] = [];
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const stuck = await driver.sendTurn({ ...request, sessionId: stuckId, prompt: 'stuck', onProgress: event => {
      if (event.type === 'thought') { progress.push(event.text); if (event.text === 'ready') markReady(); }
    } });
    await ready;
    const healthy = await driver.sendTurn({ ...request, sessionId: healthyId, prompt: 'healthy' });

    let normalPid = '';
    let markNormalReady!: () => void;
    const normalReady = new Promise<void>(resolve => { markNormalReady = resolve; });
    const normal = await driver.sendTurn({ ...request, sessionId: normalId, prompt: 'normal', onProgress: event => {
      if (event.type === 'thought') { normalPid = event.text; markNormalReady(); }
    } });
    await normalReady;
    assert.ok(normalPid);
    const normalCompletion = assert.rejects(normal.completion, /cancelled/);
    await driver.cancelTurn(normalId);
    await normalCompletion;
    const afterNormal = await driver.sendTurn({ ...request, sessionId: normalId, prompt: 'after' });
    assert.equal((await afterNormal.completion).text, normalPid);

    const stuckCompletion = assert.rejects(stuck.completion);
    const cancellation = Promise.all([driver.cancelTurn(stuckId), driver.cancelTurn(stuckId)]);
    const resumedPromise = driver.sendTurn({ ...request, sessionId: stuckId, prompt: 'resumed' });
    await cancellation;
    await stuckCompletion;
    assert.deepEqual(progress, ['ready']);
    assert.equal((await healthy.completion).text, healthyId.slice(1));
    await assert.rejects(access(marker));
    const resumed = await resumedPromise;
    assert.notEqual((await resumed.completion).text, stuckId.slice(1));
  } finally {
    await driver.close();
    if (previous === undefined) delete process.env.WHITEBOARD_DSH_ENTRY; else process.env.WHITEBOARD_DSH_ENTRY = previous;
    if (previousMarker === undefined) delete process.env.ACP_CANCEL_SENTINEL; else process.env.ACP_CANCEL_SENTINEL = previousMarker;
    await rm(dir, { recursive: true, force: true });
  }
});


test('ACP closes a pending initialization without waiting for handshake timeout', { timeout: 30000 }, async () => {
  const base = join(os.tmpdir(), 'whiteboard-native-drivers-acp');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'close-'));
  const entry = join(dir, 'fake-dsh.mjs');
  const ready = join(dir, 'ready');
  await writeFile(entry, `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
createInterface({input:process.stdin}).on('line', line => {
  if (JSON.parse(line).method === 'initialize') writeFileSync(process.env.ACP_INITIALIZE_READY, '');
});
`);
  const previous = process.env.WHITEBOARD_DSH_ENTRY;
  const previousReady = process.env.ACP_INITIALIZE_READY;
  process.env.WHITEBOARD_DSH_ENTRY = entry;
  process.env.ACP_INITIALIZE_READY = ready;
  const driver = new AcpDriver('deepseek');
  try {
    const pending = driver.startSession({ workspaceCwd: dir, model: null, sandboxMode: 'workspace-write' });
    const rejected = assert.rejects(pending);
    const deadline = Date.now() + 5000;
    while (true) {
      try { await access(ready); break; } catch {
        if (Date.now() > deadline) throw new Error('fake ACP did not receive initialize');
        await new Promise<void>(resolve => setTimeout(resolve, 20));
      }
    }
    const started = Date.now();
    await driver.close();
    assert.ok(Date.now() - started < 4000);
    await rejected;
  } finally {
    await driver.close();
    if (previous === undefined) delete process.env.WHITEBOARD_DSH_ENTRY; else process.env.WHITEBOARD_DSH_ENTRY = previous;
    if (previousReady === undefined) delete process.env.ACP_INITIALIZE_READY; else process.env.ACP_INITIALIZE_READY = previousReady;
    await rm(dir, { recursive: true, force: true });
  }
});


test('ACP RPC failure during cancellation terminates descendants before recovery', { timeout: 30000 }, async () => {
  const base = join(os.tmpdir(), 'whiteboard-native-drivers-acp');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'cancel-rpc-error-'));
  const entry = join(dir, 'fake-dsh.mjs');
  const marker = join(dir, 'child-was-not-stopped');
  await writeFile(entry, `
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') return send({id:m.id,result:{protocolVersion:1,agentCapabilities:{sessionCapabilities:{resume:{}}}}});
  if (m.method === 'session/new') return send({id:m.id,result:{sessionId:'s'+process.pid}});
  if (m.method === 'session/resume') return send({id:m.id,result:{}});
  if (m.method === 'session/cancel') return process.stdout.write('invalid json\\n');
  if (m.method === 'session/prompt') {
    if (m.params.prompt[0].text === 'stuck') {
      spawn(process.execPath, ['-e', "setTimeout(() => require('node:fs').writeFileSync(process.env.ACP_CANCEL_SENTINEL, 'bad'), 1000)"], {stdio:'ignore', windowsHide:true});
      return send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_thought_chunk',content:{type:'text',text:'ready'}}}});
    }
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:String(process.pid)}}}});
    return send({id:m.id,result:{stopReason:'end_turn'}});
  }
});
`);
  const previous = process.env.WHITEBOARD_DSH_ENTRY;
  const previousMarker = process.env.ACP_CANCEL_SENTINEL;
  process.env.WHITEBOARD_DSH_ENTRY = entry;
  process.env.ACP_CANCEL_SENTINEL = marker;
  const driver = new AcpDriver('deepseek', 500);
  const request = { workspaceCwd: dir, model: null, sandboxMode: 'workspace-write' as const };
  try {
    const id = await driver.startSession(request);
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const stuck = await driver.sendTurn({ ...request, sessionId: id, prompt: 'stuck', onProgress: event => {
      if (event.type === 'thought') markReady();
    } });
    await ready;
    const rejection = assert.rejects(stuck.completion);
    const cancelled = driver.cancelTurn(id);
    const resumed = driver.sendTurn({ ...request, sessionId: id, prompt: 'resumed' });
    await cancelled;
    await rejection;
    assert.notEqual((await (await resumed).completion).text, id.slice(1));
    await new Promise<void>(resolve => setTimeout(resolve, 1200));
    await assert.rejects(access(marker));
  } finally {
    await driver.close();
    if (previous === undefined) delete process.env.WHITEBOARD_DSH_ENTRY; else process.env.WHITEBOARD_DSH_ENTRY = previous;
    if (previousMarker === undefined) delete process.env.ACP_CANCEL_SENTINEL; else process.env.ACP_CANCEL_SENTINEL = previousMarker;
    await rm(dir, { recursive: true, force: true });
  }
});

test('ACP reclaims old resumable idle sessions and failed resume connections', { timeout: 30000 }, async () => {
  const base = join(os.tmpdir(), 'whiteboard-native-drivers-acp');
  await mkdir(base, { recursive: true });
  const dir = await mkdtemp(join(base, 'idle-pool-'));
  const entry = join(dir, 'fake-dsh.mjs');
  const marker = join(dir, 'last-pid');
  await writeFile(entry, `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const send = value => process.stdout.write(JSON.stringify({jsonrpc:'2.0',...value})+'\\n');
let pending;
createInterface({input:process.stdin}).on('line', line => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    writeFileSync(process.env.ACP_TEST_PID_MARKER, String(process.pid));
    return send({id:m.id,result:{protocolVersion:1,agentCapabilities:process.env.ACP_TEST_NO_RESUME ? {} : {sessionCapabilities:{resume:{}}}}});
  }
  if (m.method === 'session/new') return send({id:m.id,result:{sessionId:'s'+process.pid}});
  if (m.method === 'session/resume') {
    if (m.params.sessionId === 'missing') return send({id:m.id,error:{code:-32000,message:'missing'}});
    return send({id:m.id,result:{}});
  }
  if (m.method === 'session/cancel') {
    if (process.env.ACP_TEST_NO_RESUME) return;
    return send({id:pending.id,result:{stopReason:'cancelled'}});
  }
  if (m.method === 'session/prompt') {
    pending = m;
    if (m.params.prompt[0].text === 'hold') return;
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:String(process.pid)}}}});
    return send({id:m.id,result:{stopReason:'end_turn'}});
  }
});
`);
  const previous = process.env.WHITEBOARD_DSH_ENTRY;
  const previousMarker = process.env.ACP_TEST_PID_MARKER;
  const previousNoResume = process.env.ACP_TEST_NO_RESUME;
  process.env.WHITEBOARD_DSH_ENTRY = entry;
  process.env.ACP_TEST_PID_MARKER = marker;
  delete process.env.ACP_TEST_NO_RESUME;
  const request = { workspaceCwd: dir, model: null, sandboxMode: 'workspace-write' as const };
  const driver = new AcpDriver('deepseek');
  const isAlive = (pid: number) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  const waitExited = async (pid: number) => {
    const deadline = Date.now() + 3000;
    while (isAlive(pid) && Date.now() < deadline) await new Promise<void>(resolve => setTimeout(resolve, 20));
    assert.equal(isAlive(pid), false, 'expected process ' + pid + ' to exit');
  };
  try {
    const activeId = await driver.startSession(request);
    const active = await driver.sendTurn({ ...request, sessionId: activeId, prompt: 'hold' });
    await assert.rejects(driver.releaseSession(activeId), /active/);
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const id = await driver.startSession(request);
      ids.push(id);
      const turn = await driver.sendTurn({ ...request, sessionId: id, prompt: 'done' });
      assert.equal((await turn.completion).text, id.slice(1));
    }
    await waitExited(Number(ids[0].slice(1)));
    assert.equal(isAlive(Number(activeId.slice(1))), true);
    await assert.rejects(driver.sendTurn({ ...request, workspaceCwd: join(dir, 'different'), sessionId: ids[0], prompt: 'done' }), /workspace or sandbox/);
    const reopened = await driver.sendTurn({ ...request, sessionId: ids[0], prompt: 'done' });
    assert.notEqual((await reopened.completion).text, ids[0].slice(1));
    const activeRejected = assert.rejects(active.completion, /cancelled/);
    await driver.cancelTurn(activeId);
    await activeRejected;
    await driver.releaseSession(activeId);
    await waitExited(Number(activeId.slice(1)));

    await assert.rejects(driver.sendTurn({ ...request, sessionId: 'missing', prompt: 'done' }), /missing/);
    const failedPid = Number(await readFile(marker, 'utf8'));
    await waitExited(failedPid);
  } finally {
    await driver.close();
  }

  process.env.ACP_TEST_NO_RESUME = '1';
  const withoutResume = new AcpDriver('deepseek', 100);
  try {
    let first = '';
    for (let i = 0; i < 6; i++) {
      const id = await withoutResume.startSession(request);
      if (!i) first = id;
      const turn = await withoutResume.sendTurn({ ...request, sessionId: id, prompt: 'done' });
      await turn.completion;
    }
    assert.equal(isAlive(Number(first.slice(1))), true);
    await assert.rejects(withoutResume.sendTurn({ ...request, workspaceCwd: join(dir, 'different'), sessionId: first, prompt: 'done' }), /workspace or sandbox/);
    const reused = await withoutResume.sendTurn({ ...request, sessionId: first, prompt: 'done' });
    assert.equal((await reused.completion).text, first.slice(1));
    const stuck = await withoutResume.sendTurn({ ...request, sessionId: first, prompt: 'hold' });
    const stopped = assert.rejects(stuck.completion);
    await withoutResume.cancelTurn(first);
    await stopped;
    await waitExited(Number(first.slice(1)));
    await assert.rejects(withoutResume.sendTurn({ ...request, sessionId: first, prompt: 'retry' }), /does not advertise session resume/);
    await waitExited(Number(await readFile(marker, 'utf8')));
  } finally {
    await withoutResume.close();
    if (previous === undefined) delete process.env.WHITEBOARD_DSH_ENTRY; else process.env.WHITEBOARD_DSH_ENTRY = previous;
    if (previousMarker === undefined) delete process.env.ACP_TEST_PID_MARKER; else process.env.ACP_TEST_PID_MARKER = previousMarker;
    if (previousNoResume === undefined) delete process.env.ACP_TEST_NO_RESUME; else process.env.ACP_TEST_NO_RESUME = previousNoResume;
    await rm(dir, { recursive: true, force: true });
  }
});
