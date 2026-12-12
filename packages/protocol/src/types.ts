/**
 * Core domain types for 白板 (Whiteboard) V1.
 * Aligned with AGENT_SPEC.md §3, §4, §5 and README.md.
 */

export type RunStatus =
  | 'running'
  | 'waiting_decision'
  | 'paused'
  | 'completed'
  | 'archived';

export const CLIENT_KINDS = ['antigravity', 'codex', 'deepseek', 'claude', 'pi', 'opencode'] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];

export type OriginSurface =
  | `mcp:${ClientKind}`
  | `plugin:${ClientKind}`
  | 'hub_sheet'
  | 'inspect_clip'
  | `trigger:${string}`
  | 'bridge:feishu'
  | 'demo';

export type DecisionSurface =
  | 'hub'
  | 'embed'
  | 'hud'
  | 'bridge:feishu'
  | 'mcp'
  | 'demo';

export type PostKind =
  | 'spec'
  | 'deliverable'
  | 'note'
  | 'decision'
  | 'status';

export type StatusTag =
  | 'done'
  | 'approved'
  | 'changes-requested'
  | 'blocked';

export type PostStatus =
  | 'active'
  | 'edited'
  | 'superseded'
  | 'retracted'
  | 'expired';

export type Materialization =
  | 'standby'
  | 'spawning'
  | 'bound'
  | 'needs_attention';

export type WorkspaceMode = 'shared' | 'worktree';

export type SandboxMode = 'workspace-write' | 'read-only';

export type StandardReasoningEffort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type ReasoningEffort = StandardReasoningEffort | (string & {});

export interface ReasoningEffortOption {
  id: ReasoningEffort;
  label: string;
  description?: string;
}

interface ReasoningCapabilities {
  supportedReasoningEfforts?: ReasoningEffortOption[];
  defaultReasoningEffort?: ReasoningEffort | null;
  reasoningEffortNotice?: string;
}

export type CodexLaunchMode = 'auto' | 'cli_daemon';

export type StageHandoff = 'auto_on_done' | 'user_gate';

export type WorkflowMode = 'pipeline' | 'swarm';

export type SwarmStyle = 'roles' | 'capability';

export type RoleProfileKind = 'role' | 'capability';

export type SwarmGroupStatus = 'pending' | 'in_progress' | 'done' | 'blocked';

export interface SwarmWorkGroup {
  id: string;
  title: string;
  ownerRoleIds: string[];
  status: SwarmGroupStatus;
  summary?: string;
  children?: SwarmWorkGroup[];
  priority?: 'high' | 'normal' | 'low';
  locked?: boolean;
  mergedInto?: string;
}

export interface SwarmPlanEdit {
  expectedPlanSeq: number;
  reason: string;
  /** Omit groups to ask the coordinator to replan. */
  groups?: SwarmWorkGroup[];
}

export interface SwarmPlan {
  goal: string;
  groups: SwarmWorkGroup[];
  changeReason?: string;
  updatedAtMs: number;
  updatedBySeq?: number;
}

export const SESSION_RUN_STATES = ['idle', 'working', 'unverified', 'offline'] as const;
export type SessionRunState = (typeof SESSION_RUN_STATES)[number];
export type MemberExecutionMode = 'host' | 'external';
export const MEMBER_MODEL_SOURCES = ['explicit', 'host_hook', 'host_transcript', 'host_auto', 'host_unreported'] as const;
export type MemberModelSource = (typeof MEMBER_MODEL_SOURCES)[number];

export function isMemberModelSource(value: unknown): value is MemberModelSource {
  return MEMBER_MODEL_SOURCES.some(source => source === value);
}
export type DoorbellOutboxStatus = 'pending' | 'leased' | 'awaiting_external' | 'delivered' | 'failed';

export type IntegrationSupportTier = 'full' | 'compact' | 'skill_only' | 'roadmap' | 'unsupported';
export type IntegrationInstallStatus = 'not_installed' | 'installed' | 'outdated' | 'partial' | 'unsupported';

