import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, lstatSync, realpathSync, openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { BoardAttachment } from '@whiteboard/protocol';
import type { DriverTurnAttachment } from './drivers/types.js';

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export class AttachmentError extends Error {}
const MAX_INLINE_BYTES = 4 * 1024 * 1024;
const ID = /^att_[a-f0-9]{12}$/;
const RUN = /^run_[a-f0-9]{12}$/;
const execFileAsync = promisify(execFile);
const excludedDirectories = new Set(['.git', '.whiteboard', '.agents', '.codex', '.aws', 'node_modules', 'dist', 'release']);
const fileLists = new Map<string, { expires: number; paths: string[] }>();
type UploadKind = 'image' | 'file' | 'snippet';
type Metadata = { id: string; kind: UploadKind; label: string; mimeType: string; sizeBytes: number; hash: string };

function imageMime(data: Buffer): string | undefined {
  if (data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255) return 'image/jpeg';
  if (data.subarray(0, 4).toString('ascii') === 'RIFF' && data.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (['GIF87a', 'GIF89a'].includes(data.subarray(0, 6).toString('ascii'))) return 'image/gif';
}

function validateScope(scope: string) {
  if (scope !== '_inbox' && !RUN.test(scope)) throw new AttachmentError('Invalid attachment scope');
}

function safePath(cwd: string, relative: string): string {
  return resolveWorkspaceFile(realpathSync(cwd), relative);
}

function resolveWorkspaceFile(root: string, relative: string): string {
  if (!relative || path.isAbsolute(relative) || relative.includes(':') || relative.includes('\\') || relative.includes('\0')) throw new AttachmentError('Invalid attachment path');
  const parts = relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) throw new AttachmentError('Invalid attachment path');
  let current = root;
  for (const part of parts) {
    current = path.join(current, part);
    if (lstatSync(current).isSymbolicLink()) throw new AttachmentError('Symbolic links are not allowed in attachment paths');
  }
  const resolved = realpathSync(current);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!(process.platform === 'win32' ? resolved.toLowerCase().startsWith(prefix.toLowerCase()) : resolved.startsWith(prefix))) throw new AttachmentError('Attachment path is outside workspace');
  return resolved;
}

function validateUpload(meta: Metadata, id: string, data: Buffer): void {
  if (meta.id !== id || !['image', 'file', 'snippet'].includes(meta.kind) || typeof meta.label !== 'string' ||
      typeof meta.mimeType !== 'string' || typeof meta.sizeBytes !== 'number' || typeof meta.hash !== 'string') throw new AttachmentError('Invalid attachment metadata');
  if (data.length !== meta.sizeBytes || digest(data) !== meta.hash) throw new AttachmentError('Attachment content does not match upload');
  if (meta.kind === 'image' && imageMime(data) !== meta.mimeType) throw new AttachmentError('Image content does not match MIME type');
  if (meta.kind !== 'image' && meta.mimeType !== 'application/octet-stream') throw new AttachmentError('Invalid file MIME type');
}

export function validateMcpFileAttachments(cwd: string, runId: string | undefined, items: BoardAttachment[]): void {
  const read = (file: string, max: number) => {
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > max) throw new AttachmentError('Invalid attachment file size or type');
      return readFileSync(fd);
    } finally { closeSync(fd); }
  };
  for (const item of items) {
    const relative = item.relPath ?? item.path;
    if (!relative) {
      if (item.kind === 'file' || item.kind === 'image') throw new AttachmentError('File attachment requires a path');
      continue;
    }
    if (item.path && item.relPath && item.path !== item.relPath) throw new AttachmentError('Attachment paths do not match');
    if (relative.toLowerCase().startsWith('.whiteboard/')) {
      if (!runId) throw new AttachmentError('Use the HTTP start-run endpoint to claim inbox uploads');
      if (relative !== `.whiteboard/attachments/${runId}/${item.id}` || !ID.test(item.id)) throw new AttachmentError('Attachment belongs to a different run');
      const meta = JSON.parse(read(safePath(cwd, relative + '.json'), 4096).toString('utf8')) as Metadata;
      const data = read(safePath(cwd, relative), MAX_ATTACHMENT_BYTES);
      validateUpload(meta, item.id, data);
      if (item.kind !== meta.kind) throw new AttachmentError('Attachment kind mismatch');
    } else {
      if (relative.split('/').some(part => part.toLowerCase() === '.whiteboard')) throw new AttachmentError('Internal attachment paths are not ordinary workspace files');
      if (!lstatSync(safePath(cwd, relative)).isFile()) throw new AttachmentError('Attachment is not a regular file');
    }
  }
}

