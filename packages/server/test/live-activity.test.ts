import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BoardEngine } from '@whiteboard/engine';
import type { BootstrapResponse, LiveActivitySseEvent } from '@whiteboard/protocol';
import AcpDriver from '../src/drivers/acp-driver.js';
import ClaudeStreamDriver from '../src/drivers/claude-stream-driver.js';
import { CodexAppServerDriver } from '../src/drivers/codex-app-server.js';
import {
  COMPOSING_THOUGHT_LINE,
  LiveActivityHub,
  SPAWNING_THOUGHT_LINE,
  normalizeStepTarget,
  sanitizeThoughtLine,
} from '../src/drivers/live-activity.js';
import type { DriverProgressEvent } from '../src/drivers/types.js';
import { createHttpServer } from '../src/http.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

test('LiveActivityHub sanitizes thoughts, normalizes workspace paths, bounds 10 steps, and trailing-throttles', async () => {
  const events: LiveActivitySseEvent[] = [];
  const hub = new LiveActivityHub({ throttleMs: 25 });
  const unsub = hub.subscribe((ev) => events.push(ev));

  try {
    const workspace = process.platform === 'win32' ? 'E:\\whiteboard' : '/tmp/whiteboard';
    hub.beginTurn('run_1', 'backend', workspace);

    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'upsert');
    if (events[0].type === 'upsert') {
      assert.equal(events[0].activity.phase, 'spawning');
      assert.equal(events[0].activity.thoughtLine, SPAWNING_THOUGHT_LINE);
    }

    assert.equal(sanitizeThoughtLine('@backend @frontend'), '');
    assert.equal(
      sanitizeThoughtLine(
        '### 检查 **Sidebar**\n```ts\nconst token = "ack_1234567890abcdef";\n```\n正在对比 `packages/web/src/components/Sidebar.tsx` 与 SSE 帧格式 ack_deadbeef12345678\n```whiteboard-receipt\n{"action":"post"}\n```',
      ),
      '正在对比 packages/web/src/components/Sidebar.tsx 与 SSE 帧格式',
    );
    assert.equal(sanitizeThoughtLine('a'.repeat(160)).length, 120);

    const targetPath =
      process.platform === 'win32'
        ? 'e:\\whiteboard\\packages\\web\\src\\App.tsx'
        : '/tmp/whiteboard/packages/web/src/App.tsx';
    assert.equal(normalizeStepTarget('read', targetPath, workspace), 'packages/web/src/App.tsx');

    // Burst 12 steps: bounded to latest 10 while totalSteps stays 12
    hub.applyProgress('run_1', 'backend', {
      type: 'thought',
      text: '准备读取并修改目标组件',
    });
    for (let i = 1; i <= 12; i++) {
      hub.applyProgress('run_1', 'backend', {
        type: 'step_started',
        stepId: `s-${i}`,
        kind: i % 2 === 0 ? 'edit' : 'read',
        target: `${workspace}${path.sep}src${path.sep}file-${i}.ts`,
      });
      hub.applyProgress('run_1', 'backend', {
        type: 'step_updated',
        stepId: `s-${i}`,
        status: 'done',
      });
    }

    // Wait for trailing throttle
    await new Promise((r) => setTimeout(r, 60));

    const snap = hub.listSnapshot('run_1');
    assert.equal(snap.length, 1);
    assert.equal(snap[0].totalSteps, 12);
    assert.equal(snap[0].steps.length, 10);
    assert.equal(snap[0].steps[0].id, 's-3');
    assert.equal(snap[0].steps[9].id, 's-12');
    assert.equal(snap[0].steps[9].target, 'src/file-12.ts');
    assert.equal(snap[0].steps[9].status, 'done');
    // Burst coalesced into far fewer SSE events than raw calls
    assert.ok(events.length <= 4, `Expected coalesced events, got ${events.length}`);

    hub.applyProgress('run_1', 'backend', { type: 'composing' });
    await new Promise((r) => setTimeout(r, 60));
    const composingSnap = hub.listSnapshot('run_1')[0];
    assert.equal(composingSnap.phase, 'composing');
    assert.equal(composingSnap.thoughtLine, COMPOSING_THOUGHT_LINE);

    hub.clear('run_1', 'backend');
    assert.equal(hub.listSnapshot('run_1').length, 0);
    assert.deepEqual(events.at(-1), { type: 'clear', runId: 'run_1', roleId: 'backend' });
  } finally {
    unsub();
    hub.close();
  }
});

