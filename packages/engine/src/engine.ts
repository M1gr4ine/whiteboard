import crypto from 'node:crypto';
import {
  DEFAULT_OFFERED_PROJECTS,
  DEFAULT_PROVIDER_CAPABILITIES,
  DEFAULT_UNDO_WINDOW_MS,
  DEFAULT_WORKFLOW_PRESETS,
  ROLE_ID_REGEX,
  extractMentions,
  formatDecisionId,
  type ActiveDecision,
  type AlreadyPulledError,
  type AnswerCardRequest,
  type AnswerCardResponse,
  type BoardApiError,
  type BoardAskUserRequest,
  type BoardAskUserResponse,
  type BoardChangeRecord,
  type BoardDecisionSpec,
  type BoardDeltaEvent,
  type BoardEditRequest,
  type BoardEditResponse,
  type BoardErrorCode,
  type BoardListRunsRequest,
  type BoardListRunsResponse,
  type BoardListWorkflowsRequest,
  type BoardListWorkflowsResponse,
  type BoardPost,
  type BoardPostRequest,
  type BoardPostResponse,
  type BoardPostSuccessResponse,
  type BoardReadRequest,
  type BoardReadResponse,
  type BoardReadTombstone,
  type BoardRetractRequest,
  type BoardRetractResponse,
  type BoardRun,
  type BoardRunMember,
  type BoardSnapshotProjection,
  type BoardStartRunRequest,
  type BoardStartRunResponse,
  type BoardUndoRetractRequest,
  type BoardUndoRetractResponse,
  type CallerContext,
  type ClientKind,
  type CreateRoleProfileRequest,
  type CreateRoleProfileResponse,
  type DeleteRoleProfileResponse,
  type DemoAction,
  type DemoActionResponse,
  type DispatcherSummary,
  type JoinBarrierState,
  type ListModelsRequest,
  type ListModelsResponse,
  type OfferedProject,
  type ProjectRollup,
  type ProviderCapability,
  type RoleProfile,
  type RunDetail,
  type RunSummaryCard,
  type SessionRunState,
  type StandaloneSessionInfo,
  type StandingApprovalCard,
  type SwarmGroupStatus,
  type SwarmPlan,
  type UnreadBoardUpdatesResult,
  type UpdateRoleProfileRequest,
  type UpdateRoleProfileResponse,
  type WorkflowMode,
  type WorkflowPreset,
  type CreateWorkflowPresetRequest,
  type UpdateWorkflowPresetRequest,
  type WorkflowPresetMutationResponse,
  type DeleteWorkflowPresetResponse,
  type RetryRunMemberResponse,
  type UpdateRunRequest,
  type UpdateRunResponse,
  type DeleteRunResponse,
  type CreateWorkspaceRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceMutationResponse,
  type DeleteWorkspaceResponse,
} from '@whiteboard/protocol';
import {
  DoorbellManager,
  formatDoorbellText,
  type DoorbellTransport,
  type DoorbellNotifyOutcome,
  type SessionLiveState,
} from './doorbell.js';
import {
  BoardStore,
  canonicalizeProject,
  hashCallParams,
  stripStoredMemberMeta,
  type OutboxRecord,
  type StoredBoardPost,
  type StoredBoardMember,
} from './store.js';
import {
  analyzeSupersedeChains,
  canEditOrRetractInPlace,
  collectUnreadRelevantPosts,
  enrichPostForView,
  evaluateLazyExpiry,
  formatTombstone,
  getPulledByTargetRoleIds,
  isRelevantPostForRole,
  mergePointPulledSeqs,
} from './timeliness.js';
import {
  collectPresetRoleIds,
  computeJoinBarrierState,
  computeStagesProgress,
  findDisabledMentionedRoles,
  findPreviousStatusPostInStage,
  findReentryStage,
  resolveSwarmCoordinatorRoleId,
} from './workflow.js';
import { runDemoDirectorAction, seedDemoData } from './seed.js';
import { answerDecision } from './decision.js';

export class BoardEngineError extends Error {
  readonly code: BoardErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    code: BoardErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'BoardEngineError';
    this.code = code;
    this.details = details;
  }

  toApiError(): BoardApiError {
    return {
      ok: false,
      code: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export interface BoardEngineOptions {
  dbPath?: string;
  transport?: DoorbellTransport | null;
  platform?: NodeJS.Platform;
  now?: () => number;
  offeredProjects?: OfferedProject[];
  providerCapabilities?: ProviderCapability[];
  autoSeedIfEmpty?: boolean;
}

export interface AtomicBoardSnapshot {
  revision: number;
  globalRevision: number;
  workflows: WorkflowPreset[];
  roles: RoleProfile[];
  providers: ProviderCapability[];
  offeredProjects: OfferedProject[];
  dispatcher: DispatcherSummary;
  runs: RunSummaryCard[];
  activeRunDetail: RunDetail | null;
  projection: BoardSnapshotProjection;
  standaloneSessions: StandaloneSessionInfo[];
}

export type BoardDeltaListener = (event: BoardDeltaEvent) => void;

function resolvePrincipal(
  caller: CallerContext | undefined,
  explicitRoleId?: string,
): string {
  if (caller?.participantKey) return caller.participantKey;
  if (explicitRoleId) return `role:${explicitRoleId}`;
  return 'user';
}

function mintPullAckToken(): string {
  return `ack_${crypto.randomBytes(12).toString('hex')}`;
}

const VALID_ROLE_CLIENTS = new Set<ClientKind>([
  'claude',
  'codex',
  'antigravity',
  'deepseek',
  'pi',
  'opencode',
]);
const RESERVED_ROLE_IDS = new Set(['user', 'system', 'all']);
const MAX_AVATAR_URL_CHARS = 512_000;
const VALID_AVATAR_DATA_URL_REGEX =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const VALID_AVATAR_HTTP_URL_REGEX = /^https?:\/\/\S+$/i;

const VALID_SWARM_GROUP_STATUS = new Set<SwarmGroupStatus>([
  'pending',
  'in_progress',
  'done',
  'blocked',
]);

function normalizeSwarmPlanInput(
  raw: BoardPostRequest['swarmPlan'],
  enrolledRoles: Set<string>,
  seq: number,
  nowMs: number,
): SwarmPlan | null {
  if (!raw || typeof raw !== 'object') return null;
  const goal = typeof raw.goal === 'string' ? raw.goal.trim().slice(0, 300) : '';
  if (!goal || !Array.isArray(raw.groups) || raw.groups.length === 0) return null;
  const seen = new Set<string>();
  const groups: SwarmPlan['groups'] = [];
  for (let i = 0; i < Math.min(raw.groups.length, 16); i++) {
    const item = raw.groups[i];
    if (!item || typeof item !== 'object') continue;
    const title = typeof item.title === 'string' ? item.title.trim().slice(0, 120) : '';
    if (!title) continue;
    const baseId = typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 48) : `group-${i + 1}`;
    const id = seen.has(baseId) ? `${baseId}-${i + 1}` : baseId;
    seen.add(id);
    const status: SwarmGroupStatus = VALID_SWARM_GROUP_STATUS.has(item.status) ? item.status : 'pending';
    const ownerRoleIds = Array.isArray(item.ownerRoleIds)
      ? Array.from(new Set(item.ownerRoleIds
          .filter((r): r is string => typeof r === 'string')
          .map(r => r.trim().toLowerCase().replace(/^@/, ''))
          .filter(r => enrolledRoles.has(r))))
      : [];
    const summary = typeof item.summary === 'string' && item.summary.trim()
      ? item.summary.trim().slice(0, 260)
      : undefined;
    groups.push({ id, title, ownerRoleIds, status, ...(summary ? { summary } : {}) });
  }
  if (!groups.length) return null;
  return { goal, groups, updatedAtMs: nowMs, updatedBySeq: seq };
}

function normalizeAvatarUrl(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw new BoardEngineError('INVALID_ARGUMENT', 'avatarUrl must be a string or null');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_AVATAR_URL_CHARS) {
    throw new BoardEngineError(
      'INVALID_ARGUMENT',
      `avatarUrl exceeds maximum length of ${MAX_AVATAR_URL_CHARS} characters`,
    );
  }
  if (
    !VALID_AVATAR_DATA_URL_REGEX.test(trimmed) &&
    !VALID_AVATAR_HTTP_URL_REGEX.test(trimmed)
  ) {
    throw new BoardEngineError(
      'INVALID_ARGUMENT',
      'avatarUrl must be a base64 image data URL (png/jpeg/webp/gif) or http(s) URL',
    );
  }
  return trimmed;
}

export class BoardEngine {
  readonly dbPath: string;
  readonly store: BoardStore;
  readonly doorbell: DoorbellManager;
  private readonly now: () => number;
  private get offeredProjects(): OfferedProject[] { return this.store.listWorkspaces(); }
  private readonly initialProviders: ProviderCapability[];
  private get providerCapabilities(): ProviderCapability[] {
    const row = this.store.db.prepare("SELECT value FROM board_meta WHERE key='providers'").get();
    return row ? JSON.parse(String(row.value)) as ProviderCapability[] : this.initialProviders;
  }
  private readonly listeners = new Set<BoardDeltaListener>();
  private projectionCache: BoardSnapshotProjection | null = null;
  private projectionRevision = -1;

  constructor(options: BoardEngineOptions = {}) {
    this.dbPath = options.dbPath ?? ':memory:';
    this.now = options.now ?? (() => Date.now());
    this.initialProviders =
      options.providerCapabilities ?? DEFAULT_PROVIDER_CAPABILITIES;

    this.store = new BoardStore(this.dbPath);
    this.store.seedWorkspaces(options.offeredProjects ?? DEFAULT_OFFERED_PROJECTS, this.now());
    this.doorbell = new DoorbellManager({
      store: this.store,
      transport: options.transport,
      onHold: (record, outcome) => this.createDoorbellDecision(record, outcome),
      platform: options.platform ?? process.platform,
      providers: this.providerCapabilities,
      now: this.now,
      emit: (event) => this.emit(event),
    });

    if (options.autoSeedIfEmpty) {
      this.seedDemoIfEmpty();
    }
    this.doorbell.startRecovery();
  }

  close(): void {
    this.doorbell.close();
    this.store.close();
  }

  getGlobalRevision(): number {
    return this.store.getGlobalRevision();
  }

  getLatestChangeRevision(): number {
    return this.store.getLatestChangeRevision();
  }

  getChangesSince(revision: number, limit = 500): BoardChangeRecord[] {
    return this.store.getChangesSince(revision, limit);
  }

  /**
   * Captures a full bootstrap snapshot + `board_changes` revision watermark
   * inside ONE atomic SQLite read transaction for gap-free, duplicate-free SSE sync.
   */
  getSnapshotWithRevision(activeRunId?: string): AtomicBoardSnapshot {
    return this.store.withReadTransaction(() => {
      const revision = this.store.getLatestChangeRevision();
      const globalRevision = this.store.getGlobalRevision();
      const workflows = this.store.listWorkflowPresets();
      const roles = this.store.listRoleProfiles(true);
      const { dispatcher, runs } = this.computeDispatcherData();
      const targetRunId =
        activeRunId ??
        runs.find((r) => r.status === 'running')?.runId ??
        runs[0]?.runId ??
        null;
      const activeRunDetail = targetRunId
        ? this.getRunDetail(targetRunId)
        : null;
      const projection = this.buildProjection(dispatcher);
      const standaloneSessions = this.getStandaloneSessions();

      return {
        revision,
        globalRevision,
        workflows,
        roles,
        providers: this.providerCapabilities,
        offeredProjects: this.offeredProjects,
        dispatcher,
        runs,
        activeRunDetail,
        projection,
        standaloneSessions,
      };
    });
  }

  getNowMs(): number {
    return this.now();
  }

