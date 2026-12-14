import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { CLIENT_KINDS, type AgentIntegrationStatus, type ClientKind, type InstallIntegrationClientResult, type IntegrationSupportTier } from '@whiteboard/protocol';
import { normalizedPath, resolveAppDataDir, resolveEmbedHtmlPath, resolvePluginAssetsDir } from '../config.js';
import { findCodex } from '../drivers/codex-app-server.js';
import { findAgy } from '../drivers/acp-driver.js';
import { claudeCommand, dshCommand, opencodeCommand, piCommand, type HostCli } from '../drivers/host-cli.js';

const names = { antigravity: 'Antigravity', codex: 'Codex', deepseek: 'DeepSeek Harness', claude: 'Claude Code', pi: 'Pi', opencode: 'OpenCode' };
const tiers: Record<ClientKind, IntegrationSupportTier> = { antigravity: 'full', codex: 'full', deepseek: 'compact',
  claude: 'compact', pi: 'compact', opencode: 'compact' };
const exec = promisify(execFile);
const marketName = 'whiteboard-local';
const pluginId = 'whiteboard@' + marketName;
const catalogPath = '.agents/plugins/marketplace.json';
const marker = '.whiteboard-install.json';
type Receipt = { version: string; files: Record<string, string>; pendingFiles?: Record<string, string>; marketAdded: boolean; registered: boolean };
type Probe = HostCli & { version: string | null; canAdd: boolean; error?: string };

function location(client: ClientKind) {
  const home = process.env.HOME || os.homedir();
  const config = { codex: process.env.CODEX_HOME || path.join(home, '.codex'), deepseek: process.env.DSH_HOME || path.join(home, '.dsh'),
    antigravity: path.join(home, '.gemini'), claude: process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'),
    pi: process.env.PI_CODING_AGENT_DIR || path.join(home, '.pi/agent'),
    opencode: path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode') }[client];
  const target = client === 'codex' ? path.join(config, 'whiteboard-marketplace') : client === 'antigravity' ?
    path.join(config, 'config/plugins/whiteboard') : client === 'pi' ? path.join(config, 'extensions/whiteboard') :
    client === 'opencode' ? path.join(config, 'plugins/whiteboard') : path.join(config, 'skills/whiteboard');
  // Only this one additional file can live outside an extension's own directory.
  const skill = client === 'pi' || client === 'opencode' ? 'skills/whiteboard/SKILL.md' : null;
  const fileFor = (rel: string) => skill && rel === 'SKILL.md' ? ownedPath(config, skill) : ownedPath(target, rel);
  return { config, target, fileFor, targetPaths: skill ? [target, path.join(config, skill)] : [target] };
}

function fromPath(name: string): string | undefined {
  const suffixes = process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const suffix of suffixes) {
      const file = path.join(dir, name + suffix);
      if (fs.existsSync(file)) return file;
    }
  }
}
async function cli(p: Probe, args: string[]) {
  const options = { timeout: 12000, windowsHide: true, maxBuffer: 512 * 1024 };
  const argv = [...p.args, ...args];
  let command = p.command, commandArgs = argv;
  let env = p.env && { ...process.env, ...p.env };
  const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(p.command);
  if (batch) {
    const batchEnv = { ...process.env };
    const quoted = [p.command, ...argv].map((arg, i) => {
      if (/["\r\n]/.test(arg)) throw new Error('Invalid Windows batch argument');
      const key = 'WHITEBOARD_BATCH_ARG_' + i;
      batchEnv[key] = arg;
      return '"%' + key + '%"';
    });
    command = process.env.ComSpec ?? 'cmd.exe';
    commandArgs = ['/d', '/v:off', '/s', '/c', '"' + quoted.join(' ') + '"'];
    env = batchEnv;
  }
  try {
    return await exec(command, commandArgs, { ...options, env, windowsVerbatimArguments: batch });
  } catch (err) {
    const failure = err as Error & { killed?: boolean; code?: number | string; stderr?: string };
    const reason = failure.killed ? `超过 ${options.timeout} ms，进程已终止` : failure.stderr?.trim() || String(failure.code ?? failure.message);
    throw new Error(`${path.basename(p.command)} ${args.join(' ')}：${reason}`, { cause: err });
  }
}
async function probe(client: ClientKind): Promise<Probe | null> {
  let command: string | undefined;
  let tool: HostCli | undefined;
  if (client === 'codex') {
    try { command = await findCodex(); } catch { command = fromPath('codex'); }
  } else if (client === 'antigravity') {
    try { command = findAgy(); } catch { command = fromPath('agy'); }
  } else if (client === 'deepseek' || client === 'pi' || client === 'opencode') {
    try { tool = client === 'deepseek' ? await dshCommand() : client === 'pi' ? piCommand() : opencodeCommand(); }
    catch { command = fromPath(client === 'deepseek' ? 'dsh' : client); }
  } else command = claudeCommand();
  if (!tool && command) tool = { command, args: [], path: command };
  if (!tool) return null;
  const result: Probe = { ...tool, version: null, canAdd: false };
  try { result.version = (await cli(result, ['--version'])).stdout.trim().split(/\r?\n/)[0] || null; }
  catch (err) { result.error = 'CLI 版本探测失败：' + String(err); return result; }
  if (client === 'codex') {
    try { result.canAdd = /^\s*add\s+/m.test((await cli(result, ['plugin', '--help'])).stdout); }
    catch (err) { result.error = 'Codex 插件能力探测失败：' + String(err); }
  }
  return result;
}

function atomic(file: string, bytes: string | Buffer) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + randomUUID() + '.tmp';
  try { fs.writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 }); fs.renameSync(tmp, file); }
  finally { fs.rmSync(tmp, { force: true }); }
}

