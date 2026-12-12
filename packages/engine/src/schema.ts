import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_ROLE_PROFILES,
  DEFAULT_WORKFLOW_PRESETS,
} from '@whiteboard/protocol';

const CONNECTION_PRAGMAS = `
PRAGMA journal_size_limit = 16777216;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 3000;
PRAGMA synchronous = NORMAL;
PRAGMA temp_store = MEMORY;
PRAGMA cache_size = -16000;
`;

export const SQLITE_PRAGMAS = `
PRAGMA journal_mode = WAL;
${CONNECTION_PRAGMAS.trim()}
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
    pinned INTEGER NOT NULL DEFAULT 0,
    unread INTEGER NOT NULL DEFAULT 0,
    pre_archive_status TEXT,
    workflow_snapshot_json TEXT,
    swarm_plan_json TEXT,
    title_auto INTEGER NOT NULL DEFAULT 0,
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
    summary TEXT,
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
    task_id TEXT,
    plan_snapshot_json TEXT,
    withdrawn_roles_json TEXT,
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
    execution_mode TEXT NOT NULL DEFAULT 'host',
    model_source TEXT,
    effective_reasoning_effort TEXT,
    applied_reasoning_effort TEXT,
    effective_sandbox_mode TEXT,
    template_role_id TEXT,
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
    reasoning_effort TEXT,
    role_id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL DEFAULT 'role',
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
    swarm_style TEXT,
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
CREATE INDEX IF NOT EXISTS idx_outbox_run_role_status ON board_doorbell_outbox(run_id, role_id, status);
CREATE INDEX IF NOT EXISTS idx_idempotency_run ON board_call_idempotency(run_id);
CREATE INDEX IF NOT EXISTS idx_posts_ttl ON board_posts(run_id, expires_at_ms) WHERE expires_at_ms IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_stage_ttl ON board_posts(run_id,expire_after_stage_epoch) WHERE expire_after_stage_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_barrier ON board_posts(run_id,stage_epoch,seq) WHERE status_tag IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_run_kind_epoch ON board_posts(run_id, kind, stage_epoch);
`;

const SCHEMA_USER_VERSION = 6;
const taskIndex = 'CREATE INDEX IF NOT EXISTS idx_posts_task ON board_posts(run_id, task_id, author_role, seq) WHERE task_id IS NOT NULL';

const LEGACY_TECH_LEAD_RESPONSIBILITIES = [
  '需求定界、源码摸底、模块与协议架构设计、统筹各阶段节奏与最终交付把关',
  '需求定界、边界澄清、统筹各阶段节奏与最终交付把关',
  '需求定界、架构设计与任务拆解、按专长派工（调研交 @investigator、审查验收交 @reviewer）并裁决收敛交付',
] as const;

