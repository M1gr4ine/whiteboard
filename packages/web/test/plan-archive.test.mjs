import assert from 'node:assert/strict';
import test from 'node:test';
import { proposalMarkdown } from '../src/api/exportMarkdown.ts';
import {
  archivePlanDelta, cleanupPlanArchive, getPlanArchiveSettings,
  isPlanArchiveWindow, setPlanArchiveSettings,
} from '../src/api/planArchive.ts';

const post = {
  runId: 'run_a', seq: 7, authorRole: 'system', kind: 'decision', status: 'active',
  body: '确认变更？', decision: {
    question: '确认变更？', whyAsking: '完整方案'.repeat(100),
    options: [{ id: 'ok', label: '继续', recommended: true, description: '保留历史' }],
  },
};
const created = (post) => ({ type: 'PostCreated', runId: post.runId, post, timestampMs: Date.now() });

test('only a desktop main window can access local plan archives', async t => {
  assert.equal(isPlanArchiveWindow(), false);
  t.after(() => { delete globalThis.window; });
  const calls = [];
  globalThis.window = { location: { pathname: '/', search: '' } };
  await archivePlanDelta(created(post));
  window.__TAURI_INTERNALS__ = { invoke: async cmd => calls.push(cmd) };
  for (const search of ['?mode=embed', '?mode=hud', '?runId=other']) {
    window.location.search = search;
    assert.equal(isPlanArchiveWindow(), false);
    await archivePlanDelta(created(post));
    await assert.rejects(cleanupPlanArchive(), /主窗口/);
  }
  assert.deepEqual(calls, []);
});

test('opt-in archive observes new or edited proposals across runs, independent of the active page', async t => {
  t.after(() => { delete globalThis.window; });
  const calls = [];
  const defaults = { enabled: false, location: 'app', retentionDays: 0 };
  const enabled = { enabled: true, location: 'documents', retentionDays: 30 };
  globalThis.window = {
    location: { pathname: '/', search: '' },
    __TAURI__: { core: { invoke: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'get_plan_archive_settings') return { ...defaults, directory: 'AutoPlans' };
      if (cmd === 'set_plan_archive_settings') {
        if (args.options.retentionDays === 7) throw new Error('保存失败');
        return { ...args.options, directory: 'Whiteboard-AutoPlans' };
      }
      if (cmd === 'cleanup_plan_archive') return 2;
      if (cmd !== 'archive_plan') assert.fail(cmd);
    } } },
  };
  await Promise.all([getPlanArchiveSettings(), archivePlanDelta(created(post))]);
  assert.deepEqual(calls.splice(0), [['get_plan_archive_settings', undefined]]);
  await setPlanArchiveSettings(enabled);
  assert.deepEqual(calls.splice(0), [['set_plan_archive_settings', { options: enabled }]]);
  await assert.rejects(setPlanArchiveSettings({ ...enabled, retentionDays: 7 }), /保存失败/);
  assert.equal((await getPlanArchiveSettings()).retentionDays, 30);
  calls.length = 0;
  for (const change of [
    { status: 'expired' }, { status: 'retracted' }, { status: 'superseded' },
    { isDeadChain: true }, { supersededBySeq: 8 }, { expiresAtMs: 1 }, { decision: null },
    { kind: 'note', body: 'a'.repeat(500) }, { kind: 'deliverable', body: '[done] ' + 'a'.repeat(180) },
  ]) await archivePlanDelta(created({ ...post, ...change }));
  for (const type of ['DecisionRequested', 'PostSuperseded', 'PostRetracted', 'SnapshotReset']) {
    await archivePlanDelta({ ...created(post), type });
  }
  await archivePlanDelta({ ...created(post), timestampMs: 1, isReconnectCatchup: true });
  assert.deepEqual(calls, []);
  await archivePlanDelta(created(post));
  const edited = { ...post, runId: 'run_b', kind: 'deliverable', decision: null, status: 'edited', body: 'a'.repeat(181) };
  await archivePlanDelta({ ...created(edited), type: 'PostEdited', isReconnectCatchup: true });
  assert.deepEqual(calls.splice(0), [post, edited].map(p => [
    'archive_plan', { runId: p.runId, seq: p.seq, markdown: proposalMarkdown(p) },
  ]));
  for (const body of ['a\nb\nc\nd\ne', '```ts\ncode', '<details>完整方案</details>']) {
    await archivePlanDelta(created({ ...edited, body }));
  }
  assert.equal(calls.splice(0).length, 3);
  assert.equal(await cleanupPlanArchive(), 2);
  await setPlanArchiveSettings(defaults);
  calls.length = 0;
  await archivePlanDelta(created(post));
  assert.deepEqual(calls, []);
});
