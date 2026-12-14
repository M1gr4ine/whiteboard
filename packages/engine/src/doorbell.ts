import crypto from 'node:crypto';
import {
  DEFAULT_PROVIDER_CAPABILITIES,
  type BoardDeltaEvent,
  type BoardRunMember,
  type ClientKind,
  type CodexLaunchMode,
  type ProviderCapability,
  type SandboxMode,
  type SessionRunState,
  type StandaloneSessionInfo,
} from '@whiteboard/protocol';
import {
  type BoardStore,
  type OutboxRecord,
  type StoredBoardMember,
  stripStoredMemberMeta,
} from './store.js';

export interface DoorbellDeliveryPayload {
  eventId?: string;
  triggerSeqs?: number[];
  /** Recheck the lease and prepared post revisions after asynchronous prompt assembly. */
  checkBeforeSend?: (posts: ReadonlyArray<{ seq: number; globalRevision: number }>) => 'send' | 'skip' | 'retry';
  runId: string;
  runTitle: string;
  roleId: string;
  participantKey: string | null;
  client: ClientKind;
  model: string | null;
  codexLaunchMode: CodexLaunchMode;
  sandboxMode?: SandboxMode;
  reasoningEffort?: string | null;
  workspaceCwd: string;
  throughSeq: number;
  lastPulledSeq: number;
  doorbellText: string;
  isLazySpawn: boolean;
}

export interface SpawnResult {
  participantKey: string;
  initialState?: SessionRunState;
}

export type DeliveryResult = SpawnResult | 'skip' | 'retry';

export interface DoorbellTransport {
  spawnSession(
    payload: DoorbellDeliveryPayload,
  ): Promise<DeliveryResult> | DeliveryResult;
  enqueueDoorbell(payload: DoorbellDeliveryPayload): Promise<void | 'skip' | 'retry'> | void | 'skip' | 'retry';
  hasActiveTurn?(runId: string): boolean;
  reprobeProvider?(client: ClientKind): Promise<ProviderCapability | null>;
}

export interface UnavailableOutboxItem {
  record: OutboxRecord;
  token?: string;
  participantKey: string | null;
}

export interface SessionLiveState {
  participantKey: string;
  client: ClientKind;
  model?: string;
  appliedReasoningEffort?: string | null;
  projectName?: string;
  workspaceCwd?: string;
  state: SessionRunState;
  openRequestCount: number;
  activeSubagentCount: number;
  tokensTotal?: number;
  costMicrosUsd?: number;
  currentActivity?: string | null;
  lastActiveAtMs?: number;
}

export type DoorbellNotifyOutcome =
  | { status: 'fired'; isLazySpawn: boolean; payload: DoorbellDeliveryPayload }
  | { status: 'deferred'; reason: string }
  | { status: 'skipped'; reason: string }
  | {
      status: 'hold_confirm';
      roleId: string;
      requestedModel: string;
      defaultModel: string;
    }
  | { status: 'turn_budget_exceeded'; roleId: string };

/**
 * Formats the strictly text-free Idle Doorbell notification.
 * Carries ZERO post prose so 100% of post custody stays editable/retractable
 * in SQLite until the target agent actually executes `board_read`.
 */
export function formatDoorbellText(params: {
  runId: string;
  runTitle: string;
  roleId: string;
  throughSeq: number;
  lastPulledSeq: number;
}): string {
  return `[Whiteboard · Run ${params.runId} (${params.runTitle}) · @${params.roleId}] Updates through #${params.throughSeq}. Call board_read(runId: '${params.runId}', since: ${params.lastPulledSeq}) to pull context.`;
}

/**
 * Strict verified-idle gate:
 * NEVER treat `"unverified"`, `"working"`, or `"offline"` as `"idle"`.
 * Also refuses to fire while open requests or active subagents exist.
 */
export function isVerifiedIdle(
  liveState:
    | Pick<
        SessionLiveState,
        'state' | 'openRequestCount' | 'activeSubagentCount'
      >
    | null
    | undefined,
): boolean {
  if (!liveState) return false;
  return (
    liveState.state === 'idle' &&
    liveState.openRequestCount === 0 &&
    liveState.activeSubagentCount === 0
  );
}

