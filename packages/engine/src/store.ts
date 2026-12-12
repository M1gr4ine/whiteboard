import crypto from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync, StatementSync, SQLInputValue } from 'node:sqlite';
import {
  DEFAULT_OFFERED_PROJECTS,
  type BoardAttachment,
  type BoardChangeRecord,
  type BoardDecisionSpec,
  type BoardDeltaEvent,
  type BoardPost,
  type BoardRun,
  type BoardRunMember,
  type ClientKind,
  type CodexLaunchMode,
  type DoorbellOutboxStatus,
  type Materialization,
  type MemberExecutionMode,
  type MemberModelSource,
  type OfferedProject,
  type OriginSurface,
  type PostKind,
  type PostStatus,
  type RoleProfile,
  type RoleProfileKind,
  type RunStatus,
  type SandboxMode,
  type SessionRunState,
  type StatusTag,
  type SwarmPlan,
  type SwarmStyle,
  type WorkflowMode,
  type WorkflowPreset,
  type WorkflowStage,
  type WorkspaceMode,
} from '@whiteboard/protocol';
import { initDatabase } from './schema.js';

export interface StoredBoardPost extends BoardPost {
  priorStatus: PostStatus | null;
  retractedAtMs: number | null;
}

export interface StoredBoardMember extends BoardRunMember {
  pendingPullAckToken: string | null;
  pendingPullAckSeqs: number[];
}

export interface RecoveryStats {
  outstanding: number;
  leaseUntil: number | null;
  recovering: number;
}

export interface OutboxRecord {
  eventId: string;
  runId: string;
  roleId: string;
  targetSeq: number;
  triggerSeqs: number[] | null;
  kind: 'doorbell' | 'spawn' | 'decision_resume' | 'manual_retry' | 'edit_redelivery' | 'stage_handoff';
  payloadText: string;
  status: DoorbellOutboxStatus;
  leaseUntilMs: number | null;
  leaseToken: string | null;
  countTowardAutonomousBudget: boolean;
  createdAtMs: number;
  deliveredAtMs: number | null;
}

export type IdempotencyLookupResult<T> =
  | { status: 'miss' }
  | { status: 'hit'; response: T }
  | { status: 'conflict'; message: string };

interface RunRow {
  run_id: string;
  project_id: string;
  workspace_cwd: string;
  title: string;
  preset_id: string;
  current_stage_id: string | null;
  stage_epoch: number;
  stage_started_seq: number;
  status: string;
  origin_surface: string;
  parent_run_id: string | null;
  next_seq: number;
  autonomous_wakes_since_user: number;
  max_autonomous_turns: number;
  created_at_ms: number;
  updated_at_ms: number;
  pinned: number;
  unread: number;
  pre_archive_status: RunStatus | null;
  swarm_plan_json: string | null;
  title_auto?: number;
}

interface PostRow {
  run_id: string;
  seq: number;
  global_revision: number;
  stage_epoch: number;
  root_seq: number;
  reply_to_seq: number | null;
  supersedes_seq: number | null;
  superseded_by_seq: number | null;
  author_role: string;
  author_key: string;
  body: string;
  summary: string | null;
  mentions_json: string;
  explicit_mentions: number;
  task_id?: string | null;
  plan_snapshot_json?: string | null;
  withdrawn_roles_json?: string | null;
  kind: string;
  status_tag: string | null;
  decision_json: string | null;
  attachments_json: string | null;
  status: string;
  prior_status: string | null;
  retracted_at_ms: number | null;
  expires_at_ms: number | null;
  expire_after_stage_id: string | null;
  expire_after_stage_epoch: number | null;
  call_id: string | null;
  created_at_ms: number;
  updated_at_ms: number;
}

interface MemberRow {
  run_id: string;
  role_id: string;
  execution_mode: MemberExecutionMode;
  model_source: MemberModelSource | null;
  awaiting_external_seq: number | null;
  participant_key: string | null;
  effective_client: string;
  effective_model: string | null;
  effective_reasoning_effort: string | null;
  applied_reasoning_effort: string | null;
  effective_sandbox_mode: string | null;
  template_role_id: string | null;
  workspace_cwd: string;
  materialization: string;
  last_pulled_seq: number;
  point_pulled_seqs_json: string;
  pending_pull_ack_token: string | null;
  pending_pull_ack_seqs_json: string;
  doorbell_seq: number;
  spawn_request_id: string | null;
  tokens_total: number;
  cost_micros_usd: number;
  status_reason: string | null;
  session_state: string | null;
  current_activity: string | null;
  context_usage_pct: number | null;
  updated_at_ms: number;
}

interface RoleRow {
  role_id: string;
  kind: string | null;
  title: string;
  responsibilities: string;
  client: string;
  model: string | null;
  reasoning_effort: string | null;
  codex_launch_mode: string;
  workspace_mode: string;
  sandbox_mode: string | null;
  enabled: number;
  sort_order: number;
  accent_color: string | null;
  avatar_url: string | null;
  builtin: number;
}

interface PresetRow {
  preset_id: string;
  name: string;
  description: string | null;
  builtin: number;
  mode: string | null;
  swarm_style: string | null;
  coordinator_role_id: string | null;
  include_all_enabled_roles: number | null;
  max_autonomous_turns: number;
  stages_json: string;
}

interface IdempotencyRow {
  call_id: string;
  principal: string;
  tool_name: string;
  run_id: string | null;
  params_hash: string;
  response_json: string;
  created_at_ms: number;
}

interface OutboxRow {
  event_id: string;
  run_id: string;
  role_id: string;
  target_seq: number;
  trigger_seqs_json: string | null;
  kind: string;
  payload_text: string;
  status: string;
  lease_until_ms: number | null;
  lease_token: string | null;
  count_toward_autonomous_budget: number;
  created_at_ms: number;
  delivered_at_ms: number | null;
}

interface ChangeRow {
  revision: number;
  run_id: string | null;
  delta_json: string;
  created_at_ms: number;
}

function parseColumn<T>(raw: string | null, fallback: T): T {
  if (raw === null || (raw === '[]' && Array.isArray(fallback))) return fallback;
  return JSON.parse(raw) as T;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
}

export function hashCallParams(params: unknown): string {
  return crypto
    .createHash('sha256')
    .update(canonicalJson(params))
    .digest('hex');
}

function mapRunRow(row: RunRow): BoardRun {
  return {
    runId: row.run_id,
    projectId: row.project_id,
    workspaceCwd: row.workspace_cwd,
    title: row.title,
    titleAuto: Boolean(row.title_auto),
    presetId: row.preset_id,
    currentStageId: row.current_stage_id,
    stageEpoch: row.stage_epoch,
    stageStartedSeq: row.stage_started_seq,
    status: row.status as RunStatus,
    originSurface: row.origin_surface as OriginSurface,
    parentRunId: row.parent_run_id,
    nextSeq: row.next_seq,
    autonomousWakesSinceUser: row.autonomous_wakes_since_user,
    maxAutonomousTurns: row.max_autonomous_turns,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    pinned: row.pinned !== 0,
    unread: row.unread !== 0,
    preArchiveStatus: row.pre_archive_status,
    swarmPlan: parseColumn<SwarmPlan | null>(row.swarm_plan_json, null),
  };
}

