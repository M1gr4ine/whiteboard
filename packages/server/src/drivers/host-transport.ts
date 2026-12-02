import { setImmediate as nextEventLoop } from 'node:timers/promises';
import type { BoardEngine, DoorbellDeliveryPayload as Delivery, DoorbellTransport, SpawnResult } from '@whiteboard/engine';
import type { ClientKind, ProviderCapability, RoleProfile } from '@whiteboard/protocol';
import { renderBoardPost, WorkspaceBoardMirror, type MirrorSnapshot } from './mirror.js';
import { parseAgentTurnOutput } from './receipt.js';
import type { AgentDriver, DriverTurnCompletion, DriverTurnRequest } from './types.js';

type Slot = { eventId?: string; runId: string; client: ClientKind; sessionId?: string; accepted: Promise<SpawnResult> };

export interface HostTransportOptions {
  drivers: AgentDriver[];
  onError?: (error: Error) => void;
}

function describeWorkingActivity(p: Delivery, snapshot: MirrorSnapshot): string {
  const { detail } = snapshot;
  const isSwarm = detail.preset.mode === 'swarm';
  const coordinator = detail.preset.coordinatorRoleId ?? detail.members[0]?.roleId ?? 'tech-lead';
  if (isSwarm && p.roleId === coordinator && detail.posts.length <= 1) {
    return '正在拆解需求并动态编排任务组';
  }
  const latestRelevant = [...detail.posts]
    .reverse()
    .find(
      post =>
        post.authorRole !== p.roleId &&
        (post.mentions.includes(`@${p.roleId}`) || post.mentions.includes('at-all') || post.authorRole === 'user'),
    );
  if (latestRelevant) {
    const firstLine = latestRelevant.body.split(/\r?\n/).find(l => l.trim())?.trim() ?? '';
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
      const prof = profileMap.get(m.roleId);
      const st = m.sessionState === 'working' ? '工作中' : m.materialization === 'standby' ? '待命' : '空闲';
      const perms = prof?.sandboxMode === 'read-only' ? '只读' : '可写';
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
          '1. 无需按僵化线性阶段推进：根据任务复杂度自行拆解工作组，在正文中直接 @角色ID（可一次 @多个角色 并发执行，例如 @fact-checker @architect 或 @backend @frontend）下达清晰的子任务与验收边界。',
          '2. 每次拆解或推进任务时，请在正文后的 whiteboard-receipt 围栏 JSON 中附带最新的 swarmPlan（含 goal 与 groups 数组，每组含 id/title/ownerRoleIds/status/summary 具体工作内容），看板会实时可视化呈现任务组与消息流转。',
          '3. 若有专家仍在「工作中」而你只需等待其回报，发一条不含 @ 提及的 kind="note" 即可回到待命，不要提前标记 done。',
          '4. 仅在所有必要子任务均已核验收敛并可向用户交付时，再在回执输出 {"action":"post","kind":"deliverable","statusTag":"done","swarmPlan":{...}}；遇方向分歧或需用户拍板用 {"action":"ask_user","question":"...","whyAsking":"...","options":[{"id":"a","label":"..."}]}。',
        ].join('\n'),
        snapshot.content,
      ].join('\n\n');
    }

    const myProf = profileMap.get(p.roleId);
    return [
      `你是 Whiteboard Swarm 团队中的 @${p.roleId}（${myProf?.title ?? p.roleId}），主导人为 @${coordinator}，工作区为 ${p.workspaceCwd}。`,
      myProf?.responsibilities ? `你的擅长与职责：${myProf.responsibilities}` : '',
      `团队成员：${detail.members.map(m => '@' + m.roleId).join(' ')}。可在工作期间读取最新镜像 ${snapshot.file}，请勿自行修改镜像。`,
      ...agySandboxNote,
      `请聚焦完成主导人 @${coordinator} 或同事指派给 @${p.roleId} 的具体工作，给出有源码/事实证据支撑的结论。正文后另起一行输出 whiteboard-receipt JSON：完成子任务用 {"action":"post","kind":"deliverable","statusTag":"done","mentions":["@${coordinator}"]}；审查通过用 approved，发现偏差或需修订用 changes-requested 并 @相关角色 与 @${coordinator}；需用户拍板用 ask_user。`,
      snapshot.content,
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
    snapshot.content,
  ].join('\n\n');
}

export class HostAgentTransport implements DoorbellTransport {
  readonly mirror: WorkspaceBoardMirror;
  private readonly drivers: Map<ClientKind, AgentDriver>;
  private readonly slots = new Map<string, Slot>();
  private readonly running = new Set<Promise<void>>();
  private readonly onError: (error: Error) => void;
  private closed = false;

