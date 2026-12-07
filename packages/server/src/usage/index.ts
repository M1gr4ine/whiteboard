import type { ClientKind, ProviderCapability, ProviderUsageSnapshot, QuotaWindowInfo } from '@whiteboard/protocol';
import { readAntigravityUsage } from './antigravity.js';
import { readClaudeUsage } from './claude.js';
import { readCodexUsage } from './codex.js';
import { readDeepseekUsage } from './deepseek.js';

export type UsageByClient = Partial<Record<ClientKind, ProviderUsageSnapshot>>;

export async function collectProviderUsage(): Promise<UsageByClient> {
  const readers = { antigravity: readAntigravityUsage, codex: readCodexUsage, claude: readClaudeUsage, deepseek: readDeepseekUsage };
  const results = await Promise.all(Object.entries(readers).map(async ([client, read]) => {
    try { return [client, await read()]; }
    catch {
      return [client, { windows: [], billing: [], observedAtMs: Date.now(), notice: '本次未能读取用量' }];
    }
  }));
  return Object.fromEntries(results);
}

function quota(window?: QuotaWindowInfo) {
  return window && {
    left: Math.round(Math.max(0, Math.min(100, window.leftPercent))),
    resetsAt: window.resetsAt ?? '',
    windowLabel: window.shortLabel ?? window.label,
  };
}

export function applyProviderUsage(providers: ProviderCapability[], usage: UsageByClient): ProviderCapability[] {
  return providers.map(provider => {
    const snapshot = usage[provider.client];
    if (!snapshot) return provider;
    const active = snapshot.windows.filter(window => !window.disabled)
      .sort((a, b) => (a.windowSeconds ?? Infinity) - (b.windowSeconds ?? Infinity));
    const shared = active.find(window => !window.modelFamilies?.length);
    const primary = provider.client === 'antigravity'
      ? active.find(window => window.id === 'gemini-5h') ?? active.find(window => window.id === 'gemini-weekly') ?? active[0]
      : shared ?? active[0];
    return {
      ...provider, usage: snapshot, quota: quota(primary),
      models: provider.models.map(model => {
        const id = model.id.toLowerCase();
        const family = active.find(window => window.modelFamilies?.some(name => id.includes(name.toLowerCase())));
        return { ...model, quota: quota(family ?? shared) };
      }),
    };
  });
}
