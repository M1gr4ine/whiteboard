import { randomUUID } from 'node:crypto';
import { boardTool, connectBoard, createBoardWatches } from './shared/native-board.mjs';
import { toolDescription, toolInput } from './shared/native-tool.mjs';

export const inject = ['agents', 'workingDirectory', 'tools', 'webServer'];

export function apply(ctx) {
  const watches = createBoardWatches();
  const owner = agent => ({
    host: 'deepseek', sessionId: agent.session.id, workspaceCwd: ctx.workingDirectory.get(agent.session),
  });
  ctx.tools.register({
    name: 'whiteboard', parameters: toolInput,
    description: '收到 Whiteboard 绑定提示后，先 read，再按团队分工用 post 派工，等待时结束本轮。' + toolDescription,
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    execute: (args, exec) => boardTool(owner(exec.agent), args),
  });
  ctx.on('agent/disposed', ({ agent }) => watches.stop(agent.session.id));
  ctx.effect(() => watches.close, 'whiteboard.subscriptions');
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact', path: '/whiteboard/session',
    async handler(req, res) {
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      if (req.method !== 'POST' || req.headers['x-whiteboard-panel'] !== '1' ||
          !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
          !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(req.headers.host) ||
          !['http://', 'https://'].some(protocol => req.headers.origin === protocol + req.headers.host)) {
        res.writeHead(403).end(JSON.stringify({ error: '仅支持本机 DSH 会话。' }));
        return;
      }
      try {
        const sessionId = new URL(req.url, 'http://localhost').searchParams.get('sessionId');
        const agent = ctx.agents.get(sessionId);
        if (!agent) throw new Error('会话未就绪，请重新打开会话。');
        let requirement = '';
        for await (const chunk of req.setEncoding('utf8')) requirement += chunk;
        const session = owner(agent);
        const board = await connectBoard(session, requirement.trim(), req.headers['x-whiteboard-call']);
        if (board) {
          const notice = text => ({
            id: randomUUID(), role: 'user', content: [{ type: 'text', text }],
            source: { kind: 'whiteboard', form: 'notice', summary: 'Whiteboard' },
          });
          if (board.instruction) agent.inject(notice(board.instruction));
          watches.start(session, board.runId, text => agent.followup(notice(text)), message => ctx.logger.warn(message));
        }
        res.end(JSON.stringify({ url: board?.url }));
      } catch (error) {
        res.writeHead(400).end(JSON.stringify({ error: error.message }));
      }
    },
  }), 'whiteboard.session');
}
