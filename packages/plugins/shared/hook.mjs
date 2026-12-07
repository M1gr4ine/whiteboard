import { agentRequest, discoverInstance } from './bridge-client.mjs';
import { loadBinding, recordHook } from './session-store.mjs';

export async function evaluateHook(host, event, payload) {
  const session = await recordHook(host, payload);
  if (!session) return {};
  const binding = await loadBinding(session);
  if (!binding) return {}; // No network call or server startup for unrelated sessions.
  const instance = await discoverInstance();
  if (!instance) return {};
  const identity = { client: host, externalSessionId: session.sessionId, runId: binding.runId };
  await agentRequest(instance, 'state', {
    ...identity, workspaceCwd: session.workspaceCwd, model: session.model, modelSource: session.modelSource,
    sessionState: event === 'Stop' || event === 'SessionStart' ? 'idle' : 'working',
  });
  if (event === 'SessionStart') return {};
  const pending = await agentRequest(instance, 'pending', identity);
  if (!pending.attached || !pending.unreadCount || !['running', 'waiting_decision'].includes(pending.runStatus)) return {};
  const items = pending.unreadSummaries.slice(0, 4).map(item =>
    typeof item === 'string' ? item : `#${item.seq} ${item.summary ?? ''}`);
  const summary = `Whiteboard 有 ${pending.unreadCount} 条未读，请调用 whiteboard_read 核对。\n${items.join('\n').slice(0, 640)}`;
  if (event === 'Stop') {
    if (payload.stop_hook_active || payload.continuationActive) return {};
    if (host === 'antigravity' && payload.terminationReason && payload.terminationReason !== 'NO_TOOL_CALL') return {};
    return { decision: host === 'codex' ? 'block' : 'continue', reason: summary };
  }
  return host === 'codex'
    ? { hookSpecificOutput: { hookEventName: event, additionalContext: summary } }
    : { injectSteps: [{ systemMessage: { systemMessage: summary } }] };
}

export async function runHook(host, event) {
  let input = '';
  for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
  const payload = JSON.parse(input);
  const result = await evaluateHook(host, event ?? payload.hook_event_name, payload);
  process.stdout.write(JSON.stringify(result) + '\n');
}