  constructor(private readonly engine: BoardEngine, options: HostTransportOptions) {
    this.onError = options.onError ?? (err => process.emitWarning(err));
    this.drivers = new Map(options.drivers.map(driver => [driver.client, driver]));
    this.mirror = new WorkspaceBoardMirror(engine, this.onError);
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

  spawnSession(p: Delivery): Promise<SpawnResult> { return this.dispatch(p); }
  async enqueueDoorbell(p: Delivery): Promise<void> { await this.dispatch(p); }

  private dispatch(p: Delivery): Promise<SpawnResult> {
    if (this.closed) return Promise.reject(new Error('Host transport is closed'));
    const key = JSON.stringify([p.runId, p.roleId]);
    const slot = this.slots.get(key);
    if (slot) {
      if (p.eventId && slot.eventId === p.eventId) return slot.accepted;
      return Promise.reject(new Error(`@${p.roleId} already has a turn in flight`));
    }
    const accepted = this.launch(key, p).catch(error => {
      this.slots.delete(key);
      if (!this.closed) this.onError(new Error(`${p.runId}/@${p.roleId}: ${String(error)}`, { cause: error }));
      throw error;
    });
    this.slots.set(key, { eventId: p.eventId, runId: p.runId, client: p.client, accepted });
    return accepted;
  }

  async stopRun(runId: string): Promise<void> {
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

  private async launch(key: string, p: Delivery): Promise<SpawnResult> {
    const driver = this.drivers.get(p.client);
    if (!driver) throw new Error(`No host driver for ${p.client}`);
    const settings = { workspaceCwd: p.workspaceCwd, model: p.model,
      sandboxMode: p.sandboxMode ?? (p.roleId === 'reviewer' || p.roleId === 'fact-checker' ? 'read-only' : 'workspace-write') } as const;
    const prefix = p.client + ':';
    if (!p.isLazySpawn && !p.participantKey?.startsWith(prefix)) throw new Error(`Missing ${p.client} session binding`);
    const sessionId = p.isLazySpawn ? await driver.startSession(settings) : p.participantKey!.slice(prefix.length);
    const activeSlot = this.slots.get(key);
    if (activeSlot) activeSlot.sessionId = sessionId;
    const participantKey = prefix + sessionId;
    const caller = { participantKey, client: p.client, roleId: p.roleId };
    const snapshot = await this.mirror.syncRun(p.runId);
    const roleProfiles = this.engine.store.listRoleProfiles(true);
    const request = { ...settings, sessionId, prompt: initialPrompt(p, snapshot, roleProfiles) };
    const workingActivity = describeWorkingActivity(p, snapshot);
    if (this.closed) throw new Error('Host transport is closed');
    const handle = await driver.sendTurn(request);
    const observe = (state: 'idle' | 'working', currentActivity: string | null, tokensTotal?: number) => {
      const observation = { ...caller, state, currentActivity, tokensTotal, model: p.model ?? undefined,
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
      const revisions = new Map(snapshot.detail.posts.map(post => [post.seq, post.globalRevision]));
      this.engine.store.withWriteTransaction(() => {
        const current = this.engine.store.listPosts(p.runId);
        const seqs = current.filter(post => revisions.get(post.seq) === post.globalRevision).map(post => post.seq);
        if (seqs.length) this.engine.read({ runId: p.runId, seqs }, caller);
      });
    };
    const task = Promise.allSettled([bindAndRead(), handle.completion]).then(async ([binding, turn]) => {
      if (binding.status === 'rejected') throw binding.reason;
      const runNow = this.engine.store.getRun(p.runId);
      if (!runNow || runNow.status === 'paused' || runNow.status === 'archived') {
        this.slots.delete(key);
        if (!this.closed) observe('idle', null);
        return;
      }
      if (turn.status === 'rejected') throw turn.reason;
      const tokens = await this.publish(p, request, snapshot.detail.run.stageEpoch, turn.value, driver, caller);
      this.slots.delete(key);
      if (!this.closed) observe('idle', null, tokens);
    }).catch(error => {
      this.slots.delete(key);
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
    caller: { participantKey: string; client: ClientKind; roleId: string }) {
    let reviewedToken: string | undefined;
    for (let attempt = 0; ; attempt++) {
      if (this.closed) throw new Error('Host transport is closed');
      if (this.engine.store.getMember(p.runId, p.roleId)?.participantKey !== caller.participantKey) {
        throw new Error('Member binding changed during turn');
      }
      if (!turn.text.trim()) throw new Error('Agent returned an empty board post');
      const { body, receipt } = parseAgentTurnOutput(turn.text);
      const identity = { runId: p.runId, callId: `host:${p.runId}:${p.roleId}:${turn.turnId}` };
      if (reviewedToken && (body.includes(reviewedToken) || (receipt.action === 'ask_user' && JSON.stringify(receipt).includes(reviewedToken)))) {
        throw new Error('Agent included a private pull acknowledgement in public board content');
      }
      if (receipt.action === 'ask_user') {
        const whyAsking = [body, receipt.whyAsking].filter(Boolean).join('\n\n');
        this.engine.askUser({ ...identity, question: receipt.question, whyAsking, options: receipt.options }, caller);
        return turn.tokensTotal;
      }
      const { kind, statusTag, mentions, swarmPlan } = receipt;
      const text = body.trim() ? body : statusTag ? `已提交 ${statusTag} 回执。` : '已提交回执。';
      const result = this.engine.post({ ...identity, text, kind, statusTag, mentions,
        ...(swarmPlan ? { swarmPlan } : {}),
        expectedStageEpoch: epoch, pullAckToken: reviewedToken === receipt.pullAckToken ? reviewedToken : undefined }, caller);
      if (result.posted) return turn.tokensTotal;
      if (result.code !== 'UNREAD_BOARD_UPDATES' || attempt > 0) throw new Error(`${result.code}: ${result.message}`);
      reviewedToken = result.pullAckToken;
      const prompt = [
        '完成回执尚未入板。请审阅以下更新，按需调整工作并重新输出完整正文和回执。',
        '审阅后要提交 done 或 approved，请在回执 JSON 中原样返回 pullAckToken。该字段只放在私有回执中。',
        JSON.stringify({ pullAckToken: reviewedToken }), ...result.unreadPosts.map(renderBoardPost),
      ].join('\n\n');
      turn = await (await driver.sendTurn({ ...request, prompt })).completion;
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    const launches = [...this.slots.values()].map(slot => slot.accepted);
    await Promise.all([...this.drivers.values()].map(driver => driver.close()));
    await Promise.allSettled(launches);
    await Promise.allSettled(this.running);
    await this.mirror.close();
  }
}
