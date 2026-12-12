import { lstat, readdir, open } from 'node:fs/promises';
import path from 'node:path';
import { boardIds, compactBoard, maxMirrorBytes } from './compact-board.mjs';

export async function workspaceBoard(cwd, selected) {
  if (!cwd || !path.isAbsolute(cwd)) throw new Error('当前会话缺少本地工作区。');
  const dir = path.join(cwd, '.whiteboard');
  let entries;
  try {
    if (!(await lstat(dir)).isDirectory()) throw new Error('镜像目录必须是工作区内的实体目录。');
    entries = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return { ids: [] };
    throw error;
  }
  const ids = boardIds(entries.filter(e => e.isFile()).map(e => ({ name: e.name, kind: 'file' })));
  const id = selected || (ids.length === 1 ? ids[0] : null);
  if (!id || !ids.includes(id)) return { ids };
  const file = path.join(dir, 'run-' + id + '.md');
  const stat = await lstat(file);
  if (!stat.isFile() || stat.size > maxMirrorBytes) throw new Error('请选择不超过 8 MiB 的普通镜像文件。');
  const handle = await open(file, 'r');
  try {
    const current = await handle.stat();
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.size > maxMirrorBytes) {
      throw new Error('镜像正在更新，请刷新。');
    }
    return { ids, board: compactBoard(id, await handle.readFile('utf8')) };
  } finally { await handle.close(); }
}
