import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(TEST_DIR, '..');
const EMBED_HTML_PATH = path.join(WEB_ROOT, 'dist-embed', 'whiteboard-embed.html');

function makeCanonicalBootstrapBody(overrides = {}) {
  const dispatcher = {
    needsDecision: [],
    runningAutonomously: [],
    completedToday: [],
    projectRollups: [],
    totals: {
      activeRuns: 1,
      waitingDecisions: 0,
      completedToday: 0,
      tokensTotal: 0,
      costMicrosUsd: 0,
    },
    updatedAtMs: 1700000000000,
  };
  return {
    revision: 5,
    boundRunId: 'run_abc123',
    workflows: [],
    roles: [],
    providers: [],
    offeredProjects: [],
    dispatcher,
    runs: [],
    activeRunDetail: null,
    projection: {
      summary: dispatcher,
      standingApprovals: [],
      quietSessionIds: [],
      globalRevision: 2,
    },
    standaloneSessions: [],
    serverInfo: {
      dbPath: 'E:/whiteboard/.whiteboard/test.sqlite',
      uptimeMs: 1200,
      globalRevision: 2,
      platform: 'win32',
      version: '0.1.1',
    },
    ...overrides,
  };
}

test('single-file whiteboard-embed.html is < 2 MiB with all CSS/JS/PNG assets inlined', () => {
  assert.equal(
    fs.existsSync(EMBED_HTML_PATH),
    true,
    'dist-embed/whiteboard-embed.html should exist',
  );
  const html = fs.readFileSync(EMBED_HTML_PATH, 'utf8');
  const bytes = Buffer.byteLength(html, 'utf8');

  assert.ok(bytes > 50_000, `Expected non-trivial bundle size, got ${bytes}`);
  assert.ok(
    bytes < 2 * 1024 * 1024,
    `Expected < 2 MiB (2097152 bytes), got ${bytes}`,
  );

  // Must contain inline style & inline module script
  assert.match(html, /<style>[\s\S]+<\/style>/i);
  assert.match(html, /<script type="module">[\s\S]+<\/script>/i);
  // Must contain inlined base64 PNG data URLs from agent-artwork.ts
  assert.match(html, /data:image\/png;base64,/);

  // Zero external script src, link href, or /assets/ references
  assert.equal(/<script\b[^>]*\bsrc=/i.test(html), false);
  assert.equal(/<link\b[^>]*\bhref=/i.test(html), false);
  assert.equal(/(?:src|href)=["'][^"']*\/assets\//i.test(html), false);
});

test('safeStorage degrades to memory without throwing when localStorage throws SecurityError', async () => {
  const originalWindow = globalThis.window;
  try {
    const fakeWindow = {};
    Object.defineProperty(fakeWindow, 'localStorage', {
      get() {
        const err = new Error('Access is denied for this document.');
        err.name = 'SecurityError';
        throw err;
      },
    });
    globalThis.window = fakeWindow;

    const { safeStorage } = await import('../src/api/safeStorage.ts');
    assert.equal(safeStorage.isPersistentAvailable(), false);
    assert.equal(safeStorage.getItem('wb_test_key'), null);
    safeStorage.setItem('wb_test_key', 'embed_ok');
    assert.equal(safeStorage.getItem('wb_test_key'), 'embed_ok');
    safeStorage.removeItem('wb_test_key');
    assert.equal(safeStorage.getItem('wb_test_key'), null);
  } finally {
    globalThis.window = originalWindow;
  }
});

test('getMemberModelLabel formats external member models honestly without provider fallback', async () => {
  const { getMemberModelLabel } = await import('../src/api/format.ts');
  const providers = [
    {
      client: 'antigravity',
      displayName: 'Antigravity',
      atStart: true,
      perMessage: true,
      defaultModel: 'gemini-default-should-not-appear',
      available: true,
      models: [],
    },
    {
      client: 'codex',
      displayName: 'Codex',
      atStart: true,
      perMessage: false,
      defaultModel: 'gpt-6.2-astra',
      available: true,
      models: [],
    },
  ];

  // Host mode keeps default provider fallback
  assert.equal(
    getMemberModelLabel(
      {
        effectiveClient: 'codex',
        effectiveModel: null,
        executionMode: 'host',
      },
      providers,
    ),
    '默认 · gpt-6.2-astra',
  );

  // External mode NEVER falls back to provider.defaultModel
  assert.equal(
    getMemberModelLabel(
      {
        effectiveClient: 'antigravity',
        effectiveModel: null,
        executionMode: 'external',
        modelSource: 'host_unreported',
      },
      providers,
    ),
    '当前会话模型（未上报）',
  );

  assert.equal(
    getMemberModelLabel(
      {
        effectiveClient: 'antigravity',
        effectiveModel: 'auto',
        executionMode: 'external',
        modelSource: 'host_auto',
      },
      providers,
    ),
    '自动（调用界面）',
  );

  assert.equal(
    getMemberModelLabel(
      {
        effectiveClient: 'antigravity',
        effectiveModel: 'gemini-4-carbon-high',
        executionMode: 'external',
        modelSource: 'host_transcript',
      },
      providers,
    ),
    'gemini-4-carbon-high（上轮记录）',
  );

  assert.equal(
    getMemberModelLabel(
      {
        effectiveClient: 'codex',
        effectiveModel: 'gpt-5.4',
        executionMode: 'external',
        modelSource: 'host_hook',
      },
      providers,
    ),
    'gpt-5.4',
  );
});

test('McpAppPostMessageTransport validates bootstrap contract, preserves multi-select selectedOptionIds, streams deltas, and handles teardown', async () => {
  const { McpAppPostMessageTransport } = await import('../src/api/transport.ts');

  const listeners = new Set();
  const sentToParent = [];
  const answerPayloads = [];
  const attachmentPayloads = [];
  let returnMalformedBootstrapOnce = false;
  let failChangesOnce = false;
  let changesCallSeq = 0;
  let classListSet = new Set(['dark']);

  const fakeParent = {
    postMessage(msg) {
      sentToParent.push(msg);
      if (msg.method === 'ui/initialize') {
        queueMicrotask(() => {
          dispatchFromParent({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2026-01-26',
              hostContext: { theme: 'light' },
            },
          });
        });
      } else if (msg.method === 'tools/call') {
        const { name, arguments: args } = msg.params;
        assert.equal(name, 'whiteboard_ui_request');
        queueMicrotask(() => {
          if (args.action === 'bootstrap') {
            const body = returnMalformedBootstrapOnce
              ? { workflows: [] }
              : makeCanonicalBootstrapBody();
            returnMalformedBootstrapOnce = false;
            dispatchFromParent({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [],
                structuredContent: {
                  status: 200,
                  body,
                },
              },
            });
          } else if (args.action === 'changes') {
            if (failChangesOnce) {
              failChangesOnce = false;
              dispatchFromParent({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  isError: true,
                  content: [{ type: 'text', text: 'transient bridge error' }],
                },
              });
              return;
            }
            const callIdx = changesCallSeq++;
            // Call 0 (#71 / #72): 500 changes from OTHER runs filtered down to 0 events for `run_abc123`,
            // while pre-filter cursor advanced `5 -> 505` with `hasMore: true`!
            if (callIdx === 0) {
              assert.equal(args.payload.since, 5);
              dispatchFromParent({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  content: [],
                  structuredContent: {
                    status: 200,
                    body: {
                      events: [],
                      latestRevision: 505,
                      hasMore: true,
                      resetRequired: false,
                    },
                  },
                },
              });
              return;
            }
            // Call 1 (#71 / #72): second catch-up page (`since: 505`) delivers historical events for `run_abc123`
            // and finishes catch-up (`hasMore: false`); Call 2+ are steady-state live polls (`hasMore: false`).
            const nextRev = 505 + callIdx;
            if (callIdx === 1) {
              assert.equal(args.payload.since, 505);
            }
            dispatchFromParent({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [],
                structuredContent: {
                  status: 200,
                  body: {
                    events: [
                      {
                        type: 'RunUpdated',
                        runId: 'run_abc123',
                        globalRevision: nextRev,
                        timestampMs: Date.now(),
                        run: { runId: 'run_abc123' },
                      },
                    ],
                    latestRevision: nextRev,
                    hasMore: false,
                    resetRequired: false,
                  },
                },
              },
            });
          } else if (args.action === 'answerCard') {
            answerPayloads.push(args.payload);
            const resolvedOptions = Array.isArray(args.payload.selectedOptionIds)
              ? args.payload.selectedOptionIds
              : args.payload.optionId
                ? [args.payload.optionId]
                : [];
            dispatchFromParent({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [],
                structuredContent: {
                  status: 200,
                  body: {
                    ok: true,
                    runId: args.payload.runId,
                    seq: args.payload.seq,
                    decisionId: `board:decision:${args.payload.runId}:${args.payload.seq}`,
                    resolution: {
                      decidedAtMs: Date.now(),
                      decidedBySurface: 'embed',
                      selectedOptionIds: resolvedOptions,
                      freeformText: args.payload.freeText,
                      replySeq: 9,
                    },
                    replyPost: { seq: 9 },
                    doorbellTargets: ['tech-lead'],
                  },
                },
              },
            });
          } else if (args.action === 'attachment') {
            attachmentPayloads.push(args.payload);
            dispatchFromParent({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [],
                structuredContent: {
                  status: 200,
                  body: {
                    attachmentId: args.payload.attachmentId,
                    filename:
                      args.payload.postSeq === 7 ? 'post7.png' : 'arch.png',
                    mimeType: 'image/png',
                    sizeBytes: 128,
                    kind: 'image',
                    dataUrl:
                      args.payload.postSeq === 7
                        ? 'data:image/png;base64,BBBB'
                        : 'data:image/png;base64,AAAA',
                  },
                },
              },
            });
          }
        });
      }
    },
  };

  const fakeWindow = {
    parent: fakeParent,
    innerWidth: 420,
    innerHeight: 680,
    document: {
      documentElement: {
        clientWidth: 420,
        dataset: {},
        style: { setProperty() {} },
        classList: {
          remove(...tokens) {
            tokens.forEach((t) => classListSet.delete(t));
          },
          add(...tokens) {
            tokens.forEach((t) => classListSet.add(t));
          },
        },
      },
    },
    addEventListener(type, fn) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') listeners.delete(fn);
    },
    setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 40)),
    clearTimeout: (id) => clearTimeout(id),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  function dispatchFromParent(data) {
    for (const fn of Array.from(listeners)) {
      fn({ source: fakeParent, data });
    }
  }

  let observedTheme = null;
  const transport = new McpAppPostMessageTransport(fakeWindow);
  transport.subscribeTheme((t) => {
    observedTheme = t;
  });

  await new Promise((r) => setTimeout(r, 20));

  assert.equal(observedTheme, 'light');
  assert.equal(classListSet.has('light'), true);
  assert.ok(sentToParent.some((m) => m.method === 'ui/initialize'));
  assert.ok(sentToParent.some((m) => m.method === 'ui/notifications/initialized'));
  assert.ok(sentToParent.some((m) => m.method === 'ui/notifications/size-changed'));

  // Respond to ping
  dispatchFromParent({ jsonrpc: '2.0', id: 77, method: 'ping' });
  assert.ok(sentToParent.some((m) => m.id === 77 && m.result));

  // Deliver tool-result with 64-hex token
  const panelToken = 'a'.repeat(64);
  dispatchFromParent({
    jsonrpc: '2.0',
    method: 'ui/notifications/tool-result',
    params: {
      _meta: {
        whiteboardPanel: {
          token: panelToken,
          runId: 'run_abc123',
          client: 'antigravity',
          sessionId: 'conv_1',
        },
      },
    },
  });

  assert.equal(transport.getBindingState().phase, 'bound');
  assert.equal(transport.getBindingState().panel?.runId, 'run_abc123');

  // Malformed bootstrap payload must fail explicitly instead of fabricating fallback data
  returnMalformedBootstrapOnce = true;
  await assert.rejects(
    () => transport.getBootstrap('run_abc123'),
    /Invalid bootstrap payload/,
  );

  const boot = await transport.getBootstrap('run_abc123');
  assert.equal(boot.revision, 5);
  assert.equal(boot.boundRunId, 'run_abc123');

  const receivedDeltas = [];
  const catchupTransitions = [];
  let activeCatchupFlag = false;
  failChangesOnce = true;
  const unsub = transport.subscribeDeltas({
    getSinceRevision: () => 5,
    onConnectionStateChange() {},
    onCatchupStateChange: (flag) => {
      activeCatchupFlag = flag;
      catchupTransitions.push(flag);
    },
    onDelta: (ev, meta) =>
      receivedDeltas.push({
        ev,
        meta,
        activeCatchupFlag,
      }),
    onReconnect() {},
  });

  const pollDeadline = Date.now() + 2500;
  while (receivedDeltas.length < 2 && Date.now() < pollDeadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
  unsub();
  assert.equal(receivedDeltas.length >= 2, true);
  assert.deepEqual(catchupTransitions.slice(0, 2), [true, false]);
  // Page 1 was filtered empty (`events: []`, `latestRevision: 505`, `hasMore: true`), so Page 2 (`revision: 506`)
  // MUST STILL carry `isReconnectCatchup = true` while `activeCatchupFlag` is still `true` (#71 / #72)!
  assert.equal(receivedDeltas[0].ev.type, 'RunUpdated');
  assert.equal(receivedDeltas[0].ev.revision, 506);
  assert.equal(receivedDeltas[0].ev.isReconnectCatchup, true);
  assert.equal(receivedDeltas[0].meta?.isReconnectCatchup, true);
  assert.equal(receivedDeltas[0].activeCatchupFlag, true);
  // Subsequent steady-state poll (Page 3, `revision: 507`) delivers live events with `isReconnectCatchup = false`
  assert.equal(receivedDeltas[1].ev.revision, 507);
  assert.equal(Boolean(receivedDeltas[1].ev.isReconnectCatchup), false);
  assert.equal(receivedDeltas[1].meta?.isReconnectCatchup, false);
  assert.equal(receivedDeltas[1].activeCatchupFlag, false);

  // Single-select decision includes both selectedOptionIds and legacy optionId
  const singleAns = await transport.answerDecision('run_abc123', 3, {
    selectedOptionIds: ['opt_1'],
    freeformText: 'LGTM',
    surface: 'embed',
  });
  assert.equal(singleAns.ok, true);
  assert.deepEqual(answerPayloads[0].selectedOptionIds, ['opt_1']);
  assert.equal(answerPayloads[0].optionId, 'opt_1');

  // Multi-select decision (#27 P0-3) transmits full selectedOptionIds array without dropping choices
  const multiAns = await transport.answerDecision('run_abc123', 4, {
    selectedOptionIds: ['opt_antigravity', 'opt_codex'],
    freeformText: 'Both hosts',
    surface: 'embed',
  });
  assert.equal(multiAns.ok, true);
  assert.deepEqual(answerPayloads[1].selectedOptionIds, [
    'opt_antigravity',
    'opt_codex',
  ]);
  assert.deepEqual(multiAns.resolution.selectedOptionIds, [
    'opt_antigravity',
    'opt_codex',
  ]);

  const att = await transport.fetchAttachment('run_abc123', 'att_1');
  assert.equal(att.kind, 'image');
  assert.equal(att.dataUrl, 'data:image/png;base64,AAAA');
  assert.equal('postSeq' in attachmentPayloads[0], false);

  // Disambiguates duplicate attachment IDs within the same run via postSeq (#59 P2 / #62)
  const attPost7 = await transport.fetchAttachment(
    'run_abc123',
    'att_1',
    undefined,
    7,
  );
  assert.equal(attPost7.filename, 'post7.png');
  assert.equal(attPost7.dataUrl, 'data:image/png;base64,BBBB');
  assert.equal(attachmentPayloads[1].postSeq, 7);

  // Teardown
  dispatchFromParent({
    jsonrpc: '2.0',
    id: 88,
    method: 'ui/resource-teardown',
    params: {},
  });
  assert.equal(transport.getBindingState().phase, 'teardown');
  assert.ok(sentToParent.some((m) => m.id === 88 && m.result));
  transport.dispose();
});

