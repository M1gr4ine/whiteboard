import {
  profileKindForStyle,
  resolveSwarmStyle,
  ROLE_ID_REGEX,
  type RoleProfile,
  type RoleProfileKind,
  type SwarmStyle,
  type WorkflowPreset,
} from '@whiteboard/protocol';

export const CAPABILITY_BETA_BADGE_TEXT = 'Beta';
export const CAPABILITY_BETA_FULL_LABEL = 'Beta 测试功能';
export const CAPABILITY_BETA_TOOLTIP =
  '能力编排为 Beta 测试功能：按模型能力卡动态派工，成员间可直接交接与返工，持续迭代优化中';

export function resolveRoleKind(
  role: Pick<RoleProfile, 'kind'> | null | undefined,
): RoleProfileKind {
  return role?.kind === 'capability' ? 'capability' : 'role';
}

export function filterRolesByKind(
  roles: readonly RoleProfile[],
  kind: RoleProfileKind,
): RoleProfile[] {
  return roles.filter((r) => resolveRoleKind(r) === kind);
}

export function filterRolesForWorkflow(
  roles: readonly RoleProfile[],
  preset: Pick<WorkflowPreset, 'mode' | 'swarmStyle'> | null | undefined,
): RoleProfile[] {
  const style = resolveSwarmStyle(preset);
  if (!style) return [...roles];
  return filterRolesByKind(roles, profileKindForStyle(style));
}

export function isCapabilityWorkflow(
  preset: Pick<WorkflowPreset, 'mode' | 'swarmStyle'> | null | undefined,
): boolean {
  return resolveSwarmStyle(preset) === 'capability';
}

export function getSwarmStyleLabel(style: SwarmStyle): string {
  return style === 'capability' ? '能力编排' : '岗位编排';
}

/**
 * Resolves the effective Swarm member pool roleIds strictly filtered by the workflow's kind.
 * Unknown historical roleIds absent from `roles` are preserved only when not present in another kind.
 */
export function getWorkflowPoolRoleIds(
  workflow: Pick<
    WorkflowPreset,
    'mode' | 'swarmStyle' | 'coordinatorRoleId' | 'includeAllEnabledRoles' | 'stages'
  >,
  roles: readonly RoleProfile[],
): string[] {
  const style = resolveSwarmStyle(workflow);
  if (!style) {
    return Array.from(new Set(workflow.stages.flatMap((s) => s.roleIds)));
  }

  const expectedKind = profileKindForStyle(style);
  const roleById = new Map(roles.map((r) => [r.roleId, r]));
  const matchesKind = (roleId: string): boolean => {
    const profile = roleById.get(roleId);
    if (!profile) return true;
    return resolveRoleKind(profile) === expectedKind;
  };

  if (workflow.includeAllEnabledRoles) {
    return roles
      .filter((r) => r.enabled && resolveRoleKind(r) === expectedKind)
      .map((r) => r.roleId);
  }

  const rawIds = [
    ...(workflow.coordinatorRoleId ? [workflow.coordinatorRoleId] : []),
    ...(workflow.stages[0]?.roleIds ?? []),
  ];
  return Array.from(new Set(rawIds.filter((id) => Boolean(id) && matchesKind(id))));
}

/**
 * Counts experts/capability cards for a Swarm workflow preset, strictly respecting `kind`.
 */
export function countWorkflowExperts(
  workflow: Pick<
    WorkflowPreset,
    'mode' | 'swarmStyle' | 'coordinatorRoleId' | 'includeAllEnabledRoles' | 'stages'
  >,
  roles: readonly RoleProfile[],
): number {
  const style = resolveSwarmStyle(workflow);
  if (!style) return 0;
  return getWorkflowPoolRoleIds(workflow, roles).length;
}

/**
 * Orders workflow presets with Swarm presets first (`swarm-auto` first, then `swarm-capability`,
 * then other Swarm presets), followed by custom/pipeline presets.
 */
export function orderWorkflowPresets(
  workflows: readonly WorkflowPreset[],
): WorkflowPreset[] {
  const rank = (wf: WorkflowPreset): number => {
    if (wf.presetId === 'swarm-auto') return 0;
    if (wf.presetId === 'swarm-capability') return 1;
    const style = resolveSwarmStyle(wf);
    if (style === 'roles') return 2;
    if (style === 'capability') return 3;
    return 4;
  };
  return workflows
    .map((wf, index) => ({ wf, index, r: rank(wf) }))
    .sort((a, b) => a.r - b.r || a.index - b.index)
    .map((item) => item.wf);
}

