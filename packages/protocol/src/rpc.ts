/**
 * Typed RPC contracts for all 8 <10ms MCP tools, answer_card, list_models,
 * HTTP bootstrap/management endpoints, and Demo Director simulation actions.
 */

import type {
  ActiveDecision,
  AgentIntegrationStatus,
  BoardAttachment,
  BoardDecisionOption,
  BoardDecisionResolution,
  BoardDecisionSpec,
  BoardDeltaEvent,
  BoardPost,
  BoardRun,
  BoardRunMember,
  BoardSnapshotProjection,
  ClientKind,
  CodexLaunchMode,
  DecisionSurface,
  DispatcherSummary,
  JoinBarrierState,
  MemberExecutionMode,
  MemberLiveActivity,
  MemberModelSource,
  OfferedProject,
  OriginSurface,
  PostKind,
  ProviderCapability,
  ReasoningEffort,
  RoleProfile,
  RoleProfileKind,
  RunDetail,
  RunStatus,
  RunSummaryCard,
  SandboxMode,
  StandaloneSessionInfo,
  StatusTag,
  SwarmStyle,
  SwarmWorkGroup,
  WorkflowMode,
  WorkflowPreset,
  WorkflowStage,
  WorkspaceMode,
} from './types.js';

export const BOARD_DECISION_PREFIX = 'board:decision:' as const;