test('Hive clusters multi-wave backend clones into one Backend cell while preserving per-task progress and zero hex overflow (#23)', async () => {
  const {
    AXIAL_RING_OFFSETS,
    axialToPixel,
    buildHiveEdgePath,
    clusterHiveThreadGroups,
    generateAxialRingOffsets,
    HEX_R,
    HEX_SAFE_BOX,
    isPointInsideFlatHex,
    resolveHiveCellDensity,
  } = await import('../src/components/swarm/hiveCluster.ts');

  const members = [
    { roleId: 'tech-lead', templateRoleId: null },
    { roleId: 'investigator', templateRoleId: null },
    { roleId: 'fact-checker', templateRoleId: null },
    { roleId: 'architect', templateRoleId: null },
    { roleId: 'backend-1', templateRoleId: 'backend' },
    { roleId: 'backend-2', templateRoleId: 'backend' },
    { roleId: 'frontend', templateRoleId: null },
    { roleId: 'reviewer', templateRoleId: null },
    { roleId: 'qa', templateRoleId: null },
  ];

  // Reproduce the exact 8 swarmPlan.groups from run_f5f6a1efe9e0 (#23 screenshot)
  const threads = [
    {
      id: 'g-inv',
      title: 'Fons 参考架构与主流客户端插件/技能机制取证',
      summary: '',
      status: 'done',
      ownerRoleIds: ['investigator'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-fc',
      title: '宿主能力与架构方案反例审查',
      summary: '',
      status: 'done',
      ownerRoleIds: ['fact-checker'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-arch',
      title: 'Whiteboard 外部模式与嵌入看板契约设计',
      summary: '',
      status: 'done',
      ownerRoleIds: ['architect'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-be-4a-proto',
      title: 'Wave 4A: Protocol 扩展与 Engine 外部成员状态演进',
      summary: '',
      status: 'done',
      ownerRoleIds: ['backend-1'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-be-4a-plug',
      title: 'Wave 4A: 统一 MCP/UI 插件资产、桌面侧车复用与 ROADMAP',
      summary: '',
      status: 'done',
      ownerRoleIds: ['backend-2'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-be-4b-srv',
      title: 'Wave 4B: Server 双通道本机 Bridge、实例发现与一键安装器',
      summary: '',
      status: 'in_progress',
      ownerRoleIds: ['backend-1'],
      doneCount: 0,
      totalCount: 1,
    },
    {
      id: 'g-fe-4b',
      title: 'Wave 4B: 单文件内嵌看板 UI、MCP App 桥接与设置安装面板',
      summary: '',
      status: 'done',
      ownerRoleIds: ['frontend'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-rev-qa',
      title: '代码架构审查、全量单测与安装链路验收',
      summary: '',
      status: 'in_progress',
      ownerRoleIds: ['reviewer', 'qa'],
      doneCount: 1,
      totalCount: 2,
    },
  ];

  const clusters = clusterHiveThreadGroups(threads, [], members);

  // 8 groups (with 3 backend waves) merge into 6 clean 1st-ring domain cells
  assert.equal(clusters.length, 6);

  const backendCell = clusters.find((c) => c.familyKey === 'backend');
  assert.ok(backendCell, 'Expected unified backend Hive cell');
  assert.equal(backendCell.cellTitle, '后端');
  assert.equal(backendCell.subGroups.length, 3);
  assert.equal(backendCell.doneCount, 2);
  assert.equal(backendCell.totalCount, 3);
  assert.equal(backendCell.subtitle, '2/3 项');
  assert.equal(backendCell.status, 'in_progress');
  // Deduplicates @backend-1 across Wave 4A & Wave 4B while keeping @backend-2
  assert.deepEqual(backendCell.ownerRoleIds, ['backend-1', 'backend-2']);

  // Distinct custom roles ending in -1 / -2 with templateRoleId=null must NOT merge by suffix guessing (#32)
  const nonCloneClusters = clusterHiveThreadGroups(
    [
      {
        id: 'c1',
        title: 'Custom Role 1',
        summary: '',
        status: 'in_progress',
        ownerRoleIds: ['ops-1'],
        doneCount: 0,
        totalCount: 1,
      },
      {
        id: 'c2',
        title: 'Custom Role 2',
        summary: '',
        status: 'in_progress',
        ownerRoleIds: ['ops-2'],
        doneCount: 0,
        totalCount: 1,
      },
    ],
    [],
    [
      { roleId: 'ops-1', templateRoleId: null },
      { roleId: 'ops-2', templateRoleId: null },
    ],
  );
  assert.equal(nonCloneClusters.length, 2);

  // Multi-owner single task counts tasks (0/1 项), NOT member count (0/2),
  // so outer cell task totals sum identically to threads.length (8) (#32)
  const reviewQaCell = clusters.find((c) => c.familyKey === 'qa+reviewer');
  assert.ok(reviewQaCell);
  assert.equal(reviewQaCell.doneCount, 0);
  assert.equal(reviewQaCell.totalCount, 1);
  assert.equal(reviewQaCell.subtitle, '0/1 项');
  assert.equal(
    clusters.reduce((acc, c) => acc + c.totalCount, 0),
    threads.length,
  );

  // Single-group cell strips noisy "Wave 4B: " prefix for inside-cell headline
  const frontendCell = clusters.find((c) => c.familyKey === 'frontend');
  assert.ok(frontendCell);
  assert.equal(
    frontendCell.cellTitle,
    '单文件内嵌看板 UI、MCP App 桥接与设置安装面板',
  );

  // All 6 outer cells sit in 1st ring (3 columns wide: q in [-1, 1])
  const placedCoords = clusters.map((_, idx) => AXIAL_RING_OFFSETS[idx]);
  assert.ok(placedCoords.every(([q]) => Math.abs(q) <= 1));

  // Procedural ring expansion supports > 20 clusters with zero dropped groups or duplicate slots (#32)
  const ring24 = generateAxialRingOffsets(24);
  assert.equal(ring24.length, 24);
  assert.equal(
    new Set(ring24.map(([q, r]) => `${q},${r}`)).size,
    24,
  );
  assert.equal(ring24.some(([q, r]) => q === 0 && r === 0), false);

  // Adaptive cell density tiers
  assert.equal(resolveHiveCellDensity(68), 'full');
  assert.equal(resolveHiveCellDensity(42), 'compact');
  assert.equal(resolveHiveCellDensity(30), 'minimal');

  // Verify inscribed safe box corners stay >= 11 SVG units inside all 6 hex borders
  // (invariant across any sidebar width because HTML overlay scales by stageWidthPx / vbW)
  const halfTopW = HEX_SAFE_BOX.maxTopWidth / 2;
  const halfBotW = HEX_SAFE_BOX.maxBottomWidth / 2;
  const halfStackH = HEX_SAFE_BOX.maxStackHeight / 2;
  for (const [dx, dy] of [
    [-halfTopW, -halfStackH],
    [halfTopW, -halfStackH],
    [-halfBotW, halfStackH],
    [halfBotW, halfStackH],
  ]) {
    assert.equal(
      isPointInsideFlatHex(dx, dy, HEX_R, 11),
      true,
      `Corner (${dx}, ${dy}) must stay >= 11 units inside flat-top hexagon`,
    );
  }

  // Verify inter-cell edge endpoints never penetrate inside source/target hexagons
  // and detour around blocking intermediate cells (or mark occluded when boxed in)
  const center = { id: 'coord', cx: 0, cy: 0 };
  const ulPos = axialToPixel(-1, 0);
  const lrPos = axialToPixel(1, 0);
  const upperLeft = { id: 'ul', cx: ulPos.x, cy: ulPos.y };
  const lowerRight = { id: 'lr', cx: lrPos.x, cy: lrPos.y };

  const directEdge = buildHiveEdgePath(center, upperLeft, [
    center,
    upperLeft,
    lowerRight,
  ]);
  assert.equal(directEdge.curved, false);
  assert.equal(directEdge.occluded, false);
  assert.equal(isPointInsideFlatHex(directEdge.x1, directEdge.y1, HEX_R, 0), false);
  assert.equal(
    isPointInsideFlatHex(
      directEdge.x2 - upperLeft.cx,
      directEdge.y2 - upperLeft.cy,
      HEX_R,
      0,
    ),
    false,
  );

  // Cross-center edge with open sides curves cleanly around center without colliding
  const crossEdge = buildHiveEdgePath(upperLeft, lowerRight, [
    center,
    upperLeft,
    lowerRight,
  ]);
  assert.equal(crossEdge.curved, true);
  assert.equal(crossEdge.occluded, false);

  // Completely boxed-in cross-ring pair marks occluded=true rather than slicing through neighbor cells
  const fullRingObstacles = [
    center,
    ...AXIAL_RING_OFFSETS.slice(0, 6).map(([q, r], i) => {
      const p = axialToPixel(q, r);
      return { id: `r1-${i}`, cx: p.x, cy: p.y };
    }),
  ];
  const boxedEdge = buildHiveEdgePath(
    fullRingObstacles[1], // [-1, 0]
    fullRingObstacles[5], // [1, 0]
    fullRingObstacles,
  );
  // Boxed-in cross-hive pair has no non-crossing quadratic path -> occluded=true (omitted cleanly!)
  assert.equal(boxedEdge.occluded, true);
});

test('Directional graph motion tracker deduplicates flights vs posts, handles 1-to-many batches, burst catch-up, replay, and reducedMotion (#39 / #42)', async () => {
  const {
    createGraphMotionTracker,
    resolvePostDirectedTargets,
    stepLiveGraphDeliveries,
    stepReplaySeqTrigger,
  } = await import('../src/components/swarm/hiveCluster.ts');

  const validRoles = new Set([
    'tech-lead',
    'backend-1',
    'backend-2',
    'frontend',
    'reviewer',
  ]);

  const initialPosts = [
    { seq: 1, authorRole: 'user', mentions: [], replyToSeq: null },
    {
      seq: 2,
      authorRole: 'tech-lead',
      mentions: ['@backend-1'],
      replyToSeq: null,
    },
  ];
  const cachedFlights = [
    {
      flightId: 'fl_old_2',
      runId: 'run_1',
      fromPostSeq: 2,
      fromRoleId: 'tech-lead',
      toRoleId: 'backend-1',
    },
  ];
  const authorBySeq = new Map([
    [1, 'user'],
    [2, 'tech-lead'],
  ]);

  const tracker = createGraphMotionTracker();

  // 1. Mount / tab open must NOT replay existing posts or cached 2.5s flights
  const onMount = stepLiveGraphDeliveries(tracker, {
    runId: 'run_1',
    posts: initialPosts,
    flightEvents: cachedFlights,
    validGraphRoles: validRoles,
    authorBySeq,
    reducedMotion: false,
  });
  assert.equal(onMount.length, 0);

  // 2. Live 1-to-3 FlightTriggered batch (plus an invalid user->tech-lead flight & duplicate flightId)
  const batchFlights = [
    ...cachedFlights,
    {
      flightId: 'fl_3_be1',
      runId: 'run_1',
      fromPostSeq: 3,
      fromRoleId: 'tech-lead',
      toRoleId: 'backend-1',
    },
    {
      flightId: 'fl_3_be2',
      runId: 'run_1',
      fromPostSeq: 3,
      fromRoleId: 'tech-lead',
      toRoleId: 'backend-2',
    },
    {
      flightId: 'fl_3_fe',
      runId: 'run_1',
      fromPostSeq: 3,
      fromRoleId: 'tech-lead',
      toRoleId: 'frontend',
    },
    {
      flightId: 'fl_3_fe', // duplicate flightId
      runId: 'run_1',
      fromPostSeq: 3,
      fromRoleId: 'tech-lead',
      toRoleId: 'frontend',
    },
    {
      flightId: 'fl_user_ignored',
      runId: 'run_1',
      fromPostSeq: 3,
      fromRoleId: 'user',
      toRoleId: 'tech-lead',
    },
  ];

  const fromFlights = stepLiveGraphDeliveries(tracker, {
    runId: 'run_1',
    posts: initialPosts,
    flightEvents: batchFlights,
    validGraphRoles: validRoles,
    authorBySeq,
    reducedMotion: false,
  });
  // All 3 valid recipients fire (NOT sliced to last 2!)
  assert.deepEqual(
    fromFlights.map((d) => `${d.fromRoleId}->${d.toRoleId}`),
    [
      'tech-lead->backend-1',
      'tech-lead->backend-2',
      'tech-lead->frontend',
    ],
  );

  // 3. When post #3 arrives shortly after in `posts`, zero duplicate animations fire
  const postsWith3 = [
    ...initialPosts,
    {
      seq: 3,
      authorRole: 'tech-lead',
      mentions: ['@backend-1', '@backend-2', '@frontend'],
      replyToSeq: null,
    },
  ];
  authorBySeq.set(3, 'tech-lead');

  const afterPost3 = stepLiveGraphDeliveries(tracker, {
    runId: 'run_1',
    posts: postsWith3,
    flightEvents: batchFlights,
    validGraphRoles: validRoles,
    authorBySeq,
    reducedMotion: false,
  });
  assert.equal(afterPost3.length, 0);

  // 4. Non-flight post (e.g. replyToSeq without explicit @mention, or edit redelivery) animates from post
  const postsWith4 = [
    ...postsWith3,
    {
      seq: 4,
      authorRole: 'frontend',
      mentions: [],
      replyToSeq: 3, // replies to tech-lead
    },
  ];
  authorBySeq.set(4, 'frontend');
  assert.deepEqual(
    resolvePostDirectedTargets(postsWith4[3], validRoles, authorBySeq),
    ['tech-lead'],
  );

  const fromReplyPost = stepLiveGraphDeliveries(tracker, {
    runId: 'run_1',
    posts: postsWith4,
    flightEvents: batchFlights,
    validGraphRoles: validRoles,
    authorBySeq,
    reducedMotion: false,
  });
  assert.deepEqual(
    fromReplyPost.map((d) => `${d.fromRoleId}->${d.toRoleId}`),
    ['frontend->tech-lead'],
  );

  // Matches engine timeliness.ts:364 — ONLY a valid enrolled role mention (or at-all)
  // overrides replyToSeq; @user / @self / @unknown still route to replyToSeq author (#47 P1-1)
  assert.deepEqual(
    resolvePostDirectedTargets(
      { seq: 5, authorRole: 'tech-lead', mentions: ['@user'], replyToSeq: 4 },
      validRoles,
      authorBySeq,
    ),
    ['frontend'],
  );
  assert.deepEqual(
    resolvePostDirectedTargets(
      {
        seq: 5,
        authorRole: 'tech-lead',
        mentions: ['@reviewer'],
        replyToSeq: 4,
      },
      validRoles,
      authorBySeq,
    ),
    ['reviewer'],
  );

  // 5. Reconnect burst (> 3 new posts at once) skips backlog and animates only newest post
  const burstPosts = [
    ...postsWith4,
    { seq: 5, authorRole: 'backend-1', mentions: ['@tech-lead'], replyToSeq: null },
    { seq: 6, authorRole: 'backend-2', mentions: ['@tech-lead'], replyToSeq: null },
    { seq: 7, authorRole: 'tech-lead', mentions: ['@reviewer'], replyToSeq: null },
    { seq: 8, authorRole: 'reviewer', mentions: ['@tech-lead'], replyToSeq: null },
  ];
  const fromBurst = stepLiveGraphDeliveries(tracker, {
    runId: 'run_1',
    posts: burstPosts,
    flightEvents: [],
    validGraphRoles: validRoles,
    authorBySeq,
    reducedMotion: false,
  });
  assert.deepEqual(
    fromBurst.map((d) => `${d.seq}:${d.fromRoleId}->${d.toRoleId}`),
    ['8:reviewer->tech-lead'],
  );

  // 6. Reduced motion suppresses both live deliveries and replay dot triggers
  const suppressedLive = stepLiveGraphDeliveries(tracker, {
    runId: 'run_1',
    posts: [
      ...burstPosts,
      { seq: 9, authorRole: 'tech-lead', mentions: ['@frontend'], replyToSeq: null },
    ],
    flightEvents: [],
    validGraphRoles: validRoles,
    authorBySeq,
    reducedMotion: true,
  });
  assert.equal(suppressedLive.length, 0);
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 4, false, true), false);

  // 7. Timeline replay fires once per selected seq, stays quiet on re-renders, and replays after stepping away & back
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 3, false, false), true);
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 3, false, false), false);
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 4, false, false), true);
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 3, false, false), true);
});

