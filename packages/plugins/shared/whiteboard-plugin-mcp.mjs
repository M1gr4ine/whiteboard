import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { agentRequest, bridgeRequest, discoverInstance, ensureInstance } from './bridge-client.mjs';
import { loadBinding, loadSession, saveBinding } from './session-store.mjs';

const client = process.argv[2];
if (!['antigravity', 'codex'].includes(client)) throw new Error('Specify antigravity or codex as the host.');
const uri = 'ui://whiteboard/board.html';
const resourceMeta = {
  ui: { csp: { resourceDomains: [], connectDomains: [] } },
  'openai/ui': { preferredDisplayMode: 'fullscreen', availableDisplayModes: ['fullscreen', 'inline'], sidePanelTitle: 'Whiteboard' },
};
const resource = { uri, name: 'Whiteboard', mimeType: 'text/html;profile=mcp-app', _meta: resourceMeta };
const panelMeta = {
  ui: { resourceUri: uri }, 'openai/ui': { entrypoints: [{ type: 'thread' }] },
  'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane' }] },
};
const uiActions = ['bootstrap', 'changes', 'answerCard', 'postNote', 'pauseRun', 'recoverRun', 'retryMember', 'attachment'];
const str = { type: 'string' }, num = { type: 'integer' }, bool = { type: 'boolean' }, obj = { type: 'object' };
const array = items => ({ type: 'array', items });
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
function tool(name, description, inputSchema, meta) {
  return { name: 'whiteboard_' + name, description, inputSchema, ...(meta && { _meta: meta }) };
}
const tools = [
  tool('start_swarm', '显式启动或复用当前会话的 Swarm，由调用界面的主模型负责。', schema({ requirement: str, title: str, forceNew: bool, callId: str }, ['requirement']), panelMeta),
  tool('open_board', '打开当前会话已绑定的看板。不创建任务，不标记已读。', schema({}), panelMeta),
  tool('read', '拉取未读或指定帖号；仅此模型通道推进成员游标。', schema({ since: num, seqs: array(num), limit: num })),
  tool('post', '以当前成员身份发帖；完成前处理未读，使用 pullAckToken 确认。', schema({
    text: str, summary: str, kind: str, statusTag: str, mentions: array(str), replyTo: num, supersedes: num,
    ttlMs: num, expireAfterCurrentStage: bool, expectedStageEpoch: num, pullAckToken: str,
    swarmPlan: obj, sessionTitle: str, attachments: array(obj), callId: str,
  }, ['text'])),
  tool('ask_user', '向用户发出决策卡。每个选项包含 id、label。', schema({
    question: str, whyAsking: str, options: array(schema({ id: str, label: str, description: str, recommended: bool }, ['id', 'label'])),
    category: str, multiSelect: bool, freeformAllowed: bool, targetRoleIds: array(str), sessionTitle: str, callId: str,
  }, ['question', 'whyAsking', 'options'])),
  tool('edit', '编辑尚未被目标成员拉取的帖子。', schema({ seq: num, text: str, summary: str, callId: str }, ['seq', 'text'])),
  tool('retract', '撤回尚未被目标成员拉取的帖子。', schema({ seq: num, callId: str }, ['seq'])),
  tool('status', '查看当前任务与成员状态。', schema({})),
  tool('ui_request', '仅供当前面板转发用户操作。', schema({
    token: { type: 'string', pattern: '^[a-f0-9]{64}$' }, action: { enum: uiActions, type: 'string' }, payload: obj,
  }, ['token', 'action']), { ui: { resourceUri: uri, visibility: ['app'] } }),
];
const panels = new Map();
const content = text => ({ content: [{ type: 'text', text }] });
const uiResult = (status, body) => ({ content: [], structuredContent: { status, body } });
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

