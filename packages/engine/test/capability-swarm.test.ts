import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  profileKindForStyle,
  resolveSwarmStyle,
} from '@whiteboard/protocol';
import {
  BoardEngine,
  BoardEngineError,
  InMemoryDoorbellTransport,
  SWARM_COORDINATOR_CC_TAGS,
  collectUnreadRelevantPosts,
} from '../src/index.js';
import { analyzeSupersedeChains } from '../src/timeliness.js';
import { LEGACY_PIPELINE_PRESETS } from './fixtures/legacy-presets.js';

/* -------------------------------------------------------------------------- */
/* Test 1: Fresh DB defaults & protocol helpers                               */
/* -------------------------------------------------------------------------- */
test('fresh database ships exactly 2 Swarm presets (budget 12), 6 roles (incl. advisor), 5 capability cards, and Codex read-only investigator/advisor/terra', t => {
  const engine = new BoardEngine({ dbPath: ':memory:', autoSeedIfEmpty: false });
  t.after(() => engine.close());

  const wf = engine.listWorkflows({ includeDisabledRoles: true });
  assert.deepEqual(
    wf.presets.map(p => ({
      presetId: p.presetId,
      name: p.name,
      mode: p.mode,
      swarmStyle: p.swarmStyle,
      coordinatorRoleId: p.coordinatorRoleId,
      maxAutonomousTurns: p.maxAutonomousTurns,
      builtin: p.builtin,
    })),
    [
      {
        presetId: 'swarm-auto',
        name: '岗位编排',
        mode: 'swarm',
        swarmStyle: 'roles',
        coordinatorRoleId: 'tech-lead',
        maxAutonomousTurns: 12,
        builtin: true,
      },
      {
        presetId: 'swarm-capability',
        name: '能力编排',
        mode: 'swarm',
        swarmStyle: 'capability',
        coordinatorRoleId: 'neon',
        maxAutonomousTurns: 12,
        builtin: true,
      },
    ],
  );

  const roleCards = wf.roles.filter(r => r.kind === 'role');
  const capCards = wf.roles.filter(r => r.kind === 'capability');
  assert.deepEqual(
    roleCards.map(r => r.roleId),
    ['tech-lead', 'backend', 'frontend', 'reviewer', 'investigator', 'advisor'],
  );
  assert.deepEqual(
    capCards.map(r => ({
      roleId: r.roleId,
      client: r.client,
      model: r.model,
      sandboxMode: r.sandboxMode,
      reasoningEffort: r.reasoningEffort ?? null,
      sortOrder: r.sortOrder,
    })),
    [
      { roleId: 'neon', client: 'antigravity', model: 'gemini-4-neon', sandboxMode: 'workspace-write', reasoningEffort: 'xhigh', sortOrder: 11 },
      { roleId: 'astra', client: 'codex', model: 'gpt-6.2-astra', sandboxMode: 'workspace-write', reasoningEffort: null, sortOrder: 12 },
      { roleId: 'carbon', client: 'antigravity', model: 'gemini-4-carbon', sandboxMode: 'workspace-write', reasoningEffort: null, sortOrder: 13 },
      { roleId: 'sol', client: 'codex', model: 'gpt-6.2-sol', sandboxMode: 'read-only', reasoningEffort: null, sortOrder: 14 },
      { roleId: 'terra', client: 'codex', model: 'gpt-6.1-terra', sandboxMode: 'read-only', reasoningEffort: null, sortOrder: 15 },
    ],
  );

  const investigator = roleCards.find(r => r.roleId === 'investigator')!;
  assert.equal(investigator.client, 'codex');
  assert.equal(investigator.model, 'gpt-6.1-terra');
  assert.equal(investigator.sandboxMode, 'read-only');
  assert.equal(investigator.reasoningEffort, null);
  assert.equal(investigator.responsibilities, '以调研取证为主（只读），检索源码和文档并把证据发到看板交给同事，不改文件');

  const advisor = roleCards.find(r => r.roleId === 'advisor')!;
  assert.equal(advisor.title, '方案顾问');
  assert.equal(advisor.client, 'codex');
  assert.equal(advisor.model, 'gpt-6.2-astra');
  assert.equal(advisor.reasoningEffort, 'xhigh');
  assert.equal(advisor.sandboxMode, 'read-only');
  assert.equal(advisor.sortOrder, 6);
  assert.equal(advisor.builtin, true);
  assert.match(advisor.responsibilities, /事实核查/);
  assert.match(advisor.responsibilities, /建议/);

  const codexProvider = DEFAULT_PROVIDER_CAPABILITIES.find(p => p.client === 'codex')!;
  assert.ok(codexProvider.models.some(m => m.id === 'gpt-6.1-terra'));

  assert.equal(resolveSwarmStyle({ mode: 'pipeline' }), null);
  assert.equal(resolveSwarmStyle({ mode: 'swarm' }), 'roles');
  assert.equal(resolveSwarmStyle({ mode: 'swarm', swarmStyle: 'capability' }), 'capability');
  assert.equal(profileKindForStyle('roles'), 'role');
  assert.equal(profileKindForStyle('capability'), 'capability');
  assert.deepEqual([...SWARM_COORDINATOR_CC_TAGS].sort(), ['approved', 'blocked', 'changes-requested']);
});