/**
 * Default in-memory transport recording every lazy spawn and doorbell delivery.
 * Deduplicates enqueues by `eventId`.
 */
export class InMemoryDoorbellTransport implements DoorbellTransport {
  readonly spawns: DoorbellDeliveryPayload[] = [];
  readonly deliveries: DoorbellDeliveryPayload[] = [];
  private readonly seenEventIds = new Set<string>();
  private readonly spawnResults = new Map<string,SpawnResult>();

  spawnSession(payload: DoorbellDeliveryPayload): SpawnResult {
    const prior = payload.eventId && this.spawnResults.get(payload.eventId);
    if (prior) return prior;
    this.spawns.push(payload);
    this.deliveries.push(payload);
    if (payload.eventId) {
      this.seenEventIds.add(payload.eventId);
    }
    const shortId = crypto.randomBytes(4).toString('hex');
    const result: SpawnResult = { participantKey: `${payload.client}:${payload.roleId}-${shortId}`, initialState: 'working' };
    if (payload.eventId) this.spawnResults.set(payload.eventId,result);
    return result;
  }

  enqueueDoorbell(payload: DoorbellDeliveryPayload): void {
    if (payload.eventId && this.seenEventIds.has(payload.eventId)) {
      return;
    }
    if (payload.eventId) {
      this.seenEventIds.add(payload.eventId);
    }
    this.deliveries.push(payload);
  }
}

export interface DoorbellManagerOptions {
  store: BoardStore;
  transport?: DoorbellTransport | null;
  platform?: NodeJS.Platform;
  providers?: ProviderCapability[];
  now: () => number;
  emit: (event: BoardDeltaEvent) => void;
  isStillTargeted?: (record: OutboxRecord, seq: number) => boolean;
  onHold?: (record: OutboxRecord, outcome: DoorbellNotifyOutcome) => void;
  onManualDeliveryFailure?: (record: OutboxRecord, token: string, participantKey: string | null, message: string) => void;
  onProviderUnavailable?: (runId: string, client: ClientKind, reason: string, items: UnavailableOutboxItem[]) => void;
}

