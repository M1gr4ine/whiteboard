import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { normalizedPath, resolveAppDataDir, resolvePluginAssetsDir } from './config.js';

function writeJson(file: string, data: unknown, publish: (temp: string) => void = temp => fs.renameSync(temp, file)): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    publish(temp);
  } finally { fs.rmSync(temp, { force: true }); }
}

export function publishInstance(info: { host: string; port: number; dbPath: string; webDistDir: string;
  version: string; bridgeToken: string; startedAtMs: number }, root = resolveAppDataDir()): () => void {
  const digest = createHash('sha256').update(normalizedPath(info.dbPath)).digest('hex').slice(0, 16);
  const file = path.join(root, 'instances', 'inst-' + digest + '.json');
  const startedBy = process.env.WHITEBOARD_STARTED_BY;
  const moduleFile = fileURLToPath(import.meta.url);
  const release = path.basename(moduleFile) === 'whiteboard-server.mjs';
  const installFile = path.join(root, 'install.json');
  const previous = fs.existsSync(installFile) ? JSON.parse(fs.readFileSync(installFile, 'utf8')) : null;
  const serverScript = release ? moduleFile : path.resolve(path.dirname(moduleFile), '../dist/index.js');
  writeJson(installFile, { mode: release ? 'release' : 'dev', nodeExe: process.execPath, serverScript,
    webDistDir: info.webDistDir, pluginsDir: resolvePluginAssetsDir(), desktopExe:
      previous?.serverScript && normalizedPath(previous.serverScript) === normalizedPath(serverScript) ? previous.desktopExe :
      release ? path.resolve(path.dirname(moduleFile), '../../Whiteboard.exe') : null,
    version: info.version, updatedAtMs: Date.now() });
  const dir = path.dirname(file);
  // The plugin already uses this table-free registry mutex. It is never the board's WAL writer.
  const withRegistryLock = (operation: () => void) => {
    const guard = new DatabaseSync(path.join(dir, '.startup-guard.sqlite'));
    try {
      guard.exec('PRAGMA busy_timeout=3000; BEGIN IMMEDIATE');
      operation();
    } finally { guard.close(); }
  };
  writeJson(file, { ...info, pid: process.pid, startedBy: startedBy === 'plugin' || startedBy === 'desktop' ? startedBy : 'server' },
    temp => withRegistryLock(() => fs.renameSync(temp, file)));
  return () => withRegistryLock(() => {
    if (!fs.existsSync(file)) return;
    const owner = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (owner.pid === process.pid && owner.bridgeToken === info.bridgeToken) fs.unlinkSync(file);
  });
}
