import {
  parseDecisionId, type AnswerCardRequest, type AnswerCardResponse,
  type BoardDecisionSpec, type BoardDecisionResolution, type BoardDeltaEvent, type BoardRun,
} from '@whiteboard/protocol';
import { BoardEngineError, type BoardEngine } from './engine.js';
import { formatDoorbellText } from './doorbell.js';
import { hashCallParams, type OutboxRecord, type StoredBoardPost } from './store.js';
import { analyzeSupersedeChains, enrichPostForView } from './timeliness.js';
import { resolveSwarmCoordinatorRoleId } from './workflow.js';

function allowsFreeformOnlyAnswer(spec: BoardDecisionSpec): boolean {
  return !spec.category || spec.category === 'ambiguity' || spec.category === 'user_gate';
}

function validateAnswer(spec: BoardDecisionSpec, req: AnswerCardRequest): void {
  const ids = req.selectedOptionIds;
  const text = req.freeformText?.trim();
  const allowed = new Set(spec.options.map(option => option.id));
  if (!Array.isArray(ids) || ids.some(id => !allowed.has(id)) || new Set(ids).size !== ids.length ||
      (!spec.multiSelect && ids.length > 1) || (text && spec.freeformAllowed === false) ||
      (!ids.length && (!text || !allowsFreeformOnlyAnswer(spec)))) {
    throw new BoardEngineError('INVALID_ARGUMENT', 'Invalid decision option selection or freeform answer');
  }
}

