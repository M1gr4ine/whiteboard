import { boardTool, connectBoard, openBoardWindow, watchBoard } from './shared/native-board.mjs';

const [mode, sessionId, runId] = process.argv.slice(2);
const session = { host: 'claude', sessionId, workspaceCwd: process.cwd() };
try {
  if (mode === 'watch') {
    await watchBoard(session, runId, new AbortController().signal, text => process.stdout.write(text + '\n'));
  } else {
    let input = '';
    for await (const chunk of process.stdin.setEncoding('utf8')) input += chunk;
    if (mode === 'tool') {
      process.stdout.write(await boardTool(session, JSON.parse(input)));
    } else {
      const board = await connectBoard(session, input.trim());
      if (board) board.warning = await openBoardWindow(board.url);
      process.stdout.write(JSON.stringify(board));
    }
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
