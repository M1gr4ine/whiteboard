// Pure JavaScript shared by the four host views, including hosts without Node.
// Mirrors are display data. Never interpret Markdown as HTML or terminal escapes.
export const maxMirrorBytes = 8 * 1024 * 1024;

export function boardIds(entries) {
  return entries.flatMap(entry => {
    const match = /^run-(run_[a-zA-Z0-9_-]{1,96})\.md$/.exec(entry.name);
    return match && entry.kind === 'file' && !entry.isLink ? [match[1]] : [];
  }).sort();
}

const line = (value, limit = 110) => {
  const text = String(value ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().replace(/\s+/g, ' ');
  return text.length > limit ? text.slice(0, limit - 1) + '…' : text;
};

const states = { running: '进行中', paused: '暂停', waiting_decision: '等待拍板', completed: '已完成', archived: '已归档',
  pending: '待办', in_progress: '进行中', done: '已交付', blocked: '阻塞', approved: '通过', 'changes-requested': '请求修改' };

export function compactBoard(id, markdown) {
  const [first, mode, ...sections] = markdown.replace(/\r\n/g, '\n').split(/\n\n(?=# |## |Mode: |Stage: |Team: )/);
  const suffix = ' (' + id + ')';
  if (!first.startsWith('# ') || !first.endsWith(suffix) || !/^(Mode|Stage): /.test(mode ?? '')) {
    throw new Error('看板镜像与所选任务不符，请重新同步。');
  }
  const state = line(mode.split(' · ').at(-1));
  const board = { id, title: line(first.slice(2, -suffix.length)), status: Object.hasOwn(states, state) ? states[state] : state,
    tasks: [], decisions: [], posts: [] };
  for (const section of sections) {
    if (section.startsWith('## Swarm 当前任务组')) {
      for (const row of section.split('\n')) {
        if (!row.startsWith('- {')) continue;
        try {
          const group = JSON.parse(row.slice(2));
          if (typeof group.title !== 'string' || group.mergedInto) continue;
          board.tasks.push(line((states[group.status] || '任务') + ' · ' + group.title +
            (Array.isArray(group.ownerRoleIds) ? ' ' + group.ownerRoleIds.map(role => '@' + role).join(' ') : '')));
        } catch { /* The view also works with earlier mirrors without a structured plan. */ }
      }
      continue;
    }
    const decision = /^## 活跃拍板卡 #(\d+)\n([^\n]+)/.exec(section);
    if (decision) board.decisions.push(line('待拍板 #' + decision[1] + ' ' + decision[2]));
    const post = /^## #(\d+) · (@[\w-]+) · [\w-]+(?: \[([\w-]+)\])?\n/.exec(section);
    if (!post) continue;
    // renderBoardPost puts routing tokens on a separate line before the message.
    // Strip that line once, keeping mentions in the text and mention-only posts.
    const body = section.slice(post[0].length).split('\nAttachments:')[0]
      .replace(/^taskId: .*\n/, '')
      .replace(/^(?:at-all|@[\w-]+)(?: (?:at-all|@[\w-]+))*\n(?=[\s\S]*\S)/, '');
    board.posts.push(line('#' + post[1] + ' ' + post[2] + (post[3] ? ' · ' + (states[post[3]] || post[3]) : '') + ' ' + body));
  }
  board.posts.reverse();
  return board;
}

export function boardLines(board, count = 4) {
  return [board.title + ' · ' + board.status, ...board.decisions.slice(0, 2), ...board.tasks.slice(0, count),
    ...board.posts.slice(0, count)];
}
