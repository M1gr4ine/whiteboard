import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BoardEngine } from '@whiteboard/engine';
import { WorkspaceBoardMirror } from '../src/drivers/mirror.js';
import { installLegacyPresets } from './fixtures/legacy-presets.js';

async function syncTwice(cwd: string) {
  const engine = new BoardEngine({ transport: null });
  installLegacyPresets(engine);
  const mirror = new WorkspaceBoardMirror(engine);
  try {
    const { run } = engine.startRun({ title: 'worktree', requirement: 'test', project: cwd, presetId: 'quick-fix' });
    await mirror.syncRun(run.runId);
    await mirror.syncRun(run.runId);
  } finally {
    await mirror.close();
    engine.close();
  }
}

test('mirror resolves a relative gitdir and commondir and preserves the shared exclude', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-worktree-'));
  try {
    const cwd = path.join(root, 'checkout');
    const gitDir = path.join(root, 'repo', '.git', 'worktrees', 'checkout');
    const info = path.join(root, 'repo', '.git', 'info');
    await mkdir(cwd);
    await mkdir(gitDir, { recursive: true });
    await mkdir(info, { recursive: true });
    await writeFile(path.join(cwd, '.git'), `gitdir: ${path.relative(cwd, gitDir)}\n`);
    await writeFile(path.join(gitDir, 'commondir'), '../..\n');
    await writeFile(path.join(info, 'exclude'), '# existing');
    await syncTwice(cwd);
    assert.equal(await readFile(path.join(info, 'exclude'), 'utf8'), '# existing\n.whiteboard/\n');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('mirror ignores its files in a real linked worktree', async t => {
  if (spawnSync('git', ['--version']).error) return t.skip('git is unavailable');
  const root = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-real-worktree-'));
  try {
    const repo = path.join(root, 'repo');
    const cwd = path.join(root, 'linked');
    await mkdir(repo);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' }).toString();
    git('init');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-m', 'fixture');
    git('worktree', 'add', '--detach', cwd);
    const exclude = path.join(repo, '.git', 'info', 'exclude');
    const before = await readFile(exclude, 'utf8');
    await syncTwice(cwd);
    assert.equal(await readFile(exclude, 'utf8'), before + (before && !before.endsWith('\n') ? '\n' : '') + '.whiteboard/\n');
    assert.match(execFileSync('git', ['check-ignore', '.whiteboard/test'], { cwd }).toString(), /\.whiteboard/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('mirror also works outside a repository', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-no-git-'));
  try { await syncTwice(cwd); }
  finally { await rm(cwd, { recursive: true, force: true }); }
});

test('mirror preserves the exclude in a regular repository', async () => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'whiteboard-git-'));
  try {
    const info = path.join(cwd, '.git', 'info');
    await mkdir(info, { recursive: true });
    await writeFile(path.join(info, 'exclude'), '# existing\n');
    await syncTwice(cwd);
    assert.equal(await readFile(path.join(info, 'exclude'), 'utf8'), '# existing\n.whiteboard/\n');
  } finally { await rm(cwd, { recursive: true, force: true }); }
});
