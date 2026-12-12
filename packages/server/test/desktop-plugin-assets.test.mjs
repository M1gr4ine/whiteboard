import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bundlePluginAssets } from '../../../scripts/build-desktop.mjs';

test('staging and portable packaging discard retired plugin files', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-asset-copy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const html = path.join(root, 'whiteboard-embed.html');
  fs.writeFileSync(html, 'current board');
  let source = path.resolve(import.meta.dirname, '../../plugins'), embed = html;
  for (const dest of ['staging', 'release']) {
    const resources = path.join(root, dest);
    const target = path.join(resources, 'plugins');
    fs.mkdirSync(path.join(target, 'shared'), { recursive: true });
    fs.writeFileSync(path.join(target, 'shared/retired.mjs'), 'old');
    bundlePluginAssets(source, embed, resources);
    assert.equal(fs.existsSync(path.join(target, 'shared/retired.mjs')), false);
    assert.ok(fs.existsSync(path.join(target, 'codex/.codex-plugin/plugin.json')));
    for (const file of ['claude/hooks/register.js', 'deepseek/panel/client.js', 'pi/index.ts', 'pi/workspace-guard.mjs',
      'opencode/tui.tsx', 'shared/compact-board.mjs', 'shared/workspace-board.mjs']) {
      assert.ok(fs.existsSync(path.join(target, file)), file);
    }
    source = target;
    embed = path.join(target, 'whiteboard-embed.html');
    assert.equal(fs.readFileSync(embed, 'utf8'), 'current board');
  }
});