export function initDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    const dir = path.dirname(dbPath);
    if (dir && dir !== '.') {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  const db = new DatabaseSync(dbPath, {timeout: 3000});
  db.exec(CONNECTION_PRAGMAS);

  const version = db.prepare('PRAGMA user_version');
  if (Number(version.get()!.user_version) >= SCHEMA_USER_VERSION) {
    if (dbPath !== ':memory:') {
      const mode = String((db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined)?.journal_mode ?? '').toLowerCase();
      if (mode !== 'wal') db.exec('PRAGMA journal_mode = WAL');
    }
    return db;
  }

  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL');
  }

  // Initialize monotonic global_revision counter and default catalog entries atomically
  db.exec('BEGIN IMMEDIATE');
  try {
    const currentVersion = Number(version.get()!.user_version);
    if (currentVersion >= SCHEMA_USER_VERSION) {
      db.exec('COMMIT');
      return db;
    }
    // v5 already owns the complete catalog. Do not reapply older built-in migrations.
    if (currentVersion === 5) {
      const columns = new Set(db.prepare('PRAGMA table_info(board_posts)').all().map(c => c.name));
      if (!columns.has('task_id')) db.exec('ALTER TABLE board_posts ADD COLUMN task_id TEXT');
      if (!columns.has('plan_snapshot_json')) db.exec('ALTER TABLE board_posts ADD COLUMN plan_snapshot_json TEXT');
      if (!columns.has('withdrawn_roles_json')) db.exec('ALTER TABLE board_posts ADD COLUMN withdrawn_roles_json TEXT');
      db.exec(taskIndex);
      db.exec(`PRAGMA user_version = ${SCHEMA_USER_VERSION}`);
      db.exec('COMMIT');
      return db;
    }
    const existing = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name GLOB 'board_*' LIMIT 1").get();
    db.exec(SCHEMA_DDL);

    if (existing) {
      const upgrades: Record<string, string[]> = {
        "board_runs": [
          "pinned INTEGER NOT NULL DEFAULT 0",
          "unread INTEGER NOT NULL DEFAULT 0",
          "pre_archive_status TEXT",
          "workflow_snapshot_json TEXT",
          "swarm_plan_json TEXT",
          "title_auto INTEGER NOT NULL DEFAULT 0"
        ],
        "board_workflow_presets": [
          "mode TEXT NOT NULL DEFAULT 'pipeline'",
          "swarm_style TEXT",
          "coordinator_role_id TEXT",
          "include_all_enabled_roles INTEGER NOT NULL DEFAULT 0"
        ],
        "board_role_profiles": [
          "kind TEXT NOT NULL DEFAULT 'role'",
          "avatar_url TEXT",
          "builtin INTEGER NOT NULL DEFAULT 0",
          "sandbox_mode TEXT",
          "reasoning_effort TEXT"
        ],
        "board_run_members": [
          "execution_mode TEXT NOT NULL DEFAULT 'host'",
          "model_source TEXT",
          "effective_reasoning_effort TEXT",
          "applied_reasoning_effort TEXT",
          "effective_sandbox_mode TEXT",
          "template_role_id TEXT"
        ],
        "board_posts": [
          "task_id TEXT",
          "plan_snapshot_json TEXT",
          "withdrawn_roles_json TEXT",
          "explicit_mentions INTEGER NOT NULL DEFAULT 0",
          "summary TEXT"
        ],
        "board_doorbell_outbox": [
          "trigger_seqs_json TEXT",
          "batch_sealed INTEGER NOT NULL DEFAULT 0"
        ]
      };
      for (const [table, definitions] of Object.entries(upgrades)) {
        const columns = new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name));
        for (const definition of definitions) {
          const column = definition.split(' ')[0];
          if (columns.has(column)) continue;
          db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
          if (column === 'execution_mode') db.exec("UPDATE board_run_members SET execution_mode='external' WHERE materialization='bound' AND participant_key IS NOT NULL AND spawn_request_id IS NULL AND run_id NOT IN (SELECT run_id FROM board_demo_runs)");
          if (column === 'batch_sealed') db.exec("UPDATE board_doorbell_outbox SET batch_sealed=1 WHERE status='leased'");
          if (column === 'sandbox_mode') db.exec("UPDATE board_role_profiles SET sandbox_mode=CASE WHEN role_id='reviewer' THEN 'read-only' ELSE 'workspace-write' END");
          if (column === 'builtin') {
            const mark = db.prepare('UPDATE board_role_profiles SET builtin=1 WHERE role_id=?');
            for (const role of DEFAULT_ROLE_PROFILES) {
              if ((role.kind ?? 'role') === 'role') mark.run(role.roleId);
            }
          }
        }
      }
    }

    db.prepare(
      `INSERT OR IGNORE INTO board_meta (key, value) VALUES ('global_revision', '0')`,
    ).run();

    const insertRole = db.prepare(`
      INSERT OR IGNORE INTO board_role_profiles (
        role_id, kind, title, responsibilities, client, model, reasoning_effort,
        codex_launch_mode, workspace_mode, sandbox_mode, enabled, sort_order, accent_color,
        avatar_url, builtin
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const role of DEFAULT_ROLE_PROFILES) {
      insertRole.run(
        role.roleId,
        role.kind === 'capability' ? 'capability' : 'role',
        role.title,
        role.responsibilities,
        role.client,
        role.model,
        role.reasoningEffort ?? null,
        role.codexLaunchMode,
        role.workspaceMode,
        role.sandboxMode ?? (role.roleId === 'reviewer' || role.roleId === 'fact-checker' || role.roleId === 'advisor' ? 'read-only' : 'workspace-write'),
        role.enabled ? 1 : 0,
        role.sortOrder,
        role.accentColor ?? null,
        role.avatarUrl ?? null,
        role.builtin ? 1 : 0,
      );
    }

    const insertPreset = db.prepare(`
      INSERT OR IGNORE INTO board_workflow_presets (
        preset_id, name, description, builtin, mode, swarm_style, coordinator_role_id,
        include_all_enabled_roles, max_autonomous_turns, stages_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const preset of DEFAULT_WORKFLOW_PRESETS) {
      insertPreset.run(
        preset.presetId,
        preset.name,
        preset.description ?? null,
        preset.builtin ? 1 : 0,
        preset.mode ?? 'pipeline',
        preset.mode === 'swarm' ? (preset.swarmStyle ?? 'roles') : null,
        preset.coordinatorRoleId ?? null,
        preset.includeAllEnabledRoles ? 1 : 0,
        preset.maxAutonomousTurns,
        JSON.stringify(preset.stages),
      );
    }

    if (existing) {
      const swarm = db.prepare("SELECT stages_json FROM board_workflow_presets WHERE preset_id='swarm-auto' AND builtin=1 AND include_all_enabled_roles=1").get();
      if (swarm) {
        const stages = JSON.parse(String(swarm.stages_json)) as {roleIds: string[]}[];
        if (stages[0]) {
          let changed = false;
          for (const addedRoleId of ['investigator', 'advisor'] as const) {
            if (stages[0].roleIds.includes(addedRoleId)) continue;
            const row = db.prepare('SELECT kind FROM board_role_profiles WHERE role_id = ?').get(addedRoleId) as { kind?: string } | undefined;
            if (row && (row.kind ?? 'role') === 'role') {
              stages[0].roleIds.push(addedRoleId);
              changed = true;
            }
          }
          if (changed) {
            db.prepare("UPDATE board_workflow_presets SET stages_json=? WHERE preset_id='swarm-auto'").run(JSON.stringify(stages));
          }
        }
      }

      const defaultLead = DEFAULT_ROLE_PROFILES.find(r => r.roleId === 'tech-lead');
      if (defaultLead) {
        const placeholders = LEGACY_TECH_LEAD_RESPONSIBILITIES.map(() => '?').join(', ');
        db.prepare(`
          UPDATE board_role_profiles
          SET responsibilities = ?
          WHERE role_id = 'tech-lead'
            AND builtin = 1
            AND responsibilities IN (${placeholders})
        `).run(defaultLead.responsibilities, ...LEGACY_TECH_LEAD_RESPONSIBILITIES);
      }

      if (currentVersion < 4) {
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
          const mode = row.mode === 'swarm' ? 'swarm' : 'pipeline';
          const swarmStyle = mode === 'swarm'
            ? (row.swarm_style === 'capability' ? 'capability' : 'roles')
            : undefined;
          saveSnapshot.run(JSON.stringify({presetId: row.preset_id, name: row.name,
            ...(row.description === null ? {} : {description: row.description}), builtin: row.builtin !== 0,
            mode,
            ...(swarmStyle ? {swarmStyle} : {}),
            ...(row.coordinator_role_id ? {coordinatorRoleId: String(row.coordinator_role_id)} : {}),
            ...(row.include_all_enabled_roles ? {includeAllEnabledRoles: true} : {}),
            maxAutonomousTurns: row.max_autonomous_turns, stages: JSON.parse(String(row.stages_json))}), String(row.run_id));
        }

        // v3 -> v4 migration: MUST run strictly AFTER missingSnapshots backfill above.
        db.prepare(`
          DELETE FROM board_workflow_presets
          WHERE builtin = 1
            AND preset_id IN (
              'full-delivery',
              'parallel-feature',
              'quick-fix',
              'codex-parallel-review',
              'swarm-budget-12'
            )
        `).run();

        const defaultSwarmAuto = DEFAULT_WORKFLOW_PRESETS.find((p) => p.presetId === 'swarm-auto');
        if (defaultSwarmAuto) {
          db.prepare(`
            UPDATE board_workflow_presets
            SET name = ?, description = ?, swarm_style = 'roles'
            WHERE preset_id = 'swarm-auto'
              AND builtin = 1
              AND name = '主导人智能编排 (Swarm)'
          `).run(defaultSwarmAuto.name, defaultSwarmAuto.description ?? null);
        }

        db.prepare(`
          UPDATE board_workflow_presets
          SET swarm_style = 'roles'
          WHERE mode = 'swarm'
            AND swarm_style IS NULL
        `).run();

        db.prepare(`
          UPDATE board_workflow_presets
          SET max_autonomous_turns = 12
          WHERE preset_id = 'swarm-auto'
            AND builtin = 1
            AND max_autonomous_turns = 0
        `).run();

        const defaultInvestigator = DEFAULT_ROLE_PROFILES.find((r) => r.roleId === 'investigator');
        if (defaultInvestigator) {
          db.prepare(`
            UPDATE board_role_profiles
            SET client = ?, model = ?, sandbox_mode = ?, responsibilities = ?
            WHERE role_id = 'investigator'
              AND builtin = 1
              AND client = 'antigravity'
              AND model = 'gemini-4-hydrogen'
          `).run(
            defaultInvestigator.client,
            defaultInvestigator.model,
            defaultInvestigator.sandboxMode ?? 'read-only',
            defaultInvestigator.responsibilities,
          );
        }
      }
    }

    db.exec(taskIndex);
    db.exec(`PRAGMA user_version = ${SCHEMA_USER_VERSION}`);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    db.close();
    throw err;
  }

  return db;
}
