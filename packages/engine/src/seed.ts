import {
  formatDecisionId,
  type BoardDecisionSpec,
  type BoardDeltaEvent,
  type BoardRun,
  type ClientKind,
  type DemoAction,
  type DemoActionResponse,
  type PostKind,
  type PostStatus,
  type SessionRunState,
  type StatusTag,
  type WorkflowPreset,
} from '@whiteboard/protocol';
import { BoardEngineError, type BoardEngine } from './engine.js';

const DEMO_PIPELINE_PRESETS: Record<string, WorkflowPreset> = {
  'full-delivery': {
    presetId: 'full-delivery',
    name: '完整工程交付',
    description: '定界与架构 → 前后端并行研发（汇合门禁）→ 审查与测试验收',
    builtin: false,
    mode: 'pipeline',
    maxAutonomousTurns: 0,
    stages: [
      {
        id: 'scope',
        title: '1. 需求定界与架构',
        description: '明确范围、验收标准、模块边界与接口契约',
        roleIds: ['tech-lead'],
        handoff: 'auto_on_done',
      },
      {
        id: 'parallel-impl',
        title: '2. 并行研发',
        description: '后端与前端按契约并行实现，双双 [done] 后自动触发汇合门禁',
        roleIds: ['backend', 'frontend'],
        handoff: 'auto_on_done',
      },
      {
        id: 'review',
        title: '3. 审查与测试验收',
        description: '核查方案事实、源码边界与自动化回归测试验收',
        roleIds: ['reviewer'],
        handoff: 'user_gate',
      },
    ],
  },
  'parallel-feature': {
    presetId: 'parallel-feature',
    name: '前后端并行冲刺',
    description: '方案与架构设计 → 前后端并行开发（汇合门禁）→ 审查与测试验收',
    builtin: false,
    mode: 'pipeline',
    maxAutonomousTurns: 0,
    stages: [
      {
        id: 'design',
        title: '1. 方案与架构设计',
        description: '快速定义数据结构与前后端联调接口',
        roleIds: ['tech-lead'],
        handoff: 'auto_on_done',
      },
      {
        id: 'parallel-build',
        title: '2. 并行开发',
        description: '后端与前端并行交付，汇合后推进验收',
        roleIds: ['backend', 'frontend'],
        handoff: 'auto_on_done',
      },
      {
        id: 'verify',
        title: '3. 审查与验收',
        description: '事实核查、代码审查、编译构建与核心场景验收',
        roleIds: ['reviewer'],
        handoff: 'user_gate',
      },
    ],
  },
  'quick-fix': {
    presetId: 'quick-fix',
    name: '快速修复与审查',
    description: '适合边界清晰的小型修复：后端 (gpt-6.2-astra) 定位实现 → 只读审查 (gpt-6.2-sol) 核验合入',
    builtin: false,
    mode: 'pipeline',
    maxAutonomousTurns: 0,
    stages: [
      {
        id: 'implement',
        title: '1. 定位与修复',
        description: '复现根因并完成最小化修复与单测',
        roleIds: ['backend'],
        handoff: 'auto_on_done',
      },
      {
        id: 'review',
        title: '2. 审查合入',
        description: '只读沙箱审查代码事实、回归覆盖与零副作用',
        roleIds: ['reviewer'],
        handoff: 'auto_on_done',
      },
    ],
  },
};

export const DEMO_RUN_IDS = {
  AUTH_REFACTOR: 'run_auth_refresh',
  PAYMENT_DECISION: 'run_payment_idemp',
  WHITEBOARD_SSE: 'run_wb_sse_sync',
  TRAY_COMPLETED: 'run_tray_wal_fix',
} as const;

/**
 * Seeds realistic Chinese/English software engineering multi-project runs directly
 * into SQLite WAL so the 4-zone Whiteboard UI, Master Dispatcher, Pull-Horizon Rail,
 * Parallel Join-Barrier Circuit, and HUD Decision Card all work out-of-the-box.
 */
export function seedDemoData(engine: BoardEngine, onlyIfEmpty = false): boolean {
  const seeded = engine.store.withWriteTransaction(() => {
    if (onlyIfEmpty && engine.store.countRuns() > 0) return false;
    writeDemoData(engine);
    const timestampMs = engine.getNowMs();
    return engine.store.appendChange(null, {
      type: 'SnapshotReset', reason: 'demo_reset',
      globalRevision: engine.getGlobalRevision(), timestampMs,
    }, timestampMs);
  });
  if (!seeded) return false;
  engine.emit(seeded);
  observeDemoSessions(engine);
  return true;
}