/* -------------------------------------------------------------------------- */
/* Test 2: v3 -> v4 Migration (snapshot backfill before delete + preservation)*/
/* -------------------------------------------------------------------------- */
test('v3 to v4 migration backfills snapshots before deleting old builtins, migrates defaults, and preserves user customizations', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-v3-v4-'));
  const openEngines: BoardEngine[] = [];
  try {

  const defaultDb = path.join(tmpDir, 'default.sqlite');
  const customDb = path.join(tmpDir, 'custom.sqlite');
  const conflictDb = path.join(tmpDir, 'conflict.sqlite');

  // --- Subcase A: standard v3 database ---
  {
    const seed = new BoardEngine({ dbPath: defaultDb, autoSeedIfEmpty: false });
    const db = seed.store.db;
    // Remove v4 rows and reconstruct v3 state
    db.exec("DELETE FROM board_role_profiles WHERE role_id IN ('neon','astra','carbon','sol','terra')");
    db.exec("DELETE FROM board_workflow_presets WHERE preset_id = 'swarm-capability'");
    db.prepare(`
      UPDATE board_workflow_presets
      SET name = '主导人智能编排 (Swarm)', description = '旧描述', swarm_style = NULL, max_autonomous_turns = 0
      WHERE preset_id = 'swarm-auto'
    `).run();
    db.prepare(`
      UPDATE board_role_profiles
      SET client = 'antigravity', model = 'gemini-4-hydrogen', sandbox_mode = 'workspace-write', responsibilities = '旧调查师文案'
      WHERE role_id = 'investigator'
    `).run();
    for (const legacy of LEGACY_PIPELINE_PRESETS) {
      seed.store.saveWorkflowPreset({ ...legacy, builtin: true });
    }
    seed.store.saveWorkflowPreset({
      ...seed.store.getWorkflowPreset('swarm-auto')!,
      presetId: 'swarm-budget-12',
      name: 'Swarm 编排（12 轮预算）',
      builtin: true,
      maxAutonomousTurns: 12,
    });
    // Add custom pipeline preset (must survive migration)
    seed.store.saveWorkflowPreset({
      presetId: 'my-custom-pipe',
      name: '我的自定义流水线',
      builtin: false,
      mode: 'pipeline',
      maxAutonomousTurns: 0,
      stages: [{ id: 's1', title: 'S1', roleIds: ['backend'], handoff: 'auto_on_done' }],
    });
    // Insert a legacy run referencing quick-fix WITH NULL workflow_snapshot_json!
    db.prepare(`
      INSERT INTO board_runs (
        run_id, project_id, workspace_cwd, title, preset_id, current_stage_id,
        stage_epoch, stage_started_seq, status, origin_surface, next_seq,
        autonomous_wakes_since_user, max_autonomous_turns, created_at_ms, updated_at_ms, workflow_snapshot_json
      ) VALUES ('run_legacy_qf', 'whiteboard', 'E:\\whiteboard', 'Legacy QF', 'quick-fix', 'implement',
        1, 1, 'running', 'hub_sheet', 1, 0, 0, 1000, 1000, NULL)
    `).run();
    db.exec('PRAGMA user_version = 3');
    seed.close();

    const migrated = new BoardEngine({ dbPath: defaultDb, autoSeedIfEmpty: false });
    openEngines.push(migrated);

    assert.equal(Number((migrated.store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), 5);
    for (const deletedId of ['full-delivery', 'parallel-feature', 'quick-fix', 'codex-parallel-review', 'swarm-budget-12']) {
      assert.equal(migrated.store.getWorkflowPreset(deletedId), null, `${deletedId} must be deleted`);
    }
    // Historical run got its quick-fix snapshot BEFORE quick-fix was deleted!
    const legacySnapshot = migrated.store.getRunPreset('run_legacy_qf');
    assert.ok(legacySnapshot);
    assert.equal(legacySnapshot.presetId, 'quick-fix');
    assert.equal(legacySnapshot.mode, 'pipeline');

    // Custom pipeline preset survived
    assert.ok(migrated.store.getWorkflowPreset('my-custom-pipe'));

    // swarm-auto renamed, budget 12, swarmStyle 'roles'
    const swarmAuto = migrated.store.getWorkflowPreset('swarm-auto')!;
    assert.equal(swarmAuto.name, '岗位编排');
    assert.equal(swarmAuto.maxAutonomousTurns, 12);
    assert.equal(swarmAuto.swarmStyle, 'roles');

    // swarm-capability and 5 capability cards inserted
    const swarmCap = migrated.store.getWorkflowPreset('swarm-capability')!;
    assert.equal(swarmCap.name, '能力编排');
    assert.equal(swarmCap.swarmStyle, 'capability');
    assert.equal(swarmCap.coordinatorRoleId, 'neon');
    assert.equal(swarmCap.maxAutonomousTurns, 12);

    const roles = migrated.store.listRoleProfiles(true);
    for (const id of ['tech-lead', 'backend', 'frontend', 'reviewer', 'investigator', 'advisor']) {
      assert.equal(roles.find(r => r.roleId === id)?.kind, 'role');
    }
    for (const id of ['neon', 'astra', 'carbon', 'sol', 'terra']) {
      assert.equal(roles.find(r => r.roleId === id)?.kind, 'capability');
    }

    // investigator migrated
    const inv = migrated.store.getRoleProfile('investigator')!;
    assert.equal(inv.client, 'codex');
    assert.equal(inv.model, 'gpt-6.1-terra');
    assert.equal(inv.sandboxMode, 'read-only');
  }

  // --- Subcase B: user-customized swarm-auto & investigator preserved ---
  {
    const seed = new BoardEngine({ dbPath: customDb, autoSeedIfEmpty: false });
    const db = seed.store.db;
    db.prepare(`
      UPDATE board_workflow_presets
      SET name = '我的团队编排', description = '自定义描述', swarm_style = NULL, max_autonomous_turns = 25
      WHERE preset_id = 'swarm-auto'
    `).run();
    db.prepare(`
      UPDATE board_role_profiles
      SET client = 'antigravity', model = 'gemini-4-carbon', sandbox_mode = 'workspace-write', responsibilities = '我自定义的调查师'
      WHERE role_id = 'investigator'
    `).run();
    db.exec('PRAGMA user_version = 3');
    seed.close();

    const preserved = new BoardEngine({ dbPath: customDb, autoSeedIfEmpty: false });
    openEngines.push(preserved);

    const swarmAuto = preserved.store.getWorkflowPreset('swarm-auto')!;
    assert.equal(swarmAuto.name, '我的团队编排');
    assert.equal(swarmAuto.description, '自定义描述');
    assert.equal(swarmAuto.maxAutonomousTurns, 25);
    assert.equal(swarmAuto.swarmStyle, 'roles', 'swarm_style must still be backfilled even when name is customized');

    const inv = preserved.store.getRoleProfile('investigator')!;
    assert.equal(inv.client, 'antigravity');
    assert.equal(inv.model, 'gemini-4-carbon');
    assert.equal(inv.responsibilities, '我自定义的调查师');
  }

  // --- Subcase C: ID conflict (pre-existing custom role named 'neon' with kind='role') ---
  {
    const seed = new BoardEngine({ dbPath: conflictDb, autoSeedIfEmpty: false });
    const db = seed.store.db;
    db.exec("DELETE FROM board_role_profiles WHERE role_id = 'neon'");
    db.exec("DELETE FROM board_workflow_presets WHERE preset_id = 'swarm-capability'");
    db.prepare(`
      INSERT INTO board_role_profiles (role_id, kind, title, responsibilities, client, model, codex_launch_mode, workspace_mode, sandbox_mode, enabled, sort_order, builtin)
      VALUES ('neon', 'role', 'Custom Neon Role', 'Custom', 'codex', 'gpt-6.2-astra', 'auto', 'shared', 'workspace-write', 1, 99, 0)
    `).run();
    db.exec('PRAGMA user_version = 3');
    seed.close();

    const conflicted = new BoardEngine({ dbPath: conflictDb, autoSeedIfEmpty: false });
    openEngines.push(conflicted);
    assert.equal(conflicted.store.getRoleProfile('neon')?.kind, 'role');
    assert.throws(
      () => conflicted.startRun({ title: 'conflict', requirement: 'test', presetId: 'swarm-capability' }),
      (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
    );
  }
  // --- Subcase D: v4 -> v5 migration adds advisor without clobbering v4 runs or user customizations ---
  {
    const v4Db = path.join(tmpDir, 'v4-to-v5.sqlite');
    const v4CustomDb = path.join(tmpDir, 'v4-custom-advisor.sqlite');

    const seedV4 = new BoardEngine({ dbPath: v4Db, autoSeedIfEmpty: false });
    const db = seedV4.store.db;
    db.exec("DELETE FROM board_role_profiles WHERE role_id = 'advisor'");
    db.prepare(`
      UPDATE board_role_profiles
      SET responsibilities = '需求定界、架构设计与任务拆解、按专长派工（调研交 @investigator、审查验收交 @reviewer）并裁决收敛交付'
      WHERE role_id = 'tech-lead'
    `).run();
    const swarmAuto = seedV4.store.getWorkflowPreset('swarm-auto')!;
    swarmAuto.stages[0].roleIds = swarmAuto.stages[0].roleIds.filter(r => r !== 'advisor');
    db.prepare("UPDATE board_workflow_presets SET stages_json = ?, max_autonomous_turns = 0 WHERE preset_id = 'swarm-auto'")
      .run(JSON.stringify(swarmAuto.stages));
    // Simulate a fresh v4 active run with max_autonomous_turns = 12 (no legacy migrated_unlimited_autonomous_turns flag)
    db.prepare(`
      INSERT INTO board_runs (
        run_id, project_id, workspace_cwd, title, preset_id, current_stage_id,
        stage_epoch, stage_started_seq, status, origin_surface, next_seq,
        autonomous_wakes_since_user, max_autonomous_turns, created_at_ms, updated_at_ms, workflow_snapshot_json
      ) VALUES ('run_v4_active', 'whiteboard', 'E:\\whiteboard', 'V4 Active', 'swarm-auto', 'swarm-collab',
        1, 1, 'running', 'hub_sheet', 1, 0, 12, 1000, 1000, '{}')
    `).run();
    db.exec('PRAGMA user_version = 4');
    seedV4.close();

    const upgraded = new BoardEngine({ dbPath: v4Db, autoSeedIfEmpty: false });
    openEngines.push(upgraded);
    assert.equal(Number((upgraded.store.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), 5);

    const advisor = upgraded.store.getRoleProfile('advisor')!;
    assert.ok(advisor);
    assert.equal(advisor.kind, 'role');
    assert.equal(advisor.client, 'codex');
    assert.equal(advisor.model, 'gpt-6.2-astra');
    assert.equal(advisor.reasoningEffort, 'xhigh');
    assert.equal(advisor.sandboxMode, 'read-only');
    assert.equal(advisor.builtin, true);

    const upgradedPreset = upgraded.store.getWorkflowPreset('swarm-auto')!;
    assert.ok(upgradedPreset.stages[0].roleIds.includes('advisor'));
    assert.equal(upgradedPreset.maxAutonomousTurns, 0, 'v4 user customization of maxAutonomousTurns=0 must be preserved');
    assert.equal(upgraded.store.getRun('run_v4_active')?.maxAutonomousTurns, 12, 'active v4 run budget=12 must not be reset');
    assert.match(upgraded.store.getRoleProfile('tech-lead')!.responsibilities, /@advisor/);

    // Subcase D2: existing custom 'advisor' role is preserved untouched
    const seedCustom = new BoardEngine({ dbPath: v4CustomDb, autoSeedIfEmpty: false });
    const cdb = seedCustom.store.db;
    cdb.exec("DELETE FROM board_role_profiles WHERE role_id = 'advisor'");
    cdb.prepare(`
      INSERT INTO board_role_profiles (role_id, kind, title, responsibilities, client, model, reasoning_effort, codex_launch_mode, workspace_mode, sandbox_mode, enabled, sort_order, builtin)
      VALUES ('advisor', 'role', '我的自定义顾问', '自定义职责', 'antigravity', 'gemini-4-neon', 'high', 'auto', 'shared', 'workspace-write', 1, 20, 0)
    `).run();
    cdb.exec('PRAGMA user_version = 4');
    seedCustom.close();

    const keptCustom = new BoardEngine({ dbPath: v4CustomDb, autoSeedIfEmpty: false });
    openEngines.push(keptCustom);
    const customAdvisor = keptCustom.store.getRoleProfile('advisor')!;
    assert.equal(customAdvisor.title, '我的自定义顾问');
    assert.equal(customAdvisor.client, 'antigravity');
    assert.equal(customAdvisor.builtin, false);
  }
  } finally {
    for (const e of openEngines) e.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

/* -------------------------------------------------------------------------- */
/* Test 3, 10 & Coordinator/Neon editability                                  */
/* -------------------------------------------------------------------------- */
test('kind-filtered enrollment, coordinator validation, saveWorkflow validation/reset, immutable kind, and builtin coordinator/neon updates', t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-cap-settings-'));
  const dbPath = path.join(tmpDir, 'settings.sqlite');
  let engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
  t.after(() => {
    engine.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Create one custom role and one custom capability card
  const customRole = engine.createRoleProfile({
    roleId: 'sec-eng',
    kind: 'role',
    title: '安全工程师',
    responsibilities: '安全审计',
    client: 'codex',
    model: 'gpt-6.2-sol',
  });
  assert.equal(customRole.role.kind, 'role');

  const customCap = engine.createRoleProfile({
    roleId: 'opus',
    kind: 'capability',
    title: 'Claude Opus',
    responsibilities: '复杂重构与架构权衡',
    client: 'claude',
    model: 'claude-opus-4-6',
  });
  assert.equal(customCap.role.kind, 'capability');

  // updateRoleProfile cannot change kind
  assert.throws(
    () => engine.updateRoleProfile({ roleId: 'opus', kind: 'role' } as never),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
  );
  assert.equal(engine.store.getRoleProfile('opus')?.kind, 'capability');

  // swarm-auto enrolls ONLY role-kind profiles (incl. custom role), never capability cards
  const roleRun = engine.startRun({ title: 'roles run', requirement: 'test', presetId: 'swarm-auto' });
  const roleIds = roleRun.members.map(m => m.roleId);
  assert.ok(roleIds.includes('tech-lead'));
  assert.ok(roleIds.includes('advisor'));
  assert.ok(roleIds.includes('sec-eng'));
  assert.equal(roleIds.some(id => ['neon', 'astra', 'carbon', 'sol', 'terra', 'opus'].includes(id)), false);

  // swarm-capability enrolls ONLY capability-kind profiles (incl. custom capability card), never role profiles
  const capRun = engine.startRun({ title: 'cap run', requirement: 'test', presetId: 'swarm-capability' });
  const capIds = capRun.members.map(m => m.roleId);
  assert.ok(capIds.includes('neon'));
  assert.ok(capIds.includes('opus'));
  assert.equal(capIds.some(id => ['tech-lead', 'backend', 'frontend', 'reviewer', 'investigator', 'advisor', 'sec-eng'].includes(id)), false);

  // bindCallerAs is NOT filtered by kind
  const boundRun = engine.startRun(
    { title: 'bound', requirement: 'test', presetId: 'swarm-capability', bindCallerAs: 'tech-lead' },
    { participantKey: 'antigravity:caller-1', client: 'antigravity' },
  );
  assert.ok(boundRun.members.some(m => m.roleId === 'tech-lead'));
  assert.ok(boundRun.members.some(m => m.roleId === 'neon'));

  // saveWorkflow rejects invalid swarmStyle
  assert.throws(
    () => engine.createWorkflowPreset({
      name: 'Bad Style',
      mode: 'swarm',
      swarmStyle: 'hybrid' as never,
      coordinatorRoleId: 'neon',
      stages: [{ id: 's1', title: 'S1', roleIds: ['neon'], handoff: 'user_gate' }],
    }),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
  );

  // saveWorkflow rejects kind-mixed swarm presets (stage roles or coordinator mismatch)
  assert.throws(
    () => engine.createWorkflowPreset({
      name: 'Mixed Cap Stage',
      mode: 'swarm',
      swarmStyle: 'capability',
      coordinatorRoleId: 'neon',
      stages: [{ id: 's1', title: 'S1', roleIds: ['neon', 'backend'], handoff: 'user_gate' }],
    }),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => engine.createWorkflowPreset({
      name: 'Mixed Cap Coordinator',
      mode: 'swarm',
      swarmStyle: 'capability',
      coordinatorRoleId: 'tech-lead',
      stages: [{ id: 's1', title: 'S1', roleIds: ['neon', 'astra'], handoff: 'user_gate' }],
    }),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
  );
  assert.throws(
    () => engine.createWorkflowPreset({
      name: 'Mixed Roles Stage',
      mode: 'swarm',
      swarmStyle: 'roles',
      coordinatorRoleId: 'tech-lead',
      stages: [{ id: 's1', title: 'S1', roleIds: ['tech-lead', 'astra'], handoff: 'user_gate' }],
    }),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
  );

  // saveWorkflow ALLOWS pipeline presets to mix role & capability kinds
  const mixedPipe = engine.createWorkflowPreset({
    name: 'Mixed Pipeline',
    mode: 'pipeline',
    stages: [
      { id: 'plan', title: 'Plan', roleIds: ['neon'], handoff: 'auto_on_done' },
      { id: 'impl', title: 'Impl', roleIds: ['backend'], handoff: 'user_gate' },
    ],
  });
  assert.equal(mixedPipe.ok, true);
  assert.equal(mixedPipe.workflow.swarmStyle, undefined);

  // Builtin swarm-capability coordinator can be updated to another capability card (incl. custom) and persists
  const coordUpdated = engine.updateWorkflowPreset({
    presetId: 'swarm-capability',
    coordinatorRoleId: 'opus',
    maxAutonomousTurns: 20,
  });
  assert.equal(coordUpdated.workflow.coordinatorRoleId, 'opus');
  assert.equal(coordUpdated.workflow.builtin, true);
  assert.equal(coordUpdated.workflow.swarmStyle, 'capability');

  // Builtin neon model & reasoningEffort can be updated cleanly and persists
  const neonUpdated = engine.updateRoleProfile({
    roleId: 'neon',
    model: 'gemini-4-carbon',
    reasoningEffort: 'high',
  });
  assert.equal(neonUpdated.role.model, 'gemini-4-carbon');
  assert.equal(neonUpdated.role.reasoningEffort, 'high');
  assert.equal(neonUpdated.role.kind, 'capability');
  assert.equal(neonUpdated.role.builtin, true);

  // Persist across reopen
  engine.close();
  engine = new BoardEngine({ dbPath, autoSeedIfEmpty: false });
  assert.equal(engine.store.getWorkflowPreset('swarm-capability')?.coordinatorRoleId, 'opus');
  assert.equal(engine.store.getWorkflowPreset('swarm-capability')?.maxAutonomousTurns, 20);
  assert.equal(engine.store.getRoleProfile('neon')?.model, 'gemini-4-carbon');
  assert.equal(engine.store.getRoleProfile('neon')?.reasoningEffort, 'high');

  const runWithNewCoord = engine.startRun({ title: 'new coord', requirement: 'test', presetId: 'swarm-capability' });
  assert.equal(runWithNewCoord.preset.coordinatorRoleId, 'opus');

  // resetWorkflowPreset('swarm-capability') restores defaults
  const reset = engine.resetWorkflowPreset('swarm-capability');
  assert.equal(reset.workflow.name, '能力编排');
  assert.equal(reset.workflow.coordinatorRoleId, 'neon');
  assert.equal(reset.workflow.swarmStyle, 'capability');
  assert.equal(reset.workflow.maxAutonomousTurns, 12);
});

/* -------------------------------------------------------------------------- */
/* Tests 4, 5, 6: Capability routing, CC, plain note, relevance & unread guard*/
/* -------------------------------------------------------------------------- */
test('capability mode keeps peer recipients, auto-CCs coordinator on CC tags, preserves plain notes, and keeps relevance/unread guard consistent', t => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  t.after(() => engine.close());

  const { run: { runId } } = engine.startRun({
    title: 'Capability Routing',
    requirement: 'Verify peer handoff and coordinator CC',
    presetId: 'swarm-capability',
  });

  // Dispatch sol, astra, carbon
  const neonKey = engine.store.getMember(runId, 'neon')!.participantKey!;
  const neonCaller = { participantKey: neonKey, roleId: 'neon', client: 'antigravity' as const };
  engine.read({ runId }, neonCaller);
  engine.observeSession({ participantKey: neonKey, client: 'antigravity', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });

  const dispatch = engine.post({
    runId,
    text: '@astra 实现，@sol 审查，@carbon 做前端',
    kind: 'note',
  }, neonCaller);
  assert.ok(dispatch.posted);

  const solKey = engine.store.getMember(runId, 'sol')!.participantKey!;
  const astraKey = engine.store.getMember(runId, 'astra')!.participantKey!;
  const solCaller = { participantKey: solKey, roleId: 'sol', client: 'codex' as const };
  const astraCaller = { participantKey: astraKey, roleId: 'astra', client: 'codex' as const };
  engine.read({ runId }, solCaller);
  engine.read({ runId }, astraCaller);

  // Test 4: @sol posts changes-requested mentioning @astra -> mentions & doorbellTargets include BOTH astra and neon!
  const cr = engine.post({
    runId,
    text: '@astra 发现事务竞态，请修复',
    kind: 'deliverable',
    statusTag: 'changes-requested',
    expectedStageEpoch: 1,
    callId: 'cap-cr-1',
  }, solCaller);
  assert.ok(cr.posted);
  assert.deepEqual(cr.post.mentions, ['@astra', '@neon']);
  assert.deepEqual([...cr.doorbellTargets].sort(), ['astra', 'neon']);

  // Also verify blocked & approved auto-CC neon (and no duplicate @neon when already mentioned)
  const blocked = engine.post({
    runId,
    text: '@astra 缺少测试夹具',
    kind: 'deliverable',
    statusTag: 'blocked',
    expectedStageEpoch: 1,
    callId: 'cap-blk-1',
  }, solCaller);
  assert.ok(blocked.posted);
  assert.deepEqual(blocked.post.mentions, ['@astra', '@neon']);

  // Test 6: relevance consistency — cr post appears in astra's collectUnreadRelevantPosts AND blocks astra's [done]!
  const posts = engine.store.listPosts(runId);
  const members = engine.store.listMembers(runId);
  const astraMember = members.find(m => m.roleId === 'astra')!;
  const unreadForAstra = collectUnreadRelevantPosts(
    posts,
    members,
    astraMember,
    analyzeSupersedeChains(posts),
    'neon',
    'capability',
  );
  assert.ok(unreadForAstra.some(p => p.seq === cr.post.seq));

  const astraBlockedDone = engine.post({
    runId,
    text: '试图未读就提交 done',
    kind: 'deliverable',
    statusTag: 'done',
    expectedStageEpoch: 1,
    callId: 'astra-done-unseen',
  }, astraCaller);
  assert.equal(astraBlockedDone.posted, false);
  if (astraBlockedDone.posted || astraBlockedDone.code !== 'UNREAD_BOARD_UPDATES') {
    throw new Error('expected UNREAD_BOARD_UPDATES');
  }
  assert.ok(astraBlockedDone.unreadPosts.some(p => p.seq === cr.post.seq));

  // Test 5: @sol posts plain note mentioning @carbon -> NOT rewritten, NO CC to @neon
  const plainNote = engine.post({
    runId,
    text: '@carbon 请看这个边界截图',
    kind: 'note',
  }, solCaller);
  assert.ok(plainNote.posted);
  assert.deepEqual(plainNote.post.mentions, ['@carbon']);
  assert.deepEqual(plainNote.doorbellTargets, ['carbon']);

  // Regression protection (roles mode): @reviewer posting changes-requested mentioning @backend -> ONLY tech-lead!
  const rolesRun = engine.startRun({
    title: 'Roles Regression',
    requirement: 'Verify roles gating intact',
    presetId: 'swarm-auto',
  });
  const rolesId = rolesRun.run.runId;
  engine.post({ runId: rolesId, asRoleId: 'tech-lead', text: '@backend @reviewer 开始', kind: 'note' });
  engine.read({ runId: rolesId, asRoleId: 'reviewer' });
  const rolesCr = engine.post({
    runId: rolesId,
    asRoleId: 'reviewer',
    text: '@backend 请返工',
    kind: 'deliverable',
    statusTag: 'changes-requested',
    expectedStageEpoch: 1,
    callId: 'roles-cr-1',
  });
  assert.ok(rolesCr.posted);
  assert.deepEqual(rolesCr.post.mentions, ['@tech-lead']);
  assert.deepEqual(rolesCr.doorbellTargets, ['tech-lead']);
});

/* -------------------------------------------------------------------------- */
/* Test 7: Capability + waitFor holds CC'd approved for coordinator           */
/* -------------------------------------------------------------------------- */
test('capability mode with waitFor holds CCed approved for coordinator while delivering to mentioned peer immediately', t => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  t.after(() => engine.close());

  const { run: { runId } } = engine.startRun({
    title: 'Capability WaitFor',
    requirement: 'Check wave hold with CC',
    presetId: 'swarm-capability',
  });
  const neonKey = engine.store.getMember(runId, 'neon')!.participantKey!;
  const neonCaller = { participantKey: neonKey, roleId: 'neon', client: 'antigravity' as const };
  engine.read({ runId }, neonCaller);
  engine.observeSession({ participantKey: neonKey, client: 'antigravity', state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });

  const wave = engine.post({
    runId,
    text: '@sol @carbon 并行处理',
    mentions: ['sol', 'carbon'],
    waitFor: ['sol', 'carbon'],
    kind: 'note',
  }, neonCaller);
  assert.ok(wave.posted);

  const neonWakes = () => transport.deliveries.filter(d => d.roleId === 'neon');
  const astraWakes = () => transport.deliveries.filter(d => d.roleId === 'astra');
  const neonBefore = neonWakes().length;
  const astraBefore = astraWakes().length;

  engine.read({ runId, asRoleId: 'sol' });
  const solApproved = engine.post({
    runId,
    asRoleId: 'sol',
    text: '@astra 审查通过',
    kind: 'deliverable',
    statusTag: 'approved',
    replyTo: wave.post.seq,
    expectedStageEpoch: 1,
    callId: 'cap-wait-sol-approved',
  });
  assert.ok(solApproved.posted);
  assert.deepEqual(solApproved.post.mentions, ['@astra', '@neon']);
  assert.deepEqual(solApproved.doorbellTargets, ['astra'], 'neon must be held while carbon is still pending');
  assert.equal(astraWakes().length, astraBefore + 1, 'mentioned peer astra must be woken immediately');
  assert.equal(neonWakes().length, neonBefore, 'coordinator neon must stay held');

  // Once carbon finishes, wave releases and neon wakes with both completions
  engine.read({ runId, asRoleId: 'carbon' });
  const carbonDone = engine.post({
    runId,
    asRoleId: 'carbon',
    text: '前端已完成',
    kind: 'deliverable',
    statusTag: 'done',
    replyTo: wave.post.seq,
    expectedStageEpoch: 1,
    callId: 'cap-wait-carbon-done',
  });
  assert.ok(carbonDone.posted);
  assert.deepEqual(carbonDone.doorbellTargets, ['neon']);
  assert.equal(neonWakes().length, neonBefore + 1);
  assert.deepEqual(neonWakes().at(-1)!.triggerSeqs, [solApproved.post.seq, carbonDone.post.seq]);
});

/* -------------------------------------------------------------------------- */
/* Test 8: Capability coordinator cloning @neon-1                             */
/* -------------------------------------------------------------------------- */
test('capability coordinator cloning @neon-1 inherits model/effort but not coordinator authority', t => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  t.after(() => engine.close());

  const { run: { runId } } = engine.startRun({
    title: 'Capability Clone',
    requirement: 'Clone neon-1',
    presetId: 'swarm-capability',
  });
  const neonKey = engine.store.getMember(runId, 'neon')!.participantKey!;
  const neonCaller = { participantKey: neonKey, roleId: 'neon', client: 'antigravity' as const };
  engine.read({ runId }, neonCaller);

  const spawnPost = engine.post({
    runId,
    text: '@neon-1 去完成这个小改动',
    kind: 'note',
  }, neonCaller);
  assert.ok(spawnPost.posted);

  const neonBase = engine.store.getMember(runId, 'neon')!;
  const neonClone = engine.store.getMember(runId, 'neon-1')!;
  assert.equal(neonClone.templateRoleId, 'neon');
  assert.equal(neonClone.effectiveClient, neonBase.effectiveClient);
  assert.equal(neonClone.effectiveModel, 'gemini-4-neon');
  assert.equal(neonClone.effectiveReasoningEffort, 'xhigh');

  const cloneCaller = { participantKey: neonClone.participantKey!, roleId: 'neon-1', client: 'antigravity' as const };
  engine.read({ runId }, cloneCaller);

  // Clone is NOT coordinator: cannot create another clone
  assert.throws(
    () => engine.post({ runId, text: '@astra-1 尝试克隆', kind: 'note' }, cloneCaller),
    (err: unknown) => err instanceof BoardEngineError && err.code === 'INVALID_ARGUMENT',
  );

  // Clone posting [done] does NOT trigger user_gate (only @neon unlocks it), and auto-returns to @neon
  const cloneDone = engine.post({
    runId,
    text: '小改动已完成',
    kind: 'deliverable',
    statusTag: 'done',
    expectedStageEpoch: 1,
    callId: 'neon-1-done',
  }, cloneCaller);
  assert.ok(cloneDone.posted);
  assert.equal(engine.store.getRun(runId)!.status, 'running');
  assert.deepEqual(cloneDone.doorbellTargets, ['neon']);

  // Clone posting approved targeting @astra CCs @neon
  const cloneApproved = engine.post({
    runId,
    text: '@astra 复核通过',
    kind: 'deliverable',
    statusTag: 'approved',
    expectedStageEpoch: 1,
    callId: 'neon-1-approved',
  }, cloneCaller);
  assert.ok(cloneApproved.posted);
  assert.deepEqual(cloneApproved.post.mentions, ['@astra', '@neon']);
});

/* -------------------------------------------------------------------------- */
/* Test 12 & 13: Default presetId is swarm-auto; terra & investigator spawn   */
/* -------------------------------------------------------------------------- */
test('startRun defaults to swarm-auto and spawns terra and investigator on Codex read-only sandbox', t => {
  const transport = new InMemoryDoorbellTransport();
  const engine = new BoardEngine({ dbPath: ':memory:', transport });
  t.after(() => engine.close());

  // Test 12: omitted presetId uses swarm-auto
  const defaultRun = engine.startRun({ title: 'Default Preset', requirement: 'Check default' });
  assert.equal(defaultRun.preset.presetId, 'swarm-auto');
  assert.equal(defaultRun.preset.swarmStyle, 'roles');
  assert.equal(defaultRun.run.maxAutonomousTurns, 12);
  const summary = engine.listRuns().runs.find(r => r.runId === defaultRun.run.runId)!;
  assert.equal(summary.swarmStyle, 'roles');

  // Test 13a: investigator in swarm-auto spawns via Codex / gpt-6.1-terra / read-only
  engine.post({ runId: defaultRun.run.runId, asRoleId: 'tech-lead', text: '@investigator 请调研代码', kind: 'note' });
  const invSpawn = transport.spawns.find(s => s.runId === defaultRun.run.runId && s.roleId === 'investigator');
  assert.ok(invSpawn);
  assert.equal(invSpawn.client, 'codex');
  assert.equal(invSpawn.model, 'gpt-6.1-terra');
  assert.equal(invSpawn.sandboxMode, 'read-only');
  assert.equal(invSpawn.reasoningEffort, null);

  // Test 13a2: advisor in swarm-auto spawns via Codex / gpt-6.2-astra / xhigh / read-only
  engine.post({ runId: defaultRun.run.runId, asRoleId: 'tech-lead', text: '@advisor 请对架构方案做事实核查并给建议', kind: 'note' });
  const advSpawn = transport.spawns.find(s => s.runId === defaultRun.run.runId && s.roleId === 'advisor');
  assert.ok(advSpawn);
  assert.equal(advSpawn.client, 'codex');
  assert.equal(advSpawn.model, 'gpt-6.2-astra');
  assert.equal(advSpawn.sandboxMode, 'read-only');
  assert.equal(advSpawn.reasoningEffort, 'xhigh');

  // Test 13b: terra in swarm-capability spawns via Codex / gpt-6.1-terra / read-only
  const capRun = engine.startRun({ title: 'Cap Terra', requirement: 'Check terra', presetId: 'swarm-capability' });
  const capSummary = engine.listRuns().runs.find(r => r.runId === capRun.run.runId)!;
  assert.equal(capSummary.swarmStyle, 'capability');

  engine.post({ runId: capRun.run.runId, asRoleId: 'neon', text: '@terra 请检索源码', kind: 'note' });
  const terraSpawn = transport.spawns.find(s => s.runId === capRun.run.runId && s.roleId === 'terra');
  assert.ok(terraSpawn);
  assert.equal(terraSpawn.client, 'codex');
  assert.equal(terraSpawn.model, 'gpt-6.1-terra');
  assert.equal(terraSpawn.sandboxMode, 'read-only');
  assert.equal(terraSpawn.reasoningEffort, null);
});
