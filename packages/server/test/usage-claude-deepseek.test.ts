import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { readClaudeUsage } from '../src/usage/claude.js';
import { readDeepseekUsage } from '../src/usage/deepseek.js';

const now = 1_800_000_000_000;
const claudeConfig = (age: number, account = 'test-account') => JSON.stringify({
  oauthAccount: { accountUuid: 'test-account' },
  cachedUsageUtilization: { accountUuid: account, fetchedAtMs: now - age, utilization: { five_hour: { utilization: 25 } } },
});

test('Claude uses only a fresh cache belonging to the signed-in account', async () => {
  let called = 0;
  const read = (text: string) => readClaudeUsage({ env: {}, home: 'test-home', now: () => now, readText: async () => text,
    getUsage: async () => { called++; return { rate_limits_available: true, rate_limits: { seven_day: { utilization: 40 } } }; } });
  const fresh = await read(claudeConfig(59_999));
  assert.equal(called, 0);
  assert.equal(fresh.windows[0].leftPercent, 75);
  assert.equal(fresh.observedAtMs, now - 59_999);
  assert.equal((await read(claudeConfig(60_000))).windows[0].usedPercent, 40);
  assert.equal((await read(claudeConfig(1, 'other'))).windows[0].usedPercent, 40);
  assert.equal(called, 2);
});

test('Claude discards a reading after the account changes and keeps an eligible record on failure', async () => {
  let reads = 0;
  const result = await readClaudeUsage({ env: {}, home: 'test-home', now: () => now,
    readText: async () => ++reads === 1 ? claudeConfig(60_000) : claudeConfig(1, 'other').replace('test-account', 'another-account'),
    getUsage: async () => ({ rate_limits_available: true, rate_limits: { five_hour: { utilization: 99 } } }) });
  assert.equal(result.stale, true);
  assert.deepEqual(result.windows, []);
  const fallback = await readClaudeUsage({ env: {}, now: () => now, readText: async () => claudeConfig(60_000), getUsage: async () => { throw new Error('failure'); } });
  assert.equal(fallback.stale, true);
  assert.equal(fallback.windows[0].usedPercent, 25);
  const expired = await readClaudeUsage({ env: {}, now: () => now, readText: async () => claudeConfig(30 * 86400_000), getUsage: async () => { throw new Error('failure'); } });
  assert.deepEqual(expired.windows, []);
  const noQuota = await readClaudeUsage({ env: {}, now: () => now, readText: async () => '{}', getUsage: async () => ({ rate_limits_available: false }) });
  assert.match(noQuota.notice!, /没有可用/);
});

test('DeepSeek sends only keys bound to official routes to the fixed endpoint', async () => {
  const home = 'fake-home';
  const files = new Map<string, string>([
    [join(home, '.dsh', 'settings.yaml'), 'llm-deepseek:\n  baseURL: https://api.deepseek.com/anthropic\n  apiKeyEnv: DSH_TEST_KEY\n'],
    [join(home, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic', ANTHROPIC_AUTH_TOKEN: 'fake-claude' } })],
    [join(home, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com.evil.example/', ANTHROPIC_AUTH_TOKEN: 'fake-evil' } })],
    [join(home, '.codex', 'config.toml'), '[model_providers.ds]\nbase_url = "https://api.deepseek.com/v1"\nenv_key = "CODEX_TEST_KEY"\n[model_providers.relay]\nbase_url = "https://relay.example"\nexperimental_bearer_token = "fake-relay"\n'],
  ]);
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  const fetcher: typeof fetch = async (url, init) => {
    requests.push({ url: String(url), init });
    return new Response(JSON.stringify({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '12.34' }] }), { status: 200 });
  };
  const result = await readDeepseekUsage({ home, env: { DSH_TEST_KEY: 'fake-dsh', CODEX_TEST_KEY: 'fake-codex', DEEPSEEK_API_KEY: 'fake-unrelated' }, now: () => now,
    readText: async path => files.get(path) ?? '', fetch: fetcher });
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.map(request => (request.init!.headers as Record<string, string>).Authorization).sort(), ['Bearer fake-claude', 'Bearer fake-codex', 'Bearer fake-dsh']);
  for (const request of requests) {
    assert.equal(request.url, 'https://api.deepseek.com/user/balance');
    assert.equal(request.init!.redirect, 'error');
    assert.ok(request.init!.signal);
  }
  assert.deepEqual(result.billing.map(row => row.amount), [12.34, 12.34, 12.34]);
  assert.doesNotMatch(JSON.stringify(result), /fake-(dsh|claude|codex|evil|relay|unrelated)/);
});

test('DeepSeek rejects insecure routes and command credentials, and sanitizes failures', async () => {
  const files = new Map<string, string>([
    [join('h', '.dsh', 'settings.yaml'), 'llm-deepseek:\n  baseURL: http://api.deepseek.com\n'],
    [join('h', '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://api.deepseek.com', ANTHROPIC_API_KEY: '!secret command' } })],
    [join('h', '.codex', 'config.toml'), '[model_providers.ds]\nbase_url = "https://api.deepseek.com"\nexperimental_bearer_token = "fake-secret"'],
  ]);
  let calls = 0;
  const result = await readDeepseekUsage({ home: 'h', env: { DEEPSEEK_API_KEY: 'fake-dsh' }, readText: async path => files.get(path) ?? '',
    fetch: async () => { calls++; throw new Error('failed fake-secret'); } });
  assert.equal(calls, 1);
  assert.equal(result.stale, true);
  assert.doesNotMatch(JSON.stringify(result), /fake-secret|fake-dsh|secret command/);
});

test('DeepSeek reads DSH_HOME credentials only for the configured official route', async () => {
  const files = new Map<string, string>([
    [join('custom-dsh', 'settings.yaml'), 'llm-deepseek:\n  baseURL: https://api.deepseek.com\n  apiKeyEnv: MY_KEY\n'],
    [join('custom-dsh', '.credentials.yaml'), 'version: 1\nrefs:\n  MY_KEY: fake-dsh-ref\n  UNRELATED: fake-unrelated\n'],
  ]);
  let auth = '';
  const result = await readDeepseekUsage({ home: 'h', env: { DSH_HOME: 'custom-dsh' }, readText: async path => files.get(path) ?? '',
    fetch: async (_url, init) => { auth = (init!.headers as Record<string, string>).Authorization; return new Response(JSON.stringify({ is_available: true, balance_infos: [] })); } });
  assert.equal(auth, 'Bearer fake-dsh-ref');
  assert.doesNotMatch(JSON.stringify(result), /fake-dsh-ref|fake-unrelated/);
});