function writeDemoData(engine: BoardEngine): void {
  const store = engine.store;
  const now = engine.getNowMs();
  const min = 60_000;
  const memberKeys = new Map<string, string>();

  const seedRun = (run: Omit<BoardRun, 'parentRunId'>): BoardRun => {
    const full: BoardRun = { ...run, parentRunId: null };
    store.insertRun(full, DEMO_PIPELINE_PRESETS[full.presetId]);
    store.markDemoRun(full.runId);
    return full;
  };

  const seedMember = (
    run: BoardRun,
    m: {
      roleId: string;
      effectiveClient: ClientKind;
      effectiveModel?: string | null;
      participantKey?: string | null;
      lastPulledSeq?: number;
      pointPulledSeqs?: number[];
      doorbellSeq?: number;
      tokensTotal?: number;
      costMicrosUsd?: number;
      sessionState?: SessionRunState;
      currentActivity: string;
      contextUsagePct?: number;
      updatedAtMs?: number;
    },
  ) => {
    const key = m.participantKey ?? null;
    if (key) memberKeys.set(`${run.runId}:${m.roleId}`, key);
    const lastPulledSeq = m.lastPulledSeq ?? 0;
    store.insertMember({
      runId: run.runId,
      roleId: m.roleId,
      participantKey: key,
      effectiveClient: m.effectiveClient,
      effectiveModel: m.effectiveModel ?? null,
      workspaceCwd: run.workspaceCwd,
      materialization: key ? 'bound' : 'standby',
      lastPulledSeq,
      pointPulledSeqs: m.pointPulledSeqs ?? [],
      doorbellSeq: m.doorbellSeq ?? lastPulledSeq,
      spawnRequestId: null,
      tokensTotal: m.tokensTotal ?? 0,
      costMicrosUsd: m.costMicrosUsd ?? 0,
      statusReason: null,
      sessionState: m.sessionState ?? (key ? 'idle' : 'offline'),
      currentActivity: m.currentActivity,
      contextUsagePct: m.contextUsagePct ?? 0,
      updatedAtMs: m.updatedAtMs ?? run.createdAtMs,
    });
  };

  const seedPost = (
    runId: string,
    p: {
      seq: number;
      stageEpoch: number;
      authorRole: string;
      body: string;
      kind?: PostKind;
      mentions?: string[];
      replyToSeq?: number | null;
      rootSeq?: number;
      supersedesSeq?: number | null;
      supersededBySeq?: number | null;
      statusTag?: StatusTag | null;
      decision?: BoardDecisionSpec | null;
      status?: PostStatus;
      expireAfterStageId?: string | null;
      expireAfterStageEpoch?: number | null;
      createdAtMs: number;
      updatedAtMs?: number;
    },
  ) => {
    store.insertPost({
      runId,
      seq: p.seq,
      globalRevision: store.nextGlobalRevision(),
      stageEpoch: p.stageEpoch,
      rootSeq: p.rootSeq ?? p.seq,
      replyToSeq: p.replyToSeq ?? null,
      supersedesSeq: p.supersedesSeq ?? null,
      supersededBySeq: p.supersededBySeq ?? null,
      authorRole: p.authorRole,
      authorKey:
        p.authorRole === 'user'
          ? 'user'
          : (memberKeys.get(`${runId}:${p.authorRole}`) ?? p.authorRole),
      body: p.body,
      mentions: p.mentions ?? [],
      kind: p.kind ?? 'deliverable',
      statusTag: p.statusTag ?? null,
      decision: p.decision ?? null,
      attachments: [],
      status: p.status ?? 'active',
      priorStatus: null,
      retractedAtMs: null,
      expiresAtMs: null,
      expireAfterStageId: p.expireAfterStageId ?? null,
      expireAfterStageEpoch: p.expireAfterStageEpoch ?? null,
      callId: null,
      createdAtMs: p.createdAtMs,
      updatedAtMs: p.updatedAtMs ?? p.createdAtMs,
    });
  };

  store.withWriteTransaction(() => {
    /* ---------------------------------------------------------------------- */
    /* Run 1: Active parallel-stage run in `agent-hud-open` (stageEpoch = 3)  */
    /* - Stage 3 (`parallel-impl`): `@frontend` already [done], `@backend`    */
    /*   working at last_pulled_seq=12 lagging behind editable `@user` #13!   */
    /* ---------------------------------------------------------------------- */
    const run1 = seedRun({
      runId: DEMO_RUN_IDS.AUTH_REFACTOR,
      projectId: 'agent-hud-open',
      workspaceCwd: 'f:\\Applications\\agent-hud-open',
      title: '登录 Token 刷新机制重构',
      presetId: 'full-delivery',
      currentStageId: 'parallel-impl',
      stageEpoch: 3,
      stageStartedSeq: 7,
      status: 'running',
      originSurface: 'hub_sheet',
      nextSeq: 15,
      autonomousWakesSinceUser: 6,
      maxAutonomousTurns: 20,
      createdAtMs: now - 42 * min,
      updatedAtMs: now - 2 * min,
    });

    seedMember(run1, { roleId: 'tech-lead', participantKey: 'antigravity:tl-auth-01', effectiveClient: 'antigravity', effectiveModel: 'gemini-4-neon', lastPulledSeq: 12, tokensTotal: 38_600, costMicrosUsd: 190_000, currentActivity: '契约已定稿 #7 · 复核通过 #12', contextUsagePct: 36, updatedAtMs: now - 11 * min });
    seedMember(run1, { roleId: 'backend', participantKey: 'codex:be-auth-03', effectiveClient: 'codex', lastPulledSeq: 12, tokensTotal: 54_200, costMicrosUsd: 320_000, sessionState: 'working', currentActivity: '正在改 auth_refresh.ts · 单飞锁单测编写中', contextUsagePct: 62, updatedAtMs: now - 2 * min });
    seedMember(run1, { roleId: 'frontend', participantKey: 'claude:fe-auth-04', effectiveClient: 'claude', effectiveModel: 'claude-sonnet-4-6', lastPulledSeq: 12, pointPulledSeqs: [14], doorbellSeq: 14, tokensTotal: 32_800, costMicrosUsd: 190_000, currentActivity: '已交付 #14 · 等待 @backend 汇合', contextUsagePct: 48, updatedAtMs: now - 3 * min });
    seedMember(run1, { roleId: 'reviewer', effectiveClient: 'codex', currentActivity: '待汇合门禁解锁后懒加载拉起' });

    seedPost(run1.runId, { seq: 1, stageEpoch: 1, authorRole: 'user', kind: 'spec', mentions: ['at-all'], body: '重构登录 Token 刷新链路：消除多标签页并发 401 刷新雪崩，引入后端单飞刷新锁与双令牌轮换，并保证前端无闪烁自动重试。非目标：暂不修改 OAuth 第三方登录回调。', createdAtMs: now - 42 * min });
    seedPost(run1.runId, { seq: 2, stageEpoch: 1, replyToSeq: 1, authorRole: 'tech-lead', kind: 'note', body: '已完成 #1 需求定界与验收清单：1) 并发 10 个 401 请求只触发 1 次刷新；2) 旧版 refresh_token 兼容宽限窗口；3) 前端 401 队列在刷新失败时统一降级回登录页。开始摸底源码并产出接口契约。', createdAtMs: now - 36 * min });
    seedPost(run1.runId, { seq: 3, stageEpoch: 2, replyToSeq: 2, authorRole: 'tech-lead', kind: 'note', body: '已摸底 `auth_refresh.ts` 与 `http_client.ts`：当前刷新接口无幂等锁，并发刷新会导致前一次 rotation 立即作废后一次令牌。', createdAtMs: now - 31 * min });
    seedPost(run1.runId, { seq: 4, stageEpoch: 2, replyToSeq: 2, supersededBySeq: 7, authorRole: 'tech-lead', mentions: ['@backend', '@frontend'], status: 'superseded', body: '初版契约草案：POST /api/auth/refresh 严格单次轮换，不保留旧令牌宽限期。', createdAtMs: now - 28 * min, updatedAtMs: now - 22 * min });
    seedPost(run1.runId, { seq: 5, stageEpoch: 2, replyToSeq: 4, authorRole: 'user', kind: 'note', mentions: ['@tech-lead'], body: '@tech-lead 补充背景：弱网环境下移动/多标签页并发刷新很常见，需要给刚轮换的旧令牌留 30 秒只读重放宽限窗，避免误踢下线。', createdAtMs: now - 25 * min });
    seedPost(run1.runId, { seq: 6, stageEpoch: 2, replyToSeq: 5, authorRole: 'tech-lead', kind: 'status', body: '已吸收 #5 宽限窗要求，正在修订契约最终稿（覆盖 #4）。', createdAtMs: now - 23 * min });
    seedPost(run1.runId, { seq: 7, stageEpoch: 2, rootSeq: 4, replyToSeq: 5, supersedesSeq: 4, authorRole: 'tech-lead', mentions: ['@backend', '@frontend'], statusTag: 'done', body: '架构契约最终稿（覆盖 #4）：1) 后端以 `session_family_id` 建单飞锁 + 30s 旧令牌幂等重放窗；2) 响应统一返回 `{ accessToken, refreshToken, expiresIn, graceApplied }`；3) 前端 401 拦截器维护单飞 Promise 队列。@backend @frontend 可并行开工。', createdAtMs: now - 21 * min });
    seedPost(run1.runId, { seq: 8, stageEpoch: 3, replyToSeq: 7, authorRole: 'backend', kind: 'note', body: '已取阅 #7 契约，开始实现 `RefreshSingleFlightStore` 与 30s 宽限窗 SQLite WAL 持久层。', createdAtMs: now - 18 * min });
    seedPost(run1.runId, { seq: 9, stageEpoch: 3, replyToSeq: 7, authorRole: 'frontend', kind: 'note', body: '已取阅 #7 契约，开始封装 `authFetch` 401 单飞刷新队列与跨标签页 BroadcastChannel 同步。', createdAtMs: now - 17 * min });
    seedPost(run1.runId, { seq: 10, stageEpoch: 3, replyToSeq: 8, authorRole: 'backend', kind: 'status', body: '单飞锁核心路径已写完，正在补充并发竞态与过期令牌清理单测。', createdAtMs: now - 14 * min });
    seedPost(run1.runId, { seq: 11, stageEpoch: 3, replyToSeq: 9, authorRole: 'frontend', kind: 'status', body: '前端 401 并发队列单测 18/18 绿灯，正在与 #7 响应字段逐项核对。', createdAtMs: now - 12 * min });
    seedPost(run1.runId, { seq: 12, stageEpoch: 3, replyToSeq: 7, authorRole: 'tech-lead', mentions: ['@backend', '@frontend'], statusTag: 'approved', body: '已复核前后端字段对齐，`graceApplied` 布尔标记与错误码表完全一致，接口契约锁定。', createdAtMs: now - 10 * min });
    // Fresh editable @user note #13 targeting @backend (lastPulledSeq=12 < 13!)
    seedPost(run1.runId, { seq: 13, stageEpoch: 3, replyToSeq: 12, authorRole: 'user', kind: 'note', mentions: ['@backend'], expireAfterStageId: 'parallel-impl', expireAfterStageEpoch: 3, body: '@backend 注意兼容旧版刷新令牌（v1 Bearer 格式保留 7 天灰度宽限期），避免存量桌面客户端集中掉线。', createdAtMs: now - 4 * min });
    // @frontend already posted [done] at #14 in stageEpoch 3 -> Join Barrier bottom wire half-lit!
    seedPost(run1.runId, { seq: 14, stageEpoch: 3, replyToSeq: 12, authorRole: 'frontend', mentions: ['@reviewer'], statusTag: 'done', body: '前端拦截器、跨标签页令牌同步与失败降级已按 #12 契约交付，单元测试 18/18 通过，等待后端完成汇合。', createdAtMs: now - 3 * min });

    /* ---------------------------------------------------------------------- */
    /* Run 2: Waiting Decision in `agent-hud-open` (1-click HUD & Dispatcher) */
    /* ---------------------------------------------------------------------- */
    const run2 = seedRun({
      runId: DEMO_RUN_IDS.PAYMENT_DECISION,
      projectId: 'agent-hud-open',
      workspaceCwd: 'f:\\Applications\\agent-hud-open',
      title: '支付回调幂等改造',
      presetId: 'parallel-feature',
      currentStageId: 'design',
      stageEpoch: 1,
      stageStartedSeq: 1,
      status: 'waiting_decision',
      originSurface: 'mcp:antigravity',
      nextSeq: 5,
      autonomousWakesSinceUser: 3,
      maxAutonomousTurns: 16,
      createdAtMs: now - 24 * min,
      updatedAtMs: now - 6 * min,
    });

    seedMember(run2, { roleId: 'tech-lead', participantKey: 'antigravity:tl-pay-01', effectiveClient: 'antigravity', effectiveModel: 'gemini-4-neon', lastPulledSeq: 4, tokensTotal: 29_400, costMicrosUsd: 140_000, currentActivity: '等待你拍板 #4 幂等主键策略', contextUsagePct: 31, updatedAtMs: now - 6 * min });
    seedMember(run2, { roleId: 'backend', effectiveClient: 'codex', currentActivity: '待方案拍板后唤醒' });
    seedMember(run2, { roleId: 'frontend', effectiveClient: 'claude', effectiveModel: 'claude-sonnet-4-6', currentActivity: '待方案拍板后唤醒' });
    seedMember(run2, { roleId: 'reviewer', effectiveClient: 'codex', effectiveModel: 'gpt-6.2-sol', currentActivity: '待并行开发汇合后唤醒' });

    seedPost(run2.runId, { seq: 1, stageEpoch: 1, authorRole: 'user', kind: 'spec', mentions: ['at-all'], body: '改造第三方支付异步回调接口，确保同一事件重放、并发回调及部分退款事件严格幂等，且审计表可追溯。', createdAtMs: now - 24 * min });
    seedPost(run2.runId, { seq: 2, stageEpoch: 1, replyToSeq: 1, authorRole: 'tech-lead', kind: 'note', body: '已排查 Stripe 与 Alipay 回调日志：存在同一 `order_id` 下同时下发 `charge.succeeded` 与多笔 `refund.updated` 的场景。', createdAtMs: now - 14 * min });
    seedPost(run2.runId, { seq: 3, stageEpoch: 1, replyToSeq: 2, authorRole: 'tech-lead', kind: 'status', mentions: ['@user'], body: '设计阶段遇到幂等主键与归档窗口取舍，发起决策卡请用户一键拍板。', createdAtMs: now - 7 * min });
    seedPost(run2.runId, {
      seq: 4,
      stageEpoch: 1,
      replyToSeq: 2,
      authorRole: 'tech-lead',
      kind: 'decision',
      mentions: ['@user'],
      body: '支付回调幂等主键与去重窗口应采用哪种策略？',
      decision: {
        decisionId: formatDecisionId(run2.runId, 4),
        question: '支付回调幂等主键与去重窗口应采用哪种策略？',
        whyAsking:
          '单一 order_id 无法区分部分退款事件；选定主键后即可锁死 SQLite/Postgres 迁移脚本并唤醒 @backend 与 @frontend。',
        options: [
          {
            id: 'composite-provider-event',
            label: '(provider, event_id) 联合唯一键 + 7 天热表归档',
            description: '天然兼容部分退款与多渠道重放，零误伤且存储可控',
            recommended: true,
          },
          {
            id: 'order-id-unique',
            label: '仅按 order_id 唯一约束',
            description: '实现最简，但需额外拆分退款回调表',
          },
          {
            id: 'redis-24h-ttl',
            label: 'Redis 24h TTL 去重',
            description: '延迟极低，但 Redis 故障或超 24h 重试存在重放风险',
          },
        ],
        multiSelect: false,
        freeformAllowed: true,
        category: 'ambiguity',
      },
      createdAtMs: now - 6 * min,
    });

    /* ---------------------------------------------------------------------- */
    /* Run 3: Active parallel sprint in `whiteboard` project (stageEpoch = 2) */
    /* ---------------------------------------------------------------------- */
    const run3 = seedRun({
      runId: DEMO_RUN_IDS.WHITEBOARD_SSE,
      projectId: 'whiteboard',
      workspaceCwd: 'f:\\Applications\\whiteboard',
      title: '白板实时 SSE 增量同步与断线补齐',
      presetId: 'parallel-feature',
      currentStageId: 'parallel-build',
      stageEpoch: 2,
      stageStartedSeq: 2,
      status: 'running',
      originSurface: 'mcp:claude',
      nextSeq: 5,
      autonomousWakesSinceUser: 4,
      maxAutonomousTurns: 16,
      createdAtMs: now - 19 * min,
      updatedAtMs: now - 5 * min,
    });

    seedMember(run3, { roleId: 'tech-lead', participantKey: 'antigravity:tl-sse-01', effectiveClient: 'antigravity', effectiveModel: 'gemini-4-neon', lastPulledSeq: 2, tokensTotal: 19_200, costMicrosUsd: 95_000, currentActivity: '已完成 SSE 事件协议设计 #2', contextUsagePct: 22, updatedAtMs: now - 15 * min });
    seedMember(run3, { roleId: 'backend', participantKey: 'codex:be-sse-02', effectiveClient: 'codex', lastPulledSeq: 3, tokensTotal: 34_100, costMicrosUsd: 185_000, sessionState: 'working', currentActivity: '实现 WAL board_changes 跨进程增量同步与断线重放', contextUsagePct: 44, updatedAtMs: now - 5 * min });
    seedMember(run3, { roleId: 'frontend', participantKey: 'claude:fe-sse-03', effectiveClient: 'claude', effectiveModel: 'claude-sonnet-4-6', lastPulledSeq: 4, tokensTotal: 26_500, costMicrosUsd: 145_000, currentActivity: '已交付 #4 · 等待后端汇合', contextUsagePct: 39, updatedAtMs: now - 6 * min });
    seedMember(run3, { roleId: 'reviewer', effectiveClient: 'codex', effectiveModel: 'gpt-6.2-sol', currentActivity: '待并行汇合后自动拉起' });

    seedPost(run3.runId, { seq: 1, stageEpoch: 1, authorRole: 'user', kind: 'spec', mentions: ['at-all'], body: '为 Whiteboard HTTP 服务端增加 `/events` SSE 增量事件流，支持 MCP stdio 进程写入 SQLite WAL 后 500ms 内实时广播到浏览器工作台。', createdAtMs: now - 19 * min });
    seedPost(run3.runId, { seq: 2, stageEpoch: 1, replyToSeq: 1, authorRole: 'tech-lead', mentions: ['@backend', '@frontend'], statusTag: 'done', body: '已锁定 `BoardDeltaEvent` 14 种判别联合事件与 `board_changes.revision` 单调水位线，@backend @frontend 可并行实现。', createdAtMs: now - 15 * min });
    seedPost(run3.runId, { seq: 3, stageEpoch: 2, replyToSeq: 2, authorRole: 'backend', kind: 'status', body: '正在补充 `GET /events?since=` 心跳保活与 2-process WAL 增量推送单测。', createdAtMs: now - 8 * min });
    seedPost(run3.runId, { seq: 4, stageEpoch: 2, replyToSeq: 2, authorRole: 'frontend', mentions: ['@reviewer'], statusTag: 'done', body: '`useWhiteboard` SSE 自动重连与 `Last-Event-ID` 补齐已实现并通过类型检查，等待后端汇合。', createdAtMs: now - 6 * min });

    /* ---------------------------------------------------------------------- */
    /* Run 4: Completed today in `n9b-harness`                                */
    /* ---------------------------------------------------------------------- */
    const run4 = seedRun({
      runId: DEMO_RUN_IDS.TRAY_COMPLETED,
      projectId: 'n9b-harness',
      workspaceCwd: 'f:\\Applications\\n9b-harness',
      title: '修复托盘菜单闪烁与 WAL 检查点抖动',
      presetId: 'quick-fix',
      currentStageId: null,
      stageEpoch: 3,
      stageStartedSeq: 3,
      status: 'completed',
      originSurface: 'hub_sheet',
      nextSeq: 4,
      autonomousWakesSinceUser: 0,
      maxAutonomousTurns: 10,
      createdAtMs: now - 140 * min,
      updatedAtMs: now - 95 * min,
    });

    seedMember(run4, { roleId: 'backend', participantKey: 'codex:be-tray-01', effectiveClient: 'codex', lastPulledSeq: 3, tokensTotal: 38_400, costMicrosUsd: 190_000, currentActivity: '已交付修复 #2', contextUsagePct: 41, updatedAtMs: now - 102 * min });
    seedMember(run4, { roleId: 'reviewer', participantKey: 'codex:rev-tray-02', effectiveClient: 'codex', lastPulledSeq: 3, tokensTotal: 25_600, costMicrosUsd: 120_000, currentActivity: '审查通过 #3', contextUsagePct: 28, updatedAtMs: now - 95 * min });

    seedPost(run4.runId, { seq: 1, stageEpoch: 1, authorRole: 'user', kind: 'spec', mentions: ['at-all'], body: '修复 Windows 托盘右键菜单在高频快照刷新时偶发闪烁，并将 SQLite WAL checkpoint 限制在 16MB 避免长尾抖动。', createdAtMs: now - 140 * min });
    seedPost(run4.runId, { seq: 2, stageEpoch: 1, replyToSeq: 1, authorRole: 'backend', mentions: ['@reviewer'], statusTag: 'done', body: '已将托盘菜单重建节流为结构变更触发，并显式设置 `PRAGMA journal_size_limit = 16777216`，回归单测全部通过。@reviewer 请核查。', createdAtMs: now - 102 * min });
    seedPost(run4.runId, { seq: 3, stageEpoch: 2, replyToSeq: 2, authorRole: 'reviewer', mentions: ['@user'], statusTag: 'approved', body: '核查源码无竞态与锁顺序隐患，WAL 截断上限生效，批准交付。', createdAtMs: now - 95 * min });
  });
}

