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
    max_autonomous_turns INTEGER NOT NULL DEFAULT 20,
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
    max_autonomous_turns INTEGER NOT NULL DEFAULT 20,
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

CREATE TABLE IF NOT EXISTS board_demo_runs (
    run_id TEXT PRIMARY KEY NOT NULL REFERENCES board_runs(run_id) ON DELETE CASCADE
) WITHOUT ROWID;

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

    db.prepare(
      `INSERT OR IGNORE INTO board_meta (key, value) VALUES ('global_revision', '0')`,
    ).run();

    const insertRole = db.prepare(`
      INSERT OR IGNORE INTO board_role_profiles (
        role_id, title, responsibilities, client, model,
        codex_launch_mode, workspace_mode, sandbox_mode, enabled, sort_order, accent_color,
        avatar_url, builtin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const role of DEFAULT_ROLE_PROFILES) {
      insertRole.run(
        role.roleId,
        role.title,
        role.responsibilities,
        role.client,
        role.model,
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

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    db.close();
    throw err;
  }

  return db;
}
