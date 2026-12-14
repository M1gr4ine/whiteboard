import { setImmediate as nextEventLoop } from 'node:timers/promises';
import { isPostAddressedToRole, isSwarmReviewRole, type BoardEngine, type DoorbellDeliveryPayload as Delivery, type DoorbellTransport, type DeliveryResult } from '@whiteboard/engine';
import { DEFAULT_ROLE_PROFILES, resolveSwarmStyle, type BoardDeltaEvent, type BoardPost, type ClientKind, type ProviderCapability, type RecoverRunResponse, type RoleProfile } from '@whiteboard/protocol';
import { resolveDriverAttachments } from '../attachments.js';
import { LiveActivityHub } from './live-activity.js';
import { renderBoardPost, WorkspaceBoardMirror, type MirrorSnapshot } from './mirror.js';
import { parseAgentTurnOutput } from './receipt.js';
import type { AgentDriver, DriverProgressEvent, DriverTurnCompletion, DriverTurnRequest } from './types.js';

type Slot = { eventId?: string; runId: string; roleId: string; startRevision: number; client: ClientKind; sessionId?: string; cancellation?: Promise<void>; stop: AbortController; accepted: Promise<DeliveryResult> };

export interface HostTransportOptions {
  drivers: AgentDriver[];
  liveActivity?: LiveActivityHub;
  onError?: (error: Error) => void;
}

function describeWorkingActivity(p: Delivery, snapshot: MirrorSnapshot, latestRelevant?: BoardPost): string {
  const { detail } = snapshot;
  const isSwarm = detail.preset.mode === 'swarm';
  const coordinator = detail.preset.coordinatorRoleId ?? detail.members[0]?.roleId ?? 'tech-lead';
  if (isSwarm && p.roleId === coordinator && detail.posts.length <= 1) {
    return '正在拆解需求并动态编排任务组';
  }
  if (latestRelevant) {
    const firstLine = (latestRelevant.summary || latestRelevant.body).split(/\r?\n/).find(l => l.trim())?.trim() ?? '';
    const snippet = firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine;
    return snippet ? `响应 #${latestRelevant.seq}：${snippet}` : `正在处理 #${latestRelevant.seq} 指派`;
  }
  return isSwarm && p.roleId === coordinator ? '正在统筹进展与下一步调度' : '正在处理看板更新';
}

