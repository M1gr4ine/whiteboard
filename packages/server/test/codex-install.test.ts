import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgentIntegrations } from '../src/integrations/index.js';

test('selected Codex CLI: failed upgrades can roll back or uninstall; only owned markets are removed', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb market & cli-'));
  const config = path.join(root, 'codex'), target = path.join(config, 'whiteboard-marketplace');
  const assets = path.join(root, 'assets');
  const win = process.platform === 'win32';
  const bin = path.join(root, win ? 'codex.bat' : 'codex');
  const vars = { CODEX_HOME: config, HOME: root, USERPROFILE: root, DSH_HOME: path.join(root, 'dsh'),
    WHITEBOARD_APP_DATA_DIR: path.join(root, 'whiteboard'), WHITEBOARD_CODEX_BIN: bin, WHITEBOARD_PLUGINS_DIR: assets };
  const saved = Object.keys(vars).map(key => [key, process.env[key]] as const);
  Object.assign(process.env, vars);
  t.after(() => {
    for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(config);
  fs.cpSync(path.resolve(import.meta.dirname, '../../plugins'), assets, { recursive: true });
  fs.writeFileSync(path.join(assets, 'whiteboard-embed.html'), 'panel-v1');
  const market = 'whiteboard-local', pluginId = 'whiteboard@' + market;
  const registeredMarket = JSON.stringify({ marketplaces: [{ name: market, root: target }] });
  fs.writeFileSync(path.join(config, 'market.on'), registeredMarket);
  fs.writeFileSync(path.join(config, 'market.off'), '{"marketplaces":[]}');
  fs.writeFileSync(path.join(config, 'plugin.on'), JSON.stringify({ installed: [{ pluginId }] }));
  fs.writeFileSync(path.join(config, 'plugin.off'), '{"installed":[]}');
  fs.copyFileSync(path.join(config, 'market.off'), path.join(config, 'market.json'));
  fs.copyFileSync(path.join(config, 'plugin.off'), path.join(config, 'plugin.json'));
  const failAdd = path.join(config, 'fail-add');
  const removals = path.join(config, 'removals');
  fs.writeFileSync(removals, '');

  // Exercise the selected executable and its real argument quoting. Listing state
  // is read-only and needs no second interpreter started by the .bat wrapper.
  const script = win ? [
    '@echo off', 'cd /d "%CODEX_HOME%" || exit /b 2',
    'if "%~1"=="--version" (echo Codex fixture& exit /b 0)',
    'if "%~1 %~2"=="plugin --help" if exist fail-help (echo help-unavailable 1>&2& exit /b 7)',
    'if "%~1 %~2"=="plugin --help" (echo   add  Register plugin& exit /b 0)',
    'if "%~1 %~2 %~3 %~4"=="plugin marketplace list --json" (type market.json& exit /b 0)',
    'if "%~1 %~2"=="plugin list" if exist fail-inspect (echo inspection-unavailable 1>&2& exit /b 8)',
    `if "%~1 %~2 %~3 %~4 %~5"=="plugin list --marketplace ${market} --json" (type plugin.json& exit /b 0)`,
    'if "%~1 %~2 %~3"=="plugin marketplace add" goto addMarket',
    `if "%~1 %~2 %~3 %~4"=="plugin marketplace remove ${market}" (echo removed>>removals& copy /y market.off market.json >nul& exit /b 0)`,
    `if "%~1 %~2 %~3"=="plugin remove ${pluginId}" (copy /y plugin.off plugin.json >nul& exit /b 0)`,
    `if "%~1 %~2 %~3"=="plugin add ${pluginId}" if not exist fail-add (copy /y plugin.on plugin.json >nul& exit /b 0)`,
    'exit /b 1', ':addMarket', 'if not "%~4"=="%CODEX_HOME%\\whiteboard-marketplace" exit /b 2',
    'copy /y market.on market.json >nul', 'exit /b %errorlevel%',
  ].join('\r\n') : `#!/bin/sh
cd "$CODEX_HOME" || exit 2
case "$*" in
  '--version') echo 'Codex fixture';;
  'plugin --help') if test -f fail-help; then echo help-unavailable >&2; exit 7; fi; echo '  add  Register plugin';;
  'plugin marketplace list --json') cat market.json;;
  'plugin list --marketplace ${market} --json') if test -f fail-inspect; then echo inspection-unavailable >&2; exit 8; fi; cat plugin.json;;
  "plugin marketplace add $CODEX_HOME/whiteboard-marketplace") cp market.on market.json;;
  'plugin marketplace remove ${market}') echo removed >> removals && cp market.off market.json;;
  'plugin add ${pluginId}') test ! -f fail-add && cp plugin.on plugin.json;;
  'plugin remove ${pluginId}') cp plugin.off plugin.json;;
  *) exit 1;;
esac
`;
  fs.writeFileSync(bin, script, { mode: 0o700 });
  const marketRoot = () => JSON.parse(fs.readFileSync(path.join(config, 'market.json'), 'utf8')).marketplaces[0]?.root;
  const removalCount = () => fs.readFileSync(removals, 'utf8').trim().split(/\s+/).filter(Boolean).length;
  const manager = new AgentIntegrations();
  const install = () => manager.change('codex', 'install');
  const uninstall = () => manager.change('codex', 'uninstall');
  const failedHelp = path.join(config, 'fail-help'), failedInspection = path.join(config, 'fail-inspect');
  fs.writeFileSync(failedHelp, '');
  const manual = await new AgentIntegrations().change('codex', 'install');
  assert.equal(manual.status.installStatus, 'partial');
  assert.match(manual.status.notice!, /能力探测失败.*plugin --help.*help-unavailable/);
  fs.unlinkSync(failedHelp);
  fs.writeFileSync(failedInspection, '');
  const unverified = await install();
  assert.equal(unverified.ok, false);
  assert.equal(unverified.status.installStatus, 'partial');
  assert.match(unverified.error!, /无法核对.*plugin list.*inspection-unavailable/);
  fs.unlinkSync(failedInspection);
  const first = await install();
  assert.equal(first.status.installStatus, 'installed', JSON.stringify(first));
  assert.equal(marketRoot(), target);
  const plugin = path.join(target, 'plugins/whiteboard');
  const hooks = path.join(plugin, 'hooks.json'), baseline = fs.readFileSync(hooks, 'utf8');
  const html = path.join(plugin, 'shared/whiteboard-embed.html');
  fs.appendFileSync(path.join(assets, 'codex/hooks.json'), '\n');
  fs.writeFileSync(path.join(assets, 'whiteboard-embed.html'), 'panel-v2');
  const rename = fs.renameSync;
  const failCopy = t.mock.method(fs, 'renameSync', (src: fs.PathLike, dest: fs.PathLike) => {
    if (dest === html) throw new Error('interrupted copy');
    return rename(src, dest);
  });
  const aborted = await install();
  failCopy.mock.restore();
  assert.match(aborted.error!, /interrupted copy/);
  assert.equal(fs.readFileSync(hooks, 'utf8'), baseline);
  assert.equal(fs.readFileSync(html, 'utf8'), 'panel-v1');
  fs.writeFileSync(failAdd, '');
  const partial = await install();
  assert.equal(partial.ok, false);
  assert.equal(partial.status.installStatus, 'partial');
  assert.equal(fs.readFileSync(html, 'utf8'), 'panel-v2');
  assert.equal((await uninstall()).ok, true);
  assert.equal(fs.existsSync(target), false);
  assert.equal(removalCount(), 1);

  fs.unlinkSync(failAdd);
  fs.writeFileSync(path.join(config, 'market.json'), registeredMarket);
  assert.equal((await install()).status.installStatus, 'installed');
  assert.equal((await uninstall()).ok, true);
  assert.equal(marketRoot(), target);
  assert.equal(removalCount(), 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(target, '.agents/plugins/marketplace.json'), 'utf8')).plugins, []);
});
