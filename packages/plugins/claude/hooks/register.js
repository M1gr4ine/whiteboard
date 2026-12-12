import { boardIds, compactBoard, maxMirrorBytes } from '../shared/compact-board.mjs';

const pane = 'whiteboard';
let ids = [], board, message = '', page = 0, generation = 0;

async function refresh($, id) {
  const ticket = ++generation;
  let next, choices = [], note = '';
  try {
    const root = (await $.fs.list('.')).find(e => e.name === '.whiteboard');
    if (root?.isLink) throw new Error('镜像目录不能是链接。');
    const entries = root ? await $.fs.list('.whiteboard') : [];
    choices = boardIds(entries);
    if (!id && choices.length === 1) id = choices[0];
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
    await $.command.register({ name: pane, description: '查看当前项目的 Whiteboard 协作看板' });
    return next(e);
  });
  on('command.run', { command: pane }, async $ => {
    await refresh($);
    await $.ui.open({ id: pane, title: 'Whiteboard', focus: true, closeOnEscape: true });
    return {};
  });
  on('ui.render', { component: 'Pane' }, async ($, e, next) => {
    if (e.requestId !== pane) return next(e);
    const { Box, Text, Button } = $.ui.resolve(e);
    const text = value => Text({ children: [value] });
    const button = (key, label, action) => Button({ key, label, onPress: async () => {
      await action();
      await $.ui.invalidate('ui.render');
    } });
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
    children.push(text('只读镜像 · 发帖和拍板请回到 Whiteboard'));
    return Box({ flexDirection: 'column', children });
  });
}