function initialPrompt(p: Delivery, snapshot: MirrorSnapshot, roleProfiles: RoleProfile[]) {
  const { run, preset, members } = snapshot.detail;
  const profiles = new Map(roleProfiles.map(role => [role.roleId, role]));
  const member = members.find(m => m.roleId === p.roleId)!;
  const profile = profiles.get(member.templateRoleId ?? p.roleId);
  const coordinator = preset.coordinatorRoleId ?? members[0]?.roleId;
  const swarm = preset.mode === 'swarm';
  const capability = resolveSwarmStyle(preset) === 'capability';
  const lead = swarm && coordinator === p.roleId;
  const rules = [
    '引用 #帖号，末尾 whiteboard-receipt 围栏：{"action":"post","kind":"deliverable","statusTag":"done"}。完成才 done，审查通过 approved；交接 kind=note，mentions 只列接手人。长帖 summary≤280字，可带 replyTo。',
    '等待用 {"action":"no_op"}，不轮询。用户拍板用 action=ask_user，附 question、whyAsking、options:[{id,label}]。',
  ];
  if (swarm && !lead) rules.push('单任务交付在回执带原派工的 taskId 和 replyTo，无法确认归属时省略 taskId。');
  if (capability) rules.push('同一对成员在同一任务或讨论串的第三次 changes-requested 只发给主导人裁决，被审者等重新派工。');
  if (lead) {
    rules.push('按交付目标维护稳定任务树，一级建议 2–6 组、标题 4–10 汉字，按实际规模调整。跨轮沿用 id，子任务 children 只嵌套一层，返工、复测和并行实例留在原组。保留已完成项及用户锁定项，合并用 mergedInto 指向保留组。更新 swarmPlan 时填 expectedPlanSeq（当前 updatedBySeq，首次 0），新增、调整、返工写 changeReason 并引用依据。旧版本先重读，别重复派工。不改树时派工也要在回执顶层写 expectedPlanSeq。单任务消息带 taskId，多组不确定时省略。');
    if (capability) {
      rules.push(
        '主导人：团队成员按模型区分。按任务性质匹配成员的模型与擅长派工；只读成员用于调研与审查。小而明确的改动可亲自完成，或克隆自己的实例去做；实质或高风险改动交付前须指派一位非作者成员独立审查。自行裁决审查与测试意见：只派修真实缺陷、契约/安全问题、核心回归；两轮返工后仅余次要问题就收口或请用户拍板。',
        '派工用 mentions，帖子正文就是任务说明（目标、范围、验收、点对点交接链如调研→实现→审查⇄实现，让成员直接交接协作而非每步都经你中转；审查者可直接 @ 实现者返工，系统会抄送你）。契约已定且写集互斥才并行（用 waitFor 等齐），否则串行。同一成员可分 -1 至 -6 个并行实例（同模型）。等待时 no_op。每次推进附 swarmPlan:{goal,groups:[{id,title,ownerRoleIds,status,summary}]}；全部核验后才交付。',
      );
    } else {
      rules.push(
        '主导人：只做拆解、统筹与裁决，不亲自包办实现或改代码；大范围摸底派 @investigator，关键方案定型前可派 @advisor 做事实核查与建议，实现派对应工程师，实质改动交付前须派 @reviewer 独立审查验收。独立审核审查与测试意见，只派修真实缺陷、契约/安全问题、核心回归；驳回假想边界和偶发抖动。两轮返工后仅余次要问题就收口或请用户拍板。',
        '派工用 mentions；契约已定且写集互斥才并行（用 waitFor 等齐，中途仅追加补充约束不必重挂 waitFor），契约未定型先串行。同岗可分 -1 至 -6，等待时 no_op。每次推进附 swarmPlan:{goal,groups:[{id,title,ownerRoleIds,status,summary}]}；全部核验才交付。',
      );
    }
  } else if (swarm) {
    if (capability) {
      rules.push('帖子正文就是你的任务说明。把 @ 当作唤醒门铃，仅 @ 下一位接手同伴（引用前帖用 #帖号），日常交接与讨论勿顺带 @ 主导人；审查结论可直接 @ 被审者，approved / changes-requested / blocked 会自动抄送主导人；最终交付与阻塞找主导人。同一问题返工或复测最多两轮，未解决即停手并只报主导人裁决，避免反复拉锯。');
      if ((member.effectiveSandboxMode ?? profile?.sandboxMode ?? p.sandboxMode) === 'read-only') {
        rules.push('你是只读成员：只做调研与审查，不改文件。');
      }
    } else {
      rules.push(isSwarmReviewRole(p.roleId, member)
        ? '审查/测试只报主导人。区分阻断项（真实缺陷、契约/安全、核心回归）与非阻断备注；仅前者用 changes-requested。'
        : '普通交接直接找下游。按契约完工的最终交付、审查意见、测试失败、changes-requested 与阻塞只报主导人；若实现中调整或新增了跨端契约假设，另发简短 note 同步联调方。');
    }
  }
  if (p.client === 'antigravity') rules.push('原生沙箱：run_command 的 BypassSandbox=false。');
  const memberModel = (m: typeof member, role?: RoleProfile) =>
    m.effectiveModel || role?.model || `${m.effectiveClient}默认`;
  const team = members.map(m => {
    const role = profiles.get(m.templateRoleId ?? m.roleId);
    if (capability) {
      const model = memberModel(m, role);
      if (!lead) return `@${m.roleId}（${model}）`;
      const access = (m.effectiveSandboxMode ?? role?.sandboxMode) === 'read-only' ? '只读' : '可写';
      const status = m.materialization === 'standby' ? '待命' : m.sessionState;
      const groups = (run.swarmPlan?.groups ?? [])
        .filter(g => g.status !== 'done' && g.ownerRoleIds.some(id => id.replace(/^@/, '') === m.roleId))
        .map(g => g.title);
      const doing = groups.length ? `· 在做：${groups.join('、')}` : '';
      return `@${m.roleId} ${model} · 擅长：${role?.responsibilities ?? m.roleId}（${access}/${status}）${doing}`;
    }
    if (!lead) return '@' + m.roleId;
    const builtin = DEFAULT_ROLE_PROFILES.find(r => r.roleId === role?.roleId);
    const remit = role?.responsibilities === builtin?.responsibilities ? role?.title : role?.responsibilities;
    const access = (m.effectiveSandboxMode ?? role?.sandboxMode) === 'read-only' ? '只读' : '可写';
    return `@${m.roleId} ${remit ?? m.roleId}（${access}/${m.materialization === 'standby' ? '待命' : m.sessionState}）`;
  }).join(lead ? '\n' : ' ');
  const stage = preset.stages.find(s => s.id === run.currentStageId);
  const identity = capability
    ? `成员 @${p.roleId}（${memberModel(member, profile)}）：擅长 ${profile?.responsibilities ?? p.roleId}。主导人 @${coordinator}`
    : `岗位 @${p.roleId}：${lead ? profile?.title : profile?.responsibilities ?? p.roleId}。${swarm ? '主导人 @' + coordinator : stage?.description ?? ''}`;
  return [...rules, identity, `团队：${team}\n工作区：${p.workspaceCwd}\n只读镜像：${snapshot.file}`].join('\n');
}

