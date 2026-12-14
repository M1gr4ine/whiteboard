import { boardIds, compactBoard, maxMirrorBytes } from '../shared/compact-board.mjs';
import { toolDescription, toolInput } from '../shared/native-tool.mjs';

const pane = 'whiteboard';
let ids = [], board, message = '', page = 0, generation = 0;
const node = /* @whiteboard/node */ "node";
let watcher, live, toolName;

async function invoke($, mode, input) {
  const argv = [node, $.plugin.root + '/board.mjs', mode, await $.session.id()];
  const result = await $.process.run(argv, { stdin: input, timeoutMs: 50000 });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim());
  return result.stdout;
}

async function subscribe($, stream) {
  let pending = '';
  for await (const chunk of stream) {
    if (watcher !== stream) return;
    if (chunk.stream === 'stderr') throw new Error(chunk.text);
    const lines = (pending + chunk.text).split('\n');
    pending = lines.pop();
    for (const text of lines) await $.prompt.submit({ text, wait: false });
  }
}

async function open($, requirement) {
  const previous = live?.runId;
  live = JSON.parse(await invoke($, 'open', requirement));
  if (!live) {
    await refresh($);
  } else if (!watcher || previous !== live.runId) {
    await watcher?.return();
    const stream = $.process.spawn({ argv: [node, $.plugin.root + '/board.mjs', 'watch', await $.session.id(), live.runId] });
    watcher = stream;
    void subscribe($, stream)
      .catch(error => $.ui.log('Whiteboard：' + error.message))
      .finally(() => { if (watcher === stream) watcher = undefined; });
  }
  await $.ui.open({ id: pane, title: 'Whiteboard', ...(!live && { focus: true }), closeOnEscape: true });
  return live?.instruction;
}

async function refresh($, id) {
  const ticket = ++generation;
  let next, choices = [], note = '';
  try {
    const root = (await $.fs.list('.')).find(e => e.name === '.whiteboard');
    if (root?.isLink) throw new Error('镜像目录不能是链接。');
    const entries = root ? await $.fs.list('.whiteboard') : [];
    choices = boardIds(entries);
    if (id && choices.includes(id)) {
      const file = 'run-' + id + '.md';
      if (entries.find(e => e.name === file).size > maxMirrorBytes) throw new Error('镜像过大，请在 Whiteboard 中查看。');
      next = compactBoard(id, await $.fs.read('.whiteboard/' + file));
    } else {
      note = choices.length ? '选择当前项目的任务' : '当前项目没有看板镜像，请先在 Whiteboard 新建任务。';
    }
  } catch {
    note = '无法读取当前项目的镜像，请检查权限或重新同步。';
  }
  if (ticket !== generation) return;
  ids = choices;
  board = next;
  message = note;
  page = 0;
}

export function register(on) {
  on('session.start', async ($, e, next) => {
    generation++;
    ids = [];
    board = undefined;
    message = '';
    live = undefined;
    await $.command.register({ name: pane, description: '输入需求启动协作，留空打开本会话看板' });
    const registered = await $.tool.register({ name: 'whiteboard', description: toolDescription, inputSchema: toolInput });
    toolName = registered.tool;
    return next(e);
  });
  on('tool.run', async ($, e, next) => {
    if (e.tool !== toolName) return next(e);
    if (e.agentId) return { deny: '仅当前主会话可使用 Whiteboard 主导人工具。' };
    return { result: await invoke($, 'tool', JSON.stringify({ action: e.action, params: e.params })) };
  });
  on('command.run', { command: pane }, async ($, e) => {
    if (e.origin.kind !== 'composer') return { text: '请在主对话输入 /whiteboard。' };
    const instruction = await open($, e.args.trim());
    if (instruction) await $.prompt.submit({ text: instruction, wait: false });
    return {};
  });
  on('prompt.submit', async ($, e, next) => {
    if (e.command || e.isMeta || e.origin.kind !== 'composer' || !/^@whiteboard(?:\s|$)/i.test(e.text.trim())) return next(e);
    const instruction = await open($, e.text.trim().slice(11).trim());
    return instruction ? next({ ...e, context: [...(e.context || []), instruction] }) : { drop: '已打开 Whiteboard' };
  });
  on('session.end', async ($, e, next) => {
    await watcher?.return();
    watcher = undefined;
    return next(e);
  });
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== pane) return next(e);
    const { Box, Text, Button } = $.ui.resolve(e);
    const text = value => Text({ children: [value] });
    const button = (key, label, action) => Button({ key, label, onPress: async () => {
      await action();
      await $.ui.invalidate('ui.render');
    } });
    if (live) return Box({ flexDirection: 'column', children: [
      text('当前会话 · 主导人'), text(live.runId), text(live.warning || live.url),
      button('open', '打开实时看板', () => open($, '')),
    ] });
    const rows = [button('refresh', '刷新', () => refresh($, board?.id))];
    if (board && ids.length > 1) rows.push(button('switch', '切换任务', () => refresh($)));
    const children = [Box({ flexDirection: 'row', columnGap: 1, children: rows })];
    if (board) {
      children.push(text(board.title + ' · ' + board.status), text(board.id));
      const lines = [...board.decisions, ...board.tasks, ...board.posts];
      const size = 8;
      children.push(...lines.slice(page * size, page * size + size).map(text));
      if (page) children.push(button('previous', '上一页', () => { page--; }));
      if ((page + 1) * size < lines.length) children.push(button('next', '下一页', () => { page++; }));
    } else {
      children.push(text(message), ...ids.map(id => button(id, id, () => refresh($, id))));
    }
    children.push(text('输入 @whiteboard 和需求，启动本会话的实时看板。'));
    return Box({ flexDirection: 'column', children });
  });
}
