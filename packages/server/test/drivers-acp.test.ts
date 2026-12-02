import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import AcpDriver from '../src/drivers/acp-driver.js';

test('ACP keeps final output and permits only a bound safe workspace command', async () => {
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
    const expected = pending.params.prompt[0].text === 'safe' ? 'yes' : 'no';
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
    const mode = m.params.prompt[0].text;
    const command = mode === 'safe' || mode === 'outside' || mode === 'escalated' ? 'git status --short' : 'git status && echo bad';
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'intermediate'}}}});
    send({method:'session/update',params:{sessionId:m.params.sessionId,update:{sessionUpdate:'tool_call',toolCallId:'call-1',title:'pwsh',rawInput:{command,workdir:mode === 'outside' ? '..' : process.env.ACP_TEST_WORKDIR,...(mode === 'escalated' ? {sandbox_permissions:'require_escalated'} : {})}}}});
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
    const safe = await driver.sendTurn({ sessionId: 'persisted', workspaceCwd: dir, model: null, sandboxMode: 'workspace-write', prompt: 'safe' });
    assert.equal((await safe.completion).text, 'done');
    for (const prompt of ['outside', 'escalated', 'no-final']) {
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
