import { setImmediate as nextEventLoop } from 'node:timers/promises';
import { isPostAddressedToRole, isSwarmReviewRole, type BoardEngine, type DoorbellDeliveryPayload as Delivery, type DoorbellTransport, type DeliveryResult } from '@whiteboard/engine';
import type { BoardPost, ClientKind, ProviderCapability, RecoverRunResponse, RoleProfile } from '@whiteboard/protocol';
import { resolveDriverAttachments } from '../attachments.js';
import { LiveActivityHub } from './live-activity.js';
import { renderBoardPost, WorkspaceBoardMirror, type MirrorSnapshot } from './mirror.js';
import { parseAgentTurnOutput } from './receipt.js';
import type { AgentDriver, DriverProgressEvent, DriverTurnCompletion, DriverTurnRequest } from './types.js';

type Slot = { eventId?: string; runId: string; client: ClientKind; sessionId?: string; accepted: Promise<DeliveryResult> };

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
  const { detail } = snapshot;
  const agySandboxNote = p.client === 'antigravity'
    ? ['在本工作区使用原生沙箱执行命令，run_command 使用 BypassSandbox=false。']
    : [];

  if (detail.preset.mode === 'swarm') {
    const profileMap = new Map(roleProfiles.map(r => [r.roleId, r]));
    const coordinator = detail.preset.coordinatorRoleId ?? detail.members[0]?.roleId ?? 'tech-lead';
    const isCoordinator = p.roleId === coordinator;
    const rosterLines = detail.members.map(m => {
      const prof = profileMap.get(m.templateRoleId ?? m.roleId);
      const st = m.sessionState === 'working' ? '工作中' : m.materialization === 'standby' ? '待命' : '空闲';
      const perms = (m.effectiveSandboxMode ?? prof?.sandboxMode) === 'read-only' ? '只读' : '可写';
      return `- @${m.roleId}（${prof?.title ?? m.roleId} · ${perms} · ${st}）：${prof?.responsibilities ?? '协助完成任务'}`;
    });

    if (isCoordinator) {
      return [
        `你是 Whiteboard Swarm 智能编排的主导人（Coordinator）@${p.roleId}，工作区为 ${p.workspaceCwd}。`,
        '团队可用专家花名册（未 @ 到的待命成员不会消耗额度）：\n' + rosterLines.join('\n'),
        `可在工作期间读取最新镜像 ${snapshot.file}。最终正文由宿主以你的身份发布，请勿自行修改镜像。`,
        ...agySandboxNote,
        [
          'Swarm 智能编排规则：',
          '1. 直接点名负责岗位派工，并说明交给哪位下游同事。需要并发时可点名同岗位的独立编号实例（-1 至 -6）；为各可写实例指定互不重叠的文件。用 #帖号引用结论。',
          '2. 每次拆解或推进任务时，请在正文后的 whiteboard-receipt 围栏 JSON 中附带最新的 swarmPlan（含 goal 与 groups 数组，每组含 id/title/ownerRoleIds/status/summary 具体工作内容），看板会实时可视化呈现任务组与消息流转。',
          '3. 审查与测试（如 @reviewer）的意见和所有 changes-requested 都会先汇总给你裁决，不会直接唤醒研发。你必须结合需求范围与工程性价比独立审核，切忌照单全收：只将真实功能缺陷、契约破坏、数据/安全风险或核心回归失败派发给研发修复；对脱离真实场景的极端假想边界、过度防御性代码或高负载下的偶发计时抖动，你有权直接驳回或在交付中记录为后续项并放行。同一任务返工超过 2 轮仍只剩次要边缘问题时，应主动收口交付或用 ask_user 请用户拍板，避免陷入无限拉锯。',
          '4. 并行派工时，action="post" 的 mentions 列出接手岗位，waitFor 可列出需要等齐的岗位实例。仅需等待回报时输出 {"action":"no_op"} 回到待命。',
          '5. 仅在所有必要子任务均已核验收敛并可向用户交付时，再在回执输出 {"action":"post","kind":"deliverable","statusTag":"done","swarmPlan":{...}}；遇方向分歧或需用户拍板用 {"action":"ask_user","question":"...","whyAsking":"...","options":[{"id":"a","label":"..."}]}。',
        ].join('\n'),
      ].join('\n\n');
    }

    const myMember = detail.members.find(m => m.roleId === p.roleId)!;
    const myProf = profileMap.get(myMember.templateRoleId ?? p.roleId);
    const isReviewRole = isSwarmReviewRole(p.roleId, myMember);
    const collabRule = isReviewRole
      ? `你的所有审查与测试结论一律直接汇报给主导人 @${coordinator}（系统会强制只路由给 @${coordinator} 裁决，请勿在正文或 mentions 中直接 @ 其他研发岗位触发返工）。请严格区分「阻断项」（真实功能缺陷、契约破坏、数据/安全风险、核心回归失败）与「非阻断备注」（极端假想边界、过度防御性建议、高负载下的毫秒级计时抖动），不要用极端假设或偶发环境抖动阻断放行。`
      : `完成主导人或同事指派给 @${p.roleId} 的工作。常规资料交接或单点核查可直接 @对应同事并用 #帖号引用依据；但提出代码审查意见、测试不通过或要求返工（changes-requested）时，一律汇报给 @${coordinator} 裁决。遇阻塞、最终交付或没有下一位接手人时，汇报给 @${coordinator}。`;
    return [
      `你是 Whiteboard Swarm 团队中的 @${p.roleId}（${myProf?.title ?? p.roleId}），主导人为 @${coordinator}，工作区为 ${p.workspaceCwd}。`,
      myProf?.responsibilities ? `你的擅长与职责：${myProf.responsibilities}` : '',
      `团队成员：${detail.members.map(m => '@' + m.roleId).join(' ')}。可在工作期间读取最新镜像 ${snapshot.file}，请勿自行修改镜像。`,
      ...agySandboxNote,
      collabRule,
      '用 #帖号 引用进展。mentions 只列下一步需要行动的岗位，普通交接无需抄送主导人。没有行动时可用 {"action":"no_op"}。',
      isReviewRole
        ? `正文后以 whiteboard-receipt 围栏代码块提交 JSON。审查/验收通过用 {"action":"post","kind":"deliverable","statusTag":"approved","mentions":["@${coordinator}"]}；发现真实阻断问题需主导人裁决返工用 {"action":"post","kind":"deliverable","statusTag":"changes-requested","mentions":["@${coordinator}"]}；阶段性汇报用 kind="note" 且仅提及 @${coordinator}；需用户拍板用 ask_user。`
        : '正文后以 whiteboard-receipt 围栏代码块提交 JSON。完成用 {"action":"post","kind":"deliverable","statusTag":"done"}；交接或询问用 kind="note" 并在 mentions 中指定接收岗位；审查通过用 approved，需修订用 changes-requested，需用户拍板用 ask_user。',
    ].filter(Boolean).join('\n\n');
  }

  const stage = detail.preset.stages.find(s => s.id === detail.run.currentStageId);
  return [
    `你是 Whiteboard 的 @${p.roleId}，工作区为 ${p.workspaceCwd}。按照下方需求及当前阶段完成本岗位工作。`,
    `参与岗位：${detail.members.map(m => '@' + m.roleId).join(' ')}。当前阶段：${stage?.title ?? detail.run.status}。 ${stage?.description ?? ''}`,
    `可在工作期间读取最新镜像 ${snapshot.file}。最终正文由宿主以你的身份发布。请勿自行修改镜像。`,
    ...agySandboxNote,
    '正文之后可另起一行输出一个 whiteboard-receipt 围栏代码块。完成本岗位工作用 {"action":"post","kind":"deliverable","statusTag":"done"}；审查通过用 approved，需要返工用 changes-requested。',
    '需要用户拍板时使用 {"action":"ask_user","question":"问题","whyAsking":"原因","options":[{"id":"a","label":"选项"}]}。只在实际完成时标记完成。',
  ].join('\n\n');
}

