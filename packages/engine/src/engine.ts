import crypto from 'node:crypto';
import path from 'node:path';
import {
  CLIENT_KINDS,
  DEFAULT_OFFERED_PROJECTS,
  DEFAULT_PROVIDER_CAPABILITIES,
  DEFAULT_UNDO_WINDOW_MS,
  DEFAULT_WORKFLOW_PRESETS,
  ROLE_ID_REGEX,
  extractMentions,
  formatDecisionId,
  profileKindForStyle,
  resolveSwarmStyle,
  type ActiveDecision,
  type AlreadyPulledError,
  type AnswerCardRequest,
  type AnswerCardResponse,
  type BoardApiError,
  type BoardAttachment,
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
  type MemberModelSource,
  type OfferedProject,
  type ProjectRollup,
  type ProviderCapability,
  type RoleProfile,
  type RoleProfileKind,
  type RunDetail,
  type RunPage,
  type RunPageOptions,
  type RunSummaryCard,
  type SessionRunState,
  type StandaloneSessionInfo,
  type StandingApprovalCard,
  type StatusTag,
  type SwarmPlanEdit,
  type SwarmStyle,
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
  type RecoverRunResponse,
  type UpdateRunRequest,
  type UpdateRunResponse,
  type DeleteRunResponse,
  type CreateWorkspaceRequest,
  type UpdateWorkspaceRequest,
  type WorkspaceMutationResponse,
  type DeleteWorkspaceResponse,
} from '@whiteboard/protocol';
import { revisePlan, tasks } from './swarm-plan.js';
import {
  DoorbellManager,
  formatDoorbellText,
  type DoorbellTransport,
  type DoorbellNotifyOutcome,
  type SessionLiveState,
  type UnavailableOutboxItem,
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
  enrichPostsForView,
  evaluateLazyExpiry,
  formatTombstone,
  getPulledByTargetRoleIds,
  hasMemberPulledSeq,
  isPostExpired,
  isRelevantPostForRole,
  mergePointPulledSeqs,
} from './timeliness.js';
import {
  PEER_REWORK_LIMIT,
  SWARM_COORDINATOR_CC_TAGS,
  collectPresetRoleIds,
  computeJoinBarrierState,
  computeStagesProgress,
  findDisabledMentionedRoles,
  findPreviousStatusPostInStage,
  findReentryStage,
  isSwarmCoordinatorGatedPost,
  needsPeerArbitration,
  resolveSwarmCoordinatorRoleId,
} from './workflow.js';
import { runDemoDirectorAction, seedDemoData } from './seed.js';
import { answerDecision } from './decision.js';

type PostRoute = Pick<StoredBoardPost, 'mentions' | 'explicitMentions' | 'summary'>;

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

export function validateAttachments(attachments: BoardAttachment[] | undefined): void {
  if (attachments === undefined) return;
  if (!Array.isArray(attachments) || attachments.length > 8) throw new BoardEngineError('INVALID_ARGUMENT', 'At most 8 attachments are allowed');
  for (const item of attachments) {
    if (!item || typeof item.id !== 'string' || !item.id.trim() || typeof item.label !== 'string' || !item.label.trim() ||
        !['file', 'snippet', 'image', 'diff', 'link'].includes(item.kind)) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'Invalid attachment');
    }
    for (const value of [item.path, item.relPath]) {
      if (value !== undefined && (typeof value !== 'string' || !value || path.posix.isAbsolute(value) || path.win32.isAbsolute(value) || value.split(/[\\/]/).includes('..'))) {
        throw new BoardEngineError('INVALID_ARGUMENT', 'Attachment path must stay within the workspace');
      }
    }
    if (item.sizeBytes !== undefined && (!Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 0 || item.sizeBytes > 10 * 1024 * 1024)) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'Invalid attachment size');
    }
  }
}

const DEFAULT_NEW_SESSION_TITLE = '新会话';

