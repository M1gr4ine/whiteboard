import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { CallerContext, ClientKind, OfferedProject } from '@whiteboard/protocol';

const VALID_CLIENTS = new Set<ClientKind>([
  'claude',
  'codex',
  'antigravity',
  'deepseek',
  'pi',
  'opencode',
]);

export interface ServerConfig {
  host: string;
  port: number;
  dbPath: string;
  webDistDir: string;
  autoSeed: boolean;
  sseKeepaliveMs: number;
  walPollIntervalMs: number;
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export function findWorkspaceRoot(startDir: string = MODULE_DIR): string {
  const candidates = [path.resolve(startDir), path.resolve(process.cwd())];
  for (const base of candidates) {
    let dir = base;
    for (let i = 0; i < 8; i += 1) {
      if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
        return dir;
      }
      const parent = path.dirname(dir);
      if (parent === dir) {
        break;
      }
      dir = parent;
    }
  }
  return path.resolve(MODULE_DIR, '..', '..', '..');
}

export function resolveWorkspaceRoot(): string {
  const envRoot = process.env.WHITEBOARD_WORKSPACE_ROOT?.trim();
  return envRoot ? path.resolve(envRoot) : findWorkspaceRoot(MODULE_DIR);
}

export function resolveAppDataDir(): string {
  const base = process.platform === 'win32' ? process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    : path.join(os.homedir(), '.local', 'share');
  return path.resolve(process.env.WHITEBOARD_APP_DATA_DIR || path.join(base, 'Whiteboard'));
}

export function normalizedPath(file: string): string {
  const absolute = path.resolve(file);
  let existing = absolute;
  while (!fs.existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const resolved = fs.existsSync(existing)
    ? path.join(fs.realpathSync.native(existing), path.relative(existing, absolute)) : absolute;
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function resolvePluginAssetsDir(): string {
  if (process.env.WHITEBOARD_PLUGINS_DIR) return path.resolve(process.env.WHITEBOARD_PLUGINS_DIR);
  const sibling = path.resolve(MODULE_DIR, '../plugins');
  return fs.existsSync(sibling) ? sibling : path.join(resolveWorkspaceRoot(), 'packages', 'plugins');
}

export function resolveEmbedHtmlPath(): string {
  const bundled = path.join(resolvePluginAssetsDir(), 'whiteboard-embed.html');
  return fs.existsSync(bundled) ? bundled : path.join(resolveWorkspaceRoot(), 'packages/web/dist-embed/whiteboard-embed.html');
}

export function resolveDbPath(overridePath?: string): string {
  const workspaceRoot = resolveWorkspaceRoot();
  const configured = overridePath ?? process.env.WHITEBOARD_DB_PATH;
  if (configured && configured.trim().length > 0) {
    const trimmed = configured.trim();
    if (trimmed === ':memory:') {
      return trimmed;
    }
    return path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(workspaceRoot, trimmed);
  }
  return path.resolve(workspaceRoot, '.whiteboard', 'whiteboard.sqlite');
}

export function isExecutedDirectly(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  let selfPath: string;
  let argPath: string;
  try {
    selfPath = fs.realpathSync(fileURLToPath(metaUrl));
    argPath = fs.realpathSync(path.resolve(entry));
  } catch {
    selfPath = path.resolve(fileURLToPath(metaUrl));
    argPath = path.resolve(entry);
  }
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === argPath.toLowerCase()
    : selfPath === argPath;
}

export function resolveDefaultWebDistDir(): string {
  const workspaceRoot = resolveWorkspaceRoot();
  const envDir = process.env.WHITEBOARD_WEB_DIST;
  if (envDir && envDir.trim().length > 0) {
    const trimmed = envDir.trim();
    return path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(workspaceRoot, trimmed);
  }

  const siblingDist = path.resolve(MODULE_DIR, '../../web/dist');
  if (fs.existsSync(path.join(siblingDist, 'index.html'))) {
    return siblingDist;
  }

  return path.join(workspaceRoot, 'packages', 'web', 'dist');
}

export function parseClientKind(raw: unknown): ClientKind | undefined {
  if (typeof raw !== 'string') {
    return undefined;
  }
  const normalized = raw.trim().toLowerCase() as ClientKind;
  return VALID_CLIENTS.has(normalized) ? normalized : undefined;
}

export function resolveMcpCallerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CallerContext {
  const client = parseClientKind(env.WHITEBOARD_CALLER_CLIENT);
  const roleId = env.WHITEBOARD_CALLER_ROLE?.trim() || undefined;
  const rawParticipantKey = env.WHITEBOARD_PARTICIPANT_KEY?.trim();

  if (rawParticipantKey) {
    const inferredClient =
      client ?? parseClientKind(rawParticipantKey.split(':')[0]);
    return {
      participantKey: rawParticipantKey,
      ...(roleId ? { roleId } : {}),
      ...(inferredClient ? { client: inferredClient } : {}),
    };
  }

  const fallbackClient: ClientKind = client ?? 'antigravity';
  const suffix = roleId ? `role-${roleId}` : `pid-${process.pid}`;
  return {
    participantKey: `${fallbackClient}:${suffix}`,
    ...(roleId ? { roleId } : {}),
    client: fallbackClient,
  };
}

export function resolveLocalOfferedProjects(): OfferedProject[] {
  const root = resolveWorkspaceRoot();
  const projects: OfferedProject[] = [];
  const seen = new Set<string>();

  const addIfExists = (dirPath: string) => {
    const resolved = path.resolve(dirPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(key) || !fs.existsSync(resolved)) return;
    seen.add(key);
    const name = path.basename(resolved) || 'workspace';
    const projectId =
      name
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'project';
    projects.push({ projectId, name, workspaceCwd: resolved });
  };

  addIfExists(root);
  const parent = path.dirname(root);
  if (parent && parent !== root) {
    addIfExists(path.join(parent, 'agent-hud-open'));
  }

  return projects.length > 0
    ? projects
    : [{ projectId: 'whiteboard', name: 'whiteboard', workspaceCwd: root }];
}

export function resolveServerConfig(
  overrides: Partial<ServerConfig> = {},
): ServerConfig {
  const rawPort = process.env.WHITEBOARD_PORT ?? process.env.PORT ?? '4318';
  const parsedPort = Number.parseInt(rawPort, 10);
  const port =
    overrides.port !== undefined
      ? overrides.port
      : Number.isFinite(parsedPort) && parsedPort >= 0
        ? parsedPort
        : 4318;

  return {
    host: overrides.host ?? process.env.WHITEBOARD_HOST ?? '127.0.0.1',
    port,
    dbPath: resolveDbPath(overrides.dbPath),
    webDistDir: overrides.webDistDir !== undefined
      ? path.resolve(resolveWorkspaceRoot(), overrides.webDistDir)
      : resolveDefaultWebDistDir(),
    autoSeed:
      overrides.autoSeed ??
      process.env.WHITEBOARD_AUTO_SEED?.toLowerCase() === 'true',
    sseKeepaliveMs: overrides.sseKeepaliveMs ?? 15_000,
    walPollIntervalMs: overrides.walPollIntervalMs ?? 500,
  };
}