export const MCP_TOOL_NAMES = [
  'board_list_workflows',
  'board_start_run',
  'board_list_runs',
  'board_read',
  'board_post',
  'board_ask_user',
  'board_edit',
  'board_retract',
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

export interface InstallIntegrationsRequest {
  clients: ClientKind[];
}

export interface InstallIntegrationClientResult {
  client: ClientKind;
  ok: boolean;
  status: AgentIntegrationStatus;
  error?: string;
}

export interface InstallIntegrationsResponse {
  results: InstallIntegrationClientResult[];
}

export type BoardErrorCode =
  | 'UNREAD_BOARD_UPDATES'
  | 'ALREADY_PULLED'
  | 'ROLE_DISABLED_IN_WORKFLOW'
  | 'DECISION_ALREADY_RESOLVED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'STALE_STAGE'
  | 'CALL_ID_REQUIRED'
  | 'RUN_NOT_FOUND'
  | 'AMBIGUOUS_RUN'
  | 'POST_NOT_FOUND'
  | 'NOT_AUTHOR'
  | 'UNDO_WINDOW_EXPIRED'
  | 'INVALID_ARGUMENT';

export interface BoardApiError {
  ok: false;
  code: BoardErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export interface CallerContext {
  /** 'user' | 'system' | '<client>:<bare_session_id>' */
  participantKey: string;
  roleId?: string;
  client?: ClientKind;
}

/* -------------------------------------------------------------------------- */
/* 1. board_list_workflows (readOnlyHint: true)                               */
/* -------------------------------------------------------------------------- */

export interface BoardListWorkflowsRequest {
  includeDisabledRoles?: boolean;
}

export interface BoardListWorkflowsResponse {
  roles: RoleProfile[];
  presets: WorkflowPreset[];
  providers: ProviderCapability[];
  offeredProjects: OfferedProject[];
}

/* -------------------------------------------------------------------------- */
/* 2. board_start_run (UUID idempotent)                                       */
/* -------------------------------------------------------------------------- */

export interface RoleOverrideSpec {
  reasoningEffort?: ReasoningEffort | null;
  client?: ClientKind;
  model?: string | null;
  enabled?: boolean;
  codexLaunchMode?: CodexLaunchMode;
  workspaceMode?: WorkspaceMode;
  sandboxMode?: SandboxMode;
}

export interface BoardStartRunRequest {
  title?: string;
  requirement?: string;
  /** Project ID or workspace directory path */
  project?: string;
  presetId?: string;
  rolesOverride?: Record<string, RoleOverrideSpec>;
  /** Bind the calling session as this role (e.g. 'tech-lead') with last_pulled_seq = 1, or null */
  bindCallerAs?: string | null;
  bindCallerExecutionMode?: MemberExecutionMode;
  bindCallerModelSource?: MemberModelSource | null;
  originSurface?: OriginSurface;
  parentRunId?: string | null;
  attachments?: BoardAttachment[];
  callId?: string;
}

export interface BoardStartRunResponse {
  ok: true;
  run: BoardRun;
  specPost: BoardPost | null;
  members: BoardRunMember[];
  preset: WorkflowPreset;
  idempotentReplay?: boolean;
}

/* -------------------------------------------------------------------------- */
/* 3. board_list_runs (readOnlyHint: true)                                    */
/* -------------------------------------------------------------------------- */

export interface BoardListRunsRequest {
  project?: string;
  status?: RunStatus | 'active';
  onlyMine?: boolean;
  limit?: number;
}

export interface BoardListRunsResponse {
  runs: RunSummaryCard[];
  total: number;
}

/* -------------------------------------------------------------------------- */
/* 4. board_read                                                              */
/* -------------------------------------------------------------------------- */

export interface BoardReadTombstone {
  seq: number;
  status: 'superseded' | 'retracted' | 'expired';
  supersededBySeq?: number | null;
  summary: string;
}

export interface BoardReadRequest {
  relevantOnly?: boolean;
  runId?: string;
  since?: number;
  seqs?: number[];
  limit?: number;
  /** Optional role override for HTTP/UI simulation */
  asRoleId?: string;
}

export interface BoardReadResponse {
  swarmPlan?: BoardRun['swarmPlan'];
  ok: true;
  runId: string;
  runStatus: RunStatus;
  currentStageId: string | null;
  stageEpoch: number;
  roleId: string;
  prevLastPulledSeq: number;
  membersStatus?: Pick<BoardRunMember, 'roleId' | 'sessionState' | 'currentActivity' | 'executionMode'>[];
  lastPulledSeq: number;
  latestSeq: number;
  pullAckToken?: string;
  posts: BoardPost[];
  tombstones: BoardReadTombstone[];
  joinBarrierState: JoinBarrierState | null;
  activeDecisions: ActiveDecision[];
}

/* -------------------------------------------------------------------------- */
/* 5. board_post (UUID idempotent)                                            */
/* -------------------------------------------------------------------------- */

export interface BoardPostRequest {
  summary?: string | null;
  runId?: string;
  text: string;
  kind?: Exclude<PostKind, 'spec' | 'decision'>;
  statusTag?: StatusTag;
  mentions?: string[];
  waitFor?: string[];
  replyTo?: number;
  supersedes?: number;
  ttlMs?: number;
  expireAfterCurrentStage?: boolean;
  /** Optional optimistic stage guard for done/approved/changes-requested posts */
  expectedStageEpoch?: number;
  /** Token returned by UNREAD_BOARD_UPDATES or board_read to prove caller saw prior unread updates */
  pullAckToken?: string;
  /** Optional dynamic Swarm plan update published by the coordinator */
  swarmPlan?: {
    goal: string;
    groups: SwarmWorkGroup[];
    expectedPlanSeq?: number;
    changeReason?: string;
  };
  taskId?: string;
  /** Fence coordinator dispatches that do not carry a revised tree. */
  expectedPlanSeq?: number;
  /** Optional concise session title proposed by an agent for an auto-titled run */
  sessionTitle?: string;
  attachments?: BoardAttachment[];
  /** Optional role override for HTTP/UI simulation (defaults to caller role or 'user') */
  asRoleId?: string;
  callId?: string;
}

export interface BoardPostSuccessResponse {
  posted: true;
  runId: string;
  post: BoardPost;
  stageAdvanced?: {
    fromStageId: string | null;
    toStageId: string | null;
    stageEpoch?: number;
    runStatus: RunStatus;
  };
  joinBarrierState: JoinBarrierState | null;
  doorbellTargets: string[];
  idempotentReplay?: boolean;
}

export interface UnreadBoardUpdatesResult {
  posted: false;
  code: 'UNREAD_BOARD_UPDATES';
  message: string;
  runId: string;
  unreadPosts: BoardPost[];
  lastPulledSeq: number;
  pullAckToken?: string;
  idempotentReplay?: boolean;
}

export interface RoleDisabledInWorkflowResult {
  posted: false;
  code: 'ROLE_DISABLED_IN_WORKFLOW';
  message: string;
  runId: string;
  disabledRoleIds: string[];
}

export interface StaleStageResult {
  posted: false;
  code: 'STALE_STAGE';
  message: string;
  runId: string;
  expectedStageEpoch: number;
  currentStageEpoch: number;
  currentStageId: string | null;
}

export interface IdempotencyConflictResult {
  posted: false;
  code: 'IDEMPOTENCY_CONFLICT';
  message: string;
  callId: string;
}

export type BoardPostResponse =
  | BoardPostSuccessResponse
  | UnreadBoardUpdatesResult
  | RoleDisabledInWorkflowResult
  | StaleStageResult
  | IdempotencyConflictResult;

/* -------------------------------------------------------------------------- */
/* 6. board_ask_user (UUID idempotent)                                        */
/* -------------------------------------------------------------------------- */

export interface BoardAskUserRequest {
  taskId?: string;
  runId?: string;
  question: string;
  whyAsking: string;
  options: BoardDecisionOption[];
  multiSelect?: boolean;
  freeformAllowed?: boolean;
  category?: BoardDecisionSpec['category'];
  targetRoleIds?: string[];
  /** Optional concise session title proposed by an agent for an auto-titled run */
  sessionTitle?: string;
  asRoleId?: string;
  callId?: string;
}

export interface BoardAskUserResponse {
  ok: true;
  runId: string;
  decisionId: string;
  post: BoardPost;
  decision: ActiveDecision;
  idempotentReplay?: boolean;
}

/* -------------------------------------------------------------------------- */
/* 7. board_edit & 8. board_retract (+ undo_retract)                          */
/* -------------------------------------------------------------------------- */

export interface AlreadyPulledError {
  ok: false;
  code: 'ALREADY_PULLED';
  message: string;
  runId: string;
  seq: number;
  pulledByRoleIds: string[];
  suggestedAction: 'supersede';
}

export interface BoardEditRequest {
  expectedPlanSeq?: number;
  mentions?: string[];
  summary?: string | null;
  runId?: string;
  seq: number;
  text: string;
  asRoleId?: string;
  callId?: string;
}

export type BoardEditResponse =
  | {
      ok: true;
      runId: string;
      post: BoardPost;
    }
  | AlreadyPulledError;

export interface BoardRetractRequest {
  runId?: string;
  seq: number;
  asRoleId?: string;
  callId?: string;
}

export type BoardRetractResponse =
  | {
      ok: true;
      runId: string;
      seq: number;
      retractedAtMs: number;
      undoDeadlineMs: number;
    }
  | AlreadyPulledError;

export interface BoardUndoRetractRequest {
  runId: string;
  seq: number;
  callId?: string;
}

export type BoardUndoRetractResponse =
  | {
      ok: true;
      runId: string;
      post: BoardPost;
    }
  | {
      ok: false;
      code: 'UNDO_WINDOW_EXPIRED' | 'ALREADY_PULLED' | 'POST_NOT_FOUND';
      message: string;
    };

/* -------------------------------------------------------------------------- */
/* answer_card (Atomic Multi-Surface Decision Resolution)                     */
/* -------------------------------------------------------------------------- */

export interface AnswerCardRequest {
  /** Either decisionId ("board:decision:<runId>:<seq>") or runId + seq */
  decisionId?: string;
  runId?: string;
  seq?: number;
  selectedOptionIds: string[];
  freeformText?: string;
  surface: DecisionSurface;
  callId?: string;
}

export interface DecisionAlreadyResolvedError {
  ok: false;
  code: 'DECISION_ALREADY_RESOLVED';
  message: string;
  runId: string;
  seq: number;
  decisionId: string;
  existingResolution: BoardDecisionResolution;
  winnerOptionIds?: string[];
  replySeq?: number;
}

export type AnswerCardResponse =
  | {
      ok: true;
      runId: string;
      seq: number;
      decisionId: string;
      resolution: BoardDecisionResolution;
      replyPost: BoardPost;
      doorbellTargets: string[];
    }
  | DecisionAlreadyResolvedError;

/* -------------------------------------------------------------------------- */
/* list_models & Role Configuration                                           */
/* -------------------------------------------------------------------------- */

export interface ListModelsRequest {
  client?: ClientKind;
  refresh?: boolean;
}

export interface ListModelsResponse {
  providers: ProviderCapability[];
  fetchedAtMs: number;
}

export interface CreateWorkflowPresetRequest {
  presetId?: string;
  name: string;
  description?: string;
  mode?: WorkflowMode;
  swarmStyle?: SwarmStyle;
  coordinatorRoleId?: string;
  includeAllEnabledRoles?: boolean;
  maxAutonomousTurns?: number;
  stages: WorkflowStage[];
  callId?: string;
}

export interface UpdateWorkflowPresetRequest {
  presetId: string;
  name?: string;
  description?: string;
  mode?: WorkflowMode;
  swarmStyle?: SwarmStyle;
  coordinatorRoleId?: string;
  includeAllEnabledRoles?: boolean;
  maxAutonomousTurns?: number;
  stages?: WorkflowStage[];
  callId?: string;
}

export interface WorkflowPresetMutationResponse {
  ok: true;
  workflow: WorkflowPreset;
  workflows: WorkflowPreset[];
}

export interface DeleteWorkflowPresetResponse {
  ok: true;
  presetId: string;
  workflows: WorkflowPreset[];
}

export interface UpdateRunRequest {
  title?: string;
  pinned?: boolean;
  unread?: boolean;
  archived?: boolean;
  status?: 'paused' | 'running';
}

export interface UpdateRunResponse { ok: true; run: BoardRun }
export interface DeleteRunResponse { ok: true; runId: string; mirrorCleanupFailedRunIds?: string[] }

export interface RecoverRunResponse {
  ok: true;
  run: BoardRun;
  wokenRoleIds: string[];
  resetMembers: string[];
}
export interface RetryRunMemberResponse { ok: true; member: BoardRunMember }

export interface CreateWorkspaceRequest { name?: string; workspaceCwd: string }
export interface UpdateWorkspaceRequest { name?: string; pinned?: boolean; archived?: boolean }
export interface WorkspaceMutationResponse {
  ok: true;
  workspace: OfferedProject;
  workspaces: OfferedProject[];
}
export interface DeleteWorkspaceResponse {
  mirrorCleanupFailedRunIds?: string[];
  ok: true;
  projectId: string;
  deletedRunIds: string[];
  workspaces: OfferedProject[];
}

export interface UpdateRoleProfileRequest {
  reasoningEffort?: ReasoningEffort | null;
  roleId: string;
  title?: string;
  responsibilities?: string;
  client?: ClientKind;
  model?: string | null;
  codexLaunchMode?: CodexLaunchMode;
  workspaceMode?: WorkspaceMode;
  sandboxMode?: SandboxMode;
  enabled?: boolean;
  avatarUrl?: string | null;
  accentColor?: string;
  callId?: string;
}

export interface UpdateRoleProfileResponse {
  ok: true;
  role: RoleProfile;
}

export interface CreateRoleProfileRequest {
  reasoningEffort?: ReasoningEffort | null;
  roleId: string;
  kind?: RoleProfileKind;
  title: string;
  responsibilities: string;
  client: ClientKind;
  model?: string | null;
  codexLaunchMode?: CodexLaunchMode;
  workspaceMode?: WorkspaceMode;
  sandboxMode?: SandboxMode;
  avatarUrl?: string | null;
  accentColor?: string;
  enabled?: boolean;
  callId?: string;
}

export interface CreateRoleProfileResponse {
  ok: true;
  role: RoleProfile;
}

export interface UploadAttachmentResponse {
  ok: true;
  attachment: BoardAttachment;
}

export interface WorkspaceFileEntry {
  path: string;
  name: string;
}

export interface ListRunFilesResponse {
  files: WorkspaceFileEntry[];
}

export interface DeleteRoleProfileResponse {
  ok: true;
  roleId: string;
}

/* -------------------------------------------------------------------------- */
/* Demo Director & HTTP Bootstrap Endpoints                                   */
/* -------------------------------------------------------------------------- */

export type DemoAction =
  | 'pull'
  | 'join'
  | 'decision'
  | 'flight'
  | 'timeliness'
  | 'reset';

export interface DemoActionRequest {
  action: DemoAction;
  runId?: string;
  callId?: string;
}

export interface DemoActionResponse {
  ok: true;
  action: DemoAction;
  runId: string;
  summary: string;
  events: BoardDeltaEvent[];
  runDetail?: RunDetail | null;
}

export interface HealthResponse {
  ok: true;
  dbPath: string;
  uptimeMs: number;
  globalRevision: number;
}

export interface BootstrapResponse {
  /** Opt-in window; legacy clients continue to receive complete activeRunDetail. */
  activeRunPage?: import('./types.js').RunPage | null;
  /** Atomic board_changes watermark revision paired with this bootstrap snapshot */
  revision?: number;
  workflows: WorkflowPreset[];
  roles: RoleProfile[];
  providers: ProviderCapability[];
  offeredProjects: OfferedProject[];
  dispatcher: DispatcherSummary;
  runs: RunSummaryCard[];
  activeRunDetail: RunDetail | null;
  projection: BoardSnapshotProjection;
  standaloneSessions: StandaloneSessionInfo[];
  liveActivities?: MemberLiveActivity[];
  serverInfo: {
    dbPath: string;
    uptimeMs: number;
    globalRevision: number;
    platform: string;
    version: string;
  };
}