function isPromiseLike<T>(value: T | Promise<T>): value is Promise<T> {
  return (
    typeof value === 'object' &&
    value !== null &&
    'then' in value &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

export class DoorbellManager {
  private readonly store: BoardStore;
  readonly transport: DoorbellTransport;
  readonly platform: NodeJS.Platform;
  private readonly providers: Map<ClientKind, ProviderCapability>;
  private readonly now: () => number;
  private readonly emit: (event: BoardDeltaEvent) => void;

  private readonly observedSessions = new Map<string, SessionLiveState>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly demoTransport = new InMemoryDoorbellTransport();
  private readonly isStillTargeted: DoorbellManagerOptions['isStillTargeted'];
  private readonly onHold?: DoorbellManagerOptions['onHold'];
  private readonly onManualDeliveryFailure?: DoorbellManagerOptions['onManualDeliveryFailure'];
  private readonly onProviderUnavailable?: DoorbellManagerOptions['onProviderUnavailable'];
  private readonly providerProbes = new Map<ClientKind, Promise<void>>();
  private readonly pendingUnavailable = new Map<ClientKind, Map<string, { record: OutboxRecord; participantKey: string | null }>>();
  private readonly unavailableReported = new Map<string, { runId: string; client: ClientKind; signature: string }>();
  private timer?: ReturnType<typeof setTimeout>;
  private timerDueAtMs: number | null = null;
  private recoveryStarted = false;
  private closed = false;
  private readonly hasHostTransport: boolean;

  constructor(options: DoorbellManagerOptions) {
    this.store = options.store;
    this.onHold = options.onHold;
    this.isStillTargeted = options.isStillTargeted;
    this.onManualDeliveryFailure = options.onManualDeliveryFailure;
    this.onProviderUnavailable = options.onProviderUnavailable;
    this.hasHostTransport = options.transport !== null;
    this.transport = options.transport ?? new InMemoryDoorbellTransport();
    this.platform = options.platform ?? process.platform;
    this.now = options.now;
    this.emit = options.emit;
    this.providers = new Map(
      (options.providers ?? DEFAULT_PROVIDER_CAPABILITIES).map((p) => [
        p.client,
        p,
      ]),
    );
    this.store.onOutboxDeadline = (dueAtMs) => this.armTimerAt(dueAtMs);
  }

  setProviders(providers: ProviderCapability[]): void {
    this.providers.clear();
    for (const p of providers) {
      this.providers.set(p.client, p);
      if (p.available !== false) {
        this.clearUnavailableForClient(p.client);
      }
    }
  }

  private clearUnavailableForClient(client: ClientKind): void {
    for (const [eventId, entry] of this.unavailableReported) {
      if (entry.client === client) this.unavailableReported.delete(eventId);
    }
  }

  hasActiveTurn(runId: string): boolean {
    return this.transport.hasActiveTurn?.(runId) ?? false;
  }

  private appendRunChange(runId: string, now: number): BoardDeltaEvent | undefined {
    const run = this.store.getRun(runId);
    if (!run) return;
    return this.store.appendChange(runId, { type: 'RunUpdated', runId, run, timestampMs: now,
      globalRevision: this.store.nextGlobalRevision() }, now);
  }

  /**
   * Registers or updates live session state from an external observer.
   * Standalone sessions NEVER enter board_runs or receive doorbells.
   * Enrolled sessions transitioning into verified `idle` flush queued doorbells & outbox rows.
   */
  observeSession(state: SessionLiveState, demoRunId?: string): DoorbellNotifyOutcome[] {
    if (demoRunId && !this.store.isDemoRun(demoRunId)) return [];
    const observationKey = demoRunId ? `${demoRunId}/${state.participantKey}` : state.participantKey;
    this.observedSessions.set(observationKey, {
      ...state,
      lastActiveAtMs: state.lastActiveAtMs ?? this.now(),
    });

    // Strict opt-in isolation: check if this participantKey is enrolled in any active run
    const enrolled = demoRunId ? this.store.listMembers(demoRunId).filter(m=>m.participantKey===state.participantKey)
      : this.store.findActiveMembersByParticipant(state.participantKey);
    if (enrolled.length === 0) {
      return [];
    }

    const nowMs = this.now();
    const outcomes: DoorbellNotifyOutcome[] = [];

    for (const member of enrolled) {
      const change = this.store.withWriteTransaction(() => {
        const current = this.store.getMember(member.runId, member.roleId);
        if (!current || current.participantKey !== state.participantKey) return;
        const patch: Partial<StoredBoardMember> = {};
        let dirty = false;
        if (current.sessionState !== state.state) {
          patch.sessionState = state.state;
          dirty = true;
        }
        if (state.tokensTotal !== undefined && current.tokensTotal !== state.tokensTotal) {
          patch.tokensTotal = state.tokensTotal;
          dirty = true;
        }
        if (state.costMicrosUsd !== undefined && current.costMicrosUsd !== state.costMicrosUsd) {
          patch.costMicrosUsd = state.costMicrosUsd;
          dirty = true;
        }
        if (state.currentActivity !== undefined && current.currentActivity !== state.currentActivity) {
          patch.currentActivity = state.currentActivity;
          dirty = true;
        }
        if (state.appliedReasoningEffort !== undefined && current.appliedReasoningEffort !== state.appliedReasoningEffort) {
          patch.appliedReasoningEffort = state.appliedReasoningEffort;
          dirty = true;
        }
        if (!dirty) return;
        const updated = this.store.updateMember(member.runId, member.roleId, {
          ...patch,
          updatedAtMs: nowMs,
        });
        return this.store.appendChange(member.runId, {
          type: 'MemberUpdated', runId: member.runId, timestampMs: nowMs,
          globalRevision: this.store.nextGlobalRevision(), member: stripStoredMemberMeta(updated),
        }, nowMs);
      });
      if (change) this.emit(change);

      if (member.executionMode === 'external' || !isVerifiedIdle(state)) {
        continue;
      }

      outcomes.push(...this.recover(member.runId,member.roleId));
    }

    return outcomes;
  }

  registerHostedIdle(state: SessionLiveState): void {
    this.observedSessions.set(state.participantKey, { ...state, lastActiveAtMs: this.now() });
  }

  /**
   * Returns strictly isolated standalone sessions (never enrolled in any board run).
   */
  getStandaloneSessions(boundKeys?: string[]): StandaloneSessionInfo[] {
    if (!this.observedSessions.size) return [];
    const enrolledKeys = new Set(boundKeys ?? this.store.listAllBoundMembers().map(m => m.participantKey));
    const standalone: StandaloneSessionInfo[] = [];
    for (const [key, session] of this.observedSessions) {
      if (key !== session.participantKey || enrolledKeys.has(session.participantKey)) {
        continue;
      }
      const provider = this.providers.get(session.client);
      standalone.push({
        participantKey: session.participantKey,
        client: session.client,
        model: session.model ?? provider?.defaultModel ?? 'default',
        projectName: session.projectName ?? 'workspace',
        workspaceCwd: session.workspaceCwd ?? process.cwd(),
        state: session.state,
        isolatedFromBoards: true,
        tokensTotal: session.tokensTotal ?? 0,
        costMicrosUsd: session.costMicrosUsd ?? 0,
        lastActiveAtMs: session.lastActiveAtMs ?? this.now(),
      });
    }

    return standalone.sort((a, b) => b.lastActiveAtMs - a.lastActiveAtMs);
  }

  clearPendingForRun(runId: string): void {
    for (const member of this.store.listMembers(runId)) {
      if (member.participantKey) this.observedSessions.delete(`${runId}/${member.participantKey}`);
    }
    for (const [eventId, entry] of this.unavailableReported) {
      if (entry.runId === runId) this.unavailableReported.delete(eventId);
    }
    for (const queue of this.pendingUnavailable.values()) {
      for (const [eventId, item] of queue) {
        if (item.record.runId === runId) queue.delete(eventId);
      }
    }
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.timerDueAtMs = null;
    }
  }

  private armTimerAt(targetMs: number): void {
    if (this.closed || !this.recoveryStarted) return;
    if (this.timer && this.timerDueAtMs !== null && this.timerDueAtMs <= targetMs) return;
    this.clearTimer();
    const delay = Math.max(1, Math.min(targetMs - this.now() + 1, 2_147_483_647));
    this.timerDueAtMs = targetMs;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.timerDueAtMs = null;
      try { this.recover(); }
      catch (error) { process.emitWarning(String(error), 'WhiteboardOutboxRecovery'); }
    }, delay);
    this.timer.unref();
  }

  private scheduleNextRecovery(): void {
    if (this.closed || !this.recoveryStarted) return;
    const due = this.store.nextOutboxDeadlineMs();
    if (due === null) {
      this.clearTimer();
      return;
    }
    this.armTimerAt(due);
  }

  hasScheduledRecoveryTimer(): boolean {
    return this.timer !== undefined;
  }

  startRecovery(): void {
    if (this.recoveryStarted || this.closed) return;
    this.recoveryStarted = true;
    try { this.recover(); }
    catch (error) { process.emitWarning(String(error), 'WhiteboardOutboxRecovery'); }
  }

  recover(runId?: string, roleId?: string): DoorbellNotifyOutcome[] {
    if (this.closed) return [];
    const now = this.now();
    const ready = this.store.recoveryStatuses(now, runId, roleId);
    if (!ready.length) {
      this.scheduleNextRecovery();
      return [];
    }
    const changes = ready.some(row => row.status === 'leased') ? this.store.withWriteTransaction(() => {
      const expired = this.store.prepare(`UPDATE board_doorbell_outbox
        SET status='pending', lease_until_ms=NULL, lease_token=NULL
        WHERE status='leased' AND COALESCE(lease_until_ms,0)<=?
        AND (? IS NULL OR run_id=?) AND (? IS NULL OR role_id=?) RETURNING run_id`)
        .all(now, runId ?? null, runId ?? null, roleId ?? null, roleId ?? null);
      const runIds = new Set(expired.map(row => String(row.run_id)));
      return [...runIds].flatMap(id => {
        const change = this.appendRunChange(id, now);
        return change ? [change] : [];
      });
    }) : [];
    for (const change of changes) this.emit(change);
    if (ready.some(row => row.status === 'awaiting_external')) {
      for (const change of this.store.retireDeadExternalNotices(now, runId, roleId)) this.emit(change);
    }
    const outcomes = this.store.listReadyOutbox(this.now(), runId, roleId).map(record => {
      const result = this.dispatchOutboxRecord(record);
      if (result.status === 'hold_confirm' || result.status === 'turn_budget_exceeded') {
        this.onHold?.(record, result);
      }
      return result;
    });
    this.scheduleNextRecovery();
    return outcomes;
  }

  async drain(): Promise<void> {
    while (this.inFlight.size) await Promise.all([...this.inFlight]);
  }

  close(): void {
    this.closed = true;
    this.clearTimer();
  }

  private liveTriggers(record: OutboxRecord, member: StoredBoardMember, now: number) {
    return this.store.liveTriggerSeqs(record, member, now, this.isStillTargeted);
  }

  dispatchOutboxRecord(record: OutboxRecord, options?: {countTowardAutonomousBudget?: boolean}): DoorbellNotifyOutcome {
    if (this.closed) return {status:'deferred',reason:'closed'};
    const {eventId,runId,roleId} = record;
    const claim = this.store.withWriteTransaction(() => {
      const now = this.now();
      const demo = this.store.isDemoRun(runId);
      const member = this.store.getMember(runId,roleId);
      if (member?.executionMode !== 'external' && !demo && !this.hasHostTransport) return { outcome: {status:'deferred',reason:'host_transport_unavailable'} as DoorbellNotifyOutcome };
      const unavailable = { outcome: { status: 'skipped', reason: 'already_leased_or_delivered' } as const };
      const retire = (reason: string) => {
        const token = this.store.leaseOutboxRecord(eventId, now + 60000, now);
        if (!token) return unavailable;
        this.store.markOutboxDelivered(eventId, token, now);
        return { outcome: { status: 'skipped', reason } as const, change: this.appendRunChange(runId, now) };
      };
      const run = this.store.getRun(runId);
      record = this.store.getOutboxRecord(eventId) ?? record;
      if (!run || !member || run.status === 'completed' || run.status === 'archived') return retire('terminal');
      if (member.executionMode !== 'external' && run.status !== 'running') return { outcome: { status: 'deferred', reason: run.status } as const };
      const triggers = this.liveTriggers(record, member, now);
      if (!triggers.length) return retire('no_live_triggers');
      if ((record.kind === 'spawn' || record.kind === 'doorbell') &&
          this.store.heldCompletionSeqs(runId, roleId, triggers, now).length === triggers.length) {
        return { outcome: { status: 'deferred', reason: 'swarm_wait' } as const };
      }
      const targetSeq = triggers[triggers.length - 1];
      const countBudget = record.triggerSeqs ? this.store.batchCostsTurn(runId, triggers)
        : options?.countTowardAutonomousBudget ?? record.countTowardAutonomousBudget;
      if (member.executionMode === 'external') {
        const token = this.store.leaseOutboxRecord(eventId, now + 60000, now);
        if (!token) return unavailable;
        this.store.prepare(`UPDATE board_doorbell_outbox SET status='awaiting_external', lease_until_ms=NULL, lease_token=NULL
          WHERE event_id=? AND lease_token=?`).run(eventId, token);
        const change = this.store.appendChange(runId, {
          type: 'MemberUpdated', runId, timestampMs: now, globalRevision: this.store.nextGlobalRevision(),
          member: stripStoredMemberMeta(this.store.getMember(runId, roleId)!),
        }, now);
        return { outcome: { status: 'deferred', reason: 'awaiting_external' } as DoorbellNotifyOutcome, change };
      }
      const spawn = member.materialization === 'standby' || (member.materialization === 'spawning' && !member.participantKey);
      const observed = member.participantKey ? (demo ? this.observedSessions.get(`${runId}/${member.participantKey}`) : undefined) ??
        this.observedSessions.get(member.participantKey) : undefined;
      if (!spawn && (!member.participantKey || member.sessionState !== 'idle' || !isVerifiedIdle(observed))) {
        return { outcome: { status: 'deferred', reason: 'requires_verified_idle' } as const };
      }
      const token = this.store.leaseOutboxRecord(eventId, now + 60000, now);
      if (!token) return unavailable;
      const defer = (outcome:DoorbellNotifyOutcome) => {
        this.store.releaseOutboxLease(eventId,token,now);
        return {outcome};
      };
      const provider = this.providers.get(member.effectiveClient);
      if (provider && provider.available === false) {
        const signature = `${record.targetSeq}:${record.kind}`;
        const reported = this.unavailableReported.get(eventId);
        const alreadyReported = record.kind !== 'manual_retry' && reported?.client === member.effectiveClient && reported.signature === signature;
        if (!demo && !alreadyReported && this.transport.reprobeProvider) {
          this.store.releaseOutboxLease(eventId, token, now);
          return {
            outcome: { status: 'deferred', reason: 'provider_unavailable' } as DoorbellNotifyOutcome,
            reprobe: { client: member.effectiveClient, record, participantKey: member.participantKey },
          };
        }
        if (!demo && !alreadyReported) {
          const reason = provider.availabilityReason || '客户端当前不可用';
          if (record.kind === 'manual_retry') {
            return {
              outcome: { status: 'deferred', reason: 'provider_unavailable' } as DoorbellNotifyOutcome,
              unavailableNow: {
                client: member.effectiveClient,
                reason,
                signature,
                item: { record, token, participantKey: member.participantKey },
              },
            };
          }
          this.store.releaseOutboxLease(eventId, token, now);
          return {
            outcome: { status: 'deferred', reason: 'provider_unavailable' } as DoorbellNotifyOutcome,
            unavailableNow: {
              client: member.effectiveClient,
              reason,
              signature,
              item: { record, participantKey: member.participantKey },
            },
          };
        }
        return defer({status:'deferred',reason:'provider_unavailable'});
      }
      const defaultModel = provider?.defaultModel ?? 'default';
      if (
        spawn &&
        provider?.requiresHoldConfirmForCustomModel &&
        member.effectiveModel &&
        member.effectiveModel !== defaultModel
      ) {
        return defer({status:'hold_confirm',roleId,requestedModel:member.effectiveModel,defaultModel});
      }
      if (countBudget && run.maxAutonomousTurns > 0) {
        const reservations = this.store.prepare("SELECT count(*) AS n FROM board_doorbell_outbox WHERE run_id=? AND event_id<>? AND status='leased' AND lease_until_ms>? AND count_toward_autonomous_budget=1")
          .get(runId,eventId,now) as {n:number};
        if (run.autonomousWakesSinceUser >= run.maxAutonomousTurns) return defer({status:'turn_budget_exceeded',roleId});
        if (run.autonomousWakesSinceUser + reservations.n >= run.maxAutonomousTurns) return defer({status:'deferred',reason:'budget_reserved'});
      }
      if (record.kind === 'spawn' || record.kind === 'doorbell') {
        this.store.prepare('UPDATE board_doorbell_outbox SET batch_sealed=1, count_toward_autonomous_budget=? WHERE event_id=?')
          .run(Number(countBudget), eventId);
      }
      const roleProfile = this.store.getRoleProfile(member.templateRoleId ?? roleId);
      const sandboxMode: SandboxMode =
        member.effectiveSandboxMode ?? roleProfile?.sandboxMode ??
        (roleId === 'reviewer' ? 'read-only' : 'workspace-write');
      const payload: DoorbellDeliveryPayload = {
        eventId,runId,roleId,runTitle:run.title,participantKey:member.participantKey,
        client:member.effectiveClient,model:this.resolveDeliveryModel(member),reasoningEffort:member.effectiveReasoningEffort ?? null,
        codexLaunchMode:roleProfile?.codexLaunchMode ?? 'auto',
        sandboxMode,
        workspaceCwd:member.workspaceCwd,throughSeq:targetSeq,lastPulledSeq:member.lastPulledSeq,
        doorbellText:formatDoorbellText({runId,runTitle:run.title,roleId,throughSeq:targetSeq,lastPulledSeq:member.lastPulledSeq}),
        isLazySpawn:spawn,
        triggerSeqs: record.kind === 'manual_retry' ? [] : triggers,
        checkBeforeSend: posts => this.store.withReadTransaction(() => {
          const at = this.now();
          const leased = this.store.getOutboxRecord(eventId);
          if (leased?.leaseToken !== token || (leased.leaseUntilMs ?? 0) <= at) return 'retry';
          if (this.store.getRun(runId)?.status !== 'running') return 'retry';
          const current = this.store.getMember(runId, roleId)!;
          const live = this.liveTriggers(leased, current, at);
          if (!live.length) return 'skip';
          if (live.length !== triggers.length || live.some((seq, i) => seq !== triggers[i])) return 'retry';
          return this.store.promptStillCurrent(runId, current, posts, at) ? 'send' : 'retry';
        }),
      };
      return {token, payload, countBudget, targetSeq, demo, change: this.appendRunChange(runId, now)};
    });
    if ('change' in claim && claim.change) this.emit(claim.change);
    if ('reprobe' in claim && claim.reprobe) {
      this.scheduleProviderReprobe(claim.reprobe);
      return claim.outcome;
    }
    if ('unavailableNow' in claim && claim.unavailableNow) {
      const { client, reason, signature, item } = claim.unavailableNow;
      if (item.record.kind !== 'manual_retry') {
        this.unavailableReported.set(eventId, { runId, client, signature });
      }
      this.onProviderUnavailable?.(runId, client, reason, [item]);
      return claim.outcome;
    }
    if (claim.outcome) {
      if (claim.outcome.status === 'deferred' && claim.outcome.reason === 'awaiting_external') {
        this.scheduleNextRecovery();
      }
      return claim.outcome;
    }
    this.scheduleNextRecovery();
    const {token, payload, countBudget, targetSeq} = claim;
    const requeue = () => {
      if (this.closed) return;
      const now = this.now();
      const change = this.store.withWriteTransaction(() => {
        if (this.store.releaseOutboxLease(eventId, token, now)) return this.appendRunChange(runId, now);
      });
      if (change) this.emit(change);
      this.scheduleNextRecovery();
    };
    const rejected = (error: unknown): DoorbellNotifyOutcome => {
      if (this.closed) return { status: 'deferred', reason: 'closed' };
      if (record.kind === 'manual_retry' && this.onManualDeliveryFailure) {
        const message = error instanceof Error ? error.message : String(error);
        this.onManualDeliveryFailure(record, token, payload.participantKey, `唤醒失败：${message}`);
        this.scheduleNextRecovery();
        return { status: 'skipped', reason: 'manual_delivery_failed' };
      }
      requeue();
      return { status: 'deferred', reason: 'transport_or_ack_failed' };
    };
    const acknowledge = (result?: DeliveryResult | void) => {
      if (result === 'retry') {
        requeue();
        this.armTimerAt(this.now() + 25);
        return;
      }
      if (this.closed) return;
      const now = this.now();
      const changes = this.store.withWriteTransaction(():BoardDeltaEvent[] => {
        if (!this.store.markOutboxDelivered(eventId,token,now)) return [];
        this.unavailableReported.delete(eventId);
        if (result === 'skip') {
          const change = this.appendRunChange(runId, now);
          return change ? [change] : [];
        }
        const current = this.store.getMember(runId,roleId)!;
        const run = this.store.getRun(runId)!;
        if (countBudget) this.store.updateRun(runId,{autonomousWakesSinceUser:run.autonomousWakesSinceUser+1,updatedAtMs:now});
        const member = this.store.updateMember(runId,roleId,{
          doorbellSeq:Math.max(targetSeq,current.doorbellSeq),updatedAtMs:now,statusReason:null,
          ...(result ? {participantKey:result.participantKey, materialization:'bound' as const,sessionState:result.initialState ?? 'working',spawnRequestId:eventId} : {}),
        });
        const globalRevision = this.store.nextGlobalRevision();
        return [
          this.store.appendChange(runId,{type:'MemberUpdated',runId,globalRevision,timestampMs:now,member:stripStoredMemberMeta(member)},now),
          this.store.appendChange(runId,{type:'DoorbellFired',runId,roleId,globalRevision,timestampMs:now,client:payload.client,model:payload.model,
            throughSeq:targetSeq,lastPulledSeq:member.lastPulledSeq,doorbellText:payload.doorbellText,isLazySpawn:payload.isLazySpawn},now),
        ];
      });
      for (const change of changes) this.emit(change);
      this.scheduleNextRecovery();
    };
    const adapter = claim.demo ? this.demoTransport : this.transport;
    let delivery: DeliveryResult | void | Promise<DeliveryResult | void>;
    try {
      delivery = payload.isLazySpawn ? adapter.spawnSession(payload) : adapter.enqueueDoorbell(payload);
    } catch (error) {
      return rejected(error);
    }
    if (isPromiseLike(delivery)) {
      const task = Promise.resolve(delivery).then(acknowledge, error => { rejected(error); }).catch(requeue);
      this.inFlight.add(task);
      void task.finally(() => this.inFlight.delete(task)).catch(error => process.emitWarning(String(error)));
      return {status:'deferred',reason:'awaiting_confirmation'};
    }
    try {
      acknowledge(delivery);
      if (delivery === 'skip') return { status: 'skipped', reason: 'no_live_triggers' };
      if (delivery === 'retry') return { status: 'deferred', reason: 'prompt_changed' };
      return {status:'fired',isLazySpawn:payload.isLazySpawn,payload};
    } catch {
      requeue();
      return {status:'deferred',reason:'transport_or_ack_failed'};
    }
  }

  private scheduleProviderReprobe(entry: { client: ClientKind; record: OutboxRecord; participantKey: string | null }): void {
    const { client, record, participantKey } = entry;
    let queue = this.pendingUnavailable.get(client);
    if (!queue) {
      queue = new Map();
      this.pendingUnavailable.set(client, queue);
    }
    queue.set(record.eventId, { record, participantKey });
    if (this.providerProbes.has(client)) return;

    const task = Promise.resolve()
      .then(() => this.transport.reprobeProvider!(client))
      .catch((error): ProviderCapability => ({
        client,
        displayName: this.providers.get(client)?.displayName ?? client,
        atStart: false,
        perMessage: false,
        defaultModel: '',
        available: false,
        availabilityReason: error instanceof Error ? error.message : String(error),
        models: [],
      }))
      .then((probed) => {
        const waiting = [...(this.pendingUnavailable.get(client)?.values() ?? [])];
        this.pendingUnavailable.delete(client);
        if (this.providerProbes.get(client) === task) this.providerProbes.delete(client);
        if (this.closed) return;

        const live = probed ?? this.providers.get(client);
        if (live && live.available !== false) {
          this.providers.set(client, live);
          this.clearUnavailableForClient(client);
          this.recover();
          return;
        }
        if (live) this.providers.set(client, live);
        const reason = live?.availabilityReason || '客户端当前不可用';
        const now = this.now();
        const stillPendingByRun = new Map<string, UnavailableOutboxItem[]>();
        for (const item of waiting) {
          const current = this.store.getOutboxRecord(item.record.eventId);
          if (!current || current.status !== 'pending') continue;
          const run = this.store.getRun(current.runId);
          const member = this.store.getMember(current.runId, current.roleId);
          if (!run || run.status !== 'running' || !member || member.effectiveClient !== client) continue;
          let token: string | undefined;
          if (current.kind === 'manual_retry') {
            if (!this.onProviderUnavailable) continue;
            token = this.store.leaseOutboxRecord(current.eventId, now + 60_000, now) ?? undefined;
            if (!token) continue;
          } else {
            this.unavailableReported.set(current.eventId, {
              runId: current.runId,
              client,
              signature: `${current.targetSeq}:${current.kind}`,
            });
          }
          const list = stillPendingByRun.get(current.runId) ?? [];
          list.push({ record: current, token, participantKey: member.participantKey });
          stillPendingByRun.set(current.runId, list);
        }
        for (const [waitingRunId, items] of stillPendingByRun) {
          this.onProviderUnavailable?.(waitingRunId, client, reason, items);
        }
        this.scheduleNextRecovery();
      });

    this.providerProbes.set(client, task);
    this.inFlight.add(task);
    void task.finally(() => {
      this.inFlight.delete(task);
      if (this.providerProbes.get(client) === task) this.providerProbes.delete(client);
    });
  }

  resolveDeliveryModel(
    member: Pick<BoardRunMember, 'effectiveClient' | 'effectiveModel'>,
  ): string | null {
    const provider = this.providers.get(member.effectiveClient);
    if (provider && !provider.atStart && !provider.perMessage) {
      return null;
    }
    return member.effectiveModel ?? (provider?.defaultModel || null);
  }

}