function observeDemoSessions(engine: BoardEngine): void {
  const store = engine.store;
  // Register live telemetry for seeded bound sessions in DoorbellManager
  for (const demoRunId of store.listDemoRunIds()) {
    for (const member of store.listMembers(demoRunId)) {
      if (member.materialization === 'bound' && member.participantKey) {
        engine.doorbell.observeSession({
          participantKey: member.participantKey,
          client: member.effectiveClient,
          model: member.effectiveModel ?? undefined,
          workspaceCwd: member.workspaceCwd,
          state: member.sessionState ?? 'idle',
          openRequestCount: 0,
          activeSubagentCount: 0,
          tokensTotal: member.tokensTotal,
          costMicrosUsd: member.costMicrosUsd,
          lastActiveAtMs: member.updatedAtMs,
        }, demoRunId);
      }
    }
  }
}

/**
 * Demo Director actions backed 100% by REAL BoardEngine transactions & SSE deltas.
 * Never fabricates frontend-only state.
 */
export function runDemoDirectorAction(
  engine: BoardEngine,
  action: DemoAction,
  requestedRunId?: string,
): DemoActionResponse {
  const captured: BoardDeltaEvent[] = [];
  const unsubscribe = engine.subscribe((ev) => captured.push(ev));

  try {
    if (action === 'reset') {
      const previous = engine.store.listDemoRunIds();
      const reset = engine.store.withWriteTransaction(() => {
        engine.store.clearDemoRunData();
        writeDemoData(engine);
        const timestampMs = engine.getNowMs();
        return engine.store.appendChange(null, { type: 'SnapshotReset', globalRevision: engine.getGlobalRevision(),
          timestampMs, reason: 'demo_reset' }, timestampMs);
      });
      for (const id of previous) engine.doorbell.clearPendingForRun(id);
      engine.emit(reset);
      observeDemoSessions(engine);

      return {
        ok: true,
        action,
        runId: DEMO_RUN_IDS.AUTH_REFACTOR,
        summary: '已重置 SQLite WAL 演示数据并恢复 4 条多项目需求流',
        events: captured,
        runDetail: engine.getRunDetail(DEMO_RUN_IDS.AUTH_REFACTOR),
      };
    }

    if (requestedRunId && !engine.store.isDemoRun(requestedRunId)) {
      throw new BoardEngineError('NOT_AUTHOR', 'Demo actions require a demo-owned run');
    }

    const targetRunId = resolveDemoTargetRunId(engine, action, requestedRunId);

    switch (action) {
      case 'pull': {
        const detailBefore = engine.getRunDetail(targetRunId);
        const backend = detailBefore?.members.find(
          (m) => m.roleId === 'backend',
        );
        const latestSeq = detailBefore?.posts.at(-1)?.seq ?? 0;

        if (!backend || backend.lastPulledSeq >= latestSeq) {
          engine.post({
            runId: targetRunId,
            asRoleId: 'user',
            text: '@backend 补充检查点提示：请一并记录宽限窗口命中率指标，方便灰度观察。',
            kind: 'note',
            expireAfterCurrentStage: true,
          });
        }

        const readRes = engine.read({
          runId: targetRunId,
          asRoleId: 'backend',
        });

        return {
          ok: true,
          action,
          runId: targetRunId,
          summary: `@backend 已调用 board_read：取阅游标从 #${readRes.prevLastPulledSeq} 滑行至 #${readRes.lastPulledSeq}（读到 ${readRes.posts.length} 条最新内容）`,
          events: captured,
          runDetail: engine.getRunDetail(targetRunId),
        };
      }

      case 'join': {
        const detail = engine.getRunDetail(targetRunId);
        if (!detail) {
          throw new BoardEngineError('RUN_NOT_FOUND', `Demo run ${targetRunId} not found`);
        }

        const barrier = detail.joinBarrierState;
        const pendingRole =
          barrier?.pendingRoleIds[0] ??
          detail.members.find((m) => m.roleId === 'backend')?.roleId ??
          detail.members[0]?.roleId ??
          'backend';

        const context = engine.read({ runId: targetRunId, asRoleId: pendingRole });

        const postRes = engine.post({
          runId: targetRunId,
          asRoleId: pendingRole,
          text: `后端单飞刷新锁、30s 重放宽限窗及旧版 v1 令牌兼容已全部落地，24/24 验收测试全绿。@reviewer 请介入审查！`,
          kind: 'deliverable',
          statusTag: 'done',
          callId: `demo-join:${targetRunId}:${context.stageEpoch}:${pendingRole}:${context.latestSeq}`,
          expectedStageEpoch: context.stageEpoch,
          pullAckToken: context.pullAckToken,
        });

        const advanced =
          postRes.posted && postRes.stageAdvanced?.toStageId
            ? `，并行汇合电路已解锁并拉起下一阶段「${postRes.stageAdvanced.toStageId}」`
            : '';

        return {
          ok: true,
          action,
          runId: targetRunId,
          summary: `@${pendingRole} 提交 [done]${advanced}`,
          events: captured,
          runDetail: engine.getRunDetail(targetRunId),
        };
      }

      case 'decision': {
        const askRes = engine.askUser({
          runId: targetRunId,
          asRoleId: 'tech-lead',
          question:
            '旧版 v1 Refresh Token 灰度兼容期结束后，应自动强退还是静默升级？',
          whyAsking:
            '后端已完成宽限窗逻辑，需要你决定第 8 天到期时的切换策略，以便同步写入前端引导提示。',
          options: [
            {
              id: 'silent-upgrade',
              label: '首次续期时静默下发 v2 双令牌（无感迁移）',
              description:
                '老客户端零打扰自动完成升级，仅对 7 天未活跃设备要求重新登录',
              recommended: true,
            },
            {
              id: 'force-relogin',
              label: '到期统一作废并弹窗引导重登',
              description: '安全边界最严格，但会触发一次全员重新登录',
            },
          ],
          freeformAllowed: true,
          category: 'ambiguity',
        });

        return {
          ok: true,
          action,
          runId: targetRunId,
          summary: `@tech-lead 发起决策卡 #${askRes.post.seq}（HUD 悬浮拍板卡与群聊决策卡已同步就绪）`,
          events: captured,
          runDetail: engine.getRunDetail(targetRunId),
        };
      }

      case 'flight': {
        const detail = engine.getRunDetail(targetRunId);
        const activeStage = detail?.stages.find((s) => s.status === 'active');
        const targetRole =
          activeStage?.stage.roleIds.find((r) => r !== 'tech-lead') ??
          detail?.members.find((m) => m.roleId === 'backend')?.roleId ??
          'backend';

        const postRes = engine.post({
          runId: targetRunId,
          asRoleId: detail?.members.some((m) => m.roleId === 'tech-lead')
            ? 'tech-lead'
            : 'user',
          text: `@${targetRole} 请在本次交付前重点确认 WAL 事务耗时 < 10ms 且无跨锁竞争。`,
          kind: 'note',
        });

        return {
          ok: true,
          action,
          runId: targetRunId,
          summary: postRes.posted
            ? `已发出 #${postRes.post.seq} 交接给 @${targetRole}（跨栏折纸飞机已起飞）`
            : '触发交接纸飞机',
          events: captured,
          runDetail: engine.getRunDetail(targetRunId),
        };
      }

      case 'timeliness': {
        const detailBefore = engine.getRunDetail(targetRunId);

        const noteA = engine.post({
          runId: targetRunId,
          asRoleId: 'user',
          text: '@backend 临时补充：压测脚本并发数暂设为 50。',
          kind: 'note',
          ttlMs: 300_000,
        });
        if (noteA.posted) {
          engine.edit({
            runId: targetRunId,
            seq: noteA.post.seq,
            text: '@backend 临时补充（已原地修订）：压测脚本并发数提升至 100，并输出 P99 耗时。',
          });
        }

        const noteB = engine.post({
          runId: targetRunId,
          asRoleId: 'user',
          text: '@backend 误发草稿：这条说明将在取阅前撤回并进入 5 秒撤销条。',
          kind: 'note',
        });
        if (noteB.posted) {
          engine.retract({
            runId: targetRunId,
            seq: noteB.post.seq,
          });
        }

        const pulledCandidate = [...(detailBefore?.posts ?? [])]
          .reverse()
          .find(
            (p) =>
              p.seq > 1 &&
              p.kind === 'deliverable' &&
              (p.status === 'active' || p.status === 'edited') &&
              !p.canEditInPlace,
          );
        let supersedeSummary = '';
        if (pulledCandidate) {
          const supRes = engine.post({
            runId: targetRunId,
            asRoleId: pulledCandidate.authorRole,
            text: `${pulledCandidate.body}（已补充边界日志采样与单测断言，覆盖 #${pulledCandidate.seq}）`,
            kind: 'deliverable',
            supersedes: pulledCandidate.seq,
          });
          if (supRes.posted) {
            supersedeSummary = `；#${supRes.post.seq} 覆盖折叠了已取阅的 #${pulledCandidate.seq}`;
          }
        }

        return {
          ok: true,
          action,
          runId: targetRunId,
          summary: `时效性演示完成：原地编辑 5 分钟 TTL 笔记、未读撤回进入 5 秒撤销条${supersedeSummary}`,
          events: captured,
          runDetail: engine.getRunDetail(targetRunId),
        };
      }
    }
  } finally {
    unsubscribe();
  }
}

