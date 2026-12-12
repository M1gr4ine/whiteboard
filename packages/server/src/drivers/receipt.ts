import { parsePlan } from '@whiteboard/engine';
import type { BoardAskUserRequest, BoardDecisionOption, BoardPostRequest } from '@whiteboard/protocol';

export type AgentReceipt =
  | { action: 'no_op' }
  | ({ action: 'post'; reuseBody?: boolean } & Pick<BoardPostRequest, 'kind' | 'statusTag' | 'mentions' | 'waitFor' | 'replyTo' | 'summary' | 'pullAckToken' | 'swarmPlan' | 'expectedPlanSeq' | 'taskId' | 'sessionTitle'>)
  | ({ action: 'ask_user' } & Pick<BoardAskUserRequest, 'question' | 'whyAsking' | 'options' | 'sessionTitle' | 'taskId'>);

export interface ParsedAgentOutput { body: string; receipt: AgentReceipt }


function validOption(value: unknown): value is BoardDecisionOption {
  if (!value || typeof value !== 'object') return false;
  return 'id' in value && typeof value.id === 'string' && !!value.id.trim()
    && 'label' in value && typeof value.label === 'string' && !!value.label.trim()
    && (!('description' in value) || typeof value.description === 'string')
    && (!('recommended' in value) || typeof value.recommended === 'boolean');
}

export function parseAgentTurnOutput(rawText: string): ParsedAgentOutput {
  const fallback: ParsedAgentOutput = { body: rawText, receipt: { action: 'post', kind: 'deliverable' } };
  const opening = [...rawText.matchAll(/^\x60{3}whiteboard-receipt[ \t]*\r?\n/gm)].at(-1);
  if (!opening) return fallback;
  const tail = rawText.slice(opening.index! + opening[0].length);
  const block = /^([\s\S]+?)\r?\n\x60{3}\s*$/.exec(tail);
  // Never publish a malformed dispatch or a private acknowledgement as fallback prose.
  const invalidReceipt = () => {
    if (/"(?:swarmPlan|taskId|expectedPlanSeq|pullAckToken)"\s*:/.test(tail))
      throw new Error('Invalid Whiteboard planning or acknowledgement receipt');
    return fallback;
  };
  if (!block) return invalidReceipt();
  let data;
  try { data = JSON.parse(block[1]); }
  catch { return invalidReceipt(); }
  const body = rawText.slice(0, opening.index).trimEnd();
  if (data?.action === 'no_op') return { body, receipt: { action: 'no_op' } };
  if (data?.action === 'ask_user') {
    const { question, whyAsking, options, sessionTitle, taskId } = data;
    if (taskId !== undefined && (typeof taskId !== 'string' || !taskId.trim())) return invalidReceipt();
    if (typeof question !== 'string' || !question.trim() || typeof whyAsking !== 'string'
        || !Array.isArray(options) || !options.length || !options.every(validOption)
        || (sessionTitle !== undefined && typeof sessionTitle !== 'string')) return invalidReceipt();
    const cleanTitle = sessionTitle?.trim();
    return { body, receipt: { action: 'ask_user', question, whyAsking, options, ...(taskId ? { taskId: taskId.trim() } : {}), ...(cleanTitle ? { sessionTitle: cleanTitle } : {}) } };
  }
  if (data?.action !== 'post' && !(data?.action === undefined && typeof data?.statusTag === 'string')) return invalidReceipt();
  const { reuseBody, kind = 'deliverable', statusTag, mentions, waitFor, replyTo, summary, pullAckToken, swarmPlan: rawSwarmPlan, sessionTitle } = data;
  if (!['note', 'deliverable', 'status'].includes(kind)
      || (statusTag !== undefined && !['done', 'approved', 'blocked', 'changes-requested'].includes(statusTag))
      || (mentions !== undefined && !(Array.isArray(mentions) && mentions.every(m => typeof m === 'string')))
      || (reuseBody !== undefined && typeof reuseBody !== 'boolean')
      || (waitFor !== undefined && !(Array.isArray(waitFor) && waitFor.every(r => typeof r === 'string')))
      || (replyTo !== undefined && !(Number.isSafeInteger(replyTo) && replyTo > 0))
      || (summary != null && typeof summary !== 'string')
      || (sessionTitle !== undefined && typeof sessionTitle !== 'string')
      || (pullAckToken !== undefined && typeof pullAckToken !== 'string')) return invalidReceipt();
  if (data.expectedPlanSeq !== undefined && (!Number.isSafeInteger(data.expectedPlanSeq) || data.expectedPlanSeq < 0)) {
    throw new Error('Invalid expectedPlanSeq');
  }
  const swarmPlan = rawSwarmPlan === undefined ? undefined : parsePlan(rawSwarmPlan);
  if (data.taskId !== undefined && (typeof data.taskId !== 'string' || !data.taskId.trim())) {
    throw new Error('Invalid taskId');
  }
  const cleanTitle = sessionTitle?.trim();
  return {
    body,
    receipt: {
      action: 'post',
      ...(reuseBody ? { reuseBody } : {}),
      kind,
      statusTag,
      mentions,
      waitFor,
      replyTo,
      summary: summary?.trim(),
      pullAckToken,
      ...(swarmPlan ? { swarmPlan } : {}),
      ...(data.expectedPlanSeq !== undefined ? { expectedPlanSeq: data.expectedPlanSeq } : {}),
      ...(data.taskId ? { taskId: data.taskId.trim() } : {}),
      ...(cleanTitle ? { sessionTitle: cleanTitle } : {}),
    },
  };
}