  subscribe(listener: BoardDeltaListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: BoardDeltaEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures from engine state transitions
      }
    }
  }

  updateRun(runId: string, req: UpdateRunRequest): UpdateRunResponse {
    if (!req || typeof req !== 'object' || (req.title !== undefined && (typeof req.title !== 'string' || !req.title.trim())) ||
        (req.status !== undefined && req.status !== 'paused' && req.status !== 'running') ||
        ['pinned','unread','archived'].some(key => key in req && typeof req[key as 'pinned' | 'unread' | 'archived'] !== 'boolean')) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'Invalid run update');
    }
    const now = this.now();
    const {run, events, stopped} = this.store.withWriteTransaction(() => {
      const current = this.requireRun(runId);
      const stopping = (req.archived === true && current.status !== 'archived') ||
        (req.status === 'paused' && current.status !== 'paused' && current.status !== 'archived' && current.status !== 'completed');
      const extraEvents: BoardDeltaEvent[] = [];
      if (stopping) {
        this.store.db.prepare("UPDATE board_doorbell_outbox SET status='delivered', lease_until_ms=NULL, lease_token=NULL, delivered_at_ms=? WHERE run_id=? AND status IN ('pending','leased')").run(now, runId);
      }
      const restoring = req.archived === false && current.status === 'archived';
      const resuming = req.status === 'running' && current.status === 'paused';
      const status = req.archived === true
        ? 'archived'
        : restoring
          ? (current.preArchiveStatus ?? 'paused')
          : req.status === 'paused' && current.status !== 'archived' && current.status !== 'completed'
            ? 'paused'
            : resuming
              ? 'running'
              : current.status;
      const run = this.store.updateRun(runId, {status, updatedAtMs: now,
        preArchiveStatus: restoring ? null : req.archived && current.status !== 'archived' ? current.status : current.preArchiveStatus,
        ...(resuming ? { autonomousWakesSinceUser: 0 } : {}),
        ...(req.title !== undefined ? {title: req.title.trim()} : {}),
        ...(req.pinned !== undefined ? {pinned: req.pinned} : {}),
        ...(req.unread !== undefined ? {unread: req.unread} : {})});
      const globalRevision = this.store.nextGlobalRevision();
      if (stopping) {
        for (const member of this.store.listMembers(runId)) {
          if (member.sessionState === 'working' || member.materialization === 'spawning') {
            const updatedMember = this.store.updateMember(runId, member.roleId, {
              sessionState: member.participantKey ? 'idle' : 'offline',
              materialization: member.participantKey ? 'bound' : 'standby',
              currentActivity: null,
              updatedAtMs: now,
            });
            extraEvents.push(this.store.appendChange(runId, {
              type: 'MemberUpdated', runId, member: stripStoredMemberMeta(updatedMember),
              timestampMs: now, globalRevision,
            }, now));
          }
        }
      }
      extraEvents.push(this.store.appendChange(runId, {type:'RunUpdated', runId, run, timestampMs:now, globalRevision}, now));
      return {run, events: extraEvents, stopped: stopping};
    });
    if (stopped) {
      this.doorbell.clearPendingForRun(runId);
    }
    for (const event of events) this.emit(event);
    return {ok:true,run};
  }

  deleteRun(runId: string): DeleteRunResponse {
    const now = this.now();
    const events = this.store.withWriteTransaction(() => {
      const run = this.requireRun(runId);
      const children = this.store.deleteRun(runId);
      const globalRevision = this.store.nextGlobalRevision();
      return [...children.map(child => this.store.appendChange(child.runId,{type:'RunUpdated',runId:child.runId,run:child,timestampMs:now,globalRevision},now)),
        this.store.appendChange(runId, {type:'RunDeleted',runId,workspaceCwd:run.workspaceCwd,timestampMs:now,globalRevision},now)];
    });
    this.doorbell.clearPendingForRun(runId);
    for (const event of events) this.emit(event);
    return {ok:true,runId};
  }

  createWorkspace(req: CreateWorkspaceRequest): WorkspaceMutationResponse {
    if (!req || typeof req !== 'object' || typeof req.workspaceCwd !== 'string' || !req.workspaceCwd.trim() ||
        (req.name !== undefined && (typeof req.name !== 'string' || !req.name.trim()))) throw new BoardEngineError('INVALID_ARGUMENT','workspaceCwd and name must not be empty');
    const now = this.now();
    const result = this.store.withWriteTransaction(() => {
      const projects = this.offeredProjects;
      const project = canonicalizeProject(req.workspaceCwd.trim(), projects);
      if (projects.some(p => p.projectId === project.projectId)) {
        throw new BoardEngineError('INVALID_ARGUMENT','Workspace already exists');
      }
      this.store.db.prepare('INSERT INTO board_workspaces(project_id,name,workspace_cwd,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?)').run(project.projectId,req.name?.trim() ?? project.name,project.workspaceCwd,now,now);
      const offeredProjects = this.offeredProjects;
      const workspace = offeredProjects.find(p=>p.projectId===project.projectId)!;
      const event = this.store.appendChange(null,{type:'WorkspacesUpdated',workspaces:offeredProjects,timestampMs:now,globalRevision:this.store.nextGlobalRevision()},now);
      return {workspace,offeredProjects,event};
    });
    this.emit(result.event);
    return {ok:true,workspace:result.workspace,workspaces:result.offeredProjects};
  }

  updateWorkspace(projectId: string, req: UpdateWorkspaceRequest): WorkspaceMutationResponse {
    if (!req || typeof req !== 'object' || (req.name !== undefined && (typeof req.name !== 'string' || !req.name.trim())) ||
        ['pinned','archived'].some(key => key in req && typeof req[key as 'pinned' | 'archived'] !== 'boolean')) {
      throw new BoardEngineError('INVALID_ARGUMENT','Invalid workspace update');
    }
    const now = this.now();
    const result = this.store.withWriteTransaction(() => {
      const current = this.offeredProjects.find(p=>p.projectId===projectId);
      if (!current) throw new BoardEngineError('INVALID_ARGUMENT','Workspace not found');
      this.store.db.prepare('UPDATE board_workspaces SET name=?, pinned=?, archived=?, updated_at_ms=? WHERE project_id=?')
        .run(req.name?.trim() ?? current.name,(req.pinned ?? current.pinned) ? 1 : 0,(req.archived ?? current.archived) ? 1 : 0,now,projectId);
      const offeredProjects = this.offeredProjects;
      const workspace = offeredProjects.find(p=>p.projectId===projectId)!;
      const event = this.store.appendChange(null,{type:'WorkspacesUpdated',workspaces:offeredProjects,timestampMs:now,globalRevision:this.store.nextGlobalRevision()},now);
      return {workspace,offeredProjects,event};
    });
    this.emit(result.event);
    return {ok:true,workspace:result.workspace,workspaces:result.offeredProjects};
  }

  deleteWorkspace(projectId: string): DeleteWorkspaceResponse {
    const now = this.now();
    const result = this.store.withWriteTransaction(() => {
      if (!this.offeredProjects.some(p=>p.projectId===projectId)) throw new BoardEngineError('INVALID_ARGUMENT','Workspace not found');
      const runs = this.store.listRuns({projectId});
      const deletedIds = new Set(runs.map(run=>run.runId));
      const events: BoardDeltaEvent[] = [];
      for (const run of runs) {
        const children = this.store.deleteRun(run.runId);
        for (const child of children.filter(child=>!deletedIds.has(child.runId))) {
          events.push(this.store.appendChange(child.runId,{type:'RunUpdated',runId:child.runId,run:child,timestampMs:now,globalRevision:this.store.nextGlobalRevision()},now));
        }
        events.push(this.store.appendChange(run.runId,{type:'RunDeleted',runId:run.runId,workspaceCwd:run.workspaceCwd,timestampMs:now,globalRevision:this.store.nextGlobalRevision()},now));
      }
      this.store.db.prepare('DELETE FROM board_workspaces WHERE project_id=?').run(projectId);
      const offeredProjects = this.offeredProjects;
      events.push(this.store.appendChange(null,{type:'WorkspacesUpdated',workspaces:offeredProjects,timestampMs:now,globalRevision:this.store.nextGlobalRevision()},now));
      return {runs,events,offeredProjects};
    });
    for (const event of result.events) this.emit(event);
    return {ok:true,projectId,deletedRunIds:result.runs.map(r=>r.runId),workspaces:result.offeredProjects};
  }

  /* ------------------------------------------------------------------------ */
  /* 1. board_list_workflows                                                  */
  /* ------------------------------------------------------------------------ */

  listWorkflows(
    req: BoardListWorkflowsRequest = {},
  ): BoardListWorkflowsResponse {
    const roles = this.store.listRoleProfiles(
      req.includeDisabledRoles ?? false,
    );
    const presets = this.store.listWorkflowPresets();
    return {
      roles,
      presets,
      providers: this.providerCapabilities,
      offeredProjects: this.offeredProjects,
    };
  }

  /* ------------------------------------------------------------------------ */
  /* 2. board_start_run                                                       */
  /* ------------------------------------------------------------------------ */

  startRun(
    req: BoardStartRunRequest,
    caller?: CallerContext,
  ): BoardStartRunResponse {
    if (typeof req.title !== 'string' || !req.title.trim()) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'title is required');
    }
    if (typeof req.requirement !== 'string' || !req.requirement.trim()) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'requirement is required');
    }
    if (req.bindCallerAs && caller?.participantKey === 'user') {
      throw new BoardEngineError(
        'NOT_AUTHOR',
        'User callers cannot bind themselves as a workflow role',
      );
    }

    const nowMs = this.now();
    const principal = resolvePrincipal(caller, req.bindCallerAs ?? undefined);
    const paramsHash = hashCallParams({
      title: req.title.trim(),
      requirement: req.requirement.trim(),
      project: req.project ?? null,
      presetId: req.presetId ?? 'full-delivery',
      rolesOverride: req.rolesOverride ?? null,
      bindCallerAs: req.bindCallerAs ?? null,
      originSurface: req.originSurface ?? null,
      parentRunId: req.parentRunId ?? null,
      attachments: req.attachments ?? [],
    });

    let isReplay = false;
    let startupRecords: OutboxRecord[] = [];
    const committedEvents: BoardDeltaEvent[] = [];

    const txResult = this.store.withWriteTransaction(() => {
      if (req.callId) {
        const lookup =
          this.store.lookupIdempotentResponse<BoardStartRunResponse>(
            req.callId,
            principal,
            'board_start_run',
            paramsHash,
          );
        if (lookup.status === 'conflict') {
          throw new BoardEngineError('IDEMPOTENCY_CONFLICT', lookup.message, {
            callId: req.callId,
          });
        }
        if (lookup.status === 'hit') {
          isReplay = true;
          return {
            response: { ...lookup.response, idempotentReplay: true },
          };
        }
      }

      const presetId = req.presetId ?? 'full-delivery';
      const preset = this.store.getWorkflowPreset(presetId);
      if (!preset) {
        throw new BoardEngineError(
          'INVALID_ARGUMENT',
          `Unknown workflow preset: ${presetId}`,
        );
      }

      const projects = this.offeredProjects;
      const project = canonicalizeProject(req.project, projects);
      const workspace = projects.find(p => p.projectId === project.projectId);
      if (!workspace || workspace.archived) {
        this.store.db.prepare(`INSERT INTO board_workspaces(project_id,name,workspace_cwd,created_at_ms,updated_at_ms)
          VALUES(?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET archived=0,updated_at_ms=excluded.updated_at_ms`)
          .run(project.projectId,project.name,project.workspaceCwd,nowMs,nowMs);
        committedEvents.push(this.store.appendChange(null,{type:'WorkspacesUpdated',workspaces:this.offeredProjects,timestampMs:nowMs,globalRevision:this.store.nextGlobalRevision()},nowMs));
      }
      const runId = `run_${crypto.randomBytes(6).toString('hex')}`;
      const firstStage = preset.stages[0] ?? null;
      const globalRevision = this.store.nextGlobalRevision();

      const run: BoardRun = {
        runId,
        projectId: project.projectId,
        workspaceCwd: project.workspaceCwd,
        title: req.title.trim(),
        presetId: preset.presetId,
        currentStageId: firstStage?.id ?? null,
        stageEpoch: 1,
        stageStartedSeq: 1,
        status: 'running',
        originSurface:
          req.originSurface ??
          (caller?.client ? `mcp:${caller.client}` : 'hub_sheet'),
        parentRunId: req.parentRunId ?? null,
        nextSeq: 2,
        autonomousWakesSinceUser: 0,
        maxAutonomousTurns: preset.maxAutonomousTurns,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      const candidateRoles = collectPresetRoleIds(preset);
      if (preset.mode === 'swarm' && preset.includeAllEnabledRoles) {
        for (const profile of this.store.listRoleProfiles(false)) {
          if (!candidateRoles.includes(profile.roleId)) {
            candidateRoles.push(profile.roleId);
          }
        }
      }
      if (req.bindCallerAs && !candidateRoles.includes(req.bindCallerAs)) {
        candidateRoles.unshift(req.bindCallerAs);
      }

      const enrolledMembers: BoardRunMember[] = [];
      for (const roleId of candidateRoles) {
        const profile = this.store.getRoleProfile(roleId);
        const override = req.rolesOverride?.[roleId];
        const isEnabled =
          override?.enabled !== undefined
            ? override.enabled
            : (profile?.enabled ?? true);

        if (!isEnabled) {
          continue;
        }

        const effectiveClient: ClientKind =
          override?.client ?? profile?.client ?? 'claude';
        const effectiveModel: string | null =
          override && 'model' in override
            ? (override.model ?? null)
            : (profile?.model ?? null);

        const isBoundCaller =
          Boolean(req.bindCallerAs) &&
          req.bindCallerAs === roleId &&
          Boolean(caller?.participantKey);

        const member: BoardRunMember = {
          runId,
          roleId,
          participantKey: isBoundCaller ? caller!.participantKey : null,
          effectiveClient,
          effectiveModel,
          workspaceCwd: project.workspaceCwd,
          materialization: isBoundCaller ? 'bound' : 'standby',
          lastPulledSeq: isBoundCaller ? 1 : 0,
          pointPulledSeqs: [],
          doorbellSeq: isBoundCaller ? 1 : 0,
          spawnRequestId: null,
          tokensTotal: 0,
          costMicrosUsd: 0,
          statusReason: null,
          sessionState: isBoundCaller ? 'working' : 'offline',
          currentActivity: isBoundCaller ? '已绑定需求规格 #1' : null,
          contextUsagePct: isBoundCaller ? 12 : 0,
          updatedAtMs: nowMs,
        };
        enrolledMembers.push(member);
      }

      const resolvedPreset: WorkflowPreset =
        preset.mode === 'swarm' && enrolledMembers.length > 0 && preset.stages.length > 0
          ? {
              ...preset,
              coordinatorRoleId:
                resolveSwarmCoordinatorRoleId(preset, enrolledMembers) ??
                preset.coordinatorRoleId,
              stages: preset.stages.map((stage, idx) =>
                idx === 0
                  ? { ...stage, roleIds: enrolledMembers.map((m) => m.roleId) }
                  : stage,
              ),
            }
          : preset;

      this.store.insertRun(run, resolvedPreset);
      for (const member of enrolledMembers) {
        this.store.insertMember(member);
      }

      const specAuthorRole =
        req.bindCallerAs ??
        (caller?.roleId && caller.roleId !== 'user' ? caller.roleId : 'user');
      const specAuthorKey = caller?.participantKey ?? 'user';

      const specStored: StoredBoardPost = {
        runId,
        seq: 1,
        globalRevision,
        stageEpoch: 1,
        rootSeq: 1,
        replyToSeq: null,
        supersedesSeq: null,
        supersededBySeq: null,
        authorRole: specAuthorRole,
        authorKey: specAuthorKey,
        body: req.requirement.trim(),
        mentions: ['at-all'],
        kind: 'spec',
        statusTag: null,
        decision: null,
        attachments: req.attachments ?? [],
        status: 'active',
        priorStatus: null,
        retractedAtMs: null,
        expiresAtMs: null,
        expireAfterStageId: null,
        expireAfterStageEpoch: null,
        callId: req.callId ?? null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.store.insertPost(specStored);
      run.unread = specAuthorRole !== 'user';
      run.pinned = false;

      const analysis = analyzeSupersedeChains([specStored]);
      const specPost = enrichPostForView(specStored, enrolledMembers, analysis);

      if (firstStage) {
        const enrolledSet = new Set(enrolledMembers.map((m) => m.roleId));
        if (resolvedPreset.mode === 'swarm') {
          const coordinator = resolveSwarmCoordinatorRoleId(resolvedPreset, enrolledMembers);
          const targets =
            coordinator && enrolledSet.has(coordinator) && coordinator !== req.bindCallerAs
              ? [coordinator]
              : [];
          startupRecords = this.queueDoorbells(run, targets, 1, false);
        } else {
          const targets = firstStage.roleIds.filter(
            (r) => enrolledSet.has(r) && r !== req.bindCallerAs,
          );
          startupRecords = this.queueDoorbells(run, targets, 1, false);
        }
      }

      committedEvents.push(
        this.store.appendChange(
          runId,
          {
            type: 'RunCreated',
            globalRevision,
            timestampMs: nowMs,
            run,
            members: enrolledMembers,
            specPost,
          },
          nowMs,
        ),
      );

      const response: BoardStartRunResponse = {
        ok: true,
        run,
        specPost,
        members: enrolledMembers,
        preset: resolvedPreset,
      };

      if (req.callId) {
        this.store.saveIdempotentResponse({
          callId: req.callId,
          principal,
          toolName: 'board_start_run',
          runId,
          paramsHash,
          response,
          nowMs,
        });
      }

      return { response };
    });

    if (!isReplay) {
      for (const ev of committedEvents) {
        this.emit(ev);
      }

      if (startupRecords.length > 0) {
        this.dispatchDoorbells(
          txResult.response.run.runId,
          startupRecords,
          {
            fromPostSeq: 1,
            fromRoleId: txResult.response.specPost.authorRole,
            countTowardAutonomousBudget: false,
            emitFlights: true,
            badge: '启动',
          },
        );
      }

      txResult.response.members = this.store
        .listMembers(txResult.response.run.runId)
        .map(stripStoredMemberMeta);
    }

    return txResult.response;
  }

  /* ------------------------------------------------------------------------ */
  /* 3. board_list_runs                                                       */
  /* ------------------------------------------------------------------------ */

  listRuns(
    req: BoardListRunsRequest = {},
    caller?: CallerContext,
  ): BoardListRunsResponse {
    const projectFilter = req.project
      ? canonicalizeProject(req.project, this.offeredProjects).projectId
      : undefined;

    const runs = this.store.listRuns({
      projectId: projectFilter,
      status: req.status,
      participantKey: req.onlyMine ? caller?.participantKey : undefined,
      limit: req.limit,
    });

    const nowMs = this.now();
    const summaries = runs.map((run) => this.summarizeRun(run, nowMs).card);
    return {
      runs: summaries,
      total: summaries.length,
    };
  }

  /* ------------------------------------------------------------------------ */
  /* 4. board_read                                                            */
  /* ------------------------------------------------------------------------ */

  read(req: BoardReadRequest = {}, caller?: CallerContext): BoardReadResponse {
    const runId = this.resolveRunId(req.runId, caller);
    const nowMs = this.now();
    const committedEvents: BoardDeltaEvent[] = [];

    const response = this.store.withWriteTransaction(() => {
      const run = this.requireRun(runId);
      const preset = this.requirePreset(run.runId);
      const members = this.store.listMembers(runId);
      const rawPosts = this.store.listPosts(runId);

      const { posts } = evaluateLazyExpiry(
        this.store,
        run,
        rawPosts,
        nowMs,
        true,
        committedEvents,
      );
      const analysis = analyzeSupersedeChains(posts);

      const resolvedRole = this.resolveCallerRoleId(
        req.asRoleId,
        caller,
        members,
      );
      const member =
        resolvedRole !== 'user'
          ? (members.find((m) => m.roleId === resolvedRole) ?? null)
          : null;

      const prevLastPulledSeq = member?.lastPulledSeq ?? 0;
      const pointPulledSeqs = member?.pointPulledSeqs ?? [];
      const matched: Array<{ post: StoredBoardPost; ancestor: number | null }> = [];
      const tombstones: BoardReadTombstone[] = [];
      let returnedPullAckToken: string | undefined;

      const pending = member ? this.pendingBatch(member, posts, analysis) : [];
      const requested = req.seqs?.length ? new Set(req.seqs) : null;
      const since = req.since ?? prevLastPulledSeq;
      const limit = req.limit && req.limit > 0 ? Math.floor(req.limit) : Infinity;
      const covered: number[] = [];
      for (const post of posts) {
        const include = requested ? requested.has(post.seq)
          : post.seq > since || (req.since === undefined && pending.includes(post.seq));
        if (!include) continue;
        if (!requested && matched.length >= limit) break;
        covered.push(post.seq);
        if (!analysis.isLiveLeaf(post)) {
          tombstones.push(formatTombstone(post, analysis));
          continue;
        }
        const ancestor = analysis.findPulledAncestorSeq(post, prevLastPulledSeq, pointPulledSeqs);
        matched.push({ post, ancestor });
      }

      let updatedMember: StoredBoardMember | null = null;
      if (member) {
        const merged = mergePointPulledSeqs(prevLastPulledSeq, pointPulledSeqs, covered);
        if (member.pendingPullAckToken && pending.length > 0 && pending.every(seq => covered.includes(seq))) {
          returnedPullAckToken = member.pendingPullAckToken;
        }
        if (merged.lastPulledSeq !== prevLastPulledSeq || merged.pointPulledSeqs.length !== pointPulledSeqs.length) {
          const globalRevision = this.store.nextGlobalRevision();
          updatedMember = this.store.updateMember(runId, member.roleId, {
            lastPulledSeq: merged.lastPulledSeq,
            pointPulledSeqs: merged.pointPulledSeqs,
            updatedAtMs: nowMs,
          });
          committedEvents.push(this.store.appendChange(runId, {
            type: 'MemberPulled', globalRevision, timestampMs: nowMs, runId,
            roleId: member.roleId, prevLastPulledSeq, lastPulledSeq: merged.lastPulledSeq,
            sweptSeqs: merged.sweptSeqs,
          }, nowMs));
          if (merged.pointPulledSeqs.length || pointPulledSeqs.length) {
            committedEvents.push(this.store.appendChange(runId, {
              type: 'MemberUpdated', globalRevision, timestampMs: nowMs, runId,
              member: stripStoredMemberMeta(updatedMember),
            }, nowMs));
          }
        }
      }

      const finalMembers = updatedMember
        ? members.map((m) => (m.roleId === updatedMember!.roleId ? updatedMember! : m))
        : members;
      const latestSeq = posts.length > 0 ? posts[posts.length - 1].seq : 0;
      const joinBarrierState = computeJoinBarrierState(
        run,
        preset,
        posts,
        finalMembers,
        analysis,
      );
      const activeDecisions = this.collectActiveDecisions(
        run,
        posts,
        finalMembers,
        analysis,
      );
      const finalPosts = matched.map(({ post, ancestor }) =>
        enrichPostForView(post, finalMembers, analysis, ancestor),
      );
      const finalLastPulledSeq = updatedMember?.lastPulledSeq ?? prevLastPulledSeq;

      return {
        ok: true as const,
        runId,
        runStatus: run.status,
        currentStageId: run.currentStageId,
        stageEpoch: run.stageEpoch,
        roleId: resolvedRole,
        prevLastPulledSeq,
        lastPulledSeq: finalLastPulledSeq,
        latestSeq,
        ...(returnedPullAckToken ? { pullAckToken: returnedPullAckToken } : {}),
        posts: finalPosts,
        tombstones,
        joinBarrierState,
        activeDecisions,
      };
    });

    for (const ev of committedEvents) {
      this.emit(ev);
    }

    return response;
  }

  /* ------------------------------------------------------------------------ */
  /* 5. board_post                                                            */
  /* ------------------------------------------------------------------------ */

  post(req: BoardPostRequest, caller?: CallerContext): BoardPostResponse {
    if (typeof req.text !== 'string' || !req.text.trim()) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'text is required');
    }

    if ((req.statusTag === 'done' || req.statusTag === 'approved') && !req.callId?.trim()) {
      throw new BoardEngineError('CALL_ID_REQUIRED', 'Completing a stage requires a stable callId');
    }
    const principal = resolvePrincipal(caller, req.asRoleId);
    const runId = this.resolveMutationRun(req, caller, principal, 'board_post');
    const nowMs = this.now();
    const paramsHash = hashCallParams({
      runId,
      attachments: req.attachments ?? [],
      text: req.text.trim(),
      kind: req.kind ?? 'deliverable',
      statusTag: req.statusTag ?? null,
      mentions: req.mentions ?? null,
      replyTo: req.replyTo ?? null,
      supersedes: req.supersedes ?? null,
      ttlMs: req.ttlMs ?? null,
      expireAfterCurrentStage: req.expireAfterCurrentStage ?? false,
      expectedStageEpoch: req.expectedStageEpoch ?? null,
      pullAckToken: req.pullAckToken ?? null,
      swarmPlan: req.swarmPlan ?? null,
      asRoleId: req.asRoleId ?? null,
    });

    const committedEvents: BoardDeltaEvent[] = [];
    let doorbellDispatch: {
      records: OutboxRecord[];
      seq: number;
      authorRole: string;
      badge?: string;
    } | null = null;
    let isReplay = false;

    const response = this.store.withWriteTransaction((): BoardPostResponse => {
      let run = this.requireRun(runId);
      const members = this.store.listMembers(runId);
      const authorRole = this.resolveCallerRoleId(req.asRoleId, caller, members);

      // STEP 1: Check board_call_idempotency FIRST (same principal + params replays; mismatch -> IDEMPOTENCY_CONFLICT)
      if (req.callId) {
        const lookup = this.store.lookupIdempotentResponse<BoardPostResponse>(
          req.callId,
          principal,
          'board_post',
          paramsHash,
        );
        if (lookup.status === 'conflict') {
          return {
            posted: false,
            code: 'IDEMPOTENCY_CONFLICT',
            message: lookup.message,
            callId: req.callId,
          };
        }
        if (lookup.status === 'hit') {
          isReplay = true;
          return {
            ...lookup.response,
            idempotentReplay: true,
          } as BoardPostResponse;
        }
      }

      if (run.status === 'archived') throw new BoardEngineError('INVALID_ARGUMENT', 'Cannot post to an archived run');
      const preset = this.requirePreset(run.runId);
      const allRoles = this.store.listRoleProfiles(true);
      const rawPosts = this.store.listPosts(runId);

      const { posts } = evaluateLazyExpiry(
        this.store,
        run,
        rawPosts,
        nowMs,
        true,
        committedEvents,
      );
      const analysis = analyzeSupersedeChains(posts);

      const member =
        authorRole !== 'user'
          ? (members.find((m) => m.roleId === authorRole) ?? null)
          : null;
      const authorKey =
        caller?.participantKey ??
        (member?.participantKey ??
          (authorRole === 'user'
            ? 'user'
            : `${member?.effectiveClient ?? 'system'}:${authorRole}`));

      const mentions = extractMentions(req.text, req.mentions);

      // STEP 2: Disabled Role Guard
      const disabledRoleIds = findDisabledMentionedRoles(
        mentions,
        allRoles,
        members,
      );
      if (disabledRoleIds.length > 0) {
        return {
          posted: false,
          code: 'ROLE_DISABLED_IN_WORKFLOW',
          message: `Cannot mention disabled or unenrolled role(s) in this workflow: ${disabledRoleIds.map((r) => `@${r}`).join(', ')}`,
          runId,
          disabledRoleIds,
        };
      }

      // Every workflow mutation fences requests generated during earlier visits to this stage.
      if (req.statusTag) {
        if (req.expectedStageEpoch === undefined) throw new BoardEngineError('INVALID_ARGUMENT', 'expectedStageEpoch is required for status changes');
        if (req.expectedStageEpoch !== run.stageEpoch) {
          return { posted: false, code: 'STALE_STAGE', message: 'The workflow stage has changed',
            runId, expectedStageEpoch: req.expectedStageEpoch, currentStageEpoch: run.stageEpoch, currentStageId: run.currentStageId };
        }
        const stage = preset.stages.find(s => s.id === run.currentStageId);
        const allowedInStage = preset.mode === 'swarm' ? Boolean(member) : Boolean(stage?.roleIds.includes(authorRole));
        if (run.status !== 'running' || !member || !allowedInStage) {
          throw new BoardEngineError('INVALID_ARGUMENT', 'Status change requires an active role in the running stage');
        }
      }
      if ((req.statusTag === 'done' || req.statusTag === 'approved') && member) {
        const pending = this.pendingBatch(member, posts, analysis);
        const unconfirmed = req.pullAckToken !== member.pendingPullAckToken ? pending : [];
        const swarmCoordinatorId = resolveSwarmCoordinatorRoleId(preset, members);
        const unread = collectUnreadRelevantPosts(posts, members, member, analysis, swarmCoordinatorId);
        if (unconfirmed.length || unread.length) {
          const batch = [...new Set([...unconfirmed, ...unread.map(p => p.seq)])].sort((a,b) => a-b);
          const token = unread.length || !member.pendingPullAckToken ? mintPullAckToken() : member.pendingPullAckToken;
          const merged = mergePointPulledSeqs(member.lastPulledSeq, member.pointPulledSeqs, batch);
          const updated = this.store.updateMember(runId, authorRole, {
            lastPulledSeq: merged.lastPulledSeq, pointPulledSeqs: merged.pointPulledSeqs,
            pendingPullAckToken: token, pendingPullAckSeqs: batch, updatedAtMs: nowMs,
          });
          const readers = this.store.listMembers(runId);
          const rejection: UnreadBoardUpdatesResult = {
            posted: false, code: 'UNREAD_BOARD_UPDATES', runId,
            message: 'Review the enclosed updates, then retry with the returned token and a new callId.',
            lastPulledSeq: merged.lastPulledSeq, pullAckToken: token,
            unreadPosts: batch.map(seq => {
              const p = analysis.bySeq.get(seq)!;
              const ancestor = analysis.findPulledAncestorSeq(p, member.lastPulledSeq, member.pointPulledSeqs);
              return enrichPostForView(p, readers, analysis, ancestor);
            }),
          };
          this.store.saveIdempotentResponse({ callId: req.callId!, principal, toolName: 'board_post', runId,
            paramsHash, response: rejection, nowMs });
          if (unread.length) {
            const globalRevision = this.store.nextGlobalRevision();
            committedEvents.push(this.store.appendChange(runId, {
              type:'MemberPulled', globalRevision, timestampMs:nowMs, runId, roleId:authorRole,
              prevLastPulledSeq:member.lastPulledSeq, lastPulledSeq:merged.lastPulledSeq, sweptSeqs:merged.sweptSeqs,
            },nowMs));
            committedEvents.push(this.store.appendChange(runId, {
              type:'MemberUpdated', globalRevision, timestampMs:nowMs, runId, member:stripStoredMemberMeta(updated),
            },nowMs));
          }
          return rejection;
        }

        // Valid pullAckToken presented and no new unread posts -> clear gate!
        if (member.pendingPullAckToken) {
          this.store.updateMember(runId, member.roleId, {
            pendingPullAckToken: null,
            pendingPullAckSeqs: [],
            updatedAtMs: nowMs,
          });
        }
      }

      // STEP 5: Conditional Supersede (explicit or auto-supersede status post in same stage & epoch)
      const kind = req.kind ?? 'deliverable';
      let supersedesSeq: number | null = null;
      let rootSeq: number | null = null;

      if (req.supersedes !== undefined) {
        const target = this.store.getPost(runId, req.supersedes);
        if (!target) {
          throw new BoardEngineError(
            'POST_NOT_FOUND',
            `Cannot supersede missing post #${req.supersedes}`,
          );
        }
        if (target.kind === 'spec' || target.kind === 'decision') {
          throw new BoardEngineError(
            'INVALID_ARGUMENT',
            `Post #${target.seq} (kind=${target.kind}) cannot be superseded`,
          );
        }
        supersedesSeq = target.seq;
        rootSeq = target.rootSeq;
      } else if (kind === 'status') {
        const prevStatus = findPreviousStatusPostInStage(
          posts,
          authorRole,
          run.stageStartedSeq,
          run.stageEpoch,
        );
        if (prevStatus) {
          supersedesSeq = prevStatus.seq;
          rootSeq = prevStatus.rootSeq;
        }
      }

      const seq = run.nextSeq;
      const globalRevision = this.store.nextGlobalRevision();

      // Conditional supersede update prevents concurrent chain branching!
      if (supersedesSeq !== null) {
        const ok = this.store.markPostSupersededConditionally({
          runId,
          targetSeq: supersedesSeq,
          supersededBySeq: seq,
          globalRevision,
          nowMs,
        });
        if (!ok) {
          throw new BoardEngineError(
            'INVALID_ARGUMENT',
            `Post #${supersedesSeq} can no longer be superseded (already superseded, retracted, or expired)`,
          );
        }
      }

      const previouslyUnread = run.unread;
      const swarmCoordinator = resolveSwarmCoordinatorRoleId(preset, members);
      const nextSwarmPlan =
        preset.mode === 'swarm' &&
        req.swarmPlan &&
        (authorRole === swarmCoordinator || authorRole === 'user' || authorRole === 'system')
          ? normalizeSwarmPlanInput(
              req.swarmPlan,
              new Set(members.map((m) => m.roleId)),
              seq,
              nowMs,
            )
          : null;
      run = this.store.updateRun(runId, {
        nextSeq: seq + 1, unread: authorRole !== 'user',
        ...(authorRole === 'user' ? { autonomousWakesSinceUser: 0 } : {}),
        ...(nextSwarmPlan ? { swarmPlan: nextSwarmPlan } : {}),
        updatedAtMs: nowMs,
      });

      const expiresAtMs =
        req.ttlMs && req.ttlMs > 0 ? nowMs + req.ttlMs : null;
      const expireAfterStageId = req.expireAfterCurrentStage
        ? run.currentStageId
        : null;
      const expireAfterStageEpoch = req.expireAfterCurrentStage
        ? run.stageEpoch
        : null;

      const storedPost: StoredBoardPost = {
        runId,
        seq,
        globalRevision,
        stageEpoch: run.stageEpoch,
        rootSeq: rootSeq ?? seq,
        replyToSeq: req.replyTo ?? null,
        supersedesSeq,
        supersededBySeq: null,
        authorRole,
        authorKey,
        body: req.text.trim(),
        mentions,
        kind,
        statusTag: req.statusTag ?? null,
        decision: null,
        attachments: req.attachments ?? [],
        status: 'active',
        priorStatus: null,
        retractedAtMs: null,
        expiresAtMs,
        expireAfterStageId,
        expireAfterStageEpoch,
        callId: req.callId ?? null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.store.insertPost(storedPost);

      if (member) {
        const nextActivity =
          req.statusTag === 'done' || req.statusTag === 'approved'
            ? `已交付 #${seq}`
            : kind === 'status'
              ? req.text.trim().slice(0, 60)
              : member.currentActivity;
        const nextSessionState: SessionRunState =
          req.statusTag === 'done' || req.statusTag === 'approved'
            ? 'idle'
            : (member.sessionState ?? 'working');
        const updatedMember = this.store.updateMember(runId, member.roleId, {
          currentActivity: nextActivity,
          sessionState: nextSessionState,
          updatedAtMs: nowMs,
        });
        committedEvents.push(
          this.store.appendChange(
            runId,
            {
              type: 'MemberUpdated',
              globalRevision,
              timestampMs: nowMs,
              runId,
              member: stripStoredMemberMeta(updatedMember),
            },
            nowMs,
          ),
        );
      }

      const allPostsAfter = this.store.listPosts(runId);
      const refreshedMembers = this.store.listMembers(runId);
      const analysisAfter = analyzeSupersedeChains(allPostsAfter);
      const createdPost = enrichPostForView(
        analysisAfter.bySeq.get(seq)!,
        refreshedMembers,
        analysisAfter,
      );

      committedEvents.push(
        this.store.appendChange(
          runId,
          {
            type: 'PostCreated',
            globalRevision,
            timestampMs: nowMs,
            runId,
            post: createdPost,
          },
          nowMs,
        ),
      );

      if (supersedesSeq !== null) {
        committedEvents.push(
          this.store.appendChange(
            runId,
            {
              type: 'PostSuperseded',
              globalRevision,
              timestampMs: nowMs,
              runId,
              supersededSeq: supersedesSeq,
              supersedingPost: createdPost,
            },
            nowMs,
          ),
        );
      }

      // STEP 6: Workflow Transitions (Join Barrier, Stage Advance, [changes-requested] rollback + stage_epoch++)
      let stageAdvanced: BoardPostSuccessResponse['stageAdvanced'] = undefined;
      let joinBarrierState: JoinBarrierState | null = computeJoinBarrierState(
        run,
        preset,
        allPostsAfter,
        refreshedMembers,
        analysisAfter,
      );

      if (req.statusTag === 'changes-requested') {
        const reentryStage = findReentryStage(run, preset, mentions);
        if (reentryStage && reentryStage.id !== run.currentStageId) {
          const fromStageId = run.currentStageId;
          const nextEpoch = run.stageEpoch + 1;
          run = this.store.updateRun(runId, {
            currentStageId: reentryStage.id,
            stageEpoch: nextEpoch,
            stageStartedSeq: seq, // transitionPostSeq (NOT next_seq!)
            status: 'running',
            updatedAtMs: nowMs,
          });
          stageAdvanced = {
            fromStageId,
            toStageId: reentryStage.id,
            stageEpoch: nextEpoch,
            runStatus: run.status,
          };
          committedEvents.push(
            this.store.appendChange(
              runId,
              {
                type: 'StageAdvanced',
                globalRevision,
                timestampMs: nowMs,
                runId,
                fromStageId,
                toStageId: reentryStage.id,
                stageEpoch: nextEpoch,
                stageStartedSeq: seq,
                runStatus: run.status,
              },
              nowMs,
            ),
          );
          joinBarrierState = computeJoinBarrierState(
            run,
            preset,
            allPostsAfter,
            refreshedMembers,
            analysisAfter,
          );
          if (joinBarrierState) {
            committedEvents.push(
              this.store.appendChange(
                runId,
                {
                  type: 'JoinBarrierUpdated',
                  globalRevision,
                  timestampMs: nowMs,
                  runId,
                  joinBarrier: joinBarrierState,
                },
                nowMs,
              ),
            );
          }
        }
      } else if (joinBarrierState) {
        if (req.statusTag === 'done' || req.statusTag === 'approved') {
          committedEvents.push(
            this.store.appendChange(
              runId,
              {
                type: 'JoinBarrierUpdated',
                globalRevision,
                timestampMs: nowMs,
                runId,
                joinBarrier: joinBarrierState,
              },
              nowMs,
            ),
          );
        }

        if (run.status === 'running' && (req.statusTag === 'done' || req.statusTag === 'approved') && joinBarrierState.isUnlocked) {
          if (joinBarrierState.handoff === 'auto_on_done') {
            const fromStageId = run.currentStageId;
            const nextEpoch = run.stageEpoch + 1;
            if (joinBarrierState.nextStageId !== null) {
              run = this.store.updateRun(runId, {
                currentStageId: joinBarrierState.nextStageId,
                stageEpoch: nextEpoch,
                stageStartedSeq: seq, // transitionPostSeq (NOT next_seq!)
                updatedAtMs: nowMs,
              });
              stageAdvanced = {
                fromStageId,
                toStageId: joinBarrierState.nextStageId,
                stageEpoch: nextEpoch,
                runStatus: run.status,
              };
            } else {
              run = this.store.updateRun(runId, {
                currentStageId: null,
                stageEpoch: nextEpoch,
                stageStartedSeq: seq,
                status: 'completed',
                updatedAtMs: nowMs,
              });
              stageAdvanced = {
                fromStageId,
                toStageId: null,
                stageEpoch: nextEpoch,
                runStatus: 'completed',
              };
            }

            committedEvents.push(
              this.store.appendChange(
                runId,
                {
                  type: 'StageAdvanced',
                  globalRevision,
                  timestampMs: nowMs,
                  runId,
                  fromStageId: stageAdvanced.fromStageId,
                  toStageId: stageAdvanced.toStageId,
                  stageEpoch: nextEpoch,
                  stageStartedSeq: run.stageStartedSeq,
                  runStatus: run.status,
                },
                nowMs,
              ),
            );

            joinBarrierState = computeJoinBarrierState(
              run,
              preset,
              allPostsAfter,
              refreshedMembers,
              analysisAfter,
            );
          } else if (joinBarrierState.handoff === 'user_gate') {
            const gateSeq = run.nextSeq;
            const gateRev = this.store.nextGlobalRevision();
            const gateDecisionId = formatDecisionId(runId, gateSeq);
            const isFinalStage = joinBarrierState.nextStageId === null;
            const gateSpec: BoardDecisionSpec = {
              decisionId: gateDecisionId,
              question: preset.mode === 'swarm'
                ? `主导人 @${swarmCoordinator ?? authorRole} 已完成本轮智能编排与汇总，是否批准交付并关闭本需求？`
                : isFinalStage
                  ? `阶段「${joinBarrierState.stageTitle}」已全部完成，是否批准交付并关闭本需求？`
                  : `阶段「${joinBarrierState.stageTitle}」已全部完成，是否放行进入下一阶段？`,
              whyAsking: `该阶段配置为人工门禁（user_gate），需由你在 HUD 或白板确认放行。`,
              options: isFinalStage
                ? [
                    {
                      id: 'approve-complete',
                      label: '批准交付并完成需求',
                      description: '将需求标记为已完成并归档至「今日已交付」',
                      recommended: true,
                    },
                    {
                      id: 'request-rework',
                      label: '退回继续修改',
                      description: '保持需求运行并在群聊补充修改意见',
                    },
                  ]
                : [
                    {
                      id: 'approve-next',
                      label: '放行进入下一阶段',
                      description: '唤醒下一阶段角色继续推进',
                      recommended: true,
                    },
                    {
                      id: 'request-rework',
                      label: '暂不放行，退回修改',
                      description: '留在当前阶段继续调整',
                    },
                  ],
              freeformAllowed: true,
              category: 'user_gate',
            };

            run = this.store.updateRun(runId, {
              nextSeq: gateSeq + 1,
              unread: true,
              status: 'waiting_decision',
              updatedAtMs: nowMs,
            });

            const gateStored: StoredBoardPost = {
              runId,
              seq: gateSeq,
              globalRevision: gateRev,
              stageEpoch: run.stageEpoch,
              rootSeq: gateSeq,
              replyToSeq: seq,
              supersedesSeq: null,
              supersededBySeq: null,
              authorRole,
              authorKey,
              body: gateSpec.question,
              mentions: ['@user'],
              kind: 'decision',
              statusTag: null,
              decision: gateSpec,
              attachments: [],
              status: 'active',
              priorStatus: null,
              retractedAtMs: null,
              expiresAtMs: null,
              expireAfterStageId: null,
              expireAfterStageEpoch: null,
              callId: null,
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
            };
            this.store.insertPost(gateStored);

            const gatePosts = this.store.listPosts(runId);
            const gateAnalysis = analyzeSupersedeChains(gatePosts);
            const gatePost = enrichPostForView(
              gateStored,
              refreshedMembers,
              gateAnalysis,
            );
            const gateDecision: ActiveDecision = {
              decisionId: gateDecisionId,
              runId,
              runTitle: run.title,
              projectId: run.projectId,
              seq: gateSeq,
              authorRole,
              authorClient: member?.effectiveClient,
              spec: gateSpec,
              createdAtMs: nowMs,
            };
            committedEvents.push(
              this.store.appendChange(
                runId,
                {
                  type: 'PostCreated',
                  globalRevision: gateRev,
                  timestampMs: nowMs,
                  runId,
                  post: gatePost,
                },
                nowMs,
              ),
            );
            committedEvents.push(
              this.store.appendChange(
                runId,
                {
                  type: 'DecisionRequested',
                  globalRevision: gateRev,
                  timestampMs: nowMs,
                  runId,
                  decision: gateDecision,
                  post: gatePost,
                },
                nowMs,
              ),
            );
          }
        }
      }

      if (previouslyUnread !== run.unread || nextSwarmPlan !== null) {
        committedEvents.push(this.store.appendChange(runId, { type: 'RunUpdated', runId, run,
          globalRevision: this.store.getGlobalRevision(), timestampMs: nowMs }, nowMs));
      }
      const doorbellTargets = this.computeDoorbellTargetsAfterPost({
        run,
        preset,
        members: refreshedMembers,
        authorRole,
        mentions,
        stageAdvanced,
      });

      if (doorbellTargets.length > 0 && run.status === 'running') {
        doorbellDispatch = {
          records: this.queueDoorbells(run, doorbellTargets, seq, authorRole !== 'user'),
          seq,
          authorRole,
          badge:
            req.statusTag === 'done'
              ? 'done'
              : req.statusTag === 'approved'
                ? 'approved'
                : req.statusTag === 'changes-requested'
                  ? 'rework'
                  : undefined,
        };
      }

      const success: BoardPostSuccessResponse = {
        posted: true,
        runId,
        post: createdPost,
        ...(stageAdvanced ? { stageAdvanced } : {}),
        joinBarrierState,
        doorbellTargets,
      };

      if (req.callId) {
        this.store.saveIdempotentResponse({
          callId: req.callId,
          principal,
          toolName: 'board_post',
          runId,
          paramsHash,
          response: success,
          nowMs,
        });
      }

      return success;
    });

    if (!isReplay) {
      for (const ev of committedEvents) {
        this.emit(ev);
      }

      if (doorbellDispatch !== null) {
        const dispatch = doorbellDispatch as {
          records: OutboxRecord[];
          seq: number;
          authorRole: string;
          badge?: string;
        };
        this.dispatchDoorbells(runId, dispatch.records, {
          fromPostSeq: dispatch.seq,
          fromRoleId: dispatch.authorRole,
          countTowardAutonomousBudget: dispatch.authorRole !== 'user',
          emitFlights: true,
          badge: dispatch.badge,
        });
      }
    }

    return response;
  }

  /* ------------------------------------------------------------------------ */
  /* 6. board_ask_user                                                        */
  /* ------------------------------------------------------------------------ */

  askUser(
    req: BoardAskUserRequest,
    caller?: CallerContext,
  ): BoardAskUserResponse {
    if (typeof req.question !== 'string' || !req.question.trim()) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'question is required');
    }
    if (!Array.isArray(req.options) || req.options.length === 0) {
      throw new BoardEngineError(
        'INVALID_ARGUMENT',
        'at least one decision option is required',
      );
    }

    const whyAsking = typeof req.whyAsking === 'string' ? req.whyAsking.trim() : '';
    const principal = resolvePrincipal(caller, req.asRoleId);
    const runId = this.resolveMutationRun(req, caller, principal, 'board_ask_user');
    const nowMs = this.now();
    const paramsHash = hashCallParams({
      runId,
      question: req.question.trim(),
      whyAsking,
      options: req.options,
      multiSelect: req.multiSelect ?? false,
      freeformAllowed: req.freeformAllowed ?? true,
      category: req.category ?? 'ambiguity',
      targetRoleIds: req.targetRoleIds,
      asRoleId: req.asRoleId ?? null,
    });

    let isReplay = false;
    const committedEvents: BoardDeltaEvent[] = [];

    const txResult = this.store.withWriteTransaction(() => {
      const run = this.requireRun(runId);
      const members = this.store.listMembers(runId);
      const authorRole = this.resolveCallerRoleId(req.asRoleId, caller, members);
      if (req.callId) {
        const lookup =
          this.store.lookupIdempotentResponse<BoardAskUserResponse>(
            req.callId,
            principal,
            'board_ask_user',
            paramsHash,
          );
        if (lookup.status === 'conflict') {
          throw new BoardEngineError('IDEMPOTENCY_CONFLICT', lookup.message, {
            callId: req.callId,
          });
        }
        if (lookup.status === 'hit') {
          isReplay = true;
          return {
            response: { ...lookup.response, idempotentReplay: true },
          };
        }
      }

      const member = members.find((m) => m.roleId === authorRole) ?? null;
      const authorKey =
        caller?.participantKey ??
        (member?.participantKey ??
          (authorRole === 'user'
            ? 'user'
            : `${member?.effectiveClient ?? 'system'}:${authorRole}`));

      const seq = run.nextSeq;
      const globalRevision = this.store.nextGlobalRevision();
      const decisionId = formatDecisionId(runId, seq);

      if (run.status === 'completed' || run.status === 'archived' || run.status === 'paused') {
        throw new BoardEngineError('INVALID_ARGUMENT', 'A decision requires an active run');
      }
      if (req.category && req.category !== 'ambiguity' && authorRole !== 'system') {
        throw new BoardEngineError('INVALID_ARGUMENT', 'Workflow decision categories are reserved for the engine');
      }
      const spec: BoardDecisionSpec = {
        decisionId,
        question: req.question.trim(),
        whyAsking,
        options: req.options,
        multiSelect: req.multiSelect ?? false,
        freeformAllowed: req.freeformAllowed ?? true,
        category: req.category ?? 'ambiguity',
        targetRoleIds: req.targetRoleIds,
      };

      const nextStatus = 'waiting_decision' as const;

      const updatedRun = this.store.updateRun(runId, {
        nextSeq: seq + 1,
        status: nextStatus,
        unread: authorRole !== 'user',
        updatedAtMs: nowMs,
      });

      const stored: StoredBoardPost = {
        runId,
        seq,
        globalRevision,
        stageEpoch: run.stageEpoch,
        rootSeq: seq,
        replyToSeq: null,
        supersedesSeq: null,
        supersededBySeq: null,
        authorRole,
        authorKey,
        body: spec.question,
        mentions: ['@user'],
        kind: 'decision',
        statusTag: null,
        decision: spec,
        attachments: [],
        status: 'active',
        priorStatus: null,
        retractedAtMs: null,
        expiresAtMs: null,
        expireAfterStageId: null,
        expireAfterStageEpoch: null,
        callId: req.callId ?? null,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      this.store.insertPost(stored);
      committedEvents.push(this.store.appendChange(runId,{type:'RunUpdated',runId,run:updatedRun,globalRevision,timestampMs:nowMs},nowMs));

      const allPosts = this.store.listPosts(runId);
      const analysis = analyzeSupersedeChains(allPosts);
      const post = enrichPostForView(stored, members, analysis);
      const decision: ActiveDecision = {
        decisionId,
        runId,
        runTitle: run.title,
        projectId: run.projectId,
        seq,
        authorRole,
        authorClient: member?.effectiveClient,
        spec,
        createdAtMs: nowMs,
      };

      committedEvents.push(
        this.store.appendChange(
          runId,
          {
            type: 'PostCreated',
            globalRevision,
            timestampMs: nowMs,
            runId,
            post,
          },
          nowMs,
        ),
      );
      committedEvents.push(
        this.store.appendChange(
          runId,
          {
            type: 'DecisionRequested',
            globalRevision,
            timestampMs: nowMs,
            runId,
            decision,
            post,
          },
          nowMs,
        ),
      );

      const response: BoardAskUserResponse = {
        ok: true,
        runId,
        decisionId,
        post,
        decision,
      };

      if (req.callId) {
        this.store.saveIdempotentResponse({
          callId: req.callId,
          principal,
          toolName: 'board_ask_user',
          runId,
          paramsHash,
          response,
          nowMs,
        });
      }

      return { response };
    });

    if (!isReplay) {
      for (const ev of committedEvents) {
        this.emit(ev);
      }
    }

    return txResult.response;
  }

  /* ------------------------------------------------------------------------ */
  /* 7. board_edit & 8. board_retract (+ undoRetract)                         */
  /* ------------------------------------------------------------------------ */

  private preparePostCustodyMutation<T>(params: {
    toolName: 'board_edit' | 'board_retract';
    runId: string;
    seq: number;
    asRoleId?: string;
    caller?: CallerContext;
    callId?: string;
    principal: string;
    paramsHash: string;
    nowMs: number;
    committedEvents: BoardDeltaEvent[];
    newMentions?: string[];
  }):
    | { status: 'hit'; response: T }
    | { status: 'pulled'; response: AlreadyPulledError }
    | { status: 'ready'; members: StoredBoardMember[]; post: StoredBoardPost } {
    const run = this.requireRun(params.runId);
    const members = this.store.listMembers(params.runId);
    const callerRole = this.resolveCallerRoleId(params.asRoleId, params.caller, members);

    if (params.callId) {
      const lookup = this.store.lookupIdempotentResponse<T>(
        params.callId,
        params.principal,
        params.toolName,
        params.paramsHash,
      );
      if (lookup.status === 'conflict') {
        throw new BoardEngineError('IDEMPOTENCY_CONFLICT', lookup.message, {
          callId: params.callId,
        });
      }
      if (lookup.status === 'hit') {
        return { status: 'hit', response: lookup.response };
      }
    }

    const rawPosts = this.store.listPosts(params.runId);
    const { posts } = evaluateLazyExpiry(
      this.store,
      run,
      rawPosts,
      params.nowMs,
      true,
      params.committedEvents,
    );
    const analysis = analyzeSupersedeChains(posts);

    const post = analysis.bySeq.get(params.seq);
    if (!post) {
      throw new BoardEngineError(
        'POST_NOT_FOUND',
        `Post #${params.seq} not found in run ${params.runId}`,
      );
    }

    if (callerRole !== post.authorRole && callerRole !== 'user') {
      throw new BoardEngineError(
        'NOT_AUTHOR',
        `Role @${callerRole} cannot modify post #${params.seq} authored by @${post.authorRole}`,
      );
    }

    if (params.newMentions) {
      const disabledRoleIds = findDisabledMentionedRoles(
        params.newMentions,
        this.store.listRoleProfiles(true),
        members,
      );
      if (disabledRoleIds.length > 0) {
        throw new BoardEngineError(
          'ROLE_DISABLED_IN_WORKFLOW',
          `Cannot mention disabled or unenrolled role(s) in this workflow: ${disabledRoleIds.map((r) => `@${r}`).join(', ')}`,
          { runId: params.runId, disabledRoleIds },
        );
      }
    }

    const custody = canEditOrRetractInPlace(post, members, analysis);
    if (params.newMentions) {
      custody.pulledByRoleIds = [
        ...new Set([
          ...custody.pulledByRoleIds,
          ...getPulledByTargetRoleIds(
            { ...post, mentions: params.newMentions },
            members,
          ),
        ]),
      ];
    }

    if (custody.pulledByRoleIds.length > 0) {
      return {
        status: 'pulled',
        response: {
          ok: false,
          code: 'ALREADY_PULLED',
          message: `Post #${params.seq} was already pulled by ${custody.pulledByRoleIds.map((r) => `@${r}`).join(', ')}. Use board_post(..., supersedes: ${params.seq}) instead.`,
          runId: params.runId,
          seq: params.seq,
          pulledByRoleIds: custody.pulledByRoleIds,
          suggestedAction: 'supersede',
        },
      };
    }

    if (!custody.allowed) {
      const verb = params.toolName === 'board_edit' ? 'edited' : 'retracted';
      throw new BoardEngineError(
        'INVALID_ARGUMENT',
        `Post #${params.seq} cannot be ${verb} in place (status=${post.status}, kind=${post.kind})`,
      );
    }

    return { status: 'ready', members, post };
  }

  edit(req: BoardEditRequest, caller?: CallerContext): BoardEditResponse {
    if (typeof req.text !== 'string' || !req.text.trim()) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'text is required');
    }

    const principal = resolvePrincipal(caller, req.asRoleId);
    const runId = this.resolveMutationRun(req, caller, principal, 'board_edit');
    const nowMs = this.now();
    const paramsHash = hashCallParams({
      runId,
      seq: req.seq,
      text: req.text.trim(),
      asRoleId: req.asRoleId ?? null,
    });
    const committedEvents: BoardDeltaEvent[] = [];

    const response = this.store.withWriteTransaction((): BoardEditResponse => {
      const newMentions = extractMentions(req.text);
      const prep = this.preparePostCustodyMutation<BoardEditResponse>({
        toolName: 'board_edit',
        runId,
        seq: req.seq,
        asRoleId: req.asRoleId,
        caller,
        callId: req.callId,
        principal,
        paramsHash,
        nowMs,
        committedEvents,
        newMentions,
      });
      if (prep.status !== 'ready') return prep.response;

      const globalRevision = this.store.nextGlobalRevision();
      const updatedStored = this.store.updatePost(runId, req.seq, {
        body: req.text.trim(),
        mentions: newMentions,
        status: 'edited',
        globalRevision,
        updatedAtMs: nowMs,
      });

      const postsAfter = this.store.listPosts(runId);
      const analysisAfter = analyzeSupersedeChains(postsAfter);
      const editedPost = enrichPostForView(
        updatedStored,
        prep.members,
        analysisAfter,
      );

      committedEvents.push(
        this.store.appendChange(
          runId,
          {
            type: 'PostEdited',
            globalRevision,
            timestampMs: nowMs,
            runId,
            post: editedPost,
          },
          nowMs,
        ),
      );

      const res: BoardEditResponse = {
        ok: true,
        runId,
        post: editedPost,
      };
      if (req.callId) {
        this.store.saveIdempotentResponse({
          callId: req.callId,
          principal,
          toolName: 'board_edit',
          runId,
          paramsHash,
          response: res,
          nowMs,
        });
      }
      return res;
    });

    for (const ev of committedEvents) {
      this.emit(ev);
    }

    return response;
  }

  retract(
    req: BoardRetractRequest,
    caller?: CallerContext,
  ): BoardRetractResponse {
    const principal = resolvePrincipal(caller, req.asRoleId);
    const runId = this.resolveMutationRun(req, caller, principal, 'board_retract');
    const nowMs = this.now();
    const paramsHash = hashCallParams({
      runId,
      seq: req.seq,
      asRoleId: req.asRoleId ?? null,
    });
    const committedEvents: BoardDeltaEvent[] = [];

    const response = this.store.withWriteTransaction(
      (): BoardRetractResponse => {
        const prep = this.preparePostCustodyMutation<BoardRetractResponse>({
          toolName: 'board_retract',
          runId,
          seq: req.seq,
          asRoleId: req.asRoleId,
          caller,
          callId: req.callId,
          principal,
          paramsHash,
          nowMs,
          committedEvents,
        });
        if (prep.status !== 'ready') return prep.response;

        const globalRevision = this.store.nextGlobalRevision();
        this.store.updatePost(runId, req.seq, {
          priorStatus: prep.post.status,
          status: 'retracted',
          retractedAtMs: nowMs,
          globalRevision,
          updatedAtMs: nowMs,
        });

        const undoDeadlineMs = nowMs + DEFAULT_UNDO_WINDOW_MS;
        committedEvents.push(
          this.store.appendChange(
            runId,
            {
              type: 'PostRetracted',
              globalRevision,
              timestampMs: nowMs,
              runId,
              seq: req.seq,
              retractedAtMs: nowMs,
              undoDeadlineMs,
            },
            nowMs,
          ),
        );

        const res: BoardRetractResponse = {
          ok: true,
          runId,
          seq: req.seq,
          retractedAtMs: nowMs,
          undoDeadlineMs,
        };
        if (req.callId) {
          this.store.saveIdempotentResponse({
            callId: req.callId,
            principal,
            toolName: 'board_retract',
            runId,
            paramsHash,
            response: res,
            nowMs,
          });
        }
        return res;
      },
    );

    for (const ev of committedEvents) {
      this.emit(ev);
    }

    return response;
  }

  undoRetract(req: BoardUndoRetractRequest): BoardUndoRetractResponse {
    const nowMs = this.now();
    const committedEvents: BoardDeltaEvent[] = [];

    const response = this.store.withWriteTransaction(
      (): BoardUndoRetractResponse => {
        const run = this.requireRun(req.runId);
        const members = this.store.listMembers(req.runId);
        const post = this.store.getPost(req.runId, req.seq);

        if (!post || post.status !== 'retracted') {
          return {
            ok: false,
            code: 'POST_NOT_FOUND',
            message: `Retracted post #${req.seq} not found`,
          };
        }

        if (
          post.retractedAtMs === null ||
          nowMs - post.retractedAtMs > DEFAULT_UNDO_WINDOW_MS
        ) {
          return {
            ok: false,
            code: 'UNDO_WINDOW_EXPIRED',
            message: `5-second undo window expired for #${req.seq}`,
          };
        }

        const isExpired =
          (post.expiresAtMs !== null && post.expiresAtMs <= nowMs) ||
          (post.expireAfterStageId !== null &&
            (run.status === 'completed' ||
              run.status === 'archived' ||
              (post.expireAfterStageEpoch !== undefined &&
                post.expireAfterStageEpoch !== null &&
                run.stageEpoch > post.expireAfterStageEpoch)));
        if (isExpired) {
          return {
            ok: false,
            code: 'UNDO_WINDOW_EXPIRED',
            message: `Post #${req.seq} has already expired and cannot be restored`,
          };
        }

        const pulledBy = getPulledByTargetRoleIds(post, members);
        if (pulledBy.length > 0) {
          return {
            ok: false,
            code: 'ALREADY_PULLED',
            message: `Target role(s) already pulled past #${req.seq}`,
          };
        }

        const globalRevision = this.store.nextGlobalRevision();
        const restored = this.store.updatePost(req.runId, req.seq, {
          status: post.priorStatus ?? 'active',
          priorStatus: null,
          retractedAtMs: null,
          globalRevision,
          updatedAtMs: nowMs,
        });

        const allPosts = this.store.listPosts(req.runId);
        const analysis = analyzeSupersedeChains(allPosts);
        const restoredPost = enrichPostForView(restored, members, analysis);

        committedEvents.push(
          this.store.appendChange(
            req.runId,
            {
              type: 'PostEdited',
              globalRevision,
              timestampMs: nowMs,
              runId: req.runId,
              post: restoredPost,
            },
            nowMs,
          ),
        );

        return {
          ok: true,
          runId: req.runId,
          post: restoredPost,
        };
      },
    );

    for (const ev of committedEvents) {
      this.emit(ev);
    }

    return response;
  }

  /* ------------------------------------------------------------------------ */
  /* Atomic Multi-Surface Decision Resolution (answerCard + Outbox)           */
  /* ------------------------------------------------------------------------ */

  answerCard(req: AnswerCardRequest): AnswerCardResponse {
    return answerDecision(this, req);
  }

  /* ------------------------------------------------------------------------ */
  /* Read Queries, Projection, Profiles & Session Observation                 */
  /* ------------------------------------------------------------------------ */

  getRunDetail(runId: string): RunDetail | null {
    const run = this.store.getRun(runId);
    if (!run) return null;
    const preset = this.requirePreset(run.runId);
    const members = this.store.listMembers(runId);
    const rawPosts = this.store.listPosts(runId);

    const { posts } = evaluateLazyExpiry(
      this.store,
      run,
      rawPosts,
      this.now(),
      false,
    );
    const analysis = analyzeSupersedeChains(posts);
    const enrichedPosts = posts.map((p) =>
      enrichPostForView(p, members, analysis),
    );
    const stages = computeStagesProgress(run, preset, posts, analysis);
    const joinBarrierState = computeJoinBarrierState(
      run,
      preset,
      posts,
      members,
      analysis,
    );
    const activeDecisions = this.collectActiveDecisions(
      run,
      posts,
      members,
      analysis,
    );

    const tokensTotal = members.reduce((sum, m) => sum + m.tokensTotal, 0);
    const costMicrosUsd = members.reduce((sum, m) => sum + m.costMicrosUsd, 0);

    return {
      run: {
        ...run,
        tokensTotal,
        costMicrosUsd,
      },
      preset,
      members: members.map(stripStoredMemberMeta),
      posts: enrichedPosts,
      stages,
      joinBarrierState,
      activeDecisions,
      globalRevision: this.store.getGlobalRevision(),
    };
  }

  getDispatcherSummary(): DispatcherSummary {
    return this.computeDispatcherData().dispatcher;
  }

  private computeDispatcherData(): {
    dispatcher: DispatcherSummary;
    runs: RunSummaryCard[];
  } {
    const nowMs = this.now();
    const allRuns = this.store.listRuns();
    const needsDecision: ActiveDecision[] = [];
    const runningAutonomously: RunSummaryCard[] = [];
    const completedToday: RunSummaryCard[] = [];
    const runs: RunSummaryCard[] = [];

    const rollupMap = new Map<string, ProjectRollup>();
    for (const proj of this.offeredProjects) {
      rollupMap.set(proj.projectId, {
        projectId: proj.projectId,
        name: proj.name,
        workspaceCwd: proj.workspaceCwd,
        activeRunCount: 0,
        waitingDecisionCount: 0,
        completedRunCount: 0,
        totalRunCount: 0,
        tokensTotal: 0,
        costMicrosUsd: 0,
      });
    }

    let totalTokens = 0;
    let totalCost = 0;
    let activeRunsCount = 0;

    for (const run of allRuns) {
      const { card: summary, activeDecisions: decisions } = this.summarizeRun(
        run,
        nowMs,
      );
      runs.push(summary);

      totalTokens += summary.tokensTotal;
      totalCost += summary.costMicrosUsd;

      let rollup = rollupMap.get(run.projectId);
      if (!rollup) {
        rollup = {
          projectId: run.projectId,
          name: run.projectId,
          workspaceCwd: run.workspaceCwd,
          activeRunCount: 0,
          waitingDecisionCount: 0,
          completedRunCount: 0,
          totalRunCount: 0,
          tokensTotal: 0,
          costMicrosUsd: 0,
        };
        rollupMap.set(run.projectId, rollup);
      }

      rollup.totalRunCount += 1;
      rollup.tokensTotal += summary.tokensTotal;
      rollup.costMicrosUsd += summary.costMicrosUsd;

      if (run.status === 'waiting_decision') {
        rollup.waitingDecisionCount += 1;
        rollup.activeRunCount += 1;
        activeRunsCount += 1;
        needsDecision.push(...decisions);
      } else if (run.status === 'running' || run.status === 'paused') {
        rollup.activeRunCount += 1;
        activeRunsCount += 1;
        runningAutonomously.push(summary);
      } else if (run.status === 'completed') {
        rollup.completedRunCount += 1;
        completedToday.push(summary);
      }
    }

    needsDecision.sort((a, b) => b.createdAtMs - a.createdAtMs);

    return {
      runs,
      dispatcher: {
        needsDecision,
        runningAutonomously,
        completedToday,
        projectRollups: Array.from(rollupMap.values()),
        totals: {
          activeRuns: activeRunsCount,
          waitingDecisions: needsDecision.length,
          completedToday: completedToday.length,
          tokensTotal: totalTokens,
          costMicrosUsd: totalCost,
        },
        updatedAtMs: nowMs,
      },
    };
  }

  getProjection(): BoardSnapshotProjection {
    return this.store.withReadTransaction(() => {
      const revision = this.store.getLatestChangeRevision();
      if (!this.projectionCache || revision !== this.projectionRevision) {
        this.projectionCache = this.buildProjection();
        this.projectionRevision = revision;
      }
      return this.projectionCache;
    });
  }

  listModels(req: ListModelsRequest = {}): ListModelsResponse {
    const providers = req.client
      ? this.providerCapabilities.filter((p) => p.client === req.client)
      : this.providerCapabilities;
    return {
      providers,
      fetchedAtMs: this.now(),
    };
  }

  updateProviderCapabilities(providers: ProviderCapability[]): void {
    const encoded = JSON.stringify(providers);
    const change = this.store.withWriteTransaction(() => {
      const prior = this.store.db.prepare("SELECT value FROM board_meta WHERE key='providers'").get();
      if (encoded === (prior?.value ?? JSON.stringify(this.initialProviders))) return;
      this.store.db.prepare("INSERT OR REPLACE INTO board_meta(key,value) VALUES('providers',?)").run(encoded);
      const timestampMs = this.now();
      return this.store.appendChange(null, { type: 'ProvidersUpdated', providers,
        timestampMs, globalRevision: this.store.nextGlobalRevision() }, timestampMs);
    });
    this.doorbell.setProviders(providers);
    if (change) this.emit(change);
  }

  retryRunMember(runId: string, roleId: string): RetryRunMemberResponse {
    const now = this.now();
    const change = this.store.withWriteTransaction(() => {
      const run = this.requireRun(runId);
      const member = this.store.getMember(runId, roleId);
      if (!member || run.status !== 'running') throw new BoardEngineError('INVALID_ARGUMENT', 'Retry requires a member of a running board');
      const runPreset = this.requirePreset(runId);
      const currentStage = runPreset.stages.find(stage => stage.id === run.currentStageId);
      if (runPreset.mode !== 'swarm' && !member.participantKey && !currentStage?.roleIds.includes(roleId)) {
        throw new BoardEngineError('INVALID_ARGUMENT', 'This role has not reached its workflow stage');
      }
      const targetSeq = run.nextSeq - 1;
      this.store.supersedePendingOutbox(runId, roleId, targetSeq, now);
      const pending = this.store.db.prepare(`SELECT event_id FROM board_doorbell_outbox
        WHERE run_id=? AND role_id=? AND target_seq=? AND status IN ('pending','leased')
        ORDER BY status LIMIT 1`).get(runId, roleId, targetSeq);
      if (pending) {
        this.store.db.prepare(`UPDATE board_doorbell_outbox SET kind='manual_retry',count_toward_autonomous_budget=0
          WHERE event_id=? AND status='pending'`).run(pending.event_id);
      } else {
        this.store.enqueueOutbox({ runId, roleId, targetSeq, kind: 'manual_retry', nowMs: now,
          countTowardAutonomousBudget: false, payloadText: formatDoorbellText({
            runId, roleId, runTitle: run.title, throughSeq: targetSeq, lastPulledSeq: member.lastPulledSeq,
          }) });
      }
      // Older hosts persisted this terminal error as unverified. Retry starts a new
      // host session from the board mirror, without treating the old session as idle.
      const legacySpawn = member.sessionState === 'unverified' &&
        member.currentActivity === 'Error: Agent returned an empty board post' && member.spawnRequestId
        ? this.store.getOutboxRecord(member.spawnRequestId) : null;
      const replaceEndedHost = legacySpawn?.status === 'delivered' && legacySpawn.kind === 'spawn'
        && legacySpawn.runId === runId && legacySpawn.roleId === roleId;
      const updated = this.store.updateMember(runId, roleId, { statusReason: null, updatedAtMs: now,
        ...(replaceEndedHost ? { materialization: 'standby' as const, participantKey: null, spawnRequestId: null,
          currentActivity: null, pendingPullAckToken: null, pendingPullAckSeqs: [] } : {}),
      });
      return this.store.appendChange(runId, { type: 'MemberUpdated', runId, member: stripStoredMemberMeta(updated),
        timestampMs: now, globalRevision: this.store.nextGlobalRevision() }, now);
    });
    this.emit(change);
    this.doorbell.recover(runId, roleId);
    return { ok: true, member: stripStoredMemberMeta(this.store.getMember(runId, roleId)!) };
  }

  recordHostedTurnFailure(runId: string, roleId: string, participantKey: string, message: string): void {
    const now = this.now();
    const events = this.store.withWriteTransaction((): BoardDeltaEvent[] => {
      const member = this.store.getMember(runId, roleId);
      if (!member || member.participantKey !== participantKey) return [];
      const run = this.requireRun(runId);
      const globalRevision = this.store.nextGlobalRevision();
      const base = { runId, globalRevision, timestampMs: now };
      const updated = this.store.updateMember(runId, roleId, {
        statusReason: message, sessionState: 'idle', currentActivity: null, updatedAtMs: now,
      });
      const changes = [this.store.appendChange(runId, { ...base, type: 'MemberUpdated', member: stripStoredMemberMeta(updated) }, now)];
      if (run.status === 'archived') return changes;
      const seq = run.nextSeq;
      const post: StoredBoardPost = {
        runId, seq, rootSeq: seq, globalRevision, stageEpoch: run.stageEpoch, authorKey: 'system', authorRole: 'system',
        kind: 'status', body: `岗位 ${roleId} 的回合失败：${message}`, mentions: ['@user'],
        replyToSeq: null, supersedesSeq: null, supersededBySeq: null, statusTag: null, decision: null,
        attachments: [], status: 'active', priorStatus: null, retractedAtMs: null, expiresAtMs: null,
        expireAfterStageId: null, expireAfterStageEpoch: null, callId: null, createdAtMs: now, updatedAtMs: now,
      };
      this.store.insertPost(post);
      const changedRun = this.store.updateRun(runId, { nextSeq: seq + 1, updatedAtMs: now, unread: true });
      changes.push(this.store.appendChange(runId, { ...base, type: 'PostCreated', post }, now));
      changes.push(this.store.appendChange(runId, { ...base, type: 'RunUpdated', run: changedRun }, now));
      return changes;
    });
    for (const event of events) this.emit(event);
  }

  createWorkflowPreset(req: CreateWorkflowPresetRequest): WorkflowPresetMutationResponse {
    return this.saveWorkflow('create', req);
  }

  updateWorkflowPreset(req: UpdateWorkflowPresetRequest): WorkflowPresetMutationResponse {
    return this.saveWorkflow('update', req);
  }

  resetWorkflowPreset(presetId: string): WorkflowPresetMutationResponse {
    const builtin = DEFAULT_WORKFLOW_PRESETS.find(preset => preset.presetId === presetId);
    if (!builtin) throw new BoardEngineError('INVALID_ARGUMENT', 'Only built-in workflow presets can be reset');
    return this.saveWorkflow('reset', builtin);
  }

  private saveWorkflow(action: 'create' | 'update' | 'reset', req: CreateWorkflowPresetRequest | UpdateWorkflowPresetRequest): WorkflowPresetMutationResponse {
    let change: BoardDeltaEvent | undefined;
    const result = this.store.withWriteTransaction((): WorkflowPresetMutationResponse => {
      const toolName = action + '_workflow_preset';
      const paramsHash = hashCallParams(req);
      if (req.callId) {
        const replay = this.store.lookupIdempotentResponse<WorkflowPresetMutationResponse>(req.callId, 'user', toolName, paramsHash);
        if (replay.status === 'conflict') throw new BoardEngineError('IDEMPOTENCY_CONFLICT', replay.message);
        if (replay.status === 'hit') return replay.response;
      }
      const presetId = req.presetId === undefined && action === 'create' ? 'workflow_' + crypto.randomUUID() : req.presetId;
      if (typeof presetId !== 'string' || !presetId.trim() || presetId.includes('/')) {
        throw new BoardEngineError('INVALID_ARGUMENT', 'A nonempty presetId without slashes is required');
      }
      const existing = this.store.getWorkflowPreset(presetId);
      if (action === 'create' && existing) throw new BoardEngineError('INVALID_ARGUMENT', 'Workflow preset already exists');
      if (action !== 'create' && !existing) throw new BoardEngineError('INVALID_ARGUMENT', 'Unknown workflow preset');
      const name = req.name === undefined ? existing?.name : req.name;
      const description = req.description === undefined ? existing?.description : req.description;
      const mode: WorkflowMode = req.mode === undefined ? (existing?.mode ?? 'pipeline') : req.mode;
      const coordinatorRoleId = req.coordinatorRoleId === undefined ? existing?.coordinatorRoleId : req.coordinatorRoleId;
      const includeAllEnabledRoles = req.includeAllEnabledRoles === undefined ? existing?.includeAllEnabledRoles : req.includeAllEnabledRoles;
      const stages = req.stages === undefined ? existing?.stages : req.stages;
      const budget = req.maxAutonomousTurns === undefined ? existing?.maxAutonomousTurns ?? 20 : req.maxAutonomousTurns;
      if (mode !== 'pipeline' && mode !== 'swarm') {
        throw new BoardEngineError('INVALID_ARGUMENT', 'Workflow mode must be pipeline or swarm');
      }
      if (typeof name !== 'string' || !name.trim() || (description !== undefined && typeof description !== 'string')) {
        throw new BoardEngineError('INVALID_ARGUMENT', 'Workflow name is required and description must be text');
      }
      if (!Number.isInteger(budget) || budget < 1 || budget > 100) throw new BoardEngineError('INVALID_ARGUMENT', 'maxAutonomousTurns must be an integer from 1 to 100');
      if (!Array.isArray(stages) || !stages.length) throw new BoardEngineError('INVALID_ARGUMENT', 'Workflow must contain at least one stage');
      const roles = new Set(this.store.listRoleProfiles().map(role => role.roleId));
      const ids = new Set<string>();
      for (const stage of stages) {
        if (!stage || typeof stage.id !== 'string' || !stage.id.trim() || ids.has(stage.id) ||
            typeof stage.title !== 'string' || !stage.title.trim() ||
            (stage.description !== undefined && typeof stage.description !== 'string') ||
            !['auto_on_done', 'user_gate'].includes(stage.handoff) || !Array.isArray(stage.roleIds) ||
            !stage.roleIds.length || new Set(stage.roleIds).size !== stage.roleIds.length || !stage.roleIds.every(id => roles.has(id))) {
          throw new BoardEngineError('INVALID_ARGUMENT', 'Each stage needs a unique id, a title, known roles and a valid handoff');
        }
        ids.add(stage.id);
      }
      const effectiveCoordinator = mode === 'swarm'
        ? (coordinatorRoleId?.trim() || stages[0].roleIds[0])
        : undefined;
      if (mode === 'swarm' && (!effectiveCoordinator || !roles.has(effectiveCoordinator))) {
        throw new BoardEngineError('INVALID_ARGUMENT', 'Swarm workflow requires a valid coordinatorRoleId');
      }
      const workflow: WorkflowPreset = { presetId, name: name.trim(), description, builtin: existing?.builtin ?? false,
        mode, ...(effectiveCoordinator ? { coordinatorRoleId: effectiveCoordinator } : {}),
        ...(mode === 'swarm' && includeAllEnabledRoles ? { includeAllEnabledRoles: true } : {}),
        stages, maxAutonomousTurns: budget };
      this.store.saveWorkflowPreset(workflow);
      const workflows = this.store.listWorkflowPresets();
      const nowMs = this.now();
      const response = { ok: true as const, workflow, workflows };
      change = this.store.appendChange(null, { type: 'WorkflowsUpdated', workflows,
        timestampMs: nowMs, globalRevision: this.store.nextGlobalRevision() }, nowMs);
      if (req.callId) this.store.saveIdempotentResponse({ callId: req.callId, principal: 'user', toolName, paramsHash, runId: null, nowMs, response });
      return response;
    });
    if (change) this.emit(change);
    return result;
  }

  deleteWorkflowPreset(presetId: string): DeleteWorkflowPresetResponse {
    const { workflows, change } = this.store.withWriteTransaction(() => {
      const preset = this.store.getWorkflowPreset(presetId);
      if (!preset || preset.builtin) throw new BoardEngineError('INVALID_ARGUMENT', 'Only custom workflow presets can be deleted');
      this.store.db.prepare('DELETE FROM board_workflow_presets WHERE preset_id=?').run(presetId);
      const workflows = this.store.listWorkflowPresets();
      const now = this.now();
      const change = this.store.appendChange(null, { type: 'WorkflowsUpdated', workflows,
        timestampMs: now, globalRevision: this.store.nextGlobalRevision() }, now);
      return { workflows, change };
    });
    this.emit(change);
    return { ok: true, presetId, workflows };
  }

  createRoleProfile(
    req: CreateRoleProfileRequest,
  ): CreateRoleProfileResponse {
    const roleId = typeof req.roleId === 'string' ? req.roleId.trim().toLowerCase() : '';
    if (!ROLE_ID_REGEX.test(roleId) || RESERVED_ROLE_IDS.has(roleId)) {
      throw new BoardEngineError(
        'INVALID_ARGUMENT',
        `Invalid roleId '${roleId}': must match ${ROLE_ID_REGEX.source} and not be reserved`,
      );
    }
    if (typeof req.title !== 'string' || !req.title.trim()) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'title is required');
    }
    if (typeof req.responsibilities !== 'string' || !req.responsibilities.trim()) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'responsibilities is required');
    }
    if (!VALID_ROLE_CLIENTS.has(req.client)) {
      throw new BoardEngineError('INVALID_ARGUMENT', `Invalid client: ${String(req.client)}`);
    }
    const avatarUrl = normalizeAvatarUrl(req.avatarUrl);

    let change: BoardDeltaEvent | undefined;
    const created = this.store.withWriteTransaction(() => {
      if (this.store.getRoleProfile(roleId)) {
        throw new BoardEngineError(
          'INVALID_ARGUMENT',
          `Role profile already exists: ${roleId}`,
        );
      }
      const existingRoles = this.store.listRoleProfiles(true);
      const sortOrder =
        Math.max(0, ...existingRoles.map((r) => r.sortOrder)) + 1;
      const globalRevision = this.store.nextGlobalRevision();
      const role = this.store.upsertRoleProfile({
        roleId,
        title: req.title.trim(),
        responsibilities: req.responsibilities.trim(),
        client: req.client,
        model: req.model ?? null,
        codexLaunchMode: req.codexLaunchMode ?? 'auto',
        workspaceMode: req.workspaceMode ?? 'shared',
        sandboxMode:
          req.sandboxMode ?? (roleId === 'reviewer' ? 'read-only' : 'workspace-write'),
        enabled: req.enabled ?? true,
        sortOrder,
        accentColor: req.accentColor,
        avatarUrl,
        builtin: false,
      });
      const timestampMs = this.now();
      change = this.store.appendChange(
        null,
        { type: 'SnapshotReset', reason: 'external_wal_sync', globalRevision, timestampMs },
        timestampMs,
      );
      return role;
    });
    if (change) this.emit(change);
    return { ok: true, role: created };
  }

  updateRoleProfile(
    req: UpdateRoleProfileRequest,
  ): UpdateRoleProfileResponse {
    if (req.title !== undefined && (typeof req.title !== 'string' || !req.title.trim())) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'title must be a non-empty string');
    }
    if (
      req.responsibilities !== undefined &&
      (typeof req.responsibilities !== 'string' || !req.responsibilities.trim())
    ) {
      throw new BoardEngineError(
        'INVALID_ARGUMENT',
        'responsibilities must be a non-empty string',
      );
    }
    if (req.client !== undefined && !VALID_ROLE_CLIENTS.has(req.client)) {
      throw new BoardEngineError('INVALID_ARGUMENT', `Invalid client: ${String(req.client)}`);
    }
    const avatarPatch =
      'avatarUrl' in req ? { avatarUrl: normalizeAvatarUrl(req.avatarUrl) } : {};

    let change: BoardDeltaEvent | undefined;
    const updated = this.store.withWriteTransaction(() => {
      const existing = this.store.getRoleProfile(req.roleId);
      if (!existing) {
        throw new BoardEngineError(
          'INVALID_ARGUMENT',
          `Unknown role profile: ${req.roleId}`,
        );
      }

      const globalRevision = this.store.nextGlobalRevision();
      const role = this.store.upsertRoleProfile({
        ...existing,
        ...(req.title !== undefined ? { title: req.title.trim() } : {}),
        ...(req.responsibilities !== undefined
          ? { responsibilities: req.responsibilities.trim() }
          : {}),
        ...(req.client !== undefined ? { client: req.client } : {}),
        ...('model' in req ? { model: req.model ?? null } : {}),
        ...(req.codexLaunchMode !== undefined
          ? { codexLaunchMode: req.codexLaunchMode }
          : {}),
        ...(req.workspaceMode !== undefined
          ? { workspaceMode: req.workspaceMode }
          : {}),
        ...(req.sandboxMode !== undefined
          ? { sandboxMode: req.sandboxMode }
          : {}),
        ...(req.enabled !== undefined ? { enabled: req.enabled } : {}),
        ...(req.accentColor !== undefined ? { accentColor: req.accentColor } : {}),
        ...avatarPatch,
      });
      const timestampMs = this.now();
      change = this.store.appendChange(
        null,
        { type: 'SnapshotReset', reason: 'external_wal_sync', globalRevision, timestampMs },
        timestampMs,
      );
      return role;
    });
    if (change) this.emit(change);
    return { ok: true, role: updated };
  }

  deleteRoleProfile(roleId: string): DeleteRoleProfileResponse {
    let change: BoardDeltaEvent | undefined;
    this.store.withWriteTransaction(() => {
      const existing = this.store.getRoleProfile(roleId);
      if (!existing) {
        throw new BoardEngineError(
          'INVALID_ARGUMENT',
          `Unknown role profile: ${roleId}`,
        );
      }
      if (existing.builtin) {
        throw new BoardEngineError(
          'INVALID_ARGUMENT',
          `Cannot delete built-in role profile: ${roleId}`,
        );
      }
      this.store.deleteRoleProfile(roleId);
      const globalRevision = this.store.nextGlobalRevision();
      const timestampMs = this.now();
      change = this.store.appendChange(
        null,
        { type: 'SnapshotReset', reason: 'external_wal_sync', globalRevision, timestampMs },
        timestampMs,
      );
    });
    if (change) this.emit(change);
    return { ok: true, roleId };
  }

  observeSession(state: SessionLiveState): void {
    this.doorbell.observeSession(state);
  }

  getStandaloneSessions(): StandaloneSessionInfo[] {
    return this.doorbell.getStandaloneSessions();
  }

  /* ------------------------------------------------------------------------ */
  /* Demo Seeding & Demo Director                                             */
  /* ------------------------------------------------------------------------ */

  seedDemoIfEmpty(): boolean {
    return seedDemoData(this, true);
  }

  runDemoAction(action: DemoAction, runId?: string): DemoActionResponse {
    return runDemoDirectorAction(this, action, runId);
  }

  /* ------------------------------------------------------------------------ */
  /* Internal Helpers                                                         */
  /* ------------------------------------------------------------------------ */

  private pendingBatch(
    member: StoredBoardMember,
    posts: StoredBoardPost[],
    analysis: ReturnType<typeof analyzeSupersedeChains>,
  ): number[] {
    if (!member.pendingPullAckToken || member.pendingPullAckSeqs.length === 0) {
      return [];
    }
    const exact = new Set(member.pendingPullAckSeqs);
    return posts
      .filter(
        (p) => exact.has(p.seq) && isRelevantPostForRole(p, member.roleId, analysis),
      )
      .map((p) => p.seq);
  }

  private resolveMutationRun(
    req: { runId?: string; callId?: string },
    caller: CallerContext | undefined,
    principal: string,
    toolName: string,
  ): string {
    const receiptRun = !req.runId && req.callId
      ? this.store.lookupIdempotentRunId(req.callId, principal, toolName)
      : undefined;
    return this.resolveRunId(req.runId ?? receiptRun, caller);
  }

  private resolveRunId(
    explicitRunId: string | undefined,
    caller?: CallerContext,
  ): string {
    if (explicitRunId) {
      return explicitRunId;
    }
    if (!caller?.participantKey) {
      throw new BoardEngineError(
        'RUN_NOT_FOUND',
        'runId is required when caller is not bound to an active run',
      );
    }

    const active = this.store.findActiveMembersByParticipant(
      caller.participantKey,
    );
    const uniqueRunIds = Array.from(new Set(active.map((m) => m.runId)));

    if (uniqueRunIds.length === 1) {
      return uniqueRunIds[0];
    }
    if (uniqueRunIds.length === 0) {
      throw new BoardEngineError(
        'RUN_NOT_FOUND',
        `No active run bound for participant ${caller.participantKey}`,
      );
    }
    throw new BoardEngineError(
      'AMBIGUOUS_RUN',
      `Participant ${caller.participantKey} is bound to multiple active runs (${uniqueRunIds.join(', ')}); specify runId explicitly`,
      { runIds: uniqueRunIds },
    );
  }

  private resolveCallerRoleId(
    explicitRoleId: string | undefined,
    caller: CallerContext | undefined,
    members: BoardRunMember[],
  ): string {
    if (!caller) return explicitRoleId ?? 'user'; // Trusted in-process commands.
    if (caller.participantKey === 'user' && (!explicitRoleId || explicitRoleId === 'user')) return 'user';
    const bound = members.find(m => m.participantKey === caller.participantKey);
    if (bound && (!explicitRoleId || explicitRoleId === bound.roleId)) return bound.roleId;
    const simulated = explicitRoleId ?? caller.roleId;
    const target = members.find(m => m.roleId === simulated);
    if (target && caller.participantKey === `sim:${target.roleId}` && this.store.isDemoRun(target.runId)) {
      return target.roleId;
    }
    throw new BoardEngineError('NOT_AUTHOR', 'Caller is not bound to the requested run and role');
  }

  private requireRun(runId: string): BoardRun {
    const run = this.store.getRun(runId);
    if (!run) {
      throw new BoardEngineError('RUN_NOT_FOUND', `Run not found: ${runId}`);
    }
    return run;
  }

  private requirePreset(runId: string): WorkflowPreset {
    const preset = this.store.getRunPreset(runId);
    if (!preset) {
      throw new BoardEngineError(
        'INVALID_ARGUMENT',
        `Workflow snapshot not found for run: ${runId}`,
      );
    }
    return preset;
  }

  private computeDoorbellTargetsAfterPost(params: {
    run: BoardRun;
    preset: WorkflowPreset;
    members: BoardRunMember[];
    authorRole: string;
    mentions: string[];
    stageAdvanced?: BoardPostSuccessResponse['stageAdvanced'];
  }): string[] {
    const { run, preset, members, authorRole, mentions, stageAdvanced } = params;
    if (run.status !== 'running') {
      return [];
    }

    const enrolledSet = new Set(members.map((m) => m.roleId));
    const hasBroadcast = mentions.some((m) => m === 'at-all' || m === '@all');

    // Swarm mode: all enrolled pool members are unlocked from turn 1; coordinator dynamically dispatches via @mentions
    // and workers auto-return to coordinator when posting without explicit peer mentions.
    if (preset.mode === 'swarm') {
      const coordinator = resolveSwarmCoordinatorRoleId(preset, members);
      if (hasBroadcast) {
        return members
          .filter((m) => m.roleId !== authorRole)
          .map((m) => m.roleId);
      }
      const mentionedRoles = Array.from(
        new Set(
          mentions
            .filter((m) => m.startsWith('@'))
            .map((m) => m.slice(1).toLowerCase())
            .filter((r) => r !== authorRole && enrolledSet.has(r)),
        ),
      );
      if (mentionedRoles.length > 0) {
        return mentionedRoles;
      }
      if (authorRole === 'user') {
        return coordinator && enrolledSet.has(coordinator) ? [coordinator] : [];
      }
      if (coordinator && authorRole !== coordinator && enrolledSet.has(coordinator)) {
        return [coordinator];
      }
      return [];
    }

    if (stageAdvanced && stageAdvanced.toStageId) {
      const targetStage = preset.stages.find(
        (s) => s.id === stageAdvanced.toStageId,
      );
      if (targetStage) {
        return targetStage.roleIds.filter(
          (r) => enrolledSet.has(r) && r !== authorRole,
        );
      }
    }

    const currentStageIdx = run.currentStageId
      ? preset.stages.findIndex((s) => s.id === run.currentStageId)
      : -1;
    const currentStage =
      currentStageIdx >= 0 ? preset.stages[currentStageIdx] : null;

    // Roles belonging strictly to future pending stages MUST NOT be woken early
    const unlockedRoleSet = new Set<string>();
    for (let i = 0; i <= currentStageIdx; i++) {
      for (const r of preset.stages[i].roleIds) {
        unlockedRoleSet.add(r);
      }
    }
    for (const m of members) {
      if (m.materialization === 'bound') {
        unlockedRoleSet.add(m.roleId);
      }
    }

    if (hasBroadcast) {
      return members
        .filter((m) => m.roleId !== authorRole && unlockedRoleSet.has(m.roleId))
        .map((m) => m.roleId);
    }

    const mentionedRoles = Array.from(
      new Set(
        mentions
          .filter((m) => m.startsWith('@'))
          .map((m) => m.slice(1).toLowerCase())
          .filter(
            (r) =>
              r !== authorRole &&
              enrolledSet.has(r) &&
              unlockedRoleSet.has(r),
          ),
      ),
    );

    if (mentionedRoles.length > 0) {
      return mentionedRoles;
    }

    if (authorRole === 'user' && currentStage) {
      return currentStage.roleIds.filter((r) => enrolledSet.has(r));
    }

    return [];
  }

  private queueDoorbells(run: BoardRun, roleIds: string[], targetSeq: number, countTowardAutonomousBudget: boolean): OutboxRecord[] {
    return roleIds.map(roleId => {
      const member = this.store.getMember(run.runId, roleId)!;
      return this.store.enqueueOutbox({
        runId: run.runId, roleId, targetSeq, countTowardAutonomousBudget,
        kind: member.materialization === 'standby' ? 'spawn' : 'doorbell',
        nowMs: this.now(), payloadText: formatDoorbellText({
          runId: run.runId, runTitle: run.title, roleId, throughSeq: targetSeq, lastPulledSeq: member.lastPulledSeq,
        }),
      });
    });
  }

  private dispatchDoorbells(
    runId: string,
    records: OutboxRecord[],
    options: {
      fromPostSeq: number;
      fromRoleId: string;
      countTowardAutonomousBudget: boolean;
      emitFlights: boolean;
      badge?: string;
      routeKind?: 'chat_to_kanban' | 'hud_to_role';
    },
  ): void {
    for (const record of records) {
      const roleId = record.roleId;
      const before = this.store.getMember(runId, roleId);
      if (!before) continue;
      const wasStandby = before.materialization === 'standby';

      const outcome = this.doorbell.dispatchOutboxRecord(record, {
        countTowardAutonomousBudget: options.countTowardAutonomousBudget,
      });

      if (outcome.status === 'hold_confirm' || outcome.status === 'turn_budget_exceeded') {
        this.createDoorbellDecision(record, outcome);
        continue;
      }

      if (options.emitFlights) {
        const timestampMs = this.now();
        const flight = this.store.withWriteTransaction(() =>
          this.store.appendChange(
            runId,
            {
              type: 'FlightTriggered',
              globalRevision: this.store.getGlobalRevision(),
              timestampMs,
              flightId: `flt_${crypto.randomBytes(4).toString('hex')}`,
              runId,
              fromPostSeq: options.fromPostSeq,
              fromRoleId: options.fromRoleId,
              toRoleId: roleId,
              toClient: before.effectiveClient,
              arrivesLazySpawn: wasStandby,
              badge: options.badge,
              routeKind: options.routeKind ?? 'chat_to_kanban',
            },
            timestampMs,
          ),
        );
        this.emit(flight);
      }
    }
  }

  private createDoorbellDecision(record: OutboxRecord, outcome: DoorbellNotifyOutcome): void {
    const {runId,roleId} = record;
      if (outcome.status === 'hold_confirm') {
        const member = this.store.getMember(runId, roleId);
        const provider = member
          ? this.providerCapabilities.find((p) => p.client === member.effectiveClient)
          : undefined;
        const providerLabel = provider?.displayName ?? member?.effectiveClient ?? '当前客户端';
        this.askUser({
          runId,
          asRoleId: 'system',
          category: 'hold_confirm',
          targetRoleIds: [roleId],
          callId: `hold:${record.eventId}`,
          question: `${providerLabel} 当前驱动无法在启动时强锁模型「${outcome.requestedModel}」，是否改用客户端默认模型「${outcome.defaultModel}」继续执行 @${roleId}？`,
          whyAsking: `${providerLabel} 当前遵循默认模型（${outcome.defaultModel}），白板坚持如实呈现模型能力而不静默降级。`,
          options: [
            {
              id: 'use-client-default',
              label: `使用客户端默认 (${outcome.defaultModel})`,
              description: `继续由 ${providerLabel} 默认模型承接该岗位`,
              recommended: true,
            },
            {
              id: 'pause-reconfigure',
              label: '暂缓并调整岗位模型配置',
              description: '保持暂停，待你在设置页切换其他客户端后重试',
            },
          ],
          freeformAllowed: true,
        });
        return;
      }

      if (outcome.status === 'turn_budget_exceeded') {
        this.askUser({
          runId,
          asRoleId: 'system',
          category: 'turn_budget',
          targetRoleIds: [roleId],
          callId: `budget:${record.eventId}`,
          question: `本需求后台自驱轮次已达上限，是否重置轮次预算并继续唤醒 @${roleId}？`,
          whyAsking:
            '为防止后台多角色无限循环，达到 maxAutonomousTurns 后需由你确认续期。',
          options: [
            {
              id: 'extend-budget',
              label: '重置预算并继续推进',
              description: '将自驱计数清零并唤醒目标角色',
              recommended: true,
            },
            {
              id: 'pause-run',
              label: '先暂停观察',
              description: '暂不唤醒，由你先查看群聊上下文',
            },
          ],
          freeformAllowed: true,
        });
        return;
      }

  }

  private collectActiveDecisions(
    run: BoardRun,
    posts: StoredBoardPost[],
    members: BoardRunMember[],
    analysis: ReturnType<typeof analyzeSupersedeChains>,
  ): ActiveDecision[] {
    if (run.status === 'completed' || run.status === 'archived') {
      return [];
    }
    const memberClientMap = new Map(
      members.map((m) => [m.roleId, m.effectiveClient]),
    );
    const active: ActiveDecision[] = [];

    for (const post of posts) {
      if (
        post.kind === 'decision' &&
        post.stageEpoch === run.stageEpoch &&
        analysis.isLiveLeaf(post) &&
        post.decision &&
        !post.decision.resolution
      ) {
        active.push({
          decisionId: post.decision.decisionId,
          runId: run.runId,
          runTitle: run.title,
          projectId: run.projectId,
          seq: post.seq,
          authorRole: post.authorRole,
          authorClient: memberClientMap.get(post.authorRole),
          spec: post.decision,
          createdAtMs: post.createdAtMs,
        });
      }
    }

    return active;
  }

  private summarizeRun(
    run: BoardRun,
    nowMs: number,
  ): { card: RunSummaryCard; activeDecisions: ActiveDecision[] } {
    const preset = this.store.getRunPreset(run.runId);
    const members = this.store.listMembers(run.runId);
    const rawPosts = this.store.listPosts(run.runId);
    const { posts } = evaluateLazyExpiry(this.store, run, rawPosts, nowMs, false);
    const analysis = analyzeSupersedeChains(posts);

    const stageCount = preset?.stages.length ?? 1;
    const currentStageIdx =
      preset && run.currentStageId
        ? preset.stages.findIndex((s) => s.id === run.currentStageId)
        : -1;
    const currentStage =
      preset && currentStageIdx >= 0 ? preset.stages[currentStageIdx] : null;
    const stageIndex =
      run.status === 'completed'
        ? stageCount
        : currentStageIdx >= 0
          ? currentStageIdx + 1
          : 1;

    const joinBarrier = preset
      ? computeJoinBarrierState(run, preset, posts, members, analysis)
      : null;

    const activeDecisions = this.collectActiveDecisions(
      run,
      posts,
      members,
      analysis,
    );
    const firstDecision = activeDecisions[0] ?? null;

    const latestDeliverable = [...posts]
      .reverse()
      .find(
        (p) =>
          p.seq > 1 &&
          analysis.isLiveLeaf(p) &&
          (p.kind === 'deliverable' || p.kind === 'note'),
      );

    const tokensTotal = members.reduce((sum, m) => sum + m.tokensTotal, 0);
    const costMicrosUsd = members.reduce((sum, m) => sum + m.costMicrosUsd, 0);

    return {
      activeDecisions,
      card: {
        runId: run.runId,
        projectId: run.projectId,
        workspaceCwd: run.workspaceCwd,
        title: run.title,
        pinned: run.pinned,
        unread: run.unread,
        preArchiveStatus: run.preArchiveStatus,
        presetId: run.presetId,
        presetName: preset?.name ?? run.presetId,
        workflowMode: preset?.mode ?? 'pipeline',
        coordinatorRoleId: preset ? resolveSwarmCoordinatorRoleId(preset, members) : null,
        status: run.status,
        currentStageId: run.currentStageId,
        currentStageTitle:
          run.status === 'completed' ? '已交付' : (currentStage?.title ?? null),
        stageIndex,
        stageCount,
        activeRoleIds:
          joinBarrier?.pendingRoleIds ?? currentStage?.roleIds ?? [],
        completedRoleIds: joinBarrier?.completedRoleIds ?? [],
        autonomousWakesSinceUser: run.autonomousWakesSinceUser,
        maxAutonomousTurns: run.maxAutonomousTurns,
        tokensTotal,
        costMicrosUsd,
        pendingDecisionSeq: firstDecision?.seq ?? null,
        pendingDecisionRole: firstDecision?.authorRole ?? null,
        pendingDecisionQuestion: firstDecision?.spec.question ?? null,
        summaryNote: latestDeliverable
          ? latestDeliverable.body.slice(0, 120)
          : null,
        updatedAtMs: run.updatedAtMs,
        createdAtMs: run.createdAtMs,
      },
    };
  }

  private buildProjection(
    summary: DispatcherSummary = this.getDispatcherSummary(),
  ): BoardSnapshotProjection {
    const standingApprovals: StandingApprovalCard[] = summary.needsDecision.map(
      (d) => ({
        id: d.decisionId,
        runId: d.runId,
        runTitle: d.runTitle,
        projectId: d.projectId,
        seq: d.seq,
        authorRole: d.authorRole,
        authorClient: d.authorClient ?? 'antigravity',
        spec: d.spec,
        createdAtMs: d.createdAtMs,
      }),
    );

    const quietSessionIds = this.store
      .listAllBoundMembers()
      .map((m) => m.participantKey)
      .filter((k): k is string => Boolean(k));

    return {
      summary,
      standingApprovals,
      quietSessionIds,
      globalRevision: this.store.getGlobalRevision(),
    };
  }
}