async function turnInput(delivery: Delivery, introduction: string[], posts: BoardPost[]) {
  const sections = [...introduction, ...posts.map(post => {
    const body = renderBoardPost(post);
    if (!post.decision) return body;
    const { whyAsking, options, multiSelect, freeformAllowed, resolution } = post.decision;
    return [body, whyAsking, ...options.map(o => `${o.id}: ${o.label}${o.recommended ? '（推荐）' : ''}${o.description ? ' — ' + o.description : ''}`),
      multiSelect && '可多选', freeformAllowed && '可自填', resolution && JSON.stringify(resolution)].filter(Boolean).join('\n');
  })];
  const attachments = await resolveDriverAttachments(delivery.workspaceCwd, delivery.runId,
    posts.flatMap(post => post.attachments), item => sections.push(`附件文件已不存在：${item.relPath ?? item.path ?? item.label}`));
  return { prompt: sections.join('\n\n'), attachments };
}

export class HostAgentTransport implements DoorbellTransport {
  readonly mirror: WorkspaceBoardMirror;
  readonly liveActivity: LiveActivityHub;
  private readonly drivers: Map<ClientKind, AgentDriver>;
  private readonly slots = new Map<string, Slot>();
  private readonly running = new Set<Promise<void>>();
  private readonly onError: (error: Error) => void;
  private readonly unsubscribe: () => void;
  private stopWatch?: NodeJS.Timeout;
  private stopRevision = 0;
  private closed = false;

  constructor(private readonly engine: BoardEngine, options: HostTransportOptions) {
    this.onError = options.onError ?? (err => process.emitWarning(err));
    this.drivers = new Map(options.drivers.map(driver => [driver.client, driver]));
    this.mirror = new WorkspaceBoardMirror(engine, this.onError);
    this.liveActivity = options.liveActivity ?? new LiveActivityHub();
    this.unsubscribe = engine.subscribe(event => this.onRunChange(event));
  }

  private onRunChange(event: BoardDeltaEvent): void {
    if (event.type === 'RunDeleted' || (event.type === 'StageAdvanced' && event.runStatus === 'completed') ||
        (event.type === 'RunUpdated' && ['paused', 'archived', 'completed'].includes(event.run.status))) {
      void this.stopRun(event.runId, event.revision).catch(this.onError);
    }
  }

  private hostedBindings(runId?: string) {
    const members = runId ? this.engine.store.listMembers(runId) : this.engine.store.listAllBoundMembers();
    return members.flatMap(member => {
      // A matching CLI prefix can also belong to an independently bound MCP session.
      if (member.executionMode === 'external' || member.materialization !== 'bound' || !member.spawnRequestId || !this.drivers.has(member.effectiveClient) ||
          !member.participantKey?.startsWith(`${member.effectiveClient}:`) || this.engine.store.isDemoRun(member.runId)) return [];
      return [{ runId: member.runId, roleId: member.roleId, participantKey: member.participantKey }];
    });
  }

  rehydrateIdleSessions(): void {
    this.engine.restoreHostedSessions(this.hostedBindings());
  }

  hasActiveTurn(runId: string): boolean {
    return [...this.slots.values()].some(slot => slot.runId === runId);
  }

  private releaseSlot(key: string, runId: string): void {
    const slot = this.slots.get(key);
    if (!slot) return;
    const release = () => {
      if (this.slots.get(key) !== slot) return;
      this.slots.delete(key);
      if (!this.slots.size) {
        clearInterval(this.stopWatch);
        this.stopWatch = undefined;
      }
      if (!this.closed && !this.hasActiveTurn(runId)) {
        this.engine.notifyStoppedHostTurnSettled(runId);
      }
    };
    // A prompt can reject before its process tree has exited. Keep recovery
    // gated, and let concurrent stop callers await the same cancellation.
    if (slot.cancellation) void slot.cancellation.then(release, release).catch(this.onError);
    else release();
  }

