/**
 * Seeded extensible SE role profiles, builtin workflow presets, honest provider
 * capability/quota metadata, and shared protocol helper functions.
 */

import { BOARD_DECISION_PREFIX } from './rpc.js';
import type {
  OfferedProject,
  ProviderCapability,
  RoleProfile,
  WorkflowPreset,
} from './types.js';

export const ROLE_ID_REGEX = /^[a-z0-9][a-z0-9_-]{0,23}$/;

export const DEFAULT_UNDO_WINDOW_MS = 5_000;

export const DEFAULT_ROLE_PROFILES: RoleProfile[] = [
  {
    roleId: 'tech-lead',
    title: '技术负责人 / PM',
    responsibilities: '需求定界、边界澄清、统筹各阶段节奏与最终交付把关',
    client: 'antigravity',
    model: 'gemini-4-neon',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 1,
    accentColor: '#3B82F6',
    builtin: true,
  },
  {
    roleId: 'architect',
    title: '系统架构师',
    responsibilities: '源码摸底、模块拆分、SQLite Schema / 协议接口与关键取舍设计',
    client: 'antigravity',
    model: 'gemini-4-neon',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 2,
    accentColor: '#6366F1',
    builtin: true,
  },
  {
    roleId: 'fact-checker',
    title: '事实审查员',
    responsibilities: '审核检验方案、结论与代码或仓库事实是否相符，向技术负责人和系统架构师提供有证据支撑的反馈',
    client: 'codex',
    model: 'gpt-6.2-astra',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'read-only',
    enabled: true,
    sortOrder: 3,
    accentColor: '#EC4899',
    builtin: true,
  },
  {
    roleId: 'backend',
    title: '后端 / 系统工程师',
    responsibilities: '核心状态机、SQLite WAL 存储、IPC / MCP 服务端与并发事务实现',
    client: 'codex',
    model: 'gpt-6.2-astra',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 4,
    accentColor: '#10B981',
    builtin: true,
  },
  {
    roleId: 'frontend',
    title: '前端 / 客户端工程师',
    responsibilities: '多区工作台布局、状态同步、GPU 合成器级动效与交互体验实现',
    client: 'antigravity',
    model: 'gemini-4-carbon',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 5,
    accentColor: '#0EA5E9',
    builtin: true,
  },
  {
    roleId: 'reviewer',
    title: '代码与架构审查',
    responsibilities: '源码事实核准、锁顺序与竞态审计、反模式与过度防御挑刺',
    client: 'codex',
    model: 'gpt-6.2-sol',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'read-only',
    enabled: true,
    sortOrder: 6,
    accentColor: '#F59E0B',
    builtin: true,
  },
  {
    roleId: 'qa',
    title: '测试与验收工程师',
    responsibilities: '编译检查、强制验收测试、边界回归与端到端视觉验收',
    client: 'antigravity',
    model: 'gemini-4-carbon',
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 7,
    accentColor: '#14B8A6',
    builtin: true,
  },
  {
    roleId: 'investigator',
    title: '信息调查师',
    responsibilities: '以调研取证为主，检索源码和文档并将证据交给同事。当前通道有工作区读写权限；需要强制只读可切换至 Codex 或 Claude 的只读沙箱。',
    client: 'antigravity',
    model: 'gemini-4-hydrogen',
    reasoningEffort: null,
    codexLaunchMode: 'auto',
    workspaceMode: 'shared',
    sandboxMode: 'workspace-write',
    enabled: true,
    sortOrder: 8,
    accentColor: '#8B5CF6',
    builtin: true,
  },
];