test('Regression #47: protocol at-all broadcast, reconnect catch-up (#9 -> #4) vs fresh delayed doorbell, and stable Hive edge identity', async () => {
  const { extractMentions } = await import('@whiteboard/protocol');
  const {
    createGraphMotionTracker,
    makeStableHiveEdgeIdentity,
    resolvePostDirectedTargets,
    stepLiveGraphDeliveries,
  } = await import('../src/components/swarm/hiveCluster.ts');

  const validRoles = new Set([
    'tech-lead',
    'backend-1',
    'backend-2',
    'frontend',
    'reviewer',
  ]);
  const authorBySeq = new Map([
    [1, 'user'],
    [3, 'tech-lead'],
  ]);

  // 1. Protocol extractMentions('@all') produces 'at-all' -> must expand to all enrolled roles except author (#47 P1-1)
  const parsedBroadcast = extractMentions('全体注意 @all 进入最终联调');
  assert.deepEqual(parsedBroadcast, ['at-all']);
  assert.deepEqual(
    resolvePostDirectedTargets(
      {
        seq: 10,
        authorRole: 'tech-lead',
        mentions: parsedBroadcast,
        replyToSeq: null,
      },
      validRoles,
      authorBySeq,
    ),
    ['backend-1', 'backend-2', 'frontend', 'reviewer'],
  );

  // Self-mention and unknown @mention do NOT override replyToSeq, whereas valid @reviewer DOES (#47 P1-1)
  assert.deepEqual(
    resolvePostDirectedTargets(
      {
        seq: 11,
        authorRole: 'frontend',
        mentions: ['@frontend', '@nonexistent-role'],
        replyToSeq: 3,
      },
      validRoles,
      authorBySeq,
    ),
    ['tech-lead'],
  );

  // 2. Reconnect / history catch-up filtering (#47 P1-2):
  // Initialized seeing up to #9 at t=20_000ms -> later receiving unseen #4 flight (both dated & undated) must NOT animate
  const tracker = createGraphMotionTracker();
  const postsUpTo9 = Array.from({ length: 9 }, (_, i) => ({
    seq: i + 1,
    authorRole: i === 0 ? 'user' : 'tech-lead',
    mentions: i === 0 ? [] : ['@frontend'],
    replyToSeq: null,
    createdAtMs: 10_000 + i * 1_000, // #9 at 18_000ms
  }));
  const map9 = new Map(postsUpTo9.map((p) => [p.seq, p.authorRole]));

  assert.equal(
    stepLiveGraphDeliveries(tracker, {
      runId: 'run_r',
      posts: postsUpTo9,
      flightEvents: [],
      validGraphRoles: validRoles,
      authorBySeq: map9,
      reducedMotion: false,
      nowMs: 20_000,
    }).length,
    0,
  );

  // 2a. Historical catch-up flight for #4 (both with old timestampMs and without timestampMs) -> 0 animations
  const stale4Deliveries = stepLiveGraphDeliveries(tracker, {
    runId: 'run_r',
    posts: postsUpTo9,
    flightEvents: [
      {
        flightId: 'fl_hist_4_dated',
        runId: 'run_r',
        fromPostSeq: 4,
        fromRoleId: 'tech-lead',
        toRoleId: 'backend-1',
        timestampMs: 13_500,
      },
      {
        flightId: 'fl_hist_4_undated',
        runId: 'run_r',
        fromPostSeq: 4,
        fromRoleId: 'tech-lead',
        toRoleId: 'backend-2',
      },
    ],
    validGraphRoles: validRoles,
    authorBySeq: map9,
    reducedMotion: false,
    nowMs: 20_500,
  });
  assert.equal(stale4Deliveries.length, 0);

  // 2b. Genuinely fresh delayed doorbell for #8 (e.g. target just became idle at t=21_200ms >= liveSinceMs) MUST animate!
  const freshDelayed8 = stepLiveGraphDeliveries(tracker, {
    runId: 'run_r',
    posts: postsUpTo9,
    flightEvents: [
      {
        flightId: 'fl_fresh_delayed_8',
        runId: 'run_r',
        fromPostSeq: 8,
        fromRoleId: 'tech-lead',
        toRoleId: 'reviewer',
        timestampMs: 21_150,
      },
    ],
    validGraphRoles: validRoles,
    authorBySeq: map9,
    reducedMotion: false,
    nowMs: 21_200,
  });
  assert.deepEqual(
    freshDelayed8.map((d) => `${d.seq}:${d.fromRoleId}->${d.toRoleId}`),
    ['8:tech-lead->reviewer'],
  );

  // 2b-online-delayed: Continuously online flight delivered 1.9s after creation MUST animate (#61 / #63),
  // whereas an event flagged with `isReconnectCatchup: true` MUST stay silent even if only 20ms old!
  const catchupVsOnlineDelayed = stepLiveGraphDeliveries(tracker, {
    runId: 'run_r',
    posts: postsUpTo9,
    flightEvents: [
      {
        flightId: 'fl_catchup_flagged_4',
        runId: 'run_r',
        fromPostSeq: 4,
        fromRoleId: 'tech-lead',
        toRoleId: 'backend-1',
        timestampMs: 23_180,
        isReconnectCatchup: true,
      },
      {
        flightId: 'fl_online_delayed_1900ms',
        runId: 'run_r',
        fromPostSeq: 6,
        fromRoleId: 'tech-lead',
        toRoleId: 'backend-1',
        timestampMs: 21_300,
      },
    ],
    validGraphRoles: validRoles,
    authorBySeq: map9,
    reducedMotion: false,
    nowMs: 23_200, // 1.9s after fl_online_delayed_1900ms was created while continuously online
  });
  assert.deepEqual(
    catchupVsOnlineDelayed.map((d) => `${d.seq}:${d.fromRoleId}->${d.toRoleId}`),
    ['6:tech-lead->backend-1'],
  );

  // Ultra-short 250ms disconnect via explicit isReconnecting transition: offline flight stays silent,
  // while a post-reconnect fresh flight 50ms later DOES animate (#57 / #58)
  stepLiveGraphDeliveries(tracker, {
    runId: 'run_r',
    posts: postsUpTo9,
    flightEvents: [],
    validGraphRoles: validRoles,
    authorBySeq: map9,
    reducedMotion: false,
    isReconnecting: true,
    nowMs: 24_000,
  });
  const ultraShortCatchup = stepLiveGraphDeliveries(tracker, {
    runId: 'run_r',
    posts: postsUpTo9,
    flightEvents: [
      {
        flightId: 'fl_during_250ms_disconnect',
        runId: 'run_r',
        fromPostSeq: 4,
        fromRoleId: 'tech-lead',
        toRoleId: 'backend-2',
        timestampMs: 24_100, // created while disconnected
      },
      {
        flightId: 'fl_post_reconnect_fresh',
        runId: 'run_r',
        fromPostSeq: 7,
        fromRoleId: 'tech-lead',
        toRoleId: 'frontend',
        timestampMs: 24_280, // created live right after reconnect at 24_250
      },
    ],
    validGraphRoles: validRoles,
    authorBySeq: map9,
    reducedMotion: false,
    isReconnecting: false,
    nowMs: 24_250,
  });
  assert.deepEqual(
    ultraShortCatchup.map((d) => `${d.seq}:${d.fromRoleId}->${d.toRoleId}`),
    ['7:tech-lead->frontend'],
  );

  // 2c. Reconnect catch-up of 2 old posts (#10, #11 created 12s ago while offline) -> 0 stale animations
  const staleReconnectPosts = [
    ...postsUpTo9,
    {
      seq: 10,
      authorRole: 'backend-1',
      mentions: ['@tech-lead'],
      replyToSeq: null,
      createdAtMs: 22_000,
    },
    {
      seq: 11,
      authorRole: 'backend-2',
      mentions: ['@tech-lead'],
      replyToSeq: null,
      createdAtMs: 22_500,
    },
  ];
  const afterStaleReconnect = stepLiveGraphDeliveries(tracker, {
    runId: 'run_r',
    posts: staleReconnectPosts,
    flightEvents: [],
    validGraphRoles: validRoles,
    authorBySeq: map9,
    reducedMotion: false,
    nowMs: 35_000, // 12.5s after those posts were written
  });
  assert.equal(afterStaleReconnect.length, 0);

  // 3. Stable Hive Edge Identity across FlightTriggered (t=0ms) -> BoardPost snapshot (t=45ms) (#47 P1-3)
  const fromFlightStep = makeStableHiveEdgeIdentity(
    'wbg_1',
    'run_r',
    '__coordinator__',
    'hive-family-backend',
    50,
  );
  const fromPostSnapshotStep = makeStableHiveEdgeIdentity(
    'wbg_1',
    'run_r',
    '__coordinator__',
    'hive-family-backend',
    50,
  );
  assert.equal(fromFlightStep.key, fromPostSnapshotStep.key);
  assert.equal(fromFlightStep.domId, fromPostSnapshotStep.domId);
  assert.equal(
    fromFlightStep.liveAnimToken,
    fromPostSnapshotStep.liveAnimToken,
  );
});

