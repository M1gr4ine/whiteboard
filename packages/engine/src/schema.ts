import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_ROLE_PROFILES,
  DEFAULT_WORKFLOW_PRESETS,
} from '@whiteboard/protocol';

export const SQLITE_PRAGMAS = `
PRAGMA journal_mode = WAL;
PRAGMA journal_size_limit = 16777216;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 3000;
`;

export const SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS board_meta (
    key TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS board_workspaces (
    project_id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    workspace_cwd TEXT NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS board_runs (
    run_id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    workspace_cwd TEXT NOT NULL,
    title TEXT NOT NULL,
    preset_id TEXT NOT NULL,
    current_stage_id TEXT,
    stage_epoch INTEGER NOT NULL DEFAULT 1,
    stage_started_seq INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'running',
    origin_surface TEXT NOT NULL,
    parent_run_id TEXT REFERENCES board_runs(run_id),
    next_seq INTEGER NOT NULL DEFAULT 1,
    autonomous_wakes_since_user INTEGER NOT NULL DEFAULT 0,
    max_autonomous_turns INTEGER NOT NULL DEFAULT 0,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_board_runs_project_status
    ON board_runs(project_id, status, updated_at_ms DESC);

CREATE TABLE IF NOT EXISTS board_posts (
    run_id TEXT NOT NULL REFERENCES board_runs(run_id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    global_revision INTEGER NOT NULL,
    stage_epoch INTEGER NOT NULL DEFAULT 1,
    root_seq INTEGER NOT NULL,
    reply_to_seq INTEGER,
    supersedes_seq INTEGER,
    superseded_by_seq INTEGER,
    author_role TEXT NOT NULL,
    author_key TEXT NOT NULL,
    body TEXT NOT NULL,
    mentions_json TEXT NOT NULL,
    explicit_mentions INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'deliverable',
    status_tag TEXT,
    decision_json TEXT,
    attachments_json TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    prior_status TEXT,
    retracted_at_ms INTEGER,
    expires_at_ms INTEGER,
    expire_after_stage_id TEXT,
    expire_after_stage_epoch INTEGER,
    call_id TEXT UNIQUE,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (run_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_board_posts_rev
    ON board_posts(global_revision);

CREATE TABLE IF NOT EXISTS board_run_members (
    run_id TEXT NOT NULL REFERENCES board_runs(run_id) ON DELETE CASCADE,
    role_id TEXT NOT NULL,
    participant_key TEXT,
    effective_client TEXT NOT NULL,
    effective_model TEXT,
    workspace_cwd TEXT NOT NULL,
    materialization TEXT NOT NULL DEFAULT 'standby',
    last_pulled_seq INTEGER NOT NULL DEFAULT 0,
    point_pulled_seqs_json TEXT NOT NULL DEFAULT '[]',
    pending_pull_ack_token TEXT,
    pending_pull_ack_seqs_json TEXT NOT NULL DEFAULT '[]',
    doorbell_seq INTEGER NOT NULL DEFAULT 0,
    spawn_request_id TEXT,
    tokens_total INTEGER NOT NULL DEFAULT 0,
    cost_micros_usd INTEGER NOT NULL DEFAULT 0,
    status_reason TEXT,
    session_state TEXT NOT NULL DEFAULT 'offline',
    current_activity TEXT,
    context_usage_pct INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (run_id, role_id)
);
CREATE INDEX IF NOT EXISTS idx_board_members_participant
    ON board_run_members(participant_key, run_id);

CREATE TABLE IF NOT EXISTS board_role_profiles (
    role_id TEXT PRIMARY KEY NOT NULL,
    title TEXT NOT NULL,
    responsibilities TEXT NOT NULL,
    client TEXT NOT NULL,
    model TEXT,
    codex_launch_mode TEXT NOT NULL DEFAULT 'auto',
    workspace_mode TEXT NOT NULL DEFAULT 'shared',
    sandbox_mode TEXT,
    enabled INTEGER NOT NULL DEFAULT 1,
    sort_order INTEGER NOT NULL DEFAULT 0,
    accent_color TEXT,
    avatar_url TEXT,
    builtin INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS board_workflow_presets (
    preset_id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    builtin INTEGER NOT NULL DEFAULT 0,
    mode TEXT NOT NULL DEFAULT 'pipeline',
    coordinator_role_id TEXT,
    include_all_enabled_roles INTEGER NOT NULL DEFAULT 0,
    max_autonomous_turns INTEGER NOT NULL DEFAULT 0,
    stages_json TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS board_call_idempotency (
    call_id TEXT PRIMARY KEY NOT NULL,
    principal TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    run_id TEXT,
    params_hash TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS board_doorbell_outbox (
    event_id TEXT PRIMARY KEY NOT NULL,
    run_id TEXT NOT NULL REFERENCES board_runs(run_id) ON DELETE CASCADE,
    role_id TEXT NOT NULL,
    target_seq INTEGER NOT NULL,
    trigger_seqs_json TEXT,
    batch_sealed INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL,
    payload_text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    lease_until_ms INTEGER,
    lease_token TEXT,
    count_toward_autonomous_budget INTEGER NOT NULL DEFAULT 1,
    created_at_ms INTEGER NOT NULL,
    delivered_at_ms INTEGER
);
CREATE INDEX IF NOT EXISTS idx_board_doorbell_outbox_pending
    ON board_doorbell_outbox(status, run_id, created_at_ms ASC);
CREATE INDEX IF NOT EXISTS idx_outbox_awaiting_external
    ON board_doorbell_outbox(run_id, role_id, target_seq) WHERE status = 'awaiting_external';

CREATE TABLE IF NOT EXISTS board_demo_runs (
    run_id TEXT PRIMARY KEY NOT NULL REFERENCES board_runs(run_id) ON DELETE CASCADE
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS board_swarm_wait (
    run_id TEXT NOT NULL REFERENCES board_runs(run_id) ON DELETE CASCADE,
    role_id TEXT NOT NULL,
    coordinator TEXT NOT NULL,
    dispatch_seq INTEGER NOT NULL,
    stage_epoch INTEGER NOT NULL,
    completion_seq INTEGER,
    PRIMARY KEY (run_id,role_id)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS clear_swarm_wait_on_transition AFTER UPDATE OF status,stage_epoch ON board_runs
WHEN OLD.status <> NEW.status OR OLD.stage_epoch <> NEW.stage_epoch
BEGIN DELETE FROM board_swarm_wait WHERE run_id=NEW.run_id; END;
CREATE TRIGGER IF NOT EXISTS clear_swarm_wait_on_revision AFTER UPDATE OF status,superseded_by_seq ON board_posts
WHEN NEW.status IN ('edited','retracted','expired') OR NEW.superseded_by_seq IS NOT NULL
BEGIN DELETE FROM board_swarm_wait WHERE run_id=NEW.run_id AND EXISTS (
  SELECT 1 FROM board_swarm_wait w WHERE w.run_id=NEW.run_id AND (w.dispatch_seq=NEW.seq OR w.completion_seq=NEW.seq)
); END;

CREATE TABLE IF NOT EXISTS board_deferred_decisions (
    run_id TEXT NOT NULL REFERENCES board_runs(run_id) ON DELETE CASCADE,
    stage_epoch INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    PRIMARY KEY(run_id,stage_epoch,seq)
);
CREATE TABLE IF NOT EXISTS board_changes (
    revision INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id TEXT,
    delta_json TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_board_changes_run
    ON board_changes(run_id, revision ASC);
`;

export function initDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    if (dir && dir !== '.') {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new DatabaseSync(dbPath, {timeout: 3000});
  db.exec(SQLITE_PRAGMAS);

  // Initialize monotonic global_revision counter and default catalog entries atomically
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA_DDL);

    const runCols = new Set((db.prepare('PRAGMA table_info(board_runs)').all() as {name: string}[]).map(c => c.name));
    if (!runCols.has('pinned')) db.exec('ALTER TABLE board_runs ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
    if (!runCols.has('unread')) db.exec('ALTER TABLE board_runs ADD COLUMN unread INTEGER NOT NULL DEFAULT 0');
    if (!runCols.has('pre_archive_status')) db.exec('ALTER TABLE board_runs ADD COLUMN pre_archive_status TEXT');
    if (!runCols.has('workflow_snapshot_json')) db.exec('ALTER TABLE board_runs ADD COLUMN workflow_snapshot_json TEXT');
    if (!runCols.has('swarm_plan_json')) db.exec('ALTER TABLE board_runs ADD COLUMN swarm_plan_json TEXT');
    if (!runCols.has('title_auto')) db.exec('ALTER TABLE board_runs ADD COLUMN title_auto INTEGER NOT NULL DEFAULT 0');

    const presetCols = new Set((db.prepare('PRAGMA table_info(board_workflow_presets)').all() as {name: string}[]).map(c => c.name));
    if (!presetCols.has('mode')) db.exec(`ALTER TABLE board_workflow_presets ADD COLUMN mode TEXT NOT NULL DEFAULT 'pipeline'`);
    if (!presetCols.has('coordinator_role_id')) db.exec('ALTER TABLE board_workflow_presets ADD COLUMN coordinator_role_id TEXT');
    if (!presetCols.has('include_all_enabled_roles')) db.exec('ALTER TABLE board_workflow_presets ADD COLUMN include_all_enabled_roles INTEGER NOT NULL DEFAULT 0');

    // Upgrade existing user SQLite files lacking avatar_url / builtin columns
    const roleCols = new Set(
      (
        db.prepare(`PRAGMA table_info(board_role_profiles)`).all() as unknown as {
          name: string;
        }[]
      ).map((c) => c.name),
    );
    if (!roleCols.has('avatar_url')) {
      db.exec(`ALTER TABLE board_role_profiles ADD COLUMN avatar_url TEXT`);
    }
    if (!roleCols.has('builtin')) {
      db.exec(
        `ALTER TABLE board_role_profiles ADD COLUMN builtin INTEGER NOT NULL DEFAULT 0`,
      );
      const markBuiltin = db.prepare(
        `UPDATE board_role_profiles SET builtin = 1 WHERE role_id = ?`,
      );
      for (const role of DEFAULT_ROLE_PROFILES) {
        markBuiltin.run(role.roleId);
      }
    }

    if (!roleCols.has('sandbox_mode')) {
      db.exec(`ALTER TABLE board_role_profiles ADD COLUMN sandbox_mode TEXT`);
      db.prepare(
        `UPDATE board_role_profiles SET sandbox_mode = 'read-only' WHERE role_id = 'reviewer'`,
      ).run();
      db.prepare(
        `UPDATE board_role_profiles SET sandbox_mode = 'workspace-write' WHERE sandbox_mode IS NULL`,
      ).run();
    }

    if (!roleCols.has('reasoning_effort')) db.exec('ALTER TABLE board_role_profiles ADD COLUMN reasoning_effort TEXT');
    const memberCols = new Set((db.prepare('PRAGMA table_info(board_run_members)').all() as {name: string}[]).map(c => c.name));
    if (!memberCols.has('execution_mode')) {
      db.exec(`ALTER TABLE board_run_members ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'host'`);
      db.exec(`UPDATE board_run_members SET execution_mode = 'external'
        WHERE materialization = 'bound' AND participant_key IS NOT NULL AND spawn_request_id IS NULL
          AND run_id NOT IN (SELECT run_id FROM board_demo_runs)`);
    }
    if (!memberCols.has('model_source')) db.exec('ALTER TABLE board_run_members ADD COLUMN model_source TEXT');
    if (!memberCols.has('effective_reasoning_effort')) db.exec('ALTER TABLE board_run_members ADD COLUMN effective_reasoning_effort TEXT');
    if (!memberCols.has('applied_reasoning_effort')) db.exec('ALTER TABLE board_run_members ADD COLUMN applied_reasoning_effort TEXT');
    if (!memberCols.has('effective_sandbox_mode')) db.exec('ALTER TABLE board_run_members ADD COLUMN effective_sandbox_mode TEXT');
    if (!memberCols.has('template_role_id')) db.exec('ALTER TABLE board_run_members ADD COLUMN template_role_id TEXT');
    const postCols = new Set((db.prepare('PRAGMA table_info(board_posts)').all() as {name: string}[]).map(c => c.name));
    if (!postCols.has('explicit_mentions')) db.exec('ALTER TABLE board_posts ADD COLUMN explicit_mentions INTEGER NOT NULL DEFAULT 0');
    const outboxCols = db.prepare('PRAGMA table_info(board_doorbell_outbox)').all();
    if (!outboxCols.some(c => c.name === 'trigger_seqs_json')) db.exec('ALTER TABLE board_doorbell_outbox ADD COLUMN trigger_seqs_json TEXT');
    if (!outboxCols.some(c => c.name === 'batch_sealed')) {
      db.exec("ALTER TABLE board_doorbell_outbox ADD COLUMN batch_sealed INTEGER NOT NULL DEFAULT 0");
      db.exec("UPDATE board_doorbell_outbox SET batch_sealed=1 WHERE status='leased'");
    }
    if (!postCols.has('summary')) db.exec('ALTER TABLE board_posts ADD COLUMN summary TEXT');

    db.prepare(
      `INSERT OR IGNORE INTO board_meta (key, value) VALUES ('global_revision', '0')`,
    ).run();

    const insertRole = db.prepare(`
      INSERT OR IGNORE INTO board_role_profiles (
        role_id, title, responsibilities, client, model, reasoning_effort,
        codex_launch_mode, workspace_mode, sandbox_mode, enabled, sort_order, accent_color,
        avatar_url, builtin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const role of DEFAULT_ROLE_PROFILES) {
      insertRole.run(
        role.roleId,
        role.title,
        role.responsibilities,
        role.client,
        role.model,
        role.reasoningEffort ?? null,
        role.codexLaunchMode,
        role.workspaceMode,
        role.sandboxMode ?? (role.roleId === 'reviewer' || role.roleId === 'fact-checker' ? 'read-only' : 'workspace-write'),
        role.enabled ? 1 : 0,
        role.sortOrder,
        role.accentColor ?? null,
        role.avatarUrl ?? null,
        role.builtin ? 1 : 0,
      );
    }

    const insertPreset = db.prepare(`
      INSERT OR IGNORE INTO board_workflow_presets (
        preset_id, name, description, builtin, mode, coordinator_role_id,
        include_all_enabled_roles, max_autonomous_turns, stages_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const preset of DEFAULT_WORKFLOW_PRESETS) {
      insertPreset.run(
        preset.presetId,
        preset.name,
        preset.description ?? null,
        preset.builtin ? 1 : 0,
        preset.mode ?? 'pipeline',
        preset.coordinatorRoleId ?? null,
        preset.includeAllEnabledRoles ? 1 : 0,
        preset.maxAutonomousTurns,
        JSON.stringify(preset.stages),
      );
    }

    const swarm = db.prepare("SELECT stages_json FROM board_workflow_presets WHERE preset_id='swarm-auto' AND builtin=1 AND include_all_enabled_roles=1").get();
    if (swarm) {
      const stages = JSON.parse(String(swarm.stages_json)) as {roleIds: string[]}[];
      if (stages[0] && !stages[0].roleIds.includes('investigator')) {
        stages[0].roleIds.push('investigator');
        db.prepare("UPDATE board_workflow_presets SET stages_json=? WHERE preset_id='swarm-auto'").run(JSON.stringify(stages));
      }
    }

    const migratedUnlimited = db.prepare("SELECT value FROM board_meta WHERE key = 'migrated_unlimited_autonomous_turns'").get();
    if (!migratedUnlimited) {
      db.prepare(`
        UPDATE board_workflow_presets
        SET max_autonomous_turns = 0
        WHERE builtin = 1
          AND (
            (preset_id = 'full-delivery' AND max_autonomous_turns = 20) OR
            (preset_id = 'parallel-feature' AND max_autonomous_turns = 16) OR
            (preset_id = 'quick-fix' AND max_autonomous_turns = 10) OR
            (preset_id = 'codex-parallel-review' AND max_autonomous_turns = 12) OR
            (preset_id = 'swarm-auto' AND max_autonomous_turns = 24)
          )
      `).run();
      db.prepare(`
        UPDATE board_runs
        SET max_autonomous_turns = 0
        WHERE origin_surface <> 'demo_seed'
          AND status IN ('running', 'paused', 'waiting_decision')
          AND max_autonomous_turns IN (10, 12, 16, 20, 24)
      `).run();
      db.prepare("INSERT OR REPLACE INTO board_meta (key, value) VALUES ('migrated_unlimited_autonomous_turns', '1')").run();
    }

    const missingSnapshots = db.prepare(`SELECT r.run_id, p.* FROM board_runs r
      JOIN board_workflow_presets p ON p.preset_id = r.preset_id WHERE r.workflow_snapshot_json IS NULL`).all();
    const saveSnapshot = db.prepare('UPDATE board_runs SET workflow_snapshot_json = ? WHERE run_id = ?');
    for (const row of missingSnapshots) {
      saveSnapshot.run(JSON.stringify({presetId: row.preset_id, name: row.name,
        ...(row.description === null ? {} : {description: row.description}), builtin: row.builtin !== 0,
        mode: row.mode === 'swarm' ? 'swarm' : 'pipeline',
        ...(row.coordinator_role_id ? {coordinatorRoleId: String(row.coordinator_role_id)} : {}),
        ...(row.include_all_enabled_roles ? {includeAllEnabledRoles: true} : {}),
        maxAutonomousTurns: row.max_autonomous_turns, stages: JSON.parse(String(row.stages_json))}), String(row.run_id));
    }

    const migratedMergedRoles = db.prepare("SELECT value FROM board_meta WHERE key = 'migrated_merged_default_roles_v1'").get();
    if (!migratedMergedRoles) {
      const removedRoleIds = (
        db.prepare(`SELECT role_id FROM board_role_profiles WHERE builtin = 1 AND role_id IN ('architect', 'fact-checker', 'qa')`).all() as { role_id: string }[]
      ).map(r => r.role_id);

      if (removedRoleIds.length > 0) {
        db.prepare(`DELETE FROM board_role_profiles WHERE builtin = 1 AND role_id IN ('architect', 'fact-checker', 'qa')`).run();

        const leadDef = DEFAULT_ROLE_PROFILES.find(r => r.roleId === 'tech-lead');
        if (leadDef) {
          db.prepare(`
            UPDATE board_role_profiles
            SET title = ?, responsibilities = ?, client = ?, model = ?, reasoning_effort = ?, sort_order = ?
            WHERE role_id = 'tech-lead' AND builtin = 1
          `).run(
            leadDef.title,
            leadDef.responsibilities,
            leadDef.client,
            leadDef.model,
            leadDef.reasoningEffort ?? null,
            leadDef.sortOrder,
          );
        }

        const reviewerDef = DEFAULT_ROLE_PROFILES.find(r => r.roleId === 'reviewer');
        if (reviewerDef) {
          db.prepare(`
            UPDATE board_role_profiles
            SET title = ?, responsibilities = ?, sort_order = ?
            WHERE role_id = 'reviewer' AND builtin = 1
          `).run(
            reviewerDef.title,
            reviewerDef.responsibilities,
            reviewerDef.sortOrder,
          );
        }

        const updateOrder = db.prepare(`UPDATE board_role_profiles SET sort_order = ? WHERE role_id = ? AND builtin = 1`);
        for (const role of DEFAULT_ROLE_PROFILES) {
          updateOrder.run(role.sortOrder, role.roleId);
        }

        const removedSet = new Set(removedRoleIds);
        const roleRemap: Record<string, string> = {
          architect: 'tech-lead',
          'fact-checker': 'reviewer',
          qa: 'reviewer',
        };
        const defaultPresetsById = new Map(DEFAULT_WORKFLOW_PRESETS.map(p => [p.presetId, p]));
        const allPresets = db.prepare(`SELECT preset_id, builtin, description, coordinator_role_id, stages_json FROM board_workflow_presets`).all() as {
          preset_id: string;
          builtin: number;
          description: string | null;
          coordinator_role_id: string | null;
          stages_json: string;
        }[];
        const updatePreset = db.prepare(`UPDATE board_workflow_presets SET description = ?, coordinator_role_id = ?, stages_json = ? WHERE preset_id = ?`);
        for (const row of allPresets) {
          const stages = JSON.parse(String(row.stages_json)) as { id: string; title: string; description?: string; roleIds: string[]; handoff: string }[];
          const referencesRemoved =
            (row.coordinator_role_id !== null && removedSet.has(row.coordinator_role_id)) ||
            stages.some(stage => stage.roleIds.some(id => removedSet.has(id)));
          if (!referencesRemoved) continue;
          const canonical = row.builtin !== 0 ? defaultPresetsById.get(row.preset_id) : undefined;
          if (canonical) {
            const preservedCoordinator =
              row.coordinator_role_id && !removedSet.has(row.coordinator_role_id)
                ? row.coordinator_role_id
                : (canonical.coordinatorRoleId ?? null);
            updatePreset.run(
              canonical.description ?? row.description,
              preservedCoordinator,
              JSON.stringify(canonical.stages),
              row.preset_id,
            );
          } else {
            const nextCoordinator = row.coordinator_role_id && removedSet.has(row.coordinator_role_id)
              ? roleRemap[row.coordinator_role_id]
              : row.coordinator_role_id;
            const nextStages = stages.map(stage => ({
              ...stage,
              roleIds: Array.from(new Set(stage.roleIds.map(id => (removedSet.has(id) ? roleRemap[id] : id)))),
            }));
            updatePreset.run(row.description, nextCoordinator, JSON.stringify(nextStages), row.preset_id);
          }
        }
      }

      db.prepare("INSERT OR REPLACE INTO board_meta (key, value) VALUES ('migrated_merged_default_roles_v1', '1')").run();
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    db.close();
    throw err;
  }

  return db;
}