export interface AgentIntegrationCapabilities {
  skill: boolean;
  sidePanel: boolean;
  widget?: boolean;
  autoModelDetect: boolean;
  hooks: boolean;
}

export interface AgentIntegrationStatus {
  client: ClientKind;
  displayName: string;
  cliAvailable: boolean;
  configDirDetected: boolean;
  detectedPath: string | null;
  cliVersion: string | null;
  supportTier: IntegrationSupportTier;
  capabilities: AgentIntegrationCapabilities;
  installStatus: IntegrationInstallStatus;
  installedVersion: string | null;
  bundledVersion: string | null;
  targetPaths: string[];
  /** null when the host has not reported the current session or trust state. */
  loadedInSession: boolean | null;
  hooksTrusted: boolean | null;
  requiresHostRestart: boolean;
  requiresUserTrustConfirm: boolean;
  postInstallSteps: string[];
  notice: string | null;
}

export interface WorkflowStage {
  id: string;
  title: string;
  description?: string;
  roleIds: string[];
  handoff: StageHandoff;
}

export interface WorkflowPreset {
  presetId: string;
  name: string;
  description?: string;
  builtin: boolean;
  /** 'pipeline' (fixed stages) | 'swarm' (coordinator-led dynamic dispatch) */
  mode?: WorkflowMode;
  /** Swarm orchestration style when mode === 'swarm': 'roles' (default) | 'capability' */
  swarmStyle?: SwarmStyle;
  /** Coordinator roleId when mode === 'swarm' */
  coordinatorRoleId?: string;
  /** When mode === 'swarm', automatically enroll every currently enabled role profile */
  includeAllEnabledRoles?: boolean;
  maxAutonomousTurns: number;
  stages: WorkflowStage[];
}

export interface RoleProfile {
  /** Must match /^[a-z0-9][a-z0-9_-]{0,23}$/ */
  roleId: string;
  title: string;
  responsibilities: string;
  client: ClientKind;
  /** null means defer to the client's active/default model */
  model: string | null;
  reasoningEffort?: ReasoningEffort | null;
  codexLaunchMode: CodexLaunchMode;
  workspaceMode: WorkspaceMode;
  sandboxMode?: SandboxMode;
  enabled: boolean;
  sortOrder: number;
  accentColor?: string;
  avatarUrl?: string | null;
  builtin?: boolean;
  /** Profile pool kind: 'role' (default, 岗位编排) | 'capability' (能力编排) */
  kind?: RoleProfileKind;
}

export interface ModelQuotaInfo {
  /** Remaining quota percentage (0..100) */
  left: number;
  /** Human-readable countdown or ISO-8601 timestamp when window resets */
  resetsAt: string;
  /** Optional quota window descriptor, e.g. '5h' | 'daily' */
  windowLabel?: string;
}

export interface ClientModelInfo extends ReasoningCapabilities {
  id: string;
  label: string;
  client: ClientKind;
  isDefault?: boolean;
  contextWindow?: number;
  /** Live per-model quota (primarily Antigravity & metered providers) */
  quota?: ModelQuotaInfo;
  note?: string;
}

export interface QuotaWindowInfo {
  id: string;
  label: string;
  shortLabel?: string;
  usedPercent: number;
  leftPercent: number;
  resetsAt?: string | null;
  windowSeconds?: number | null;
  disabled?: boolean;
  modelFamilies?: string[];
}

export interface ProviderBillingInfo {
  id: string;
  label: string;
  amount: number;
  currency: string;
  available: boolean;
  notice?: string | null;
}

export interface ProviderUsageSnapshot {
  accountLabel?: string | null;
  planLabel?: string | null;
  windows: QuotaWindowInfo[];
  billing: ProviderBillingInfo[];
  observedAtMs: number;
  stale?: boolean;
  notice?: string | null;
  source?: string;
}