/**
 * Computes the next coordinator and pool selections when switching `swarmStyle`,
 * clearing any selection whose `kind` does not match the target style.
 */
export function reconcileSwarmStyleSelection(
  nextStyle: SwarmStyle,
  currentCoordinatorRoleId: string,
  currentPoolRoleIds: readonly string[],
  roles: readonly RoleProfile[],
): {
  coordinatorRoleId: string;
  poolRoleIds: string[];
} {
  const targetKind = profileKindForStyle(nextStyle);
  const validRoleIds = new Set(
    filterRolesByKind(roles, targetKind).map((r) => r.roleId),
  );
  const nextCoordinator = validRoleIds.has(currentCoordinatorRoleId)
    ? currentCoordinatorRoleId
    : '';
  const nextPool = Array.from(
    new Set(currentPoolRoleIds.filter((id) => validRoleIds.has(id))),
  );
  if (nextCoordinator && !nextPool.includes(nextCoordinator)) {
    nextPool.unshift(nextCoordinator);
  }
  return {
    coordinatorRoleId: nextCoordinator,
    poolRoleIds: nextPool,
  };
}

const TRAILING_QUALIFIER_TOKENS = new Set([
  'preview',
  'latest',
  'exp',
  'experimental',
  'beta',
  'alpha',
  'high',
  'medium',
  'low',
  'xhigh',
  'minimal',
  'ultra',
  'max',
  'default',
  'thinking',
  'fast',
  'ag',
]);

const BARE_FAMILY_PREFIXES = new Set([
  'gpt',
  'gemini',
  'claude',
  'deepseek',
  'qwen',
  'llama',
  'mistral',
  'anthropic',
  'openai',
  'google',
  'models',
]);

/**
 * Derives a short default `roleId` alias from a model identifier
 * (e.g. `gemini-4-neon` -> `neon`, `gpt-6.2-astra` -> `astra`, `claude-opus-5-5` -> `opus`).
 */
export function deriveCapabilityAliasFromModel(
  modelId: string | null | undefined,
): string {
  const raw = (modelId ?? '').trim().toLowerCase();
  if (!raw) return 'model';

  const lastSegment = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;
  const cleaned = lastSegment.replace(/\([^)]*\)/g, '').trim();
  const tokens = cleaned
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const meaningful = [...tokens];
  while (meaningful.length > 1) {
    const tail = meaningful[meaningful.length - 1];
    if (
      /^\d+$/.test(tail) ||
      /^v\d+$/.test(tail) ||
      TRAILING_QUALIFIER_TOKENS.has(tail)
    ) {
      meaningful.pop();
    } else {
      break;
    }
  }

  let candidate = meaningful[meaningful.length - 1] ?? '';
  if (!candidate || /^\d+$/.test(candidate) || BARE_FAMILY_PREFIXES.has(candidate)) {
    candidate = tokens.join('-');
  }

  candidate = candidate
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z0-9]+/, '')
    .replace(/[-_]+$/, '')
    .slice(0, 24);

  return ROLE_ID_REGEX.test(candidate) ? candidate : 'model';
}

/**
 * Generates a unique capability card `roleId` from a model name without colliding
 * with existing role IDs or Swarm's `-1..-6` dynamic clone suffix syntax.
 */
export function suggestUniqueCapabilityRoleId(
  modelId: string | null | undefined,
  existingRoleIds: Iterable<string>,
): string {
  const base = deriveCapabilityAliasFromModel(modelId);
  const existing = new Set(
    Array.from(existingRoleIds, (id) => id.trim().toLowerCase()),
  );
  if (!existing.has(base)) {
    return base;
  }
  const stem = base.slice(0, 21).replace(/[-_]+$/, '') || 'model';
  for (let i = 2; i <= 99; i++) {
    const next = `${stem}_${i}`;
    if (ROLE_ID_REGEX.test(next) && !existing.has(next)) {
      return next;
    }
  }
  return base;
}
