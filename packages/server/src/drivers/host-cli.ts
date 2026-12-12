import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export interface HostCli {
  command: string;
  args: string[];
  path: string;
  env?: NodeJS.ProcessEnv;
}

function directories() {
  return (process.env.PATH ?? '').split(delimiter).filter(isAbsolute);
}

function cli(file: string): HostCli {
  const path = resolve(file);
  if (!existsSync(path)) throw new Error('CLI not found: ' + path);
  return /\.[cm]?js$/i.test(path) ? { command: process.execPath, args: [path], path } : { command: path, args: [], path };
}

function installed(name: string, packages: string[]): HostCli | undefined {
  for (const dir of directories()) {
    const binary = join(dir, name + (process.platform === 'win32' ? '.exe' : ''));
    if (existsSync(binary)) return cli(binary);
    // npm shims are batch scripts on Windows. Launch the package's own entry
    // directly so session paths and model names never go through cmd.exe.
    for (const sub of packages) {
      const entry = join(dir, dir.endsWith('.bin') ? '..' : 'node_modules', sub);
      if (existsSync(entry)) return cli(entry);
    }
  }
}

function desktopDsh(root: string): HostCli | undefined {
  const command = join(root, 'DeepSeek Harness.exe');
  const path = join(root, 'resources/runtime/cli/bin/dsh.cmd');
  const archive = join(root, 'resources/app.asar');
  if (![command, path, archive].every(existsSync)) return;
  return { command, path, env: { ELECTRON_RUN_AS_NODE: '1' },
    args: ['--expose-internals', join(archive, 'dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')] };
}

export async function dshCommand(): Promise<HostCli> {
  if (process.env.WHITEBOARD_DSH_ENTRY) return cli(process.env.WHITEBOARD_DSH_ENTRY);
  const npm = installed('dsh', ['@deepseek-ai/dsh/lib/bin.js']);
  if (npm) return npm;
  if (process.platform === 'win32') {
    for (const dir of directories()) {
      if (!existsSync(join(dir, 'dsh.cmd'))) continue;
      const match = desktopDsh(resolve(dir, '../../../..'));
      if (match) return match;
    }
    // The desktop installer allows an arbitrary drive and need not update PATH.
    const key = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\1bf39983-50d0-5fe0-9ef4-cece76f67c5e';
    const reg = join(process.env.SystemRoot || 'C:\\Windows', 'System32/reg.exe');
    for (const hive of ['HKCU', 'HKLM']) {
      try {
        const { stdout } = await exec(reg, ['query', hive + '\\' + key, '/v', 'InstallLocation'], { windowsHide: true, timeout: 2500 });
        const root = /InstallLocation\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout)?.[1].trim();
        const match = root && isAbsolute(root) && desktopDsh(root);
        if (match) return match;
      } catch { /* Not installed in this hive. */ }
    }
  }
  throw new Error('DSH CLI not found; add its installation to PATH or set WHITEBOARD_DSH_ENTRY');
}

export function claudeCommand(): string | undefined {
  return installed('claude', ['@anthropic-ai/claude-code/bin/claude.exe'])?.command;
}

export function piCommand(): HostCli {
  if (process.env.WHITEBOARD_PI_ENTRY) return cli(process.env.WHITEBOARD_PI_ENTRY);
  const pi = installed('pi', ['@earendil-works/pi-coding-agent/dist/bundle/cli.js']);
  if (!pi) throw new Error('Pi CLI not found; add pi to PATH or set WHITEBOARD_PI_ENTRY');
  return pi;
}

export function opencodeCommand(): HostCli {
  if (process.env.WHITEBOARD_OPENCODE_BIN) return cli(process.env.WHITEBOARD_OPENCODE_BIN);
  const oc = installed('opencode', ['@opencode/cli/bin/opencode.exe']) ?? installed('opencode2', []);
  if (!oc) throw new Error('OpenCode CLI not found; add opencode to PATH or set WHITEBOARD_OPENCODE_BIN');
  return oc;
}

export function opencodeAcp(readOnly: boolean): HostCli {
  const bin = opencodeCommand();
  const permissions = ['external_directory', 'shell', 'subagent', 'execute', 'question', 'webfetch', 'websearch',
    'generate_image', 'skill', 'automation_*', 'opencode_*', 'edit']
    .map(action => ({ action, resource: '*', effect: action === 'edit' && !readOnly ? 'ask' : 'deny' }));
  // Agent rules are evaluated after global permissions. Scope the same rules
  // to the active agent and hard-deny prohibited actions at the policy layer.
  const config = {
    default_agent: 'build', agents: { build: { permissions } }, permissions,
    policies: [
      { action: 'mcp.use', resource: '*', effect: 'deny' },
      { action: 'plugin.use', resource: '*', effect: 'deny' },
      ...permissions.filter(p => p.effect === 'deny')
        .map(p => ({ action: 'tool.use', resource: p.action + ':*', effect: 'deny' })),
    ],
  };
  return { ...bin, args: [...bin.args, 'acp'], env: {
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true', OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
  } };
}