function mapPostRow(row: PostRow): StoredBoardPost {
  return {
    runId: row.run_id,
    seq: row.seq,
    globalRevision: row.global_revision,
    stageEpoch: row.stage_epoch,
    rootSeq: row.root_seq,
    replyToSeq: row.reply_to_seq,
    supersedesSeq: row.supersedes_seq,
    supersededBySeq: row.superseded_by_seq,
    authorRole: row.author_role,
    authorKey: row.author_key,
    body: row.body,
    summary: row.summary,
    mentions: parseColumn<string[]>(row.mentions_json, []),
    ...(row.explicit_mentions ? { explicitMentions: true } : {}),
    ...(row.task_id ? { taskId: row.task_id } : {}),
    ...(row.withdrawn_roles_json ? { withdrawnRoleIds: parseColumn<string[]>(row.withdrawn_roles_json, []) } : {}),
    ...(row.plan_snapshot_json ? { planSnapshot: parseColumn<SwarmPlan | undefined>(row.plan_snapshot_json, undefined) } : {}),
    kind: row.kind as PostKind,
    statusTag: (row.status_tag as StatusTag | null) ?? null,
    decision: parseColumn<BoardDecisionSpec | null>(row.decision_json, null),
    attachments: parseColumn<BoardAttachment[]>(row.attachments_json, []),
    status: row.status as PostStatus,
    priorStatus: (row.prior_status as PostStatus | null) ?? null,
    retractedAtMs: row.retracted_at_ms,
    expiresAtMs: row.expires_at_ms,
    expireAfterStageId: row.expire_after_stage_id,
    expireAfterStageEpoch: row.expire_after_stage_epoch,
    callId: row.call_id,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

export function stripStoredPostMeta(post: StoredBoardPost): BoardPost {
  const { priorStatus: _p, retractedAtMs: _r, ...publicPost } = post;
  return publicPost;
}

// A replaced ancestor is not an alternative when its terminal leaf expires.
const liveNoticePost = `p.status IN ('active', 'edited') AND p.superseded_by_seq IS NULL
  AND (p.expires_at_ms IS NULL OR p.expires_at_ms > ?)
  AND (p.expire_after_stage_id IS NULL OR (r.status NOT IN ('completed', 'archived')
    AND (p.expire_after_stage_epoch IS NULL OR r.stage_epoch <= p.expire_after_stage_epoch)))`;
// Stage ownership survives expiration of the post that advanced the Pipeline.
const liveExternalNotice = `CASE WHEN o.kind='stage_handoff' THEN
  r.stage_started_seq=o.target_seq AND r.status NOT IN ('completed','archived') ELSE ${liveNoticePost} END`;
const memberColumns = `m.*, CASE WHEN m.execution_mode='external' THEN (SELECT MAX(o.target_seq) FROM board_doorbell_outbox o
  JOIN board_posts p ON p.run_id=o.run_id AND p.seq=o.target_seq
  JOIN board_runs r ON r.run_id=o.run_id
  WHERE o.run_id=m.run_id AND o.role_id=m.role_id AND o.status='awaiting_external'
    AND (${liveExternalNotice})) END AS awaiting_external_seq`;

function mapMemberRow(row: MemberRow): StoredBoardMember {
  return {
    runId: row.run_id,
    roleId: row.role_id,
    executionMode: row.execution_mode,
    modelSource: row.model_source,
    awaitingExternalSeq: row.awaiting_external_seq,
    participantKey: row.participant_key,
    effectiveClient: row.effective_client as ClientKind,
    effectiveModel: row.effective_model,
    effectiveReasoningEffort: row.effective_reasoning_effort,
    ...(row.applied_reasoning_effort === null ? {} : { appliedReasoningEffort: row.applied_reasoning_effort || null }),
    effectiveSandboxMode: row.effective_sandbox_mode as SandboxMode | null,
    templateRoleId: row.template_role_id,
    workspaceCwd: row.workspace_cwd,
    materialization: row.materialization as Materialization,
    lastPulledSeq: row.last_pulled_seq,
    pointPulledSeqs: parseColumn<number[]>(row.point_pulled_seqs_json, []),
    pendingPullAckToken: row.pending_pull_ack_token,
    pendingPullAckSeqs: parseColumn<number[]>(row.pending_pull_ack_seqs_json, []),
    doorbellSeq: row.doorbell_seq,
    spawnRequestId: row.spawn_request_id,
    tokensTotal: row.tokens_total,
    costMicrosUsd: row.cost_micros_usd,
    statusReason: row.status_reason,
    sessionState: (row.session_state as SessionRunState | null) ?? 'offline',
    currentActivity: row.current_activity,
    contextUsagePct: row.context_usage_pct ?? 0,
    updatedAtMs: row.updated_at_ms,
  };
}

export function stripStoredMemberMeta(member: StoredBoardMember): BoardRunMember {
  const { pendingPullAckToken: _t, pendingPullAckSeqs: _s, ...publicMember } = member;
  return publicMember;
}

function mapRoleRow(row: RoleRow): RoleProfile {
  const kind: RoleProfileKind = row.kind === 'capability' ? 'capability' : 'role';
  const sandboxMode: SandboxMode =
    row.sandbox_mode === 'read-only' || row.sandbox_mode === 'workspace-write'
      ? row.sandbox_mode
      : row.role_id === 'reviewer' || row.role_id === 'fact-checker' || row.role_id === 'advisor'
        ? 'read-only'
        : 'workspace-write';
  return {
    roleId: row.role_id,
    kind,
    title: row.title,
    responsibilities: row.responsibilities,
    client: row.client as ClientKind,
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    codexLaunchMode: row.codex_launch_mode as CodexLaunchMode,
    workspaceMode: row.workspace_mode as WorkspaceMode,
    sandboxMode,
    enabled: row.enabled !== 0,
    sortOrder: row.sort_order,
    accentColor: row.accent_color ?? undefined,
    avatarUrl: row.avatar_url ?? null,
    builtin: row.builtin !== 0,
  };
}

function mapPresetRow(row: PresetRow): WorkflowPreset {
  const mode: WorkflowMode = row.mode === 'swarm' ? 'swarm' : 'pipeline';
  const swarmStyle: SwarmStyle | undefined =
    mode === 'swarm'
      ? (row.swarm_style === 'capability' ? 'capability' : 'roles')
      : undefined;
  return {
    presetId: row.preset_id,
    name: row.name,
    description: row.description ?? undefined,
    builtin: row.builtin !== 0,
    mode,
    ...(swarmStyle ? { swarmStyle } : {}),
    ...(row.coordinator_role_id ? { coordinatorRoleId: row.coordinator_role_id } : {}),
    ...(row.include_all_enabled_roles ? { includeAllEnabledRoles: true } : {}),
    maxAutonomousTurns: row.max_autonomous_turns,
    stages: parseColumn<WorkflowStage[]>(row.stages_json, []),
  };
}

function mapOutboxRow(row: OutboxRow): OutboxRecord {
  return {
    eventId: row.event_id,
    runId: row.run_id,
    roleId: row.role_id,
    targetSeq: row.target_seq,
    triggerSeqs: row.trigger_seqs_json ? JSON.parse(row.trigger_seqs_json) as number[] : null,
    kind: row.kind as OutboxRecord['kind'],
    payloadText: row.payload_text,
    status: row.status as OutboxRecord['status'],
    leaseUntilMs: row.lease_until_ms,
    leaseToken: row.lease_token,
    countTowardAutonomousBudget: row.count_toward_autonomous_budget !== 0,
    createdAtMs: row.created_at_ms,
    deliveredAtMs: row.delivered_at_ms,
  };
}

function projectKey(trimmed: string) {
  const looksLikePath = /[\\/]/.test(trimmed) || /^[a-zA-Z]:/.test(trimmed);
  const normalized = looksLikePath ? normalizeCwd(trimmed) : trimmed.toLowerCase();

  return { looksLikePath, normalized };
}

function normalizeCwd(cwd: string): string {
  const resolved = path.resolve(cwd);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** Attachments may only reference registered workspaces, even when a run could create one. */
export function findOfferedProject(
  projectInput: string | undefined,
  projects: readonly OfferedProject[],
): OfferedProject | undefined {
  const value = projectInput?.trim();
  if (!value) return projects[0];
  const { looksLikePath, normalized } = projectKey(value);
  return projects.find(project => looksLikePath
    ? normalizeCwd(project.workspaceCwd) === normalized
    : project.projectId.toLowerCase() === normalized || project.name.toLowerCase() === normalized);
}

export function canonicalizeProject(
  projectInput: string | undefined,
  offeredProjects: OfferedProject[] = DEFAULT_OFFERED_PROJECTS,
): OfferedProject {
  const offered = findOfferedProject(projectInput, offeredProjects);
  if (offered) return offered;
  const trimmed = projectInput?.trim();
  if (!trimmed) return { projectId: 'whiteboard', name: 'whiteboard', workspaceCwd: process.cwd() };

  const { looksLikePath, normalized } = projectKey(trimmed);
  const baseName = looksLikePath
    ? path.basename(trimmed.replace(/[\\/]+$/, ''))
    : trimmed;
  const slug =
    baseName
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project';

  return {
    projectId: offeredProjects.some(project => project.projectId === slug)
      ? slug + '-' + crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8) : slug,
    name: baseName || slug,
    workspaceCwd: path.resolve(looksLikePath ? trimmed : slug),
  };
}

export class BoardStore {
  readonly db: DatabaseSync;
  readonly dbPath: string;
  private readonly statements = new Map<string, StatementSync>();
  private txDepth = 0;
  private commitCallbacks: (() => void)[] = [];
  onOutboxDeadline?: (dueAtMs: number) => void;

  constructor(dbPath: string, private readonly now: () => number = Date.now) {
    this.dbPath = dbPath;
    this.db = initDatabase(dbPath);
  }

  prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  /**
   * Executes a strict short (<10ms) BEGIN IMMEDIATE ... COMMIT write transaction.
   * Never blocks on I/O or external waits inside the transaction.
   */
  withWriteTransaction<T>(fn: () => T): T {
    return this.runInTransaction('BEGIN IMMEDIATE', fn);
  }

  /**
   * Executes a consistent point-in-time read snapshot transaction (e.g. for atomic
   * bootstrap snapshot + board_changes revision watermark).
   */
  withReadTransaction<T>(fn: () => T): T {
    return this.runInTransaction('BEGIN DEFERRED', fn);
  }

  afterCommit(callback: () => void): void {
    if (this.txDepth) this.commitCallbacks.push(callback);
    else callback();
  }

  private runInTransaction<T>(begin: string, fn: () => T): T {
    if (this.txDepth > 0) {
      this.txDepth++;
      try { return fn(); } finally { this.txDepth--; }
    }
    this.db.exec(begin);
    this.txDepth = 1;
    let result: T;
    const callbacks = this.commitCallbacks;
    try {
      result = fn();
      this.db.exec('COMMIT');
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw err;
    } finally {
      this.txDepth = 0;
      this.commitCallbacks = [];
    }
    for (const callback of callbacks) callback();
    return result;
  }

  readStamp() {
    const row = this.prepare(`SELECT (SELECT COALESCE(MAX(revision),0) FROM board_changes) AS revision,
      (SELECT CAST(value AS INTEGER) FROM board_meta WHERE key='global_revision') AS globalRevision,
      total_changes() AS writes, data_version AS version FROM pragma_data_version`).get() as {
        revision: number; globalRevision: number; writes: number; version: number;
      };
    return { revision: row.revision, key: [row.revision, row.globalRevision, row.writes, row.version].join(':') };
  }

  getGlobalRevision(): number {
    const row = this.prepare(`SELECT value FROM board_meta WHERE key = 'global_revision'`)
      .get() as { value: string } | undefined;
    return row ? Number.parseInt(row.value, 10) || 0 : 0;
  }

  nextGlobalRevision(): number {
    const next = this.getGlobalRevision() + 1;
    this.prepare(
      `INSERT INTO board_meta (key, value) VALUES ('global_revision', ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).run(String(next));
    return next;
  }

  /* --------------------------- Call Idempotency ----------------------------- */

  lookupIdempotentRunId(callId: string, principal: string, toolName: string): string | undefined {
    const row = this.prepare(
      'SELECT run_id FROM board_call_idempotency WHERE call_id = ? AND principal = ? AND tool_name = ?'
    ).get(callId, principal, toolName) as { run_id: string | null } | undefined;
    return row?.run_id ?? undefined;
  }

  lookupIdempotentResponse<T>(
    callId: string,
    principal: string,
    toolName: string,
    paramsHash: string,
  ): IdempotencyLookupResult<T> {
    const row = this.prepare(`SELECT * FROM board_call_idempotency WHERE call_id = ?`)
      .get(callId) as unknown as IdempotencyRow | undefined;

    if (!row) {
      return { status: 'miss' };
    }

    if (
      row.principal !== principal ||
      row.tool_name !== toolName ||
      row.params_hash !== paramsHash
    ) {
      return {
        status: 'conflict',
        message: `call_id '${callId}' was already used for a different principal, tool, or parameter set`,
      };
    }

    const parsed = parseColumn<T | null>(row.response_json, null);
    if (parsed === null) {
      return { status: 'miss' };
    }
    return { status: 'hit', response: parsed };
  }

  saveIdempotentResponse(params: {
    callId: string;
    principal: string;
    toolName: string;
    runId: string | null;
    paramsHash: string;
    response: unknown;
    nowMs: number;
  }): void {
    this.prepare(
      `INSERT INTO board_call_idempotency
         (call_id, principal, tool_name, run_id, params_hash, response_json, created_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
        params.callId,
        params.principal,
        params.toolName,
        params.runId,
        params.paramsHash,
        JSON.stringify(params.response),
        params.nowMs,
      );
  }

  /* --------------------------- Board Changes Ledger ------------------------- */

  appendChange(
    runId: string | null,
    delta: BoardDeltaEvent,
    nowMs: number,
  ): BoardDeltaEvent {
    const res = this.prepare(
      `INSERT INTO board_changes (run_id, delta_json, created_at_ms)
         VALUES (?, ?, ?)`,
    ).run(runId, JSON.stringify(delta), nowMs);

    const revision = Number(res.lastInsertRowid);
    return {
      ...delta,
      revision,
    };
  }

  getLatestChangeRevision(): number {
    const row = this.prepare(`SELECT COALESCE(MAX(revision), 0) AS rev FROM board_changes`)
      .get() as { rev: number };
    return row.rev;
  }

  getChangesSince(revision: number, limit = 500): BoardChangeRecord[] {
    const rows = this.prepare(
      `SELECT revision, run_id, delta_json, created_at_ms
         FROM board_changes
         WHERE revision > ?
         ORDER BY revision ASC
         LIMIT ?`,
    ).all(revision, Math.max(1, Math.floor(limit))) as unknown as ChangeRow[];

    const records: BoardChangeRecord[] = [];
    for (const row of rows) {
      const parsed = parseColumn<BoardDeltaEvent | null>(
        row.delta_json,
        null,
      );
      if (!parsed) continue;
      records.push({
        revision: row.revision,
        runId: row.run_id,
        delta: { ...parsed, revision: row.revision },
        createdAtMs: row.created_at_ms,
      });
    }
    return records;
  }

  /* --------------------------- Doorbell Outbox ------------------------------ */

  enqueueOutbox(record: {
    eventId?: string;
    runId: string;
    roleId: string;
    targetSeq: number;
    kind: OutboxRecord['kind'];
    payloadText: string;
    nowMs: number;
    countTowardAutonomousBudget?: boolean;
    batch?: boolean;
  }): OutboxRecord {
    if (record.batch) {
      const pending = this.prepare(`SELECT * FROM board_doorbell_outbox WHERE run_id=? AND role_id=?
        AND status='pending' AND batch_sealed=0 AND kind IN ('spawn','doorbell') ORDER BY created_at_ms,rowid LIMIT 1`)
        .get(record.runId, record.roleId) as unknown as OutboxRow | undefined;
      if (pending) {
        const prior = mapOutboxRow(pending);
        const seqs = [...new Set([...(prior.triggerSeqs ?? [prior.targetSeq]), record.targetSeq])];
        this.prepare(`UPDATE board_doorbell_outbox SET trigger_seqs_json=?, target_seq=MAX(target_seq,?),
          payload_text=?, count_toward_autonomous_budget=MIN(count_toward_autonomous_budget,?) WHERE event_id=?`)
          .run(JSON.stringify(seqs), record.targetSeq, record.payloadText, Number(record.countTowardAutonomousBudget !== false), prior.eventId);
        return this.getOutboxRecord(prior.eventId)!;
      }
    }
    const eventId =
      record.eventId ?? `obx_${crypto.randomBytes(8).toString('hex')}`;
    this.prepare(
      `INSERT INTO board_doorbell_outbox (
           event_id, run_id, role_id, target_seq, kind, payload_text,
           status, lease_until_ms, created_at_ms, delivered_at_ms, count_toward_autonomous_budget, trigger_seqs_json
         ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL, ?, ?)`,
    ).run(
        eventId,
        record.runId,
        record.roleId,
        record.targetSeq,
        record.kind,
        record.payloadText,
        record.nowMs,
        (record.countTowardAutonomousBudget ?? record.kind !== 'decision_resume') ? 1 : 0,
        record.batch ? JSON.stringify([record.targetSeq]) : null,
      );
    return this.getOutboxRecord(eventId)!;
  }

  clearSwarmWait(runId: string): boolean {
    return this.prepare('DELETE FROM board_swarm_wait WHERE run_id=?').run(runId).changes > 0;
  }

  heldCompletionSeqs(runId: string, roleId: string, seqs: number[], now: number): number[] {
    // An earlier job's report may wait in the inbox without satisfying the current assignment.
    const rows = this.prepare(`SELECT reply.seq FROM board_swarm_wait w
      JOIN board_posts p ON p.run_id=w.run_id AND p.seq=w.dispatch_seq
      JOIN board_runs r ON r.run_id=w.run_id AND r.stage_epoch=w.stage_epoch
      JOIN board_posts reply ON reply.run_id=w.run_id AND reply.author_role=w.role_id
        AND reply.stage_epoch=w.stage_epoch AND reply.seq>w.dispatch_seq
      JOIN json_each(?) reason ON reason.value=reply.seq
      WHERE w.run_id=? AND w.coordinator=? AND ${liveNoticePost}
        AND reply.status_tag IN ('done','approved')`)
      .all(JSON.stringify(seqs), runId, roleId, now);
    return rows.map(row => Number(row.seq));
  }

  batchCostsTurn(runId: string, seqs: number[]): boolean {
    // A live user instruction or initial spec makes its combined wake budget-exempt.
    return !this.prepare(`SELECT 1 FROM json_each(?) reason JOIN board_posts p ON p.run_id=? AND p.seq=reason.value
      WHERE p.author_role='user' OR (p.seq=1 AND p.kind='spec') LIMIT 1`).get(JSON.stringify(seqs), runId);
  }

  promptStillCurrent(runId: string, member: StoredBoardMember, posts: ReadonlyArray<{ seq: number; globalRevision: number }>, now: number): boolean {
    const revisions = posts.map(post => [post.seq, post.globalRevision]);
    const row = this.prepare(`SELECT COUNT(*) AS n FROM json_each(?) item
      JOIN board_posts p ON p.run_id=? AND p.seq=json_extract(item.value,'$[0]')
      JOIN board_runs r ON r.run_id=p.run_id
      WHERE p.global_revision=json_extract(item.value,'$[1]') AND ${liveNoticePost}
        AND p.seq>? AND p.seq NOT IN (SELECT value FROM json_each(?))
        AND ? NOT IN (SELECT value FROM json_each(p.withdrawn_roles_json))`)
      .get(JSON.stringify(revisions), runId, now, member.lastPulledSeq, JSON.stringify(member.pointPulledSeqs), member.roleId);
    return row?.n === posts.length;
  }

  liveTriggerSeqs(record: OutboxRecord, member: StoredBoardMember, now: number,
    isStillTargeted?: (record: OutboxRecord, seq: number) => boolean): number[] {
    if (record.kind === 'manual_retry' || (record.kind === 'decision_resume' && member.executionMode !== 'external')) return [record.targetSeq];
    if (record.kind === 'stage_handoff') {
      return this.getRun(record.runId)?.stageStartedSeq === record.targetSeq ? [record.targetSeq] : [];
    }
    const seqs = record.triggerSeqs ?? [record.targetSeq];
    const rows = this.prepare(`SELECT reason.value AS seq, p.status FROM json_each(?) reason
      JOIN board_runs r ON r.run_id=?
      JOIN board_posts p ON p.run_id=r.run_id AND p.seq=reason.value
      WHERE reason.value>? AND reason.value NOT IN (SELECT value FROM json_each(?))
        AND ? NOT IN (SELECT value FROM json_each(p.withdrawn_roles_json))
        AND ${liveNoticePost}
      ORDER BY reason.value`).all(JSON.stringify(seqs), record.runId, member.lastPulledSeq,
        JSON.stringify(member.pointPulledSeqs), member.roleId, now);
    return rows.filter(row => row.status !== 'edited' || record.kind === 'decision_resume' || isStillTargeted?.(record, Number(row.seq)) !== false)
      .map(row => Number(row.seq));
  }

  getOutboxRecord(eventId: string): OutboxRecord | null {
    const row = this.prepare(`SELECT * FROM board_doorbell_outbox WHERE event_id = ?`)
      .get(eventId) as unknown as OutboxRow | undefined;
    return row ? mapOutboxRow(row) : null;
  }

  listOutboxRecords(filters?: {
    runId?: string;
    status?: OutboxRecord['status'];
  }): OutboxRecord[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];
    if (filters?.runId) {
      clauses.push('run_id = ?');
      params.push(filters.runId);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    const whereSql =
      clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.prepare(
      `SELECT * FROM board_doorbell_outbox ${whereSql} ORDER BY created_at_ms ASC`,
    ).all(...params) as unknown as OutboxRow[];
    return rows.map(mapOutboxRow);
  }

  listReadyOutbox(now: number, runId?: string, roleId?: string): OutboxRecord[] {
    const rows = this.prepare(`SELECT * FROM board_doorbell_outbox
      WHERE (status='pending' OR (status='leased' AND COALESCE(lease_until_ms,0)<=?))
      AND (? IS NULL OR run_id=?) AND (? IS NULL OR role_id=?)
      ORDER BY target_seq,created_at_ms,rowid`).all(now,runId??null,runId??null,roleId??null,roleId??null);
    return rows.map(row=>mapOutboxRow(row as unknown as OutboxRow));
  }

  leaseOutboxRecord(eventId: string, leaseUntilMs: number, nowMs: number): string | null {
    const token = crypto.randomBytes(16).toString('hex');
    const result = this.prepare(
      `UPDATE board_doorbell_outbox AS target
       SET status = 'leased', lease_until_ms = ?, lease_token = ?
       WHERE event_id = ?
         AND (status = 'pending' OR (status = 'leased' AND (lease_until_ms IS NULL OR lease_until_ms <= ?)))
         AND NOT EXISTS (
           SELECT 1 FROM board_doorbell_outbox AS other
           WHERE other.run_id = target.run_id AND other.role_id = target.role_id
             AND other.event_id != target.event_id AND other.status = 'leased'
             AND other.lease_until_ms > ?
         )`
    ).run(leaseUntilMs, token, eventId, nowMs, nowMs);
    if (result.changes) {
      this.afterCommit(() => this.onOutboxDeadline?.(leaseUntilMs));
      return token;
    }
    return null;
  }

  markOutboxDelivered(eventId: string, token: string, nowMs: number): boolean {
    const result = this.prepare(
      `UPDATE board_doorbell_outbox
       SET status = 'delivered', lease_until_ms = NULL, lease_token = NULL, delivered_at_ms = ?
       WHERE event_id = ? AND status = 'leased' AND lease_token = ? AND lease_until_ms > ?`
    ).run(nowMs, eventId, token, nowMs);
    return result.changes > 0;
  }

  releaseOutboxLease(eventId: string, token: string, nowMs: number): boolean {
    const result = this.prepare(
      `UPDATE board_doorbell_outbox SET status = 'pending', lease_until_ms = NULL, lease_token = NULL
       WHERE event_id = ? AND status = 'leased' AND lease_token = ? AND lease_until_ms > ?`
    ).run(eventId, token, nowMs);
    return result.changes > 0;
  }

  archiveExternalPull(runId: string, roleId: string, lastPulledSeq: number, pointPulledSeqs: number[], nowMs: number): void {
    this.prepare(`UPDATE board_doorbell_outbox SET status='delivered', delivered_at_ms=?
      WHERE run_id=? AND role_id=? AND status='awaiting_external'
        AND (target_seq <= ? OR target_seq IN (SELECT value FROM json_each(?)))`)
      .run(nowMs, runId, roleId, lastPulledSeq, JSON.stringify(pointPulledSeqs));
  }

  recoveryStatuses(now: number, runId?: string, roleId?: string) {
    return this.prepare(`SELECT DISTINCT o.status FROM board_doorbell_outbox o
      WHERE o.status IN ('pending','leased','awaiting_external')
        AND (? IS NULL OR o.run_id=?) AND (? IS NULL OR o.role_id=?)
        AND (o.status='pending' OR (o.status='leased' AND COALESCE(o.lease_until_ms,0)<=?)
          OR (o.status='awaiting_external' AND EXISTS (
            SELECT 1 FROM board_posts p JOIN board_runs r ON r.run_id=p.run_id
            WHERE p.run_id=o.run_id AND p.seq=o.target_seq AND NOT (${liveExternalNotice}))))`)
      .all(runId ?? null, runId ?? null, roleId ?? null, roleId ?? null, now, now);
  }

  nextOutboxDeadlineMs(): number | null {
    const row = this.prepare(`SELECT MIN(due) AS due FROM (
      SELECT MIN(COALESCE(lease_until_ms, 0)) AS due FROM board_doorbell_outbox WHERE status = 'leased'
      UNION ALL
      SELECT MIN(p.expires_at_ms) AS due
        FROM board_doorbell_outbox o
        JOIN board_posts p ON p.run_id = o.run_id AND p.seq = o.target_seq
        WHERE o.status = 'awaiting_external' AND p.expires_at_ms IS NOT NULL
    ) WHERE due IS NOT NULL`).get() as { due: number | null } | undefined;
    return row?.due ?? null;
  }

  retireDeadExternalNotices(nowMs: number, runId?: string, roleId?: string): BoardDeltaEvent[] {
    const dead = `o.status='awaiting_external' AND (? IS NULL OR o.run_id=?) AND (? IS NULL OR o.role_id=?)
      AND EXISTS (SELECT 1 FROM board_posts p JOIN board_runs r ON r.run_id=p.run_id
        WHERE p.run_id=o.run_id AND p.seq=o.target_seq AND NOT (${liveExternalNotice}))`;
    const args = [runId ?? null, runId ?? null, roleId ?? null, roleId ?? null, nowMs];
    return this.withWriteTransaction(() => {
      const retired = this.prepare(`UPDATE board_doorbell_outbox AS o SET status='delivered', delivered_at_ms=NULL
        WHERE ${dead} RETURNING run_id, role_id`).all(...args);
      const changes: BoardDeltaEvent[] = [];
      const updated = new Set<string>();
      for (const row of retired) {
        const id = String(row.run_id), role = String(row.role_id);
        const key = JSON.stringify([id, role]);
        if (updated.has(key)) continue;
        updated.add(key);
        changes.push(this.appendChange(id, { type: 'MemberUpdated', runId: id, timestampMs: nowMs,
          globalRevision: this.nextGlobalRevision(), member: stripStoredMemberMeta(this.getMember(id, role)!) }, nowMs));
      }
      return changes;
    });
  }

  markOutboxFailed(eventId: string, token: string, nowMs: number): boolean {
    const result = this.prepare(`UPDATE board_doorbell_outbox
      SET status='failed', lease_until_ms=NULL, lease_token=NULL
      WHERE event_id=? AND status='leased' AND lease_token=? AND lease_until_ms>?`)
      .run(eventId, token, nowMs);
    return result.changes > 0;
  }

  supersedePendingOutbox(runId: string, roleId: string, beforeSeq: number, nowMs: number): void {
    this.prepare(
      `UPDATE board_doorbell_outbox
       SET status = 'delivered', lease_until_ms = NULL, lease_token = NULL, delivered_at_ms = ?
       WHERE run_id = ? AND role_id = ? AND target_seq < ?
         AND (status = 'pending' OR (status = 'leased' AND COALESCE(lease_until_ms, 0) <= ?))`
    ).run(nowMs, runId, roleId, beforeSeq, nowMs);
  }

  retireHostedOutbox(runId: string, nowMs: number): void {
    this.prepare(`UPDATE board_doorbell_outbox SET status='delivered', delivered_at_ms=?, lease_until_ms=NULL, lease_token=NULL
      WHERE run_id=? AND status IN ('pending','leased')
        AND role_id IN (SELECT role_id FROM board_run_members WHERE run_id=? AND execution_mode='host')`)
      .run(nowMs, runId, runId);
  }

  markDemoRun(runId: string): void {
    this.prepare('INSERT OR IGNORE INTO board_demo_runs (run_id) VALUES (?)').run(runId);
  }

  isDemoRun(runId: string): boolean {
    return Boolean(this.prepare('SELECT 1 FROM board_demo_runs WHERE run_id = ?').get(runId));
  }

  listDemoRunIds(): string[] {
    return (this.prepare('SELECT run_id FROM board_demo_runs ORDER BY run_id').all() as unknown as {run_id: string}[]).map((r) => r.run_id);
  }

  clearDemoRunData(): void {
    this.withWriteTransaction(() => {
      this.db.exec('PRAGMA defer_foreign_keys = ON');
      this.db.exec(`DELETE FROM board_call_idempotency WHERE run_id IN (SELECT run_id FROM board_demo_runs)`);
      this.db.exec(`DELETE FROM board_runs WHERE run_id IN (SELECT run_id FROM board_demo_runs)`);
      this.nextGlobalRevision();
    });
  }

  /* ------------------------------ Role Profiles ----------------------------- */

  listRoleProfiles(includeDisabled = true): RoleProfile[] {
    const sql = includeDisabled
      ? `SELECT * FROM board_role_profiles ORDER BY sort_order ASC, role_id ASC`
      : `SELECT * FROM board_role_profiles WHERE enabled = 1 ORDER BY sort_order ASC, role_id ASC`;
    const rows = this.prepare(sql).all() as unknown as RoleRow[];
    return rows.map(mapRoleRow);
  }

  getRoleProfile(roleId: string): RoleProfile | null {
    const row = this.prepare(`SELECT * FROM board_role_profiles WHERE role_id = ?`)
      .get(roleId) as unknown as RoleRow | undefined;
    return row ? mapRoleRow(row) : null;
  }

  upsertRoleProfile(profile: RoleProfile): RoleProfile {
    const kind: RoleProfileKind = profile.kind === 'capability' ? 'capability' : 'role';
    const sandboxMode: SandboxMode =
      profile.sandboxMode ??
      (profile.roleId === 'reviewer' ? 'read-only' : 'workspace-write');
    this.prepare(
      `INSERT INTO board_role_profiles (
           role_id, kind, title, responsibilities, client, model, reasoning_effort,
           codex_launch_mode, workspace_mode, sandbox_mode, enabled, sort_order, accent_color,
           avatar_url, builtin
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(role_id) DO UPDATE SET
           title = excluded.title,
           responsibilities = excluded.responsibilities,
           client = excluded.client,
           model = excluded.model,
           reasoning_effort = excluded.reasoning_effort,
           codex_launch_mode = excluded.codex_launch_mode,
           workspace_mode = excluded.workspace_mode,
           sandbox_mode = excluded.sandbox_mode,
           enabled = excluded.enabled,
           sort_order = excluded.sort_order,
           accent_color = excluded.accent_color,
           avatar_url = excluded.avatar_url`,
    ).run(
        profile.roleId,
        kind,
        profile.title,
        profile.responsibilities,
        profile.client,
        profile.model,
        profile.reasoningEffort ?? null,
        profile.codexLaunchMode,
        profile.workspaceMode,
        sandboxMode,
        profile.enabled ? 1 : 0,
        profile.sortOrder,
        profile.accentColor ?? null,
        profile.avatarUrl ?? null,
        profile.builtin ? 1 : 0,
      );
    return this.getRoleProfile(profile.roleId)!;
  }

  deleteRoleProfile(roleId: string): boolean {
    const res = this.prepare(`DELETE FROM board_role_profiles WHERE role_id = ?`)
      .run(roleId);
    return res.changes > 0;
  }

  /* ---------------------------- Workflow Presets ---------------------------- */

  listWorkflowPresets(): WorkflowPreset[] {
    const rows = this.prepare(
      `SELECT * FROM board_workflow_presets ORDER BY builtin DESC, preset_id ASC`,
    ).all() as unknown as PresetRow[];
    return rows.map(mapPresetRow);
  }

  getWorkflowPreset(presetId: string): WorkflowPreset | null {
    const row = this.prepare(`SELECT * FROM board_workflow_presets WHERE preset_id = ?`)
      .get(presetId) as unknown as PresetRow | undefined;
    return row ? mapPresetRow(row) : null;
  }

  saveWorkflowPreset(preset: WorkflowPreset): void {
    const mode = preset.mode ?? 'pipeline';
    const swarmStyle = mode === 'swarm'
      ? (preset.swarmStyle === 'capability' ? 'capability' : 'roles')
      : null;
    this.prepare(`INSERT INTO board_workflow_presets
      (preset_id, name, description, builtin, mode, swarm_style, coordinator_role_id, include_all_enabled_roles, max_autonomous_turns, stages_json)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(preset_id) DO UPDATE SET
      name=excluded.name, description=excluded.description,
      mode=excluded.mode, swarm_style=excluded.swarm_style, coordinator_role_id=excluded.coordinator_role_id,
      include_all_enabled_roles=excluded.include_all_enabled_roles,
      max_autonomous_turns=excluded.max_autonomous_turns, stages_json=excluded.stages_json`)
      .run(preset.presetId, preset.name, preset.description ?? null, Number(preset.builtin),
        mode, swarmStyle, preset.coordinatorRoleId ?? null,
        preset.includeAllEnabledRoles ? 1 : 0,
        preset.maxAutonomousTurns, JSON.stringify(preset.stages));
  }

  getRunPreset(runId: string): WorkflowPreset | null {
    const row = this.prepare('SELECT workflow_snapshot_json FROM board_runs WHERE run_id = ?').get(runId) as {workflow_snapshot_json: string | null} | undefined;
    return row?.workflow_snapshot_json ? JSON.parse(row.workflow_snapshot_json) as WorkflowPreset : null;
  }

  seedWorkspaces(projects: OfferedProject[], now: number): void {
    const seeded = this.prepare("SELECT 1 FROM board_meta WHERE key='workspaces_seeded'");
    if (seeded.get()) return;
    this.withWriteTransaction(() => {
      if (seeded.get()) return;
      const insert = this.prepare(`INSERT OR IGNORE INTO board_workspaces
        (project_id,name,workspace_cwd,pinned,archived,created_at_ms,updated_at_ms) VALUES (?,?,?,0,0,?,?)`);
      const runs = this.prepare(`SELECT r.project_id, r.workspace_cwd, MIN(r.created_at_ms) AS created_at_ms
        FROM board_runs r LEFT JOIN board_demo_runs d ON d.run_id=r.run_id
        WHERE d.run_id IS NULL GROUP BY r.project_id ORDER BY r.updated_at_ms DESC`).all();
      for (const run of runs) {
        const existing = projects.find(p => p.projectId === run.project_id);
        insert.run(String(run.project_id), existing?.name ?? String(run.project_id), String(run.workspace_cwd), Number(run.created_at_ms), now);
      }
      for (const project of projects) insert.run(project.projectId, project.name, project.workspaceCwd, now, now);
      this.prepare("INSERT INTO board_meta(key,value) VALUES('workspaces_seeded','1')").run();
    });
  }

  listWorkspaces(): OfferedProject[] {
    return this.prepare('SELECT * FROM board_workspaces ORDER BY pinned DESC, created_at_ms, project_id').all().map(row => ({
      projectId: String(row.project_id), name: String(row.name), workspaceCwd: String(row.workspace_cwd),
      pinned: row.pinned !== 0, archived: row.archived !== 0,
      createdAtMs: Number(row.created_at_ms), updatedAtMs: Number(row.updated_at_ms),
    }));
  }

  /* ---------------------------------- Runs ---------------------------------- */

  insertRun(run: BoardRun, presetSnapshot?: WorkflowPreset): void {
    this.prepare(
      `INSERT INTO board_runs (
           run_id, project_id, workspace_cwd, title, title_auto, preset_id,
           current_stage_id, stage_epoch, stage_started_seq, status, origin_surface,
           parent_run_id, next_seq, autonomous_wakes_since_user,
           max_autonomous_turns, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
        run.runId,
        run.projectId,
        run.workspaceCwd,
        run.title,
        run.titleAuto ? 1 : 0,
        run.presetId,
        run.currentStageId,
        run.stageEpoch,
        run.stageStartedSeq,
        run.status,
        run.originSurface,
        run.parentRunId,
        run.nextSeq,
        run.autonomousWakesSinceUser,
        run.maxAutonomousTurns,
        run.createdAtMs,
        run.updatedAtMs,
      );
    const preset = presetSnapshot ?? this.getWorkflowPreset(run.presetId);
    if (preset) this.prepare('UPDATE board_runs SET workflow_snapshot_json = ? WHERE run_id = ?').run(JSON.stringify(preset), run.runId);
  }

  getRun(runId: string): BoardRun | null {
    const row = this.prepare(`SELECT * FROM board_runs WHERE run_id = ?`)
      .get(runId) as unknown as RunRow | undefined;
    return row ? mapRunRow(row) : null;
  }

  listRuns(filters?: {
    projectId?: string;
    status?: RunStatus | 'active';
    participantKey?: string;
    limit?: number;
  }): BoardRun[] {
    const clauses: string[] = [];
    const params: SQLInputValue[] = [];

    if (filters?.projectId) {
      clauses.push('r.project_id = ?');
      params.push(filters.projectId);
    }

    if (filters?.status === 'active') {
      clauses.push(`r.status IN ('running', 'waiting_decision', 'paused')`);
    } else if (filters?.status) {
      clauses.push('r.status = ?');
      params.push(filters.status);
    }

    if (filters?.participantKey) {
      clauses.push('EXISTS (SELECT 1 FROM board_run_members m WHERE m.run_id=r.run_id AND m.participant_key=?)');
      params.push(filters.participantKey);
    }

    const whereSql =
      clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limitSql = filters?.limit && filters.limit > 0 ? 'LIMIT ?' : '';
    if (limitSql) params.push(Math.floor(filters!.limit!));

    const sql = `
      SELECT r.run_id, r.project_id, r.workspace_cwd, r.title, r.title_auto, r.preset_id, r.current_stage_id,
        r.stage_epoch, r.stage_started_seq, r.status, r.origin_surface, r.parent_run_id, r.next_seq,
        r.autonomous_wakes_since_user, r.max_autonomous_turns, r.created_at_ms, r.updated_at_ms,
        r.pinned, r.unread, r.pre_archive_status, r.swarm_plan_json
      FROM board_runs r
      ${whereSql}
      ORDER BY r.pinned DESC, r.updated_at_ms DESC, r.created_at_ms DESC
      ${limitSql}
    `;

    const rows = this.prepare(sql).all(...params) as unknown as RunRow[];
    return rows.map(mapRunRow);
  }

  countRuns(): number {
    const row = this.prepare(`SELECT COUNT(*) AS cnt FROM board_runs`)
      .get() as { cnt: number };
    return row.cnt;
  }

  deleteRun(runId: string): BoardRun[] {
    const children = this.prepare('SELECT run_id FROM board_runs WHERE parent_run_id=?').all(runId);
    this.prepare('UPDATE board_runs SET parent_run_id=NULL WHERE parent_run_id=?').run(runId);
    this.prepare('DELETE FROM board_call_idempotency WHERE run_id=?').run(runId);
    this.prepare('DELETE FROM board_changes WHERE run_id=?').run(runId);
    this.prepare('DELETE FROM board_runs WHERE run_id=?').run(runId);
    return children.map(child => this.getRun(String(child.run_id))!);
  }

  updateRun(
    runId: string,
    patch: Partial<{
      currentStageId: string | null;
      stageEpoch: number;
      stageStartedSeq: number;
      status: RunStatus;
      nextSeq: number;
      autonomousWakesSinceUser: number;
      updatedAtMs: number;
      title: string;
      titleAuto: boolean;
      pinned: boolean;
      unread: boolean;
      preArchiveStatus: RunStatus | null;
      swarmPlan: SwarmPlan | null;
    }>,
  ): BoardRun {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];

    if (patch.title !== undefined) { sets.push('title = ?'); params.push(patch.title); }
    if (patch.titleAuto !== undefined) { sets.push('title_auto = ?'); params.push(patch.titleAuto ? 1 : 0); }
    if (patch.pinned !== undefined) { sets.push('pinned = ?'); params.push(patch.pinned ? 1 : 0); }
    if (patch.unread !== undefined) { sets.push('unread = ?'); params.push(patch.unread ? 1 : 0); }
    if (patch.preArchiveStatus !== undefined) { sets.push('pre_archive_status = ?'); params.push(patch.preArchiveStatus); }
    if ('swarmPlan' in patch) {
      sets.push('swarm_plan_json = ?');
      params.push(patch.swarmPlan ? JSON.stringify(patch.swarmPlan) : null);
    }

    if ('currentStageId' in patch) {
      sets.push('current_stage_id = ?');
      params.push(patch.currentStageId ?? null);
    }
    if (patch.stageEpoch !== undefined) {
      sets.push('stage_epoch = ?');
      params.push(patch.stageEpoch);
    }
    if (patch.stageStartedSeq !== undefined) {
      sets.push('stage_started_seq = ?');
      params.push(patch.stageStartedSeq);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.nextSeq !== undefined) {
      sets.push('next_seq = ?');
      params.push(patch.nextSeq);
    }
    if (patch.autonomousWakesSinceUser !== undefined) {
      sets.push('autonomous_wakes_since_user = ?');
      params.push(patch.autonomousWakesSinceUser);
    }
    if (patch.updatedAtMs !== undefined) {
      sets.push('updated_at_ms = ?');
      params.push(patch.updatedAtMs);
    }

    if (sets.length > 0) {
      params.push(runId);
      this.prepare(`UPDATE board_runs SET ${sets.join(', ')} WHERE run_id = ?`)
        .run(...params);
    }

    return this.getRun(runId)!;
  }

  /* --------------------------------- Members -------------------------------- */

  insertMember(member: BoardRunMember & { pendingPullAckToken?: string | null; pendingPullAckSeqs?: number[] }): void {
    this.prepare(
      `INSERT INTO board_run_members (
           execution_mode, model_source,
           run_id, role_id, participant_key, effective_client, effective_model, effective_reasoning_effort, applied_reasoning_effort, effective_sandbox_mode, template_role_id,
           workspace_cwd, materialization, last_pulled_seq, point_pulled_seqs_json,
           pending_pull_ack_token, pending_pull_ack_seqs_json,
           doorbell_seq, spawn_request_id, tokens_total, cost_micros_usd,
           status_reason, session_state, current_activity, context_usage_pct,
           updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
        member.executionMode ?? 'host',
        member.modelSource ?? null,
        member.runId,
        member.roleId,
        member.participantKey,
        member.effectiveClient,
        member.effectiveModel,
        member.effectiveReasoningEffort ?? null,
        member.appliedReasoningEffort === undefined ? null : member.appliedReasoningEffort ?? '',
        member.effectiveSandboxMode ?? null,
        member.templateRoleId ?? null,
        member.workspaceCwd,
        member.materialization,
        member.lastPulledSeq,
        JSON.stringify(member.pointPulledSeqs),
        member.pendingPullAckToken ?? null,
        JSON.stringify(member.pendingPullAckSeqs ?? []),
        member.doorbellSeq,
        member.spawnRequestId,
        member.tokensTotal,
        member.costMicrosUsd,
        member.statusReason,
        member.sessionState ?? 'offline',
        member.currentActivity ?? null,
        member.contextUsagePct ?? 0,
        member.updatedAtMs,
      );
  }

  listMembers(runId: string): StoredBoardMember[] {
    const rows = this.prepare(
      `SELECT ${memberColumns}
         FROM board_run_members m
         LEFT JOIN board_role_profiles p ON p.role_id = m.role_id
         WHERE m.run_id = ?
         ORDER BY COALESCE(p.sort_order, 999) ASC, m.role_id ASC`,
    ).all(this.now(), runId) as unknown as MemberRow[];
    return rows.map(mapMemberRow);
  }

  listAllMembersGrouped(now = this.now()): Map<string, StoredBoardMember[]> {
    const rows = this.prepare(`SELECT ${memberColumns} FROM board_run_members m
      LEFT JOIN board_role_profiles p ON p.role_id=m.role_id
      ORDER BY m.run_id, COALESCE(p.sort_order,999), m.role_id`).all(now) as unknown as MemberRow[];
    const groups = new Map<string, StoredBoardMember[]>();
    for (const row of rows) {
      const group = groups.get(row.run_id);
      const member = mapMemberRow(row);
      if (group) group.push(member);
      else groups.set(row.run_id, [member]);
    }
    return groups;
  }

  listOutboxRecoveryStats(runId?: string): Map<string, RecoveryStats> {
    const rows = this.prepare(`SELECT run_id, COUNT(*) AS outstanding,
      MAX(CASE WHEN status='leased' THEN lease_until_ms END) AS leaseUntil,
      MAX(status='pending' AND event_id GLOB 'recover_*') AS recovering
      FROM board_doorbell_outbox JOIN board_run_members USING(run_id,role_id)
      WHERE execution_mode='host' AND status IN ('pending','leased') ${runId ? 'AND run_id=?' : ''}
      GROUP BY run_id`).all(...(runId ? [runId] : [])) as unknown as (RecoveryStats & {run_id: string})[];
    return new Map(rows.map(row => [row.run_id, row]));
  }

  listAllRunPresets(): Map<string, WorkflowPreset> {
    return new Map(this.prepare('SELECT run_id,workflow_snapshot_json FROM board_runs WHERE workflow_snapshot_json IS NOT NULL')
      .all().map(row => [String(row.run_id), JSON.parse(String(row.workflow_snapshot_json)) as WorkflowPreset]));
  }

  listAllBoundMembers(): StoredBoardMember[] {
    const rows = this.prepare(
      `SELECT ${memberColumns} FROM board_run_members m
         WHERE materialization = 'bound' AND participant_key IS NOT NULL`,
    ).all(this.now()) as unknown as MemberRow[];
    return rows.map(mapMemberRow);
  }

  getMember(runId: string, roleId: string): StoredBoardMember | null {
    const row = this.prepare(
      `SELECT ${memberColumns} FROM board_run_members m WHERE m.run_id = ? AND m.role_id = ?`,
    ).get(this.now(), runId, roleId) as unknown as MemberRow | undefined;
    return row ? mapMemberRow(row) : null;
  }

  findActiveMembersByParticipant(participantKey: string): StoredBoardMember[] {
    const rows = this.prepare(
      `SELECT ${memberColumns}
         FROM board_run_members m
         INNER JOIN board_runs r ON r.run_id = m.run_id
         WHERE m.participant_key = ?
           AND r.status IN ('running', 'waiting_decision', 'paused')
         ORDER BY r.updated_at_ms DESC`,
    ).all(this.now(), participantKey) as unknown as MemberRow[];
    return rows.map(mapMemberRow);
  }

  updateMember(
    runId: string,
    roleId: string,
    patch: Partial<{
      participantKey: string | null;
      executionMode: MemberExecutionMode;
      modelSource: MemberModelSource | null;
      effectiveModel: string | null;
      effectiveReasoningEffort: string | null;
      appliedReasoningEffort: string | null;
      materialization: Materialization;
      lastPulledSeq: number;
      pointPulledSeqs: number[];
      pendingPullAckToken: string | null;
      pendingPullAckSeqs: number[];
      doorbellSeq: number;
      spawnRequestId: string | null;
      tokensTotal: number;
      costMicrosUsd: number;
      statusReason: string | null;
      sessionState: SessionRunState;
      currentActivity: string | null;
      contextUsagePct: number;
      updatedAtMs: number;
    }>,
  ): StoredBoardMember {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];

    if ('participantKey' in patch) {
      sets.push('participant_key = ?');
      params.push(patch.participantKey ?? null);
    }
    if (patch.executionMode !== undefined) {
      sets.push('execution_mode = ?');
      params.push(patch.executionMode);
    }
    if (patch.modelSource !== undefined) {
      sets.push('model_source = ?');
      params.push(patch.modelSource);
    }
    if (patch.effectiveModel !== undefined) {
      sets.push('effective_model = ?');
      params.push(patch.effectiveModel);
    }
    if (patch.effectiveReasoningEffort !== undefined) {
      sets.push('effective_reasoning_effort = ?');
      params.push(patch.effectiveReasoningEffort);
    }
    if (patch.appliedReasoningEffort !== undefined) {
      sets.push('applied_reasoning_effort = ?');
      params.push(patch.appliedReasoningEffort ?? '');
    }
    if (patch.materialization !== undefined) {
      sets.push('materialization = ?');
      params.push(patch.materialization);
    }
    if (patch.lastPulledSeq !== undefined) {
      sets.push('last_pulled_seq = ?');
      params.push(patch.lastPulledSeq);
    }
    if (patch.pointPulledSeqs !== undefined) {
      sets.push('point_pulled_seqs_json = ?');
      params.push(JSON.stringify(patch.pointPulledSeqs));
    }
    if ('pendingPullAckToken' in patch) {
      sets.push('pending_pull_ack_token = ?');
      params.push(patch.pendingPullAckToken ?? null);
    }
    if (patch.pendingPullAckSeqs !== undefined) {
      sets.push('pending_pull_ack_seqs_json = ?');
      params.push(JSON.stringify(patch.pendingPullAckSeqs));
    }
    if (patch.doorbellSeq !== undefined) {
      sets.push('doorbell_seq = ?');
      params.push(patch.doorbellSeq);
    }
    if ('spawnRequestId' in patch) {
      sets.push('spawn_request_id = ?');
      params.push(patch.spawnRequestId ?? null);
    }
    if (patch.tokensTotal !== undefined) {
      sets.push('tokens_total = ?');
      params.push(patch.tokensTotal);
    }
    if (patch.costMicrosUsd !== undefined) {
      sets.push('cost_micros_usd = ?');
      params.push(patch.costMicrosUsd);
    }
    if ('statusReason' in patch) {
      sets.push('status_reason = ?');
      params.push(patch.statusReason ?? null);
    }
    if (patch.sessionState !== undefined) {
      sets.push('session_state = ?');
      params.push(patch.sessionState);
    }
    if (patch.currentActivity !== undefined) {
      sets.push('current_activity = ?');
      params.push(patch.currentActivity);
    }
    if (patch.contextUsagePct !== undefined) {
      sets.push('context_usage_pct = ?');
      params.push(patch.contextUsagePct);
    }
    if (patch.updatedAtMs !== undefined) {
      sets.push('updated_at_ms = ?');
      params.push(patch.updatedAtMs);
    }

    if (sets.length > 0) {
      params.push(runId, roleId);
      this.prepare(
          `UPDATE board_run_members SET ${sets.join(', ')}
           WHERE run_id = ? AND role_id = ?`,
        )
        .run(...params);
    }

    return this.getMember(runId, roleId)!;
  }

  /* ---------------------------------- Posts --------------------------------- */

  insertPost(post: StoredBoardPost): void {
    this.prepare(
      `INSERT INTO board_posts (
           run_id, seq, global_revision, stage_epoch, root_seq, reply_to_seq,
           supersedes_seq, superseded_by_seq, author_role, author_key,
           body, summary, mentions_json, explicit_mentions, kind, status_tag, decision_json,
           attachments_json, status, prior_status, retracted_at_ms,
           expires_at_ms, expire_after_stage_id, expire_after_stage_epoch,
           call_id, created_at_ms, updated_at_ms, task_id, plan_snapshot_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
        post.runId,
        post.seq,
        post.globalRevision,
        post.stageEpoch,
        post.rootSeq,
        post.replyToSeq,
        post.supersedesSeq,
        post.supersededBySeq,
        post.authorRole,
        post.authorKey,
        post.body,
        post.summary ?? null,
        JSON.stringify(post.mentions),
        Number(Boolean(post.explicitMentions)),
        post.kind,
        post.statusTag,
        post.decision ? JSON.stringify(post.decision) : null,
        JSON.stringify(post.attachments),
        post.status,
        post.priorStatus,
        post.retractedAtMs,
        post.expiresAtMs,
        post.expireAfterStageId,
        post.expireAfterStageEpoch ?? null,
        post.callId,
        post.createdAtMs,
        post.updatedAtMs,
        post.taskId ?? null,
        post.planSnapshot ? JSON.stringify(post.planSnapshot) : null,
      );
  }

  getPost(runId: string, seq: number): StoredBoardPost | null {
    const row = this.prepare(`SELECT * FROM board_posts WHERE run_id = ? AND seq = ?`)
      .get(runId, seq) as unknown as PostRow | undefined;
    return row ? mapPostRow(row) : null;
  }

  hasDueExpiry(run: BoardRun, now: number): boolean {
    const row = this.prepare(`SELECT EXISTS(SELECT 1 FROM board_posts WHERE run_id=? AND status IN ('active','edited')
      AND expires_at_ms<=?) OR EXISTS(SELECT 1 FROM board_posts INDEXED BY idx_posts_stage_ttl WHERE run_id=? AND status IN ('active','edited')
      AND expire_after_stage_id IS NOT NULL AND (? IN ('completed','archived') OR expire_after_stage_epoch<?)) AS due`)
      .get(run.runId, now, run.runId, run.status, run.stageEpoch)!;
    return Boolean(row.due);
  }

  listBarrierPosts(run: BoardRun, replyTo?: number): StoredBoardPost[] {
    const rows = this.prepare(`SELECT * FROM board_posts WHERE run_id=? AND seq IN (
      SELECT seq FROM board_posts WHERE run_id=? AND stage_epoch=? AND seq>? AND status_tag IS NOT NULL
        AND status IN ('active','edited') AND superseded_by_seq IS NULL
      UNION SELECT ?) ORDER BY seq`).all(run.runId, run.runId, run.stageEpoch, run.stageStartedSeq, replyTo ?? null) as unknown as PostRow[];
    return rows.map(mapPostRow);
  }

  listSummaryPosts(run: BoardRun, now: number): StoredBoardPost[] {
    const live = `run_id=? AND superseded_by_seq IS NULL AND status IN ('active','edited')
      AND (expires_at_ms IS NULL OR expires_at_ms>?)
      AND (expire_after_stage_id IS NULL OR (? NOT IN ('completed','archived') AND
           (expire_after_stage_epoch IS NULL OR expire_after_stage_epoch>=?)))`;
    const params = [run.runId, now, run.status, run.stageEpoch];
    const preview = `SELECT seq FROM board_posts WHERE ${live}
      AND seq>1 AND kind IN ('note','deliverable') ORDER BY seq DESC LIMIT 1`;
    const finished = run.status === 'completed' || run.status === 'archived';
    const statuses = finished ? '' : `UNION SELECT seq FROM board_posts WHERE ${live}
      AND stage_epoch=? AND (kind='decision' OR status_tag IS NOT NULL)`;
    const rows = this.prepare(`SELECT run_id,seq,global_revision,stage_epoch,root_seq,reply_to_seq,supersedes_seq,superseded_by_seq,author_role,
      author_key,substr(body,1,120) AS body,NULL AS summary,'[]' AS mentions_json,explicit_mentions,kind,status_tag,
      decision_json,NULL AS attachments_json,status,prior_status,retracted_at_ms,expires_at_ms,
      expire_after_stage_id,expire_after_stage_epoch,call_id,created_at_ms,updated_at_ms
      FROM board_posts WHERE run_id=? AND seq IN (SELECT seq FROM (${preview}) ${statuses}) ORDER BY seq`)
      .all(run.runId, ...params, ...(finished ? [] : [...params, run.stageEpoch])) as unknown as PostRow[];
    return rows.map(mapPostRow);
  }

  /** Sparse context for ordinary Swarm point reads. Callers must fall back when
   * expiry, receipts or relationships need the complete history. */
  listPointReadCandidates(run: BoardRun, seqs: number[]): StoredBoardPost[] {
    const rows = this.prepare(`SELECT * FROM board_posts WHERE run_id=? AND seq IN (
      SELECT CAST(value AS INTEGER) FROM json_each(?)
      UNION SELECT seq FROM (SELECT seq FROM board_posts WHERE run_id=? ORDER BY seq DESC LIMIT 1)
      UNION SELECT MAX(seq) FROM board_posts WHERE run_id=? AND stage_epoch=? AND seq>?
        AND status_tag IS NOT NULL AND status IN ('active','edited') AND superseded_by_seq IS NULL GROUP BY author_role
      UNION SELECT seq FROM board_posts INDEXED BY idx_posts_run_kind_epoch WHERE run_id=? AND kind='decision' AND stage_epoch=?
    ) ORDER BY seq`).all(run.runId, JSON.stringify(seqs), run.runId, run.runId,
      run.stageEpoch, run.stageStartedSeq, run.runId, run.stageEpoch) as unknown as PostRow[];
    return rows.map(mapPostRow);
  }

  /** Select just the requested window, using the run/seq primary key. */
  listPageSeqs(runId: string, limit: number, beforeSeq?: number, aroundSeq?: number): number[] {
    if (aroundSeq !== undefined) {
      const queryBefore = (count: number) => this.prepare(`SELECT seq FROM board_posts WHERE run_id=? AND seq<? ORDER BY seq DESC LIMIT ?`)
        .all(runId, aroundSeq, count).map(r => Number(r.seq)).reverse();
      let before = queryBefore(Math.floor(limit / 2));
      const after = this.prepare(`SELECT seq FROM board_posts WHERE run_id=? AND seq>=? ORDER BY seq LIMIT ?`)
        .all(runId, aroundSeq, limit - before.length).map(r => Number(r.seq));
      if (before.length + after.length < limit) before = queryBefore(limit - after.length);
      return [...before, ...after];
    }
    return this.prepare(`SELECT seq FROM board_posts WHERE run_id=? AND seq<? ORDER BY seq DESC LIMIT ?`)
      .all(runId, beforeSeq ?? Number.MAX_SAFE_INTEGER, limit).map(r => Number(r.seq)).reverse();
  }

  listPageCandidates(run: BoardRun, seqs: number[]): StoredBoardPost[] {
    const rows = this.prepare(`SELECT * FROM board_posts WHERE run_id=? AND seq IN (
      SELECT CAST(value AS INTEGER) FROM json_each(?) UNION SELECT 1
      UNION SELECT MAX(seq) FROM board_posts WHERE run_id=? AND status_tag IS NOT NULL
        AND status IN ('active','edited') AND superseded_by_seq IS NULL GROUP BY author_role
      UNION SELECT MAX(seq) FROM board_posts WHERE run_id=? AND stage_epoch=? AND seq>?
        AND status_tag IS NOT NULL AND status IN ('active','edited') AND superseded_by_seq IS NULL GROUP BY author_role
      UNION SELECT seq FROM board_posts INDEXED BY idx_posts_run_kind_epoch WHERE run_id=? AND kind='decision' AND stage_epoch=?
    ) ORDER BY seq`).all(run.runId, JSON.stringify(seqs), run.runId, run.runId,
      run.stageEpoch, run.stageStartedSeq, run.runId, run.stageEpoch) as unknown as PostRow[];
    return rows.map(mapPostRow);
  }

  listPosts(runId: string): StoredBoardPost[] {
    const rows = this.prepare(`SELECT * FROM board_posts WHERE run_id = ? ORDER BY seq ASC`)
      .all(runId) as unknown as PostRow[];
    return rows.map(mapPostRow);
  }

  /**
   * Conditional supersede update guaranteeing a supersede chain can NEVER branch.
   * Returns true iff the target post was a live non-superseded leaf.
   */
  markPostSupersededConditionally(params: {
    runId: string;
    targetSeq: number;
    supersededBySeq: number;
    globalRevision: number;
    nowMs: number;
  }): boolean {
    const res = this.prepare(
      `UPDATE board_posts
         SET status = 'superseded',
             superseded_by_seq = ?,
             global_revision = ?,
             updated_at_ms = ?
         WHERE run_id = ?
           AND seq = ?
           AND superseded_by_seq IS NULL
           AND status IN ('active', 'edited')
           AND kind NOT IN ('spec', 'decision')`,
    ).run(
        params.supersededBySeq,
        params.globalRevision,
        params.nowMs,
        params.runId,
        params.targetSeq,
      );
    return res.changes === 1;
  }

  /**
   * Conditional atomic decision resolution update guaranteeing a single winner.
   * Returns true iff the decision was still unresolved at write time.
   */
  resolveDecisionConditionally(params: {
    runId: string;
    seq: number;
    updatedSpec: BoardDecisionSpec;
    globalRevision: number;
    nowMs: number;
  }): boolean {
    const res = this.prepare(
      `UPDATE board_posts
         SET decision_json = ?,
             global_revision = ?,
             updated_at_ms = ?
         WHERE run_id = ?
           AND seq = ?
           AND kind = 'decision'
           AND decision_json IS NOT NULL
           AND json_extract(decision_json, '$.resolution') IS NULL`,
    ).run(
        JSON.stringify(params.updatedSpec),
        params.globalRevision,
        params.nowMs,
        params.runId,
        params.seq,
      );
    return res.changes === 1;
  }

  updatePost(
    runId: string,
    seq: number,
    patch: Partial<{
      globalRevision: number;
      supersededBySeq: number | null;
      body: string;
      summary: string | null;
      mentions: string[];
      explicitMentions: boolean;
      decision: BoardDecisionSpec | null;
      status: PostStatus;
      priorStatus: PostStatus | null;
      retractedAtMs: number | null;
      updatedAtMs: number;
    }>,
  ): StoredBoardPost {
    const sets: string[] = [];
    const params: SQLInputValue[] = [];

    if (patch.globalRevision !== undefined) {
      sets.push('global_revision = ?');
      params.push(patch.globalRevision);
    }
    if ('supersededBySeq' in patch) {
      sets.push('superseded_by_seq = ?');
      params.push(patch.supersededBySeq ?? null);
    }
    if (patch.body !== undefined) {
      sets.push('body = ?');
      params.push(patch.body);
    }
    if ('summary' in patch) {
      sets.push('summary = ?');
      params.push(patch.summary ?? null);
    }
    if (patch.explicitMentions !== undefined) {
      sets.push('explicit_mentions = ?');
      params.push(Number(patch.explicitMentions));
    }
    if (patch.mentions !== undefined) {
      sets.push('mentions_json = ?');
      params.push(JSON.stringify(patch.mentions));
    }
    if ('decision' in patch) {
      sets.push('decision_json = ?');
      params.push(patch.decision ? JSON.stringify(patch.decision) : null);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if ('priorStatus' in patch) {
      sets.push('prior_status = ?');
      params.push(patch.priorStatus ?? null);
    }
    if ('retractedAtMs' in patch) {
      sets.push('retracted_at_ms = ?');
      params.push(patch.retractedAtMs ?? null);
    }
    if (patch.updatedAtMs !== undefined) {
      sets.push('updated_at_ms = ?');
      params.push(patch.updatedAtMs);
    }

    if (sets.length > 0) {
      params.push(runId, seq);
      this.prepare(
          `UPDATE board_posts SET ${sets.join(', ')}
           WHERE run_id = ? AND seq = ?`,
        )
        .run(...params);
    }

    return this.getPost(runId, seq)!;
  }
}
