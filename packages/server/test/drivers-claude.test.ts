import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import ClaudeStreamDriver from '../src/drivers/claude-stream-driver.js';
import { mergeProviderCapabilities } from '../src/drivers/index.js';

const fakeClaude = String.raw`
const args = process.argv.slice(1);
if (args.includes('--help')) {
  require('node:fs').appendFileSync(args[args.indexOf('--help-count') + 1], 'x');
  console.log('--input-format --output-format stream-json --session-id --resume --model --strict-mcp-config --safe-mode --tools --permission-mode <mode> (choices: "acceptEdits", "auto", "dontAsk") --permission-prompts --effort <level> Effort level (low, medium, high, xhigh, max)');
} else {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', chunk => input += chunk);
  process.stdin.on('end', () => {
    const prompt = JSON.parse(input).message.content;
    console.log(JSON.stringify({ type: 'system', subtype: 'init' }));
    if (prompt === 'hang') { setInterval(() => {}, 1000); return; }
    setTimeout(() => console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: prompt === 'fail', result: JSON.stringify({args, prompt}), usage: {input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 4} })), 150);
  });
}`;

test('Claude streams a new turn, resumes it, and applies read-only permissions', async () => {
  const root = path.join(os.tmpdir(), 'whiteboard-native-drivers-claude');
  await mkdir(root, { recursive: true });
  const cwd = await mkdtemp(path.join(root, 'test-'));
  const counter = path.join(cwd, 'help-count');
  const driver = new ClaudeStreamDriver(process.execPath, ['-e', fakeClaude, '--', '--help-count', counter]);
  try {
    const request = { workspaceCwd: cwd, model: 'model-test', sandboxMode: 'read-only' as const };
    const sessionId = await driver.startSession(request);
    const provider = mergeProviderCapabilities([await driver.detectCapabilities()]).find(p => p.client === 'claude')!;
    assert.equal(provider.defaultModel, '');
    assert.ok(provider.models.some(m => m.id === 'sonnet'));
    assert.deepEqual(provider.supportedReasoningEfforts?.map(e => e.id), ['low','medium','high','xhigh','max']);
    const first = await driver.sendTurn({ ...request, sessionId, prompt: 'hello' });
    let completed = false;
    void first.completion.then(() => { completed = true; });
    assert.equal(completed, false);
    const firstResult = await first.completion;
    const firstOutput = JSON.parse(firstResult.text) as { args: string[]; prompt: string };
    assert.equal(firstOutput.prompt, 'hello');
    assert.equal(firstResult.tokensTotal, 9);
    assert.ok(firstOutput.args.includes('--session-id'));
    assert.ok(firstOutput.args.includes('--strict-mcp-config'));
    assert.ok(firstOutput.args.includes('--safe-mode'));
    assert.equal(firstOutput.args[firstOutput.args.indexOf('--tools') + 1], 'Read,Glob,Grep');
    assert.equal(firstOutput.args[firstOutput.args.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(firstOutput.args[firstOutput.args.indexOf('--model') + 1], 'model-test');
    const multimedia = await driver.sendTurn({ ...request, sessionId, prompt: 'image', reasoningEffort: 'max', attachments: [{ kind: 'image', name: 'image.png', path: 'C:/workspace/image.png', mimeType: 'image/png', data: 'YQ==' }, { kind: 'snippet', name: 'snippet.txt', path: 'C:/workspace/snippet.txt' }] });
    assert.equal(multimedia.appliedReasoningEffort, 'max');
    const multimediaOutput = JSON.parse((await multimedia.completion).text) as { args: string[]; prompt: { type: string; text?: string; source?: { data: string } }[] };
    assert.equal(multimediaOutput.args[multimediaOutput.args.indexOf('--effort') + 1], 'max');
    assert.match(multimediaOutput.prompt[0].text!, /snippet.txt/);
    assert.equal(multimediaOutput.prompt[1].source?.data, 'YQ==');
    const second = await driver.sendTurn({ ...request, sessionId, prompt: 'again' });
    const secondResult = await second.completion;
    const secondOutput = JSON.parse(secondResult.text) as { args: string[] };
    assert.equal(secondOutput.args[secondOutput.args.indexOf('--resume') + 1], sessionId);
    assert.notEqual(firstResult.turnId, secondResult.turnId);
    assert.equal(secondResult.tokensTotal, 27);
    assert.equal(await readFile(counter, 'utf8'), 'x');
    const resumed = await driver.sendTurn({ ...request, sessionId: 'previous-session', prompt: 'again' });
    assert.equal((await resumed.completion).tokensTotal, undefined);
    const writer = { ...request, sandboxMode: 'workspace-write' as const, model: null };
    const writerId = await driver.startSession(writer);
    const writerResult = await (await driver.sendTurn({ ...writer, sessionId: writerId, prompt: 'write' })).completion;
    const writerOutput = JSON.parse(writerResult.text) as { args: string[] };
    assert.equal(writerOutput.args[writerOutput.args.indexOf('--permission-mode') + 1], 'auto');
    assert.equal(writerOutput.args.includes('--model'), false);
    assert.equal(await readFile(counter, 'utf8'), 'x');
    const failed = await driver.sendTurn({ ...request, sessionId, prompt: 'fail' });
    await assert.rejects(failed.completion);
    const hanging = await driver.sendTurn({ ...request, sessionId, prompt: 'hang' });
    const rejected = assert.rejects(hanging.completion);
    await driver.cancelTurn(sessionId);
    await rejected;
    const other = await driver.sendTurn({ ...writer, sessionId: writerId, prompt: 'still active' });
    assert.equal(JSON.parse((await other.completion).text).prompt, 'still active');
  } finally {
    await driver.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
