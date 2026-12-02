import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { parseAntigravityUsage } from '../src/usage/antigravity.js';
import { parseCodexUsage, selectSessionUsage } from '../src/usage/codex.js';

test('Antigravity preserves groups, disabled buckets and actual remaining percentages', () => {
  const snapshot = parseAntigravityUsage({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini Models', buckets: [{ id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remaining_fraction: 0.75, disabled: false }] },
    { name: 'Claude and GPT', buckets: [{ id: 'third-5h', name: '5h', window: '5h', remaining_fraction: 0, disabled: true }] },
  ] } } }, 123);
  assert.deepEqual(snapshot.windows.map(w => [w.id, w.usedPercent, w.leftPercent, w.disabled, w.windowSeconds]), [
    ['gemini-weekly', 25, 75, false, 604800], ['third-5h', 100, 0, true, 18000],
  ]);
});

test('Antigravity rejects a failed response and reports missing percentages', () => {
  assert.throws(() => parseAntigravityUsage({ status: 'ERROR' }));
  const snapshot = parseAntigravityUsage({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Gemini', buckets: [{ id: 'disabled', disabled: true }] },
  ] } } });
  assert.deepEqual(snapshot.windows, []);
  assert.ok(snapshot.notice);
});

test('Codex reads all named buckets and does not expose account identity', () => {
  const account = { account: { type: 'chatgpt', email: 'private@example.test', planType: 'pro' } };
  const snapshot = parseCodexUsage({ rateLimitsByLimitId: {
    codex: { primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 2000000000 } },
    spark: { limitName: 'Spark', secondary: { usedPercent: 80, windowDurationMins: 10080 } },
  } }, account, 123);
  assert.deepEqual(snapshot.windows.map(w => [w.id, w.usedPercent, w.leftPercent, w.windowSeconds]), [
    ['codex:primary', 20, 80, 18000], ['spark:secondary', 80, 20, 604800],
  ]);
  assert.equal(JSON.stringify(snapshot).includes('private@example.test'), false);
});

test('session quota must match account and use newest event time', () => {
  const found = selectSessionUsage([
    { accountId: 'a', observedAtMs: 100, limits: { limit_id: 'codex', primary: { used_percent: 10 } } },
    { accountId: 'b', observedAtMs: 300, limits: { limit_id: 'codex', primary: { used_percent: 90 } } },
    { accountId: 'a', observedAtMs: 200, limits: { limit_id: 'codex', primary: { used_percent: 30 } } },
    { accountId: 'a', observedAtMs: 150, limits: { limit_id: 'spark', primary: { used_percent: 40 } } },
  ], 'a');
  assert.deepEqual(found.map(record => [record.observedAtMs, record.limits.primary?.used_percent]), [[200, 30], [150, 40]]);
  assert.deepEqual(selectSessionUsage([], 'a'), []);
  assert.deepEqual(selectSessionUsage([{ accountId: 'a', observedAtMs: 100, limits: { primary: { used_percent: 10 } } }], undefined), []);
});
