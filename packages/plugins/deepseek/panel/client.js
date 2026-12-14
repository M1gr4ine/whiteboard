// DSH's client loader consumes a single factory. The installer includes the pure mirror reader here.
window.__ModuleLoader__.load({
  id: 'whiteboard-dsh',
  factory(require) {
    /* @whiteboard/compact-board */
    const { createElement: h, useEffect, useState } = require('react');
    const id = 'whiteboard-dsh';
    const localPath = path => {
      const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
      return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
    };

    async function loadBoard(files, sessionId, cwd, selected, signal) {
      const listing = await files.list(sessionId, '.whiteboard', signal);
      if (!listing.ok) {
        if (listing.error?.code === 'workspace-file/not-found') return { ids: [] };
        throw new Error('无法列出当前工作区的看板。');
      }
      const ids = boardIds(listing.value.entries.map(e => ({ name: e.name, kind: e.type })));
      if (!selected || !ids.includes(selected)) return { ids };
      const path = '.whiteboard/run-' + selected + '.md';
      const expected = localPath(cwd.replace(/[\\/]+$/, '') + '/' + path);
      const metadata = await files.stat(sessionId, path, signal);
      if (!metadata.ok || localPath(metadata.value.absolutePath) !== expected || metadata.value.bytes > maxMirrorBytes) {
        throw new Error('请在 Whiteboard 内查看此镜像。');
      }
      const pages = [];
      let offset = 1, size = 0;
      while (!signal.aborted) {
        const response = await files.read(sessionId, path, { offset }, signal);
        if (!response.ok) throw new Error('读取失败，请检查会话权限。');
        const page = response.value;
        size += page.text.length + 1;
        if (page.version !== metadata.value.version || localPath(page.absolutePath) !== expected ||
            size > maxMirrorBytes + 1 || (!page.eof && !page.lines)) throw new Error('镜像已变化，请刷新。');
        pages.push(page.text);
        if (page.eof) break;
        offset += page.lines;
      }
      signal.throwIfAborted();
      return { ids, board: compactBoard(selected, pages.join('\n')) };
    }

    async function liveUrl(sessionId, requirement, signal) {
      const response = await fetch('/whiteboard/session?sessionId=' + encodeURIComponent(sessionId), {
        method: 'POST', headers: { 'X-Whiteboard-Panel': '1', 'X-Whiteboard-Call': crypto.randomUUID() },
        body: requirement, signal,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      return data.url;
    }

    function Panel({ sessionId, useSessions, useTabInfo, readBoard, launches }) {
      const { tab } = useTabInfo();
      const cwd = useSessions(s => s.projectionsBySession[sessionId]?.values?.workingDirectory ??
        s.byId[sessionId]?.projectionValues?.workingDirectory ?? s.byId[sessionId]?.cwd);
      const [request, select] = useState({});
      const [result, show] = useState({});
      const scope = sessionId + '\n' + cwd;
      useEffect(() => {
        const opened = event => {
          if (event.detail.sessionId === sessionId) show({ scope, url: event.detail.url });
        };
        launches.addEventListener('open', opened);
        return () => launches.removeEventListener('open', opened);
      }, [scope]);
      useEffect(() => {
        if (!tab.visible) return;
        const controller = new AbortController();
        const selected = request.scope === scope ? request.id : undefined;
        show({ scope });
        async function load() {
          const url = await liveUrl(sessionId, '', controller.signal);
          if (url) return { url };
          return cwd ? readBoard(cwd, selected, controller.signal) : {};
        }
        load().then(
          data => { if (!controller.signal.aborted) show({ ...data, scope }); },
          error => { if (!controller.signal.aborted) show({ scope, error: error.message }); },
        );
        return () => controller.abort();
      }, [scope, request, tab.visible]);
      const { board, ids, error, url } = result.scope === scope ? result : {};
      if (url) return h('iframe', {
        title: 'Whiteboard 协作看板', src: url, referrerPolicy: 'no-referrer',
        style: { display: 'block', width: '100%', height: '100%', border: 0 },
      });
      const button = (label, id) => h('button', { key: label, type: 'button', onClick: () => select({ scope, id }),
        style: { color: 'inherit', background: 'transparent', padding: '5px 9px', border: '1px solid currentColor',
          borderRadius: '8px', cursor: 'pointer' } }, label);
      const section = (title, lines) => lines.length ? h('section', { key: title },
        h('strong', null, title),
        ...lines.map((text, i) => h('p', { key: i, style: { margin: '7px 0' } }, text))) : null;
      return h('div', { style: { height: '100%', overflow: 'auto', padding: '12px 16px',
        lineHeight: 1.55, overflowWrap: 'anywhere', boxSizing: 'border-box' } },
        h('div', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
          h('strong', { style: { flex: 1 } }, 'Whiteboard'), button('刷新', board?.id),
          board && ids.length > 1 ? button('切换任务') : null),
        board ? h('div', null, h('h3', null, board.title), h('p', null, board.status + ' · ' + board.id),
          section('需要拍板', board.decisions), section('任务进展', board.tasks), section('近期帖子', board.posts.slice(0, 24))) :
          h('p', null, error || (!cwd ? '请先选择项目。' : !ids ? '读取中…' : ids.length ? '选择当前项目的任务' : '当前项目没有看板镜像。')),
        !board && ids?.map(runId => h('div', { key: runId, style: { margin: '8px 0' } }, button(runId, runId))),
        h('small', null, '输入 /whiteboard 和需求，启动本会话的实时看板。'));
    }

    function apply(ctx) {
      const launches = new EventTarget();
      const entry = {
        candidates: async (_session, req) => req.position === 'leading' && 'whiteboard'.startsWith(req.query.toLowerCase())
          ? [{ name: 'whiteboard', description: '输入需求，启动白板协作' }] : [],
        onPick: () => ({ text: '/whiteboard ' }),
      };
      // DSH only adjudicates slash commands on submit. Both pickers insert the native command.
      ctx.effect(() => ctx.inputTriggers.registerSource({
        ...entry, trigger: '@', name: 'whiteboard-mention',
      }), 'whiteboard.mention');
      ctx.effect(() => ctx.inputTriggers.registerSource({
        ...entry, trigger: '/', name: 'whiteboard',
        async matchEnter({ sessionId }, line, signal) {
          if (!/^\/whiteboard(?:\s|$)/i.test(line)) return;
          const requirement = line.slice(11).trim();
          const url = await liveUrl(sessionId, requirement, signal);
          signal.throwIfAborted();
          ctx.sidebarRight.openTabIn(sessionId, 'whiteboard');
          launches.dispatchEvent(new CustomEvent('open', { detail: { sessionId, url } }));
          if (!requirement) return 'handled';
        },
      }), 'whiteboard.command');
      ctx.effect(() => ctx.sidebarRightTabs.register({
        id, kind: 'whiteboard', title: () => 'Whiteboard', priority: 'extension',
        guide: [{ id: 'board', order: 35, title: () => 'Whiteboard', description: () => '查看协作任务和待拍板事项' }],
      }), 'whiteboard.tab');
      ctx.effect(() => ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({
        name: 'sidebar.right.pane.tab', key: id,
        inject: sessionId => ({
          launches, readBoard: (cwd, selected, signal) => loadBoard(ctx.remote.workspaceFiles, sessionId, cwd, selected, signal),
        }),
      }, Panel)), 'whiteboard.body');
    }
    return { inject: ['slots', 'inputTriggers', 'sidebarRight', 'sidebarRightTabs', 'remote', 'remote.workspaceFiles'], apply };
  },
  meta: () => ({}),
});