async function ensureDirectory(cwd: string, parts: string[]): Promise<string> {
  let current = await realpath(cwd);
  for (const part of parts) {
    current = path.join(current, part);
    try { await mkdir(current); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const stat = await lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new AttachmentError('Invalid attachment directory');
  }
  return current;
}

export async function createAttachmentScope(cwd: string, runId: string): Promise<void> {
  validateScope(runId);
  const root = await ensureDirectory(cwd, ['.whiteboard', 'attachments']);
  await mkdir(path.join(root, runId));
}

export async function removeAttachmentScope(cwd: string, runId: string): Promise<void> {
  if (!RUN.test(runId)) throw new AttachmentError('Invalid attachment scope');
  let directory: string;
  try { directory = safePath(cwd, `.whiteboard/attachments/${runId}`); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  if (!(await lstat(directory)).isDirectory()) throw new AttachmentError('Invalid attachment directory');
  await rm(directory, { recursive: true });
}

export async function cleanOrphanScopes(cwd: string, hasRun: (runId: string) => boolean, now = Date.now()): Promise<void> {
  let directory: string;
  try { directory = safePath(cwd, '.whiteboard/attachments'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!RUN.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink() || hasRun(entry.name)) continue;
    const candidate = safePath(cwd, `.whiteboard/attachments/${entry.name}`);
    if (now - (await lstat(candidate)).mtimeMs > 10 * 60 * 1000 && !hasRun(entry.name)) await removeAttachmentScope(cwd, entry.name);
  }
}

async function readRegular(file: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) throw new AttachmentError('Invalid attachment file size or type');
    return await handle.readFile();
  } finally { await handle.close(); }
}

function digest(data: Buffer) { return createHash('sha256').update(data).digest('hex'); }

function attachment(scope: string, meta: Metadata): BoardAttachment {
  return { id: meta.id, kind: meta.kind, label: meta.label, mimeType: meta.mimeType,
    sizeBytes: meta.sizeBytes, relPath: `.whiteboard/attachments/${scope}/${meta.id}`,
    ...(scope !== '_inbox' ? { url: `/api/runs/${scope}/attachments/${meta.id}` } : {}) };
}

export async function readWorkspaceImageAttachment(cwd: string, item: BoardAttachment): Promise<{ mimeType: string; data: Buffer; label: string }> {
  const relative = item.relPath ?? item.path;
  if (!relative || item.kind !== 'image' || relative.split('/').some(part => part.toLowerCase() === '.whiteboard')) {
    throw new AttachmentError('Invalid workspace image attachment');
  }
  const file = safePath(cwd, relative);
  const data = await readRegular(file, MAX_ATTACHMENT_BYTES);
  const mimeType = imageMime(data);
  if (!mimeType || (item.mimeType && item.mimeType !== mimeType)) {
    throw new AttachmentError('Image content does not match MIME type');
  }
  return { mimeType, data, label: item.label || path.basename(file) };
}

export async function readUploadedAttachment(cwd: string, scope: string, id: string): Promise<{ meta: Metadata; data: Buffer; file: string }> {
  validateScope(scope);
  if (!ID.test(id)) throw new AttachmentError('Invalid attachment ID');
  const prefix = `.whiteboard/attachments/${scope}/${id}`;
  const metaFile = safePath(cwd, prefix + '.json');
  const meta = JSON.parse((await readRegular(metaFile, 4096)).toString('utf8')) as Metadata;
  const file = safePath(cwd, prefix);
  const data = await readRegular(file, MAX_ATTACHMENT_BYTES);
  validateUpload(meta, id, data);
  return { meta, data, file };
}

export async function storeUpload(cwd: string, scope: string, kind: UploadKind, label: string, declaredMime: string, data: Buffer): Promise<BoardAttachment> {
  validateScope(scope);
  if (!['image', 'file', 'snippet'].includes(kind) || !label || label.length > 255 || /[\0\r\n]/.test(label)) throw new AttachmentError('Invalid attachment name or kind');
  if (data.length > MAX_ATTACHMENT_BYTES) throw new AttachmentError('Attachment exceeds 10 MB');
  const detected = imageMime(data);
  if (kind === 'image' && (!detected || detected !== declaredMime)) throw new AttachmentError('Unsupported or mismatched image MIME type');
  const dir = await ensureDirectory(cwd, ['.whiteboard', 'attachments', scope]);
  const meta: Metadata = { id: `att_${randomBytes(6).toString('hex')}`, kind, label,
    mimeType: kind === 'image' ? detected! : 'application/octet-stream', sizeBytes: data.length, hash: digest(data) };
  await writeFile(path.join(dir, meta.id), data, { flag: 'wx' });
  await writeFile(path.join(dir, meta.id + '.json'), JSON.stringify(meta), { flag: 'wx' });
  return attachment(scope, meta);
}

