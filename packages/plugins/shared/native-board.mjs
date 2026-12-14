import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { agentRequest, discoverInstance, ensureInstance } from './bridge-client.mjs';
import { loadBinding, saveBinding } from './session-store.mjs';

// Only a native user-input handler may attach. The model tool has no identity or start arguments.
export async function connectBoard(session, requirement, callId) {
  const { host: client, sessionId: externalSessionId, workspaceCwd, model } = session;
  if (!externalSessionId || !path.isAbsolute(workspaceCwd)) throw new Error('宿主没有提供当前会话或项目目录。');
  const identity = { client, externalSessionId, workspaceCwd };
  const binding = await loadBinding(session);
  if (!requirement && !binding) return null;
  const instance = await ensureInstance();
  let runId = binding?.runId;
  const existing = binding ? await agentRequest(instance, 'pending', { ...identity, runId }) : null;
  let instruction;
  if (requirement) {
    const reuse = existing?.attached && !['completed', 'archived'].includes(existing.runStatus);
    const result = await agentRequest(instance, 'attach', {
      ...identity, requirement, callId: callId ?? randomUUID(), model, modelSource: model ? 'host_hook' : 'host_unreported',
      ...(reuse ? { runId } : {}),
    });
    runId = result.run.runId;
    await saveBinding(session, runId);
    instruction = 'Whiteboard 当前任务 ' + runId + '，你是本会话主导人。团队：' + result.team.join(' ') +
      '。先调用 whiteboard 的 read，再用 post 指定 mentions 派工，负责协调和验收。' +
      '等待成员时结束本轮，回报会通知你，不要轮询。需求：\n' + requirement;
  } else if (!existing.attached) throw new Error('原任务已移除或不属于当前会话。');
  const url = new URL('http://127.0.0.1:' + instance.port + '/');
  url.search = new URLSearchParams({ mode: 'embed', transport: 'http', bound: '1', runId }).toString();
  return { runId, url: url.href, instruction };
}

export async function openBoardWindow(url) {
  const [command, ...args] = process.platform === 'win32'
    ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', url];
  try {
    await promisify(execFile)(command, args, { windowsHide: true, timeout: 8000 });
  } catch {
    return '浏览器未能自动打开，点击查看：' + url;
  }
}

export async function boardTool(session, args) {
  const { action, params = '{}' } = args;
  const binding = await loadBinding(session);
  if (!binding) throw new Error('当前对话还未绑定任务。请在对话中输入 @whiteboard 和需求。');
  const instance = await discoverInstance();
  if (!instance) throw new Error('Whiteboard 服务未运行。');
  const input = JSON.parse(params);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('params 必须是 JSON 对象。');
  if (action === 'read' && !input.seqs && !input.includeAll) input.relevantOnly = true;
  const result = await agentRequest(instance, 'rpc', {
    client: session.host, externalSessionId: session.sessionId, workspaceCwd: session.workspaceCwd,
    runId: binding.runId, method: action, params: input,
  });
  return JSON.stringify(result);
}

// The mention and the newly mounted panel can open the same run in succession.
export function createBoardWatches() {
  const active = new Map();
  return {
    start(session, runId, notify, reportError) {
      const id = session.sessionId;
      const current = active.get(id);
      if (current?.runId === runId) return;
      current?.controller.abort();
      const controller = new AbortController();
      active.set(id, { runId, controller });
      void watchBoard(session, runId, controller.signal, notify)
        .catch(error => { if (!controller.signal.aborted) reportError(error.message); })
        .finally(() => { if (active.get(id)?.controller === controller) active.delete(id); });
    },
    stop(id) {
      active.get(id)?.controller.abort();
      active.delete(id);
    },
    close() {
      for (const { controller } of active.values()) controller.abort();
      active.clear();
    },
  };
}

// Subscribe only while a bound conversation is open. The server owns waitFor, TTL and routing.
export async function watchBoard(session, runId, signal, notify) {
  const instance = await discoverInstance();
  if (!instance) throw new Error('Whiteboard 服务未运行。');
  const response = await fetch('http://127.0.0.1:' + instance.port + '/events', { redirect: 'error', signal });
  if (!response.ok) throw new Error('Whiteboard 订阅失败：' + response.status);
  const stream = Readable.fromWeb(response.body);
  const lines = createInterface({ input: stream });
  let lastSeq = 0;
  try {
    for await (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const event = JSON.parse(line.slice(6));
      if (event.runId === runId && event.type === 'RunDeleted') return;
      if (event.type && (event.type !== 'MemberUpdated' || event.runId !== runId ||
        !(event.member.awaitingExternalSeq > lastSeq))) continue;
      const pending = await agentRequest(instance, 'pending', {
        client: session.host, externalSessionId: session.sessionId, workspaceCwd: session.workspaceCwd, runId,
      });
      if (!pending.attached || (await loadBinding(session))?.runId !== runId) return;
      if (signal.aborted || !pending.unreadCount || !(pending.awaitingExternalSeq > lastSeq) ||
          !['running', 'waiting_decision'].includes(pending.runStatus)) continue;
      lastSeq = pending.awaitingExternalSeq;
      await notify('Whiteboard ' + runId + ' 有成员回报 #' + lastSeq + '，请用 whiteboard 的 read 核对并继续协调。');
    }
    if (!signal.aborted) throw new Error('Whiteboard 连接已关闭，请重新打开看板。');
  } finally {
    lines.close();
    stream.destroy();
  }
}
