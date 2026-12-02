import { open, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderUsageSnapshot, QuotaWindowInfo } from '@whiteboard/protocol';
import { CodexAppServerDriver } from '../drivers/codex-app-server.js';

type Window = { usedPercent?: number; windowDurationMins?: number; resetsAt?: number };
type Bucket = { limitId?: string; limitName?: string; planType?: string; primary?: Window | null; secondary?: Window | null };
type Limits = { accountId?: string; rateLimits?: Bucket | null; rateLimitsByLimitId?: Record<string, Bucket> | null };
type Account = { account?: { accountId?: string; planType?: string } | null };
type SessionWindow = { used_percent?: number; window_minutes?: number; resets_at?: number };
type SessionLimits = { limit_id?: string; limit_name?: string; plan_type?: string; primary?: SessionWindow; secondary?: SessionWindow };
type SessionRecord = { accountId: string; observedAtMs: number; limits: SessionLimits };

export function parseCodexUsage(limits: Limits, account: Account, observedAtMs = Date.now()): ProviderUsageSnapshot {
  const buckets = limits.rateLimitsByLimitId != null
    ? Object.entries(limits.rateLimitsByLimitId)
    : limits.rateLimits ? [[limits.rateLimits.limitId ?? 'codex', limits.rateLimits] as const] : [];
  const windows: QuotaWindowInfo[] = [];
  for (const [id, bucket] of buckets) {
    for (const slot of ['primary', 'secondary'] as const) {
      const value = bucket[slot];
      if (!value) continue;
      const used = value.usedPercent;
      if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || used > 100) continue;
      const duration = value.windowDurationMins;
      const seconds = typeof duration === 'number' && Number.isFinite(duration) && duration > 0 ? duration * 60 : null;
      const period = seconds === 18000 ? '5h' : seconds === 604800 ? '7d' : slot === 'primary' ? 'Primary' : 'Secondary';
      const reset = value.resetsAt;
      const date = typeof reset === 'number' ? new Date(reset * 1000) : null;
      windows.push({ id: `${id}:${slot}`, label: id === 'codex' ? period : `${bucket.limitName ?? id} · ${period}`,
        shortLabel: id === 'codex' ? period : `${bucket.limitName ?? id} ${period}`,
        usedPercent: used, leftPercent: 100 - used, windowSeconds: seconds,
        resetsAt: date && Number.isFinite(date.getTime()) ? date.toISOString() : null });
    }
  }
  const planLabel = buckets.find(([, bucket]) => bucket.planType)?.[1].planType ?? account.account?.planType;
  return { windows, billing: [], observedAtMs, source: 'codex-app-server', ...(planLabel ? { planLabel } : {}),
    ...(!windows.length ? { notice: 'Codex 当前登录未返回用量窗口' } : {}) };
}