export interface ProviderCapability extends ReasoningCapabilities {
  client: ClientKind;
  displayName: string;
  /** Supports locking model when spawning a session (e.g. Claude CLI `--model`) */
  atStart: boolean;
  /** Supports passing explicit model on each doorbell/turn (e.g. Antigravity, DeepSeek) */
  perMessage: boolean;
  /** Active default model identifier surfaced honestly when model is null or fixed */
  defaultModel: string;
  /** Honest platform notice (e.g. Windows Codex: '客户端默认 · gpt-6.2-astra') */
  honestDefaultNotice?: string;
  /** True on platforms where requesting a non-default model requires a hold_confirm decision */
  requiresHoldConfirmForCustomModel?: boolean;
  /** True on Unix when Codex supports cli_daemon launch mode */
  supportsCliDaemon?: boolean;
  available: boolean;
  availabilityReason?: string;
  /** Live provider-level quota summary */
  quota?: ModelQuotaInfo;
  usage?: ProviderUsageSnapshot;
  models: ClientModelInfo[];
}

export interface BoardAttachment {
  id: string;
  kind: 'file' | 'snippet' | 'image' | 'diff' | 'link';
  label: string;
  path?: string;
  relPath?: string;
  sizeBytes?: number;
  content?: string;
  lineRange?: [number, number];
  mimeType?: string;
  preview?: string;
  url?: string;
}

export interface BoardDecisionOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface BoardDecisionResolution {
  decidedAtMs: number;
  decidedBySurface: DecisionSurface;
  selectedOptionIds: string[];
  freeformText?: string;
  replySeq: number;
}

export interface BoardDecisionSpec {
  /** Standing approval identifier: "board:decision:<runId>:<seq>" */
  decisionId: string;
  question: string;
  whyAsking: string;
  options: BoardDecisionOption[];
  multiSelect?: boolean;
  freeformAllowed?: boolean;
  category?: 'ambiguity' | 'user_gate' | 'hold_confirm' | 'turn_budget';
  targetRoleIds?: string[];
  resolution?: BoardDecisionResolution;
}

export interface BoardRun {
  canRecover?: boolean;
  interruptedReason?: string | null;
  pinned?: boolean;
  unread?: boolean;
  preArchiveStatus?: RunStatus | null;
  runId: string;
  projectId: string;
  workspaceCwd: string;
  title: string;
  /** True while the run title is auto-generated and eligible for agent summarization */
  titleAuto?: boolean;
  presetId: string;
  currentStageId: string | null;
  stageEpoch: number;
  stageStartedSeq: number;
  status: RunStatus;
  originSurface: OriginSurface;
  parentRunId: string | null;
  nextSeq: number;
  autonomousWakesSinceUser: number;
  maxAutonomousTurns: number;
  createdAtMs: number;
  updatedAtMs: number;
  /** Dynamic workgroup plan maintained by the coordinator in Swarm mode */
  swarmPlan?: SwarmPlan | null;
  /** Optional rolled-up member totals */
  tokensTotal?: number;
  costMicrosUsd?: number;
}

export interface BoardPost {
  taskId?: string;
  planSnapshot?: SwarmPlan;
  /** Original assignment remains readable as history, but no longer triggers these recipients. */
  withdrawnRoleIds?: string[];
  runId: string;
  seq: number;
  globalRevision: number;
  stageEpoch: number;
  rootSeq: number;
  replyToSeq: number | null;
  supersedesSeq: number | null;
  supersededBySeq: number | null;
  /** 'user' | 'system' | '<roleId>' */
  authorRole: string;
  /** 'user' | 'system' | '<client>:<bare_session_id>' */
  authorKey: string;
  body: string;
  summary?: string | null;
  /** Normalized mention tokens, e.g. ['@architect', '@user', 'at-all'] */
  mentions: string[];
  /** Explicit recipients override implicit reply and coordinator routing. */
  explicitMentions?: boolean;
  kind: PostKind;
  statusTag: StatusTag | null;
  decision: BoardDecisionSpec | null;
  attachments: BoardAttachment[];
  status: PostStatus;
  expiresAtMs: number | null;
  expireAfterStageId: string | null;
  /** Stage epoch bound when expireAfterStageId is set, preventing resurrection on rollback */
  expireAfterStageEpoch?: number | null;
  callId: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  /** Computed presentation & timeliness flags */
  isDeadChain?: boolean;
  /** True iff no targeted role has pulled this seq yet (human GUI views never lock) */
  canEditInPlace?: boolean;
  /** Set during board_read when this post supersedes an already-pulled seq <= prevLastPulledSeq */
  supersedesPulledSeq?: number | null;
  /** Enrolled roleIds that have pulled at or past this seq */
  pulledByRoleIds?: string[];
}

