import assert from 'node:assert/strict';
import test from 'node:test';
import {
  appendDirReferencesToText,
  DESKTOP_DRAG_EVENT,
  discardDroppedPaths,
  extractBrowserDroppedFiles,
  formatDropFeedback,
  inspectDroppedPaths,
  isDesktopDropWindow,
  makeAttachmentId,
  planSessionDrop,
  readDroppedFile,
  subscribeDesktopDrag,
} from '../src/api/desktopDrop.ts';

test('desktop file-drop bridge is restricted to the desktop main window', async t => {
  assert.equal(isDesktopDropWindow(), false);
  t.after(() => { delete globalThis.window; });

  const calls = [];
  globalThis.window = { location: { pathname: '/', search: '' } };
  assert.equal(isDesktopDropWindow(), false);
  await assert.rejects(inspectDroppedPaths('drop_1', 'F:/repo'), /主窗口/);

  window.__TAURI_INTERNALS__ = {
    invoke: async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'inspect_dropped_paths') return { dropId: args.dropId, items: [] };
      if (cmd === 'read_dropped_file') return new Uint8Array([1, 2, 3]).buffer;
      return undefined;
    },
  };

  for (const search of ['?mode=hud', '?mode=embed', '?runId=run_1']) {
    window.location.search = search;
    assert.equal(isDesktopDropWindow(), false);
    await assert.rejects(inspectDroppedPaths('drop_1'), /主窗口/);
    await assert.rejects(readDroppedFile('drop_1', 0), /主窗口/);
  }
  assert.deepEqual(calls, []);

  window.location.search = '';
  assert.equal(isDesktopDropWindow(), true);
  assert.deepEqual(await inspectDroppedPaths('drop_1', ' F:/repo '), { dropId: 'drop_1', items: [] });
  assert.deepEqual(Array.from(await readDroppedFile('drop_1', 0)), [1, 2, 3]);
  await discardDroppedPaths('drop_1');
  assert.deepEqual(calls, [
    ['inspect_dropped_paths', { dropId: 'drop_1', workspaceCwd: 'F:/repo' }],
    ['read_dropped_file', { dropId: 'drop_1', index: 0 }],
    ['discard_dropped_paths', { dropId: 'drop_1' }],
  ]);
});

test('subscribeDesktopDrag parses valid desktop drag phases and ignores malformed payloads', t => {
  t.after(() => { delete globalThis.window; });
  const listeners = new Set();
  globalThis.window = {
    addEventListener: (name, fn) => { if (name === DESKTOP_DRAG_EVENT) listeners.add(fn); },
    removeEventListener: (name, fn) => { if (name === DESKTOP_DRAG_EVENT) listeners.delete(fn); },
  };
  const received = [];
  const unsubscribe = subscribeDesktopDrag((detail) => received.push(detail));
  const emit = (detail) => { for (const fn of listeners) fn({ detail }); };

  emit({ phase: 'enter', count: 3 });
  emit({ phase: 'drop', dropId: 'drop_abc', count: 3 });
  emit({ phase: 'leave' });
  emit({ phase: 'drop', count: 1 }); // missing dropId -> ignored
  emit(null);
  unsubscribe();
  emit({ phase: 'enter', count: 9 });

  assert.deepEqual(received, [
    { phase: 'enter', count: 3 },
    { phase: 'drop', dropId: 'drop_abc', count: 3 },
    { phase: 'leave' },
  ]);
});

test('planSessionDrop deduplicates workspace files, enforces slot caps, and classifies mixed drops', () => {
  const items = [
    { index: 0, kind: 'workspace_file', label: 'App.tsx', relPath: 'src/App.tsx', sizeBytes: 1200 },
    { index: 1, kind: 'workspace_file', label: 'App.tsx', relPath: 'src/App.tsx', sizeBytes: 1200 },
    { index: 2, kind: 'workspace_image', label: 'ui.png', relPath: 'docs/ui.png', sizeBytes: 4096, mimeType: 'image/png' },
    { index: 3, kind: 'external_file', label: 'log.txt', sizeBytes: 512, mimeType: null },
    { index: 4, kind: 'external_file', label: 'extra.txt', sizeBytes: 256, mimeType: null },
    { index: 5, kind: 'workspace_dir', label: 'components', relPath: 'src/components', fullPath: 'F:\\repo\\src\\components' },
    { index: 6, kind: 'workspace_dir', label: 'repo', relPath: '.', fullPath: 'F:\\repo' },
    { index: 7, kind: 'external_dir', label: 'Downloads', fullPath: 'C:\\Users\\me\\Downloads' },
    { index: 8, kind: 'error', label: 'huge.zip', message: '超过 10 MB 大小限制' },
  ];

  const plan = planSessionDrop(items, new Set(['src/existing.ts']), 2);
  assert.equal(plan.workspaceFiles.length, 2);
  assert.deepEqual(plan.workspaceFiles.map(i => i.relPath), ['src/App.tsx', 'docs/ui.png']);
  assert.equal(plan.skippedDuplicates, 1);
  assert.equal(plan.externalFiles.length, 0);
  assert.equal(plan.overflowCount, 2);
  assert.deepEqual(plan.workspaceDirs, ['src/components/', './']);
  assert.deepEqual(plan.externalDirs, ['Downloads']);
  assert.deepEqual(plan.errors, ['「huge.zip」超过 10 MB 大小限制']);

  const feedback = formatDropFeedback(plan, 8);
  assert.ok(feedback);
  assert.match(feedback, /最多 8 个附件/);
  assert.match(feedback, /huge\.zip/);
  assert.match(feedback, /Downloads/);

  const dupOnly = planSessionDrop([items[0]], new Set(['src/App.tsx']), 8);
  assert.equal(formatDropFeedback(dupOnly, 8), '所拖入的工作区文件已在附件栏中');
});

test('appendDirReferencesToText formats workspace folder paths without duplicating existing entries', () => {
  assert.equal(appendDirReferencesToText('', ['src/chat/']), '`src/chat/` ');
  assert.equal(
    appendDirReferencesToText('请检查', ['src/chat/', 'docs/']),
    '请检查 `src/chat/` `docs/` ',
  );
  assert.equal(
    appendDirReferencesToText('请检查 `src/chat/` 的实现', ['src/chat/', 'docs/']),
    '请检查 `src/chat/` 的实现 `docs/` ',
  );
  assert.match(makeAttachmentId(), /^att_[a-f0-9]{12}$/);
});

test('extractBrowserDroppedFiles filters directories detected via webkitGetAsEntry', () => {
  const fileA = { name: 'a.txt', size: 10 };
  const fakeTransfer = {
    items: [
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: true }), getAsFile: () => ({ name: 'dir', size: 0 }) },
      { kind: 'file', webkitGetAsEntry: () => ({ isDirectory: false }), getAsFile: () => fileA },
      { kind: 'string', getAsFile: () => null },
    ],
    files: [fileA],
  };
  const extracted = extractBrowserDroppedFiles(fakeTransfer);
  assert.deepEqual(extracted.files, [fileA]);
  assert.equal(extracted.ignoredDirCount, 1);
});
