import fs from 'node:fs';
import type { SwarmPlanEdit } from '@whiteboard/protocol';
import { historyWindow } from './history.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { BoardEngineError, isPostAddressedToRole, type BoardEngine } from '@whiteboard/engine';
import { resolveSwarmStyle, type BoardRunMember, type BoardStartRunRequest, type CallerContext, type McpToolName, type MemberModelSource, type RecoverRunResponse, type SessionRunState, type WorkflowPreset } from '@whiteboard/protocol';
import { previewBoardAttachment } from './attachments.js';
import { normalizedPath, parseClientKind } from './config.js';
import type { LiveActivityHub } from './drivers/live-activity.js';
import { WhiteboardMcpServer } from './mcp.js';

type Body = Record<string, unknown>;
function invalid(message: string): never { throw new BoardEngineError('INVALID_ARGUMENT', message); }
function string(value: unknown, field: string): string {
  return typeof value === 'string' && value.trim() ? value : invalid('Missing or invalid ' + field);
}
function object(value: unknown): Body {
  if (value === undefined) return {};
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Body : invalid('Expected an object');
}
function optionalText(body: Body, key: string) {
  const value = body[key];
  return value == null || typeof value === 'string' ? value : invalid('Invalid ' + key);
}

const modelSources: MemberModelSource[] = ['explicit', 'host_hook', 'host_transcript', 'host_auto', 'host_unreported'];
const sessionStates: SessionRunState[] = ['idle', 'working', 'offline', 'unverified'];
const methods = new Map<string, McpToolName>([['read', 'board_read'], ['post', 'board_post'], ['edit', 'board_edit'],
  ['askUser', 'board_ask_user'], ['retract', 'board_retract']]);

function coordinatorForPreset(preset: WorkflowPreset, members?: BoardRunMember[]): string | null {
  if (preset.mode !== 'swarm') return null;
  const enrolled = members ? new Set(members.map(member => member.roleId)) : null;
  if (preset.coordinatorRoleId && (!enrolled || enrolled.has(preset.coordinatorRoleId))) return preset.coordinatorRoleId;
  return preset.stages[0]?.roleIds.find(roleId => !enrolled || enrolled.has(roleId)) ?? members?.[0]?.roleId ?? preset.coordinatorRoleId ?? null;
}

export class LocalBridge {
  private readonly sessions = new Map<string, WhiteboardMcpServer>();
  constructor(private readonly engine: BoardEngine, private readonly syncMirror: (id: string) => Promise<string>,
    private readonly stop?: (id: string) => void | Promise<void>, private readonly recover?: (id: string) => RecoverRunResponse,
    private readonly liveActivity?: LiveActivityHub) {}

