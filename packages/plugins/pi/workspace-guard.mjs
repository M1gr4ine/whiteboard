import { lstat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

const readTools = new Set(['read', 'grep', 'find', 'ls']);
const writeTools = new Set(['write', 'edit']);

async function inWorkspace(cwd, target, write) {
  if (typeof target !== 'string' || !target || /^[@~]/.test(target)) return false;
  const local = relative(cwd, resolve(cwd, target));
  if (!local) return !write;
  if (isAbsolute(local)) return false;
  let cursor = cwd;
  for (const part of local.split(sep)) {
    if (part === '..' || part.includes(':') || /^(?:\.git|\.pi|\.agents|\.codex)$/i.test(part) ||
        (write && /^\.whiteboard$/i.test(part))) return false;
    cursor = join(cursor, part);
    try {
      const file = await lstat(cursor);
      if (file.isSymbolicLink() || (write && file.isFile() && file.nlink > 1)) return false;
    } catch (error) {
      if (error.code !== 'ENOENT') return false;
    }
  }
  return true;
}

// Loaded explicitly only for Whiteboard's RPC child. The driver verifies this
// extension before it will transmit any board content.
export default function guard(pi) {
  pi.registerCommand('whiteboard-scope', { description: 'Whiteboard workspace guard', handler: async () => {} });
  pi.on('tool_call', async (event, ctx) => {
    const write = writeTools.has(event.toolName);
    const allowed = readTools.has(event.toolName) || (write && process.env.WHITEBOARD_PI_ACCESS === 'workspace-write');
    const target = event.input?.path ?? (['ls', 'find', 'grep'].includes(event.toolName) ? '.' : undefined);
    if (!allowed || !await inWorkspace(ctx.cwd, target, write)) {
      return { block: true, reason: 'Whiteboard only permits the assigned workspace and role tools.' };
    }
  });
}
