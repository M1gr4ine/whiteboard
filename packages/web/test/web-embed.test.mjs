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
      version: '0.2.2',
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

  assert.match(html, /<style>[\s\S]+<\/style>/i);
  assert.match(html, /<script type="module">[\s\S]+<\/script>/i);
  assert.match(html, /data:image\/png;base64,/);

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

test('getMemberModelLabel formats host and external member models honestly', async () => {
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

test('McpAppPostMessageTransport validates bootstrap contract, paginates catch-up deltas, backs off when idle or hidden, and handles RPC actions', async () => {
  const { McpAppPostMessageTransport } = await import('../src/api/transport.ts');

  const messageListeners = new Set();
  const visibilityListeners = new Set();
  const sentToParent = [];
  const answerPayloads = [];
  const attachmentPayloads = [];
  const recordedDelays = [];
  let returnMalformedBootstrapOnce = false;
  let failChangesOnce = false;
  let changesCallSeq = 0;
  let visibilityState = 'visible';
  const classListSet = new Set(['dark']);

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
                structuredContent: { status: 200, body },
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
            if (callIdx <= 2) {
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
              return;
            }
            // Calls 3+: idle empty responses to exercise progressive & hidden backoff
            dispatchFromParent({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                content: [],
                structuredContent: {
                  status: 200,
                  body: {
                    events: [],
                    latestRevision: 507,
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
      get visibilityState() {
        return visibilityState;
      },
      get hidden() {
        return visibilityState === 'hidden';
      },
      addEventListener(type, fn) {
        if (type === 'visibilitychange') visibilityListeners.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === 'visibilitychange') visibilityListeners.delete(fn);
      },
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
      if (type === 'message') messageListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === 'message') messageListeners.delete(fn);
    },
    setTimeout: (fn, ms) => {
      if (ms !== 30_000 && ms !== 45_000) recordedDelays.push(ms);
      return setTimeout(fn, Math.min(ms, 12));
    },
    clearTimeout: (id) => clearTimeout(id),
    requestAnimationFrame: (fn) => setTimeout(fn, 0),
    cancelAnimationFrame: (id) => clearTimeout(id),
  };

  function dispatchFromParent(data) {
    for (const fn of Array.from(messageListeners)) {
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

  dispatchFromParent({ jsonrpc: '2.0', id: 77, method: 'ping' });
  assert.ok(sentToParent.some((m) => m.id === 77 && m.result));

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
  recordedDelays.length = 0;

  const unsub = transport.subscribeDeltas({
    getSinceRevision: () => 5,
    onConnectionStateChange() {},
    onCatchupStateChange: (flag) => {
      activeCatchupFlag = flag;
      catchupTransitions.push(flag);
    },
    onDelta: (ev, meta) =>
      receivedDeltas.push({ ev, meta, activeCatchupFlag }),
    onReconnect() {},
  });

  const pollDeadline = Date.now() + 2000;
  while (changesCallSeq < 6 && Date.now() < pollDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }

  // Switch document to hidden and verify 8000ms hidden backoff, then wake immediately (0ms) on visible
  visibilityState = 'hidden';
  const beforeHiddenCalls = changesCallSeq;
  while (changesCallSeq < beforeHiddenCalls + 1 && Date.now() < pollDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(
    recordedDelays.includes(8000),
    `Expected hidden poll delay 8000ms in [${recordedDelays.join(', ')}]`,
  );

  const delaysBeforeWake = recordedDelays.length;
  visibilityState = 'visible';
  for (const fn of Array.from(visibilityListeners)) fn();
  assert.equal(recordedDelays[delaysBeforeWake], 0);

  unsub();
  assert.equal(visibilityListeners.size, 0);

  assert.equal(receivedDeltas.length >= 2, true);
  assert.deepEqual(catchupTransitions.slice(0, 2), [true, false]);
  assert.equal(receivedDeltas[0].ev.type, 'RunUpdated');
  assert.equal(receivedDeltas[0].ev.revision, 506);
  assert.equal(receivedDeltas[0].ev.isReconnectCatchup, true);
  assert.equal(receivedDeltas[0].activeCatchupFlag, true);
  assert.equal(receivedDeltas[1].ev.revision, 507);
  assert.equal(Boolean(receivedDeltas[1].ev.isReconnectCatchup), false);
  assert.equal(receivedDeltas[1].activeCatchupFlag, false);

  // Idle backoff stepped above active 850ms cadence once empty polls accumulated
  assert.ok(
    recordedDelays.some((d) => d > 850 && d <= 5000 && d !== 2200),
    `Expected progressive idle backoff > 850ms in [${recordedDelays.join(', ')}]`,
  );

  const singleAns = await transport.answerDecision('run_abc123', 3, {
    selectedOptionIds: ['opt_1'],
    freeformText: 'LGTM',
    surface: 'embed',
  });
  assert.equal(singleAns.ok, true);
  assert.deepEqual(answerPayloads[0].selectedOptionIds, ['opt_1']);
  assert.equal(answerPayloads[0].optionId, 'opt_1');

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

  const attPost7 = await transport.fetchAttachment(
    'run_abc123',
    'att_1',
    undefined,
    7,
  );
  assert.equal(attPost7.filename, 'post7.png');
  assert.equal(attPost7.dataUrl, 'data:image/png;base64,BBBB');
  assert.equal(attachmentPayloads[1].postSeq, 7);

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

test('HttpSseTransport tracks reconnect catch-up through synced event, dispatches live_activity frames, and scopes attachment URLs', async () => {
  const { HttpSseTransport } = await import('../src/api/transport.ts');
  const { createGraphMotionTracker, stepLiveGraphDeliveries } = await import(
    '../src/components/swarm/hiveCluster.ts'
  );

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

  let revisionCursor = 12;
  let connectionState = 'connecting';
  let isReconnectCatchup = false;
  const flightBuffer = [];
  const receivedLiveActivities = [];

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

  assert.deepEqual(stepAt(60_000), []);

  const unsub = transport.subscribeDeltas({
    getSinceRevision: () => revisionCursor,
    onCatchupStateChange: (flag) => {
      isReconnectCatchup = flag;
      stepAt(62_600);
    },
    onConnectionStateChange: (next) => {
      connectionState = next;
      if (next === 'reconnecting' || next === 'offline') {
        flightBuffer.length = 0;
      }
    },
    onLiveActivity: (ev) => receivedLiveActivities.push(ev),
    onReconnect() {},
    onDelta: (ev) => {
      if (typeof ev.revision === 'number' && ev.revision > revisionCursor) {
        revisionCursor = ev.revision;
      }
      if (ev.type === 'FlightTriggered') {
        flightBuffer.push(ev);
      }
    },
  });

  assert.equal(createdSources.length, 1);
  createdSources[0].onopen();
  createdSources[0].emitNamed('synced', '{"revision":12}');
  assert.equal(connectionState, 'live');
  assert.equal(isReconnectCatchup, false);

  // Dispatch named live_activity frames
  createdSources[0].emitNamed(
    'live_activity',
    JSON.stringify({
      type: 'upsert',
      activity: {
        runId: 'run_sse',
        roleId: 'backend',
        startedAtMs: 1000,
        updatedAtMs: 2000,
        phase: 'tool',
        thoughtLine: 'Inspecting schema.ts',
        steps: [],
        totalSteps: 1,
      },
    }),
  );
  createdSources[0].emitNamed(
    'live_activity',
    JSON.stringify({ type: 'clear', runId: 'run_sse', roleId: 'backend' }),
  );
  assert.deepEqual(
    receivedLiveActivities.map((e) => e.type),
    ['upsert', 'clear'],
  );

  // Disconnect -> reconnecting -> connecting -> onopen -> replay -> synced
  createdSources[0].onerror();
  assert.equal(connectionState, 'reconnecting');
  assert.equal(isReconnectCatchup, true);
  stepAt(61_000);

  flushTimersMatching((ms) => ms === 2500);
  assert.equal(createdSources.length, 2);
  assert.equal(connectionState, 'connecting');
  assert.equal(isReconnectCatchup, true);

  createdSources[1].onopen();
  assert.equal(connectionState, 'live');
  assert.equal(isReconnectCatchup, true);
  assert.equal(scheduled.size, 0);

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
  assert.deepEqual(stepAt(62_580), []);

  createdSources[1].emitNamed('synced', '{"revision":13}');
  assert.equal(isReconnectCatchup, false);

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

  unsub();
});

test('hiveCluster groups multi-wave role clones, computes collision-free hex geometry, and evaluates silky arrow arc sweeps', async () => {
  const {
    AXIAL_RING_OFFSETS,
    axialToPixel,
    buildEdgeArcSampler,
    buildHiveEdgePath,
    clusterHiveThreadGroups,
    evaluateSilkyArrowSweep,
    generateAxialRingOffsets,
    HEX_R,
    HEX_SAFE_BOX,
    isPointInsideFlatHex,
    resolveHiveCellDensity,
  } = await import('../src/components/swarm/hiveCluster.ts');

  const members = [
    { roleId: 'tech-lead', templateRoleId: null },
    { roleId: 'investigator', templateRoleId: null },
    { roleId: 'backend-1', templateRoleId: 'backend' },
    { roleId: 'backend-2', templateRoleId: 'backend' },
    { roleId: 'frontend', templateRoleId: null },
    { roleId: 'reviewer', templateRoleId: null },
  ];

  const threads = [
    {
      id: 'g-inv',
      title: '源码证据调研与基线审计',
      summary: '',
      status: 'done',
      ownerRoleIds: ['investigator'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-be-1',
      title: 'Wave 1A: Protocol 扩展与 Engine 状态机演进',
      summary: '',
      status: 'done',
      ownerRoleIds: ['backend-1'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-be-2',
      title: 'Wave 1A: 统一 MCP 插件资产与桌面侧车复用',
      summary: '',
      status: 'done',
      ownerRoleIds: ['backend-2'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-be-3',
      title: 'Wave 1B: Server 本机 Bridge 与实例发现',
      summary: '',
      status: 'in_progress',
      ownerRoleIds: ['backend-1'],
      doneCount: 0,
      totalCount: 1,
    },
    {
      id: 'g-fe',
      title: 'Wave 1B: 单文件内嵌看板 UI 与增量状态同步',
      summary: '',
      status: 'done',
      ownerRoleIds: ['frontend'],
      doneCount: 1,
      totalCount: 1,
    },
    {
      id: 'g-rev',
      title: '代码架构审查与自动化回归验收',
      summary: '',
      status: 'in_progress',
      ownerRoleIds: ['reviewer'],
      doneCount: 0,
      totalCount: 1,
    },
    {
      id: 'g-joint',
      title: '跨包基准压测与取证复核',
      summary: '',
      status: 'in_progress',
      ownerRoleIds: ['investigator', 'reviewer'],
      doneCount: 1,
      totalCount: 2,
    },
  ];

  const clusters = clusterHiveThreadGroups(threads, [], members);
  assert.equal(clusters.length, 5);

  const backendCell = clusters.find((c) => c.familyKey === 'backend');
  assert.ok(backendCell, 'Expected unified backend Hive cell');
  assert.equal(backendCell.cellTitle, '后端');
  assert.equal(backendCell.subGroups.length, 3);
  assert.equal(backendCell.doneCount, 2);
  assert.equal(backendCell.totalCount, 3);
  assert.equal(backendCell.subtitle, '2/3 项');
  assert.equal(backendCell.status, 'in_progress');
  assert.deepEqual(backendCell.ownerRoleIds, ['backend-1', 'backend-2']);

  // Distinct custom roles ending in -1 / -2 with templateRoleId=null never merge by suffix guessing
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

  // Multi-owner single task counts tasks (0/1 项), not member count
  const jointCell = clusters.find((c) => c.familyKey === 'investigator+reviewer');
  assert.ok(jointCell);
  assert.equal(jointCell.doneCount, 0);
  assert.equal(jointCell.totalCount, 1);
  assert.equal(jointCell.subtitle, '0/1 项');
  assert.equal(
    clusters.reduce((acc, c) => acc + c.totalCount, 0),
    threads.length,
  );

  const frontendCell = clusters.find((c) => c.familyKey === 'frontend');
  assert.ok(frontendCell);
  assert.equal(frontendCell.cellTitle, '单文件内嵌看板 UI 与增量状态同步');

  const placedCoords = clusters.map((_, idx) => AXIAL_RING_OFFSETS[idx]);
  assert.ok(placedCoords.every(([q]) => Math.abs(q) <= 1));

  const ring24 = generateAxialRingOffsets(24);
  assert.equal(ring24.length, 24);
  assert.equal(new Set(ring24.map(([q, r]) => `${q},${r}`)).size, 24);
  assert.equal(ring24.some(([q, r]) => q === 0 && r === 0), false);

  assert.equal(resolveHiveCellDensity(68), 'full');
  assert.equal(resolveHiveCellDensity(42), 'compact');
  assert.equal(resolveHiveCellDensity(30), 'minimal');

  const halfTopW = HEX_SAFE_BOX.maxTopWidth / 2;
  const halfBotW = HEX_SAFE_BOX.maxBottomWidth / 2;
  const halfStackH = HEX_SAFE_BOX.maxStackHeight / 2;
  for (const [dx, dy] of [
    [-halfTopW, -halfStackH],
    [halfTopW, -halfStackH],
    [-halfBotW, halfStackH],
    [halfBotW, halfStackH],
  ]) {
    assert.equal(isPointInsideFlatHex(dx, dy, HEX_R, 11), true);
  }

  const center = { id: '__coordinator__', cx: 0, cy: 0 };
  const ulPos = axialToPixel(-1, 0);
  const lrPos = axialToPixel(1, 0);
  const upperLeft = { id: 'ul', cx: ulPos.x, cy: ulPos.y };
  const lowerRight = { id: 'lr', cx: lrPos.x, cy: lrPos.y };

  const directEdge = buildHiveEdgePath(
    center,
    upperLeft,
    [center, upperLeft, lowerRight],
    HEX_R + 2.5,
    { endTrimRadius: HEX_R + 4.5 },
  );
  assert.equal(directEdge.curved, false);
  assert.equal(directEdge.occluded, false);
  assert.ok(
    Math.hypot(directEdge.x2 - directEdge.x1, directEdge.y2 - directEdge.y1) >= 34,
  );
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

  const crossEdge = buildHiveEdgePath(upperLeft, lowerRight, [
    center,
    upperLeft,
    lowerRight,
  ]);
  assert.equal(crossEdge.curved, true);
  assert.equal(crossEdge.occluded, false);

  const fullRingObstacles = [
    center,
    ...AXIAL_RING_OFFSETS.slice(0, 6).map(([q, r], i) => {
      const p = axialToPixel(q, r);
      return { id: `r1-${i}`, cx: p.x, cy: p.y };
    }),
  ];
  const boxedEdge = buildHiveEdgePath(
    fullRingObstacles[1],
    fullRingObstacles[5],
    fullRingObstacles,
  );
  assert.equal(boxedEdge.occluded, true);

  // Bidirectional lane separation + arc-length sampler + silky arrow sweep math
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
  assert.ok(Math.hypot(biForward.cx - biReverse.cx, biForward.cy - biReverse.cy) >= 28);

  const sampler = buildEdgeArcSampler(biForward);
  assert.ok(sampler.totalLength >= 34);
  const s0 = sampler.sampleAt(0);
  const sMid = sampler.sampleAt(0.5);
  const s1 = sampler.sampleAt(1);
  assert.ok(Math.hypot(s0.x - biForward.x1, s0.y - biForward.y1) < 1e-4);
  assert.ok(Math.hypot(s1.x - biForward.x2, s1.y - biForward.y2) < 1e-4);
  assert.ok(
    Math.abs(
      Math.hypot(sMid.x - s0.x, sMid.y - s0.y) -
        Math.hypot(s1.x - sMid.x, s1.y - sMid.y),
    ) < 0.25,
  );

  const fStart = evaluateSilkyArrowSweep(0, true, sampler.totalLength);
  assert.equal(fStart.headFrac, 0);
  assert.equal(fStart.dashOffset, 100);

  const fHold = evaluateSilkyArrowSweep(0.58, true, sampler.totalLength);
  assert.equal(fHold.headFrac, 1);
  assert.equal(fHold.dashOffset, 0);
  assert.ok(fHold.arrivalRingProgress !== null);

  const fAbsorb = evaluateSilkyArrowSweep(0.8, true, sampler.totalLength);
  assert.equal(fAbsorb.headFrac, 1);
  assert.ok(fAbsorb.tailFrac > 0.2 && fAbsorb.dashOffset < -20);

  const fOneShotDone = evaluateSilkyArrowSweep(1.2, false, sampler.totalLength);
  assert.equal(fOneShotDone.headFrac, 1);
  assert.equal(fOneShotDone.dashOffset, 0);
  assert.equal(fOneShotDone.headOpacity, 1);
});

test('hiveCluster motion tracker deduplicates flights and posts, resolves mention/reply/broadcast targets, filters catch-up bursts, and honors reducedMotion', async () => {
  const { extractMentions } = await import('@whiteboard/protocol');
  const {
    createGraphMotionTracker,
    makeStableHiveEdgeIdentity,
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
    { seq: 2, authorRole: 'tech-lead', mentions: ['@backend-1'], replyToSeq: null },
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
  assert.equal(
    stepLiveGraphDeliveries(tracker, {
      runId: 'run_1',
      posts: initialPosts,
      flightEvents: cachedFlights,
      validGraphRoles: validRoles,
      authorBySeq,
      reducedMotion: false,
    }).length,
    0,
  );

  // 1-to-3 live flight batch deduplicates duplicate flightIds and ignores user-origin flights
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
      flightId: 'fl_3_fe',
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

  assert.deepEqual(
    stepLiveGraphDeliveries(tracker, {
      runId: 'run_1',
      posts: initialPosts,
      flightEvents: batchFlights,
      validGraphRoles: validRoles,
      authorBySeq,
      reducedMotion: false,
    }).map((d) => `${d.fromRoleId}->${d.toRoleId}`),
    ['tech-lead->backend-1', 'tech-lead->backend-2', 'tech-lead->frontend'],
  );

  // Matching post arrival produces zero duplicate deliveries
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
  assert.equal(
    stepLiveGraphDeliveries(tracker, {
      runId: 'run_1',
      posts: postsWith3,
      flightEvents: batchFlights,
      validGraphRoles: validRoles,
      authorBySeq,
      reducedMotion: false,
    }).length,
    0,
  );

  // Target routing rules: replyToSeq fallback, @mention override, @user/self/unknown non-override, at-all broadcast, explicitMentions: []
  const replyPost = {
    seq: 4,
    authorRole: 'frontend',
    mentions: [],
    replyToSeq: 3,
  };
  authorBySeq.set(4, 'frontend');
  assert.deepEqual(
    resolvePostDirectedTargets(replyPost, validRoles, authorBySeq),
    ['tech-lead'],
  );
  assert.deepEqual(
    resolvePostDirectedTargets(
      {
        seq: 5,
        authorRole: 'tech-lead',
        mentions: ['@user', '@tech-lead', '@unknown'],
        replyToSeq: 4,
      },
      validRoles,
      authorBySeq,
    ),
    ['frontend'],
  );
  assert.deepEqual(
    resolvePostDirectedTargets(
      { seq: 5, authorRole: 'tech-lead', mentions: ['@reviewer'], replyToSeq: 4 },
      validRoles,
      authorBySeq,
    ),
    ['reviewer'],
  );
  assert.deepEqual(
    resolvePostDirectedTargets(
      {
        seq: 6,
        authorRole: 'tech-lead',
        mentions: extractMentions('全体注意 @all 进入联调'),
        replyToSeq: null,
      },
      validRoles,
      authorBySeq,
    ),
    ['backend-1', 'backend-2', 'frontend', 'reviewer'],
  );
  assert.deepEqual(
    resolvePostDirectedTargets(
      {
        seq: 7,
        authorRole: 'frontend',
        mentions: [],
        explicitMentions: true,
        replyToSeq: 3,
      },
      validRoles,
      authorBySeq,
    ),
    [],
  );

  // Burst > 3 posts animates only newest post; reducedMotion suppresses live & replay triggers
  const postsWith4 = [...postsWith3, replyPost];
  stepLiveGraphDeliveries(tracker, {
    runId: 'run_1',
    posts: postsWith4,
    flightEvents: batchFlights,
    validGraphRoles: validRoles,
    authorBySeq,
    reducedMotion: false,
  });
  const burstPosts = [
    ...postsWith4,
    { seq: 5, authorRole: 'backend-1', mentions: ['@tech-lead'], replyToSeq: null },
    { seq: 6, authorRole: 'backend-2', mentions: ['@tech-lead'], replyToSeq: null },
    { seq: 7, authorRole: 'tech-lead', mentions: ['@reviewer'], replyToSeq: null },
    { seq: 8, authorRole: 'reviewer', mentions: ['@tech-lead'], replyToSeq: null },
  ];
  assert.deepEqual(
    stepLiveGraphDeliveries(tracker, {
      runId: 'run_1',
      posts: burstPosts,
      flightEvents: [],
      validGraphRoles: validRoles,
      authorBySeq,
      reducedMotion: false,
    }).map((d) => `${d.seq}:${d.fromRoleId}->${d.toRoleId}`),
    ['8:reviewer->tech-lead'],
  );

  assert.equal(
    stepLiveGraphDeliveries(tracker, {
      runId: 'run_1',
      posts: [
        ...burstPosts,
        { seq: 9, authorRole: 'tech-lead', mentions: ['@frontend'], replyToSeq: null },
      ],
      flightEvents: [],
      validGraphRoles: validRoles,
      authorBySeq,
      reducedMotion: true,
    }).length,
    0,
  );
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 4, false, true), false);
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 3, false, false), true);
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 3, false, false), false);
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 4, false, false), true);
  assert.equal(stepReplaySeqTrigger(tracker, 'hive', 3, false, false), true);

  // Stable Hive edge identity across flight -> post snapshot
  const idA = makeStableHiveEdgeIdentity(
    'wbg_1',
    'run_1',
    '__coordinator__',
    'hive-family-backend',
    50,
  );
  const idB = makeStableHiveEdgeIdentity(
    'wbg_1',
    'run_1',
    '__coordinator__',
    'hive-family-backend',
    50,
  );
  assert.deepEqual(idA, idB);
});

test('liveFolderModel synthesizes fallback working entries, formats elapsed clock, and stabilizes focused role', async () => {
  const {
    collectWorkingFolderEntries,
    formatElapsedClock,
    resolveNextFocusedRoleId,
  } = await import('../src/components/chat/liveFolderModel.ts');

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

  const initialEntries = collectWorkingFolderEntries(runDetail, {}, 2000);
  assert.equal(initialEntries.length, 2);
  assert.equal(initialEntries[0].isSynthesized, true);
  assert.equal(initialEntries[0].activity.thoughtLine, '检查协议字段');
  assert.equal(initialEntries[1].activity.phase, 'spawning');

  assert.equal(resolveNextFocusedRoleId('frontend', initialEntries), 'frontend');
  const afterFrontendDone = initialEntries.filter(
    (e) => e.member.roleId !== 'frontend',
  );
  assert.equal(
    resolveNextFocusedRoleId('frontend', afterFrontendDone),
    'backend',
  );
  assert.equal(resolveNextFocusedRoleId('frontend', []), null);
});

test('deltaReducer updates activeRunDetail, runs, and standingApprovals in-place while isolating structural refreshes', async () => {
  const { applyBoardDelta } = await import('../src/api/deltaReducer.ts');

  const workflow = {
    presetId: 'full-delivery',
    name: '完整工程交付',
    builtin: true,
    mode: 'pipeline',
    maxAutonomousTurns: 0,
    stages: [
      { id: 'scope', title: '1. 需求定界', roleIds: ['tech-lead'], handoff: 'auto_on_done' },
      { id: 'impl', title: '2. 并行研发', roleIds: ['backend', 'frontend'], handoff: 'auto_on_done' },
    ],
  };

  const makePost = (seq, overrides = {}) => ({
    runId: 'run_1',
    seq,
    globalRevision: seq,
    stageEpoch: 1,
    rootSeq: seq,
    replyToSeq: null,
    supersedesSeq: null,
    supersededBySeq: null,
    authorRole: 'user',
    authorKey: 'user',
    body: `post ${seq}`,
    summary: null,
    mentions: ['@backend'],
    kind: 'note',
    statusTag: null,
    decision: null,
    attachments: [],
    status: 'active',
    expiresAtMs: null,
    expireAfterStageId: null,
    callId: null,
    createdAtMs: 1000 + seq * 100,
    updatedAtMs: 1000 + seq * 100,
    canEditInPlace: true,
    pulledByRoleIds: [],
    ...overrides,
  });

  const makeMember = (roleId, overrides = {}) => ({
    runId: 'run_1',
    roleId,
    participantKey: `codex:${roleId}`,
    effectiveClient: 'codex',
    effectiveModel: 'gpt-6.2-astra',
    workspaceCwd: 'E:/whiteboard',
    materialization: 'bound',
    lastPulledSeq: 1,
    pointPulledSeqs: [],
    doorbellSeq: 1,
    spawnRequestId: null,
    tokensTotal: 100,
    costMicrosUsd: 50,
    statusReason: null,
    sessionState: 'idle',
    currentActivity: null,
    updatedAtMs: 1000,
    ...overrides,
  });

  let state = {
    selectedRunId: 'run_1',
    workflows: [workflow],
    providers: [],
    offeredProjects: [],
    projection: {
      summary: makeCanonicalBootstrapBody().dispatcher,
      standingApprovals: [],
      quietSessionIds: [],
      globalRevision: 1,
    },
    runs: [
      {
        runId: 'run_1',
        projectId: 'proj_1',
        workspaceCwd: 'E:/whiteboard',
        title: 'Run 1',
        presetId: 'full-delivery',
        presetName: '完整工程交付',
        workflowMode: 'pipeline',
        status: 'running',
        currentStageId: 'scope',
        currentStageTitle: '1. 需求定界',
        stageIndex: 1,
        stageCount: 2,
        activeRoleIds: ['tech-lead'],
        workingRoleIds: [],
        completedRoleIds: [],
        autonomousWakesSinceUser: 0,
        maxAutonomousTurns: 0,
        tokensTotal: 200,
        costMicrosUsd: 100,
        pendingDecisionSeq: null,
        pendingDecisionRole: null,
        pendingDecisionQuestion: null,
        summaryNote: null,
        updatedAtMs: 1100,
        createdAtMs: 1000,
        canRecover: false,
        interruptedReason: null,
      },
      {
        runId: 'run_2',
        projectId: 'proj_1',
        workspaceCwd: 'E:/whiteboard',
        title: 'Background Run',
        presetId: 'full-delivery',
        presetName: '完整工程交付',
        workflowMode: 'pipeline',
        status: 'running',
        currentStageId: 'scope',
        currentStageTitle: '1. 需求定界',
        stageIndex: 1,
        stageCount: 2,
        activeRoleIds: ['tech-lead'],
        workingRoleIds: [],
        completedRoleIds: [],
        autonomousWakesSinceUser: 0,
        maxAutonomousTurns: 0,
        tokensTotal: 0,
        costMicrosUsd: 0,
        pendingDecisionSeq: null,
        pendingDecisionRole: null,
        pendingDecisionQuestion: null,
        summaryNote: null,
        updatedAtMs: 1100,
        createdAtMs: 1000,
        unread: false,
      },
    ],
    activeRunDetail: {
      run: {
        runId: 'run_1',
        projectId: 'proj_1',
        workspaceCwd: 'E:/whiteboard',
        title: 'Run 1',
        presetId: 'full-delivery',
        currentStageId: 'scope',
        stageEpoch: 1,
        stageStartedSeq: 1,
        status: 'running',
        originSurface: 'hub_sheet',
        parentRunId: null,
        nextSeq: 2,
        autonomousWakesSinceUser: 0,
        maxAutonomousTurns: 0,
        createdAtMs: 1000,
        updatedAtMs: 1100,
        tokensTotal: 200,
        costMicrosUsd: 100,
        canRecover: false,
        interruptedReason: null,
      },
      preset: workflow,
      members: [makeMember('tech-lead'), makeMember('backend')],
      posts: [makePost(1, { kind: 'spec', mentions: ['at-all'], canEditInPlace: false })],
      stages: [
        { stage: workflow.stages[0], index: 0, status: 'active', completedSeqs: {} },
        { stage: workflow.stages[1], index: 1, status: 'pending', completedSeqs: {} },
      ],
      joinBarrierState: null,
      activeDecisions: [],
      globalRevision: 1,
    },
  };

  // 1. FlightTriggered & DoorbellFired trigger zero network requests
  let res = applyBoardDelta(state, {
    type: 'FlightTriggered',
    flightId: 'fl_1',
    runId: 'run_1',
    fromPostSeq: 1,
    fromRoleId: 'tech-lead',
    toRoleId: 'backend',
    toClient: 'codex',
    arrivesLazySpawn: false,
    globalRevision: 2,
    timestampMs: 1200,
  });
  assert.equal(res.effect.kind, 'none');
  assert.equal(res.state, state);

  res = applyBoardDelta(state, {
    type: 'DoorbellFired',
    runId: 'run_1',
    roleId: 'backend',
    client: 'codex',
    model: 'gpt-6.2-astra',
    throughSeq: 2,
    lastPulledSeq: 1,
    doorbellText: 'wake',
    isLazySpawn: false,
    globalRevision: 3,
    timestampMs: 1250,
  });
  assert.equal(res.effect.kind, 'none');
  assert.equal(
    res.state.activeRunDetail.members.find((m) => m.roleId === 'backend').doorbellSeq,
    2,
  );
  state = res.state;

  // 2. PostCreated -> PostEdited -> MemberPulled -> PostSuperseded -> PostRetracted (leaf-first dead chain!)
  res = applyBoardDelta(state, {
    type: 'PostCreated',
    runId: 'run_1',
    post: makePost(2, { body: 'Initial draft', summary: 'Draft v1' }),
    globalRevision: 4,
    timestampMs: 1300,
  });
  assert.equal(res.effect.kind, 'none');
  assert.equal(res.state.activeRunDetail.posts.length, 2);
  assert.equal(res.state.runs[0].summaryNote, 'Draft v1');
  state = res.state;

  // Background run PostCreated sets unread = true with 0 requests
  res = applyBoardDelta(state, {
    type: 'PostCreated',
    runId: 'run_2',
    post: makePost(2, {
      runId: 'run_2',
      authorRole: 'backend',
      body: 'Background update',
    }),
    globalRevision: 5,
    timestampMs: 1350,
  });
  assert.equal(res.effect.kind, 'none');
  assert.equal(res.state.runs[1].unread, true);
  assert.equal(res.state.runs[1].summaryNote, 'Background update');
  state = res.state;

  // PostEdited updates body in-place
  res = applyBoardDelta(state, {
    type: 'PostEdited',
    runId: 'run_1',
    post: makePost(2, {
      body: 'Edited draft',
      summary: 'Draft v1.1',
      status: 'edited',
      updatedAtMs: 1400,
    }),
    globalRevision: 6,
    timestampMs: 1400,
  });
  assert.equal(res.effect.kind, 'none');
  assert.equal(res.state.activeRunDetail.posts[1].body, 'Edited draft');
  state = res.state;

  // MemberPulled locks canEditInPlace on targeted post #2
  res = applyBoardDelta(state, {
    type: 'MemberPulled',
    runId: 'run_1',
    roleId: 'backend',
    prevLastPulledSeq: 1,
    lastPulledSeq: 2,
    sweptSeqs: [2],
    globalRevision: 7,
    timestampMs: 1450,
  });
  assert.equal(res.effect.kind, 'none');
  assert.equal(res.state.activeRunDetail.posts[1].canEditInPlace, false);
  assert.deepEqual(res.state.activeRunDetail.posts[1].pulledByRoleIds, ['backend']);
  state = res.state;

  // PostSuperseded (#2 -> #3) + PostRetracted (#3) kills entire chain (#2 & #3 isDeadChain === true)
  res = applyBoardDelta(state, {
    type: 'PostSuperseded',
    runId: 'run_1',
    supersededSeq: 2,
    supersedingPost: makePost(3, {
      rootSeq: 2,
      supersedesSeq: 2,
      body: 'Replacement v2',
    }),
    globalRevision: 8,
    timestampMs: 1500,
  });
  assert.equal(res.effect.kind, 'none');
  assert.equal(res.state.activeRunDetail.posts[1].status, 'superseded');
  assert.equal(res.state.activeRunDetail.posts[1].supersededBySeq, 3);
  state = res.state;

  res = applyBoardDelta(state, {
    type: 'PostRetracted',
    runId: 'run_1',
    seq: 3,
    retractedAtMs: 1550,
    undoDeadlineMs: 6550,
    globalRevision: 9,
    timestampMs: 1550,
  });
  assert.equal(res.effect.kind, 'none');
  assert.equal(res.state.activeRunDetail.posts[1].isDeadChain, true);
  assert.equal(res.state.activeRunDetail.posts[2].status, 'retracted');
  assert.equal(res.state.activeRunDetail.posts[2].isDeadChain, true);
  state = res.state;

  // 3. MemberUpdated updates workingRoleIds & token totals in-place with 0 requests
  res = applyBoardDelta(state, {
    type: 'MemberUpdated',
    runId: 'run_1',
    member: makeMember('backend', {
      sessionState: 'working',
      tokensTotal: 450,
      costMicrosUsd: 250,
    }),
    globalRevision: 10,
    timestampMs: 1600,
  });
  assert.equal(res.effect.kind, 'none');
  assert.deepEqual(res.state.runs[0].workingRoleIds, ['backend']);
  assert.equal(res.state.runs[0].tokensTotal, 550);
  assert.equal(res.state.activeRunDetail.run.tokensTotal, 550);
  state = res.state;

  // 4. DecisionRequested & DecisionResolved update standingApprovals in-place and request only refresh_run_detail
  const decisionPost = makePost(4, {
    authorRole: 'tech-lead',
    kind: 'decision',
    decision: {
      decisionId: 'board:decision:run_1:4',
      question: 'Ship optimization?',
      whyAsking: 'User gate',
      options: [{ id: 'yes', label: 'Yes' }],
    },
  });
  res = applyBoardDelta(state, {
    type: 'DecisionRequested',
    runId: 'run_1',
    post: decisionPost,
    decision: {
      decisionId: 'board:decision:run_1:4',
      runId: 'run_1',
      runTitle: 'Run 1',
      projectId: 'proj_1',
      seq: 4,
      authorRole: 'tech-lead',
      authorClient: 'antigravity',
      spec: decisionPost.decision,
      createdAtMs: 1700,
    },
    globalRevision: 11,
    timestampMs: 1700,
  });
  assert.deepEqual(res.effect, { kind: 'refresh_run_detail', runId: 'run_1' });
  assert.equal(res.state.runs[0].status, 'waiting_decision');
  assert.equal(res.state.projection.standingApprovals.length, 1);
  state = res.state;

  res = applyBoardDelta(state, {
    type: 'DecisionResolved',
    runId: 'run_1',
    seq: 4,
    decisionId: 'board:decision:run_1:4',
    resolution: {
      decidedAtMs: 1800,
      decidedBySurface: 'hub',
      selectedOptionIds: ['yes'],
      replySeq: 5,
    },
    replyPost: makePost(5, { body: 'Yes', replyToSeq: 4 }),
    globalRevision: 12,
    timestampMs: 1800,
  });
  assert.deepEqual(res.effect, { kind: 'refresh_run_detail', runId: 'run_1' });
  assert.equal(res.state.runs[0].status, 'running');
  assert.equal(res.state.projection.standingApprovals.length, 0);
  assert.equal(res.state.activeRunDetail.activeDecisions.length, 0);
  state = res.state;

  // 5. StageAdvanced requests refresh_run_detail on active run, none on background run
  res = applyBoardDelta(state, {
    type: 'StageAdvanced',
    runId: 'run_1',
    fromStageId: 'scope',
    toStageId: 'impl',
    stageEpoch: 2,
    stageStartedSeq: 5,
    runStatus: 'running',
    globalRevision: 13,
    timestampMs: 1900,
  });
  assert.deepEqual(res.effect, { kind: 'refresh_run_detail', runId: 'run_1' });
  assert.equal(res.state.runs[0].currentStageTitle, '2. 并行研发');
  assert.equal(res.state.runs[0].stageIndex, 2);
  state = res.state;

  res = applyBoardDelta(state, {
    type: 'StageAdvanced',
    runId: 'run_2',
    fromStageId: 'scope',
    toStageId: 'impl',
    stageEpoch: 2,
    stageStartedSeq: 2,
    runStatus: 'running',
    globalRevision: 14,
    timestampMs: 1950,
  });
  assert.equal(res.effect.kind, 'none');
  state = res.state;

  // 6. Structural boundaries: already-loaded RunCreated is no-op; unknown runId / SnapshotReset triggers refresh_all
  assert.equal(
    applyBoardDelta(state, {
      type: 'RunCreated',
      run: state.activeRunDetail.run,
      members: state.activeRunDetail.members,
      specPost: null,
      globalRevision: 15,
      timestampMs: 2000,
    }).effect.kind,
    'none',
  );
  assert.equal(
    applyBoardDelta(state, {
      type: 'PostCreated',
      runId: 'run_unknown',
      post: makePost(1, { runId: 'run_unknown' }),
      globalRevision: 16,
      timestampMs: 2050,
    }).effect.kind,
    'refresh_all',
  );
  assert.equal(
    applyBoardDelta(state, {
      type: 'SnapshotReset',
      reason: 'demo_reset',
      globalRevision: 17,
      timestampMs: 2100,
    }).effect.kind,
    'refresh_all',
  );
});

test('MCP Apps event-driven wakeup gates ui/message by hostCapabilities and deduplicates per external awaiting seq', async () => {
  const { McpAppPostMessageTransport, resolveExternalCoordinatorWakeup } =
    await import('../src/api/transport.ts');

  const createTransportWithCapabilities = (hostCapabilities) => {
    const listeners = new Set();
    const sent = [];
    let timers = 0;
    const fakeParent = {
      postMessage(msg) {
        sent.push(msg);
        if (msg.method === 'ui/initialize') {
          queueMicrotask(() => {
            for (const fn of listeners) {
              fn({
                source: fakeParent,
                data: {
                  jsonrpc: '2.0',
                  id: msg.id,
                  result: {
                    protocolVersion: '2026-01-26',
                    hostCapabilities,
                    hostContext: { theme: 'dark' },
                  },
                },
              });
            }
          });
        } else if (msg.method === 'ui/message') {
          queueMicrotask(() => {
            for (const fn of listeners) {
              fn({
                source: fakeParent,
                data: { jsonrpc: '2.0', id: msg.id, result: {} },
              });
            }
          });
        }
      },
    };
    const fakeWin = {
      parent: fakeParent,
      innerWidth: 440,
      innerHeight: 720,
      document: {
        documentElement: {
          clientWidth: 440,
          style: { setProperty() {} },
          classList: { add() {}, remove() {} },
          dataset: {},
        },
      },
      addEventListener(type, fn) {
        if (type === 'message') listeners.add(fn);
      },
      removeEventListener(type, fn) {
        if (type === 'message') listeners.delete(fn);
      },
      requestAnimationFrame: () => 1,
      cancelAnimationFrame: () => {},
      setTimeout: () => ++timers,
      clearTimeout: () => {},
    };
    return { transport: new McpAppPostMessageTransport(fakeWin), sent };
  };

  // Without hostCapabilities.message -> disabled and sends zero ui/message RPCs
  const noCap = createTransportWithCapabilities({});
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(noCap.transport.canSendHostMessage(), false);
  assert.equal(await noCap.transport.sendHostMessage('wake'), false);
  assert.equal(noCap.sent.some((m) => m.method === 'ui/message'), false);
  noCap.transport.dispose();

  // With hostCapabilities.message -> sends MCP Apps SEP-1865 ui/message payload
  const withCap = createTransportWithCapabilities({ message: { text: {} } });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(withCap.transport.canSendHostMessage(), true);
  assert.equal(await withCap.transport.sendHostMessage('[Whiteboard] #4 待核对'), true);
  const msgCall = withCap.sent.find((m) => m.method === 'ui/message');
  assert.ok(msgCall);
  assert.deepEqual(msgCall.params, {
    role: 'user',
    content: [{ type: 'text', text: '[Whiteboard] #4 待核对' }],
  });
  withCap.transport.dispose();

  // resolveExternalCoordinatorWakeup deduplication & state guards
  const panel = {
    token: 'a'.repeat(64),
    runId: 'run_wake',
    client: 'antigravity',
    sessionId: 'conv-1',
  };
  const makeDetail = (overrides = {}) => ({
    run: { runId: 'run_wake', status: 'running', ...(overrides.run ?? {}) },
    members: overrides.members ?? [
      {
        roleId: 'tech-lead',
        executionMode: 'external',
        participantKey: 'antigravity:conv-1',
        sessionState: 'idle',
        lastPulledSeq: 2,
        pointPulledSeqs: [],
        awaitingExternalSeq: 4,
      },
    ],
    posts: overrides.posts ?? [
      { seq: 4, authorRole: 'backend', summary: '后端优化完成', body: '详细正文' },
    ],
  });

  const woken = new Map();
  // Working external coordinator is never interrupted
  assert.equal(
    resolveExternalCoordinatorWakeup({
      detail: makeDetail({
        members: [{
          roleId: 'tech-lead', executionMode: 'external', participantKey: 'antigravity:conv-1',
          sessionState: 'working', lastPulledSeq: 2, pointPulledSeqs: [], awaitingExternalSeq: 4,
        }],
      }),
      panel,
      isReconnectCatchup: false,
      lastWokenSeqByRun: woken,
    }),
    null,
  );
  // Reconnect catchup & non-running status are suppressed
  assert.equal(
    resolveExternalCoordinatorWakeup({
      detail: makeDetail(),
      panel,
      isReconnectCatchup: true,
      lastWokenSeqByRun: woken,
    }),
    null,
  );
  assert.equal(
    resolveExternalCoordinatorWakeup({
      detail: makeDetail({ run: { status: 'waiting_decision' } }),
      panel,
      isReconnectCatchup: false,
      lastWokenSeqByRun: woken,
    }),
    null,
  );
  // Idle external coordinator with new awaitingExternalSeq wakes once with concise brief
  const first = resolveExternalCoordinatorWakeup({
    detail: makeDetail(),
    panel,
    isReconnectCatchup: false,
    lastWokenSeqByRun: woken,
  });
  assert.ok(first);
  assert.equal(first.seq, 4);
  assert.equal(first.roleId, 'tech-lead');
  assert.match(first.message, /#4.*@backend.*后端优化完成.*whiteboard_read/);

  // Same seq does not fire a second time
  woken.set(first.runId, first.seq);
  assert.equal(
    resolveExternalCoordinatorWakeup({
      detail: makeDetail(),
      panel,
      isReconnectCatchup: false,
      lastWokenSeqByRun: woken,
    }),
    null,
  );
  // Already-pulled seq does not wake even if seq is higher
  assert.equal(
    resolveExternalCoordinatorWakeup({
      detail: makeDetail({
        members: [{
          roleId: 'tech-lead', executionMode: 'external', participantKey: 'antigravity:conv-1',
          sessionState: 'idle', lastPulledSeq: 6, pointPulledSeqs: [], awaitingExternalSeq: 6,
        }],
      }),
      panel,
      isReconnectCatchup: false,
      lastWokenSeqByRun: woken,
    }),
    null,
  );
  // Newer unpulled seq wakes cleanly
  const second = resolveExternalCoordinatorWakeup({
    detail: makeDetail({
      members: [{
        roleId: 'tech-lead', executionMode: 'external', participantKey: 'antigravity:conv-1',
        sessionState: 'idle', lastPulledSeq: 4, pointPulledSeqs: [], awaitingExternalSeq: 7,
      }],
      posts: [{ seq: 7, authorRole: 'reviewer', summary: '审查通过', body: 'LGTM' }],
    }),
    panel,
    isReconnectCatchup: false,
    lastWokenSeqByRun: woken,
  });
  assert.ok(second);
  assert.equal(second.seq, 7);
  assert.match(second.message, /#7.*@reviewer.*审查通过/);
});

test('capability Swarm UI helpers isolate role vs capability kinds, order presets, reconcile style switches, and derive model aliases', async () => {
  const {
    DEFAULT_ROLE_PROFILES,
    DEFAULT_WORKFLOW_PRESETS,
    resolveSwarmStyle,
    profileKindForStyle,
  } = await import('@whiteboard/protocol');
  const {
    CAPABILITY_BETA_BADGE_TEXT,
    CAPABILITY_BETA_FULL_LABEL,
    countWorkflowExperts,
    deriveCapabilityAliasFromModel,
    filterRolesByKind,
    filterRolesForWorkflow,
    getSwarmStyleLabel,
    getWorkflowPoolRoleIds,
    isCapabilityWorkflow,
    orderWorkflowPresets,
    reconcileSwarmStyleSelection,
    suggestUniqueCapabilityRoleId,
  } = await import('../src/api/swarmUi.ts');
  const {
    formatReasoningEffortLabel,
    getRoleDisplayName,
    parseRoleInstance,
    resolveRoleProfile,
  } = await import('../src/api/format.ts');

  const swarmAuto = DEFAULT_WORKFLOW_PRESETS.find((w) => w.presetId === 'swarm-auto');
  const swarmCap = DEFAULT_WORKFLOW_PRESETS.find((w) => w.presetId === 'swarm-capability');
  assert.ok(swarmAuto);
  assert.ok(swarmCap);

  // 1. resolveSwarmStyle & profileKindForStyle
  assert.equal(resolveSwarmStyle(swarmAuto), 'roles');
  assert.equal(resolveSwarmStyle({ mode: 'swarm' }), 'roles');
  assert.equal(resolveSwarmStyle(swarmCap), 'capability');
  assert.equal(resolveSwarmStyle({ mode: 'pipeline' }), null);
  assert.equal(profileKindForStyle('roles'), 'role');
  assert.equal(profileKindForStyle('capability'), 'capability');
  assert.equal(isCapabilityWorkflow(swarmCap), true);
  assert.equal(isCapabilityWorkflow(swarmAuto), false);
  assert.equal(getSwarmStyleLabel('roles'), '岗位编排');
  assert.equal(getSwarmStyleLabel('capability'), '能力编排');
  assert.equal(CAPABILITY_BETA_BADGE_TEXT, 'Beta');
  assert.match(CAPABILITY_BETA_FULL_LABEL, /Beta/);

  // 2. Kind splitting & expert counting (must NEVER cross-count role vs capability)
  const roleCards = filterRolesByKind(DEFAULT_ROLE_PROFILES, 'role');
  const capCards = filterRolesByKind(DEFAULT_ROLE_PROFILES, 'capability');
  assert.equal(roleCards.length, 6);
  assert.equal(capCards.length, 5);
  assert.deepEqual(
    roleCards.map((r) => r.roleId),
    ['tech-lead', 'backend', 'frontend', 'reviewer', 'investigator', 'advisor'],
  );
  assert.equal(getRoleDisplayName('advisor', DEFAULT_ROLE_PROFILES), '顾问');
  assert.equal(getRoleDisplayName('advisor-1', DEFAULT_ROLE_PROFILES), '顾问 #1');
  assert.deepEqual(
    capCards.map((r) => r.roleId),
    ['neon', 'astra', 'carbon', 'sol', 'terra'],
  );

  // Legacy role without explicit `kind` defaults to 'role'
  const legacyCustomRole = {
    ...roleCards[0],
    roleId: 'devops',
    title: '运维工程师',
    kind: undefined,
    builtin: false,
  };
  const customCapCard = {
    ...capCards[0],
    roleId: 'opus',
    title: 'Claude Opus 5.5',
    kind: 'capability',
    client: 'claude',
    model: 'claude-opus-5-5',
    builtin: false,
  };
  const mixedRoles = [...DEFAULT_ROLE_PROFILES, legacyCustomRole, customCapCard];

  assert.equal(countWorkflowExperts(swarmAuto, mixedRoles), 7); // 6 builtin roles + devops
  assert.equal(countWorkflowExperts(swarmCap, mixedRoles), 6); // 5 builtin caps + opus
  assert.equal(filterRolesForWorkflow(mixedRoles, swarmAuto).length, 7);
  assert.equal(filterRolesForWorkflow(mixedRoles, swarmCap).length, 6);
  assert.equal(
    filterRolesForWorkflow(mixedRoles, { mode: 'pipeline' }).length,
    mixedRoles.length,
  );

  // Disabling a capability card affects only capability count, never roles count
  const withDisabledCap = mixedRoles.map((r) =>
    r.roleId === 'terra' ? { ...r, enabled: false } : r,
  );
  assert.equal(countWorkflowExperts(swarmAuto, withDisabledCap), 7);
  assert.equal(countWorkflowExperts(swarmCap, withDisabledCap), 5);

  // Custom non-includeAll pool filters out mismatched kinds
  const customCapPreset = {
    ...swarmCap,
    presetId: 'custom-cap',
    includeAllEnabledRoles: false,
    coordinatorRoleId: 'neon',
    stages: [
      {
        id: 'swarm-collab',
        title: '能力编排',
        roleIds: ['neon', 'astra', 'backend', 'reviewer'],
        handoff: 'user_gate',
      },
    ],
  };
  assert.deepEqual(getWorkflowPoolRoleIds(customCapPreset, mixedRoles), [
    'neon',
    'astra',
  ]);
  assert.equal(countWorkflowExperts(customCapPreset, mixedRoles), 2);

  // 3. Preset ordering: swarm-auto first, swarm-capability second, custom pipeline last
  const customPipeline = {
    presetId: 'my-pipe',
    name: '自定义流水线',
    builtin: false,
    mode: 'pipeline',
    maxAutonomousTurns: 12,
    stages: [],
  };
  const ordered = orderWorkflowPresets([customPipeline, swarmCap, swarmAuto]);
  assert.deepEqual(
    ordered.map((w) => w.presetId),
    ['swarm-auto', 'swarm-capability', 'my-pipe'],
  );

  // 4. Switching swarmStyle clears mismatched coordinator & stage pool selections
  const toCap = reconcileSwarmStyleSelection(
    'capability',
    'tech-lead',
    ['tech-lead', 'backend', 'reviewer'],
    mixedRoles,
  );
  assert.equal(toCap.coordinatorRoleId, '');
  assert.deepEqual(toCap.poolRoleIds, []);

  const toRoles = reconcileSwarmStyleSelection(
    'roles',
    'neon',
    ['neon', 'astra', 'backend'],
    mixedRoles,
  );
  assert.equal(toRoles.coordinatorRoleId, '');
  assert.deepEqual(toRoles.poolRoleIds, ['backend']);

  const stayCap = reconcileSwarmStyleSelection(
    'capability',
    'astra',
    ['astra', 'sol', 'tech-lead'],
    mixedRoles,
  );
  assert.equal(stayCap.coordinatorRoleId, 'astra');
  assert.deepEqual(stayCap.poolRoleIds, ['astra', 'sol']);

  // 5. Auto-generated short capability roleId alias from model name
  assert.equal(deriveCapabilityAliasFromModel('gemini-4-neon'), 'neon');
  assert.equal(deriveCapabilityAliasFromModel('gpt-6.2-astra'), 'astra');
  assert.equal(deriveCapabilityAliasFromModel('gpt-6.2-sol'), 'sol');
  assert.equal(deriveCapabilityAliasFromModel('gpt-6.1-terra'), 'terra');
  assert.equal(deriveCapabilityAliasFromModel('gemini-4-carbon-high'), 'carbon');
  assert.equal(deriveCapabilityAliasFromModel('claude-opus-5-5'), 'opus');
  assert.equal(
    deriveCapabilityAliasFromModel('anthropic/claude-sonnet-4-5-20250929'),
    'sonnet',
  );
  assert.equal(deriveCapabilityAliasFromModel('deepseek-reasoner'), 'reasoner');
  assert.equal(deriveCapabilityAliasFromModel('gpt-5.4'), 'gpt-5-4');
  assert.equal(
    suggestUniqueCapabilityRoleId('gemini-4-neon', ['neon', 'astra']),
    'neon_2',
  );
  assert.equal(
    suggestUniqueCapabilityRoleId('claude-opus-5-5', ['neon', 'astra']),
    'opus',
  );

  // 6. Capability clone display & profile resolution (`@neon-1`) + `ultra` effort label
  assert.deepEqual(parseRoleInstance('neon-1', DEFAULT_ROLE_PROFILES), {
    baseRoleId: 'neon',
    instanceNum: 1,
  });
  assert.equal(
    getRoleDisplayName('neon-1', DEFAULT_ROLE_PROFILES),
    'Gemini 4 Neon #1',
  );
  assert.equal(
    resolveRoleProfile('neon-1', DEFAULT_ROLE_PROFILES, 'neon')?.model,
    'gemini-4-neon',
  );
  assert.equal(formatReasoningEffortLabel('ultra'), '极致 (Ultra)');

  // 7. Zero-Filter GPU Compositor Law check on segmented control CSS
  const css = fs.readFileSync(
    path.join(WEB_ROOT, 'src', 'styles', 'index.css'),
    'utf8',
  );
  const segSection = css.slice(css.indexOf('.m3-segmented-thumb'));
  assert.match(segSection, /transition:\s*transform/);
  assert.equal(
    /\.m3-segmented-[^{]+\{[^}]*(?:filter|backdrop-filter|box-shadow)/i.test(
      segSection,
    ),
    false,
  );
});
