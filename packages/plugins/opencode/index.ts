import { Plugin } from '@opencode/plugin';
import { boardTool, connectBoard, createBoardWatches, openBoardWindow } from './shared/native-board.mjs';
import { toolDescription, toolInput } from './shared/native-tool.mjs';

export default Plugin.define({
  id: 'whiteboard',
  async setup(ctx) {
    const watches = createBoardWatches();
    const owner = (sessionId: string) => ({ host: 'opencode', sessionId, workspaceCwd: ctx.location.directory });
    const tools = await ctx.tool.transform(editor => editor.add({
      name: 'whiteboard', description: toolDescription, input: toolInput,
      async execute(input, call) {
        return { content: await boardTool(owner(call.sessionID), input) };
      },
    }));
    const prompts = await ctx.session.hook('prompt', async event => {
      const text = event.prompt.text.trim();
      if (!/^@whiteboard(?:\s|$)/i.test(text)) return;
      const sessionID = event.sessionID;
      const info = await ctx.session.get({ sessionID });
      if (info.parentID) return;
      const session = { ...owner(sessionID), model: info.model?.id };
      const board = await connectBoard(session, text.slice(11).trim(), 'whiteboard:' + event.messageID);
      if (!board) throw new Error('输入 @whiteboard 和需求开始协作。');
      watches.start(session, board.runId,
        (message: string) => ctx.session.prompt({ sessionID, text: message }),
        (message: string) => console.error('Whiteboard:', message));
      const warning = await openBoardWindow(board.url);
      event.prompt.text = [board.instruction || '已打开当前 Whiteboard 看板。', warning].filter(Boolean).join('\n');
    });
    return async () => {
      watches.close();
      await prompts.dispose();
      await tools.dispose();
    };
  },
});