async function turnInput(delivery: Delivery, introduction: string[], posts: BoardPost[]) {
  const sections = [...introduction, ...posts.map(post => {
    const body = renderBoardPost(post);
    return post.decision ? `${body}\n${JSON.stringify(post.decision)}` : body;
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
  private closed = false;

  constructor(private readonly engine: BoardEngine, options: HostTransportOptions) {
    this.onError = options.onError ?? (err => process.emitWarning(err));
    this.drivers = new Map(options.drivers.map(driver => [driver.client, driver]));
    this.mirror = new WorkspaceBoardMirror(engine, this.onError);
    this.liveActivity = options.liveActivity ?? new LiveActivityHub();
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
    if (this.slots.delete(key) && !this.closed && !this.hasActiveTurn(runId)) {
      this.engine.notifyStoppedHostTurnSettled(runId);
    }
  }

  recoverRun(runId: string): RecoverRunResponse {
    return this.engine.recoverRun(runId, this.hostedBindings(runId).map(binding => binding.participantKey));
  }

  async discoverProviderCapabilities(timeoutMs = 25_000): Promise<ProviderCapability[]> {
    return Promise.all([...this.drivers.values()].map(async driver => {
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
    }));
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
    const accepted = Promise.resolve().then(() => this.launch(key, p)).catch(error => {
      this.liveActivity.clear(p.runId, p.roleId);
      this.releaseSlot(key, p.runId);
      if (!this.closed) this.onError(new Error(`${p.runId}/@${p.roleId}: ${String(error)}`, { cause: error }));
      throw error;
    });
    this.slots.set(key, { eventId: p.eventId, runId: p.runId, client: p.client, accepted });
    return accepted;
  }

  async stopRun(runId: string): Promise<void> {
    this.liveActivity.clearRun(runId);
    const cancellations: Promise<void>[] = [];
    for (const slot of this.slots.values()) {
      if (slot.runId !== runId || !slot.sessionId) continue;
      const driver = this.drivers.get(slot.client);
      if (driver?.cancelTurn) {
        cancellations.push(driver.cancelTurn(slot.sessionId).catch(() => {}));
      }
    }
    await Promise.allSettled(cancellations);
  }

  private async launch(key: string, p: Delivery): Promise<DeliveryResult> {
    const binding = this.engine.store.getMember(p.runId, p.roleId);
    if (!binding || binding.executionMode === 'external' || (!p.isLazySpawn && !binding.spawnRequestId)) {
      throw new Error('Refusing to launch a session not managed by the Whiteboard host');
    }
    const driver = this.drivers.get(p.client);
    if (!driver) throw new Error(`No host driver for ${p.client}`);
    const settings = { workspaceCwd: p.workspaceCwd, model: p.model, reasoningEffort: p.reasoningEffort,
      sandboxMode: p.sandboxMode ?? (p.roleId === 'reviewer' || p.roleId === 'fact-checker' ? 'read-only' : 'workspace-write') } as const;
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
    // A coordinator may subscribe to wave results whose original recipients are peers.
    const triggerSeqs = new Set(p.triggerSeqs);
    const sentPosts = snapshot.livePosts.filter(post => {
      if (post.seq <= member.lastPulledSeq || pointReads.has(post.seq)) return false;
      // Pipeline handoffs can wake the next role without an explicit mention, including parallel deliverables.
      const stageHandoff = takesHandoff && post.authorRole !== p.roleId && post.stageEpoch === run.stageEpoch - 1
        && (post.seq === run.stageStartedSeq || post.statusTag === 'done' || post.statusTag === 'approved');
      return stageHandoff || triggerSeqs.has(post.seq) || isPostAddressedToRole(post, p.roleId, coordinator, post.replyToSeq === null ? null : authors.get(post.replyToSeq), enrolled, templateByRoleId.get(post.authorRole) ?? null);
    });
    const intro = p.isLazySpawn
      ? initialPrompt(p, snapshot, this.engine.store.listRoleProfiles(true))
      : `继续 @${p.roleId} 的工作。完整看板：${snapshot.file}`;
    const autoTitleHint = run.titleAuto
      ? ['当前会话尚未命名，请在末尾 whiteboard-receipt 的 JSON 中额外提供 "sessionTitle" 字段，用 4-16 个字简洁概括用户需求作为会话标题（不要带标点或前缀）。']
      : [];
    const input = await turnInput(p, [intro, ...(p.isLazySpawn ? ['详细依据写入正文。长帖在末尾的 whiteboard-receipt 围栏中用 summary 写一到两句人类简报（最多 280 字）。回复指定帖子可带 replyTo。'] : []),
      ...autoTitleHint,
      `当前阶段：${stage?.title ?? run.status}（epoch ${run.stageEpoch}）`,
      sentPosts.length ? '本轮相关看板消息：' : '当前没有新的相关帖子。请接续本岗位已有任务，所需历史可查阅完整看板。'], sentPosts);
    const onProgress = (event: DriverProgressEvent) => {
      this.liveActivity.applyProgress(p.runId, p.roleId, event);
    };
    const workingActivity = describeWorkingActivity(p, snapshot, sentPosts.at(-1));
    const validate = () => {
      if (this.closed) throw new Error('Host transport is closed');
      const state = p.checkBeforeSend?.(sentPosts) ?? 'send';
      if (state !== 'send') this.releaseSlot(key, p.runId);
      return state;
    };
    const ready = validate();
    if (ready !== 'send') return ready;
    const sessionId = p.isLazySpawn ? await driver.startSession(settings) : p.participantKey!.slice(prefix.length);
    if (p.isLazySpawn) {
      const afterStart = validate();
      if (afterStart !== 'send') return afterStart;
    }
    const activeSlot = this.slots.get(key);
    if (activeSlot) activeSlot.sessionId = sessionId;
    const participantKey = prefix + sessionId;
    const caller = { participantKey, client: p.client, roleId: p.roleId };
    const request: DriverTurnRequest = { ...settings, sessionId, ...input, onProgress };
    this.liveActivity.beginTurn(p.runId, p.roleId, p.workspaceCwd);
    const handle = await driver.sendTurn(request);
    const observe = (state: 'idle' | 'working', currentActivity: string | null, tokensTotal?: number, appliedReasoningEffort = handle.appliedReasoningEffort) => {
      const observation = { ...caller, state, currentActivity, tokensTotal, model: p.model ?? undefined,
        ...(state === 'working' ? { appliedReasoningEffort } : {}),
        workspaceCwd: p.workspaceCwd, openRequestCount: Number(state === 'working'), activeSubagentCount: 0 };
      this.engine.observeSession(observation);
    };
    const bindAndRead = async () => {
      // DoorbellManager commits its acknowledgement in the resolve microtask.
      await nextEventLoop();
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
      if (binding.status === 'rejected') throw binding.reason;
      const runNow = this.engine.store.getRun(p.runId);
      if (!runNow || runNow.status === 'paused' || runNow.status === 'archived') {
        this.liveActivity.clear(p.runId, p.roleId);
        this.releaseSlot(key, p.runId);
        if (!this.closed) observe('idle', null);
        return;
      }
      if (turn.status === 'rejected') throw turn.reason;
      const tokens = await this.publish(p, request, snapshot.detail.run.stageEpoch, turn.value, driver, caller,
        effort => {
          this.liveActivity.setReviewing(p.runId, p.roleId);
          observe('working', '正在复核完成前的未读更新', undefined, effort);
        });
      this.liveActivity.clear(p.runId, p.roleId);
      this.releaseSlot(key, p.runId);
      if (!this.closed) observe('idle', null, tokens);
    }).catch(error => {
      this.liveActivity.clear(p.runId, p.roleId);
      this.releaseSlot(key, p.runId);
      if (this.closed) return;
      const runNow = this.engine.store.getRun(p.runId);
      if (!runNow || runNow.status === 'paused' || runNow.status === 'archived') {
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
    turn: DriverTurnCompletion, driver: AgentDriver,
    caller: { participantKey: string; client: ClientKind; roleId: string },
    onReviewStarted: (appliedEffort?: string | null) => void) {
    let reviewedToken: string | undefined;
    for (let attempt = 0; ; attempt++) {
      if (this.closed) throw new Error('Host transport is closed');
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
        this.engine.askUser({ ...identity, question: receipt.question, whyAsking, options: receipt.options,
          ...(receipt.sessionTitle ? { sessionTitle: receipt.sessionTitle } : {}) }, caller);
        return turn.tokensTotal;
      }
      const { kind, statusTag, mentions, replyTo, summary, swarmPlan, sessionTitle, waitFor } = receipt;
      const text = body.trim() ? body : statusTag ? `已提交 ${statusTag} 回执。` : '已提交回执。';
      const ackedPrevious = Boolean(reviewedToken && reviewedToken === receipt.pullAckToken);
      const result = this.engine.post({ ...identity, text, kind, statusTag, mentions, replyTo, summary, waitFor,
        ...(swarmPlan ? { swarmPlan } : {}),
        ...(sessionTitle ? { sessionTitle } : {}),
        expectedStageEpoch: epoch, pullAckToken: ackedPrevious ? reviewedToken : undefined }, caller);
      if (result.posted) return turn.tokensTotal;
      const canRetryNewUnread =
        result.code === 'UNREAD_BOARD_UPDATES' &&
        (attempt === 0 || (ackedPrevious && result.pullAckToken !== reviewedToken && attempt < 3));
      if (!canRetryNewUnread) throw new Error(`${result.code}: ${result.message}`);
      reviewedToken = result.pullAckToken;
      const input = await turnInput(p, [
        '完成回执尚未入板。请审阅以下更新，按需调整工作并重新输出完整正文和回执。',
        '审阅后要提交 done 或 approved，请在回执 JSON 中原样返回 pullAckToken。该字段只放在私有回执中。',
        JSON.stringify({ pullAckToken: reviewedToken }),
      ], result.unreadPosts);
      const review = await driver.sendTurn({ ...request, ...input });
      onReviewStarted(review.appliedReasoningEffort);
      turn = await review.completion;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const launches = [...this.slots.values()].map(slot => slot.accepted);
    await Promise.all([...this.drivers.values()].map(driver => driver.close()));
    await Promise.allSettled(launches);
    await Promise.allSettled(this.running);
    this.liveActivity.close();
    await this.mirror.close();
  }
}