async function callTool({ name, arguments: args = {}, _meta }) {
  const definition = tools.find(t => t.name === name);
  if (!definition || !isObject(args) || Object.keys(args).some(k => !Object.hasOwn(definition.inputSchema.properties, k))) {
    throw new Error('未知的白板工具或参数。');
  }
  const sessionId = client === 'codex' ? _meta?.threadId : _meta?.conversationId;
  if (name === 'whiteboard_ui_request') {
    const panel = panels.get(args.token);
    if (!panel || panel.sessionId !== sessionId) return uiResult(403, { error: '面板凭证无效或不属于当前会话。' });
    if (!uiActions.includes(args.action) || (args.payload !== undefined && !isObject(args.payload)) ||
        (args.payload?.runId != null && args.payload.runId !== panel.runId)) {
      return uiResult(400, { error: '无效的面板操作或任务。' });
    }
    const instance = await discoverInstance();
    if (!instance) return uiResult(503, { error: 'Whiteboard 服务未就绪。' });
    const payload = args.action === 'changes' ? args.payload : { ...args.payload, runId: panel.runId };
    const { status, body } = await bridgeRequest(instance, 'ui/rpc', { runId: panel.runId, action: args.action, payload });
    return uiResult(status, body);
  }
  if (typeof sessionId !== 'string' || !sessionId) throw new Error('宿主未提供当前主会话身份，不能代选最近会话。');
  const session = await loadSession(client, sessionId);
  if (!session) throw new Error('未收到当前会话的 Whiteboard Hook。请确认插件已加载、Hook 已受信任，再从该会话调用。');
  const identity = { client, externalSessionId: sessionId };
  let binding = await loadBinding(session);
  let message;
  // Hosts also invoke entrypoints from their panel menu with {}. That is never a start request.
  if (name === 'whiteboard_start_swarm' && args.requirement?.trim()) {
    const result = await agentRequest(await ensureInstance(), 'attach', {
      ...args, ...identity, workspaceCwd: session.workspaceCwd, model: session.model, modelSource: session.modelSource,
    });
    binding = { runId: result.run.runId };
    await saveBinding(session, binding.runId);
    message = `${result.created ? '已启动' : '已连接'} Swarm ${binding.runId}。只读镜像：${result.mirrorPath}`;
  } else {
    if (!binding) throw new Error('当前会话尚未绑定白板。需要协作时用 whiteboard_start_swarm 明确启动。');
    const instance = await discoverInstance();
    if (!instance) throw new Error('Whiteboard 服务未就绪。');
    if (name !== 'whiteboard_open_board' && name !== 'whiteboard_start_swarm') {
      const method = name === 'whiteboard_ask_user' ? 'askUser' : name.slice('whiteboard_'.length);
      const result = await agentRequest(instance, 'rpc', { ...identity, runId: binding.runId, method, params: args });
      return content(JSON.stringify(result));
    }
    const pending = await agentRequest(instance, 'pending', { ...identity, runId: binding.runId });
    if (!pending.attached || pending.runId !== binding.runId) throw new Error('原任务不再绑定当前会话。');
    message = `看板 ${binding.runId}：${pending.unreadCount} 条未读。只读镜像：${path.join(session.workspaceCwd, '.whiteboard', 'run-' + binding.runId + '.md')}`;
  }
  const token = randomBytes(32).toString('hex');
  const panel = { token, runId: binding.runId, client, sessionId, workspaceCwd: session.workspaceCwd };
  if (panels.size >= 128) panels.delete(panels.keys().next().value);
  panels.set(token, panel);
  return { ...content(message), _meta: { whiteboardPanel: panel } };
}

async function handle(message) {
  const { method, params = {} } = message;
  switch (method) {
    case 'initialize': {
      const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
      return { result: { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        serverInfo: { name: 'whiteboard', version: '0.1.1' }, capabilities: { tools: {}, resources: {} } } };
    }
    case 'ping': return { result: {} };
    case 'tools/list': return { result: { tools } };
    case 'resources/list': return { result: { resources: [resource] } };
    case 'resources/templates/list': return { result: { resourceTemplates: [] } };
    case 'resources/read': {
      if (params.uri !== uri) return { error: { code: -32602, message: '未知的看板资源。' } };
      const candidates = process.env.WHITEBOARD_EMBED_HTML_PATH ? [process.env.WHITEBOARD_EMBED_HTML_PATH]
        : ['./whiteboard-embed.html', '../whiteboard-embed.html'].map(file => new URL(file, import.meta.url));
      let html = '<!doctype html><html lang="zh"><meta charset="utf-8"><title>Whiteboard</title><p>尚未构建嵌入式看板。可使用白板工具或查看当前工作区的只读镜像。</p></html>';
      for (const file of candidates) {
        try { html = await readFile(file, 'utf8'); break; }
        catch (err) { if (err.code !== 'ENOENT') throw err; }
      }
      return { result: { contents: [{ uri, mimeType: resource.mimeType, _meta: resourceMeta, text: html }] } };
    }
    case 'tools/call':
      try { return { result: await callTool(params) }; }
      catch (err) { return { result: { ...content(err.message), isError: true } }; }
    default: return { error: { code: -32601, message: '未知的 MCP 方法。' } };
  }
}

// MCP stdio uses UTF-8 JSON lines. Discard oversized frames through their newline, then resume.
async function* frames(input) {
  let parts = [], size = 0;
  for await (const chunk of input) {
    let start = 0;
    while (start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end < 0 ? chunk.length : end);
      size += part.length;
      if (size <= 4 * 1024 * 1024) parts.push(part);
      else parts = null;
      if (end < 0) break;
      if (size) yield parts && Buffer.concat(parts, size);
      parts = []; size = 0; start = end + 1;
    }
  }
}

for await (const frame of frames(process.stdin)) {
  let id = null, reply;
  try {
    const message = frame && JSON.parse(frame.toString('utf8'));
    if (!frame) throw new SyntaxError('请求过大。');
    if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (message.id !== undefined && typeof message.id !== 'string' && !Number.isSafeInteger(message.id)) ||
        (message.params !== undefined && !isObject(message.params))) {
      reply = { error: { code: -32600, message: '无效的 JSON-RPC 请求。' } };
    } else {
      if (message.id === undefined) continue;
      id = message.id;
      reply = await handle(message);
    }
  } catch (err) { reply = { error: { code: err instanceof SyntaxError ? -32700 : -32603, message: err.message } }; }
  if (!process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...reply }) + '\n')) await once(process.stdout, 'drain');
}