export interface BoardRunMember {
  executionMode?: MemberExecutionMode;
  modelSource?: MemberModelSource | null;
  /** Highest outbox sequence still awaiting a pull by the external session. */
  awaitingExternalSeq?: number | null;
  templateRoleId?: string | null;
  effectiveSandboxMode?: SandboxMode | null;
  effectiveReasoningEffort?: ReasoningEffort | null;
  appliedReasoningEffort?: ReasoningEffort | null;
  runId: string;
  roleId: string;
  /** null while 'standby'/'spawning'; '<client>:<bare_id>' once 'bound' */
  participantKey: string | null;
  effectiveClient: ClientKind;
  effectiveModel: string | null;
  workspaceCwd: string;
  materialization: Materialization;
  /** Advances ONLY when agent calls board_read (or Pre-[done] guard returns unreadPosts) */
  lastPulledSeq: number;
  pointPulledSeqs: number[];
  /** Highest seq notified via text-free idle doorbell */
  doorbellSeq: number;
  spawnRequestId: string | null;
  tokensTotal: number;
  costMicrosUsd: number;
  statusReason: string | null;
  /** Live telemetry used for verified-idle doorbell gating & Kanban cards */
  sessionState?: SessionRunState;
  currentActivity?: string | null;
  contextUsagePct?: number;
  updatedAtMs: number;
}

export interface JoinBarrierBranch {
  roleId: string;
  completed: boolean;
  completedSeq: number | null;
  statusTag: StatusTag | null;
}

export interface JoinBarrierState {
  stageId: string;
  stageTitle: string;
  stageEpoch: number;
  isParallel: boolean;
  requiredRoleIds: string[];
  completedRoleIds: string[];
  pendingRoleIds: string[];
  branches: JoinBarrierBranch[];
  isUnlocked: boolean;
  handoff: StageHandoff;
  nextStageId: string | null;
}

export interface ActiveDecision {
  /** Always "board:decision:<runId>:<seq>" */
  decisionId: string;
  runId: string;
  runTitle: string;
  projectId: string;
  seq: number;
  authorRole: string;
  authorClient?: ClientKind;
  spec: BoardDecisionSpec;
  createdAtMs: number;
}

export interface StageProgress {
  stage: WorkflowStage;
  index: number;
  status: 'completed' | 'active' | 'pending';
  /** Map of roleId -> latest qualifying [done]/[approved] seq for this stage */
  completedSeqs: Record<string, number>;
}

export interface RunDetail {
  run: BoardRun;
  preset: WorkflowPreset;
  members: BoardRunMember[];
  posts: BoardPost[];
  stages: StageProgress[];
  joinBarrierState: JoinBarrierState | null;
  activeDecisions: ActiveDecision[];
  globalRevision: number;
}

/** A partial history window, distinct from the full RunDetail contract. */
export interface RunPage {
  detail: RunDetail;
  /** Requirement and unresolved decision posts outside the loaded window. */
  pinnedPosts: BoardPost[];
  /** Exclusive upper bound for the next older page; null means no older posts. */
  beforeSeq: number | null;
  /** Highest stored sequence in the run, including posts outside this window. */
  latestSeq: number;
  /** Atomic board_changes watermark for merging later events. */
  revision: number;
}

