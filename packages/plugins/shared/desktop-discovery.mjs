import path from 'node:path';
import { appDataDir, dbPath, discoverInstance, withStartLock, writeJson } from './bridge-client.mjs';

const [mode, serverScript, webDistDir, pluginsDir, desktopExe, version, port] = process.argv.slice(2);
await writeJson(path.join(appDataDir(), 'install.json'), {
  mode, nodeExe: process.execPath, serverScript, webDistDir, pluginsDir, desktopExe, version, updatedAtMs: Date.now(),
});
const existing = await withStartLock(dbPath(), async () => {
  process.stdout.write('0\n');
  // EOF means the parent failed or exited. Do not leave a startup lock behind.
  let parentGone = false;
  process.stdin.on('end', () => { parentGone = true; });
  process.stdin.resume();
  const until = Date.now() + 15_000;
  while (!parentGone && Date.now() < until) {
    const ready = await discoverInstance();
    if (ready?.port === Number(port)) break;
    await new Promise(resolve => setTimeout(resolve, 75));
  }
  process.stdin.destroy();
  if (!parentGone && Date.now() >= until) throw new Error('等待目标数据库服务就绪超时。');
  return null;
});
if (existing) process.stdout.write(String(existing.port) + '\n');
