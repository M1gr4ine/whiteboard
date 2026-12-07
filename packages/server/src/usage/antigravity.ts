import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { ProviderUsageSnapshot, QuotaWindowInfo } from '@whiteboard/protocol';
import { findAgy } from '../drivers/acp-driver.js';

const execFileAsync = promisify(execFile);

type Bucket = { id: string; name?: string; window?: string; remaining_fraction?: number; reset_time?: string; disabled?: boolean };
type UsageResponse = { status?: string; command?: { name?: string; data?: { groups?: { name?: string; buckets?: Bucket[] }[] } } };

export function parseAntigravityUsage(body: UsageResponse, observedAtMs = Date.now()): ProviderUsageSnapshot {
  if (body.status !== 'SUCCESS' || body.command?.name !== 'usage' || !Array.isArray(body.command.data?.groups)) {
    throw new Error('Antigravity 未返回有效用量');
  }
  const windows: QuotaWindowInfo[] = [];
  const ids = new Set<string>();
  let missing = false;
  for (const group of body.command.data.groups) {
    if (!Array.isArray(group.buckets)) throw new Error('Antigravity 用量分组格式无效');
    for (const bucket of group.buckets) {
      if (!bucket.id || ids.has(bucket.id)) throw new Error('Antigravity 用量窗口标识无效');
      ids.add(bucket.id);
      const remaining = bucket.remaining_fraction;
      if (typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) {
        missing = true;
        continue;
      }
      const leftPercent = remaining * 100;
      const groupName = group.name ?? '';
      const families = /gemini/i.test(groupName) ? ['gemini'] : /claude|gpt/i.test(groupName) ? ['claude', 'gpt'] : undefined;
      const shortFamily = /gemini/i.test(groupName) ? 'Gemini' : /claude|gpt/i.test(groupName) ? 'Claude/GPT' : groupName;
      const shortWindow = bucket.window === 'weekly' ? '7d' : bucket.window === '5h' ? '5h' : bucket.name ?? bucket.id;
      const shortLabel = [shortFamily, shortWindow].filter(Boolean).join(' · ');
      windows.push({
        id: bucket.id, label: [groupName, bucket.name ?? bucket.id].filter(Boolean).join(' · '),
        shortLabel,
        usedPercent: 100 - leftPercent, leftPercent,
        windowSeconds: bucket.window === 'weekly' ? 604800 : bucket.window === '5h' ? 18000 : null,
        resetsAt: bucket.reset_time && Number.isFinite(Date.parse(bucket.reset_time)) ? bucket.reset_time : null,
        ...(typeof bucket.disabled === 'boolean' ? { disabled: bucket.disabled } : {}),
        ...(families ? { modelFamilies: families } : {}),
      });
    }
  }
  return { windows, billing: [], observedAtMs, source: 'antigravity-cli',
    ...(missing || !windows.length ? { notice: missing ? '部分 Antigravity 窗口未返回有效百分比' : 'Antigravity 未返回用量窗口' } : {}) };
}

export async function readAntigravityUsage(): Promise<ProviderUsageSnapshot> {
  try {
    const { stdout } = await execFileAsync(findAgy(),
      ['-p', '/usage', '--output-format', 'json'],
      { env: { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }, timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true });
    return parseAntigravityUsage(JSON.parse(stdout));
  } catch {
    return { windows: [], billing: [], observedAtMs: Date.now(), source: 'antigravity-cli', notice: '无法读取 Antigravity 用量（CLI 未安装、查询失败或超时）' };
  }
}
