import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { BoardEngine } from '@whiteboard/engine';
import { MCP_TOOL_NAMES } from '@whiteboard/protocol';
import { createMcpServer } from '../src/mcp.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

function runStdioRoundtrip(engine: BoardEngine, participantKey: string) {
  const mcp = createMcpServer(engine, {
    env: {
      WHITEBOARD_PARTICIPANT_KEY: participantKey,
      WHITEBOARD_CALLER_CLIENT: 'claude',
      WHITEBOARD_CALLER_ROLE: 'tech-lead',
    },
  });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const attached = mcp.attachStdio(stdin, stdout);
  try {
    const sendRpc = (payload: Record<string, unknown>, chunkSplit = false) => {
      const bytes = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
      const t0 = performance.now();
      if (chunkSplit) {
        const start = bytes.indexOf('中文');
        assert.notEqual(start, -1);
        stdin.write(bytes.subarray(0, start + 1));
        stdin.write(bytes.subarray(start + 1));
      } else {
        stdin.write(bytes);
      }
      const elapsedMs = performance.now() - t0;
      const responseLine = stdout.read()?.toString('utf8');
      return {
        elapsedMs,
        response: responseLine
          ? (JSON.parse(responseLine) as {
              jsonrpc: string;
              id: unknown;
              result?: Record<string, unknown>;
              error?: { code: number; message: string };
            })
          : null,
      };
    };

    // 1) initialize
    const initRes = sendRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26', clientInfo: { name: 'test' } },
    });
    assert.ok(initRes.response?.result);
    assert.equal(initRes.response.result.protocolVersion, '2025-03-26');
    const instructions = String(initRes.response.result.instructions ?? '');
    assert.match(instructions, /on_wake/);
    assert.match(instructions, /pre_edit/);
    assert.match(instructions, /pre_verify/);
    assert.match(instructions, /pre_handoff/);
    assert.match(instructions, /board_ask_user/);

    // 2) notifications/initialized (must NOT emit response)
    const notifRes = sendRpc({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    assert.equal(notifRes.response, null);

    // 3) ping
    const pingRes = sendRpc({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(pingRes.response?.result, {});

    // 4) tools/list
    const listRes = sendRpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const tools = (listRes.response?.result?.tools ?? []) as Array<{
      name: string;
      annotations?: { readOnlyHint?: boolean };
    }>;
    assert.equal(tools.length, MCP_TOOL_NAMES.length);
    for (const expectedName of MCP_TOOL_NAMES) {
      assert.ok(
        tools.some((t) => t.name === expectedName),
        `Missing MCP tool: ${expectedName}`,
      );
    }
    const wfTool = tools.find((t) => t.name === 'board_list_workflows');
    const runsTool = tools.find((t) => t.name === 'board_list_runs');
    const askTool = tools.find((t) => t.name === 'board_ask_user') as
      | { inputSchema?: { properties?: { category?: { enum?: string[] } } } }
      | undefined;
    assert.equal(wfTool?.annotations?.readOnlyHint, true);
    assert.equal(runsTool?.annotations?.readOnlyHint, true);
    assert.deepEqual(askTool?.inputSchema?.properties?.category?.enum, ['ambiguity']);

    // Check both MCP response representations through the wire protocol.
    const callTool = (
      id: number,
      name: string,
      args: Record<string, unknown>,
      meta?: Record<string, unknown>,
      chunkSplit = false,
    ) => {
      const rpc = sendRpc(
        {
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name,
            arguments: args,
            ...(meta ? { _meta: meta } : {}),
          },
        },
        chunkSplit,
      );
      assert.ok(rpc.response?.result, `Tool ${name} returned no result`);
      assert.equal(rpc.response.result.isError, false, `Tool ${name} failed`);
      const content = rpc.response.result.content as Array<{ text: string }>;
      const data = JSON.parse(content[0].text) as Record<string, unknown>;
      assert.deepEqual(data, rpc.response.result.structuredContent);
      return { elapsedMs: rpc.elapsedMs, data };
    };

    const r1 = callTool(10, 'board_list_workflows', {});
    assert.ok(Array.isArray(r1.data.presets));

    const r2 = callTool(
      11,
      'board_start_run',
      {
        title: '中文 MCP 联调测试',
        requirement: '验证 8 个 <10ms 工具与幂等 call_id',
        preset_id: 'parallel-feature',
        bind_caller_as: 'tech-lead',
      },
      { call_id: participantKey + ':start' },
      true,
    );
    const run = r2.data.run as { runId: string; title: string };
    assert.equal(run.title, '中文 MCP 联调测试');

    // Replay same _meta.call_id -> idempotentReplay: true
    const r2Replay = callTool(
      12,
      'board_start_run',
      {
        title: '中文 MCP 联调测试',
        requirement: '验证 8 个 <10ms 工具与幂等 call_id',
        preset_id: 'parallel-feature',
        bind_caller_as: 'tech-lead',
      },
      { call_id: participantKey + ':start' },
    );
    assert.equal(r2Replay.data.idempotentReplay, true);

    const r3 = callTool(13, 'board_list_runs', { only_mine: true });
    assert.equal(r3.data.total, 1);

    const r4 = callTool(
      14,
      'board_post',
      {
        text: '@backend 请实现接口。示例 `@backend-2`：\n```ts\n// @reviewer @all\n```',
        summary: '接口已交接',
        kind: 'note',
        call_id: participantKey + ':post',
      },
    );
    assert.equal(r4.data.posted, true);
    const { seq: postSeq, summary, mentions } = r4.data.post as { seq: number; summary: string; mentions: string[] };
    assert.equal(summary, '接口已交接');
    assert.deepEqual(mentions, ['@backend']);

    const r5 = callTool(15, 'board_edit', {
      seq: postSeq,
      text: '@backend 请在阶段二实现核心接口（已修订）',
      summary: '接口范围已修订',
    });
    assert.equal(r5.data.ok, true);
    assert.equal((r5.data.post as { summary: string }).summary, '接口范围已修订');

    const r6 = callTool(16, 'board_retract', { seq: postSeq });
    assert.equal(r6.data.ok, true);

    const r7 = callTool(17, 'board_read', { since: 0 });
    assert.equal(r7.data.ok, true);

    const r8 = callTool(18, 'board_ask_user', {
      question: '是否开启严格幂等校验？',
      why_asking: '需要确认默认策略',
      options: [
        { id: 'yes', label: '开启', recommended: true },
        { id: 'no', label: '关闭' },
      ],
      call_id: participantKey + ':ask',
    });
    assert.equal(r8.data.ok, true);

    // D9: malformed trailing-garbage integer string "3x" must be rejected as invalid params
    const badIntRpc = sendRpc({
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: { name: 'board_edit', arguments: { seq: '3x', text: 'bad' } },
    });
    assert.equal(badIntRpc.response?.error?.code, -32602);

    return { listWorkflows: r1.elapsedMs, startRun: r2.elapsedMs, listRuns: r3.elapsedMs, post: r4.elapsedMs,
      edit: r5.elapsedMs, retract: r6.elapsedMs, read: r7.elapsedMs, askUser: r8.elapsedMs };
  } finally {
    attached.detach();
  }
}

test('MCP stdio handles multiple frames, CRLF and an unterminated final request', async t => {
  const engine = new BoardEngine({ dbPath: ':memory:', transport: null });
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const lines = createMcpServer(engine).attachStdio(stdin, stdout);
  t.after(() => { lines.detach(); engine.close(); });
  const ping = (id: number) => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' });
  const ended = new Promise<void>(resolve => stdin.once('end', resolve));
  stdin.end([ping(1), '', '{', ping(2)].join('\r\n'));
  await ended;
  const responses = stdout.read().toString('utf8').trim().split('\n').map((line: string) => JSON.parse(line));
  assert.deepEqual(responses, [
    { jsonrpc: '2.0', id: 1, result: {} },
    { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON' } },
    { jsonrpc: '2.0', id: 2, result: {} },
  ]);
});

test('MCP stdio roundtrip exercises all tools with chunked UTF-8 and <10ms latency', t => {
  const engine = new BoardEngine({ dbPath: ':memory:', autoSeedIfEmpty: false, transport: null });
  installLegacyPresets(engine);
  t.after(() => engine.close());
  runStdioRoundtrip(engine, 'claude:warmup');
  const cpuStart = process.threadCpuUsage(), wallStart = performance.now();
  // Another caller starts a new board on the warmed service. No measured write is a replay.
  const timings = runStdioRoundtrip(engine, 'claude:measured');
  const cpu = process.threadCpuUsage(cpuStart);
  t.diagnostic(`round: ${(performance.now() - wallStart).toFixed(1)}ms wall, ${((cpu.user + cpu.system) / 1000).toFixed(1)}ms thread CPU; tool ms: ${JSON.stringify(timings)}`);
  for (const [tool, ms] of Object.entries(timings)) {
    assert.ok(ms < 10, `${tool} took ${ms.toFixed(2)}ms (limit <10ms): ${JSON.stringify(timings)}`);
  }
});
