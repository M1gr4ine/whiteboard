import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { workspaceBoard } from './shared/workspace-board.mjs';
import { boardLines } from './shared/compact-board.mjs';

export default function whiteboard(pi: ExtensionAPI) {
  let generation = 0;
  pi.on('session_shutdown', (_event, ctx) => {
    generation++;
    if (ctx.hasUI) ctx.ui.setWidget('whiteboard', undefined);
  });
  pi.registerCommand('whiteboard', {
    description: '选择并刷新 Whiteboard 看板，/whiteboard close 收起',
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      const ticket = ++generation;
      ctx.ui.setWidget('whiteboard', undefined);
      if (args.trim() === 'close') return;
      try {
        let { ids, board } = await workspaceBoard(ctx.cwd, args.trim());
        if (generation !== ticket) return;
        if (!ids.length) return ctx.ui.notify('当前项目没有 Whiteboard 镜像。', 'info');
        if (!board) {
          const id = await ctx.ui.select('选择 Whiteboard 任务', ids);
          if (!id || generation !== ticket) return;
          board = (await workspaceBoard(ctx.cwd, id)).board;
        }
        if (generation !== ticket) return;
        if (!board) return ctx.ui.notify('任务已移除，请刷新。', 'warning');
        ctx.ui.setWidget('whiteboard', [
          'Whiteboard · ' + board.id + ' · 只读镜像', ...boardLines(board, 3),
          '/whiteboard 刷新或切换 · /whiteboard close 收起',
        ], { placement: 'aboveEditor' });
      } catch {
        if (ticket === generation) ctx.ui.notify('无法读取看板镜像，请检查工作区或在 Whiteboard 中查看。', 'warning');
      }
    },
  });
}
