/**
 * Seeded extensible SE role profiles, builtin workflow presets, honest provider
 * capability/quota metadata, and shared protocol helper functions.
 */

import { BOARD_DECISION_PREFIX } from './rpc.js';
import type {
  OfferedProject,
  ProviderCapability,
  RoleProfile,
  RoleProfileKind,
  SwarmStyle,
  WorkflowPreset,
} from './types.js';

export const ROLE_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,23}$/;

export const DEFAULT_UNDO_WINDOW_MS = 5_000;

export const DEFAULT_ROLE_PROFILES: RoleProfile[] = [
  {
    roleId: 'tech-lead',
    kind: 'role',
    title: '技术负责人 / 架构师',
    responsibilities: '需求定界、架构设计与任务拆解、按专长派工（调研交 @investigator、方案核查与建议交 @advisor、审查验收交 @reviewer）并裁决收敛交付',
    client: 'antigravity',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 1,
    accentColor: '#3B82F6',
    builtin: true,
  },
  {
    roleId: 'backend',
    kind: 'role',
    title: '后端 / 系统工程师',
    responsibilities: '核心状态机、SQLite WAL 存储、IPC / MCP 服务端与并发事务实现',
    client: 'codex',
    model: 'gpt-6.2-astra',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 2,
    accentColor: '#10B981',
    builtin: true,
  },
  {
    roleId: 'frontend',
    kind: 'role',
    title: '前端 / 客户端工程师',
    responsibilities: '多区工作台布局、状态同步、GPU 合成器级动效与交互体验实现',
    client: 'antigravity',
    model: 'gemini-4-carbon',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 3,
    accentColor: '#0EA5E9',
    builtin: true,
  },
  {
    roleId: 'reviewer',
    kind: 'role',
    title: '审查与测试验收',
    responsibilities: '方案与源码事实核查、代码架构与并发边界审查、自动化测试与端到端交付验收',
    client: 'codex',
    model: 'gpt-6.2-sol',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'read-only',
    enabled: true,
    sortOrder: 4,
    accentColor: '#F59E0B',
    builtin: true,
  },
  {
    roleId: 'investigator',
    kind: 'role',
    title: '信息调查师',
    responsibilities: '以调研取证为主（只读），检索源码和文档并把证据发到看板交给同事，不改文件',
    client: 'codex',
    model: 'gpt-6.1-terra',
    reasoningEffort: null,
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'read-only',
    enabled: true,
    sortOrder: 5,
    accentColor: '#8B5CF6',
    builtin: true,
  },
  {
    roleId: 'advisor',
    kind: 'role',
    title: '方案顾问',
    responsibilities: '对架构与实现方案做源码事实核查、风险权衡与可行性建议（只读），不改文件',
    client: 'codex',
    model: 'gpt-6.2-astra',
    reasoningEffort: 'xhigh',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'read-only',
    enabled: true,
    sortOrder: 6,
    accentColor: '#EC4899',
    builtin: true,
  },
  {
    roleId: 'neon',
    kind: 'capability',
    title: 'Gemini 4 Neon',
    responsibilities: '全局规划、需求拆解与多方案权衡，长上下文综合',
    client: 'antigravity',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 11,
    accentColor: '#3B82F6',
    builtin: true,
  },
  {
    roleId: 'astra',
    kind: 'capability',
    title: 'GPT-6.2 Astra',
    responsibilities: '严谨实现与重构，并发、事务、状态机等强推理任务，测试编写',
    client: 'codex',
    model: 'gpt-6.2-astra',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 12,
    accentColor: '#10B981',
    builtin: true,
  },
  {
    roleId: 'carbon',
    kind: 'capability',
    title: 'Gemini 4 Carbon',
    responsibilities: '多模态 UI 还原与视觉细节，交互与动效实现，快速迭代',
    client: 'antigravity',
    model: 'gemini-4-carbon',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 13,
    accentColor: '#0EA5E9',
    builtin: true,
  },
  {
    roleId: 'sol',
    kind: 'capability',
    title: 'GPT-6.2 Sol',
    responsibilities: '细致审查与事实核查，识别边界与回归风险（只读）',
    client: 'codex',
    model: 'gpt-6.2-sol',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'read-only',
    enabled: true,
    sortOrder: 14,
    accentColor: '#F59E0B',
    builtin: true,
  },
  {
    roleId: 'terra',
    kind: 'capability',
    title: 'GPT-6.1 Terra',
    responsibilities: '大范围检索源码与文档并整理证据，低成本、高吞吐（只读）',
    client: 'codex',
    model: 'gpt-6.1-terra',
    reasoningEffort: null,
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'read-only',
    enabled: true,
    sortOrder: 15,
    accentColor: '#8B5CF6',
    builtin: true,
  },
];

