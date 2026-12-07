import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function appDataDir() {
  const base = process.platform === 'win32'
    ? process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local')
    : path.join(homedir(), '.local', 'share');
  return path.resolve(process.env.WHITEBOARD_APP_DATA_DIR || path.join(base, 'Whiteboard'));
}

export function dbPath() {
  return path.resolve(process.env.WHITEBOARD_DB_PATH || path.join(appDataDir(), 'whiteboard.sqlite'));
}

export function pathKey(file) {
  const absolute = path.resolve(file);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

// Session marker filenames use lexical pathKey values. Only database discovery uses physical identity.
function physicalDbKey(file) {
  const absolute = path.resolve(file);
  let existing = absolute;
  while (!existsSync(existing) && path.dirname(existing) !== existing) existing = path.dirname(existing);
  const physical = existsSync(existing)
    ? path.join(realpathSync.native(existing), path.relative(existing, absolute)) : absolute;
  return pathKey(physical);
}

export function instancePath(db = dbPath()) {
  const hash = createHash('sha256').update(physicalDbKey(db)).digest('hex').slice(0, 16);
  return path.join(appDataDir(), 'instances', `inst-${hash}.json`);
}

export async function readJson(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}

export async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } finally { await rm(tmp, { force: true }); }
}

export async function discoverInstance(db = dbPath()) {
  const entry = await readJson(instancePath(db));
  if (!entry || entry.host !== '127.0.0.1' || !Number.isInteger(entry.port) ||
      entry.port < 1 || entry.port > 65535 || !entry.bridgeToken ||
      !entry.dbPath || physicalDbKey(entry.dbPath) !== physicalDbKey(db)) return null;
  // Never follow a redirect (including during a subsequent authenticated request).
  let health;
  try {
    const response = await fetch(`http://127.0.0.1:${entry.port}/api/health`, {
      redirect: 'error', signal: AbortSignal.timeout(750),
    });
    if (!response.ok) return null;
    health = await response.json();
  } catch { return null; } // A stale instance file can point to any local HTTP service.
  return health?.ok === true && health.app === 'whiteboard' &&
    typeof health.dbPath === 'string' && physicalDbKey(health.dbPath) === physicalDbKey(db) ? entry : null;
}

const leaseLifetimeMs = 30_000;

function isLiveLease(owner, now) {
  if (now - owner.startedAtMs >= leaseLifetimeMs) return false;
  if (!owner.pid) return true; // A pre-upgrade writer may still be filling its new file.
  try { process.kill(owner.pid, 0); return true; }
  catch (err) {
    if (err.code === 'ESRCH') return false;
    if (err.code === 'EPERM') return true;
    throw err;
  }
}

function changeLease(guard, lock, mine, release = false) {
  // JSON files have no compare-and-replace primitive. Serialize only the synchronous
  // file mutation; this table-free OS lock is never held during launch, HTTP or sleep.
  guard.exec('BEGIN IMMEDIATE');
  try {
    let owner;
    try {
      const data = JSON.parse(readFileSync(lock, 'utf8') || 'null');
      owner = typeof data === 'number' || data === null
        ? { pid: data, startedAtMs: statSync(lock).mtimeMs } : data;
    } catch (err) { if (err.code !== 'ENOENT') throw err; }

    if (release) {
      if (owner?.pid === mine.pid && owner.startedAtMs === mine.startedAtMs) rmSync(lock);
      return;
    }
    const now = Date.now();
    if (owner && isLiveLease(owner, now)) return false;
    mine.startedAtMs = now;
    const tmp = lock + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(tmp, JSON.stringify(mine), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, lock);
    } finally { rmSync(tmp, { force: true }); }
    return true;
  } finally { guard.exec('ROLLBACK'); }
}

// Both desktop and MCP must hold the JSON lease through publication, not just spawn().
export async function withStartLock(db, launch) {
  const existing = await discoverInstance(db);
  if (existing) return existing;
  const lock = instancePath(db) + '.lock';
  const dir = path.dirname(lock);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import('node:sqlite');
  const guard = new DatabaseSync(path.join(dir, '.startup-guard.sqlite'));
  const mine = { pid: process.pid, startedAtMs: 0 };
  const until = Date.now() + leaseLifetimeMs + 2_000;
  try {
    guard.exec('PRAGMA busy_timeout = 3000');
    while (!changeLease(guard, lock, mine)) {
      const found = await discoverInstance(db);
      if (found) return found;
      if (Date.now() >= until) throw new Error('等待 Whiteboard 其他启动进程就绪超时。');
      await delay(100);
    }
    try { return await discoverInstance(db) ?? await launch(); }
    finally { changeLease(guard, lock, mine, true); }
  } finally { guard.close(); }
}

export async function ensureInstance(db = dbPath()) {
  return withStartLock(db, async () => {
    const install = await readJson(path.join(appDataDir(), 'install.json'));
    const moved = '请从当前安装目录启动一次 Whiteboard.exe，刷新安装路径后重试。';
    if (!install) throw new Error(moved);
    try { await Promise.all([access(install.nodeExe), access(install.serverScript)]); }
    catch (err) { if (err.code === 'ENOENT') throw new Error(moved); throw err; }
    const child = spawn(install.nodeExe, [install.serverScript], {
      cwd: path.dirname(install.serverScript), windowsHide: true, detached: true, stdio: 'ignore',
      env: { ...process.env, WHITEBOARD_HOST: '127.0.0.1', WHITEBOARD_PORT: '0',
        WHITEBOARD_APP_DATA_DIR: appDataDir(), WHITEBOARD_DB_PATH: db,
        WHITEBOARD_WEB_DIST: install.webDistDir, WHITEBOARD_STARTED_BY: 'plugin' },
    });
    let failure;
    child.on('error', err => { failure = err.code === 'ENOENT' ? new Error(moved) : err; });
    child.on('exit', (code, signal) => { failure = new Error(`Whiteboard 服务在就绪前退出：${code ?? signal}`); });
    child.unref();
    const until = Date.now() + 15_000;
    while (Date.now() < until) {
      if (failure) throw failure;
      const found = await discoverInstance(db);
      if (found) return found;
      await delay(100);
    }
    child.kill();
    throw new Error(`Whiteboard 未在期限内发布健康实例：${db}`);
  });
}

export async function bridgeRequest(instance, route, data, method = 'POST') {
  const url = new URL('/api/bridge/' + route, `http://127.0.0.1:${instance.port}`);
  if (method === 'GET') {
    for (const [key, value] of Object.entries(data)) if (value != null) url.searchParams.set(key, value);
  }
  const response = await fetch(url, {
    method, redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'Content-Type': 'application/json', 'X-Whiteboard-Bridge-Token': instance.bridgeToken },
    body: method === 'GET' ? undefined : JSON.stringify(data),
  });
  return { status: response.status, body: await response.json() };
}

export async function agentRequest(instance, action, data) {
  const { status, body } = await bridgeRequest(instance, 'agent/' + action, data, action === 'pending' ? 'GET' : 'POST');
  if (status < 200 || status >= 300) throw new Error(`Whiteboard ${action} (HTTP ${status}): ${JSON.stringify(body)}`);
  return body;
}
