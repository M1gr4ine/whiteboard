import assert from 'node:assert/strict';
import test from 'node:test';
import { BoardEngine, type DoorbellTransport } from '../src/index.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

test('chat-first blank session waits for user message, derives provisional title, and adopts agent sessionTitle once', () => {
  const wakes: Array<{ runId: string; roleId: string; throughSeq: number }> = [];
  const transport: DoorbellTransport = {
    async spawnSession(p) {
      wakes.push({ runId: p.runId, roleId: p.roleId, throughSeq: p.throughSeq });
      return { participantKey: `${p.client}:sess_${p.roleId}`, initialState: 'idle' };
    },
    async enqueueDoorbell(p) {
      wakes.push({ runId: p.runId, roleId: p.roleId, throughSeq: p.throughSeq });
    },
  };

  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  try {
    const started = engine.startRun({ presetId: 'swarm-auto' });
    assert.equal(started.ok, true);
    assert.equal(started.specPost, null);
    assert.equal(started.run.title, '新会话');
    assert.equal(started.run.titleAuto, true);
    assert.equal(started.run.nextSeq, 1);
    assert.equal(engine.getRunDetail(started.run.runId)!.posts.length, 0);
    assert.equal(wakes.length, 0, 'blank session must not wake any agent before user sends requirement');

    const runId = started.run.runId;
    const coordinatorId = started.preset.coordinatorRoleId ?? 'tech-lead';

    // User sends first requirement directly in chat
    const firstMsg = engine.post({
      runId,
      kind: 'note',
      text: '帮我把登录模块改成 OAuth2 + PKCE 流程，并补充单测\n额外约束：保持向后兼容',
    });
    assert.equal(firstMsg.posted, true);
    if (!firstMsg.posted) return;
    assert.equal(firstMsg.post.seq, 1);
    assert.equal(firstMsg.post.kind, 'note');
    assert.deepEqual(firstMsg.doorbellTargets, [coordinatorId]);

    const afterUser = engine.store.getRun(runId)!;
    assert.equal(afterUser.title, '帮我把登录模块改成 OAuth2 + PKCE 流程，并…');
    assert.equal(afterUser.titleAuto, true, 'provisional title stays auto so agent can summarize it');

    // Coordinator replies with a concise agent-summarized sessionTitle
    const agentReply = engine.post(
      {
        runId,
        kind: 'note',
        text: '收到，先拆解任务并安排开发。',
        sessionTitle: '「OAuth2 PKCE 登录重构」',
        asRoleId: coordinatorId,
      },
      undefined,
    );
    assert.equal(agentReply.posted, true);

    const afterAgent = engine.store.getRun(runId)!;
    assert.equal(afterAgent.title, 'OAuth2 PKCE 登录重构');
    assert.equal(afterAgent.titleAuto, false, 'agent sessionTitle locks titleAuto');

    // A later agent post with a different sessionTitle must NOT overwrite the locked title
    const secondReply = engine.post(
      {
        runId,
        kind: 'note',
        text: '补充进展',
        sessionTitle: '不应该覆盖的标题',
        asRoleId: coordinatorId,
      },
      undefined,
    );
    assert.equal(secondReply.posted, true);
    assert.equal(engine.store.getRun(runId)!.title, afterAgent.title);
  } finally {
    engine.close();
  }
});

test('manual rename locks titleAuto and askUser can auto-title an unnamed session', () => {
  const engine = new BoardEngine({ dbPath: ':memory:' });
  installLegacyPresets(engine);
  try {
    // 1. Manual rename locks titleAuto before agent replies
    const run1 = engine.startRun({ presetId: 'quick-fix' }).run;
    assert.equal(run1.titleAuto, true);
    engine.post({ runId: run1.runId, kind: 'note', text: '修复缓存穿透' });
    engine.updateRun(run1.runId, { title: '我手改的标题' });
    assert.equal(engine.store.getRun(run1.runId)!.titleAuto, false);

    engine.post({
      runId: run1.runId,
      kind: 'note',
      text: '已定位问题',
      sessionTitle: '缓存穿透修复',
      asRoleId: 'backend',
    });
    assert.equal(engine.store.getRun(run1.runId)!.title, '我手改的标题');

    // 2. First agent turn asking a clarifying question can also summarize title
    const run2 = engine.startRun({ presetId: 'quick-fix' }).run;
    engine.post({ runId: run2.runId, kind: 'note', text: '给报表页面加个导出功能' });
    const asked = engine.askUser({
      runId: run2.runId,
      question: '需要导出 CSV 还是 Excel？',
      whyAsking: '确认导出格式',
      options: [
        { id: 'csv', label: 'CSV' },
        { id: 'xlsx', label: 'Excel (.xlsx)' },
      ],
      sessionTitle: '报表导出功能',
      asRoleId: 'backend',
    });
    assert.equal(asked.ok, true);
    assert.equal(asked.decision.runTitle, '报表导出功能');
    assert.equal(engine.store.getRun(run2.runId)!.title, '报表导出功能');
    assert.equal(engine.store.getRun(run2.runId)!.titleAuto, false);
  } finally {
    engine.close();
  }
});