export const DEFAULT_WORKFLOW_PRESETS: WorkflowPreset[] = [
  {
    presetId: 'full-delivery',
    name: '完整工程交付',
    description: '定界 → 架构契约 → 前后端并行研发（汇合门禁）→ 审查 → QA 验收',
    builtin: true,
    mode: 'pipeline',
    maxAutonomousTurns: 0,
    stages: [
      {
        id: 'scope',
        title: '1. 需求定界',
        description: '明确范围、验收标准与非目标',
        roleIds: ['tech-lead'],
        handoff: 'auto_on_done',
      },
      {
        id: 'architecture',
        title: '2. 架构与契约',
        description: '输出模块边界、Schema 与接口契约',
        roleIds: ['architect'],
        handoff: 'auto_on_done',
      },
      {
        id: 'parallel-impl',
        title: '3. 并行研发',
        description: '后端与前端按契约并行实现，双双 [done] 后自动触发汇合门禁',
        roleIds: ['backend', 'frontend'],
        handoff: 'auto_on_done',
      },
      {
        id: 'review',
        title: '4. 代码审查',
        description: '核查源码事实、边界竞态与性能不变量',
        roleIds: ['reviewer'],
        handoff: 'auto_on_done',
      },
      {
        id: 'qa',
        title: '5. 测试验收',
        description: '执行自动化验收测试与端到端核验',
        roleIds: ['qa'],
        handoff: 'user_gate',
      },
    ],
  },
  {
    presetId: 'parallel-feature',
    name: '前后端并行冲刺',
    description: '架构方案 → 前后端并行开发（汇合门禁）→ QA 联调验收',
    builtin: true,
    mode: 'pipeline',
    maxAutonomousTurns: 0,
    stages: [
      {
        id: 'design',
        title: '1. 方案设计',
        description: '快速定义数据结构与前后端联调接口',
        roleIds: ['architect'],
        handoff: 'auto_on_done',
      },
      {
        id: 'parallel-build',
        title: '2. 并行开发',
        description: '后端与前端并行交付，汇合后推进验收',
        roleIds: ['backend', 'frontend'],
        handoff: 'auto_on_done',
      },
      {
        id: 'verify',
        title: '3. 联调验收',
        description: '编译构建与核心场景验收',
        roleIds: ['qa'],
        handoff: 'user_gate',
      },
    ],
  },
  {
    presetId: 'quick-fix',
    name: '快速修复与审查',
    description: '适合边界清晰的小型修复：后端 (gpt-6.2-astra) 定位实现 → 只读审查 (gpt-6.2-sol) 核验合入',
    builtin: true,
    mode: 'pipeline',
    maxAutonomousTurns: 0,
    stages: [
      {
        id: 'implement',
        title: '1. 定位与修复',
        description: '复现根因并完成最小化修复与单测',
        roleIds: ['backend'],
        handoff: 'auto_on_done',
      },
      {
        id: 'review',
        title: '2. 审查合入',
        description: '只读沙箱审查代码事实、回归覆盖与零副作用',
        roleIds: ['reviewer'],
        handoff: 'auto_on_done',
      },
    ],
  },
  {
    presetId: 'codex-parallel-review',
    name: '双 Codex 边写边审',
    description: '单工作区并发拉起 @backend (gpt-6.2-astra) 与 @reviewer (gpt-6.2-sol 只读沙箱) 同跑并汇合',
    builtin: true,
    mode: 'pipeline',
    maxAutonomousTurns: 0,
    stages: [
      {
        id: 'dual-codex',
        title: '1. 并发实现与只读审查',
        description: '后端与只读审查并行执行，双方 [done] 后自动汇合交付',
        roleIds: ['backend', 'reviewer'],
        handoff: 'auto_on_done',
      },
    ],
  },
  {
    presetId: 'swarm-auto',
    name: '主导人智能编排 (Swarm)',
    description: '你只需维护角色与擅长内容：主导人自动拆解目标、按需并行调度对应专家（含事实审查）、实时更新任务组看板并汇总交付',
    builtin: true,
    mode: 'swarm',
    coordinatorRoleId: 'tech-lead',
    includeAllEnabledRoles: true,
    maxAutonomousTurns: 0,
    stages: [
      {
        id: 'swarm-collab',
        title: 'Swarm 智能编排',
        description: '主导人根据各角色擅长方向动态拆解工作组、并行派发并收敛验收',
        roleIds: [
          'tech-lead',
          'architect',
          'fact-checker',
          'investigator',
          'backend',
          'frontend',
          'reviewer',
          'qa',
        ],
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