// A receipt describes files, never a directory to recursively delete.
function ownedPath(root: string, relative: string): string {
  const parts = relative.split('/');
  if (parts.some(p => !p || p === '..' || p === '.' || /[\\:\0]/.test(p))) throw new Error('安装记录包含无效路径');
  let file = root;
  for (const part of ['', ...parts]) {
    file = path.join(file, part);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('插件目标不能是符号链接：' + file);
  }
  return file;
}
function receipt(target: string): Receipt | undefined {
  const file = ownedPath(target, marker);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : undefined;
}
const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex');

function packageFiles(client: ClientKind) {
  const assets = resolvePluginAssetsDir();
  const files = new Map<string, Buffer>();
  const prefix = client === 'codex' ? 'plugins/whiteboard/' : '';
  const copy = (dir: string, dest: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const src = path.join(dir, e.name);
      if (e.isDirectory()) copy(src, dest + e.name + '/');
      else if (e.isFile()) files.set(dest + e.name, fs.readFileSync(src));
      else throw new Error('插件资产不是实体文件：' + src);
    }
  };
  if (tiers[client] === 'compact') {
    const dest = client === 'deepseek' ? 'panel/shared/' : 'shared/';
    for (const name of ['bridge-client.mjs', 'session-store.mjs', 'native-board.mjs', 'native-tool.mjs']) {
      files.set(dest + name, fs.readFileSync(path.join(assets, 'shared', name)));
    }
  }
  if (client === 'deepseek') {
    files.set('SKILL.md', fs.readFileSync(path.join(assets, 'deepseek/skills/whiteboard/SKILL.md')));
    copy(path.join(assets, 'deepseek/panel'), 'panel/');
    // DSH loads one browser factory. It has no filesystem or relative module imports.
    const reader = fs.readFileSync(path.join(assets, 'shared/compact-board.mjs'), 'utf8').replace(/^export /gm, '');
    const entry = files.get('panel/client.js')!.toString('utf8');
    files.set('panel/client.js', Buffer.from(entry.replace('/* @whiteboard/compact-board */', () => reader)));
  } else if (tiers[client] === 'compact') {
    copy(path.join(assets, client), '');
    if (client === 'claude') {
      const code = files.get('hooks/register.js')!.toString('utf8');
      files.set('hooks/register.js', Buffer.from(code.replace('/* @whiteboard/node */ "node"', () => JSON.stringify(process.execPath))));
    }
    if (client === 'pi') files.delete('workspace-guard.mjs');
    files.set('shared/compact-board.mjs', fs.readFileSync(path.join(assets, 'shared/compact-board.mjs')));
    if (client !== 'claude') {
      files.set('shared/workspace-board.mjs', fs.readFileSync(path.join(assets, 'shared/workspace-board.mjs')));
    }
  } else {
    copy(path.join(assets, client), prefix);
    copy(path.join(assets, 'shared'), prefix + 'shared/');
    files.delete(prefix + 'shared/compact-board.mjs');
    files.delete(prefix + 'shared/workspace-board.mjs');
    files.delete(prefix + 'shared/native-board.mjs');
    files.delete(prefix + 'shared/native-tool.mjs');
    files.set(prefix + 'shared/whiteboard-embed.html', fs.readFileSync(resolveEmbedHtmlPath()));
    if (client === 'codex') files.set(catalogPath, Buffer.from(JSON.stringify({
      name: marketName, interface: { displayName: 'Whiteboard 本地插件' }, plugins: [{ name: 'whiteboard',
        source: { source: 'local', path: './plugins/whiteboard' }, policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' }, category: 'Productivity' }],
    })));
  }
  return files;
}

export class AgentIntegrations {
  private probes = new Map<ClientKind, Promise<Probe | null>>();
  private operations = new Map<ClientKind, Promise<InstallIntegrationClientResult>>();
  private getProbe(client: ClientKind) {
    let result = this.probes.get(client);
    if (!result) { result = probe(client); this.probes.set(client, result); }
    return result;
  }
  async scan(refresh = false) {
    if (refresh) { this.probes.clear(); this.desktopProbe = undefined; }
    const found = await Promise.all(CLIENT_KINDS.map(c => this.status(c)));
    return found.sort((a, b) => Number(b.cliAvailable || b.configDirDetected) - Number(a.cliAvailable || a.configDirDetected));
  }
  private async status(client: ClientKind): Promise<AgentIntegrationStatus & { notice: string }> {
    const { config, target, fileFor, targetPaths } = location(client);
    const p = await this.getProbe(client);
    const tier = tiers[client], full = tier === 'full', supported = full || tier === 'compact' || tier === 'skill_only';
    let record: Receipt | undefined;
    let incomplete = false;
    let outdated = false;
    let inspectionError: string | undefined;
    if (supported) {
      try {
        ownedPath(config, path.relative(config, target).split(path.sep).join('/'));
        record = receipt(target);
        if (record) {
          if (client === 'codex' && p?.canAdd) {
            record.registered = await ownsMarketplace(p, target) && await pluginInstalled(p);
            if (!record.registered) inspectionError = '安装核对：所选 Codex CLI 没有列出本地市场或 Whiteboard 插件。';
          }
          incomplete = !!record.pendingFiles || !record.registered || Object.entries(record.files).some(([rel, expected]) => {
            const file = fileFor(rel);
            return !fs.existsSync(file) || hash(fs.readFileSync(file)) !== expected;
          });
          if (tier === 'compact' && !incomplete) {
            outdated = [...packageFiles(client)].some(([rel, data]) => record!.files[rel] !== hash(data));
          }
        } else {
          const entries = tier === 'compact' ? packageFiles(client).keys() :
            [client === 'codex' ? 'plugins/whiteboard/.codex-plugin/plugin.json' : 'plugin.json'];
          if ([...entries].some(entry => fs.existsSync(fileFor(entry)))) inspectionError = '发现未由本安装器管理的插件文件，不会覆盖或卸载。';
        }
      } catch (error) {
        inspectionError = '无法核对本地安装记录：' + String(error);
      }
    }
    const versionFile = path.join(resolvePluginAssetsDir(), 'antigravity/plugin.json');
    const version = supported && fs.existsSync(versionFile) ? String(JSON.parse(fs.readFileSync(versionFile, 'utf8')).version) : null;
    const appExe = process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs/antigravity/Antigravity.exe');
    let notice = { antigravity: '自动弹栏需要 Antigravity 桌面版 ≥ 2.34.0，agy CLI 单独计版本。', codex: '安装不代表当前会话已加载或已信任 Hook。',
      deepseek: '在本机 DSH 桌面或 Web 启用本地插件包，输入 /whiteboard 和需求，自动打开右栏。',
      claude: '需要支持 Mods 的 Claude Code。输入 @whiteboard 和需求，自动打开实时网页看板。',
      pi: '在交互终端输入 @whiteboard 和需求，自动打开实时网页看板。',
      opencode: '在本机主会话输入 @whiteboard 和需求，自动打开实时网页看板。' }[client];
    if (tier === 'compact') notice += ' 由当前会话主导，成员回报送回本对话。';
    if (client === 'antigravity' && appExe && fs.existsSync(appExe)) {
      const appVersion = await this.desktopVersion(appExe);
      if (appVersion) notice = '已检测桌面版 ' + appVersion + '。' + notice;
    }
    const manual = client === 'codex' && (!p?.canAdd || record && !record.registered);
    const steps: Record<ClientKind, string[]> = {
      codex: [...(manual ? ['使用支持 plugin add 的 Codex CLI：', 'codex plugin marketplace add "' + target + '"', 'codex plugin add ' + pluginId] : []),
        '重开主会话并按提示信任 Hook；用 $whiteboard:whiteboard（或 @Whiteboard）发起协作，也可在右上角 Open -> Whiteboard 打开侧边看板。'],
      antigravity: ['重启宿主，调用 /whiteboard 技能。'],
      claude: ['重载插件并信任 Whiteboard Mod。输入 @whiteboard 和需求，或用 /whiteboard 重开本会话看板。', '也可单次加载：claude --plugin-dir "' + target + '"'],
      deepseek: ['在 DSH 插件管理中安装或更新下面的本地包并启用，重启后输入 /whiteboard 和需求。', path.join(target, 'panel'),
        '卸载前请先在 DSH 插件管理中移除该插件包。'],
      pi: ['执行 /reload 后输入 @whiteboard 和需求，/whiteboard 重开看板，/whiteboard close 收起提示。'],
      opencode: ['重开本地会话后输入 @whiteboard 和需求。单独输入 @whiteboard 重开看板。'],
    };
    return { client, displayName: names[client], cliAvailable: !!p?.version, configDirDetected: fs.existsSync(config),
      detectedPath: p?.path ?? (client === 'antigravity' && appExe && fs.existsSync(appExe) ? appExe : null),
      cliVersion: p?.version ?? null, supportTier: tier,
      capabilities: { skill: supported, sidePanel: full || (tier === 'compact' && client !== 'pi'),
        ...(client === 'pi' ? { widget: true } : {}), autoModelDetect: full, hooks: full },
      installStatus: !supported ? 'unsupported' : inspectionError || incomplete || (record && client === 'codex' && p?.error) ? 'partial' : !record ? 'not_installed' : record.version !== version || outdated ? 'outdated' : 'installed',
      installedVersion: record?.version ?? null, bundledVersion: version, targetPaths: supported ? targetPaths : [],
      requiresHostRestart: full || client === 'deepseek' || client === 'opencode',
      requiresUserTrustConfirm: ['codex', 'claude', 'deepseek'].includes(client), loadedInSession: null, hooksTrusted: null,
      notice: [p?.error, inspectionError, notice].filter(Boolean).join(' '),
      postInstallSteps: steps[client] };
  }
  private desktopProbe?: Promise<string>;
  private desktopVersion(file: string) {
    return this.desktopProbe ??= exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '(Get-Item -LiteralPath $env:WHITEBOARD_AGY_APP).VersionInfo.FileVersion'], { windowsHide: true, timeout: 5000,
      env: { ...process.env, WHITEBOARD_AGY_APP: file } }).then(r => r.stdout.trim(), () => '');
  }
  change(client: ClientKind, operation: 'install' | 'uninstall'): Promise<InstallIntegrationClientResult> {
    const run = () => this.apply(client, operation);
    const result = (this.operations.get(client) ?? Promise.resolve()).then(run, run);
    this.operations.set(client, result);
    return result;
  }
  private async apply(client: ClientKind, operation: 'install' | 'uninstall'): Promise<InstallIntegrationClientResult> {
    let error: string | undefined;
    try {
      const status = await this.status(client);
      const { config, target, fileFor } = location(client);
      if (!status.capabilities.skill) throw new Error(status.notice!);
      ownedPath(config, path.relative(config, target).split(path.sep).join('/'));
      const previous = receipt(target);
      const p = await this.getProbe(client);
      const backup = (file: string) => {
        if (fs.existsSync(file)) {
          const dest = path.join(resolveAppDataDir(), 'integration-backups', client, randomUUID(), path.basename(file));
          atomic(dest, fs.readFileSync(file));
        }
      };
      const unregister = async (r: Receipt, removeMarket: boolean) => {
        if (client !== 'codex') return false;
        if (!p?.canAdd) {
          if (r.marketAdded || r.registered) throw new Error('请使用支持管理插件的 Codex CLI 卸载已注册的 Whiteboard 插件');
          return false;
        }
        if (!await ownsMarketplace(p, target)) return false;
        backup(path.join(config, 'config.toml'));
        if (await pluginInstalled(p)) {
          await cli(p, ['plugin', 'remove', pluginId]);
          r.registered = false;
          atomic(path.join(target, marker), JSON.stringify(r));
        }
        const catalog = ownedPath(target, catalogPath);
        // A user-extended marketplace no longer belongs exclusively to Whiteboard.
        const catalogHash = fs.existsSync(catalog) ? hash(fs.readFileSync(catalog)) : null;
        if (removeMarket && r.marketAdded === true && catalogHash && (catalogHash === r.files[catalogPath] || catalogHash === r.pendingFiles?.[catalogPath])) {
          await cli(p, ['plugin', 'marketplace', 'remove', marketName]);
          r.marketAdded = false;
          atomic(path.join(target, marker), JSON.stringify(r));
          return false;
        }
        return true;
      };
      if (operation === 'uninstall') {
        if (!previous && status.installStatus === 'partial') throw new Error(status.notice!);
        if (previous) {
          const keepMarket = await unregister(previous, true);
          const owned = { ...previous.pendingFiles, ...previous.files };
          for (const [rel, digest] of Object.entries(owned)) {
            const file = fileFor(rel);
            if (!fs.existsSync(file)) continue;
            const current = fs.readFileSync(file);
            const currentHash = hash(current);
            if ((currentHash === digest || currentHash === previous.pendingFiles?.[rel]) && !(keepMarket && rel === catalogPath)) fs.unlinkSync(file);
            else if (client === 'codex' && rel === catalogPath) {
              const catalog = JSON.parse(current.toString('utf8'));
              const remaining = catalog.plugins.filter((p: { name: string; source?: { path?: string } }) =>
                p.name !== 'whiteboard' || p.source?.path !== './plugins/whiteboard');
              if (remaining.length !== catalog.plugins.length) {
                backup(file);
                atomic(file, JSON.stringify({ ...catalog, plugins: remaining }, null, 2));
              }
            }
          }
          fs.unlinkSync(ownedPath(target, marker));
          const dirs = new Set([target]);
          for (const rel of Object.keys(owned)) {
            const file = fileFor(rel);
            if (rel === 'SKILL.md' && path.dirname(file) !== target) dirs.add(path.dirname(file));
            else for (let dir = path.dirname(file); dir !== target; dir = path.dirname(dir)) dirs.add(dir);
          }
          for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
            if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
          }
        }
      } else {
        if (!status.cliAvailable && !status.configDirDetected && !status.detectedPath) throw new Error('未检测到该宿主');
        if (!status.bundledVersion) throw new Error('缺少 Whiteboard 插件资源');
        const files = packageFiles(client);
        const baseline = { ...previous?.files };
        for (const rel of files.keys()) {
          const file = fileFor(rel);
          if (!fs.existsSync(file)) continue;
          const current = hash(fs.readFileSync(file));
          if (current !== previous?.files[rel] && current !== previous?.pendingFiles?.[rel]) {
            throw new Error('已有非本安装器管理或已手动修改的文件：' + file);
          }
          baseline[rel] = current;
        }
        const planned = Object.fromEntries([...files].map(([rel, bytes]) => [rel, hash(bytes)]));
        const record: Receipt = { version: status.bundledVersion, files: baseline, pendingFiles: planned, registered: false,
          marketAdded: previous?.marketAdded ?? false };
        if (client === 'codex' && previous?.registered && status.installStatus === 'installed' &&
            [...files].every(([rel, bytes]) => previous.files[rel] === hash(bytes))) return { client, ok: true, status };
        const save = () => atomic(ownedPath(target, marker), JSON.stringify(record));
        // Both hashes stay durable across a crash between replace and receipt commit.
        save();
        const replaced = new Map<string, Buffer | null>();
        try {
          for (const [rel, bytes] of files) {
            const file = fileFor(rel);
            const original = fs.existsSync(file) ? fs.readFileSync(file) : null;
            if (original?.equals(bytes)) continue;
            backup(file);
            atomic(file, bytes);
            replaced.set(file, original);
          }
        } catch (err) {
          for (const [file, original] of replaced) {
            if (original) atomic(file, original);
            else fs.unlinkSync(file);
          }
          if (previous) atomic(ownedPath(target, marker), JSON.stringify(previous));
          else fs.unlinkSync(ownedPath(target, marker));
          throw err;
        }
        record.registered = client !== 'codex';
        if (client === 'codex' && p?.canAdd) {
          backup(path.join(config, 'config.toml'));
          if (previous) await unregister(record, false);
          if (!await ownsMarketplace(p, target)) {
            await cli(p, ['plugin', 'marketplace', 'add', target]);
            record.marketAdded = true;
            save();
          }
          await cli(p, ['plugin', 'add', pluginId]);
          record.registered = true;
        }
        Object.assign(record.files, planned);
        delete record.pendingFiles;
        save();
      }
    } catch (err) { error = err instanceof Error ? err.message : String(err); }
    const status = await this.status(client);
    if (!error && operation === 'install' && client === 'codex' && status.installStatus === 'partial' && (await this.getProbe(client))?.canAdd) {
      error = status.notice;
    }
    return { client, ok: !error, status, ...(error ? { error } : {}) };
  }
}

async function ownsMarketplace(p: Probe, target: string): Promise<boolean> {
  const { stdout } = await cli(p, ['plugin', 'marketplace', 'list', '--json']);
  const list = JSON.parse(stdout) as { marketplaces: { name: string; root: string }[] };
  const existing = list.marketplaces.find(m => m.name === marketName);
  if (!existing) return false;
  if (normalizedPath(existing.root) !== normalizedPath(target)) throw new Error('同名 Codex 市场已被其他目录使用，未覆盖');
  return true;
}

async function pluginInstalled(p: Probe): Promise<boolean> {
  const { stdout } = await cli(p, ['plugin', 'list', '--marketplace', marketName, '--json']);
  const list = JSON.parse(stdout) as { installed: { pluginId: string }[] };
  return list.installed.some(entry => entry.pluginId === pluginId);
}