test('Regression #61/#62/#59: HttpSseTransport preserves isReconnectCatchup across connecting -> onopen -> replay -> synced, plays 1.75s online delayed flights, and scopes HTTP attachment URLs by postSeq', async () => {
  const { HttpSseTransport } = await import('../src/api/transport.ts');
  const { createGraphMotionTracker, stepLiveGraphDeliveries } = await import(
    '../src/components/swarm/hiveCluster.ts'
  );

  // Controllable timer queue + fake EventSource
  let nextTimerId = 1;
  const scheduled = new Map();
  const timerHost = {
    setTimeout(fn, ms) {
      const id = nextTimerId++;
      scheduled.set(id, { fn, ms });
      return id;
    },
    clearTimeout(id) {
      scheduled.delete(id);
    },
  };
  function flushTimersMatching(predicate = () => true) {
    for (const [id, entry] of Array.from(scheduled.entries())) {
      if (predicate(entry.ms)) {
        scheduled.delete(id);
        entry.fn();
      }
    }
  }

  const createdSources = [];
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.closed = false;
      this.listeners = new Map();
      createdSources.push(this);
    }
    addEventListener(type, fn) {
      const set = this.listeners.get(type) ?? new Set();
      set.add(fn);
      this.listeners.set(type, set);
    }
    emitNamed(type, data = '{}') {
      const set = this.listeners.get(type);
      if (!set) return;
      for (const fn of set) fn({ data });
    }
    emitMessage(payload) {
      this.onmessage?.({ data: JSON.stringify(payload) });
    }
    close() {
      this.closed = true;
    }
  }

  const transport = new HttpSseTransport({
    eventSourceFactory: (url) => new FakeEventSource(url),
    timerHost,
  });

  // 1. HTTP image attachment URLs include `?postSeq=` when provided (#59 P2)
  const imgNoSeq = await transport.fetchAttachment('run_dup', 'att_shared', {
    id: 'att_shared',
    kind: 'image',
    label: 'a.png',
    mimeType: 'image/png',
  });
  assert.equal(imgNoSeq.dataUrl, '/api/runs/run_dup/attachments/att_shared');
  const imgSeq3 = await transport.fetchAttachment(
    'run_dup',
    'att_shared',
    {
      id: 'att_shared',
      kind: 'image',
      label: 'b.png',
      mimeType: 'image/png',
    },
    3,
  );
  assert.equal(
    imgSeq3.dataUrl,
    '/api/runs/run_dup/attachments/att_shared?postSeq=3',
  );

  // 2. End-to-end SSE reconnect catch-up across `reconnecting -> connecting -> onopen -> replay -> synced` (#61 / #62 / #63)
  let revisionCursor = 12;
  let connectionState = 'connecting';
  let isReconnectCatchup = false;
  const stateLog = [];
  const flightBuffer = [];

  const validRoles = new Set(['tech-lead', 'backend', 'frontend', 'reviewer']);
  const postsUpTo9 = Array.from({ length: 9 }, (_, i) => ({
    seq: i + 1,
    authorRole: i === 0 ? 'user' : 'tech-lead',
    mentions: i === 0 ? [] : ['@backend'],
    replyToSeq: null,
    createdAtMs: 50_000 + i * 500,
  }));
  const authorMap = new Map(postsUpTo9.map((p) => [p.seq, p.authorRole]));
  const tracker = createGraphMotionTracker();

  const stepAt = (nowMs) =>
    stepLiveGraphDeliveries(tracker, {
      runId: 'run_sse',
      posts: postsUpTo9,
      flightEvents: flightBuffer,
      validGraphRoles: validRoles,
      authorBySeq: authorMap,
      reducedMotion: false,
      isReconnecting:
        isReconnectCatchup ||
        connectionState === 'reconnecting' ||
        connectionState === 'offline',
      nowMs,
    });

  // Initial mount seed at t = 60_000
  assert.deepEqual(stepAt(60_000), []);

  const unsub = transport.subscribeDeltas({
    getSinceRevision: () => revisionCursor,
    onCatchupStateChange: (flag) => {
      isReconnectCatchup = flag;
      stepAt(62_600);
    },
    onConnectionStateChange: (next) => {
      connectionState = next;
      stateLog.push({ next, isReconnectCatchup });
      if (next === 'reconnecting' || next === 'offline') {
        flightBuffer.length = 0;
      }
    },
    onReconnect() {},
    onDelta: (ev) => {
      if (typeof ev.revision === 'number' && ev.revision > revisionCursor) {
        revisionCursor = ev.revision;
      }
      if (ev.type === 'FlightTriggered') {
        // Note: intentionally push even catch-up events into flightBuffer so we prove BOTH
        // `useWhiteboard` (`ev.isReconnectCatchup`) AND `SwarmGraphTab`/`hiveCluster` suppress #4!
        flightBuffer.push(ev);
      }
    },
  });

  assert.equal(createdSources.length, 1);
  createdSources[0].onopen();
  createdSources[0].emitNamed('synced', '{"revision":12}');
  assert.equal(connectionState, 'live');
  assert.equal(isReconnectCatchup, false);

  // Drop connection -> enters `reconnecting` with `isReconnectCatchup === true`
  createdSources[0].onerror();
  assert.equal(connectionState, 'reconnecting');
  assert.equal(isReconnectCatchup, true);
  stepAt(61_000);

  // Advance 2500ms reconnect timer -> enters `connecting`: `isReconnectCatchup` MUST STAY TRUE (#61)!
  flushTimersMatching((ms) => ms === 2500);
  assert.equal(createdSources.length, 2);
  assert.equal(connectionState, 'connecting');
  assert.equal(isReconnectCatchup, true);

  // Reconnect stream opens (`live`), STILL catching up until `event: synced` —
  // even when first replay chunk is delayed 190ms+ after headers flush (#65 --slow-replay)!
  createdSources[1].onopen();
  assert.equal(connectionState, 'live');
  assert.equal(isReconnectCatchup, true);
  // Flushing all sub-1000ms timers (e.g. 80ms/190ms) MUST NOT clear catch-up on a named-event EventSource (#65)!
  flushTimersMatching((ms) => ms < 1000);
  assert.equal(
    isReconnectCatchup,
    true,
    'Slow first replay chunk after onopen must NOT prematurely clear isReconnectCatchup before synced (#65)',
  );

  // Server replays `#4` 250ms after `onopen` (created during disconnect/connecting) BEFORE `synced`:
  createdSources[1].emitMessage({
    type: 'FlightTriggered',
    revision: 13,
    globalRevision: 13,
    runId: 'run_sse',
    flightId: 'fl_connecting_edge_4',
    fromPostSeq: 4,
    fromRoleId: 'tech-lead',
    toRoleId: 'backend',
    toClient: 'codex',
    arrivesLazySpawn: false,
    timestampMs: 62_550,
  });
  assert.equal(flightBuffer[0].isReconnectCatchup, true);
  assert.deepEqual(
    stepAt(62_580),
    [],
    'Backlog #4 created during connecting phase must NEVER animate on reconnect',
  );

  // Server emits `event: synced` -> catch-up deterministically ends!
  createdSources[1].emitNamed('synced', '{"revision":13}');
  assert.equal(isReconnectCatchup, false);

  // Immediately after `synced`, genuinely live low-seq doorbell `#8` (`fromPostSeq = 8 < 9`) arrives -> MUST animate!
  createdSources[1].emitMessage({
    type: 'FlightTriggered',
    revision: 14,
    globalRevision: 14,
    runId: 'run_sse',
    flightId: 'fl_live_low_seq_8',
    fromPostSeq: 8,
    fromRoleId: 'tech-lead',
    toRoleId: 'reviewer',
    toClient: 'codex',
    arrivesLazySpawn: false,
    timestampMs: 62_650,
  });
  assert.equal(Boolean(flightBuffer.at(-1).isReconnectCatchup), false);
  assert.deepEqual(
    stepAt(62_680).map((d) => `${d.seq}:${d.fromRoleId}->${d.toRoleId}`),
    ['8:tech-lead->reviewer'],
  );

  // Continuously online: delayed live flight `#7` created at t = 63_000 and delivered 1.75s later at t = 64_750 -> MUST animate (#61 / #63)!
  createdSources[1].emitMessage({
    type: 'FlightTriggered',
    revision: 15,
    globalRevision: 15,
    runId: 'run_sse',
    flightId: 'fl_online_delayed_1750ms_7',
    fromPostSeq: 7,
    fromRoleId: 'tech-lead',
    toRoleId: 'frontend',
    toClient: 'antigravity',
    arrivesLazySpawn: false,
    timestampMs: 63_000,
  });
  assert.deepEqual(
    stepAt(64_750).map((d) => `${d.seq}:${d.fromRoleId}->${d.toRoleId}`),
    ['7:tech-lead->frontend'],
  );

  // Named-event EventSource waits strictly for `synced` (no 80ms timer armed), while bare stubs without `addEventListener` still fallback cleanly:
  createdSources[1].onerror();
  flushTimersMatching((ms) => ms === 2500);
  assert.equal(createdSources.length, 3);
  createdSources[2].onopen();
  assert.equal(isReconnectCatchup, true);
  flushTimersMatching((ms) => ms === 80);
  assert.equal(isReconnectCatchup, true);
  createdSources[2].emitNamed('synced', '{"revision":15}');
  assert.equal(isReconnectCatchup, false);

  unsub();

  // 3. Verify production AST ingest/connection wiring contract (useWhiteboard.ts + App.tsx + SwarmGraphTab.tsx)
  const tsMod = await import('typescript');
  const ts = tsMod.default ?? tsMod;
  const storeSrc = fs.readFileSync(
    path.join(WEB_ROOT, 'src/api/useWhiteboard.ts'),
    'utf8',
  );
  const graphSrc = fs.readFileSync(
    path.join(WEB_ROOT, 'src/components/swarm/SwarmGraphTab.tsx'),
    'utf8',
  );
  const appSrc = fs.readFileSync(path.join(WEB_ROOT, 'src/App.tsx'), 'utf8');
  const modelSf = ts.createSourceFile(
    'store.ts',
    storeSrc,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const graphSf = ts.createSourceFile(
    'graph.tsx',
    graphSrc,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const appSf = ts.createSourceFile(
    'app.tsx',
    appSrc,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );
  const findAst = (node, pred) =>
    pred(node) ? node : ts.forEachChild(node, (child) => findAst(child, pred));
  const flightCase = findAst(
    modelSf,
    (n) =>
      ts.isCaseClause(n) &&
      ts.isStringLiteral(n.expression) &&
      n.expression.text === 'FlightTriggered',
  );
  const connProp = findAst(
    modelSf,
    (n) =>
      ts.isPropertyAssignment(n) &&
      n.name.getText(modelSf) === 'onConnectionStateChange',
  );
  const graphCall = findAst(
    graphSf,
    (n) =>
      ts.isCallExpression(n) &&
      n.expression.getText(graphSf) === 'stepLiveGraphDeliveries',
  );
  const reconnAttr = findAst(
    appSf,
    (n) => ts.isJsxAttribute(n) && n.name.getText(appSf) === 'isReconnecting',
  );
  assert.ok(flightCase && connProp && graphCall && reconnAttr);

  const appGate = new Function(
    'state',
    `return (${reconnAttr.initializer.expression.getText(appSf)});`,
  );
  assert.equal(
    appGate({ connectionState: 'connecting', isReconnectCatchup: true }),
    true,
  );
  assert.equal(appGate({ connectionState: 'live' }), false);

  const onConnFn = new Function(
    'wasDisconnectedRef',
    'reconnectLiveSinceRef',
    'setFlightEvents',
    'setConnectionState',
    `return (${connProp.initializer.getText(modelSf)});`,
  );
  let observedConn = 'connecting';
  const connHandler = onConnFn(
    { current: false },
    { current: 0 },
    () => {},
    (next) => {
      observedConn = next;
    },
  );
  connHandler('reconnecting');
  connHandler('live');
  assert.equal(observedConn, 'live');

  const ingestFn = new Function(
    'event',
    'seenFlightIdsRef',
    'setFlightEvents',
    'flightPruneTimersRef',
    'window',
    'wasDisconnectedRef',
    'reconnectLiveSinceRef',
    `switch (event.type) { ${flightCase.getText(modelSf)} }`,
  );
  const astFlights = [];
  const fakeWin = {
    setTimeout: () => 1,
    clearTimeout() {},
  };
  const seenRef = { current: new Set() };
  const timersRef = { current: new Map() };
  const wasDiscRef = { current: false };
  const liveSinceRef = { current: 0 };
  const setFlights = (u) => {
    const next = typeof u === 'function' ? u(astFlights) : u;
    astFlights.splice(0, astFlights.length, ...next);
  };

  // Catch-up flight stamped by transport is rejected by production ingest; 1.8s-old online flight is accepted!
  ingestFn(
    {
      type: 'FlightTriggered',
      flightId: 'fl_catchup_ast',
      runId: 'run_sse',
      fromPostSeq: 4,
      fromRoleId: 'tech-lead',
      toRoleId: 'backend',
      timestampMs: Date.now() - 200,
      isReconnectCatchup: true,
    },
    seenRef,
    setFlights,
    timersRef,
    fakeWin,
    wasDiscRef,
    liveSinceRef,
  );
  assert.equal(astFlights.length, 0);

  ingestFn(
    {
      type: 'FlightTriggered',
      flightId: 'fl_live_1800ms_ast',
      runId: 'run_sse',
      fromPostSeq: 7,
      fromRoleId: 'tech-lead',
      toRoleId: 'backend',
      timestampMs: Date.now() - 1800,
    },
    seenRef,
    setFlights,
    timersRef,
    fakeWin,
    wasDiscRef,
    liveSinceRef,
  );
  assert.equal(astFlights.length, 1);
  assert.equal(astFlights[0].flightId, 'fl_live_1800ms_ast');
});