  async agent(action: string, body: Body) {
    const client = parseClientKind(body.client);
    if (!client) invalid('Invalid client');
    const participantKey = client + ':' + string(body.externalSessionId, 'externalSessionId');
    const caller: CallerContext = { client, participantKey };
    const cwd = optionalText(body, 'workspaceCwd');
    if (cwd != null && !path.isAbsolute(cwd)) invalid('workspaceCwd must be absolute');
    const workspaceKey = cwd ? normalizedPath(cwd) : null;
    const runId = optionalText(body, 'runId');
    if (action === 'rpc' && !runId) invalid('Expected a bound runId');
    const findBinding = (targetRunId = runId) => {
      const candidates = targetRunId ? this.engine.store.listMembers(targetRunId) : this.engine.store.findActiveMembersByParticipant(participantKey);
      const matches = candidates.filter(m => {
        if (m.participantKey !== participantKey || m.executionMode !== 'external' ||
            (workspaceKey && normalizedPath(m.workspaceCwd) !== workspaceKey)) return false;
        const snapshot = this.engine.store.getRunPreset(m.runId);
        return snapshot?.mode === 'swarm' && m.roleId === coordinatorForPreset(snapshot, this.engine.store.listMembers(m.runId));
      });
      if (!targetRunId && matches.length > 1) invalid('当前会话有多个 Swarm 任务，请指定已绑定的 runId。');
      return matches[0];
    };
    if (action === 'attach' || action === 'state') {
      const model = optionalText(body, 'model');
      const source = optionalText(body, 'modelSource') as MemberModelSource | null | undefined;
      if (source != null && !modelSources.includes(source)) invalid('Invalid modelSource');
      const effort = optionalText(body, 'reasoningEffort');
      const state = optionalText(body, 'sessionState') as SessionRunState | null | undefined;
      if (state != null && !sessionStates.includes(state)) invalid('Invalid sessionState');
      const modelSource = source ?? (model === undefined ? undefined : model ? 'explicit' : 'host_unreported');
      const patch = { model, modelSource, reasoningEffort: effort, sessionState: state ?? undefined, activitySummary: optionalText(body, 'activitySummary') };
      if (action === 'state') {
        const member = findBinding();
        return member ? { updated: this.engine.updateExternalMemberState(member.runId, member.roleId, patch), runId: member.runId } : { updated: false };
      }
      if (!cwd || !fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) invalid('Expected an existing workspace directory');
      const project = path.resolve(cwd);
      const title = optionalText(body, 'title') ?? undefined;
      const requirement = optionalText(body, 'requirement') ?? undefined;
      const toolName = 'bridge_agent_attach';
      const callId = optionalText(body, 'callId');
      const forceNew = body.forceNew ?? false;
      if (typeof forceNew !== 'boolean') invalid('Invalid forceNew');
      const requestedPresetId = optionalText(body, 'presetId');
      if (requestedPresetId != null && !['swarm-auto', 'swarm-capability'].includes(requestedPresetId)) invalid('Unsupported Swarm preset');
      if (runId && forceNew) invalid('Cannot combine runId with forceNew');
      // Selection, creation and replay share one receipt, including attaches that reuse a run.
      const { id, created } = this.engine.store.withWriteTransaction(() => {
        const savedRun = callId && this.engine.store.lookupIdempotentRunId(callId, participantKey, toolName);
        if (savedRun && this.engine.store.getRunPreset(savedRun)?.mode !== 'swarm') invalid('已有任务不是 Swarm，不能作为 Swarm 重新附着。');
        const member = savedRun ? findBinding(savedRun) : forceNew ? undefined : findBinding();
        if (savedRun && (!member || (runId && savedRun !== runId))) throw new BoardEngineError('IDEMPOTENCY_CONFLICT', '调用记录与当前任务、身份或工作区不一致。');
        if (runId && !member) invalid('已有任务未绑定当前会话或不属于当前工作区。');
        const boundRun = savedRun || member?.runId;
        const preset = boundRun ? this.engine.store.getRunPreset(boundRun) : this.engine.store.getWorkflowPreset(requestedPresetId ?? 'swarm-auto');
        if (preset?.mode !== 'swarm') invalid(boundRun
          ? '已有任务不是 Swarm，不能作为 Swarm 重新附着。'
          : '所选预设不是 Swarm 模式。请在工作流设置中改回 Swarm 后重试。');
        if (requestedPresetId && preset.presetId !== requestedPresetId) {
          if (savedRun) throw new BoardEngineError('IDEMPOTENCY_CONFLICT', '调用记录使用了不同的 Swarm 编排。');
          invalid('当前会话已绑定其他编排；请使用 forceNew 创建新任务。');
        }
        const coordinator = coordinatorForPreset(preset, member ? this.engine.store.listMembers(member.runId) : undefined);
        if (!coordinator) invalid('Swarm 预设没有可用的协调人。');
        const req: BoardStartRunRequest = { presetId: preset.presetId, project, title, requirement,
          bindCallerAs: coordinator, bindCallerExecutionMode: 'external', bindCallerModelSource: source ?? (model ? 'explicit' : 'host_unreported'),
          rolesOverride: { [coordinator]: { enabled: true, client, model, reasoningEffort: effort } }, originSurface: `plugin:${client}` };
        const paramsHash = createHash('sha256').update(JSON.stringify([req, forceNew])).digest('hex');
        if (callId) {
          const saved = this.engine.store.lookupIdempotentResponse<{ runId: string }>(callId, participantKey, toolName, paramsHash);
          if (saved.status === 'conflict') throw new BoardEngineError('IDEMPOTENCY_CONFLICT', saved.message);
          if (saved.status === 'hit') return { id: saved.response.runId, created: false };
        }
        const id = member ? member.runId : this.engine.startRun(req, caller).run.runId;
        if (member) this.engine.updateExternalMemberState(id, member.roleId, patch);
        if (callId) this.engine.store.saveIdempotentResponse({ callId, principal: participantKey, toolName, runId: id, paramsHash,
          response: { runId: id }, nowMs: this.engine.getNowMs() });
        return { id, created: !member };
      });
      const mirrorPath = await this.syncMirror(id);
      const detail = this.engine.getRunDetail(id)!;
      const profiles = new Map(this.engine.store.listRoleProfiles(true).map(r => [r.roleId, r]));
      const team = detail.members
        .filter(m => m.participantKey !== participantKey)
        .map(m => {
          const profile = profiles.get(m.templateRoleId ?? m.roleId);
          const access = (m.effectiveSandboxMode ?? profile?.sandboxMode) === 'read-only' ? '只读' : '可写';
          return `@${m.roleId}(${profile?.title ?? m.roleId}/${access})`;
        });
      return { run: detail.run, member: detail.members.find(m => m.participantKey === participantKey), team, mirrorPath, created };
    }
    const member = findBinding();
    if (!member) {
      if (action === 'pending') return { attached: false, unreadCount: 0, unreadSummaries: [], workingRoles: [], activeDecisions: [] };
      throw new BoardEngineError('NOT_AUTHOR', 'This session is not bound to the requested run');
    }
    if (action === 'pending' || (action === 'rpc' && body.method === 'status')) {
      return this.engine.store.withReadTransaction(() => {
        const detail = this.engine.getRunDetail(member.runId)!;
        const current = detail.members.find(m => m.roleId === member.roleId)!;
        const authors = new Map(detail.posts.map(p => [p.seq, p.authorRole]));
        const roles = new Set(detail.members.map(m => m.roleId));
        const templateByRoleId = new Map(detail.members.map(m => [m.roleId, m.templateRoleId ?? null]));
        const swarmStyle = resolveSwarmStyle(detail.preset);
        const notices = this.engine.store.db.prepare(`SELECT target_seq FROM board_doorbell_outbox
          WHERE run_id=? AND role_id=? AND status='awaiting_external'`).all(member.runId, member.roleId);
        const targets = new Set(notices.map(row => Number(row.target_seq)));
        const candidates = detail.posts.filter(p => p.seq > current.lastPulledSeq && !current.pointPulledSeqs.includes(p.seq) &&
          !p.isDeadChain && p.supersededBySeq === null && (p.status === 'active' || p.status === 'edited') &&
          (targets.has(p.seq) || isPostAddressedToRole(p, member.roleId, detail.preset.coordinatorRoleId,
            p.replyToSeq == null ? null : authors.get(p.replyToSeq), roles,
            templateByRoleId.get(p.authorRole) ?? null, swarmStyle)));
        const held = new Set(action === 'pending'
          ? this.engine.store.heldCompletionSeqs(member.runId, member.roleId, candidates.map(p => p.seq), this.engine.getNowMs())
          : []);
        const unread = candidates.filter(p => !held.has(p.seq));
        return { attached: true, runId: member.runId, runStatus: detail.run.status, stageEpoch: detail.run.stageEpoch,
          unreadCount: unread.length, unreadSummaries: unread.slice(0, 12).map(p => ({ seq: p.seq, summary: (p.summary || p.body).slice(0, 280) })),
          workingRoles: detail.members.filter(m => m.sessionState === 'working').map(m => m.roleId), activeDecisions: detail.activeDecisions };
      });
    }
    const tool = methods.get(String(body.method));
    if (action !== 'rpc' || !tool || !runId) invalid('Expected a bound run and supported RPC method');
    let session = this.sessions.get(participantKey);
    if (!session) {
      session = new WhiteboardMcpServer(this.engine, { defaultCaller: caller });
      this.sessions.set(participantKey, session);
    }
    const params: Body = { ...object(body.params), runId };
    for (const key of ['participantKey','participant_key','asRoleId','as_role_id','roleId','role_id','caller','callerId','caller_id']) delete params[key];
    return session.dispatchTool(tool, params);
  }

