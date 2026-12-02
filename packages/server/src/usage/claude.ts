import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderUsageSnapshot, QuotaWindowInfo } from '@whiteboard/protocol';

type Json = Record<string, unknown>;
type Options = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  readText?: (path: string) => Promise<string>;
  getUsage?: () => Promise<Json>;
};

const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};

function windows(value: unknown): QuotaWindowInfo[] {
  const limits = object(value);
  const rows: QuotaWindowInfo[] = [];
  const add = (id: string, label: string, shortLabel: string, seconds: number, item: unknown, field = 'utilization', family?: string) => {
    const entry = object(item);
    const used = entry[field];
    if (typeof used !== 'number' || !Number.isFinite(used)) return;
    const reset = entry.resets_at;
    rows.push({ id, label, shortLabel, usedPercent: used, leftPercent: Math.max(0, Math.min(100, 100 - used)),
      resetsAt: typeof reset === 'string' && Number.isFinite(Date.parse(reset)) ? reset : null,
      windowSeconds: seconds, ...(family ? { modelFamilies: [family] } : {}) });
  };
  add('claude-session', 'Current session', '5h', 18000, limits.five_hour);
  add('claude-weekly', 'Weekly limit · All models', 'Weekly', 604800, limits.seven_day);
  if (!rows.length) return rows;
  const families = new Map<string, { item: unknown; field: string }>();
  for (const family of ['opus', 'sonnet', 'haiku', 'fable', 'mythos']) {
    if (limits[`seven_day_${family}`]) families.set(family, { item: limits[`seven_day_${family}`], field: 'utilization' });
  }
  if (Array.isArray(limits.limits)) for (const raw of limits.limits) {
    const entry = object(raw);
    const model = object(object(entry.scope).model);
    const name = typeof model.display_name === 'string' ? model.display_name : model.id;
    if (entry.kind !== 'weekly_scoped' || typeof name !== 'string') continue;
    const family = name.toLowerCase().match(/\b(opus|sonnet|haiku|fable|mythos)\b/)?.[1] ?? name.toLowerCase();
    families.set(family, { item: entry, field: 'percent' });
  }
  for (const [family, entry] of [...families].sort(([a], [b]) => a.localeCompare(b))) {
    add(`claude-weekly-${family}`, `Weekly limit · ${family}`, family, 604800, entry.item, entry.field, family);
  }
  return rows;
}

async function engineUsage(): Promise<Json> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--settings', '{"disableAllHooks":true}'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    let buffer = '';
    let finished = false;
    const finish = (result?: Json) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.kill();
      if (result) resolve(result); else reject(new Error('Claude usage unavailable'));
    };
    const timer = setTimeout(() => finish(), 40_000);
    child.on('error', () => finish());
    child.on('close', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      if (buffer.length > 1_048_576) return finish();
      let index: number;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        try {
          const message = object(JSON.parse(line));
          const response = object(message.response);
          if (message.type === 'control_response' && response.request_id === 'whiteboard-usage') {
            if (response.subtype === 'error') finish();
            else if (response.response && typeof response.response === 'object') finish(object(response.response));
            else finish();
          }
        } catch { /* Other stream output is not a control response. */ }
      }
    });
    child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'whiteboard-usage', request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n');
  });
}

export async function readClaudeUsage(options: Options = {}): Promise<ProviderUsageSnapshot> {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const readText = options.readText ?? (path => readFile(path, 'utf8'));
  const configPath = join(env.CLAUDE_CONFIG_DIR || options.home || homedir(), '.claude.json');
  const config = async () => {
    try { return object(JSON.parse(await readText(configPath))); } catch { return {}; }
  };
  const before = await config();
  const profile = object(before.oauthAccount);
  const record = object(before.cachedUsageUtilization);
  const age = now() - Number(record.fetchedAtMs);
  const cached = typeof profile.accountUuid === 'string' && profile.accountUuid.length > 0 && record.accountUuid === profile.accountUuid && age >= 0 && age < 30 * 86400_000 ? windows(record.utilization) : [];
  const snapshot = (rows: QuotaWindowInfo[], observedAtMs: number, stale: boolean, notice?: string): ProviderUsageSnapshot => ({
    windows: rows, billing: [], observedAtMs, stale, source: 'claude',
    ...(typeof profile.organizationType === 'string' ? { planLabel: profile.organizationType.replace(/^claude_/, '') } : {}),
    ...(notice ? { notice } : {}),
  });
  if (cached.length && age < 60_000) return snapshot(cached, Number(record.fetchedAtMs), false);
  let accountChanged = false;
  try {
    const result = await (options.getUsage ?? engineUsage)();
    const after = object((await config()).oauthAccount);
    accountChanged = profile.accountUuid !== after.accountUuid || profile.organizationUuid !== after.organizationUuid;
    if (accountChanged) throw new Error('Account changed');
    if (result.rate_limits_available === false) return snapshot([], now(), false, '当前登录没有可用的套餐配额。');
    if (result.rate_limits_available !== true) throw new Error('Invalid usage response');
    const rows = windows(result.rate_limits);
    if (!rows.length) throw new Error('No usage windows');
    return snapshot(rows, now(), false);
  } catch {
    return cached.length && !accountChanged ? snapshot(cached, Number(record.fetchedAtMs), true, 'Claude 配额读取失败，显示上次缓存。') : snapshot([], now(), true, 'Claude 配额读取失败。');
  }
}
