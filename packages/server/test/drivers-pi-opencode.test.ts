import assert from 'node:assert/strict';
import { link, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AcpDriver } from '../src/drivers/acp-driver.js';
import { PiDriver } from '../src/drivers/pi-driver.js';
import type { DriverProgressEvent } from '../src/drivers/types.js';

async function fixture(t: TestContext, variable: string, code: string) {
  const dir = await mkdtemp(join(os.tmpdir(), 'wb host test '));
  const file = join(dir, 'cli.mjs');
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of [[variable, file], ['WHITEBOARD_APP_DATA_DIR', dir]]) {
    prev.set(key, process.env[key]);
    process.env[key] = value;
  }
  t.after(async () => {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  });
  await writeFile(file, code);
  return dir;
}

const pi = String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const root = process.env.WHITEBOARD_APP_DATA_DIR;
const args = process.argv.slice(2);
const get = key => args[args.indexOf(key) + 1];
const flag = name => existsSync(join(root, name));
for (const arg of ['--no-approve','--no-extensions','--no-mcp','--no-skills','--no-context-files']) assert.ok(args.includes(arg));
assert.equal(get('--mode'), 'rpc');
assert.equal(existsSync(get('--extension')), true);
const model = { provider:'local', id:'test', input:['text','image'], name:'Test model', reasoning:true, contextWindow:4096 };
const send = obj => console.log(JSON.stringify(obj));
const input = createInterface({ input: process.stdin });
input.on('line', line => {
  const m = JSON.parse(line);
  const ok = data => send({ type:'response', id:m.id, command:m.type, success:true, data });
  if (m.type === 'get_commands') return ok({ commands:[{ name:'whiteboard-scope', source:'extension',
    sourceInfo:{ path:flag('foreign') ? join(root,'other.mjs') : get('--extension') } }] });
  if (m.type === 'get_state') return ok({ sessionId:flag('wrong') ? 'other' : get('--session-id'), model, thinkingLevel:'high' });
  if (m.type === 'get_available_models') return ok({ models:[model] });
  if (m.type === 'get_session_stats') return ok({ tokens:{ total:22 } });
  if (m.type === 'abort') {
    appendFileSync(join(root, 'aborted'), 'yes');
    send({ type:'agent_settled', aborted:true });
    return;
  }
  assert.equal(m.type, 'prompt');
  assert.equal(process.cwd(), root);
  const readOnly = process.env.WHITEBOARD_PI_ACCESS === 'read-only';
  assert.equal(get('--tools'), readOnly ? 'read,grep,find,ls' : 'read,grep,find,ls,write,edit');
  assert.equal(get('--model'), 'local/test');
  assert.equal(get('--thinking'), 'high');
  appendFileSync(join(root, 'calls'), JSON.stringify({ session:get('--session-id'), dir:get('--session-dir'), m }) + '\n');
  ok({ disposition:'started' });
  if (m.message === 'wait') return;
  send({ type:'message_end', message:{ role:'assistant', stopReason:'error', errorMessage:'try again' } });
  send({ type:'agent_end' });
  send({ type:'auto_retry_start' });
  send({ type:'message_update', assistantMessageEvent:{ type:'thinking_delta', delta:'核对' } });
  send({ type:'tool_execution_start', toolCallId:'r', toolName:'read', args:{path:'README.md'} });
  send({ type:'tool_execution_end', toolCallId:'r', isError:false });
  send({ type:'message_update', assistantMessageEvent:{ type:'text_delta', delta:'OK' } });
  send({ type:'message_end', message:{ role:'assistant', stopReason:'stop', content:[{ type:'text',text:'OK' }] } });
  send({ type:'agent_end' });
  send({ type:'agent_settled' });
});
`;

test('Pi RPC preserves the scoped session, waits for settlement after retry and reports steps, attachments and usage', async t => {
  const workspaceCwd = await fixture(t, 'WHITEBOARD_PI_ENTRY', pi);
  const driver = new PiDriver();
  try {
    const caps = await driver.detectCapabilities();
    assert.ok(caps.available, caps.availabilityReason);
    assert.equal(caps.defaultModel, 'local/test');
    assert.equal(caps.models[0].contextWindow, 4096);
    const base = { workspaceCwd, model: caps.defaultModel, sandboxMode: 'read-only', reasoningEffort: 'high' } as const;
    const sessionId = await driver.startSession(base);
    const events: DriverProgressEvent[] = [];
    const handle = await driver.sendTurn({ ...base, sessionId, prompt: 'first', onProgress: e => events.push(e),
      attachments: [{ kind: 'image', name: 'screen.png', path: 'image.png', data: 'YQ==', mimeType: 'image/png' }] });
    const completion = await handle.completion;
    assert.equal(completion.text, 'OK');
    assert.equal(completion.tokensTotal, 22);
    assert.equal(handle.appliedReasoningEffort, 'high');
    assert.deepEqual(events.map(e => e.type), ['thought', 'step_started', 'step_updated', 'composing']);
    for (const sandboxMode of ['read-only', 'workspace-write'] as const) {
      const turn = await driver.sendTurn({ ...base, sessionId: sandboxMode === 'read-only' ? sessionId : await driver.startSession({ ...base, sandboxMode }),
        sandboxMode, prompt: 'follow-up' });
      assert.equal((await turn.completion).text, 'OK');
    }
    const calls = (await readFile(join(workspaceCwd, 'calls'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    assert.deepEqual(calls.map(c => c.session).slice(0, 2), [sessionId, sessionId]);
    assert.equal(calls[0].dir, calls[1].dir);
    assert.notEqual(calls[2].dir, calls[1].dir);
    assert.equal(calls[0].m.images[0].data, 'YQ==');
    assert.match(calls[0].m.message, /screen\.png/);
  } finally { await driver.close(); }
});

test('Pi never sends a prompt to a foreign guard, model or session and aborts an active turn', async t => {
  const workspaceCwd = await fixture(t, 'WHITEBOARD_PI_ENTRY', pi);
  const driver = new PiDriver();
  try {
    const base = { workspaceCwd, model:'local/test', reasoningEffort:'high', sandboxMode:'read-only' } as const;
    const request = { ...base, sessionId: await driver.startSession(base), prompt:'wait' };
    for (const [flag, error] of [['foreign', /guard/], ['wrong', /different session/]] as const) {
      await writeFile(join(workspaceCwd, flag), '1');
      await assert.rejects(driver.sendTurn(request), error);
      await rm(join(workspaceCwd, flag));
    }
    await assert.rejects(driver.sendTurn({ ...request, model:'another/model' }), /different model/);
    await assert.rejects(readFile(join(workspaceCwd, 'calls')), { code:'ENOENT' });
    const turn = await driver.sendTurn(request);
    await assert.rejects(driver.sendTurn(request), /active turn/);
    await driver.cancelTurn(request.sessionId);
    await assert.rejects(turn.completion, /cancelled/);
    assert.equal(await readFile(join(workspaceCwd, 'aborted'), 'utf8'), 'yes');
  } finally { await driver.close(); }
});

const openCode = String.raw`
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
assert.deepEqual(process.argv.slice(2), ['acp']);
assert.equal(process.env.OPENCODE_DISABLE_PROJECT_CONFIG, 'true');
const { permissions, policies, agents, default_agent } = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
assert.equal(default_agent, 'build');
assert.deepEqual(agents.build.permissions, permissions);
const effect = name => permissions.find(p => p.action === name)?.effect;
for (const action of ['external_directory','shell','execute','subagent','automation_*','opencode_*']) assert.equal(effect(action), 'deny');
assert.ok(policies.some(p => p.action === 'mcp.use' && p.effect === 'deny'));
assert.equal(policies.some(p => p.action === 'tool.use' && p.resource === 'edit:*' && p.effect === 'deny'), effect('edit') === 'deny');
const send = msg => console.log(JSON.stringify({ jsonrpc:'2.0', ...msg }));
let sessionId = randomUUID(), pending;
const models = { id:'model', category:'model', currentValue:'mock/one', options:[{ value:'mock/one', name:'Test One' },{ value:'mock/two' }] };
createInterface({ input:process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  const ok = data => send({id,result:data});
  if (method === 'initialize') return ok({ protocolVersion:1, agentInfo:{version:'2.5.1'}, agentCapabilities:{sessionCapabilities:{close:{},resume:{}}} });
  if (method === 'session/close') return ok({});
  if (method === 'session/new' || method === 'session/resume') {
    assert.deepEqual(params.mcpServers, []);
    if (params.sessionId) sessionId = params.sessionId;
    return ok({ sessionId, configOptions:[models] });
  }
  if (method === 'session/set_config_option') {
    assert.equal(params.configId, 'model');
    if (params.value !== 'mock/ignored') models.currentValue = params.value;
    return ok({ configOptions:[models] });
  }
  if (method === 'session/prompt') {
    assert.equal(models.currentValue, 'mock/two');
    const path = params.prompt[0].text;
    pending = id;
    send({ id:0, method:'session/request_permission', params:{sessionId,
      toolCall:{toolCallId:'call', kind:'edit', name:path === 'other' ? 'opencode_worktree_remove' : 'write', rawInput:{path},
        locations:[{path:path === 'mismatch' ? '../outside' : path}]},
      options:[{kind:'allow_always',optionId:'always'},{kind:'allow_once',optionId:'once'},{kind:'reject_once',optionId:'no'}] }});
    return;
  }
  assert.equal(id, 0);
  const text = effect('edit') + '/' + result.outcome.optionId;
  send({method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text}}}});
  send({id:pending,result:{stopReason:'end_turn'}});
});
`;

test('OpenCode refuses to send board data when the ACP client cannot confirm its permission schema', async t => {
  const workspaceCwd = await fixture(t, 'WHITEBOARD_OPENCODE_BIN', openCode.replace("version:'2.5.1'", "version:'unknown'"));
  const driver = new AcpDriver('opencode');
  try {
    await assert.rejects(driver.startSession({ workspaceCwd, model:null, sandboxMode:'read-only' }), /OpenCode v2/);
  } finally { await driver.close(); }
});

test('OpenCode ACP scopes tool permissions to the actual edit target and confirms model selection', async t => {
  const workspaceCwd = await fixture(t, 'WHITEBOARD_OPENCODE_BIN', openCode);
  const driver = new AcpDriver('opencode');
  try {
    const caps = await driver.detectCapabilities();
    assert.ok(caps.available, caps.availabilityReason);
    assert.equal(caps.models[0].label, 'Test One');
    await link(join(workspaceCwd, 'cli.mjs'), join(workspaceCwd, 'hardlink'));
    await assert.rejects(driver.startSession({ workspaceCwd, model:'mock/ignored', sandboxMode:'read-only' }), /requested model/);
    for (const sandboxMode of ['read-only','workspace-write'] as const) {
      const base = { workspaceCwd, model:'mock/two', sandboxMode };
      const sessionId = await driver.startSession(base);
      const ask = async (prompt: string) => (await (await driver.sendTurn({ ...base, prompt, sessionId })).completion).text;
      assert.equal(await ask('src/file.ts'), sandboxMode === 'read-only' ? 'deny/no' : 'ask/once');
      for (const path of ['../outside', '.whiteboard/run-run_one.md', '.git/config', 'mismatch', 'other', 'hardlink']) {
        assert.equal(await ask(path), sandboxMode === 'read-only' ? 'deny/no' : 'ask/no', path);
      }
      await driver.releaseSession(sessionId);
      assert.equal(await ask('file.txt'), sandboxMode === 'read-only' ? 'deny/no' : 'ask/once');
    }
  } finally { await driver.close(); }
});