test('HttpSseTransport dispatches named live_activity SSE events and liveFolderModel stabilizes focus & fallback synthesis', async () => {
  const { HttpSseTransport } = await import('../src/api/transport.ts');
  const {
    collectWorkingFolderEntries,
    formatElapsedClock,
    resolveNextFocusedRoleId,
  } = await import('../src/components/chat/liveFolderModel.ts');

  const listeners = new Map();
  const fakeEs = {
    onopen: null,
    onmessage: null,
    onerror: null,
    addEventListener(name, fn) {
      listeners.set(name, fn);
    },
    close() {},
  };

  const transport = new HttpSseTransport({
    eventSourceFactory: () => fakeEs,
    timerHost: { setTimeout: () => 1, clearTimeout() {} },
  });

  const receivedLive = [];
  const unsub = transport.subscribeDeltas({
    getSinceRevision: () => 10,
    onConnectionStateChange() {},
    onDelta() {},
    onLiveActivity: (ev) => receivedLive.push(ev),
    onReconnect() {},
  });

  const liveHandler = listeners.get('live_activity');
  assert.equal(typeof liveHandler, 'function');
  liveHandler({
    data: JSON.stringify({
      type: 'upsert',
      activity: {
        runId: 'run_1',
        roleId: 'backend',
        startedAtMs: 1000,
        updatedAtMs: 2000,
        phase: 'tool',
        thoughtLine: 'Inspecting Sidebar.tsx',
        steps: [
          {
            id: 's1',
            kind: 'read',
            label: '读取',
            target: 'src/Sidebar.tsx',
            status: 'running',
            updatedAtMs: 2000,
          },
        ],
        totalSteps: 1,
      },
    }),
  });
  liveHandler({
    data: JSON.stringify({ type: 'clear', runId: 'run_1', roleId: 'backend' }),
  });
  unsub();

  assert.equal(receivedLive.length, 2);
  assert.equal(receivedLive[0].type, 'upsert');
  assert.equal(receivedLive[1].type, 'clear');

  assert.equal(formatElapsedClock(24_000), '00:24');
  assert.equal(formatElapsedClock(3_723_000), '1:02:03');

  const runDetail = {
    run: {
      runId: 'run_1',
      projectId: 'proj_1',
      workspaceCwd: 'E:/repo',
      title: 'Test',
      presetId: 'swarm-auto',
      currentStageId: null,
      stageEpoch: 1,
      stageStartedSeq: 1,
      status: 'running',
      originSurface: 'hub_sheet',
      parentRunId: null,
      nextSeq: 2,
      autonomousWakesSinceUser: 0,
      maxAutonomousTurns: 0,
      createdAtMs: 1000,
      updatedAtMs: 2000,
    },
    preset: {
      presetId: 'swarm-auto',
      name: 'Swarm',
      builtin: true,
      mode: 'swarm',
      maxAutonomousTurns: 0,
      stages: [],
    },
    members: [
      {
        runId: 'run_1',
        roleId: 'backend',
        participantKey: 'codex:1',
        effectiveClient: 'codex',
        effectiveModel: null,
        workspaceCwd: 'E:/repo',
        materialization: 'bound',
        lastPulledSeq: 1,
        pointPulledSeqs: [],
        doorbellSeq: 1,
        spawnRequestId: 'sp1',
        tokensTotal: 0,
        costMicrosUsd: 0,
        statusReason: null,
        sessionState: 'working',
        currentActivity: '检查协议字段',
        updatedAtMs: 1500,
      },
      {
        runId: 'run_1',
        roleId: 'frontend',
        participantKey: null,
        effectiveClient: 'claude',
        effectiveModel: null,
        workspaceCwd: 'E:/repo',
        materialization: 'spawning',
        lastPulledSeq: 0,
        pointPulledSeqs: [],
        doorbellSeq: 0,
        spawnRequestId: 'sp2',
        tokensTotal: 0,
        costMicrosUsd: 0,
        statusReason: null,
        sessionState: 'offline',
        currentActivity: null,
        updatedAtMs: 1800,
      },
    ],
    posts: [],
    stages: [],
    joinBarrierState: null,
    activeDecisions: [],
    globalRevision: 1,
  };

  // Fallback synthesis works even before live_activity SSE arrives
  const initialEntries = collectWorkingFolderEntries(runDetail, {}, 2000);
  assert.equal(initialEntries.length, 2);
  assert.equal(initialEntries[0].isSynthesized, true);
  assert.equal(initialEntries[0].activity.thoughtLine, '检查协议字段');
  assert.equal(initialEntries[1].activity.phase, 'spawning');

  // Focus remains stable on 'frontend' even when SSE updates 'backend'
  const focused = resolveNextFocusedRoleId('frontend', initialEntries);
  assert.equal(focused, 'frontend');

  // Advances to remaining working member only when 'frontend' finishes
  const afterFrontendDone = initialEntries.filter((e) => e.member.roleId !== 'frontend');
  assert.equal(resolveNextFocusedRoleId('frontend', afterFrontendDone), 'backend');
  assert.equal(resolveNextFocusedRoleId('frontend', []), null);
});