export async function previewBoardAttachment(cwd: string, runId: string, item: BoardAttachment) {
  const limit = 2 * 1024 * 1024;
  const relative = item.relPath ?? item.path;
  const base = { attachmentId: item.id, filename: item.label, workspaceRelPath: relative };
  let data: Buffer;
  if (!relative) {
    const content = item.content ?? item.preview;
    if (content === undefined) return { ...base, sizeBytes: item.sizeBytes ?? 0, kind: 'binary', mimeType: item.mimeType ?? 'application/octet-stream' };
    data = Buffer.from(content, 'utf8');
  } else if (relative.toLowerCase().startsWith('.whiteboard/')) {
    if (relative !== `.whiteboard/attachments/${runId}/${item.id}`) throw new AttachmentError('Attachment belongs to another scope');
    data = (await readUploadedAttachment(cwd, runId, item.id)).data;
  } else {
    if (relative.split('/').some(part => part.toLowerCase() === '.whiteboard')) throw new AttachmentError('Internal workspace path');
    const file = safePath(cwd, relative);
    const stat = await lstat(file);
    if (!stat.isFile()) throw new AttachmentError('Not a regular workspace file');
    if (stat.size > limit) return { ...base, sizeBytes: stat.size, kind: 'binary', mimeType: 'application/octet-stream', truncated: true };
    data = await readRegular(file, limit);
  }
  const mime = imageMime(data);
  const result = { ...base, sizeBytes: data.length, mimeType: mime ?? 'application/octet-stream' };
  if (data.length > limit || (mime && 4 * Math.ceil(data.length / 3) + 32 > limit)) return { ...result, kind: 'binary', truncated: true };
  if (mime) return { ...result, kind: 'image', dataUrl: `data:${mime};base64,${data.toString('base64')}` };
  const text = data.toString('utf8');
  if (!data.includes(0) && !text.includes('\uFFFD')) {
    const preview = { ...result, kind: 'text', mimeType: 'text/plain', textContent: text };
    return Buffer.byteLength(JSON.stringify(preview)) <= limit ? preview : { ...result, kind: 'binary', truncated: true };
  }
  return { ...result, kind: 'binary' };
}

export async function removeInboxAttachment(cwd: string, id: string): Promise<void> {
  await readUploadedAttachment(cwd, '_inbox', id);
  for (const suffix of ['', '.json']) {
    const file = safePath(cwd, `.whiteboard/attachments/_inbox/${id}${suffix}`);
    await rm(file);
  }
}