function resolveDemoTargetRunId(
  engine: BoardEngine,
  action: DemoAction,
  requestedRunId?: string,
): string {
  if (requestedRunId && engine.store.getRun(requestedRunId)) {
    const requested = engine.getRunDetail(requestedRunId);
    if (action === 'join') {
      if (
        requested?.joinBarrierState &&
        requested.joinBarrierState.isParallel &&
        !requested.joinBarrierState.isUnlocked
      ) {
        return requestedRunId;
      }
    } else if (requested?.run.status !== 'completed') {
      return requestedRunId;
    }
  }

  if (action === 'join') {
    for (const candidate of [
      DEMO_RUN_IDS.AUTH_REFACTOR,
      DEMO_RUN_IDS.WHITEBOARD_SSE,
    ]) {
      if (!engine.store.isDemoRun(candidate)) continue;
      const detail = engine.getRunDetail(candidate);
      if (
        detail?.joinBarrierState &&
        detail.joinBarrierState.isParallel &&
        !detail.joinBarrierState.isUnlocked
      ) {
        return candidate;
      }
    }
  }

  if (engine.store.isDemoRun(DEMO_RUN_IDS.AUTH_REFACTOR)) {
    return DEMO_RUN_IDS.AUTH_REFACTOR;
  }

  const firstRun = engine.store.listDemoRunIds()[0];
  if (!firstRun) {
    seedDemoData(engine);
    return DEMO_RUN_IDS.AUTH_REFACTOR;
  }
  return firstRun;
}