  async ui(body: Body) {
    const payload = object(body.payload);
    if (body.runId && payload.runId && body.runId !== payload.runId) invalid('Panel run mismatch');
    const id = optionalText(body, 'runId');
    if (body.action === 'bootstrap') {
      const snap = this.engine.getPanelSnapshot(id ?? null, payload.paged === true);
      const liveActivities = id ? (this.liveActivity?.listSnapshot(id) ?? []) : [];
      return { ...snap.projection, ...snap, boundRunId: id ?? null, liveActivities };
    }
    if (body.action === 'changes') {
      const since = payload.since;
      if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0) invalid('Invalid revision');
      return this.engine.store.withReadTransaction(() => {
        const latest = this.engine.getLatestChangeRevision();
        const page = this.engine.getChangesSince(since);
        const events = page.filter(e => e.runId && e.runId === id).map(e => e.delta)
          .filter(e => e.type === 'RunCreated' ? e.run.runId === id : 'runId' in e && e.runId === id);
        const latestRevision = page.at(-1)?.revision ?? latest;
        const liveActivities = id ? (this.liveActivity?.listSnapshot(id) ?? []) : [];
        return { events, latestRevision, hasMore: latestRevision < latest,
          resetRequired: since > latest || (!!page.length && page[0].revision !== since + 1),
          liveActivities };
      });
    }
    const runId = string(id, 'runId');
    const user = { participantKey: 'user' };
    switch (body.action) {
      case 'runPage': return historyWindow(this.engine, runId, payload);
      case 'editPlan': return this.engine.editSwarmPlan(runId, payload as unknown as SwarmPlanEdit, string(payload.callId, 'callId'));
      case 'postNote': {
        const { mentions, replyTo } = payload;
        if (mentions !== undefined && !(Array.isArray(mentions) && mentions.every(m => typeof m === 'string'))) invalid('Invalid mentions');
        if (replyTo !== undefined && !(typeof replyTo === 'number' && Number.isSafeInteger(replyTo) && replyTo > 0)) invalid('Invalid replyTo');
        return this.engine.post({ runId, text: string(payload.body, 'body'), kind: 'note',
          mentions, replyTo, callId: optionalText(payload, 'callId') ?? undefined }, user);
      }
      case 'answerCard': {
        if (!Number.isSafeInteger(payload.seq)) invalid('Invalid decision seq');
        const seq = Number(payload.seq);
        let selected = payload.selectedOptionIds;
        if (selected === undefined) {
          const option = optionalText(payload, 'optionId') ?? this.engine.store.getPost(runId, seq)?.decision?.options.find(o => o.label === payload.optionLabel)?.id;
          selected = option ? [option] : [];
        }
        if (!Array.isArray(selected) || !selected.every(id => typeof id === 'string')) invalid('Invalid selectedOptionIds');
        return this.engine.answerCard({ runId, seq, selectedOptionIds: selected, freeformText: optionalText(payload, 'freeText') ?? undefined, surface: 'embed' });
      }
      case 'pauseRun': {
        const { run } = this.engine.updateRun(runId, { status: 'paused' });
        await this.stop?.(runId);
        return { run, notice: '白板协作已暂停，不影响原宿主会话继续对话。' };
      }
      case 'recoverRun': return this.recover ? this.recover(runId) : this.engine.recoverRun(runId, []);
      case 'retryMember': return this.engine.retryRunMember(runId, string(payload.roleId, 'roleId'));
      case 'attachment': {
        const run = this.engine.store.getRun(runId);
        if (!run) throw new BoardEngineError('RUN_NOT_FOUND', 'Run not found');
        const id = string(payload.attachmentId, 'attachmentId');
        const seq = payload.postSeq;
        if (seq !== undefined && (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1)) invalid('Invalid postSeq');
        const matches = seq === undefined
          ? this.engine.store.listPosts(runId).flatMap(post => post.attachments.filter(item => item.id === id))
          : this.engine.store.getPost(runId, seq)?.attachments.filter(item => item.id === id) ?? [];
        if (matches.length > 1) invalid('Attachment ID is ambiguous; specify its postSeq');
        const [item] = matches;
        if (!item) throw new BoardEngineError('POST_NOT_FOUND', 'Attachment is not on this board');
        return previewBoardAttachment(run.workspaceCwd, runId, item);
      }
      default: return invalid('Unsupported human panel action');
    }
  }
}
