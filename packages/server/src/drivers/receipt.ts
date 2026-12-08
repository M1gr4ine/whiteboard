import type { BoardAskUserRequest, BoardDecisionOption, BoardPostRequest, SwarmWorkGroup } from '@whiteboard/protocol';

export type AgentReceipt =
  | { action: 'no_op' }
  | ({ action: 'post'; reuseBody?: boolean } & Pick<BoardPostRequest, 'kind' | 'statusTag' | 'mentions' | 'waitFor' | 'replyTo' | 'summary' | 'pullAckToken' | 'swarmPlan' | 'sessionTitle'>)
  | ({ action: 'ask_user' } & Pick<BoardAskUserRequest, 'question' | 'whyAsking' | 'options' | 'sessionTitle'>);

export interface ParsedAgentOutput { body: string; receipt: AgentReceipt }

function validSwarmGroup(value: unknown): value is SwarmWorkGroup {
  if (!value || typeof value !== 'object') return false;
  const g = value as Record<string, unknown>;
  return typeof g.title === 'string' && !!g.title.trim()
    && (g.id === undefined || (typeof g.id === 'string' && !!g.id.trim()))
    && Array.isArray(g.ownerRoleIds) && g.ownerRoleIds.every(r => typeof r === 'string')
    && (g.status === undefined || ['pending', 'in_progress', 'done', 'blocked'].includes(String(g.status)))
    && (g.summary === undefined || typeof g.summary === 'string');
}

function parseSwarmPlan(raw: unknown): BoardPostRequest['swarmPlan'] | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const p = raw as Record<string, unknown>;
  if (typeof p.goal !== 'string' || !p.goal.trim() || !Array.isArray(p.groups) || !p.groups.length) return undefined;
  const validGroups = p.groups.filter(validSwarmGroup).map((g, i) => ({
    id: (g.id?.trim() || `group-${i + 1}`),
    title: g.title.trim(),
    ownerRoleIds: g.ownerRoleIds,
    status: g.status ?? 'pending',
    ...(g.summary?.trim() ? { summary: g.summary.trim() } : {}),
  }));
  if (!validGroups.length) return undefined;
  return { goal: p.goal.trim(), groups: validGroups };
}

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
  if (!block) return fallback;
  let data;
  try { data = JSON.parse(block[1]); }
  catch { return fallback; }
  const body = rawText.slice(0, opening.index).trimEnd();
  if (data?.action === 'no_op') return { body, receipt: { action: 'no_op' } };
  if (data?.action === 'ask_user') {
    const { question, whyAsking, options, sessionTitle } = data;
    if (typeof question !== 'string' || !question.trim() || typeof whyAsking !== 'string'
        || !Array.isArray(options) || !options.length || !options.every(validOption)
        || (sessionTitle !== undefined && typeof sessionTitle !== 'string')) return fallback;
    const cleanTitle = sessionTitle?.trim();
    return { body, receipt: { action: 'ask_user', question, whyAsking, options, ...(cleanTitle ? { sessionTitle: cleanTitle } : {}) } };
  }
  if (data?.action !== 'post' && !(data?.action === undefined && typeof data?.statusTag === 'string')) return fallback;
  const { reuseBody, kind = 'deliverable', statusTag, mentions, waitFor, replyTo, summary, pullAckToken, swarmPlan: rawSwarmPlan, sessionTitle } = data;
  if (!['note', 'deliverable', 'status'].includes(kind)
      || (statusTag !== undefined && !['done', 'approved', 'blocked', 'changes-requested'].includes(statusTag))
      || (mentions !== undefined && !(Array.isArray(mentions) && mentions.every(m => typeof m === 'string')))
      || (reuseBody !== undefined && typeof reuseBody !== 'boolean')
      || (waitFor !== undefined && !(Array.isArray(waitFor) && waitFor.every(r => typeof r === 'string')))
      || (replyTo !== undefined && !(Number.isSafeInteger(replyTo) && replyTo > 0))
      || (summary != null && typeof summary !== 'string')
      || (sessionTitle !== undefined && typeof sessionTitle !== 'string')
      || (pullAckToken !== undefined && typeof pullAckToken !== 'string')) return fallback;
  const swarmPlan = parseSwarmPlan(rawSwarmPlan);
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
      ...(cleanTitle ? { sessionTitle: cleanTitle } : {}),
    },
  };
}
