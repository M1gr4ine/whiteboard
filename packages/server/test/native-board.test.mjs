import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startWhiteboardServer } from '../src/index.ts';
import { boardTool, connectBoard, watchBoard } from '../../plugins/shared/native-board.mjs';

test('native boards bind the calling session, pin its run and deliver only its own reports', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'wb-native-'));
  const previous = { WHITEBOARD_APP_DATA_DIR: process.env.WHITEBOARD_APP_DATA_DIR, WHITEBOARD_DB_PATH: process.env.WHITEBOARD_DB_PATH };
  process.env.WHITEBOARD_APP_DATA_DIR = root;
  process.env.WHITEBOARD_DB_PATH = path.join(root, 'board.sqlite');
  const server = await startWhiteboardServer({ port: 0, enableHostDrivers: false, autoSeed: false });
  const controller = new AbortController();
  t.after(async () => {
    controller.abort();
    await server.close();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const owners = ['claude', 'deepseek', 'pi', 'opencode'].map(host => ({
    host, sessionId: 'same-id', workspaceCwd: root,
  }));
  owners.push({ ...owners[0], sessionId: 'second' });
  const runs = [];
  for (const owner of owners) {
    assert.equal(await connectBoard(owner, ''), null);
    const { runId, url } = await connectBoard(owner, '协作验证');
    const params = new URL(url).searchParams;
    assert.equal(params.get('runId'), runId);
    assert.equal(params.get('bound'), '1');
    assert.equal(params.get('transport'), 'http');
    const lead = server.engine.getRunDetail(runId).members.find(m => m.executionMode === 'external');
    assert.equal(lead.participantKey, owner.host + ':' + owner.sessionId);
    assert.equal(JSON.parse(await boardTool(owner, { action: 'read' })).roleId, lead.roleId);
    runs.push(runId);
  }
  assert.equal(new Set(runs).size, owners.length);
  const owner = owners[0];
  assert.equal((await connectBoard(owner, '')).runId, runs[0]);
  assert.equal((await connectBoard(owner, '继续验收')).runId, runs[0]);
  assert.equal(server.engine.store.countRuns(), runs.length);
  await assert.rejects(boardTool({ ...owner, workspaceCwd: tmpdir() }, { action: 'read' }), /未绑定/);
  const dispatch = JSON.parse(await boardTool(owner, { action: 'post', params: JSON.stringify({
    text: '检查入口', mentions: ['backend'], waitFor: ['backend'], runId: runs[1], asRoleId: 'user',
  }) }));
  assert.equal(dispatch.post.runId, runs[0]);
  assert.equal(dispatch.post.authorRole, 'tech-lead');
  const wake = Promise.withResolvers();
  const listener = watchBoard(owner, runs[0], controller.signal, text => wake.resolve(text));
  listener.catch(error => { if (!controller.signal.aborted) wake.reject(error); });
  server.engine.post({ runId: runs[1], text: 'other', mentions: ['tech-lead'] }, { participantKey: 'user' });
  server.engine.read({ runId: runs[0], asRoleId: 'backend' });
  const report = server.engine.post({ runId: runs[0], asRoleId: 'backend', text: '检查通过', statusTag: 'done',
    replyTo: dispatch.post.seq, expectedStageEpoch: 1, callId: 'backend-delivered' });
  assert.ok(report.posted);
  const timeout = AbortSignal.timeout(5000);
  timeout.addEventListener('abort', () => wake.reject(new Error('未收到回报')));
  const message = await wake.promise;
  assert.ok(message.includes(runs[0]) && message.includes('#' + report.post.seq));
  const read = JSON.parse(await boardTool(owner, { action: 'read' }));
  assert.ok(read.posts.some(post => post.body === '检查通过'));
  controller.abort();
  await listener.catch(error => assert.equal(error.name, 'AbortError'));
});