export function selectSessionUsage(records: SessionRecord[], accountId: string | undefined): SessionRecord[] {
  if (!accountId) return [];
  const seen = new Set<string>();
  return records.filter(record => record.accountId === accountId).sort((a, b) => b.observedAtMs - a.observedAtMs).filter(record => {
    const id = record.limits.limit_id ?? 'codex';
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

async function sessionRecords(home: string): Promise<SessionRecord[]> {
  const root = join(home, 'sessions');
  const numericDirs = async (path: string) => (await readdir(path, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && /^\d+$/.test(entry.name)).map(entry => entry.name).sort().reverse();
  let years: string[];
  try { years = await numericDirs(root); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  const days: string[] = [];
  outer: for (const year of years) for (const month of await numericDirs(join(root, year))) {
    for (const day of await numericDirs(join(root, year, month))) {
      days.push(join(root, year, month, day));
      if (days.length === 10) break outer;
    }
  }
  const paths: { path: string; modified: number }[] = [];
  for (const day of days) for (const entry of await readdir(day, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
    const path = join(day, entry.name);
    paths.push({ path, modified: (await stat(path)).mtimeMs });
  }
  paths.sort((a, b) => b.modified - a.modified);
  const records: SessionRecord[] = [];
  for (const { path } of paths.slice(0, 8)) {
    const file = await open(path, 'r');
    try {
      const size = (await file.stat()).size;
      const head = Buffer.alloc(Math.min(size, 192 * 1024));
      await file.read(head, 0, head.length, 0);
      const first = head.indexOf(10);
      if (first < 0) continue;
      let meta: { type?: string; payload?: { creator_account_id?: string } };
      try { meta = JSON.parse(head.subarray(0, first).toString('utf8')); } catch { continue; }
      const accountId = meta.type === 'session_meta' ? meta.payload?.creator_account_id : undefined;
      if (!accountId) continue;
      const start = Math.max(0, size - 256 * 1024);
      const tail = Buffer.alloc(size - start);
      await file.read(tail, 0, tail.length, start);
      let text = tail.toString('utf8');
      if (start > 0) { const newline = text.indexOf('\n'); if (newline < 0) continue; text = text.slice(newline + 1); }
      const seen = new Set<string>();
      for (const line of text.split('\n').reverse()) {
        if (!line.includes('"token_count"') || !line.includes('"rate_limits"')) continue;
        try {
          const event = JSON.parse(line) as { timestamp?: string; payload?: { type?: string; rate_limits?: SessionLimits } };
          const observedAtMs = Date.parse(event.timestamp ?? '');
          const limits = event.payload?.rate_limits;
          if (event.payload?.type === 'token_count' && Number.isFinite(observedAtMs) && limits && (limits.primary || limits.secondary)) {
            const id = limits.limit_id ?? 'codex';
            if (!seen.has(id)) {
              seen.add(id);
              records.push({ accountId, observedAtMs, limits });
            }
          }
        } catch { continue; }
      }
    } finally { await file.close(); }
  }
  return records;
}

export async function readCodexUsage(): Promise<ProviderUsageSnapshot> {
  const driver = new CodexAppServerDriver();
  let timeout: NodeJS.Timeout | undefined;
  let accountId: string | undefined;
  let snapshot: ProviderUsageSnapshot;
  try {
    const [limitsResult, accountResult] = await Promise.race([
      driver.readUsage(),
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error('timeout')), 30000); }),
    ]);
    const limits = limitsResult.status === 'fulfilled' ? limitsResult.value as Limits : {};
    const account = accountResult.status === 'fulfilled' ? accountResult.value as Account : {};
    snapshot = parseCodexUsage(limits, account);
    if (limitsResult.status === 'rejected') snapshot.notice = 'Codex 实时用量读取失败';
    if (accountResult.status === 'rejected') snapshot.notice = [snapshot.notice, 'Codex 登录状态读取失败'].filter(Boolean).join('；');
    accountId = limits.accountId ?? account.account?.accountId;
  } catch {
    snapshot = { windows: [], billing: [], observedAtMs: Date.now(), source: 'codex-app-server', notice: '无法读取 Codex 实时用量（CLI 未安装、查询失败或超时）' };
  } finally {
    if (timeout) clearTimeout(timeout);
    await driver.close();
  }
  if (accountId || !snapshot.windows.length) {
    try {
      const all = await sessionRecords(process.env.CODEX_HOME || join(homedir(), '.codex'));
      const historicalAccount = accountId ?? all.reduce<SessionRecord | undefined>((latest, record) =>
        !latest || record.observedAtMs > latest.observedAtMs ? record : latest, undefined)?.accountId;
      const records = selectSessionUsage(all, historicalAccount);
      for (const record of records) {
        const window = (value?: SessionWindow): Window | undefined => value && ({ usedPercent: value.used_percent, windowDurationMins: value.window_minutes, resetsAt: value.resets_at });
        const data = record.limits;
        const older = parseCodexUsage({ rateLimits: { limitId: data.limit_id, limitName: data.limit_name, planType: data.plan_type,
          primary: window(data.primary), secondary: window(data.secondary) } }, {}, record.observedAtMs);
        const missing = older.windows.filter(item => !snapshot.windows.some(current => current.id === item.id));
        if (missing.length) {
          snapshot.windows.push(...missing);
          snapshot.observedAtMs = Math.min(snapshot.observedAtMs, record.observedAtMs);
          snapshot.stale = true;
          snapshot.source = accountId ? 'codex-app-server+sessions' : 'codex-sessions';
        }
      }
      if (snapshot.stale) snapshot.notice = [snapshot.notice, accountId ? '部分窗口来自历史会话记录' : '显示历史会话记录，无法确认是否为当前登录账户'].filter(Boolean).join('；');
    } catch {
      snapshot.notice = [snapshot.notice, 'Codex 会话用量读取失败'].filter(Boolean).join('；');
    }
  }
  return snapshot;
}