  recoverRun(runId: string): RecoverRunResponse {
    return this.engine.recoverRun(runId, this.hostedBindings(runId).map(binding => binding.participantKey));
  }

  async probeProviderCapability(client: ClientKind, timeoutMs = 25_000): Promise<ProviderCapability | null> {
    const driver = this.drivers.get(client);
    if (!driver) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        driver.detectCapabilities(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${driver.client} capability probe timed out`)), timeoutMs);
          timer.unref();
        }),
      ]);
    } catch (error) {
      return { client: driver.client, displayName: driver.client, available: false,
        availabilityReason: error instanceof Error ? error.message : String(error), atStart: false, perMessage: false, defaultModel: '', models: [] };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async discoverProviderCapabilities(timeoutMs = 25_000): Promise<ProviderCapability[]> {
    const results = await Promise.all([...this.drivers.keys()].map(client => this.probeProviderCapability(client, timeoutMs)));
    return results.filter((item): item is ProviderCapability => item !== null);
  }

  spawnSession(p: Delivery): Promise<DeliveryResult> { return this.dispatch(p); }
  async enqueueDoorbell(p: Delivery): Promise<void | 'skip' | 'retry'> {
    const result = await this.dispatch(p);
    if (typeof result === 'string') return result;
  }

  private dispatch(p: Delivery): Promise<DeliveryResult> {
    if (this.closed) return Promise.reject(new Error('Host transport is closed'));
    const key = JSON.stringify([p.runId, p.roleId]);
    const slot = this.slots.get(key);
    if (slot) {
      if (p.eventId && slot.eventId === p.eventId) return slot.accepted;
      return Promise.reject(new Error(`@${p.roleId} already has a turn in flight`));
    }
    // Register the slot before launch records the session ID, including on resume.
    const stop = new AbortController();
    const accepted = Promise.resolve().then(() => this.launch(key, p)).catch((error): DeliveryResult => {
      this.liveActivity.clear(p.runId, p.roleId);
      this.releaseSlot(key, p.runId);
      if (stop.signal.aborted && error === stop.signal.reason) return 'skip';
      if (!this.closed) this.onError(new Error(`${p.runId}/@${p.roleId}: ${String(error)}`, { cause: error }));
      throw error;
    });
    const startRevision = this.engine.getLatestChangeRevision();
    this.slots.set(key, { eventId: p.eventId, runId: p.runId, roleId: p.roleId, startRevision, client: p.client, stop, accepted });
    // MCP processes commit to the same WAL without firing this engine's in-process listeners.
    if (!this.stopWatch) {
      this.stopRevision = startRevision;
      this.stopWatch = setInterval(() => {
        for (const { revision, delta } of this.engine.getChangesSince(this.stopRevision)) {
          this.stopRevision = revision;
          this.onRunChange(delta);
        }
      }, 500).unref();
    }
    return accepted;
  }

  async stopRun(runId: string, revision?: number): Promise<void> {
    const cancellations: Promise<void>[] = [];
    for (const slot of this.slots.values()) {
      if (slot.runId !== runId || (revision !== undefined && slot.startRevision >= revision)) continue;
      if (!slot.stop.signal.aborted) {
        this.liveActivity.clear(runId, slot.roleId);
        slot.stop.abort();
      }
      if (slot.sessionId) {
        slot.cancellation ??= this.drivers.get(slot.client)?.cancelTurn?.(slot.sessionId);
      }
      if (slot.cancellation) cancellations.push(slot.cancellation);
    }
    await Promise.all(cancellations);
  }

  private async launch(key: string, p: Delivery): Promise<DeliveryResult> {
    const slot = this.slots.get(key)!;
    const signal = slot.stop.signal;
    const binding = this.engine.store.getMember(p.runId, p.roleId);
    if (!binding || binding.executionMode === 'external' || (!p.isLazySpawn && !binding.spawnRequestId)) {
      throw new Error('Refusing to launch a session not managed by the Whiteboard host');
    }
    const driver = this.drivers.get(p.client);
    if (!driver) throw new Error(`No host driver for ${p.client}`);
    const settings = { workspaceCwd: p.workspaceCwd, model: p.model, reasoningEffort: p.reasoningEffort,
      sandboxMode: p.sandboxMode ?? (p.roleId === 'reviewer' || p.roleId === 'fact-checker' || p.roleId === 'advisor' ? 'read-only' : 'workspace-write') } as const;
    const prefix = p.client + ':';
    if (!p.isLazySpawn && !p.participantKey?.startsWith(prefix)) throw new Error(`Missing ${p.client} session binding`);
    const snapshot = await this.mirror.syncRun(p.runId);
    const { run, preset, members } = snapshot.detail;
    const member = members.find(m => m.roleId === p.roleId)!;
    const coordinator = preset.mode === 'swarm' ? preset.coordinatorRoleId ?? members[0]?.roleId : null;
    const stage = preset.stages.find(s => s.id === run.currentStageId);
    const takesHandoff = preset.mode !== 'swarm' && stage?.roleIds.includes(p.roleId);
    const pointReads = new Set(member.pointPulledSeqs);
    const authors = new Map(snapshot.detail.posts.map(post => [post.seq, post.authorRole]));
    const enrolled = new Set(members.map(m => m.roleId));
    const templateByRoleId = new Map(members.map(m => [m.roleId, m.templateRoleId ?? null]));
    const swarmStyle = resolveSwarmStyle(preset);
    // A coordinator may subscribe to wave results whose original recipients are peers.
    const triggerSeqs = new Set(p.triggerSeqs);
    const sentPosts = snapshot.livePosts.filter(post => {
      if (post.withdrawnRoleIds?.includes(p.roleId)) return false;
      if (post.seq <= member.lastPulledSeq || pointReads.has(post.seq)) return false;
      // Pipeline handoffs can wake the next role without an explicit mention, including parallel deliverables.
      const stageHandoff = takesHandoff && post.authorRole !== p.roleId && post.stageEpoch === run.stageEpoch - 1
        && (post.seq === run.stageStartedSeq || post.statusTag === 'done' || post.statusTag === 'approved');
      return stageHandoff || triggerSeqs.has(post.seq) || isPostAddressedToRole(post, p.roleId, coordinator, post.replyToSeq === null ? null : authors.get(post.replyToSeq), enrolled, templateByRoleId.get(post.authorRole) ?? null, swarmStyle);
    });
    const intro = p.isLazySpawn ? [initialPrompt(p, snapshot, this.engine.store.listRoleProfiles(true))] : [];
    if (preset.mode === 'swarm' && coordinator === p.roleId) {
      intro.push('当前规划版本 expectedPlanSeq=' + (run.swarmPlan?.updatedBySeq ?? 0) + '，以只读镜像中的任务树为准。');
    }
    if (run.titleAuto) intro.push('回执附 sessionTitle：4–16 字概括需求。');
    const input = await turnInput(p, [...intro, `${p.isLazySpawn ? stage?.title ?? run.status : run.currentStageId ?? run.status} · epoch ${run.stageEpoch}`,
      ...(sentPosts.length ? [] : ['无新帖，接续当前任务。'])], sentPosts);
    const onProgress = (event: DriverProgressEvent) => {
      if (!signal.aborted) this.liveActivity.applyProgress(p.runId, p.roleId, event);
    };
    const workingActivity = describeWorkingActivity(p, snapshot, sentPosts.at(-1));
    const validate = () => {
      if (this.closed) throw new Error('Host transport is closed');
      signal.throwIfAborted();
      return p.checkBeforeSend?.(sentPosts) ?? 'send';
    };
    const ready = validate();
    if (ready !== 'send') { this.releaseSlot(key, p.runId); return ready; }
    const sessionId = p.isLazySpawn ? await driver.startSession(settings) : p.participantKey!.slice(prefix.length);
    if (p.isLazySpawn) {
      let afterStart: 'send' | 'skip' | 'retry';
      try {
        afterStart = validate();
      } catch (error) {
        await driver.releaseSession?.(sessionId);
        throw error;
      }
      if (afterStart !== 'send') {
        await driver.releaseSession?.(sessionId);
        this.releaseSlot(key, p.runId);
        return afterStart;
      }
    }
    const participantKey = prefix + sessionId;
    const caller = { participantKey, client: p.client, roleId: p.roleId };
    const request: DriverTurnRequest = { ...settings, sessionId, ...input, onProgress, signal };
    const send = async (turnRequest: DriverTurnRequest) => {
      signal.throwIfAborted();
      slot.sessionId = undefined;
      const handle = await driver.sendTurn(turnRequest);
      if (signal.aborted) {
        void handle.completion.catch(() => {});
        slot.cancellation ??= driver.cancelTurn?.(sessionId);
        await slot.cancellation;
        signal.throwIfAborted();
      }
      slot.sessionId = sessionId;
      return handle;
    };
    this.liveActivity.beginTurn(p.runId, p.roleId, p.workspaceCwd);
    let handle: Awaited<ReturnType<AgentDriver['sendTurn']>>;
    try {
      handle = await send(request);
    } catch (error) {
      if (p.isLazySpawn) await driver.releaseSession?.(sessionId);
      throw error;
    }
    const observe = (state: 'idle' | 'working', currentActivity: string | null, tokensTotal?: number, appliedReasoningEffort = handle.appliedReasoningEffort) => {
      const observation = { ...caller, state, currentActivity, tokensTotal, model: p.model ?? undefined,
        ...(state === 'working' ? { appliedReasoningEffort } : {}),
        workspaceCwd: p.workspaceCwd, openRequestCount: Number(state === 'working'), activeSubagentCount: 0 };
      this.engine.observeSession(observation);
    };
    const bindAndRead = async () => {
      // DoorbellManager commits its acknowledgement in the resolve microtask.
      await nextEventLoop();
      if (signal.aborted) return;
      if (this.closed) throw new Error('Host transport is closed');
      const member = this.engine.store.getMember(p.runId, p.roleId);
      if (member?.participantKey !== participantKey || member.doorbellSeq < p.throughSeq) {
        throw new Error(`Delivery of ${p.eventId ?? key} was not acknowledged`);
      }
      observe('working', workingActivity);
      this.liveActivity.markThinking(p.runId, p.roleId, workingActivity);
      this.engine.store.withWriteTransaction(() => {
        const seqs = sentPosts.filter(post => this.engine.store.getPost(p.runId, post.seq)?.globalRevision === post.globalRevision)
          .map(post => post.seq);
        if (seqs.length) this.engine.read({ runId: p.runId, seqs }, caller);
      });
    };
    const task = Promise.allSettled([bindAndRead(), handle.completion]).then(async ([binding, turn]) => {
      if (signal.aborted) { this.releaseSlot(key, p.runId); return; }
      if (binding.status === 'rejected') throw binding.reason;
      const runNow = this.engine.store.getRun(p.runId);
      if (!runNow || runNow.status === 'paused' || runNow.status === 'archived' || runNow.status === 'completed') {
        this.liveActivity.clear(p.runId, p.roleId);
        this.releaseSlot(key, p.runId);
        if (!this.closed) observe('idle', null);
        return;
      }
      if (turn.status === 'rejected') throw turn.reason;
      const tokens = await this.publish(p, request, snapshot.detail.run.stageEpoch, turn.value, send, caller,
        p.roleId === coordinator ? run.swarmPlan?.updatedBySeq ?? 0 : undefined,
        effort => {
          if (signal.aborted) return;
          this.liveActivity.setReviewing(p.runId, p.roleId);
          observe('working', '正在复核完成前的未读更新', undefined, effort);
        });
      this.liveActivity.clear(p.runId, p.roleId);
      this.releaseSlot(key, p.runId);
      if (!this.closed) observe('idle', null, tokens);
    }).catch(error => {
      this.liveActivity.clear(p.runId, p.roleId);
      this.releaseSlot(key, p.runId);
      if (this.closed || signal.aborted) return;
      const runNow = this.engine.store.getRun(p.runId);
      if (!runNow || runNow.status === 'paused' || runNow.status === 'archived' || runNow.status === 'completed') {
        observe('idle', null);
        return;
      }
      if (this.engine.store.getMember(p.runId, p.roleId)?.participantKey === participantKey) {
        try {
          this.engine.recordHostedTurnFailure(p.runId, p.roleId, participantKey, String(error));
        } catch (recordError) {
          this.onError(recordError instanceof Error ? recordError : new Error(String(recordError)));
        } finally {
          observe('idle', null);
        }
      }
      this.onError(new Error(`${p.runId}/@${p.roleId}: ${String(error)}`, { cause: error }));
    });
    this.running.add(task);
    void task.finally(() => this.running.delete(task)).catch(this.onError);
    return { participantKey, initialState: 'working' };
  }

  private async publish(p: Delivery, request: DriverTurnRequest, epoch: number,
    turn: DriverTurnCompletion, send: AgentDriver['sendTurn'],
    caller: { participantKey: string; client: ClientKind; roleId: string },
    planVersion: number | undefined,
    onReviewStarted: (appliedEffort?: string | null) => void) {
    let reviewedToken: string | undefined;
    let previousBody: string | undefined;
    for (let attempt = 0; ; attempt++) {
      if (this.closed) throw new Error('Host transport is closed');
      request.signal?.throwIfAborted();
      if (this.engine.store.getMember(p.runId, p.roleId)?.participantKey !== caller.participantKey) {
        throw new Error('Member binding changed during turn');
      }
      if (!turn.text.trim()) throw new Error('Agent returned an empty board post');
      const { body, receipt } = parseAgentTurnOutput(turn.text);
      if (receipt.action === 'no_op') return turn.tokensTotal;
      const identity = { runId: p.runId, callId: `host:${p.runId}:${p.roleId}:${turn.turnId}` };
      const publicReceipt = receipt.action === 'post' ? { ...receipt, pullAckToken: undefined } : receipt;
      if (reviewedToken && (body.includes(reviewedToken) || JSON.stringify(publicReceipt).includes(reviewedToken))) {
        throw new Error('Agent included a private pull acknowledgement in public board content');
      }
      if (receipt.action === 'ask_user') {
        const whyAsking = [body, receipt.whyAsking].filter(Boolean).join('\n\n');
        this.engine.askUser({ ...identity, question: receipt.question, whyAsking, options: receipt.options, taskId: receipt.taskId,
          ...(receipt.sessionTitle ? { sessionTitle: receipt.sessionTitle } : {}) }, caller);
        return turn.tokensTotal;
      }
      const { kind, statusTag, mentions, replyTo, summary, swarmPlan, taskId, sessionTitle, waitFor } = receipt;
      if (receipt.reuseBody && (!previousBody || !reviewedToken || reviewedToken !== receipt.pullAckToken || body.trim())) {
        throw new Error('reuseBody requires an acknowledged review and no replacement body');
      }
      const text = receipt.reuseBody ? previousBody! : body.trim() || (statusTag ? `已提交 ${statusTag} 回执。` : '已提交回执。');
      const ackedPrevious = Boolean(reviewedToken && reviewedToken === receipt.pullAckToken);
      const result = this.engine.post({ ...identity, text, kind, statusTag, mentions, replyTo, summary, waitFor,
        ...(swarmPlan ? { swarmPlan } : {}),
        expectedPlanSeq: receipt.expectedPlanSeq ?? (swarmPlan ? undefined : planVersion),
        ...(taskId ? { taskId } : {}),
        ...(sessionTitle ? { sessionTitle } : {}),
        expectedStageEpoch: epoch, pullAckToken: ackedPrevious ? reviewedToken : undefined }, caller);
      if (result.posted) return turn.tokensTotal;
      const canRetryNewUnread =
        result.code === 'UNREAD_BOARD_UPDATES' &&
        (attempt === 0 || (ackedPrevious && result.pullAckToken !== reviewedToken && attempt < 3));
      if (!canRetryNewUnread) throw new Error(`${result.code}: ${result.message}`);
      previousBody = text;
      reviewedToken = result.pullAckToken;
      if (planVersion !== undefined) planVersion = this.engine.store.getRun(p.runId)?.swarmPlan?.updatedBySeq ?? 0;
      const input = await turnInput(p, [
        '审阅新帖后重发回执，pullAckToken 仅写在回执里。正文不变就留空并附 reuseBody:true（若已覆盖新派工/补充，replyTo 改指最新帖号）；有改动就写新正文并引用新 #帖号。',
        ...(planVersion !== undefined ? ['重新核对规划版本与用户调整，当前 expectedPlanSeq=' + planVersion] : []),
        JSON.stringify({ pullAckToken: reviewedToken }),
      ], result.unreadPosts);
      const review = await send({ ...request, ...input });
      onReviewStarted(review.appliedReasoningEffort);
      turn = await review.completion;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.stopWatch);
    this.unsubscribe();
    const launches = [...this.slots.values()].map(slot => slot.accepted);
    await Promise.all([...this.drivers.values()].map(driver => driver.close()));
    await Promise.allSettled(launches);
    await Promise.allSettled(this.running);
    this.liveActivity.close();
    await this.mirror.close();
  }
}