export const DEFAULT_WORKFLOW_PRESETS: WorkflowPreset[] = [
  {
    presetId: 'swarm-auto',
    name: '岗位编排',
    description: '按岗位职责分工：主导人拆解目标并派给对应岗位，审查意见统一由主导人裁决',
    builtin: true,
    mode: 'swarm',
    swarmStyle: 'roles',
    coordinatorRoleId: 'tech-lead',
    includeAllEnabledRoles: true,
    maxAutonomousTurns: 12,
    stages: [
      {
        id: 'swarm-collab',
        title: 'Swarm 智能编排',
        description: '主导人根据各角色擅长方向动态拆解工作组、并行派发并收敛验收',
        roleIds: [
          'tech-lead',
          'backend',
          'frontend',
          'reviewer',
          'investigator',
          'advisor',
        ],
        handoff: 'user_gate',
      },
    ],
  },
  {
    presetId: 'swarm-capability',
    name: '能力编排',
    description: '按模型能力派工：主导人根据各模型的擅长匹配任务，成员间可直接交接与返工，关键结论自动抄送主导人',
    builtin: true,
    mode: 'swarm',
    swarmStyle: 'capability',
    coordinatorRoleId: 'neon',
    includeAllEnabledRoles: true,
    maxAutonomousTurns: 12,
    stages: [
      {
        id: 'swarm-collab',
        title: '能力编排',
        description: '主导人按模型能力动态拆解、并行派发并收敛验收',
        roleIds: ['neon', 'astra', 'carbon', 'sol', 'terra'],
        handoff: 'user_gate',
      },
    ],
  },
];

export const DEFAULT_PROVIDER_CAPABILITIES: ProviderCapability[] = [
  {
    client: 'antigravity',
    displayName: 'Antigravity',
    atStart: true,
    perMessage: true,
    defaultModel: 'gemini-4-neon',
    honestDefaultNotice: '原生 agy acp 驱动 · 支持按会话显式选模',
    requiresHoldConfirmForCustomModel: false,
    supportsCliDaemon: false,
    available: true,
    models: [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        client: 'antigravity',
        isDefault: true,
        contextWindow: 1_000_000,
        note: '适合架构设计与复杂上下文推理',
      },
      {
        id: 'gemini-4-carbon',
        label: 'Gemini 4 Carbon',
        client: 'antigravity',
        contextWindow: 1_000_000,
        note: '高效前端实现、测试验收与日志核查',
      },
      {
        id: 'gemini-4-hydrogen',
        label: 'Gemini 4 Hydrogen',
        client: 'antigravity',
        contextWindow: 1_000_000,
        note: '极速轻量响应',
      },
      {
        id: 'claude-opus-5-5',
        label: 'Claude Opus 5.5 (AG)',
        client: 'antigravity',
        contextWindow: 200_000,
        note: 'Antigravity 托管通道',
      },
      {
        id: 'claude-sonnet-5-5',
        label: 'Claude Sonnet 5.5 (AG)',
        client: 'antigravity',
        contextWindow: 200_000,
        note: 'Antigravity 托管通道',
      },
    ],
  },
  {
    client: 'codex',
    displayName: 'Codex',
    atStart: true,
    perMessage: true,
    defaultModel: 'gpt-6.2-astra',
    honestDefaultNotice: '原生 codex app-server 驱动 · 支持并发独立锁模型与只读沙箱隔离',
    requiresHoldConfirmForCustomModel: false,
    supportsCliDaemon: true,
    available: true,
    models: [
      {
        id: 'gpt-6.2-astra',
        label: 'GPT-6.2-Astra (默认主力)',
        client: 'codex',
        isDefault: true,
        contextWindow: 400_000,
        note: '后端实现、状态机与系统重构主力模型',
      },
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2-Sol (只读审查)',
        client: 'codex',
        contextWindow: 400_000,
        note: '适合搭配只读沙箱并发做代码审查与缺陷深挖',
      },
      {
        id: 'gpt-6.1-terra',
        label: 'GPT-6.1 Terra (只读调研)',
        client: 'codex',
        contextWindow: 400_000,
        note: '适合搭配只读沙箱做大范围源码与文档检索取证，低成本、高吞吐',
      },
      {
        id: 'gpt-5.4-codex',
        label: 'GPT-5.4 Codex',
        client: 'codex',
        contextWindow: 256_000,
        note: '经典 Codex 模型通道',
      },
    ],
  },
  {
    client: 'claude',
    displayName: 'Claude Code',
    atStart: true,
    perMessage: false,
    defaultModel: 'claude-sonnet-4-6',
    honestDefaultNotice: '支持启动参数 --model 锁定（单会话全程固定）',
    requiresHoldConfirmForCustomModel: false,
    supportsCliDaemon: false,
    available: true,
    models: [
      {
        id: 'claude-opus-4-6',
        label: 'Claude Opus 4.6',
        client: 'claude',
        contextWindow: 200_000,
        note: '适合 Tech Lead 定界与复杂重构',
      },
      {
        id: 'claude-sonnet-4-6',
        label: 'Claude Sonnet 4.6',
        client: 'claude',
        isDefault: true,
        contextWindow: 200_000,
        note: '前后端实现主力模型',
      },
      {
        id: 'claude-haiku-4-5',
        label: 'Claude Haiku 4.5',
        client: 'claude',
        contextWindow: 200_000,
      },
    ],
  },
  {
    client: 'deepseek',
    displayName: 'DeepSeek Harness',
    atStart: true,
    perMessage: true,
    defaultModel: 'deepseek-reasoner',
    honestDefaultNotice: '支持单轮显式指定模型',
    requiresHoldConfirmForCustomModel: false,
    supportsCliDaemon: false,
    available: true,
    models: [
      {
        id: 'deepseek-reasoner',
        label: 'DeepSeek Reasoner',
        client: 'deepseek',
        isDefault: true,
        contextWindow: 128_000,
      },
      {
        id: 'deepseek-chat',
        label: 'DeepSeek Chat',
        client: 'deepseek',
        contextWindow: 128_000,
      },
    ],
  },
  {
    client: 'pi',
    displayName: 'Pi Coding Agent',
    atStart: true,
    perMessage: false,
    defaultModel: 'pi-coder-v2',
    available: true,
    models: [
      {
        id: 'pi-coder-v2',
        label: 'Pi Coder v2',
        client: 'pi',
        isDefault: true,
        contextWindow: 128_000,
      },
    ],
  },
  {
    client: 'opencode',
    displayName: 'OpenCode',
    atStart: true,
    perMessage: false,
    defaultModel: 'opencode-default',
    honestDefaultNotice: '支持 OpenCode 2 MCP 调用方身份透传',
    available: true,
    models: [
      {
        id: 'opencode-default',
        label: 'OpenCode Default',
        client: 'opencode',
        isDefault: true,
        contextWindow: 200_000,
      },
    ],
  },
];

