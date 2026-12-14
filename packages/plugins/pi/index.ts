import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { boardTool, connectBoard, createBoardWatches, openBoardWindow } from './shared/native-board.mjs';
import { toolDescription } from './shared/native-tool.mjs';
import { workspaceBoard } from './shared/workspace-board.mjs';
import { boardLines } from './shared/compact-board.mjs';

export default function whiteboard(pi: ExtensionAPI) {
  let generation = 0;
  const watches = createBoardWatches();
  const session = (ctx: ExtensionContext) => ({
    host: 'pi', sessionId: ctx.sessionManager.getSessionId(), workspaceCwd: ctx.cwd, model: ctx.model?.id,
  });
  async function open(ctx: ExtensionContext, requirement: string) {
    const ticket = ++generation;
    const owner = session(ctx);
    const board = await connectBoard(owner, requirement);
    if (!board || ticket !== generation) return;
    watches.start(owner, board.runId,
      (text: string) => pi.sendUserMessage(text, { deliverAs: 'followUp' }),
      (message: string) => ctx.ui.notify(message, 'error'));
    ctx.ui.setWidget('whiteboard', ['Whiteboard · 主导人 · ' + board.runId, board.url], { placement: 'aboveEditor' });
    const warning = await openBoardWindow(board.url);
    if (warning) ctx.ui.notify(warning, 'warning');
    return board;
  }
  pi.registerTool({
    name: 'whiteboard', label: 'Whiteboard', description: toolDescription,
    parameters: Type.Object({ action: Type.String(), params: Type.Optional(Type.String()) }),
    async execute(_id, input, _signal, _update, ctx) {
      return { content: [{ type: 'text', text: await boardTool(session(ctx), input) }], details: {} };
    },
  });
  pi.on('input', async (event, ctx) => {
    if (event.source !== 'interactive' || !/^@whiteboard(?:\s|$)/i.test(event.text.trim())) return;
    try {
      const board = await open(ctx, event.text.trim().slice(11).trim());
      if (board?.instruction) return { action: 'transform', text: board.instruction, images: event.images };
      if (!board) ctx.ui.notify('输入 @whiteboard 和需求开始协作。', 'info');
    } catch (error) {
      ctx.ui.notify(String(error), 'error');
    }
    return { action: 'handled' };
  });
  pi.on('session_shutdown', (_event, ctx) => {
    generation++;
    watches.close();
    if (ctx.hasUI) ctx.ui.setWidget('whiteboard', undefined);
  });
  pi.registerCommand('whiteboard', {
    description: '输入需求启动协作，留空打开本会话看板，/whiteboard close 收起',
    handler: async (args, ctx) => {
      if (!ctx.hasUI) return;
      ctx.ui.setWidget('whiteboard', undefined);
      if (args.trim() === 'close') { generation++; return; }
      try {
        if (!/^run_[a-zA-Z0-9_-]+$/.test(args.trim())) {
          const live = await open(ctx, args.trim());
          if (live?.instruction) pi.sendUserMessage(live.instruction);
          if (live) return;
        }
        const ticket = ++generation;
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
      } catch (error) {
        ctx.ui.notify(String(error), 'warning');
      }
    },
  });
}