export async function cleanInbox(cwd: string, now = Date.now()): Promise<void> {
  let entries;
  try {
    entries = await readdir(safePath(cwd, '.whiteboard/attachments/_inbox'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  for (const name of entries) {
    if (!ID.test(name.replace(/\.json$/, ''))) continue;
    const file = safePath(cwd, `.whiteboard/attachments/_inbox/${name}`);
    if (now - (await lstat(file)).mtimeMs > 24 * 60 * 60 * 1000) await rm(file);
  }
}

export async function claimInboxAttachments(cwd: string, runId: string, items: BoardAttachment[]): Promise<BoardAttachment[]> {
  validateScope(runId);
  const results: BoardAttachment[] = [];
  for (const item of items) {
    if (item.relPath !== `.whiteboard/attachments/_inbox/${item.id}`) throw new AttachmentError('New-run attachment must be an inbox upload');
    const { meta, data } = await readUploadedAttachment(cwd, '_inbox', item.id);
    const dir = await ensureDirectory(cwd, ['.whiteboard', 'attachments', runId]);
    for (const [name, content] of [[meta.id, data], [meta.id + '.json', Buffer.from(JSON.stringify(meta))]] as const) {
      try { await writeFile(path.join(dir, name), content, { flag: 'wx' }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const existing = safePath(cwd, `.whiteboard/attachments/${runId}/${name}`);
        if (!(await readRegular(existing, MAX_ATTACHMENT_BYTES)).equals(content)) throw new AttachmentError('Attachment claim conflict');
      }
    }
    results.push(attachment(runId, meta));
  }
  return results;
}

export async function resolveDriverAttachments(cwd: string, runId: string, items: BoardAttachment[], onUnavailable?: (item: BoardAttachment) => void): Promise<DriverTurnAttachment[]> {
  validateScope(runId);
  const root = await realpath(cwd);
  const result: DriverTurnAttachment[] = [];
  let inlineImages = 0;
  function addImage(file: string, name: string, mimeType: string, data: Buffer) {
    if (data.length <= MAX_INLINE_BYTES && inlineImages < 4) {
      inlineImages++;
      result.push({ kind: 'image', name, path: file, mimeType, data: data.toString('base64') });
    } else {
      result.push({ kind: 'file', name, path: file, mimeType });
    }
  }

  for (const item of items) {
    try {
      const relative = item.relPath ?? item.path;
      if (!relative || !['file', 'image', 'snippet'].includes(item.kind)) continue;
      if (relative.toLowerCase().startsWith('.whiteboard/')) {
        if (relative !== `.whiteboard/attachments/${runId}/${item.id}`) throw new AttachmentError('Attachment belongs to a different run');
        const { meta, data, file } = await readUploadedAttachment(root, runId, item.id);
        if (item.kind !== meta.kind) throw new AttachmentError('Attachment kind mismatch');
        if (meta.kind === 'image') addImage(file, meta.label, meta.mimeType, data);
        else result.push({ kind: meta.kind, name: meta.label, path: file, mimeType: meta.mimeType });
        continue;
      }
      if (relative.split('/').some(part => part.toLowerCase() === '.whiteboard')) throw new AttachmentError('Invalid attachment path');
      const file = resolveWorkspaceFile(root, relative);
      const stat = await lstat(file);
      if (!stat.isFile()) throw new AttachmentError('Attachment is not a regular file');
      if (item.kind === 'image') {
        const data = await readRegular(file, MAX_ATTACHMENT_BYTES);
        const mimeType = imageMime(data);
        if (!mimeType || (item.mimeType && item.mimeType !== mimeType)) throw new AttachmentError('Image content does not match MIME type');
        addImage(file, path.basename(file), mimeType, data);
      } else result.push({ kind: item.kind === 'snippet' ? 'snippet' : 'file', name: path.basename(file), path: file });
    } catch (error) {
      if (!onUnavailable || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      onUnavailable(item);
    }
  }
  return result;
}

export async function listWorkspaceFiles(cwd: string, query: string, limit: number): Promise<Array<{ path: string; name: string }>> {
  const root = await realpath(cwd);
  let cached = fileLists.get(root);
  if (!cached || cached.expires <= Date.now()) {
    let paths: string[];
    try {
      const { stdout } = await execFileAsync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
        { cwd: root, env: { ...process.env, LC_ALL: 'C' }, timeout: 5000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
      paths = stdout.split('\0').filter(Boolean);
    } catch (error) {
      // A slow or failed Git index is not a non-Git directory: scanning it would list ignored files.
      const failure = error as { code?: string | number; stderr?: string };
      if (failure.code !== 'ENOENT' && !(failure.code === 128 && failure.stderr?.includes('not a git repository'))) throw error;
      paths = await scanWorkspaceFiles(root);
    }
    cached = { paths, expires: Date.now() + 5000 };
    fileLists.set(root, cached);
  }
  const files: Array<{ path: string; name: string }> = [];
  const search = query.toLowerCase();
  for (const relative of cached.paths) {
    if (!relative.toLowerCase().includes(search) ||
        relative.split('/').some(part => excludedDirectories.has(part.toLowerCase()))) continue;
    try {
      const file = resolveWorkspaceFile(root, relative);
      if (!(await lstat(file)).isFile()) continue;
      files.push({ path: relative, name: path.posix.basename(relative) });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof AttachmentError)) throw error;
    }
    if (files.length >= limit) break;
  }
  return files;
}

async function scanWorkspaceFiles(root: string): Promise<string[]> {
  const queue = [''];
  const files: string[] = [];
  let visited = 0;
  while (queue.length && visited < 5000) {
    const dir = queue.shift()!;
    const entries = await readdir(path.join(root, dir), { withFileTypes: true });
    for (const entry of entries) {
      if (++visited > 5000) break;
      const relative = [dir, entry.name].filter(Boolean).join('/');
      if (entry.isDirectory() && !excludedDirectories.has(entry.name.toLowerCase())) queue.push(relative);
      else if (entry.isFile()) files.push(relative);
    }
  }
  return files;
}