export const DEFAULT_OFFERED_PROJECTS: OfferedProject[] = [
  {
    projectId: 'whiteboard',
    name: 'whiteboard',
    workspaceCwd: 'E:\\whiteboard',
  },
  {
    projectId: 'agent-hud-open',
    name: 'agent-hud-open',
    workspaceCwd: 'E:\\agent-hud-open',
  },
];

export function resolveSwarmStyle(
  preset: Pick<WorkflowPreset, 'mode' | 'swarmStyle'> | null | undefined,
): SwarmStyle | null {
  if (!preset || preset.mode !== 'swarm') {
    return null;
  }
  return preset.swarmStyle === 'capability' ? 'capability' : 'roles';
}

export function profileKindForStyle(style: SwarmStyle): RoleProfileKind {
  return style === 'capability' ? 'capability' : 'role';
}

export function formatDecisionId(runId: string, seq: number): string {
  return `${BOARD_DECISION_PREFIX}${runId}:${seq}`;
}

export function parseDecisionId(
  decisionId: string,
): { runId: string; seq: number } | null {
  if (!decisionId.startsWith(BOARD_DECISION_PREFIX)) {
    return null;
  }
  const rest = decisionId.slice(BOARD_DECISION_PREFIX.length);
  const lastColon = rest.lastIndexOf(':');
  if (lastColon <= 0) {
    return null;
  }
  const runId = rest.slice(0, lastColon);
  const seqNum = Number.parseInt(rest.slice(lastColon + 1), 10);
  if (!runId || !Number.isInteger(seqNum) || seqNum <= 0) {
    return null;
  }
  return { runId, seq: seqNum };
}

/**
 * Extracts normalized mention tokens (`@role`, `@user`, `at-all`) from post text.
 */
export function extractMentions(text: string, explicitMentions?: string[]): string[] {
  const result = new Set<string>();
  const addToken = (raw: string) => {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return;
    if (trimmed === '@all' || trimmed === 'at-all') {
      result.add('at-all');
      return;
    }
    const normalized = trimmed.startsWith('@') ? trimmed : `@${trimmed}`;
    const bare = normalized.slice(1);
    if (bare === 'user' || ROLE_ID_REGEX.test(bare)) {
      result.add(normalized);
    }
  };

  if (explicitMentions) {
    for (const token of explicitMentions) {
      addToken(token);
    }
    return [...result];
  }

  // Examples in Markdown are documentation; only mentions in prose route work.
  let fence = '';
  const prose = text.split(/\r?\n/).map(line => {
    const marker = /^\s*(?:>\s*)*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = '';
      return '';
    }
    if (marker && (marker[1][0] === '~' || !marker[2].includes('`'))) {
      fence = marker[1];
      return '';
    }
    return line;
  }).join('\n').replace(/(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, ' ');

  const regex = /(?:^|[\s([{"'，。！？、；：])@([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-])/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(prose)) !== null) {
    addToken(`@${match[1]}`);
  }

  return Array.from(result);
}

export function formatTokensShort(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}k`;
  }
  return String(tokens);
}

export function formatCostUsd(costMicrosUsd: number): string {
  const usd = costMicrosUsd / 1_000_000;
  if (usd < 0.01 && usd > 0) {
    return '<$0.01';
  }
  return `$${usd.toFixed(2)}`;
}