export function answerDecision(engine: BoardEngine, req: AnswerCardRequest): AnswerCardResponse {
  const ref = req.decisionId ? parseDecisionId(req.decisionId) : req;
  if (!ref?.runId || !ref.seq || (req.runId && req.runId !== ref.runId) || (req.seq && req.seq !== ref.seq)) {
    throw new BoardEngineError('INVALID_ARGUMENT', 'Invalid or inconsistent decision reference');
  }
  const {runId,seq} = ref;
  const store = engine.store;
  const now = engine.getNowMs();
  const events: BoardDeltaEvent[] = [];
  const intents: OutboxRecord[] = [];
  const principal = `surface:${req.surface}`;
  const paramsHash = hashCallParams({runId, seq, selectedOptionIds:req.selectedOptionIds, freeformText:req.freeformText ?? null, surface:req.surface});
  const result = store.withWriteTransaction((): AnswerCardResponse => {
    if (req.callId) {
      const cached = store.lookupIdempotentResponse<AnswerCardResponse>(req.callId,principal,'answer_card',paramsHash);
      if (cached.status === 'hit') return cached.response;
      if (cached.status === 'conflict') throw new BoardEngineError('IDEMPOTENCY_CONFLICT',cached.message);
    }
    const run = store.getRun(runId);
    const card = store.getPost(runId,seq);
    const spec = card?.decision;
    if (!run || !card || !spec || card.kind !== 'decision') throw new BoardEngineError('POST_NOT_FOUND','Decision not found');
    if (spec.resolution) {
      return {ok:false, code:'DECISION_ALREADY_RESOLVED', message:'Decision already resolved',runId,seq,decisionId:spec.decisionId,
        existingResolution:spec.resolution,winnerOptionIds:spec.resolution.selectedOptionIds,replySeq:spec.resolution.replySeq};
    }
    if (card.stageEpoch !== run.stageEpoch || run.status === 'completed' || run.status === 'archived' ||
        card.supersededBySeq !== null || !['active','edited'].includes(card.status) ||
        (card.expiresAtMs !== null && card.expiresAtMs <= now)) {
      throw new BoardEngineError('STALE_STAGE','Decision no longer belongs to an active stage');
    }
    validateAnswer(spec, req);
    const replySeq = run.nextSeq;
    const globalRevision = store.nextGlobalRevision();
    const resolution: BoardDecisionResolution = {
      decidedAtMs:now,decidedBySurface:req.surface,selectedOptionIds:req.selectedOptionIds,
      ...(req.freeformText?.trim() ? {freeformText:req.freeformText.trim()} : {}),replySeq,
    };
    if (!store.resolveDecisionConditionally({runId,seq,updatedSpec:{...spec,resolution},globalRevision,nowMs:now})) {
      throw new BoardEngineError('DECISION_ALREADY_RESOLVED','Decision changed before it could be resolved');
    }
    const members = store.listMembers(runId);
    const labels = spec.options.filter(o=>req.selectedOptionIds.includes(o.id)).map(o=>o.label);
    const decisionText = labels.length > 0
      ? [labels.join('、'), resolution.freeformText].filter(Boolean).join(' ')
      : (resolution.freeformText ?? '');
    const mentions = members.some(m=>m.roleId===card.authorRole) ? ['@'+card.authorRole] : [];
    const reply: StoredBoardPost = {
      runId,seq:replySeq,globalRevision,stageEpoch:run.stageEpoch,rootSeq:replySeq,replyToSeq:seq,
      ...(card.taskId ? { taskId: card.taskId } : {}),
      supersedesSeq:null,supersededBySeq:null,authorRole:'user',authorKey:'user',kind:'note',statusTag:null,
      decision:null,attachments:[],status:'active',priorStatus:null,retractedAtMs:null,expiresAtMs:null,
      expireAfterStageId:null,expireAfterStageEpoch:null,callId:req.callId ?? null,createdAtMs:now,updatedAtMs:now,
      mentions,body:[mentions.join(' '),`已拍板 #${seq}：${decisionText}`].filter(Boolean).join(' '),
    };
    store.insertPost(reply);
    const posts = store.listPosts(runId);
    const analysis = analyzeSupersedeChains(posts);
    const remaining = posts.some(p=>p.kind==='decision' && p.stageEpoch===run.stageEpoch && analysis.isLiveLeaf(p) && p.decision && !p.decision.resolution);
    const patch: Partial<BoardRun> = {nextSeq:replySeq+1,autonomousWakesSinceUser:0,unread:false,updatedAtMs:now};
    const targets = new Set<string>();
    const pause = (spec.category==='turn_budget' || spec.category==='hold_confirm') &&
      req.selectedOptionIds.some(id=>id==='pause-run' || id==='pause-reconfigure');
    store.prepare('INSERT INTO board_deferred_decisions(run_id,stage_epoch,seq) VALUES(?,?,?)').run(runId,run.stageEpoch,seq);
    if (run.status==='paused' || pause) patch.status='paused';
    else if (remaining) patch.status='waiting_decision';
    else {
      patch.status='running';
      const deferred = store.prepare('SELECT seq FROM board_deferred_decisions WHERE run_id=? AND stage_epoch=? ORDER BY seq').all(runId,run.stageEpoch);
      for (const row of deferred) {
        const answered = analysis.bySeq.get(Number(row.seq));
        const decision = answered?.decision;
        if (!answered || !decision?.resolution || !analysis.isLiveLeaf(answered)) continue;
        const roles = decision.targetRoleIds ?? [answered.authorRole];
        for (const role of roles) targets.add(role);
        if (decision.category==='hold_confirm' && decision.resolution.selectedOptionIds.includes('use-client-default')) {
          for (const role of roles) store.prepare('UPDATE board_run_members SET effective_model=NULL WHERE run_id=? AND role_id=?').run(runId,role);
        }
      }
      const gate = deferred.map(row=>analysis.bySeq.get(Number(row.seq))?.decision).find(d=>d?.category==='user_gate');
      if (gate) {
        const preset=store.getRunPreset(runId)!;
        const stages=preset.stages;
        const index=stages.findIndex(stage=>stage.id===run.currentStageId);
        if(index<0) throw new BoardEngineError('STALE_STAGE','Workflow stage no longer exists');
        const choices=gate.resolution!.selectedOptionIds;
        const rework=choices.includes('request-rework') || (choices.length===0 && Boolean(gate.resolution!.freeformText));
        const next=rework ? stages[index] : (preset.mode==='swarm' ? undefined : stages[index+1]);
        patch.currentStageId=next?.id ?? null;
        patch.stageEpoch=run.stageEpoch+1;
        patch.stageStartedSeq=replySeq;
        patch.status=next?'running':'completed';
        targets.clear();
        if (next) {
          const nextRoles = preset.mode==='swarm'
            ? [resolveSwarmCoordinatorRoleId(preset, members)].filter((r): r is string => Boolean(r))
            : next.roleIds;
          for(const role of nextRoles) targets.add(role);
        }
      }
      store.prepare('DELETE FROM board_deferred_decisions WHERE run_id=? AND stage_epoch=?').run(runId,run.stageEpoch);
    }
    const updated=store.updateRun(runId,patch);
    if (updated.status !== run.status && (updated.status === 'paused' || updated.status === 'completed')) {
      engine.stopHostedWork(runId, now, globalRevision, events);
    }
    const replyPost=enrichPostForView(reply,members,analysis);
    const stamp=(event:BoardDeltaEvent)=>events.push(store.appendChange(runId,event,now));
    stamp({type:'RunUpdated',globalRevision,timestampMs:now,runId,run:updated});
    stamp({type:'DecisionResolved',globalRevision,timestampMs:now,runId,seq,decisionId:spec.decisionId,resolution,replyPost});
    stamp({type:'PostCreated',globalRevision,timestampMs:now,runId,post:replyPost});
    if(updated.stageEpoch!==run.stageEpoch) stamp({type:'StageAdvanced',globalRevision,timestampMs:now,runId,fromStageId:run.currentStageId,
      toStageId:updated.currentStageId,stageEpoch:updated.stageEpoch,stageStartedSeq:replySeq,runStatus:updated.status});
    const doorbellTargets:string[]=[];
    for(const member of members) {
      if(updated.status!=='running' || !targets.has(member.roleId)) continue;
      doorbellTargets.push(member.roleId);
      store.supersedePendingOutbox(runId, member.roleId, replySeq, now);
      intents.push(store.enqueueOutbox({runId,roleId:member.roleId,targetSeq:replySeq,kind:'decision_resume',countTowardAutonomousBudget:false,
        nowMs:now,payloadText:formatDoorbellText({runId,runTitle:run.title,roleId:member.roleId,throughSeq:replySeq,lastPulledSeq:member.lastPulledSeq})}));
      stamp({type:'FlightTriggered',globalRevision,timestampMs:now,runId,flightId:`answer:${runId}:${seq}:${member.roleId}`,
        fromPostSeq:replySeq,fromRoleId:'user',toRoleId:member.roleId,toClient:member.effectiveClient,
        arrivesLazySpawn:member.materialization==='standby',badge:'已拍板',routeKind:'hud_to_role'});
    }
    const response:AnswerCardResponse={ok:true,runId,seq,decisionId:spec.decisionId,resolution,replyPost,doorbellTargets};
    if(req.callId) store.saveIdempotentResponse({callId:req.callId,principal,toolName:'answer_card',runId,paramsHash,response,nowMs:now});
    return response;
  });
  for(const event of events) engine.emit(event);
  for(const record of intents) engine.doorbell.dispatchOutboxRecord(record);
  return result;
}
