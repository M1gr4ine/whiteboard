import { expect, test } from 'claude-code/testing';

test('routes a coordinator tool call through the current native session', async ($, on) => {
  const session = 'native-session';
  const tool = 'mcp__whiteboard__whiteboard';
  on('command.register', () => ({ value: {} }));
  on('tool.register', () => ({ value: { tool } }));
  on('session.id', () => ({ value: session }));
  on('session.start', ($, e) => ({ cwd: e.cwd }));
  let invoked = false;
  let opened = false;
  on('ui.open', () => { opened = true; return { value: {} }; });
  on('process.spawn', async function* ($, e) {
    expect(e.argv.slice(-3)).toEqual(['watch', session, 'run_a']);
    return { value: { code: 0, signal: null } };
  });
  on('prompt.submit', ($, e) => ({ text: e.text, context: e.context }));
  on('process.run', ($, e) => {
    const result = { exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false };
    if (e.argv.at(-2) === 'open') {
      expect(e.init.stdin).toBe('核对项目');
      expect(e.argv.at(-1)).toBe(session);
      return { value: { ...result, stdout: JSON.stringify({ runId: 'run_a', url: 'http://127.0.0.1/', instruction: '协调任务' }) } };
    }
    expect(e.argv.at(-2)).toBe('tool');
    expect(e.argv.at(-1)).toBe(session);
    expect(JSON.parse(e.init.stdin)).toEqual({ action: 'read' });
    invoked = true;
    return { value: { ...result, stdout: 'board response' } };
  });
  await $.session.start({ cwd: '.' });
  await $.prompt.submit({ text: '普通聊天', origin: { kind: 'composer' } });
  expect(opened).toBe(false);
  const prompt = await $.prompt.submit({ text: '@whiteboard 核对项目', origin: { kind: 'composer' } });
  expect(opened).toBe(true);
  expect(prompt.context).toEqual(['协调任务']);
  const response = await $.tool.run({ tool, tool_use_id: 'test', action: 'read' });
  expect(response.result).toBe('board response');
  expect(invoked).toBe(true);
});