export interface RunPageOptions {
  beforeSeq?: number;
  aroundSeq?: number;
  limit?: number;
}

export interface RunSummaryCard {
  canRecover?: boolean;
  interruptedReason?: string | null;
  pinned?: boolean;
  unread?: boolean;
  preArchiveStatus?: RunStatus | null;
  runId: string;
  projectId: string;
  workspaceCwd: string;
  title: string;
  /** True while the run title is auto-generated and eligible for agent summarization */
  titleAuto?: boolean;
  presetId: string;
  presetName: string;
  workflowMode?: WorkflowMode;
  swarmStyle?: SwarmStyle | null;
  coordinatorRoleId?: string | null;
  status: RunStatus;
  currentStageId: string | null;
  currentStageTitle: string | null;
  /** 1-based stage index for compact display (e.g. 3/5) */
  stageIndex: number;
  stageCount: number;
  activeRoleIds: string[];
  workingRoleIds?: string[];
  completedRoleIds: string[];
  autonomousWakesSinceUser: number;
  maxAutonomousTurns: number;
  tokensTotal: number;
  costMicrosUsd: number;
  pendingDecisionSeq: number | null;
  pendingDecisionRole: string | null;
  pendingDecisionQuestion: string | null;
  summaryNote: string | null;
  updatedAtMs: number;
  createdAtMs: number;
}

export interface ProjectRollup {
  projectId: string;
  name: string;
  workspaceCwd: string;
  activeRunCount: number;
  waitingDecisionCount: number;
  completedRunCount: number;
  totalRunCount: number;
  tokensTotal: number;
  costMicrosUsd: number;
}

export interface DispatcherSummary {
  /** Swimlane 1: Needs Your Decision */
  needsDecision: ActiveDecision[];
  /** Swimlane 2: Running Autonomously */
  runningAutonomously: RunSummaryCard[];
  /** Swimlane 3: Completed Today */
  completedToday: RunSummaryCard[];
  projectRollups: ProjectRollup[];
  totals: {
    activeRuns: number;
    waitingDecisions: number;
    completedToday: number;
    tokensTotal: number;
    costMicrosUsd: number;
  };
  updatedAtMs: number;
}

export interface StandingApprovalCard {
  /** Standing approval id: "board:decision:<runId>:<seq>" */
  id: string;
  runId: string;
  runTitle: string;
  projectId: string;
  seq: number;
  authorRole: string;
  authorClient: ClientKind;
  spec: BoardDecisionSpec;
  createdAtMs: number;
}

export interface BoardSnapshotProjection {
  summary: DispatcherSummary;
  standingApprovals: StandingApprovalCard[];
  /** Bound participantKeys whose intermediate peer handoffs remain quiet (islandAlert: false) */
  quietSessionIds: string[];
  globalRevision: number;
}

export interface OfferedProject {
  pinned?: boolean;
  archived?: boolean;
  createdAtMs?: number;
  updatedAtMs?: number;
  projectId: string;
  name: string;
  workspaceCwd: string;
}

export interface StandaloneSessionInfo {
  participantKey: string;
  client: ClientKind;
  model: string;
  projectName: string;
  workspaceCwd: string;
  state: SessionRunState;
  /** Strictly true: standalone non-opted-in sessions are never enrolled onto Boards */
  isolatedFromBoards: true;
  tokensTotal: number;
  costMicrosUsd: number;
  lastActiveAtMs: number;
}

export interface BoardDeltaBase {
  globalRevision: number;
  /** Monotonic board_changes.revision for exact SSE catch-up / Last-Event-ID */
  revision?: number;
  timestampMs: number;
}

export interface BoardChangeRecord {
  revision: number;
  runId: string | null;
  delta: BoardDeltaEvent;
  createdAtMs: number;
}