test('Roadmap B: LiveWorkingFolderStack docks flush onto ChatComposer top edge, Swarm Hive/Flow channels never squish arrows, and CSS obeys zero-filter & reduced-motion laws', async () => {
  const {
    axialToPixel,
    buildEdgeArcSampler,
    buildHiveEdgePath,
    evaluateSilkyArrowSweep,
    HEX_R,
    isPointInsideFlatHex,
    resolvePostDirectedTargets,
  } = await import('../src/components/swarm/hiveCluster.ts');

  // Explicit empty mentions (`explicitMentions: true, mentions: []`) suppress implicit replyToSeq graph edges (P0-1 alignment)
  assert.deepEqual(
    resolvePostDirectedTargets(
      {
        seq: 12,
        authorRole: 'frontend',
        mentions: [],
        explicitMentions: true,
        replyToSeq: 3,
      },
      new Set(['tech-lead', 'frontend']),
      new Map([[3, 'tech-lead']]),
    ),
    [],
  );

  // 1. Adjacent Hive cells maintain >= 34 SVG units of visible edge runway (fixing the old 5.2-unit squished triangle bug)
  const center = { id: '__coordinator__', cx: 0, cy: 0 };
  const ulPos = axialToPixel(-1, 0);
  const upperLeft = { id: 'frontend', cx: ulPos.x, cy: ulPos.y };
  const forwardEdge = buildHiveEdgePath(
    center,
    upperLeft,
    [center, upperLeft],
    HEX_R + 2.5,
    { endTrimRadius: HEX_R + 4.5 },
  );
  const visibleLen = Math.hypot(
    forwardEdge.x2 - forwardEdge.x1,
    forwardEdge.y2 - forwardEdge.y1,
  );
  assert.equal(forwardEdge.occluded, false);
  assert.ok(
    visibleLen >= 34,
    `Expected adjacent inter-hex runway >= 34 SVG units so arrows & streams never squish, got ${visibleLen.toFixed(2)}`,
  );

  // Bidirectional simultaneous edges bend to opposite lanes without penetrating either hexagon
  const biForward = buildHiveEdgePath(
    center,
    upperLeft,
    [center, upperLeft],
    HEX_R + 2.5,
    { endTrimRadius: HEX_R + 4.5, initialBend: 16 },
  );
  const biReverse = buildHiveEdgePath(
    upperLeft,
    center,
    [center, upperLeft],
    HEX_R + 2.5,
    { endTrimRadius: HEX_R + 4.5, initialBend: 16 },
  );
  assert.equal(biForward.curved, true);
  assert.equal(biReverse.curved, true);
  const midGap = Math.hypot(
    biForward.cx - biReverse.cx,
    biForward.cy - biReverse.cy,
  );
  assert.ok(
    midGap >= 28,
    `Expected bidirectional control points to separate cleanly (>= 28 units), got ${midGap.toFixed(2)}`,
  );
  assert.equal(
    isPointInsideFlatHex(biForward.x1, biForward.y1, HEX_R, 0),
    false,
  );
  assert.equal(
    isPointInsideFlatHex(
      biForward.x2 - upperLeft.cx,
      biForward.y2 - upperLeft.cy,
      HEX_R,
      0,
    ),
    false,
  );

  // 2. AST structural verification: LiveWorkingFolderStack is docked via ChatComposer.topDockSlot (never inside scrollRef)
  const tsMod = await import('typescript');
  const ts = tsMod.default ?? tsMod;
  const chatPaneSrc = fs.readFileSync(
    path.join(WEB_ROOT, 'src/components/chat/GroupChatPane.tsx'),
    'utf8',
  );
  const folderSrc = fs.readFileSync(
    path.join(WEB_ROOT, 'src/components/chat/LiveWorkingFolderStack.tsx'),
    'utf8',
  );
  const composerSrc = fs.readFileSync(
    path.join(WEB_ROOT, 'src/components/chat/ChatComposer.tsx'),
    'utf8',
  );
  const graphSrc = fs.readFileSync(
    path.join(WEB_ROOT, 'src/components/swarm/SwarmGraphTab.tsx'),
    'utf8',
  );
  const cssSrc = fs.readFileSync(
    path.join(WEB_ROOT, 'src/styles/index.css'),
    'utf8',
  );

  const chatPaneSf = ts.createSourceFile(
    'GroupChatPane.tsx',
    chatPaneSrc,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX,
  );

  const collectNodes = (root, pred, out = []) => {
    if (pred(root)) out.push(root);
    ts.forEachChild(root, (child) => {
      collectNodes(child, pred, out);
    });
    return out;
  };

  const folderUsages = collectNodes(
    chatPaneSf,
    (n) =>
      (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) &&
      n.tagName.getText(chatPaneSf) === 'LiveWorkingFolderStack',
  );
  assert.equal(
    folderUsages.length,
    1,
    'GroupChatPane should render LiveWorkingFolderStack strictly once in the bottom composer dock',
  );

  // Walk ancestors of `<LiveWorkingFolderStack />` to confirm it sits inside `topDockSlot` of `ChatComposer`
  let hasTopDockAncestor = false;
  for (let cur = folderUsages[0].parent; cur; cur = cur.parent) {
    if (
      ts.isJsxAttribute(cur) &&
      cur.name.getText(chatPaneSf) === 'topDockSlot'
    ) {
      hasTopDockAncestor = true;
      break;
    }
  }
  assert.equal(
    hasTopDockAncestor,
    true,
    'LiveWorkingFolderStack must be docked inside ChatComposer topDockSlot rather than floating inside scrollRef',
  );

  assert.match(composerSrc, /data-testid="composer-top-dock"/);
  assert.match(folderSrc, /wb-folder-dock-accordion/);
  assert.match(folderSrc, /wb-folder-ear-indicator/);
  assert.match(folderSrc, /wb-folder-ear-strip[\s\S]*overflow-x-auto/);
  assert.match(folderSrc, /className="group relative shrink-0"/);
  assert.match(folderSrc, /rounded-b-none border border-b-0/);
  assert.equal(
    folderSrc.includes('live-folder-expand-chip'),
    false,
    'Collapsed folder must retain only composer-docked avatar tab ears without floating expand pill bar',
  );

  // 3. Silky Source-to-Target Extending Arrow Math (`buildEdgeArcSampler` + `evaluateSilkyArrowSweep`)
  const curvedSampler = buildEdgeArcSampler(biForward);
  assert.ok(curvedSampler.totalLength >= 34);
  const s0 = curvedSampler.sampleAt(0);
  const sMid = curvedSampler.sampleAt(0.5);
  const s1 = curvedSampler.sampleAt(1);
  assert.ok(Math.hypot(s0.x - biForward.x1, s0.y - biForward.y1) < 1e-4);
  assert.ok(Math.hypot(s1.x - biForward.x2, s1.y - biForward.y2) < 1e-4);
  // Half arc-length divides chord distances symmetrically on symmetric quadratic Bezier
  const dStartMid = Math.hypot(sMid.x - s0.x, sMid.y - s0.y);
  const dMidEnd = Math.hypot(s1.x - sMid.x, s1.y - sMid.y);
  assert.ok(Math.abs(dStartMid - dMidEnd) < 0.25);

  // Looping sweep: extends from Source (`0 -> 1`), holds full arrow (`dashOffset === 0`), then absorbs tail (`dashOffset < 0`)
  const fStart = evaluateSilkyArrowSweep(0, true, curvedSampler.totalLength);
  assert.equal(fStart.headFrac, 0);
  assert.equal(fStart.dashOffset, 100);

  const fExtending = evaluateSilkyArrowSweep(0.26, true, curvedSampler.totalLength);
  assert.ok(fExtending.headFrac > 0.45 && fExtending.headFrac < 0.92);
  assert.equal(fExtending.tailFrac, 0);
  assert.ok(Math.abs(fExtending.dashOffset - 100 * (1 - fExtending.headFrac)) < 1e-6);

  const fHold = evaluateSilkyArrowSweep(0.58, true, curvedSampler.totalLength);
  assert.equal(fHold.headFrac, 1);
  assert.equal(fHold.tailFrac, 0);
  assert.equal(fHold.dashOffset, 0);
  assert.ok(fHold.arrivalRingProgress !== null);

  const fAbsorb = evaluateSilkyArrowSweep(0.8, true, curvedSampler.totalLength);
  assert.equal(fAbsorb.headFrac, 1);
  assert.ok(fAbsorb.tailFrac > 0.2 && fAbsorb.tailFrac < 1);
  assert.ok(fAbsorb.dashOffset < -20);

  // One-shot draw freezes cleanly as a full 100% arrow once progress >= 1
  const fOneShotDone = evaluateSilkyArrowSweep(1.2, false, curvedSampler.totalLength);
  assert.equal(fOneShotDone.headFrac, 1);
  assert.equal(fOneShotDone.tailFrac, 0);
  assert.equal(fOneShotDone.dashOffset, 0);
  assert.equal(fOneShotDone.headOpacity, 1);

  assert.match(graphSrc, /function SilkyDirectedEdge/);
  assert.match(graphSrc, /strokeDasharray="100 200"/);
  assert.match(graphSrc, /wb-hex-active-orbit/);
  assert.match(graphSrc, /wb-node-active-orbit/);

  // 4. Zero-Filter GPU Compositor Law & Reduced-Motion completeness in index.css
  const stripCssComments = cssSrc.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.equal(
    /\b(?:backdrop-filter|filter)\s*:/i.test(stripCssComments),
    false,
    'index.css must never declare CSS filter or backdrop-filter',
  );
  assert.equal(
    /transition[^;]*box-shadow/i.test(stripCssComments),
    false,
    'index.css must never animate box-shadow',
  );
  const folderCssBlocks = stripCssComments.match(/\.wb-folder-[^{]+\{[^}]*\}/g) ?? [];
  for (const block of folderCssBlocks) {
    assert.equal(
      /transition\s*:[^;]*(?:grid-template-columns|border-color|background-color)/i.test(block),
      false,
      `Folder CSS must strictly stay within GPU compositor whitelist, got: ${block}`,
    );
  }

  for (const requiredClass of [
    'wb-folder-dock-accordion',
    'wb-folder-dock-inner',
    'wb-folder-ear-indicator',
    'wb-edge-stream-active',
    'wb-edge-stream-waiting',
    'wb-hex-active-orbit',
    'wb-node-active-orbit',
    'wb-graph-arrival-ring',
  ]) {
    assert.ok(
      cssSrc.includes(`[data-reduced-motion='true'] .${requiredClass}`),
      `Expected [data-reduced-motion='true'] override for .${requiredClass}`,
    );
  }
});