test('CodexAppServerDriver emits normalized DriverProgressEvent sequence', async () => {
  const root = path.join(os.tmpdir(), 'whiteboard-live-codex');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, 'mock-'));
  const script = path.join(dir, 'codex-mock.cjs');
  await writeFile(
    script,
    String.raw`
const readline = require('node:readline');
const send = v => process.stdout.write(JSON.stringify(v) + '\n');
const note = (method, params) => send({ method, params });
readline.createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === 'initialize') return send({ id, result: {} });
  if (method === 'model/list') return send({ id, result: { data: [{ model: 'gpt-test', displayName: 'Test', isDefault: true }], nextCursor: null } });
  if (method === 'windowsSandbox/readiness') return send({ id, result: { status: 'ready' } });
  if (method === 'config/read') return send({ id, result: { config: { mcp_servers: {} } } });
  if (method === 'thread/start') return send({ id, result: { thread: { id: 'th-1' }, model: 'gpt-test', sandbox: { type: 'readOnly' } } });
  if (method === 'turn/start') {
    const { threadId } = params;
    const turnId = 'turn-1';
    note('turn/started', { threadId, turn: { id: turnId } });
    note('item/started', { threadId, turnId, item: { id: 'r1', type: 'reasoning' } });
    note('item/reasoning/summaryTextDelta', { threadId, turnId, itemId: 'r1', delta: 'Inspecting ' });
    note('item/reasoning/summaryTextDelta', { threadId, turnId, itemId: 'r1', delta: 'Sidebar indicators' });
    note('item/started', { threadId, turnId, item: { id: 'cmd1', type: 'commandExecution', command: 'git status --short' } });
    note('item/completed', { threadId, turnId, item: { id: 'cmd1', type: 'commandExecution', command: 'git status --short', status: 'completed', exitCode: 0 } });
    note('item/started', { threadId, turnId, item: { id: 'fc1', type: 'fileChange', changes: [{ path: 'src/App.tsx' }] } });
    note('item/completed', { threadId, turnId, item: { id: 'fc1', type: 'fileChange', changes: [{ path: 'src/App.tsx' }], status: 'failed' } });
    note('item/started', { threadId, turnId, item: { id: 'c1', type: 'agentMessage', phase: 'commentary' } });
    note('item/agentMessage/delta', { threadId, turnId, itemId: 'c1', delta: 'Verified file state' });
    note('item/completed', { threadId, turnId, item: { id: 'c1', type: 'agentMessage', phase: 'commentary', text: 'Verified file state' } });
    note('item/agentMessage/delta', { threadId, turnId, itemId: 'f1', delta: 'Final brief' });
    note('item/completed', { threadId, turnId, item: { id: 'f1', type: 'agentMessage', phase: 'final_answer', text: 'Done!' } });
    note('turn/completed', { threadId, turnId, turn: { id: turnId, status: 'completed', items: [] } });
    return send({ id, result: { turn: { id: turnId } } });
  }
});
`,
  );

  const driver = new CodexAppServerDriver({ command: process.execPath, args: [script] });
  const progress: DriverProgressEvent[] = [];
  try {
    const cfg = { workspaceCwd: dir, model: 'gpt-test', sandboxMode: 'read-only' as const };
    const sessionId = await driver.startSession(cfg);
    const turn = await driver.sendTurn({
      ...cfg,
      sessionId,
      prompt: 'go',
      onProgress: (ev) => progress.push(ev),
    });
    const res = await turn.completion;
    assert.equal(res.text, 'Done!');

    assert.ok(progress.some((e) => e.type === 'thought' && e.text === 'Inspecting Sidebar indicators'));
    assert.ok(progress.some((e) => e.type === 'step_started' && e.stepId === 'cmd1' && e.kind === 'command' && e.target === 'git status --short'));
    assert.ok(progress.some((e) => e.type === 'step_updated' && e.stepId === 'cmd1' && e.status === 'done'));
    assert.ok(progress.some((e) => e.type === 'step_started' && e.stepId === 'fc1' && e.kind === 'edit' && e.target === 'src/App.tsx'));
    assert.ok(progress.some((e) => e.type === 'step_updated' && e.stepId === 'fc1' && e.status === 'error'));
    assert.ok(progress.some((e) => e.type === 'thought' && e.text === 'Verified file state'));
    assert.equal(progress.at(-1)?.type, 'composing');
  } finally {
    await driver.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('AcpDriver emits normalized thought, tool steps, permission error, and composing events', async () => {
  const root = path.join(os.tmpdir(), 'whiteboard-live-acp');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, 'mock-'));
  const entry = path.join(dir, 'fake-dsh.mjs');
  await writeFile(
    entry,
    `
import { createInterface } from 'node:readline';
let pending;
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line);
  if (m.id === 900) {
    send({ method: 'session/update', params: { sessionId: pending.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final summary' } } } });
    return send({ id: pending.id, result: { stopReason: 'end_turn' } });
  }
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 's1', configOptions: [{ id: 'model', category: 'model', currentValue: 'm1', options: [{ value: 'm1' }] }] } });
  if (m.method === 'session/prompt') {
    pending = m;
    send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Reading ' } } } });
    send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'config file' } } } });
    send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'read', rawInput: { file_path: 'src/index.ts' } } } });
    send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' } } });
    send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 't2', title: 'pwsh', rawInput: { command: 'git reset --hard HEAD' } } } });
    send({ id: 900, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 't2' }, options: [{ kind: 'reject_once', optionId: 'no' }] } });
  }
});
`,
  );

  const prev = process.env.WHITEBOARD_DSH_ENTRY;
  process.env.WHITEBOARD_DSH_ENTRY = entry;
  const driver = new AcpDriver('deepseek');
  const progress: DriverProgressEvent[] = [];
  try {
    const sessionId = await driver.startSession({ workspaceCwd: dir, model: null, sandboxMode: 'workspace-write' });
    const turn = await driver.sendTurn({
      sessionId,
      workspaceCwd: dir,
      model: null,
      sandboxMode: 'workspace-write',
      prompt: 'test',
      onProgress: (ev) => progress.push(ev),
    });
    assert.equal((await turn.completion).text, 'Final summary');
    assert.ok(progress.some((e) => e.type === 'thought' && e.text === 'Reading config file'));
    assert.ok(progress.some((e) => e.type === 'step_started' && e.stepId === 't1' && e.kind === 'read' && e.target === 'src/index.ts'));
    assert.ok(progress.some((e) => e.type === 'step_updated' && e.stepId === 't1' && e.status === 'done'));
    assert.ok(progress.some((e) => e.type === 'step_updated' && e.stepId === 't2' && e.status === 'error'));
    assert.equal(progress.at(-1)?.type, 'composing');
  } finally {
    await driver.close();
    if (prev === undefined) delete process.env.WHITEBOARD_DSH_ENTRY;
    else process.env.WHITEBOARD_DSH_ENTRY = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

test('ClaudeStreamDriver emits normalized progress for thinking, tool_use, tool_result, and text', async () => {
  const root = path.join(os.tmpdir(), 'whiteboard-live-claude');
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(path.join(root, 'mock-'));
  const fakeClaude = String.raw`
const args = process.argv.slice(1);
if (args.includes('--help')) {
  console.log('--input-format --output-format stream-json --session-id --resume --model --strict-mcp-config --safe-mode --tools --permission-mode <mode> (choices: "acceptEdits", "auto", "dontAsk") --permission-prompts --effort <level> (low, high)');
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', c => input += c);
  process.stdin.on('end', () => {
    console.log(JSON.stringify({ type: 'system', subtype: 'init' }));
    console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Checking Sidebar state' }, { type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'src/Sidebar.tsx' } }] } }));
    console.log(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-1', is_error: false }] } }));
    console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu-2', name: 'Bash', input: { command: 'pnpm test' } }] } }));
    console.log(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu-2', is_error: true }] } }));
    console.log(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'All checked' }] } }));
    console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'All checked' }));
  });
}
`;
  const driver = new ClaudeStreamDriver(process.execPath, ['-e', fakeClaude, '--']);
  const progress: DriverProgressEvent[] = [];
  try {
    const cfg = { workspaceCwd: dir, model: null, sandboxMode: 'workspace-write' as const };
    const sessionId = await driver.startSession(cfg);
    const turn = await driver.sendTurn({
      ...cfg,
      sessionId,
      prompt: 'check',
      onProgress: (ev) => progress.push(ev),
    });
    assert.equal((await turn.completion).text, 'All checked');
    assert.deepEqual(progress, [
      { type: 'thought', text: 'Checking Sidebar state' },
      { type: 'step_started', stepId: 'tu-1', kind: 'read', target: 'src/Sidebar.tsx' },
      { type: 'step_updated', stepId: 'tu-1', status: 'done' },
      { type: 'step_started', stepId: 'tu-2', kind: 'command', target: 'pnpm test' },
      { type: 'step_updated', stepId: 'tu-2', status: 'error' },
      { type: 'composing' },
    ]);
  } finally {
    await driver.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP /events streams named live_activity frames without id: or SQLite writes, and /api/bootstrap + bridge expose snapshots', async (t) => {
  const engine = new BoardEngine({ transport: null, offeredProjects: [] });
  installLegacyPresets(engine);
  const liveActivity = new LiveActivityHub({ throttleMs: 0 });
  const httpServer = createHttpServer(engine, {
    host: '127.0.0.1',
    port: 0,
    bridgeToken: 'bridge-secret',
    liveActivity,
  });
  const { url } = await httpServer.listen();

  const frames: Array<{ eventName: string | null; id: string | null; data: string }> = [];
  let req!: http.ClientRequest;

  t.after(async () => {
    req?.destroy();
    liveActivity.close();
    await httpServer.close();
    engine.close();
  });

  const run = engine.startRun({ title: 'SSE Live', requirement: 'Check SSE', presetId: 'quick-fix' }).run;
  const revBefore = engine.getLatestChangeRevision();

  await new Promise<void>((resolve, reject) => {
    req = http.get(`${url}/events?since=${revBefore}`, (res) => {
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf('\n\n');
        while (idx !== -1) {
          const raw = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const lines = raw.split(/\r?\n/);
          if (lines.some((l) => l.includes('connected'))) {
            resolve();
          }
          let eventName: string | null = null;
          let id: string | null = null;
          const dataLines: string[] = [];
          for (const line of lines) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            else if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
          }
          if (dataLines.length > 0) {
            frames.push({ eventName, id, data: dataLines.join('\n') });
          }
          idx = buf.indexOf('\n\n');
        }
      });
    });
    req.on('error', reject);
  });

  liveActivity.beginTurn(run.runId, 'backend', run.workspaceCwd);
  liveActivity.applyProgress(run.runId, 'backend', { type: 'thought', text: 'Analyzing API routes' });
  liveActivity.applyProgress(run.runId, 'backend', { type: 'step_started', stepId: 's1', kind: 'read', target: path.join(run.workspaceCwd, 'src', 'http.ts') });

  const waitUntil = Date.now() + 2000;
  while (frames.filter((f) => f.eventName === 'live_activity').length < 3 && Date.now() < waitUntil) {
    await new Promise((r) => setTimeout(r, 15));
  }

  const liveFrames = frames.filter((f) => f.eventName === 'live_activity');
  assert.ok(liveFrames.length >= 3);
  for (const frame of liveFrames) {
    assert.equal(frame.id, null, 'live_activity frame must NOT carry id: line');
  }
  const latestPayload = JSON.parse(liveFrames.at(-1)!.data) as LiveActivitySseEvent;
  assert.equal(latestPayload.type, 'upsert');
  if (latestPayload.type === 'upsert') {
    assert.equal(latestPayload.activity.runId, run.runId);
    assert.equal(latestPayload.activity.roleId, 'backend');
    assert.equal(latestPayload.activity.phase, 'tool');
    assert.equal(latestPayload.activity.steps[0].target, 'src/http.ts');
  }

  // Zero SQLite writes
  assert.equal(engine.getLatestChangeRevision(), revBefore);

  // /api/bootstrap includes liveActivities snapshot
  const bootRes = await fetch(`${url}/api/bootstrap?runId=${encodeURIComponent(run.runId)}`);
  const boot = (await bootRes.json()) as BootstrapResponse;
  assert.equal(boot.liveActivities?.length, 1);
  assert.equal(boot.liveActivities?.[0].roleId, 'backend');

  // bridge.ui scopes liveActivities to bound runId
  const otherRun = engine.startRun({ title: 'Other Run', requirement: 'Other', presetId: 'quick-fix' }).run;
  liveActivity.beginTurn(otherRun.runId, 'frontend', otherRun.workspaceCwd);
  const bridgeRes = await fetch(`${url}/api/bridge/ui/rpc`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Whiteboard-Bridge-Token': 'bridge-secret' },
    body: JSON.stringify({ runId: run.runId, action: 'changes', payload: { since: revBefore } }),
  });
  const bridgeJson = (await bridgeRes.json()) as { liveActivities?: Array<{ runId: string; roleId: string }> };
  assert.equal(bridgeJson.liveActivities?.length, 1);
  assert.equal(bridgeJson.liveActivities?.[0].runId, run.runId);

  liveActivity.clear(run.runId, 'backend');
  const clearDeadline = Date.now() + 2000;
  while (
    !frames.some((f) => f.eventName === 'live_activity' && JSON.parse(f.data).type === 'clear') &&
    Date.now() < clearDeadline
  ) {
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.ok(frames.some((f) => f.eventName === 'live_activity' && JSON.parse(f.data).type === 'clear'));
});