export type BoardDeltaEvent =
  | (BoardDeltaBase & { type: 'ProvidersUpdated'; providers: ProviderCapability[] })
  | (BoardDeltaBase & { type: 'WorkflowsUpdated'; workflows: WorkflowPreset[] })
  | (BoardDeltaBase & { type: 'WorkspacesUpdated'; workspaces: OfferedProject[] })
  | (BoardDeltaBase & { type: 'RunUpdated'; runId: string; run: BoardRun })
  | (BoardDeltaBase & { type: 'RunDeleted'; runId: string; workspaceCwd: string })
  | (BoardDeltaBase & {
      type: 'RunCreated';
      run: BoardRun;
      members: BoardRunMember[];
      specPost: BoardPost | null;
    })
  | (BoardDeltaBase & {
      type: 'PostCreated';
      runId: string;
      post: BoardPost;
    })
  | (BoardDeltaBase & {
      type: 'PostEdited';
      runId: string;
      post: BoardPost;
    })
  | (BoardDeltaBase & {
      type: 'PostRetracted';
      runId: string;
      seq: number;
      retractedAtMs: number;
      undoDeadlineMs: number;
    })
  | (BoardDeltaBase & {
      type: 'PostSuperseded';
      runId: string;
      supersededSeq: number;
      supersedingPost: BoardPost;
    })
  | (BoardDeltaBase & {
      type: 'MemberPulled';
      runId: string;
      roleId: string;
      prevLastPulledSeq: number;
      lastPulledSeq: number;
      sweptSeqs: number[];
    })
  | (BoardDeltaBase & {
      type: 'MemberUpdated';
      runId: string;
      member: BoardRunMember;
    })
  | (BoardDeltaBase & {
      type: 'StageAdvanced';
      runId: string;
      fromStageId: string | null;
      toStageId: string | null;
      stageEpoch?: number;
      stageStartedSeq: number;
      runStatus: RunStatus;
    })
  | (BoardDeltaBase & {
      type: 'JoinBarrierUpdated';
      runId: string;
      joinBarrier: JoinBarrierState;
    })
  | (BoardDeltaBase & {
      type: 'DecisionRequested';
      runId: string;
      decision: ActiveDecision;
      post: BoardPost;
    })
  | (BoardDeltaBase & {
      type: 'DecisionResolved';
      runId: string;
      seq: number;
      decisionId: string;
      resolution: BoardDecisionResolution;
      replyPost: BoardPost;
    })
  | (BoardDeltaBase & {
      type: 'DoorbellFired';
      runId: string;
      roleId: string;
      client: ClientKind;
      model: string | null;
      throughSeq: number;
      lastPulledSeq: number;
      doorbellText: string;
      isLazySpawn: boolean;
    })
  | (BoardDeltaBase & {
      type: 'FlightTriggered';
      flightId: string;
      runId: string;
      fromPostSeq: number;
      fromRoleId: string;
      toRoleId: string;
      toClient: ClientKind;
      arrivesLazySpawn: boolean;
      badge?: string;
      routeKind?: 'chat_to_kanban' | 'hud_to_role';
    })
  | (BoardDeltaBase & {
      type: 'SnapshotReset';
      reason: 'demo_reset' | 'external_wal_sync' | 'reconnect';
      projection?: BoardSnapshotProjection;
    });

export type LiveStepKind = 'read' | 'search' | 'edit' | 'command' | 'tool';
export type LiveStepStatus = 'running' | 'done' | 'error';
export type MemberLivePhase = 'spawning' | 'thinking' | 'tool' | 'composing';

export interface MemberLiveStep {
  id: string;
  kind: LiveStepKind;
  label: string;
  target: string;
  status: LiveStepStatus;
  updatedAtMs: number;
}

export interface MemberLiveActivity {
  runId: string;
  roleId: string;
  startedAtMs: number;
  updatedAtMs: number;
  phase: MemberLivePhase;
  thoughtLine: string;
  steps: MemberLiveStep[];
  totalSteps: number;
}

export type LiveActivitySseEvent =
  | { type: 'upsert'; activity: MemberLiveActivity }
  | { type: 'clear'; runId: string; roleId: string };
