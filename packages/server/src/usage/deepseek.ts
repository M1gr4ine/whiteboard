import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { ProviderBillingInfo, ProviderUsageSnapshot } from '@whiteboard/protocol';

type Options = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  readText?: (path: string) => Promise<string>;
  fetch?: typeof fetch;
};

type Json = Record<string, unknown>;
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const str = (value: unknown) => typeof value === 'string' ? value : undefined;

function official(url: string | undefined): boolean {
  try {
    const parsed = new URL(url ?? '');
    return parsed.protocol === 'https:' && parsed.hostname === 'api.deepseek.com' && !parsed.username && !parsed.password && !parsed.port;
  } catch { return false; }
}

// Read only scalar mappings; never interpret tags, interpolation, or commands.
function scalar(value: string): string | undefined {
  value = value.trim();
  if (value.startsWith('"')) {
    try { const parsed: unknown = JSON.parse(value); return str(parsed); } catch { return undefined; }
  }
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replace(/''/g, "'");
  if (!value || /^[!&*{[|>]/.test(value) || /\s#/.test(value)) return undefined;
  return value;
}

function yamlSection(text: string, section: string): Record<string, string> {
  const result: Record<string, string> = {};
  let inside = false;
  let indent: number | undefined;
  for (const line of text.split(/\r?\n/)) {
    if (/^\S/.test(line) && !line.startsWith('#')) { inside = line.trim() === `${section}:`; indent = undefined; }
    else if (inside) {
      const match = line.match(/^( +)([\w.-]+):\s*(.*?)\s*$/);
      if (match && (indent === undefined || match[1].length === indent)) {
        indent ??= match[1].length;
        const value = scalar(match[3]);
        if (value !== undefined) result[match[2]] = value;
      }
    }
  }
  return result;
}

function codexProviders(text: string): Record<string, string>[] {
  const providers: Record<string, string>[] = [];
  let current: Record<string, string> | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      current = /^\[model_providers\.(?:[\w-]+|"[\w-]+")\]$/.test(line) ? {} : undefined;
      if (current) providers.push(current);
      continue;
    }
    const match = line.match(/^(base_url|env_key|experimental_bearer_token)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
    if (current && match) {
      const value = scalar(match[2]);
      if (value !== undefined) current[match[1]] = value;
    }
  }
  return providers;
}

export async function readDeepseekUsage(options: Options = {}): Promise<ProviderUsageSnapshot> {
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const now = options.now ?? Date.now;
  const readText = options.readText ?? (path => readFile(path, 'utf8'));
  const fetcher = options.fetch ?? fetch;
  const read = async (path: string) => {
    try { const text = await readText(path); return text.length <= 1_048_576 ? text : ''; } catch { return ''; }
  };
  const homePath = (value: string | undefined, fallback: string) => {
    if (!value) return join(home, fallback);
    if (value === '~') return home;
    return /^~[\\/]/.test(value) ? join(home, value.slice(2)) : value;
  };
  const dshHome = homePath(env.DSH_HOME, '.dsh');
  const claudeHome = homePath(env.CLAUDE_CONFIG_DIR, '.claude');
  const codexHome = homePath(env.CODEX_HOME, '.codex');
  const keys = new Map<string, Set<string>>();
  const add = (source: string, endpoint: string | undefined, raw: string | undefined) => {
    const key = raw?.trim();
    if (!official(endpoint) || !key || key.startsWith('!') || /[\x00\r\n]/.test(key)) return;
    if (!keys.has(key)) keys.set(key, new Set());
    keys.get(key)!.add(source);
  };
  const settings = yamlSection(await read(join(dshHome, 'settings.yaml')), 'llm-deepseek');
  const endpoint = settings.baseURL ?? env.DEEPSEEK_BASE_URL ?? 'https://api.deepseek.com';
  const keyEnv = settings.apiKeyEnv ?? 'DEEPSEEK_API_KEY';
  let dshKey = env[keyEnv];
  if (!dshKey && official(endpoint)) dshKey = yamlSection(await read(join(dshHome, '.credentials.yaml')), 'refs')[keyEnv];
  add('DSH', endpoint, dshKey);
  for (const path of [join(claudeHome, 'settings.json'), join(claudeHome, 'settings.local.json')]) {
    let settings: Json;
    try { settings = object(JSON.parse(await read(path))); } catch { continue; }
    const vars = object(settings.env);
    add('Claude', str(vars.ANTHROPIC_BASE_URL), str(vars.ANTHROPIC_AUTH_TOKEN) ?? str(vars.ANTHROPIC_API_KEY));
  }
  add('Claude', env.ANTHROPIC_BASE_URL, env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY);
  for (const provider of codexProviders(await read(join(codexHome, 'config.toml')))) {
    add('Codex', provider.base_url, provider.experimental_bearer_token ?? (provider.env_key ? env[provider.env_key] : undefined));
  }
  const billing: ProviderBillingInfo[] = [];
  let failures = 0;
  for (const [key, clients] of [...keys].slice(0, 8)) {
    try {
      const response = await fetcher('https://api.deepseek.com/user/balance', {
        method: 'GET', headers: { Authorization: `Bearer ${key}` }, redirect: 'error', signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error('Balance request failed');
      const body = object(await response.json());
      if (typeof body.is_available !== 'boolean' || !Array.isArray(body.balance_infos)) throw new Error('Invalid balance response');
      const entries = body.balance_infos.map((raw: unknown) => {
        const row = object(raw);
        if ((row.currency !== 'CNY' && row.currency !== 'USD') || typeof row.total_balance !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(row.total_balance)) throw new Error('Invalid balance');
        const amount = Number(row.total_balance);
        if (!Number.isFinite(amount)) throw new Error('Invalid balance');
        return { currency: row.currency, amount };
      });
      for (const { currency, amount } of entries) billing.push({
        id: `deepseek-${billing.length + 1}-${currency}`, label: `API balance (${[...clients].join(', ')})`, amount, currency,
        available: body.is_available as boolean, ...(!body.is_available ? { notice: 'DeepSeek 报告余额不可用于 API 调用。' } : {}),
      });
    } catch { failures++; }
  }
  return { windows: [], billing, observedAtMs: now(), source: 'deepseek',
    ...(failures ? { stale: true, notice: '部分 DeepSeek 余额读取失败。' } : !keys.size ? { notice: '未配置指向 DeepSeek 官方接口的密钥。' } : {}),
  };
}
