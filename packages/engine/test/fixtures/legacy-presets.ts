import type { WorkflowPreset } from '@whiteboard/protocol';
import type { BoardEngine } from '../../src/engine.js';

export const LEGACY_FULL_DELIVERY_PRESET: WorkflowPreset = {
  presetId: 'full-delivery',
  name: '完整工程交付',
  description: '定界与架构 → 前后端并行研发（汇合门禁）→ 审查与测试验收',
  builtin: false,
  mode: 'pipeline',
  maxAutonomousTurns: 0,
  stages: [
    {
      id: 'scope',
      title: '1. 需求定界与架构',
      description: '明确范围、验收标准、模块边界与接口契约',
      roleIds: ['tech-lead'],
      handoff: 'auto_on_done',
    },
    {
      id: 'parallel-impl',
      title: '2. 并行研发',
      description: '后端与前端按契约并行实现，双双 [done] 后自动触发汇合门禁',
      roleIds: ['backend', 'frontend'],
      handoff: 'auto_on_done',
    },
    {
      id: 'review',
      title: '3. 审查与测试验收',
      description: '核查方案事实、源码边界与自动化回归测试验收',
      roleIds: ['reviewer'],
      handoff: 'user_gate',
    },
  ],
};

export const LEGACY_PARALLEL_FEATURE_PRESET: WorkflowPreset = {
  presetId: 'parallel-feature',
  name: '前后端并行冲刺',
  description: '方案与架构设计 → 前后端并行开发（汇合门禁）→ 审查与测试验收',
  builtin: false,
  mode: 'pipeline',
  maxAutonomousTurns: 0,
  stages: [
    {
      id: 'design',
      title: '1. 方案与架构设计',
      description: '快速定义数据结构与前后端联调接口',
      roleIds: ['tech-lead'],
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
      title: '3. 审查与验收',
      description: '事实核查、代码审查、编译构建与核心场景验收',
      roleIds: ['reviewer'],
      handoff: 'user_gate',
    },
  ],
};

export const LEGACY_QUICK_FIX_PRESET: WorkflowPreset = {
  presetId: 'quick-fix',
  name: '快速修复与审查',
  description: '适合边界清晰的小型修复：后端 (gpt-6.2-astra) 定位实现 → 只读审查 (gpt-6.2-sol) 核验合入',
  builtin: false,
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
};

export const LEGACY_CODEX_PARALLEL_REVIEW_PRESET: WorkflowPreset = {
  presetId: 'codex-parallel-review',
  name: '双 Codex 边写边审',
  description: '单工作区并发拉起 @backend (gpt-6.2-astra) 与 @reviewer (gpt-6.2-sol 只读沙箱) 同跑并汇合',
  builtin: false,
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
};

export const LEGACY_PIPELINE_PRESETS: WorkflowPreset[] = [
  LEGACY_FULL_DELIVERY_PRESET,
  LEGACY_PARALLEL_FEATURE_PRESET,
  LEGACY_QUICK_FIX_PRESET,
  LEGACY_CODEX_PARALLEL_REVIEW_PRESET,
];

export function installLegacyPresets(engine: Pick<BoardEngine, 'store'>): void {
  for (const preset of LEGACY_PIPELINE_PRESETS) {
    engine.store.saveWorkflowPreset(preset);
  }
}