function normalizeSessionTitle(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .split(/\r?\n/)[0]
    .replace(/^[\s"'`“”‘’《》【】「」\[\]#\-*•]+/, '')
    .replace(/[\s"'`“”‘’《》【】「」\[\]。，、！？!?,.;:：；]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.length > 48 ? `${cleaned.slice(0, 48).trim()}…` : cleaned;
}

function deriveFallbackSessionTitle(
  text: string | undefined,
  attachments?: BoardAttachment[],
): string {
  const firstLine = (text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (firstLine) {
    const stripped = firstLine
      .replace(/^(?:@[a-z0-9][a-z0-9_-]*\s+)+/i, '')
      .replace(/^[#>*\-•\d.)\s]+/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const candidate = stripped || firstLine.replace(/\s+/g, ' ').trim();
    if (candidate) {
      return candidate.length > 28 ? `${candidate.slice(0, 28).trim()}…` : candidate;
    }
  }
  const firstAttachment = attachments?.[0]?.label?.trim();
  if (firstAttachment) {
    return firstAttachment.length > 28
      ? `${firstAttachment.slice(0, 28).trim()}…`
      : firstAttachment;
  }
  return DEFAULT_NEW_SESSION_TITLE;
}

function validateStartRun(req: BoardStartRunRequest): void {
  if (req.title !== undefined && typeof req.title !== 'string') {
    throw new BoardEngineError('INVALID_ARGUMENT', 'title must be a string');
  }
  validateAttachments(req.attachments);
  if (req.requirement !== undefined && typeof req.requirement !== 'string') {
    throw new BoardEngineError('INVALID_ARGUMENT', 'requirement must be a string');
  }
}

function normalizeReasoningEffort(value: string | null | undefined): string | null {
  if (value == null) return null;
  if (typeof value !== 'string' || !/^[a-z0-9_-]{1,24}$/i.test(value)) throw new BoardEngineError('INVALID_ARGUMENT', 'Invalid reasoning effort');
  return value.toLowerCase();
}

function startRunParamsHash(req: BoardStartRunRequest): string {
  return hashCallParams({
    title: (req.title ?? '').trim(), requirement: (req.requirement ?? '').trim(), project: req.project ?? null,
    presetId: req.presetId ?? 'swarm-auto', rolesOverride: req.rolesOverride ?? null,
    bindCallerAs: req.bindCallerAs ?? null, originSurface: req.originSurface ?? null,
    ...(req.bindCallerExecutionMode === 'external' ? {
      bindCallerExecutionMode: 'external', bindCallerModelSource: req.bindCallerModelSource ?? null,
    } : {}),
    parentRunId: req.parentRunId ?? null, attachments: req.attachments ?? [],
  });
}

function validatePost(req: BoardPostRequest): void {
  validateAttachments(req.attachments);
  for (const roles of [req.mentions, req.waitFor]) {
    if (roles !== undefined && (!Array.isArray(roles) || !roles.every(id => typeof id === 'string'))) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'mentions and waitFor must be arrays of role IDs');
    }
  }
  if (typeof req.text !== 'string' || (!req.text.trim() && !req.attachments?.length)) {
    throw new BoardEngineError('INVALID_ARGUMENT', 'text or attachments are required');
  }
  if (req.summary != null && (typeof req.summary !== 'string' || req.summary.length > 280)) {
    throw new BoardEngineError('INVALID_ARGUMENT', 'summary must be at most 280 characters');
  }
  if (req.sessionTitle !== undefined && typeof req.sessionTitle !== 'string') {
    throw new BoardEngineError('INVALID_ARGUMENT', 'sessionTitle must be a string');
  }
  if ((req.statusTag === 'done' || req.statusTag === 'approved') && !req.callId?.trim()) {
    throw new BoardEngineError('CALL_ID_REQUIRED', 'Completing a stage requires a stable callId');
  }
}

function postParamsHash(req: BoardPostRequest, runId: string): string {
  return hashCallParams({
    runId, attachments: req.attachments ?? [], text: req.text.trim(),
    ...(req.summary != null ? { summary: req.summary } : {}),
    ...(req.sessionTitle !== undefined ? { sessionTitle: req.sessionTitle } : {}),
    kind: req.kind ?? 'deliverable', statusTag: req.statusTag ?? null,
    ...(req.waitFor !== undefined ? { waitFor: req.waitFor } : {}),
    mentions: req.mentions ?? null, replyTo: req.replyTo ?? null,
    supersedes: req.supersedes ?? null, ttlMs: req.ttlMs ?? null,
    expireAfterCurrentStage: req.expireAfterCurrentStage ?? false,
    expectedStageEpoch: req.expectedStageEpoch ?? null, pullAckToken: req.pullAckToken ?? null,
    ...(req.taskId !== undefined ? { taskId: req.taskId } : {}),
    ...(req.expectedPlanSeq !== undefined ? { expectedPlanSeq: req.expectedPlanSeq } : {}),
    swarmPlan: req.swarmPlan ?? null, asRoleId: req.asRoleId ?? null,
  });
}

export interface BoardEngineOptions {
  dbPath?: string;
  transport?: DoorbellTransport | null;
  platform?: NodeJS.Platform;
  now?: () => number;
  offeredProjects?: OfferedProject[];
  providerCapabilities?: ProviderCapability[];
  autoSeedIfEmpty?: boolean;
  /** Disable sparse point reads and use the full-history implementation. */
  enablePointReadFastPath?: boolean;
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

const RESERVED_ROLE_IDS = new Set(['user', 'system', 'all']);
const MAX_AVATAR_URL_CHARS = 512_000;
const VALID_AVATAR_DATA_URL_REGEX =
  /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const VALID_AVATAR_HTTP_URL_REGEX = /^https?:\/\/\S+$/i;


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

type RunSummary = { card: RunSummaryCard & { workingRoleIds: string[] }; activeDecisions: ActiveDecision[] };
type RecoveryStats = import('./store.js').RecoveryStats;
const noOutbox: RecoveryStats = { outstanding: 0, leaseUntil: null, recovering: 0 };

export class BoardEngine {
  readonly dbPath: string;
  readonly store: BoardStore;
  readonly doorbell: DoorbellManager;
  private readonly now: () => number;
  private readonly enablePointReadFastPath: boolean;
  private catalog?: { revision: number; projects: OfferedProject[]; providers: ProviderCapability[] };
  private readonly initialProviders: ProviderCapability[];
  private getCatalog() {
    const revision = this.store.getLatestChangeRevision();
    if (this.catalog?.revision !== revision) {
      const row = this.store.prepare("SELECT value FROM board_meta WHERE key='providers'").get();
      this.catalog = { revision, projects: this.store.listWorkspaces(),
        providers: row ? JSON.parse(String(row.value)) as ProviderCapability[] : this.initialProviders };
    }
    return this.catalog;
  }
  private get offeredProjects() { return this.getCatalog().projects; }
  private get providerCapabilities() { return this.getCatalog().providers; }
  private readonly summaries = new Map<string, { result: RunSummary; until: number; activeTurn: boolean }>();
  private summaryWatermark?: ReturnType<BoardStore['readStamp']>;
  private emptyRead?: { key: string; stamp: string; until: number; response: BoardReadResponse };
  private bootstrap?: { stamp: string; selected?: string; until: number; turning: boolean[]; snapshot: AtomicBoardSnapshot };
  private projection?: { revision: number; until: number; result: BoardSnapshotProjection; activeTurns: Set<string> };
  private readonly listeners = new Set<BoardDeltaListener>();

  constructor(options: BoardEngineOptions = {}) {
    this.dbPath = options.dbPath ?? ':memory:';
    this.now = options.now ?? (() => Date.now());
    this.enablePointReadFastPath = options.enablePointReadFastPath ?? process.env.WHITEBOARD_POINT_READ !== 'off';
    this.initialProviders =
      options.providerCapabilities ?? DEFAULT_PROVIDER_CAPABILITIES;

    this.store = new BoardStore(this.dbPath, this.now);
    this.store.seedWorkspaces(options.offeredProjects ?? DEFAULT_OFFERED_PROJECTS, this.now());
    this.doorbell = new DoorbellManager({
      store: this.store,
      transport: options.transport,
      isStillTargeted: (record, seq) => {
        const post = this.store.getPost(record.runId, seq)!;
        const run = this.requireRun(record.runId);
        const preset = this.requirePreset(record.runId);
        if (preset.mode !== 'swarm' && seq === run.stageStartedSeq && preset.stages.find(s => s.id === run.currentStageId)?.roleIds.includes(record.roleId)) return true;
        return this.computeDoorbellTargetsAfterPost({ run, preset, members: this.store.listMembers(run.runId), ...post,
          replyToAuthorRole: post.replyToSeq === null ? null : this.store.getPost(run.runId, post.replyToSeq)?.authorRole }).includes(record.roleId);
      },
      onHold: (record, outcome) => this.createDoorbellDecision(record, outcome),
      onManualDeliveryFailure: (record, token, participantKey, message) =>
        this.recordTurnFailure(record.runId, record.roleId, participantKey, message, { eventId: record.eventId, token }),
      onProviderUnavailable: (runId, client, reason, items) =>
        this.recordProviderUnavailable(runId, client, reason, items),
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
      const stamp = this.store.readStamp();
      const now = this.now();
      const cached = this.bootstrap;
      if (cached && stamp.key === cached.stamp && cached.selected === activeRunId && now < cached.until &&
          cached.snapshot.runs.every((run,i) => this.doorbell.hasActiveTurn(run.runId) === cached.turning[i])) {
        const snapshot = structuredClone(cached.snapshot);
        snapshot.dispatcher.updatedAtMs = now;
        snapshot.standaloneSessions = this.doorbell.getStandaloneSessions(snapshot.projection.quietSessionIds);
        return snapshot;
      }
      const revision = stamp.revision;
      const globalRevision = this.store.getGlobalRevision();
      const workflows = this.store.listWorkflowPresets();
      const roles = this.store.listRoleProfiles(true);
      const allRuns = this.store.listRuns();
      const target = activeRunId ? allRuns.find(r => r.runId === activeRunId) : allRuns.find(r => r.status === 'running') ?? allRuns[0];
      const grouped = this.store.listAllMembersGrouped(now);
      const activeRunDetail = target ? this.loadRunDetail(target, grouped.get(target.runId) ?? [], now) : null;
      const { dispatcher, runs } = this.computeDispatcherData(allRuns, this.offeredProjects, activeRunDetail ?? undefined, grouped, now);
      const bound = [...grouped.values()].flat().filter(m => m.materialization === 'bound' && m.participantKey);
      const projection = this.buildProjection(dispatcher, bound);
      const standaloneSessions = this.doorbell.getStandaloneSessions(projection.quietSessionIds);

      const snapshot = {
        revision,
        globalRevision,
        workflows,
        roles,
        providers: structuredClone(this.providerCapabilities),
        offeredProjects: structuredClone(this.offeredProjects),
        dispatcher,
        runs,
        activeRunDetail,
        projection,
        standaloneSessions,
      };
      this.bootstrap = { stamp: stamp.key, selected: activeRunId, until: runs.reduce((min,r) => Math.min(min,this.summaries.get(r.runId)!.until), Infinity),
        turning: runs.map(r => this.doorbell.hasActiveTurn(r.runId)), snapshot: structuredClone(snapshot) };
      return snapshot;
    });
  }

  /** A panel is a capability for one run, not a filtered view of the global dispatcher. */
  getPanelSnapshot(runId: string | null, paged = false): AtomicBoardSnapshot & { activeRunPage?: RunPage | null } {
    return this.store.withReadTransaction(() => {
      const page = paged && runId ? this.getRunPage(runId) : null;
      const detail = paged ? page?.detail : runId ? this.getRunDetail(runId) : null;
      const projects = detail ? this.offeredProjects.filter(p => p.projectId === detail.run.projectId) : [];
      const { dispatcher, runs } = this.computeDispatcherData(detail ? [detail.run] : [], projects, paged ? undefined : detail ?? undefined);
      const members = detail?.members ?? [];
      const roles = new Set(members.map(m => m.templateRoleId ?? m.roleId));
      const clients = new Set(members.map(m => m.effectiveClient));
      return {
        revision: this.store.getLatestChangeRevision(), globalRevision: this.store.getGlobalRevision(),
        workflows: detail ? [detail.preset] : [], roles: this.store.listRoleProfiles(true).filter(r => roles.has(r.roleId)),
        providers: this.providerCapabilities.filter(p => clients.has(p.client)).map(({ usage, quota, ...capabilities }) => capabilities),
        offeredProjects: projects,
        dispatcher, runs, activeRunDetail: paged ? null : detail ?? null, ...(paged ? { activeRunPage: page } : {}), projection: this.buildProjection(dispatcher, members), standaloneSessions: [],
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
    this.store.afterCommit(() => {
      for (const listener of this.listeners) {
        try {
          listener(event);
        } catch {
          // Isolate listener failures from engine state transitions
        }
      }
    });
  }

  updateRun(runId: string, req: UpdateRunRequest): UpdateRunResponse {
    if (!req || typeof req !== 'object' || (req.title !== undefined && (typeof req.title !== 'string' || !req.title.trim())) ||
        (req.status !== undefined && req.status !== 'paused' && req.status !== 'running') ||
        ['pinned','unread','archived'].some(key => key in req && typeof req[key as 'pinned' | 'unread' | 'archived'] !== 'boolean')) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'Invalid run update');
    }
    const now = this.now();
    const {run, events} = this.store.withWriteTransaction(() => {
      const current = this.requireRun(runId);
      const stopping = (req.archived === true && current.status !== 'archived') ||
        (req.status === 'paused' && current.status !== 'paused' && current.status !== 'archived' && current.status !== 'completed');
      const extraEvents: BoardDeltaEvent[] = [];
      const restoring = req.archived === false && current.status === 'archived';
      const reopeningCompleted = req.status === 'running' && current.status === 'completed';
      const resuming = req.status === 'running' && (current.status === 'paused' || current.status === 'completed');
      const presetForReopen = reopeningCompleted ? this.requirePreset(runId) : null;
      const reopenedStageId = presetForReopen
        ? (presetForReopen.mode === 'swarm'
            ? (presetForReopen.stages[0]?.id ?? null)
            : (presetForReopen.stages[presetForReopen.stages.length - 1]?.id ?? null))
        : current.currentStageId;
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
        ...(reopeningCompleted
          ? {
              currentStageId: reopenedStageId,
              stageEpoch: current.stageEpoch + 1,
              stageStartedSeq: Math.max(0, current.nextSeq - 1),
            }
          : {}),
        ...(req.title !== undefined ? {title: req.title.trim(), titleAuto: false} : {}),
        ...(req.pinned !== undefined ? {pinned: req.pinned} : {}),
        ...(req.unread !== undefined ? {unread: req.unread} : {})});
      const globalRevision = this.store.nextGlobalRevision();
      if (reopeningCompleted) {
        extraEvents.push(this.store.appendChange(runId, {
          type: 'StageAdvanced', runId, fromStageId: current.currentStageId, toStageId: run.currentStageId,
          stageEpoch: run.stageEpoch, stageStartedSeq: run.stageStartedSeq, runStatus: run.status,
          timestampMs: now, globalRevision,
        }, now));
      }
      if (stopping) {
        this.stopHostedWork(runId, now, globalRevision, extraEvents);
      }
      extraEvents.push(this.store.appendChange(runId, {type:'RunUpdated', runId, run, timestampMs:now, globalRevision}, now));
      return {run, events: extraEvents};
    });
    for (const event of events) this.emit(event);
    return {ok:true,run};
  }

  /** Retire worker deliveries in the transaction that stops the run. */
  stopHostedWork(runId: string, now: number, globalRevision: number, events: BoardDeltaEvent[]): void {
    this.store.prepare('DELETE FROM board_swarm_wait WHERE run_id=?').run(runId);
    this.store.retireHostedOutbox(runId, now);
    for (const member of this.store.listMembers(runId)) {
      if (member.executionMode === 'external' || (member.sessionState !== 'working' && member.materialization !== 'spawning')) continue;
      const updatedMember = this.store.updateMember(runId, member.roleId, {
        sessionState: member.participantKey ? 'idle' : 'offline',
        materialization: member.participantKey ? 'bound' : 'standby',
        currentActivity: null, updatedAtMs: now,
      });
      events.push(this.store.appendChange(runId, {
        type: 'MemberUpdated', runId, member: stripStoredMemberMeta(updatedMember), timestampMs: now, globalRevision,
      }, now));
    }
    this.store.afterCommit(() => this.doorbell.clearPendingForRun(runId));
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
      this.store.prepare('INSERT INTO board_workspaces(project_id,name,workspace_cwd,created_at_ms,updated_at_ms) VALUES(?,?,?,?,?)').run(project.projectId,req.name?.trim() ?? project.name,project.workspaceCwd,now,now);
      const offeredProjects = this.store.listWorkspaces();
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
      this.store.prepare('UPDATE board_workspaces SET name=?, pinned=?, archived=?, updated_at_ms=? WHERE project_id=?')
        .run(req.name?.trim() ?? current.name,(req.pinned ?? current.pinned) ? 1 : 0,(req.archived ?? current.archived) ? 1 : 0,now,projectId);
      const offeredProjects = this.store.listWorkspaces();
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
      this.store.prepare('DELETE FROM board_workspaces WHERE project_id=?').run(projectId);
      const offeredProjects = this.store.listWorkspaces();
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
      providers: structuredClone(this.providerCapabilities),
      offeredProjects: structuredClone(this.offeredProjects),
    };
  }

  /* ------------------------------------------------------------------------ */
  /* 2. board_start_run                                                       */
  /* ------------------------------------------------------------------------ */

  lookupStartRunIdempotency(req: BoardStartRunRequest, caller?: CallerContext): BoardStartRunResponse | null {
    validateStartRun(req);
    if (!req.callId) return null;
    const result = this.store.lookupIdempotentResponse<BoardStartRunResponse>(req.callId,
      resolvePrincipal(caller, req.bindCallerAs ?? undefined), 'board_start_run', startRunParamsHash(req));
    if (result.status === 'conflict') throw new BoardEngineError('IDEMPOTENCY_CONFLICT', result.message, { callId: req.callId });
    return result.status === 'hit' ? { ...result.response, idempotentReplay: true } : null;
  }

  startRun(
    req: BoardStartRunRequest,
    caller?: CallerContext,
    allocatedRunId?: string,
    originalRequestForIdempotency?: BoardStartRunRequest,
  ): BoardStartRunResponse {
    validateStartRun(req);
    for (const override of Object.values(req.rolesOverride ?? {})) normalizeReasoningEffort(override.reasoningEffort);
    if (req.bindCallerAs && caller?.participantKey === 'user') {
      throw new BoardEngineError(
        'NOT_AUTHOR',
        'User callers cannot bind themselves as a workflow role',
      );
    }

    const nowMs = this.now();
    const principal = resolvePrincipal(caller, req.bindCallerAs ?? undefined);
    const paramsHash = startRunParamsHash(originalRequestForIdempotency ?? req);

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

      const presetId = req.presetId ?? 'swarm-auto';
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
        this.store.prepare(`INSERT INTO board_workspaces(project_id,name,workspace_cwd,created_at_ms,updated_at_ms)
          VALUES(?,?,?,?,?) ON CONFLICT(project_id) DO UPDATE SET archived=0,updated_at_ms=excluded.updated_at_ms`)
          .run(project.projectId,project.name,project.workspaceCwd,nowMs,nowMs);
        committedEvents.push(this.store.appendChange(null,{type:'WorkspacesUpdated',workspaces:this.store.listWorkspaces(),timestampMs:nowMs,globalRevision:this.store.nextGlobalRevision()},nowMs));
      }
      const runId = allocatedRunId ?? `run_${crypto.randomBytes(6).toString('hex')}`;
      const firstStage = preset.stages[0] ?? null;
      const globalRevision = this.store.nextGlobalRevision();
      const cleanTitle = (req.title ?? '').trim();
      const cleanRequirement = (req.requirement ?? '').trim();
      const hasInitialSpec = Boolean(cleanRequirement || req.attachments?.length);
      const titleAuto = !cleanTitle;
      const resolvedTitle =
        cleanTitle ||
        (hasInitialSpec
          ? deriveFallbackSessionTitle(cleanRequirement, req.attachments)
          : DEFAULT_NEW_SESSION_TITLE);

      const run: BoardRun = {
        runId,
        projectId: project.projectId,
        workspaceCwd: project.workspaceCwd,
        title: resolvedTitle,
        titleAuto,
        presetId: preset.presetId,
        currentStageId: firstStage?.id ?? null,
        stageEpoch: 1,
        stageStartedSeq: 1,
        status: 'running',
        originSurface:
          req.originSurface ??
          (caller?.client ? `mcp:${caller.client}` : 'hub_sheet'),
        parentRunId: req.parentRunId ?? null,
        nextSeq: hasInitialSpec ? 2 : 1,
        autonomousWakesSinceUser: 0,
        maxAutonomousTurns: preset.maxAutonomousTurns,
        createdAtMs: nowMs,
        updatedAtMs: nowMs,
      };
      const swarmStyle = resolveSwarmStyle(preset);
      const requiredKind = swarmStyle ? profileKindForStyle(swarmStyle) : null;
      const allProfilesById = new Map(
        this.store.listRoleProfiles(true).map((profile) => [profile.roleId, profile]),
      );
      if (requiredKind) {
        const declaredCoordinator = preset.coordinatorRoleId ?? preset.stages[0]?.roleIds[0];
        if (declaredCoordinator) {
          const coordProfile = allProfilesById.get(declaredCoordinator);
          if (coordProfile && (coordProfile.kind ?? 'role') !== requiredKind) {
            throw new BoardEngineError(
              'INVALID_ARGUMENT',
              `Coordinator '@${declaredCoordinator}' (${coordProfile.kind ?? 'role'}) does not match swarmStyle '${swarmStyle}' (requires '${requiredKind}'); fix the workflow preset or role profile in Settings`,
            );
          }
        }
      }
      const candidateRoles = collectPresetRoleIds(preset).filter((roleId) => {
        if (!requiredKind) return true;
        const profile = allProfilesById.get(roleId);
        return !profile || (profile.kind ?? 'role') === requiredKind;
      });
      if (preset.mode === 'swarm' && preset.includeAllEnabledRoles) {
        for (const profile of this.store.listRoleProfiles(false)) {
          if (requiredKind && (profile.kind ?? 'role') !== requiredKind) {
            continue;
          }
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

        const isBoundCaller =
          Boolean(req.bindCallerAs) &&
          req.bindCallerAs === roleId &&
          Boolean(caller?.participantKey);
        const external = isBoundCaller && req.bindCallerExecutionMode === 'external';
        const effectiveClient: ClientKind =
          (external ? caller?.client : undefined) ?? override?.client ?? profile?.client ?? 'claude';

        const member: BoardRunMember = {
          runId,
          roleId,
          participantKey: isBoundCaller ? caller!.participantKey : null,
          effectiveClient,
          executionMode: external ? 'external' : 'host',
          modelSource: external ? req.bindCallerModelSource ?? null : null,
          awaitingExternalSeq: null,
          effectiveModel: external || (override && 'model' in override) ? override?.model ?? null : profile?.model ?? null,
          effectiveReasoningEffort: external || (override && 'reasoningEffort' in override)
            ? normalizeReasoningEffort(override?.reasoningEffort) : profile?.reasoningEffort ?? null,
          effectiveSandboxMode: override?.sandboxMode ?? profile?.sandboxMode ?? null,
          workspaceCwd: project.workspaceCwd,
          materialization: isBoundCaller ? 'bound' : 'standby',
          lastPulledSeq: isBoundCaller && hasInitialSpec ? 1 : 0,
          pointPulledSeqs: [],
          doorbellSeq: !external && isBoundCaller && hasInitialSpec ? 1 : 0,
          spawnRequestId: null,
          tokensTotal: 0,
          costMicrosUsd: 0,
          statusReason: null,
          sessionState: external ? 'idle' : isBoundCaller ? 'working' : 'offline',
          currentActivity: isBoundCaller ? (hasInitialSpec ? '已绑定需求规格 #1' : '已就绪，等待需求') : null,
          contextUsagePct: isBoundCaller ? 12 : 0,
          updatedAtMs: nowMs,
        };
        enrolledMembers.push(member);
      }

      if (req.bindCallerExecutionMode === 'external' && !enrolledMembers.some(m => m.executionMode === 'external')) {
        throw new BoardEngineError('INVALID_ARGUMENT', 'External execution requires an enrolled caller binding');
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

      let specPost: BoardPost | null = null;
      if (hasInitialSpec) {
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
          body: cleanRequirement,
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
        specPost = enrichPostForView(specStored, enrolledMembers, analysis);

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
      } else {
        run.unread = false;
        run.pinned = false;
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

      const spec = txResult.response.specPost;
      if (startupRecords.length > 0 && spec) {
        this.store.afterCommit(() => this.dispatchDoorbells(
          txResult.response.run.runId,
          startupRecords,
          {
            fromPostSeq: 1,
            fromRoleId: spec.authorRole,
            countTowardAutonomousBudget: false,
            emitFlights: true,
            badge: '启动',
          },
        ));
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
    return this.store.withReadTransaction(() => {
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
      const summaries = this.summariesFor(runs, nowMs).map(s => s.card);
      return {
        runs: summaries,
        total: summaries.length,
      };
    });
  }

  /* ------------------------------------------------------------------------ */
  /* 4. board_read                                                            */
  /* ------------------------------------------------------------------------ */

  read(req: BoardReadRequest = {}, caller?: CallerContext): BoardReadResponse {
    const runId = this.resolveRunId(req.runId, caller);
    const nowMs = this.now();
    const committedEvents: BoardDeltaEvent[] = [];

    const key = JSON.stringify([runId, caller?.participantKey, caller?.roleId, req.asRoleId, req.since, req.seqs, req.limit, req.relevantOnly]);
    let prepared: { stamp: string; resume: () => () => BoardReadResponse } | undefined;
    const read = (write: boolean): BoardReadResponse | (() => BoardReadResponse) | null => {
      if (write && prepared && this.store.readStamp().key === prepared.stamp) return prepared.resume();
      const stamp = write ? null : this.store.readStamp().key;
      const cached = this.emptyRead;
      if (cached && stamp === cached.stamp && key === cached.key && nowMs < cached.until) return structuredClone(cached.response);
      const run = this.requireRun(runId);
      const preset = this.requirePreset(run.runId);
      const members = this.store.listMembers(runId);
      // Restrict the optimization to contexts whose full-history dependencies are
      // proven absent. Re-evaluate inside the write transaction after a read miss.
      const pointCandidates = this.enablePointReadFastPath && req.seqs?.length && preset.mode === 'swarm' &&
        !members.some(m => m.pendingPullAckToken) && !this.store.hasDueExpiry(run, nowMs)
        ? this.store.listPointReadCandidates(run, req.seqs) : null;
      // A plain reply only needs its direct parent's author for recipient and
      // custody calculation. Ambiguous, nested or changed chains stay on the
      // full-history path; never infer a missing author.
      let pointContext: StoredBoardPost[] | null = null;
      if (pointCandidates) {
        const context = new Map(pointCandidates.map(p => [p.seq, p]));
        let simple = pointCandidates.every(p => p.rootSeq === p.seq &&
          p.supersedesSeq === null && p.supersededBySeq === null);
        for (const post of pointCandidates) {
          if (!simple || post.replyToSeq === null) continue;
          const parent = context.get(post.replyToSeq) ?? this.store.getPost(runId, post.replyToSeq);
          if ((post.status !== 'active' && post.status !== 'edited') || !parent || parent.seq >= post.seq ||
              (parent.status !== 'active' && parent.status !== 'edited') || parent.replyToSeq !== null ||
              parent.rootSeq !== parent.seq || parent.supersedesSeq !== null || parent.supersededBySeq !== null) {
            simple = false;
            break;
          }
          context.set(parent.seq, parent);
        }
        if (simple) pointContext = [...context.values()].sort((a, b) => a.seq - b.seq);
      }
      const rawPosts = pointContext ?? this.store.listPosts(runId);

      const { posts, expiredSeqs } = evaluateLazyExpiry(
        this.store,
        run,
        rawPosts,
        nowMs,
        write,
        committedEvents,
      );
      if (!write && expiredSeqs.length) return null;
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
      const matched: StoredBoardPost[] = [];
      const ancestors = new Map<number, number>();
      const pointSet = new Set(pointPulledSeqs);
      const tombstones: BoardReadTombstone[] = [];
      let returnedPullAckToken: string | undefined;

      const pending = member ? this.pendingBatch(member, posts, analysis, members, preset) : [];
      const requested = req.seqs?.length ? new Set(req.seqs) : null;
      const since = req.since ?? prevLastPulledSeq;
      const limit = req.limit && req.limit > 0 ? Math.floor(req.limit) : Infinity;
      const relevant = req.relevantOnly && member && !requested;
      const roles = relevant ? new Set(members.map(m => m.roleId)) : undefined;
      const templates = relevant ? new Map(members.map(m => [m.roleId, m.templateRoleId])) : undefined;
      const coordinator = relevant ? resolveSwarmCoordinatorRoleId(preset, members) : null;
      const swarmStyle = relevant ? resolveSwarmStyle(preset) : null;
      const external = relevant && member.executionMode === 'external' ? new Set(this.store.prepare(
        "SELECT target_seq FROM board_doorbell_outbox WHERE run_id=? AND role_id=? AND status='awaiting_external'"
      ).all(runId, member.roleId).map(row => Number(row.target_seq))) : null;
      const covered: number[] = [];
      for (const post of posts) {
        const include = requested ? requested.has(post.seq)
          : post.seq > since || (req.since === undefined && pending.includes(post.seq));
        if (!include) continue;
        if (!requested && matched.length >= limit) break;
        if (relevant && ((!pending.includes(post.seq) && (post.seq <= prevLastPulledSeq || pointSet.has(post.seq))) ||
            (!external?.has(post.seq) && !isRelevantPostForRole(post, member.roleId, analysis, coordinator, roles, templates?.get(post.authorRole), swarmStyle)))) continue;
        covered.push(post.seq);
        if (!analysis.isLiveLeaf(post)) {
          tombstones.push(formatTombstone(post, analysis));
          continue;
        }
        const ancestor = analysis.findPulledAncestorSeq(post, prevLastPulledSeq, pointSet);
        if (ancestor !== null) ancestors.set(post.seq, ancestor);
        matched.push(post);
      }

      const merged = member ? mergePointPulledSeqs(prevLastPulledSeq, pointPulledSeqs, covered) : null;
      if (member?.pendingPullAckToken && pending.length > 0 && pending.every(seq => covered.includes(seq))) {
        returnedPullAckToken = member.pendingPullAckToken;
      }
      const needsUpdate = !!(merged && member && (merged.lastPulledSeq !== prevLastPulledSeq ||
        merged.pointPulledSeqs.length !== pointPulledSeqs.length));

      const finish = (updatedMember: StoredBoardMember | null): BoardReadResponse => {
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
        const finalPosts = enrichPostsForView(matched, finalMembers, analysis, ancestors);
        const finalLastPulledSeq = updatedMember?.lastPulledSeq ?? prevLastPulledSeq;

        const response = {
          ok: true as const,
          runId,
          runStatus: run.status,
          currentStageId: run.currentStageId,
          stageEpoch: run.stageEpoch,
          roleId: resolvedRole,
          ...(run.swarmPlan ? { swarmPlan: run.swarmPlan } : {}),
          prevLastPulledSeq,
          lastPulledSeq: finalLastPulledSeq,
          latestSeq,
          ...(returnedPullAckToken ? { pullAckToken: returnedPullAckToken } : {}),
          posts: finalPosts,
          membersStatus: finalMembers.map(({ roleId, sessionState, currentActivity, executionMode }) =>
            ({ roleId, sessionState, currentActivity, executionMode })),
          tombstones,
          joinBarrierState,
          activeDecisions,
        };
        if (stamp && !pointCandidates && !matched.length && !tombstones.length && !returnedPullAckToken) {
          let until = Infinity;
          for (const p of posts) if ((p.status === 'active' || p.status === 'edited') && p.expiresAtMs !== null) until = Math.min(until, p.expiresAtMs);
          this.emptyRead = { key, stamp, until, response: structuredClone(response) };
        }
        return response;
      };

      // The prepared continuation owns only this call's immutable snapshot. A
      // stamp mismatch after BEGIN IMMEDIATE discards it and recomputes in the
      // write transaction, including expiry and all routing/custody decisions.
      const commit = (): (() => BoardReadResponse) => {
        let updatedMember: StoredBoardMember | null = null;
        if (needsUpdate && member && merged) {
          const globalRevision = this.store.nextGlobalRevision();
          if (member.executionMode === 'external') {
            this.store.archiveExternalPull(runId, member.roleId, merged.lastPulledSeq, merged.pointPulledSeqs, nowMs);
          }
          updatedMember = this.store.updateMember(runId, member.roleId, {
            lastPulledSeq: merged.lastPulledSeq, pointPulledSeqs: merged.pointPulledSeqs, updatedAtMs: nowMs,
          });
          committedEvents.push(this.store.appendChange(runId, {
            type: 'MemberPulled', globalRevision, timestampMs: nowMs, runId,
            roleId: member.roleId, prevLastPulledSeq, lastPulledSeq: merged.lastPulledSeq, sweptSeqs: merged.sweptSeqs,
          }, nowMs));
          if (member.executionMode === 'external' || merged.pointPulledSeqs.length || pointPulledSeqs.length) {
            committedEvents.push(this.store.appendChange(runId, {
              type: 'MemberUpdated', globalRevision, timestampMs: nowMs, runId,
              member: stripStoredMemberMeta(updatedMember),
            }, nowMs));
          }
        }
        return () => finish(updatedMember);
      };
      if (needsUpdate && !write) {
        prepared = { stamp: stamp!, resume: commit };
        return null;
      }
      return write ? commit() : finish(null);
    };
    const result = this.store.withReadTransaction(() => read(false)) ??
      this.store.withWriteTransaction(() => read(true)!);
    const response = typeof result === 'function' ? result() : result;

    for (const ev of committedEvents) {
      this.emit(ev);
    }

    return response;
  }

  /* ------------------------------------------------------------------------ */
  /* 5. board_post                                                            */
  /* ------------------------------------------------------------------------ */

  private lookupPostReceipt(req: BoardPostRequest, principal: string, paramsHash: string): BoardPostResponse | null {
    if (!req.callId) return null;
    const lookup = this.store.lookupIdempotentResponse<BoardPostResponse>(req.callId, principal, 'board_post', paramsHash);
    if (lookup.status === 'conflict') {
      return { posted: false, code: 'IDEMPOTENCY_CONFLICT', message: lookup.message, callId: req.callId };
    }
    return lookup.status === 'hit' ? { ...lookup.response, idempotentReplay: true } as BoardPostResponse : null;
  }

  /** Check authorship and replay before a transport reads files outside SQLite. */
  preparePost(req: BoardPostRequest, caller?: CallerContext): { run: BoardRun; replay: BoardPostResponse | null } {
    validatePost(req);
    const principal = resolvePrincipal(caller, req.asRoleId);
    const runId = this.resolveMutationRun(req, caller, principal, 'board_post');
    const run = this.requireRun(runId);
    this.resolveCallerRoleId(req.asRoleId, caller, this.store.listMembers(runId));
    const replay = this.lookupPostReceipt(req, principal, postParamsHash(req, runId));
    return { run, replay };
  }

  lookupPostIdempotency(req: BoardPostRequest, caller?: CallerContext): BoardPostResponse | null {
    return this.preparePost(req, caller).replay;
  }

  editSwarmPlan(runId: string, edit: SwarmPlanEdit, callId: string): BoardPostResponse {
    const preset = this.requirePreset(runId);
    const lead = resolveSwarmCoordinatorRoleId(preset, this.store.listMembers(runId));
    if (!lead || preset.mode !== 'swarm' || !Number.isSafeInteger(edit.expectedPlanSeq)
        || typeof edit.reason !== 'string' || !edit.reason.trim() || !callId?.trim()) {
      throw new BoardEngineError('INVALID_ARGUMENT', '需要 Swarm 任务、规划版本、变更依据和请求 ID');
    }
    const reason = edit.reason.trim();
    return this.commitPost({ runId, kind: 'note', mentions: ['@' + lead], callId,
      text: (edit.groups ? '用户已调整任务规划，请核对现有派工并按需调整，不要重复派工。' : '用户要求重新规划，请保留已完成历史和锁定项。') + '\n' + reason,
    }, { participantKey: 'user' }, { ...edit, reason });
  }

  post(req: BoardPostRequest, caller?: CallerContext): BoardPostResponse {
    return this.commitPost(req, caller);
  }

  private commitPost(req: BoardPostRequest, caller?: CallerContext, edit?: SwarmPlanEdit): BoardPostResponse {
    validatePost(req);
    const principal = resolvePrincipal(caller, req.asRoleId);
    const runId = this.resolveMutationRun(req, caller, principal, 'board_post');
    const nowMs = this.now();
    const paramsHash = edit
      ? hashCallParams({ runId, action: 'editPlan', expectedPlanSeq: edit.expectedPlanSeq, reason: edit.reason, groups: edit.groups })
      : postParamsHash(req, runId);

    const committedEvents: BoardDeltaEvent[] = [];
    let releasedCoordinator: string | null = null;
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
      const replay = this.lookupPostReceipt(req, principal, paramsHash);
      if (replay) {
        isReplay = true;
        return replay;
      }

      if (run.status === 'archived') throw new BoardEngineError('INVALID_ARGUMENT', 'Cannot post to an archived run');
      const preset = this.requirePreset(run.runId);
      const allRoles = this.store.listRoleProfiles(true);
      // An ordinary note needs the current barrier and reply author, not earlier message bodies.
      const needsHistory = req.statusTag || req.kind === 'status' || req.supersedes !== undefined || this.store.hasDueExpiry(run, nowMs);
      const rawPosts = needsHistory ? this.store.listPosts(runId) : this.store.listBarrierPosts(run, req.replyTo);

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

      const previousStatus = req.kind === 'status' && req.supersedes === undefined
        ? findPreviousStatusPostInStage(posts, authorRole, run.stageStartedSeq, run.stageEpoch)
        : null;
      const { mentions, explicitMentions, summary } = this.normalizePostRoute(preset, members, analysis, {
        authorRole, stageEpoch: run.stageEpoch, taskId: req.taskId, statusTag: req.statusTag ?? null,
        replyToSeq: req.replyTo ?? null, supersedesSeq: req.supersedes ?? previousStatus?.seq ?? null,
        mentions: extractMentions(req.text, req.mentions), explicitMentions: req.mentions !== undefined,
        summary: req.summary ?? null, body: req.text,
      });
      const clones: StoredBoardMember[] = [];
      if (preset.mode === 'swarm') {
        const coordinator = resolveSwarmCoordinatorRoleId(preset, members);
        for (const token of mentions) {
          const roleId = token.startsWith('@') ? token.slice(1).toLowerCase() : '';
          if (members.some(m => m.roleId === roleId) || allRoles.some(r => r.roleId === roleId) || clones.some(m => m.roleId === roleId)) continue;
          const match = /^([a-z0-9][a-z0-9_-]{0,20})-([1-6])$/.exec(roleId);
          if (!match) continue;
          const profile = allRoles.find(r => r.roleId === match[1]);
          if (!profile) continue;
          const base = members.find(m => m.roleId === match[1]);
          if (!profile.enabled || !base || (authorRole !== 'user' && authorRole !== coordinator)) {
            throw new BoardEngineError('INVALID_ARGUMENT', `Cannot create role instance @${roleId}`);
          }
          if (members.filter(m => m.templateRoleId).length + clones.length >= 12) {
            throw new BoardEngineError('INVALID_ARGUMENT', 'Run role instance limit reached');
          }
          clones.push({ ...base, roleId, templateRoleId: base.roleId, participantKey: null,
            executionMode: 'host', modelSource: null, awaitingExternalSeq: null,
            materialization: 'standby', lastPulledSeq: 0, pointPulledSeqs: [], doorbellSeq: 0,
            spawnRequestId: null, tokensTotal: 0, costMicrosUsd: 0, statusReason: null,
            sessionState: 'offline', currentActivity: null, contextUsagePct: 0, appliedReasoningEffort: undefined,
            pendingPullAckToken: null, pendingPullAckSeqs: [], updatedAtMs: nowMs });
        }
      }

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
      if (req.waitFor && req.expectedStageEpoch !== undefined && req.expectedStageEpoch !== run.stageEpoch) {
        return { posted: false, code: 'STALE_STAGE', message: 'The dispatch stage has changed',
          runId, expectedStageEpoch: req.expectedStageEpoch, currentStageEpoch: run.stageEpoch, currentStageId: run.currentStageId };
      }
      if (req.statusTag) {
        if (req.expectedStageEpoch === undefined) throw new BoardEngineError('INVALID_ARGUMENT', 'expectedStageEpoch is required for status changes');
        if (req.expectedStageEpoch !== run.stageEpoch) {
          return { posted: false, code: 'STALE_STAGE', message: 'The workflow stage has changed',
            runId, expectedStageEpoch: req.expectedStageEpoch, currentStageEpoch: run.stageEpoch, currentStageId: run.currentStageId };
        }
        const stage = preset.stages.find(s => s.id === run.currentStageId);
        const allowedInStage = preset.mode === 'swarm' ? Boolean(member) : Boolean(stage?.roleIds.includes(authorRole));
        const allowInFlightSwarmSpecialist =
          run.status === 'waiting_decision' &&
          preset.mode === 'swarm' &&
          Boolean(member) &&
          authorRole !== resolveSwarmCoordinatorRoleId(preset, members);
        if ((run.status !== 'running' && !allowInFlightSwarmSpecialist) || !member || !allowedInStage) {
          throw new BoardEngineError('INVALID_ARGUMENT', 'Status change requires an active role in the running stage');
        }
      }
      if ((req.statusTag === 'done' || req.statusTag === 'approved') && member) {
        const pending = this.pendingBatch(member, posts, analysis, members, preset);
        const unconfirmed = req.pullAckToken !== member.pendingPullAckToken ? pending : [];
        const swarmCoordinatorId = resolveSwarmCoordinatorRoleId(preset, members);
        const unread = collectUnreadRelevantPosts(posts, members, member, analysis, swarmCoordinatorId, resolveSwarmStyle(preset));
        if (unconfirmed.length || unread.length) {
          const batch = [...new Set([...unconfirmed, ...unread.map(p => p.seq)])].sort((a,b) => a-b);
          const token = unread.length || !member.pendingPullAckToken ? mintPullAckToken() : member.pendingPullAckToken;
          const merged = mergePointPulledSeqs(member.lastPulledSeq, member.pointPulledSeqs, batch);
          if (member.executionMode === 'external') {
            this.store.archiveExternalPull(runId, authorRole, merged.lastPulledSeq, merged.pointPulledSeqs, nowMs);
          }
          const updated = this.store.updateMember(runId, authorRole, {
            lastPulledSeq: merged.lastPulledSeq, pointPulledSeqs: merged.pointPulledSeqs,
            pendingPullAckToken: token, pendingPullAckSeqs: batch, updatedAtMs: nowMs,
          });
          const readers = members.map(m => m.roleId === authorRole ? updated : m);
          const priorPoints = new Set(member.pointPulledSeqs);
          const rejection: UnreadBoardUpdatesResult = {
            posted: false, code: 'UNREAD_BOARD_UPDATES', runId,
            message: 'Review the enclosed updates, then retry with the returned token and a new callId.',
            lastPulledSeq: merged.lastPulledSeq, pullAckToken: token,
            unreadPosts: batch.map(seq => {
              const p = analysis.bySeq.get(seq)!;
              const ancestor = analysis.findPulledAncestorSeq(p, member.lastPulledSeq, priorPoints);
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
      } else if (previousStatus) {
        supersedesSeq = previousStatus.seq;
        rootSeq = previousStatus.rootSeq;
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

      for (const clone of clones) {
        this.store.insertMember(clone);
        members.push(clone);
        committedEvents.push(this.store.appendChange(runId, { type: 'MemberUpdated', runId, member: stripStoredMemberMeta(clone),
          globalRevision, timestampMs: nowMs }, nowMs));
      }

      const previouslyUnread = run.unread;
      const reopenedFromCompleted = authorRole === 'user' && run.status === 'completed';
      const prevStageIdBeforeReopen = run.currentStageId;
      const reopenedStageId = reopenedFromCompleted
        ? (preset.mode === 'swarm'
            ? (preset.stages[0]?.id ?? null)
            : (preset.stages[preset.stages.length - 1]?.id ?? null))
        : run.currentStageId;
      const swarmCoordinator = resolveSwarmCoordinatorRoleId(preset, members);
      const version = run.swarmPlan?.updatedBySeq ?? 0;
      const groups = edit?.groups === undefined ? run.swarmPlan?.groups : edit.groups;
      const incoming = edit && groups !== undefined && (edit.groups !== undefined || groups.length) ? {
        goal: run.swarmPlan?.goal ?? run.title, groups, changeReason: edit.reason, expectedPlanSeq: edit.expectedPlanSeq,
      } : req.swarmPlan;
      const assigned = authorRole === swarmCoordinator && this.computeDoorbellTargetsAfterPost({
        run, preset, members, authorRole, statusTag: req.statusTag, mentions, explicitMentions,
        replyToAuthorRole: req.replyTo == null ? null : analysis.bySeq.get(req.replyTo)?.authorRole,
      }).length > 0;
      const protectedDispatch = assigned && !!run.swarmPlan && !incoming;
      if ((edit && edit.expectedPlanSeq !== version) ||
          (req.expectedPlanSeq !== undefined && req.expectedPlanSeq !== version) ||
          (protectedDispatch && req.expectedPlanSeq === undefined)) {
        throw new BoardEngineError('INVALID_ARGUMENT', '请读取最新规划并带上 expectedPlanSeq=' + version + ' 后再提交');
      }
      if (assigned && (run.swarmPlan || incoming) && !req.callId?.trim()) {
        throw new BoardEngineError('INVALID_ARGUMENT', '规划派工需要唯一 callId，重试请沿用原请求 ID');
      }
      if ((edit || incoming !== undefined) && (run.status !== 'running' && run.status !== 'waiting_decision')) {
        throw new BoardEngineError('INVALID_ARGUMENT', '请先恢复会话再修改规划');
      }
      // A replan request predating the first tree must also fence an in-flight coordinator.
      // An empty snapshot reserves the version without inventing any work groups.
      let nextSwarmPlan: BoardRun['swarmPlan'] = edit && edit.groups === undefined && !run.swarmPlan?.groups.length
        ? { goal: run.swarmPlan?.goal ?? run.title, groups: [], changeReason: edit.reason,
          updatedBySeq: seq, updatedAtMs: nowMs } : null;
      if (incoming !== undefined) {
        if (preset.mode !== 'swarm' || (!edit && authorRole !== swarmCoordinator)) {
          throw new BoardEngineError('NOT_AUTHOR', '只有当前 Swarm 主导人或用户通过调整计划入口可以修改规划');
        }
        try {
          nextSwarmPlan = revisePlan(incoming, run.swarmPlan, new Set(members.map(m => m.roleId)),
            !!edit, seq, nowMs);
        } catch (error) {
          throw new BoardEngineError('INVALID_ARGUMENT', (error as Error).message);
        }
      }
      if (req.taskId !== undefined && !tasks(nextSwarmPlan ?? run.swarmPlan).some(t => t.id === req.taskId)) {
        throw new BoardEngineError('INVALID_ARGUMENT', '任务 ID 不属于当前规划');
      }
      if (nextSwarmPlan && swarmCoordinator &&
          this.withdrawAssignments(run, nextSwarmPlan, swarmCoordinator, members, globalRevision, nowMs, committedEvents)) {
        releasedCoordinator = this.releaseSwarmWait(run);
      }
      const autoTitlePatch = (() => {
        if (!run.titleAuto) return null;
        if (authorRole === 'user' && run.nextSeq === 1) {
          const fallbackTitle = deriveFallbackSessionTitle(req.text, req.attachments);
          return fallbackTitle !== run.title ? { title: fallbackTitle } : null;
        }
        if (authorRole !== 'user' && req.sessionTitle) {
          const proposed = normalizeSessionTitle(req.sessionTitle);
          if (proposed) return { title: proposed, titleAuto: false };
        }
        return null;
      })();
      run = this.store.updateRun(runId, {
        nextSeq: seq + 1, unread: authorRole !== 'user',
        ...(authorRole === 'user' ? { autonomousWakesSinceUser: 0 } : {}),
        ...(reopenedFromCompleted
          ? {
              status: 'running' as const,
              currentStageId: reopenedStageId,
              stageEpoch: run.stageEpoch + 1,
              stageStartedSeq: seq,
            }
          : {}),
        ...(nextSwarmPlan ? { swarmPlan: nextSwarmPlan } : {}),
        ...(autoTitlePatch ?? {}),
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
        ...(req.taskId ? { taskId: req.taskId } : {}),
        ...(nextSwarmPlan ? { planSnapshot: nextSwarmPlan } : {}),
        summary,
        mentions,
        explicitMentions,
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
        Object.assign(member, updatedMember);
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

      if (supersedesSeq !== null) {
        Object.assign(analysis.bySeq.get(supersedesSeq)!, { status: 'superseded', supersededBySeq: seq, globalRevision, updatedAtMs: nowMs });
      }
      posts.push(storedPost);
      const analysisAfter = supersedesSeq === null ? analysis : analyzeSupersedeChains(posts);
      if (supersedesSeq === null) {
        analysis.bySeq.set(seq, storedPost);
        analysis.leafBySeq.set(seq, storedPost);
      }
      const createdPost = enrichPostForView(
        analysisAfter.bySeq.get(seq)!,
        members,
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
        posts,
        members,
        analysisAfter,
      );

      if (run.status === 'running' && req.statusTag === 'changes-requested') {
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
            posts,
            members,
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
              posts,
              members,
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

            const gateAnalysis = analyzeSupersedeChains([gateStored]);
            const gatePost = enrichPostForView(
              gateStored,
              members,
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

      if (reopenedFromCompleted) {
        committedEvents.push(this.store.appendChange(runId, {
          type: 'StageAdvanced', globalRevision, timestampMs: nowMs, runId,
          fromStageId: prevStageIdBeforeReopen, toStageId: run.currentStageId,
          stageEpoch: run.stageEpoch, stageStartedSeq: run.stageStartedSeq, runStatus: run.status,
        }, nowMs));
      }
      const doorbellTargets = this.computeDoorbellTargetsAfterPost({
        run,
        preset,
        members,
        authorRole,
        statusTag: req.statusTag,
        mentions,
        explicitMentions,
        replyToAuthorRole: req.replyTo == null ? null : analysis.bySeq.get(req.replyTo)?.authorRole,
        stageAdvanced,
      });
      const coordinatorStopped = run.status === 'running' && authorRole === swarmCoordinator &&
        req.statusTag === 'blocked' && doorbellTargets.length === 0;
      if (coordinatorStopped) run = this.store.updateRun(runId, { status: 'paused' });
      if (coordinatorStopped || stageAdvanced?.runStatus === 'completed') {
        this.stopHostedWork(runId, nowMs, globalRevision, committedEvents);
      }
      if (coordinatorStopped || previouslyUnread !== run.unread || nextSwarmPlan !== null || reopenedFromCompleted || autoTitlePatch !== null) {
        committedEvents.push(this.store.appendChange(runId, { type: 'RunUpdated', runId, run,
          globalRevision: this.store.getGlobalRevision(), timestampMs: nowMs }, nowMs));
      }

      const wait = this.applySwarmWait(run, swarmCoordinator, storedPost, member, doorbellTargets, req.waitFor);
      if (wait === 'released') releasedCoordinator = swarmCoordinator;
      if (doorbellTargets.length > 0) {
        doorbellDispatch = {
          records: this.queueDoorbells(run, doorbellTargets, seq, authorRole !== 'user',
            preset.mode !== 'swarm' && stageAdvanced?.toStageId ? 'stage_handoff' : undefined),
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
        doorbellTargets: wait === 'held' ? doorbellTargets.filter(id => id !== swarmCoordinator) : doorbellTargets,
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

    if (!isReplay) this.store.afterCommit(() => {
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
      if (releasedCoordinator) this.doorbell.recover(runId, releasedCoordinator);
    });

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

    if (req.sessionTitle !== undefined && typeof req.sessionTitle !== 'string') {
      throw new BoardEngineError('INVALID_ARGUMENT', 'sessionTitle must be a string');
    }

    const whyAsking = typeof req.whyAsking === 'string' ? req.whyAsking.trim() : '';
    const principal = resolvePrincipal(caller, req.asRoleId);
    const runId = this.resolveMutationRun(req, caller, principal, 'board_ask_user');
    const nowMs = this.now();
    const paramsHash = hashCallParams({
      runId,
      question: req.question.trim(),
      ...(req.taskId !== undefined ? { taskId: req.taskId } : {}),
      whyAsking,
      options: req.options,
      multiSelect: req.multiSelect ?? false,
      freeformAllowed: req.freeformAllowed ?? true,
      category: req.category ?? 'ambiguity',
      targetRoleIds: req.targetRoleIds,
      ...(req.sessionTitle !== undefined ? { sessionTitle: req.sessionTitle } : {}),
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
      if (req.taskId !== undefined && !tasks(run.swarmPlan).some(t => t.id === req.taskId)) {
        throw new BoardEngineError('INVALID_ARGUMENT', '任务 ID 不属于当前规划');
      }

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
      const askTitlePatch =
        run.titleAuto && authorRole !== 'user' && req.sessionTitle
          ? (() => {
              const proposed = normalizeSessionTitle(req.sessionTitle);
              return proposed ? { title: proposed, titleAuto: false } : null;
            })()
          : null;

      const updatedRun = this.store.updateRun(runId, {
        nextSeq: seq + 1,
        status: nextStatus,
        unread: authorRole !== 'user',
        ...(askTitlePatch ?? {}),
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
        ...(req.taskId ? { taskId: req.taskId } : {}),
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

      const analysis = analyzeSupersedeChains([stored]);
      const post = enrichPostForView(stored, members, analysis);
      const decision: ActiveDecision = {
        decisionId,
        runId,
        runTitle: updatedRun.title,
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
    edit?: Pick<StoredBoardPost, 'mentions' | 'explicitMentions' | 'summary' | 'body'>;
  }):
    | { status: 'hit'; response: T }
    | { status: 'pulled'; response: AlreadyPulledError }
    | { status: 'ready'; analysis: ReturnType<typeof analyzeSupersedeChains>; members: StoredBoardMember[]; post: StoredBoardPost; route?: PostRoute } {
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

    const route = params.edit
      ? this.normalizePostRoute(this.requirePreset(params.runId), members, analysis, { ...post, ...params.edit })
      : undefined;

    if (route) {
      const disabledRoleIds = findDisabledMentionedRoles(
        route.mentions,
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
    if (route) {
      custody.pulledByRoleIds = [
        ...new Set([
          ...custody.pulledByRoleIds,
          ...getPulledByTargetRoleIds(
            { ...post, ...route },
            members,
            post.replyToSeq === null ? null : analysis.bySeq.get(post.replyToSeq)?.authorRole,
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

    return { status: 'ready', analysis, members, post, route };
  }

  edit(req: BoardEditRequest, caller?: CallerContext): BoardEditResponse {
    if (req.mentions !== undefined && (!Array.isArray(req.mentions) || !req.mentions.every(id => typeof id === 'string'))) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'mentions must be an array of role IDs');
    }
    if (typeof req.text !== 'string' || !req.text.trim()) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'text is required');
    }
    if (req.summary != null && (typeof req.summary !== 'string' || req.summary.length > 280)) {
      throw new BoardEngineError('INVALID_ARGUMENT', 'summary must be at most 280 characters');
    }

    const principal = resolvePrincipal(caller, req.asRoleId);
    const runId = this.resolveMutationRun(req, caller, principal, 'board_edit');
    const nowMs = this.now();
    const paramsHash = hashCallParams({
      runId,
      seq: req.seq,
      ...(req.expectedPlanSeq !== undefined ? { expectedPlanSeq: req.expectedPlanSeq } : {}),
      ...(req.mentions !== undefined ? { mentions: req.mentions } : {}),
      text: req.text.trim(),
      ...(req.summary != null ? { summary: req.summary } : {}),
      asRoleId: req.asRoleId ?? null,
    });
    const committedEvents: BoardDeltaEvent[] = [];
    let editRecords: OutboxRecord[] = [];

    const response = this.store.withWriteTransaction((): BoardEditResponse => {
      const prior = this.store.getPost(runId, req.seq);
      const newMentions = extractMentions(req.text, req.mentions ?? (prior?.explicitMentions ? prior.mentions : undefined));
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
        edit: { mentions: newMentions, explicitMentions: req.mentions !== undefined || Boolean(prior?.explicitMentions),
          summary: req.summary ?? null, body: req.text },
      });
      if (prep.status !== 'ready') return prep.response;

      const { mentions: effectiveMentions, explicitMentions, summary } = prep.route!;
      const globalRevision = this.store.nextGlobalRevision();
      const updatedStored = this.store.updatePost(runId, req.seq, {
        body: req.text.trim(),
        summary,
        mentions: effectiveMentions, explicitMentions,
        status: 'edited',
        globalRevision,
        updatedAtMs: nowMs,
      });

      const analysisAfter = prep.analysis;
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

      const run = this.requireRun(runId);
      const preset = this.requirePreset(runId);
      const targets = this.computeDoorbellTargetsAfterPost({ run, preset, members: prep.members,
        authorRole: updatedStored.authorRole, statusTag: updatedStored.statusTag, mentions: effectiveMentions, explicitMentions,
        replyToAuthorRole: updatedStored.replyToSeq === null ? null : analysisAfter.bySeq.get(updatedStored.replyToSeq)?.authorRole });
      const previousTargets = this.computeDoorbellTargetsAfterPost({ run, preset, members: prep.members,
        authorRole: prep.post.authorRole, statusTag: prep.post.statusTag, mentions: prep.post.mentions, explicitMentions: prep.post.explicitMentions,
        replyToAuthorRole: prep.post.replyToSeq === null ? null : analysisAfter.bySeq.get(prep.post.replyToSeq)?.authorRole });
      if (run.swarmPlan && updatedStored.authorRole === resolveSwarmCoordinatorRoleId(preset, prep.members)
          && (targets.length || previousTargets.length)) {
        const expected = run.swarmPlan.updatedBySeq ?? 0;
        if (req.expectedPlanSeq !== expected || !req.callId?.trim()) {
          throw new BoardEngineError('INVALID_ARGUMENT', '编辑派工需要 callId 和最新 expectedPlanSeq=' + expected);
        }
      }
      if (targets.length !== previousTargets.length || previousTargets.some(id => !targets.includes(id))) {
        // A decision resume may have explicit recipients beyond the author mentioned in its reply.
        const retired = this.store.prepare(`UPDATE board_doorbell_outbox SET status='delivered', lease_until_ms=NULL, lease_token=NULL, delivered_at_ms=?
          WHERE run_id=? AND target_seq=? AND status IN ('pending','awaiting_external')
            AND (trigger_seqs_json IS NULL OR json_array_length(trigger_seqs_json)=1)
            AND role_id NOT IN (SELECT value FROM json_each(?)) AND kind IN ('spawn','doorbell','edit_redelivery','decision_resume')
          RETURNING role_id`).all(nowMs, runId, req.seq, JSON.stringify(targets));
        // Multi-trigger batches stay intact. Claim and pre-send checks resolve each edited post's current route.
        for (const member of prep.members) {
          if (member.executionMode === 'external' && retired.some(row => row.role_id === member.roleId))
            committedEvents.push(this.externalNoticeChange(runId, member.roleId, nowMs));
        }
      }
      for (const roleId of targets) {
        if (updatedStored.withdrawnRoleIds?.includes(roleId)) continue;
        const member = prep.members.find(m => m.roleId === roleId)!;
        if (member.lastPulledSeq >= req.seq || member.pointPulledSeqs.includes(req.seq)) continue;
        const pending = this.store.prepare("SELECT event_id FROM board_doorbell_outbox WHERE run_id=? AND role_id=? AND target_seq=? AND (status='awaiting_external' OR (kind='edit_redelivery' AND status='pending')) LIMIT 1")
          .get(runId, roleId, req.seq) as {event_id: string} | undefined;
        if (!pending) editRecords.push(this.store.enqueueOutbox({ runId, roleId, targetSeq: req.seq,
          kind: 'edit_redelivery', nowMs, countTowardAutonomousBudget: false,
          payloadText: formatDoorbellText({ runId, runTitle: run.title, roleId, throughSeq: req.seq, lastPulledSeq: member.lastPulledSeq }) }));
      }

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

    if (editRecords.length) this.dispatchDoorbells(runId, editRecords, { fromPostSeq: req.seq,
      fromRoleId: response.ok ? response.post.authorRole : 'user', countTowardAutonomousBudget: false, emitFlights: false });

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

        // The notice was withdrawn, not delivered. A null delivery time lets undo restore exactly those rows.
        const retired = this.store.prepare(`UPDATE board_doorbell_outbox SET status='delivered', delivered_at_ms=NULL
          WHERE run_id=? AND target_seq=? AND status='awaiting_external' AND kind<>'stage_handoff' RETURNING role_id`).all(runId, req.seq);
        for (const roleId of new Set(retired.map(row => String(row.role_id)))) {
          committedEvents.push(this.externalNoticeChange(runId, roleId, nowMs));
        }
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

        if (isPostExpired(post, run, nowMs)) {
          return {
            ok: false,
            code: 'UNDO_WINDOW_EXPIRED',
            message: `Post #${req.seq} has already expired and cannot be restored`,
          };
        }

        const parent = post.replyToSeq === null ? null : this.store.getPost(req.runId, post.replyToSeq);
        const pulledBy = getPulledByTargetRoleIds(post, members, parent?.authorRole);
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

        const analysis = analyzeSupersedeChains([restored]);
        if (parent) analysis.bySeq.set(parent.seq, parent);
        const restoredPost = enrichPostForView(restored, members, analysis);
        const revived = this.store.prepare(`UPDATE board_doorbell_outbox SET status='awaiting_external'
          WHERE run_id=? AND target_seq=? AND status='delivered' AND delivered_at_ms IS NULL RETURNING role_id`).all(req.runId, req.seq);
        for (const roleId of new Set(revived.map(row => String(row.role_id)))) {
          committedEvents.push(this.externalNoticeChange(req.runId, roleId, nowMs));
        }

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
    return run ? this.loadRunDetail(run, this.store.listMembers(runId)) : null;
  }

  /** Read one explicit history window and its event watermark in the same snapshot. */
  getRunPage(runId: string, options: RunPageOptions = {}): RunPage | null {
    return this.store.withReadTransaction(() => {
      const run = this.store.getRun(runId);
      if (!run) return null;
      const limit = Number.isFinite(options.limit) ? Math.max(1, Math.min(200, Math.floor(options.limit!))) : 50;
      const before = Number.isSafeInteger(options.beforeSeq) && options.beforeSeq! > 0 ? options.beforeSeq : undefined;
      const around = Number.isSafeInteger(options.aroundSeq) && options.aroundSeq! > 0 ? options.aroundSeq : undefined;
      const seqs = this.store.listPageSeqs(runId, limit, before, around);
      const preset = this.requirePreset(runId);
      const members = this.store.listMembers(runId);
      const now = this.now();
      const candidates = preset.mode === 'swarm' && !this.store.hasDueExpiry(run, now)
        ? this.store.listPageCandidates(run, seqs) : null;
      const simple = candidates && candidates.every(p => p.replyToSeq === null &&
        p.supersedesSeq === null && p.supersededBySeq === null);
      const detail = this.loadRunDetail(run, members, now, simple ? candidates : undefined);
      const windowSeqs = new Set(seqs);
      const pinnedSeqs = new Set([1, ...detail.activeDecisions.map(d => d.seq)]);
      const window = detail.posts.filter(p => windowSeqs.has(p.seq));
      const hasOlder = seqs.length > 0 && !!this.store.prepare(
        'SELECT 1 FROM board_posts WHERE run_id=? AND seq<? LIMIT 1').get(runId, seqs[0]);
      return {
        detail: { ...detail, posts: window },
        pinnedPosts: detail.posts.filter(p => pinnedSeqs.has(p.seq) && !windowSeqs.has(p.seq)),
        beforeSeq: hasOlder ? seqs[0] : null,
        latestSeq: Number(this.store.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM board_posts WHERE run_id=?').get(runId)!.seq),
        revision: this.store.getLatestChangeRevision(),
      };
    });
  }

  /** Opt-in paged bootstrap; legacy bootstrap still returns a full RunDetail. */
  getPagedBootstrap(activeRunId?: string): Omit<AtomicBoardSnapshot, 'activeRunDetail'> & { activeRunPage: RunPage | null } {
    return this.store.withReadTransaction(() => {
      const now = this.now();
      const allRuns = this.store.listRuns();
      const target = activeRunId ? allRuns.find(r => r.runId === activeRunId) : allRuns.find(r => r.status === 'running') ?? allRuns[0];
      const grouped = this.store.listAllMembersGrouped(now);
      const activeRunPage = target ? this.getRunPage(target.runId) : null;
      // The summary query remains global and must not derive statistics from a page.
      const { dispatcher, runs } = this.computeDispatcherData(allRuns, this.offeredProjects, undefined, grouped, now);
      const bound = [...grouped.values()].flat().filter(m => m.materialization === 'bound' && m.participantKey);
      const projection = this.buildProjection(dispatcher, bound);
      return {
        revision: this.store.getLatestChangeRevision(), globalRevision: this.store.getGlobalRevision(),
        workflows: this.store.listWorkflowPresets(), roles: this.store.listRoleProfiles(true),
        providers: structuredClone(this.providerCapabilities), offeredProjects: structuredClone(this.offeredProjects),
        dispatcher, runs, activeRunPage, projection,
        standaloneSessions: this.doorbell.getStandaloneSessions(projection.quietSessionIds),
      };
    });
  }

  private loadRunDetail(run: BoardRun, members: StoredBoardMember[], now = this.now(), selectedPosts?: StoredBoardPost[]): RunDetail {
    const runId = run.runId;
    const preset = this.requirePreset(runId);
    const rawPosts = selectedPosts ?? this.store.listPosts(runId);

    const { posts } = evaluateLazyExpiry(
      this.store,
      run,
      rawPosts,
      now,
      false,
    );
    const analysis = analyzeSupersedeChains(posts);
    const enrichedPosts = enrichPostsForView(posts, members, analysis);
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
        ...this.recoveryPlan(run, members, posts.length, joinBarrierState, preset.mode === 'swarm', now).fields,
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
    return this.store.withReadTransaction(() => this.computeDispatcherData().dispatcher);
  }

  private computeDispatcherData(allRuns = this.store.listRuns(), projects = this.offeredProjects, detail?: RunDetail, grouped?: Map<string, StoredBoardMember[]>, nowMs = this.now()): {
    dispatcher: DispatcherSummary;
    runs: RunSummaryCard[];
  } {
    const needsDecision: ActiveDecision[] = [];
    const runningAutonomously: RunSummaryCard[] = [];
    const completedToday: RunSummaryCard[] = [];
    const runs: RunSummaryCard[] = [];

    const rollupMap = new Map<string, ProjectRollup>();
    for (const proj of projects) {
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

    const summaries = this.summariesFor(allRuns, nowMs, detail, grouped);
    for (const [index, run] of allRuns.entries()) {
      const { card: summary, activeDecisions: decisions } = summaries[index];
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
      const cached = this.projection;
      if (cached && cached.revision === revision && this.now() < cached.until &&
          cached.result.summary.runningAutonomously.every(run => this.doorbell.hasActiveTurn(run.runId) === cached.activeTurns.has(run.runId))) {
        return cached.result;
      }
      const { dispatcher, runs } = this.computeDispatcherData();
      const result = this.buildProjection(dispatcher);
      const until = runs.reduce((min,r) => Math.min(min, this.summaries.get(r.runId)!.until), Infinity);
      const activeTurns = new Set(runs.filter(r => this.doorbell.hasActiveTurn(r.runId)).map(r => r.runId));
      this.projection = { revision, until, activeTurns, result };
      return result;
    });
  }

  listModels(req: ListModelsRequest = {}): ListModelsResponse {
    const providers = req.client
      ? this.providerCapabilities.filter((p) => p.client === req.client)
      : this.providerCapabilities;
    return {
      providers: structuredClone(providers),
      fetchedAtMs: this.now(),
    };
  }

  updateProviderCapabilities(providers: ProviderCapability[]): void {
    const encoded = JSON.stringify(providers);
    const change = this.store.withWriteTransaction(() => {
      const prior = this.store.prepare("SELECT value FROM board_meta WHERE key='providers'").get();
      if (encoded === (prior?.value ?? JSON.stringify(this.initialProviders))) return;
      this.store.prepare("INSERT OR REPLACE INTO board_meta(key,value) VALUES('providers',?)").run(encoded);
      const timestampMs = this.now();
      return this.store.appendChange(null, { type: 'ProvidersUpdated', providers,
        timestampMs, globalRevision: this.store.nextGlobalRevision() }, timestampMs);
    });
    this.doorbell.setProviders(providers);
    if (change) this.emit(change);
  }

  private recoveryPlan(run: BoardRun, members: BoardRunMember[], postCount: number,
    barrier: JoinBarrierState | null, swarm: boolean, now: number, stats?: RecoveryStats) {
    const targets = (swarm ? barrier?.requiredRoleIds : barrier?.pendingRoleIds)?.filter(id =>
      members.some(member => member.roleId === id)) ?? [];
    const unavailable = { canRecover: false, interruptedReason: null };
    const hosted = members.filter(member => member.executionMode !== 'external');
    if (!postCount || !['running', 'paused'].includes(run.status) || hosted.some(member => member.sessionState === 'working')) {
      return { targets, fields: unavailable, blocker: 'Run is not interrupted or has active members' };
    }
    if (!targets.length) return { targets, fields: unavailable, blocker: 'No pending recovery role for the current stage' };
    if (this.doorbell.hasActiveTurn(run.runId)) {
      return { targets, fields: unavailable, blocker: 'A host turn is still active in this run' };
    }
    const outbox = stats ?? this.store.listOutboxRecoveryStats(run.runId).get(run.runId) ?? noOutbox;
    if (outbox.leaseUntil !== null && outbox.leaseUntil > now) return { targets, fields: unavailable, blocker: 'A delivery is still in flight' };
    if (outbox.recovering) return { targets, fields: unavailable, blocker: 'Recovery is already in progress' };
    const failedMember = hosted.find(member => member.statusReason);
    const reason = run.status === 'paused' ? '会话已暂停'
      : failedMember ? `@${failedMember.roleId}：${failedMember.statusReason}`
      : outbox.outstanding ? '存在待处理门铃'
      : hosted.some(member => targets.includes(member.roleId)) &&
        run.swarmPlan?.groups.some(group => !group.mergedInto && [group, ...group.children ?? []].some(t => t.status !== 'done')) ? '任务组尚未完成'
      : null;
    return { targets, fields: { canRecover: reason !== null, interruptedReason: reason }, blocker: reason ? null : 'Run is not interrupted' };
  }

  restoreHostedSessions(bindings: { runId: string; roleId: string; participantKey: string }[]): void {
    const now = this.now();
    // Only the host calls this startup hook. Other SQLite clients keep an active wave intact.
    for (const row of this.store.prepare('SELECT DISTINCT run_id FROM board_swarm_wait').all()) {
      const runId = String(row.run_id);
      const change = this.store.withWriteTransaction(() => {
        if (!this.releaseSwarmWait(this.requireRun(runId))) return;
        return this.store.appendChange(runId, { type: 'RunUpdated', runId, run: this.requireRun(runId),
          globalRevision: this.store.nextGlobalRevision(), timestampMs: now }, now);
      });
      if (change) this.emit(change);
    }
    const groups = new Map<string, typeof bindings>();
    for (const binding of bindings) {
      const group = groups.get(binding.runId) ?? [];
      group.push(binding);
      groups.set(binding.runId, group);
    }
    const registered: StoredBoardMember[] = [];
    for (const [runId, group] of groups) {
      const result = this.store.withWriteTransaction(() => {
        const events: BoardDeltaEvent[] = [];
        const restored: StoredBoardMember[] = [];
        const run = this.store.getRun(runId);
        if (!run || run.status === 'archived') return { events, restored };
        for (const binding of group) {
          const member = this.store.getMember(runId, binding.roleId);
          if (!member || member.executionMode === 'external' || member.materialization !== 'bound' || member.participantKey !== binding.participantKey) continue;
          if (run.status === 'completed') {
            if (member.sessionState === 'idle') restored.push(member);
            continue;
          }
          if (!['running', 'paused', 'waiting_decision'].includes(run.status)) continue;
          if (member.sessionState === 'idle' && member.currentActivity === null) {
            restored.push(member);
            continue;
          }
          const updated = this.store.updateMember(runId, member.roleId, {
            sessionState: 'idle', currentActivity: null,
            statusReason: member.sessionState === 'working' ? '服务重启中断了岗位回合' : member.statusReason,
            updatedAtMs: now,
          });
          restored.push(updated);
          events.push(this.store.appendChange(runId, { type: 'MemberUpdated', runId, member: stripStoredMemberMeta(updated), timestampMs: now, globalRevision: this.store.nextGlobalRevision() }, now));
        }
        if (events.length) {
          const { canRecover, interruptedReason } = this.summarizeRun(run, now).card;
          events.push(this.store.appendChange(runId, { type: 'RunUpdated', runId, run: { ...run, canRecover, interruptedReason }, timestampMs: now, globalRevision: this.store.nextGlobalRevision() }, now));
        }
        return { events, restored };
      });
      registered.push(...result.restored);
      for (const event of result.events) this.emit(event);
    }
    for (const member of registered) this.doorbell.registerHostedIdle({ participantKey: member.participantKey!, client: member.effectiveClient, state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
    for (const member of registered) {
      if (this.store.getRun(member.runId)?.status === 'running') this.doorbell.recover(member.runId, member.roleId);
    }
  }

  notifyStoppedHostTurnSettled(runId: string): void {
    // Pausing already set the member idle. Its final cancellation may change only canRecover.
    if (this.store.getRun(runId)?.status !== 'paused') return;
    const change = this.store.withWriteTransaction(() => {
      const run = this.store.getRun(runId);
      if (run?.status !== 'paused') return;
      const timestampMs = this.now();
      return this.store.appendChange(runId, { type: 'RunUpdated', runId, run, timestampMs,
        globalRevision: this.store.nextGlobalRevision() }, timestampMs);
    });
    if (change) this.emit(change);
  }

  recoverRun(runId: string, hostedParticipantKeys: string[]): RecoverRunResponse {
    const now = this.now();
    const result = this.store.withWriteTransaction(() => {
      const run = this.requireRun(runId);
      const members = this.store.listMembers(runId);
      const preset = this.requirePreset(runId);
      const { posts } = evaluateLazyExpiry(this.store, run, this.store.listPosts(runId), now, false);
      const barrier = computeJoinBarrierState(run, preset, posts, members, analyzeSupersedeChains(posts));
      const { targets, blocker } = this.recoveryPlan(run, members, posts.length, barrier, preset.mode === 'swarm', now);
      if (blocker) throw new BoardEngineError('INVALID_ARGUMENT', blocker);
      const summary = members.map(member => `@${member.roleId}: ${member.sessionState}${member.statusReason ? ` (${member.statusReason})` : ''}`).join('；');
      this.store.clearSwarmWait(runId);
      this.store.retireHostedOutbox(runId, now);
      const events: BoardDeltaEvent[] = [];
      const resetMembers: string[] = [];
      const registered: StoredBoardMember[] = [];
      const globalRevision = this.store.nextGlobalRevision();
      for (const member of members) {
        if (member.executionMode === 'external' || member.materialization !== 'bound' || !member.participantKey || !hostedParticipantKeys.includes(member.participantKey)) continue;
        const updated = this.store.updateMember(runId, member.roleId, { sessionState: 'idle', currentActivity: null, statusReason: null, updatedAtMs: now });
        registered.push(updated);
        resetMembers.push(member.roleId);
        events.push(this.store.appendChange(runId, { type: 'MemberUpdated', runId, member: stripStoredMemberMeta(updated), timestampMs: now, globalRevision }, now));
      }
      const seq = run.nextSeq;
      const post: StoredBoardPost = { runId, seq, rootSeq: seq, globalRevision, stageEpoch: run.stageEpoch, authorKey: 'system', authorRole: 'system',
        kind: 'status', body: `恢复进程：${summary}。请负责人检查进度并安排后续工作。`, mentions: targets.map(id => `@${id}`),
        replyToSeq: null, supersedesSeq: null, supersededBySeq: null, statusTag: null, decision: null, attachments: [], status: 'active',
        priorStatus: null, retractedAtMs: null, expiresAtMs: null, expireAfterStageId: null, expireAfterStageEpoch: null,
        callId: null, createdAtMs: now, updatedAtMs: now };
      this.store.insertPost(post);
      const changedRun = this.store.updateRun(runId, { status: 'running', autonomousWakesSinceUser: 0, nextSeq: seq + 1, updatedAtMs: now, unread: true });
      const externalNotices: OutboxRecord[] = [];
      const wokenRoleIds: string[] = [];
      for (const roleId of targets) {
        const member = members.find(item => item.roleId === roleId)!;
        const external = member.executionMode === 'external';
        const record = this.store.enqueueOutbox({ eventId: `recover_${crypto.randomBytes(8).toString('hex')}`, runId, roleId, targetSeq: seq, kind: external ? 'doorbell' : 'manual_retry', nowMs: now,
          countTowardAutonomousBudget: false, payloadText: formatDoorbellText({ runId, roleId, runTitle: run.title, throughSeq: seq, lastPulledSeq: member.lastPulledSeq }) });
        if (external) externalNotices.push(record);
        else wokenRoleIds.push(roleId);
      }
      const decoratedRun = { ...changedRun, canRecover: false, interruptedReason: null };
      events.push(this.store.appendChange(runId, { type: 'PostCreated', runId, post, timestampMs: now, globalRevision }, now));
      events.push(this.store.appendChange(runId, { type: 'RunUpdated', runId, run: decoratedRun, timestampMs: now, globalRevision }, now));
      return { run: decoratedRun, wokenRoleIds, externalNotices, resetMembers, registered, events };
    });
    for (const member of result.registered) this.doorbell.registerHostedIdle({ participantKey: member.participantKey!, client: member.effectiveClient, state: 'idle', openRequestCount: 0, activeSubagentCount: 0 });
    for (const event of result.events) this.emit(event);
    for (const notice of result.externalNotices) this.doorbell.dispatchOutboxRecord(notice);
    for (const roleId of result.wokenRoleIds) this.doorbell.recover(runId, roleId);
    return { ok: true, run: result.run, wokenRoleIds: result.wokenRoleIds, resetMembers: result.resetMembers };
  }

  retryRunMember(runId: string, roleId: string): RetryRunMemberResponse {
    const now = this.now();
    const change = this.store.withWriteTransaction(() => {
      const run = this.requireRun(runId);
      const member = this.store.getMember(runId, roleId);
      if (!member || run.status !== 'running') throw new BoardEngineError('INVALID_ARGUMENT', 'Retry requires a member of a running board');
      if (member.executionMode === 'external') throw new BoardEngineError('INVALID_ARGUMENT', 'External sessions pull updates in the calling client');
      const runPreset = this.requirePreset(runId);
      const currentStage = runPreset.stages.find(stage => stage.id === run.currentStageId);
      if (runPreset.mode !== 'swarm' && !member.participantKey && !currentStage?.roleIds.includes(roleId)) {
        throw new BoardEngineError('INVALID_ARGUMENT', 'This role has not reached its workflow stage');
      }
      const targetSeq = run.nextSeq - 1;
      this.store.supersedePendingOutbox(runId, roleId, targetSeq, now);
      const pending = this.store.prepare(`SELECT event_id FROM board_doorbell_outbox
        WHERE run_id=? AND role_id=? AND target_seq=? AND (status='pending' OR (status='leased' AND kind='manual_retry'))
        ORDER BY status LIMIT 1`).get(runId, roleId, targetSeq);
      if (pending) {
        this.store.prepare(`UPDATE board_doorbell_outbox SET kind='manual_retry',count_toward_autonomous_budget=0,trigger_seqs_json=NULL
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
    this.recordTurnFailure(runId, roleId, participantKey, message);
  }

  private recordTurnFailure(runId: string, roleId: string, participantKey: string | null, message: string,
    delivery?: { eventId: string; token: string }): void {
    let wake: string | null = null;
    const now = this.now();
    const events = this.store.withWriteTransaction((): BoardDeltaEvent[] => {
      const member = this.store.getMember(runId, roleId);
      if (!member || member.participantKey !== participantKey) return [];
      if (delivery && !this.store.markOutboxFailed(delivery.eventId, delivery.token, now)) return [];
      const run = this.requireRun(runId);
      const globalRevision = this.store.nextGlobalRevision();
      const base = { runId, globalRevision, timestampMs: now };
      const updated = this.store.updateMember(runId, roleId, {
        statusReason: message, updatedAtMs: now,
        ...(delivery ? {} : { sessionState: 'idle' as const, currentActivity: null }),
      });
      const changes = [this.store.appendChange(runId, { ...base, type: 'MemberUpdated', member: stripStoredMemberMeta(updated) }, now)];
      if (run.status === 'archived') return changes;
      const coordinator = this.releaseSwarmWait(run);
      const seq = run.nextSeq;
      const post: StoredBoardPost = {
        runId, seq, rootSeq: seq, globalRevision, stageEpoch: run.stageEpoch, authorKey: 'system', authorRole: 'system',
        kind: 'status', body: `岗位 ${roleId} 的回合失败：${message}`, mentions: coordinator ? ['@user', '@' + coordinator] : ['@user'],
        replyToSeq: null, supersedesSeq: null, supersededBySeq: null, statusTag: null, decision: null,
        attachments: [], status: 'active', priorStatus: null, retractedAtMs: null, expiresAtMs: null,
        expireAfterStageId: null, expireAfterStageEpoch: null, callId: null, createdAtMs: now, updatedAtMs: now,
      };
      this.store.insertPost(post);
      if (coordinator && run.status === 'running') {
        this.queueDoorbells(run, [coordinator], seq, true);
        wake = coordinator;
      }
      const changedRun = this.store.updateRun(runId, { nextSeq: seq + 1, updatedAtMs: now, unread: true });
      changes.push(this.store.appendChange(runId, { ...base, type: 'PostCreated', post }, now));
      changes.push(this.store.appendChange(runId, { ...base, type: 'RunUpdated', run: changedRun }, now));
      return changes;
    });
    for (const event of events) this.emit(event);
    this.store.afterCommit(() => { if (wake) this.doorbell.recover(runId, wake); });
  }

  private recordProviderUnavailable(
    runId: string,
    client: ClientKind,
    reason: string,
    items: UnavailableOutboxItem[],
  ): void {
    if (!items.length) return;
    let wake: string | null = null;
    const now = this.now();
    const events = this.store.withWriteTransaction((): BoardDeltaEvent[] => {
      const run = this.store.getRun(runId);
      if (!run || run.status !== 'running') {
        for (const item of items) {
          if (item.token) this.store.releaseOutboxLease(item.record.eventId, item.token, now);
        }
        return [];
      }
      const provider = this.providerCapabilities.find(p => p.client === client);
      const providerLabel = provider?.displayName ?? client;
      const cleanReason = reason.trim() || '客户端当前不可用';
      const statusReason = `${providerLabel} 不可用：${cleanReason}`;
      const globalRevision = this.store.nextGlobalRevision();
      const base = { runId, globalRevision, timestampMs: now };
      const changes: BoardDeltaEvent[] = [];
      const blockedRoleIds: string[] = [];

      for (const item of items) {
        const member = this.store.getMember(runId, item.record.roleId);
        if (!member || member.effectiveClient !== client || member.participantKey !== item.participantKey) {
          if (item.token) this.store.releaseOutboxLease(item.record.eventId, item.token, now);
          continue;
        }
        if (item.token && !this.store.markOutboxFailed(item.record.eventId, item.token, now)) {
          continue;
        }
        if (!blockedRoleIds.includes(member.roleId)) blockedRoleIds.push(member.roleId);
        if (member.statusReason !== statusReason) {
          const updated = this.store.updateMember(runId, member.roleId, { statusReason, updatedAtMs: now });
          changes.push(this.store.appendChange(runId, { ...base, type: 'MemberUpdated', member: stripStoredMemberMeta(updated) }, now));
        }
      }
      if (!blockedRoleIds.length) return changes;

      const members = this.store.listMembers(runId);
      const preset = this.requirePreset(runId);
      const releasedCoordinator = this.releaseSwarmWait(run);
      const swarmCoordinator = preset.mode === 'swarm' ? resolveSwarmCoordinatorRoleId(preset, members) : null;
      const candidateCoordinator = releasedCoordinator ?? swarmCoordinator;
      const coordinatorMember = candidateCoordinator ? members.find(m => m.roleId === candidateCoordinator) : null;
      const coordinator =
        coordinatorMember &&
        !blockedRoleIds.includes(coordinatorMember.roleId) &&
        coordinatorMember.effectiveClient !== client
          ? coordinatorMember.roleId
          : null;

      const otherAffected = members
        .filter(m => m.effectiveClient === client && !blockedRoleIds.includes(m.roleId) && !m.templateRoleId)
        .map(m => m.roleId);
      const roleList = blockedRoleIds.join('、');
      const alsoAffected = otherAffected.length
        ? `（同属 ${providerLabel} 的岗位 ${otherAffected.join('、')} 暂不可用）`
        : '';
      const body = `无法唤醒岗位 ${roleList}：${providerLabel} 当前不可用（${cleanReason}）${alsoAffected}。修复后可在设置页刷新客户端状态，或点击成员重试。`;

      const seq = run.nextSeq;
      const post: StoredBoardPost = {
        runId, seq, rootSeq: seq, globalRevision, stageEpoch: run.stageEpoch, authorKey: 'system', authorRole: 'system',
        kind: 'status', body, mentions: coordinator ? ['@user', '@' + coordinator] : ['@user'],
        explicitMentions: true,
        replyToSeq: null, supersedesSeq: null, supersededBySeq: null, statusTag: null, decision: null,
        attachments: [], status: 'active', priorStatus: null, retractedAtMs: null, expiresAtMs: null,
        expireAfterStageId: null, expireAfterStageEpoch: null, callId: null, createdAtMs: now, updatedAtMs: now,
      };
      this.store.insertPost(post);
      if (coordinator) {
        this.queueDoorbells(run, [coordinator], seq, true);
        wake = coordinator;
      }
      const changedRun = this.store.updateRun(runId, { nextSeq: seq + 1, updatedAtMs: now, unread: true });
      const { canRecover, interruptedReason } = this.summarizeRun(changedRun, now, members, preset).card;
      changes.push(this.store.appendChange(runId, { ...base, type: 'PostCreated', post }, now));
      changes.push(this.store.appendChange(runId, { ...base, type: 'RunUpdated', run: { ...changedRun, canRecover, interruptedReason } }, now));
      return changes;
    });
    for (const event of events) this.emit(event);
    this.store.afterCommit(() => { if (wake) this.doorbell.recover(runId, wake); });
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
      const rawSwarmStyle = req.swarmStyle === undefined ? existing?.swarmStyle : req.swarmStyle;
      const coordinatorRoleId = req.coordinatorRoleId === undefined ? existing?.coordinatorRoleId : req.coordinatorRoleId;
      const includeAllEnabledRoles = req.includeAllEnabledRoles === undefined ? existing?.includeAllEnabledRoles : req.includeAllEnabledRoles;
      const stages = req.stages === undefined ? existing?.stages : req.stages;
      const budget = req.maxAutonomousTurns === undefined ? existing?.maxAutonomousTurns ?? 0 : req.maxAutonomousTurns;
      if (mode !== 'pipeline' && mode !== 'swarm') {
        throw new BoardEngineError('INVALID_ARGUMENT', 'Workflow mode must be pipeline or swarm');
      }
      if (rawSwarmStyle !== undefined && rawSwarmStyle !== 'roles' && rawSwarmStyle !== 'capability') {
        throw new BoardEngineError('INVALID_ARGUMENT', "swarmStyle must be 'roles' or 'capability'");
      }
      const swarmStyle: SwarmStyle | undefined = mode === 'swarm' ? (rawSwarmStyle ?? 'roles') : undefined;
      if (typeof name !== 'string' || !name.trim() || (description !== undefined && typeof description !== 'string')) {
        throw new BoardEngineError('INVALID_ARGUMENT', 'Workflow name is required and description must be text');
      }
      if (!Number.isInteger(budget) || budget < 0 || budget > 100) throw new BoardEngineError('INVALID_ARGUMENT', 'maxAutonomousTurns must be 0 (unlimited) or an integer from 1 to 100');
      if (!Array.isArray(stages) || !stages.length) throw new BoardEngineError('INVALID_ARGUMENT', 'Workflow must contain at least one stage');
      const roleMap = new Map(this.store.listRoleProfiles(true).map(role => [role.roleId, role]));
      const requiredKind = swarmStyle ? profileKindForStyle(swarmStyle) : null;
      const ids = new Set<string>();
      for (const stage of stages) {
        if (!stage || typeof stage.id !== 'string' || !stage.id.trim() || ids.has(stage.id) ||
            typeof stage.title !== 'string' || !stage.title.trim() ||
            (stage.description !== undefined && typeof stage.description !== 'string') ||
            !['auto_on_done', 'user_gate'].includes(stage.handoff) || !Array.isArray(stage.roleIds) ||
            !stage.roleIds.length || new Set(stage.roleIds).size !== stage.roleIds.length || !stage.roleIds.every(id => roleMap.has(id))) {
          throw new BoardEngineError('INVALID_ARGUMENT', 'Each stage needs a unique id, a title, known roles and a valid handoff');
        }
        if (requiredKind && !stage.roleIds.every(id => (roleMap.get(id)!.kind ?? 'role') === requiredKind)) {
          throw new BoardEngineError('INVALID_ARGUMENT', `Swarm workflow with swarmStyle '${swarmStyle}' requires all stage roles to have kind '${requiredKind}'`);
        }
        ids.add(stage.id);
      }
      const effectiveCoordinator = mode === 'swarm'
        ? (coordinatorRoleId?.trim() || stages[0].roleIds[0])
        : undefined;
      if (mode === 'swarm') {
        const coordProfile = effectiveCoordinator ? roleMap.get(effectiveCoordinator) : undefined;
        if (!effectiveCoordinator || !coordProfile) {
          throw new BoardEngineError('INVALID_ARGUMENT', 'Swarm workflow requires a valid coordinatorRoleId');
        }
        if (requiredKind && (coordProfile.kind ?? 'role') !== requiredKind) {
          throw new BoardEngineError('INVALID_ARGUMENT', `Swarm workflow coordinator '@${effectiveCoordinator}' must have kind '${requiredKind}'`);
        }
      }
      const workflow: WorkflowPreset = { presetId, name: name.trim(), description, builtin: existing?.builtin ?? false,
        mode, ...(swarmStyle ? { swarmStyle } : {}), ...(effectiveCoordinator ? { coordinatorRoleId: effectiveCoordinator } : {}),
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
      this.store.prepare('DELETE FROM board_workflow_presets WHERE preset_id=?').run(presetId);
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
    if (!CLIENT_KINDS.includes(req.client)) {
      throw new BoardEngineError('INVALID_ARGUMENT', `Invalid client: ${String(req.client)}`);
    }
    if (req.kind !== undefined && req.kind !== 'role' && req.kind !== 'capability') {
      throw new BoardEngineError('INVALID_ARGUMENT', `Invalid role kind: ${String(req.kind)}`);
    }
    const kind: RoleProfileKind = req.kind ?? 'role';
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
        kind,
        title: req.title.trim(),
        responsibilities: req.responsibilities.trim(),
        client: req.client,
        model: req.model ?? null,
        reasoningEffort: normalizeReasoningEffort(req.reasoningEffort),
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
    if (req.client !== undefined && !CLIENT_KINDS.includes(req.client)) {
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
      const requestedKind = (req as { kind?: unknown }).kind;
      if (requestedKind !== undefined && requestedKind !== (existing.kind ?? 'role')) {
        throw new BoardEngineError(
          'INVALID_ARGUMENT',
          'Role profile kind cannot be changed after creation',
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
        ...('reasoningEffort' in req ? { reasoningEffort: normalizeReasoningEffort(req.reasoningEffort) } : {}),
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

  updateExternalMemberState(runId: string, roleId: string, patch: {
    sessionState?: SessionRunState; model?: string | null; modelSource?: MemberModelSource | null;
    reasoningEffort?: string | null; activitySummary?: string | null;
  }): boolean {
    const change = this.store.withWriteTransaction(() => {
      const member = this.store.getMember(runId, roleId);
      if (member?.executionMode !== 'external') throw new BoardEngineError('INVALID_ARGUMENT', 'Expected an external member of this run');
      const fields = {
        sessionState: patch.sessionState, effectiveModel: patch.model, modelSource: patch.modelSource,
        effectiveReasoningEffort: patch.reasoningEffort === undefined ? undefined : normalizeReasoningEffort(patch.reasoningEffort),
        currentActivity: patch.activitySummary,
      };
      if (!(Object.keys(fields) as (keyof typeof fields)[]).some(key => fields[key] !== undefined && fields[key] !== member[key])) return;
      const now = this.now();
      const updated = this.store.updateMember(runId, roleId, { ...fields, updatedAtMs: now });
      return this.store.appendChange(runId, { type: 'MemberUpdated', runId, member: stripStoredMemberMeta(updated),
        timestampMs: now, globalRevision: this.store.nextGlobalRevision() }, now);
    });
    if (change) this.emit(change);
    return change !== undefined;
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
    members: StoredBoardMember[],
    preset: WorkflowPreset,
  ): number[] {
    if (!member.pendingPullAckToken || member.pendingPullAckSeqs.length === 0) {
      return [];
    }
    const exact = new Set(member.pendingPullAckSeqs);
    const coordinator = resolveSwarmCoordinatorRoleId(preset, members);
    const swarmStyle = resolveSwarmStyle(preset);
    const enrolled = new Set(members.map(m => m.roleId));
    const templateByRoleId = new Map(members.map(m => [m.roleId, m.templateRoleId ?? null]));
    return posts
      .filter(
        (p) => exact.has(p.seq) && isRelevantPostForRole(p, member.roleId, analysis, coordinator, enrolled, templateByRoleId.get(p.authorRole) ?? null, swarmStyle),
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

  private normalizePostRoute(
    preset: WorkflowPreset,
    members: BoardRunMember[],
    analysis: ReturnType<typeof analyzeSupersedeChains>,
    input: PostRoute & Pick<StoredBoardPost, 'authorRole' | 'statusTag' | 'stageEpoch' | 'taskId' |
      'replyToSeq' | 'supersedesSeq' | 'body'> & { seq?: number },
  ): PostRoute {
    const { authorRole, statusTag, mentions, explicitMentions, summary } = input;
    const route = { mentions, explicitMentions, summary };
    if (preset.mode !== 'swarm') return route;
    const coordinator = resolveSwarmCoordinatorRoleId(preset, members);
    if (!coordinator || !members.some((m) => m.roleId === coordinator)) return route;
    const swarmStyle = resolveSwarmStyle(preset);
    const authorMember = members.find((m) => m.roleId === authorRole);
    if (
      isSwarmCoordinatorGatedPost({
        authorRole,
        statusTag,
        coordinatorRoleId: coordinator,
        authorMember,
        swarmStyle,
      })
    ) {
      return { ...route, mentions: [`@${coordinator}`] };
    }
    if (
      swarmStyle === 'capability' &&
      authorRole !== coordinator &&
      authorRole !== 'user' &&
      authorRole !== 'system' &&
      statusTag != null &&
      SWARM_COORDINATOR_CC_TAGS.has(statusTag)
    ) {
      const coordinatorToken = `@${coordinator}`;
      // Resolve an implicit reply before CC would otherwise hide its recipient.
      const reply = input.replyToSeq == null ? null : analysis.bySeq.get(input.replyToSeq)?.authorRole;
      if (!explicitMentions && !mentions.length && reply && reply !== authorRole && members.some(m => m.roleId === reply)) {
        route.mentions = ['@' + reply];
      }
      if (statusTag === 'changes-requested') {
        const prefix = '【已返工 ' + PEER_REWORK_LIMIT + ' 轮，转 ' + coordinatorToken + ' 裁决】';
        // A body-only edit inherits the stored coordinator target. Keep the
        // explanation, but recompute its text instead of reviving stale content.
        const retained = input.seq != null && route.mentions.length === 1 && route.mentions[0] === coordinatorToken &&
          analysis.bySeq.get(input.seq)?.summary?.startsWith(prefix);
        if (retained || needsPeerArbitration({ ...input, mentions: route.mentions }, coordinator, members, analysis)) {
          const text = summary?.trim() || input.body.trim();
          return { mentions: [coordinatorToken], explicitMentions: true,
            summary: (text.startsWith(prefix) ? text : prefix + text).slice(0, 280) };
        }
      }
      if (!route.mentions.includes(coordinatorToken)) route.mentions = [...route.mentions, coordinatorToken];
    }
    return route;
  }

  private computeDoorbellTargetsAfterPost(params: {
    run: BoardRun;
    preset: WorkflowPreset;
    members: BoardRunMember[];
    authorRole: string;
    statusTag?: StatusTag | null;
    mentions: string[];
    explicitMentions?: boolean;
    replyToAuthorRole?: string | null;
    stageAdvanced?: BoardPostSuccessResponse['stageAdvanced'];
  }): string[] {
    const { run, preset, members, authorRole, statusTag, mentions, replyToAuthorRole, stageAdvanced } = params;
    if (run.status !== 'running' && !(run.status === 'waiting_decision' && authorRole === 'user')) return [];

    const enrolledSet = new Set(members.map((m) => m.roleId));
    const hasBroadcast = mentions.some((m) => m === 'at-all' || m === '@all');
    const mentionedRoles = [...new Set(
      mentions.filter(m => m.startsWith('@')).map(m => m.slice(1).toLowerCase())
        .filter(role => role !== authorRole && enrolledSet.has(role)),
    )];

    // Swarm mode: all enrolled pool members are unlocked from turn 1; coordinator dynamically dispatches via @mentions
    // and workers auto-return to coordinator when posting without explicit peer mentions.
    // Review/verification posts and non-coordinator [changes-requested] always route exclusively to the coordinator first.
    if (preset.mode === 'swarm') {
      const coordinator = resolveSwarmCoordinatorRoleId(preset, members);
      const swarmStyle = resolveSwarmStyle(preset);
      const authorMember = members.find((m) => m.roleId === authorRole);
      if (
        coordinator &&
        enrolledSet.has(coordinator) &&
        isSwarmCoordinatorGatedPost({
          authorRole,
          statusTag,
          coordinatorRoleId: coordinator,
          authorMember,
          swarmStyle,
        })
      ) {
        return [coordinator];
      }
      if (hasBroadcast) {
        return members
          .filter((m) => m.roleId !== authorRole)
          .map((m) => m.roleId);
      }
      if (mentionedRoles.length > 0 || params.explicitMentions || mentions.includes('@user')) {
        return mentionedRoles;
      }
      if (replyToAuthorRole && replyToAuthorRole !== authorRole && enrolledSet.has(replyToAuthorRole)) return [replyToAuthorRole];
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

    const unlockedMentions = mentionedRoles.filter(role => unlockedRoleSet.has(role));
    if (unlockedMentions.length > 0 || params.explicitMentions || mentions.includes('@user')) {
      return unlockedMentions;
    }

    if (replyToAuthorRole && replyToAuthorRole !== authorRole && enrolledSet.has(replyToAuthorRole) && unlockedRoleSet.has(replyToAuthorRole)) return [replyToAuthorRole];

    if (authorRole === 'user' && currentStage) {
      return currentStage.roleIds.filter((r) => enrolledSet.has(r));
    }

    return [];
  }

  /** Retire only unread, explicitly task-linked instructions from the coordinator.
   * Keep the original body, recipients and pull horizon intact for history/custody. */
  private withdrawAssignments(run: BoardRun, next: NonNullable<BoardRun['swarmPlan']>, lead: string,
    members: StoredBoardMember[], globalRevision: number, now: number, events: BoardDeltaEvent[]): boolean {
    const { runId, swarmPlan } = run;
    if (!swarmPlan) return false;
    const retained = new Map(next.groups.filter(g => !g.mergedInto)
      .flatMap(g => [g, ...g.children ?? []]).map(t => [t.id, t.ownerRoleIds]));
    let release = false;
    const changed = new Map<number, StoredBoardPost>();
    for (const task of tasks(swarmPlan)) {
      const owners = retained.get(task.id) ?? [];
      const removed = new Set(task.ownerRoleIds.filter(role => !owners.includes(role)));
      if (!removed.size) continue;
      for (const member of members) {
        const role = member.roleId;
        if (role === lead || owners.includes(role) ||
            !(removed.has(role) || (member.templateRoleId && removed.has(member.templateRoleId)))) continue;
        const candidates = this.store.prepare(`SELECT seq FROM board_posts
          WHERE run_id=? AND task_id=? AND author_role=? AND seq>? AND status IN ('active','edited')
            AND superseded_by_seq IS NULL AND ? NOT IN (SELECT value FROM json_each(withdrawn_roles_json))`)
          .all(runId, task.id, lead, member.lastPulledSeq, role);
        for (const row of candidates) {
          const seq = Number(row.seq);
          if (hasMemberPulledSeq(member, seq)) continue;
          const post = changed.get(seq) ?? this.store.getPost(runId, seq)!;
          const reply = post.replyToSeq === null ? null : this.store.getPost(runId, post.replyToSeq);
          const targeted = post.mentions.some(m => m === '@' + role || m === '@all' || m === 'at-all') ||
            (!post.explicitMentions && !post.mentions.length && reply?.authorRole === role);
          if (!targeted) continue;
          post.withdrawnRoleIds = [...post.withdrawnRoleIds ?? [], role];
          post.globalRevision = globalRevision;
          changed.set(seq, post);
          // Sealed batches keep the original trigger set. Claim and pre-send filter it again.
          const retired = this.store.prepare(`UPDATE board_doorbell_outbox SET status='delivered', delivered_at_ms=?
            WHERE run_id=? AND role_id=? AND target_seq=? AND status IN ('pending','awaiting_external')
              AND (trigger_seqs_json IS NULL OR json_array_length(trigger_seqs_json)=1)
              AND kind IN ('spawn','doorbell','edit_redelivery')`).run(now, runId, role, seq);
          if (retired.changes && member.executionMode === 'external') events.push(this.externalNoticeChange(runId, role, now));
          if (this.store.prepare('SELECT 1 FROM board_swarm_wait WHERE run_id=? AND role_id=? AND dispatch_seq=?')
            .get(runId, role, seq)) release = true;
        }
      }
    }
    for (const post of changed.values()) {
      this.store.prepare('UPDATE board_posts SET withdrawn_roles_json=?,global_revision=? WHERE run_id=? AND seq=?')
        .run(JSON.stringify(post.withdrawnRoleIds), globalRevision, runId, post.seq);
      const parent = post.replyToSeq === null ? null : this.store.getPost(runId, post.replyToSeq);
      const analysis = analyzeSupersedeChains(parent ? [parent, post] : [post]);
      events.push(this.store.appendChange(runId, { type: 'PostEdited', runId, globalRevision, timestampMs: now,
        post: enrichPostForView(post, members, analysis) }, now));
    }
    return release;
  }

  private applySwarmWait(run: BoardRun, coordinator: string | null, post: StoredBoardPost, member: StoredBoardMember | null, targets: string[], waitFor?: string[]): 'held' | 'released' | undefined {
    const { runId, seq, authorRole, statusTag } = post;
    if (waitFor !== undefined) {
      const roles = new Set(waitFor.map(id => id.trim().replace(/^@/, '').toLowerCase()));
      if (!coordinator || authorRole !== coordinator || run.status !== 'running' || !roles.size ||
          [...roles].some(id => !targets.includes(id))) {
        throw new BoardEngineError('INVALID_ARGUMENT', 'waitFor must name roles dispatched by the Swarm coordinator in this post');
      }
      this.releaseSwarmWait(run);
      const insert = this.store.prepare('INSERT INTO board_swarm_wait(run_id,role_id,coordinator,dispatch_seq,stage_epoch) VALUES(?,?,?,?,?)');
      for (const id of roles) insert.run(runId, id, coordinator, seq, run.stageEpoch);
      return;
    }
    if (!coordinator) return;
    const completion = statusTag === 'done' || statusTag === 'approved';
    if (authorRole === 'user' || statusTag === 'blocked' || statusTag === 'changes-requested' ||
        ((!completion || post.kind === 'note') && targets.includes(coordinator))) {
      if (this.releaseSwarmWait(run)) {
        if ((statusTag === 'blocked' || statusTag === 'changes-requested') && !targets.includes(coordinator)) targets.push(coordinator);
        return 'released';
      }
      return;
    }
    if (!completion || !member) return;
    const wave = this.store.prepare('SELECT dispatch_seq FROM board_swarm_wait WHERE run_id=? AND role_id=? AND stage_epoch=?')
      .get(runId, authorRole, post.stageEpoch);
    if (!wave) return;
    const dispatchSeq = Number(wave.dispatch_seq);
    if (!hasMemberPulledSeq(member, dispatchSeq)) return 'held';
    const refs = Array.from(
      `${post.body}\n${post.summary ?? ''}`.matchAll(/(?<![0-9A-Za-z_])#([0-9]+)(?![0-9A-Za-z_])/g),
      match => Number(match[1]),
    );
    const citesCurrent = post.replyToSeq === dispatchSeq || refs.includes(dispatchSeq);
    const citesOther = post.replyToSeq !== null || refs.some(ref => ref > 0 && ref < dispatchSeq);
    if (!citesCurrent && citesOther) return 'held';
    this.store.prepare(`UPDATE board_swarm_wait SET completion_seq=COALESCE(completion_seq,?)
      WHERE run_id=? AND role_id=? AND dispatch_seq=?`).run(seq, runId, authorRole, dispatchSeq);
    // Persist the coordinator subscription even on a peer handoff. A transition can clear the wave.
    if (!targets.includes(coordinator)) targets.push(coordinator);
    if (this.store.prepare('SELECT 1 FROM board_swarm_wait WHERE run_id=? AND completion_seq IS NULL LIMIT 1').get(runId)) return 'held';
    this.releaseSwarmWait(run, seq);
    return 'released';
  }

  private releaseSwarmWait(run: BoardRun, currentSeq?: number): string | null {
    const results = this.store.prepare('DELETE FROM board_swarm_wait WHERE run_id=? RETURNING coordinator,completion_seq').all(run.runId);
    if (!results.length) return null;
    const coordinator = String(results[0].coordinator);
    const member = this.store.getMember(run.runId, coordinator)!;
    const queued = this.store.prepare(`SELECT 1 FROM board_doorbell_outbox WHERE run_id=? AND role_id=?
      AND status IN ('pending','leased','awaiting_external') AND kind IN ('spawn','doorbell')
      AND (target_seq=? OR EXISTS (SELECT 1 FROM json_each(trigger_seqs_json) WHERE value=?)) LIMIT 1`);
    for (const { completion_seq } of results) {
      if (completion_seq === null) continue;
      const seq = Number(completion_seq);
      if (seq !== currentSeq && !hasMemberPulledSeq(member, seq) && !queued.get(run.runId, coordinator, seq, seq)) {
        this.queueDoorbells(run, [coordinator], seq, true);
      }
    }
    return coordinator;
  }

  private queueDoorbells(run: BoardRun, roleIds: string[], targetSeq: number, countTowardAutonomousBudget: boolean, kind?: 'stage_handoff'): OutboxRecord[] {
    return roleIds.map(roleId => {
      const member = this.store.getMember(run.runId, roleId)!;
      return this.store.enqueueOutbox({
        runId: run.runId, roleId, targetSeq, countTowardAutonomousBudget,
        batch: !kind && member.executionMode !== 'external',
        kind: kind ?? (member.materialization === 'standby' ? 'spawn' : 'doorbell'),
        nowMs: this.now(), payloadText: formatDoorbellText({
          runId: run.runId, runTitle: run.title, roleId, throughSeq: targetSeq, lastPulledSeq: member.lastPulledSeq,
        }),
      });
    });
  }

  private externalNoticeChange(runId: string, roleId: string, now: number): BoardDeltaEvent {
    return this.store.appendChange(runId, { type: 'MemberUpdated', runId, timestampMs: now,
      globalRevision: this.store.getGlobalRevision(), member: stripStoredMemberMeta(this.store.getMember(runId, roleId)!) }, now);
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

      if (outcome.status === 'deferred' && (outcome.reason === 'swarm_wait' || outcome.reason === 'provider_unavailable')) continue;
      if (outcome.status === 'skipped') continue;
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

  private summariesFor(runs: BoardRun[], now: number, detail?: RunDetail, grouped?: Map<string, StoredBoardMember[]>): RunSummary[] {
    const stamp = this.store.readStamp();
    const prior = this.summaryWatermark;
    if (prior && stamp.revision > prior.revision) {
      const changed = this.store.prepare('SELECT DISTINCT run_id FROM board_changes WHERE revision>?').all(prior.revision);
      for (const row of changed) {
        if (row.run_id === null) { this.summaries.clear(); break; }
        this.summaries.delete(String(row.run_id));
      }
    } else if (stamp.key !== prior?.key) {
      this.summaries.clear();
    }
    this.summaryWatermark = stamp;
    let presets: Map<string,WorkflowPreset> | undefined;
    let outbox: Map<string,RecoveryStats> | undefined;
    return runs.map(run => {
      const id = run.runId;
      const cached = this.summaries.get(id);
      const activeTurn = this.doorbell.hasActiveTurn(id);
      if (cached && now < cached.until && activeTurn === cached.activeTurn) {
        const { card, activeDecisions } = cached.result;
        return { card: { ...card, activeRoleIds: [...card.activeRoleIds], workingRoleIds: [...card.workingRoleIds],
          completedRoleIds: [...card.completedRoleIds] }, activeDecisions: activeDecisions.length ? structuredClone(activeDecisions) : [] };
      }
      if (runs.length > 1 && !presets) {
        grouped ??= this.store.listAllMembersGrouped(now);
        presets = this.store.listAllRunPresets();
        outbox = this.store.listOutboxRecoveryStats();
      }
      const activeDetail = detail?.run.runId === id ? detail : undefined;
      const stats = (outbox ?? this.store.listOutboxRecoveryStats(id)).get(id) ?? noOutbox;
      const ttl = this.store.prepare("SELECT MIN(expires_at_ms) AS expiry FROM board_posts WHERE run_id=? AND status IN ('active','edited') AND expires_at_ms>?").get(id,now)!.expiry;
      const until = Math.min(ttl == null ? Infinity : Number(ttl), stats.leaseUntil !== null && stats.leaseUntil > now ? stats.leaseUntil : Infinity);
      const result = this.summarizeRun(run, now, activeDetail?.members ?? grouped?.get(id),
        activeDetail?.preset ?? presets?.get(id), stats, activeDetail);
      this.summaries.set(id, { result: structuredClone(result), until, activeTurn });
      return result;
    });
  }

  private summarizeRun(
    run: BoardRun,
    nowMs: number,
    members: BoardRunMember[] = this.store.listMembers(run.runId),
    preset = this.store.getRunPreset(run.runId),
    stats?: RecoveryStats,
    detail?: RunDetail,
  ): RunSummary {
    const posts = detail ? [] : this.store.listSummaryPosts(run, nowMs);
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

    const joinBarrier = detail ? detail.joinBarrierState : preset
      ? computeJoinBarrierState(run, preset, posts, members, analysis)
      : null;

    const activeDecisions = detail?.activeDecisions ?? this.collectActiveDecisions(
      run,
      posts,
      members,
      analysis,
    );
    const firstDecision = activeDecisions[0] ?? null;

    const latestDeliverable = (detail?.posts ?? posts).findLast(
        (p) =>
          p.seq > 1 &&
          (p.status === 'active' || p.status === 'edited') && p.supersededBySeq === null &&
          (p.kind === 'deliverable' || p.kind === 'note'),
      );

    const tokensTotal = members.reduce((sum, m) => sum + m.tokensTotal, 0);
    const costMicrosUsd = members.reduce((sum, m) => sum + m.costMicrosUsd, 0);

    return {
      activeDecisions,
      card: {
        ...(detail ? { canRecover: detail.run.canRecover, interruptedReason: detail.run.interruptedReason } :
          this.recoveryPlan(run, members, run.nextSeq - 1, joinBarrier, preset?.mode === 'swarm', nowMs, stats).fields),
        runId: run.runId,
        projectId: run.projectId,
        workspaceCwd: run.workspaceCwd,
        title: run.title,
        titleAuto: run.titleAuto,
        pinned: run.pinned,
        unread: run.unread,
        preArchiveStatus: run.preArchiveStatus,
        presetId: run.presetId,
        presetName: preset?.name ?? run.presetId,
        workflowMode: preset?.mode ?? 'pipeline',
        swarmStyle: resolveSwarmStyle(preset),
        coordinatorRoleId: preset ? resolveSwarmCoordinatorRoleId(preset, members) : null,
        status: run.status,
        currentStageId: run.currentStageId,
        currentStageTitle:
          run.status === 'completed' ? '已交付' : (currentStage?.title ?? null),
        stageIndex,
        stageCount,
        activeRoleIds:
          joinBarrier?.pendingRoleIds ?? currentStage?.roleIds ?? [],
        workingRoleIds: members
          .filter(
            (m) =>
              m.sessionState === 'working' || m.materialization === 'spawning',
          )
          .map((m) => m.roleId),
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
    members: BoardRunMember[] = this.store.listAllBoundMembers(),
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

    const quietSessionIds = members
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
