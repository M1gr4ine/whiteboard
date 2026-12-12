import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

test('chat keeps the session title and sidebar control while the activity ears follow the run state', async t => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), configFile: false,
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const { GroupChatPane } = await server.ssrLoadModule('/src/components/chat/GroupChatPane.tsx');
  const never = () => assert.fail('rendering must not invoke actions');
  const member = {
    roleId: 'tech-lead', templateRoleId: null, effectiveClient: 'codex',
    materialization: 'ready', sessionState: 'working', updatedAtMs: Date.now(),
    lastPulledSeq: 0, statusReason: null, executionMode: 'hosted',
  };
  const render = status => renderToStaticMarkup(React.createElement(GroupChatPane, {
    runDetail: {
      run: { runId: `chrome-${status}`, projectId: 'test', title: '会话标题完整显示', status, nextSeq: 1 },
      preset: { mode: 'swarm', name: '主导人智能编排', stages: [], coordinatorRoleId: 'tech-lead' },
      members: [member], posts: [], stages: [], activeDecisions: [],
    },
    roles: [], providers: [], theme: 'dark', reducedMotion: true,
    onPostMessage: never, onEditPost: never, onRetractPost: never,
    onUndoRetract: never, onPullBoard: never, onAnswerDecision: never,
  }));
  const running = render('running');
  assert.match(running, /<h1[^>]*>会话标题完整显示<\/h1>/);
  assert.doesNotMatch(running, /data-testid="chat-workflow-toggle"/);
  assert.match(running, /data-testid="toggle-swarm-sidebar"/);
  assert.match(running, /wb-chat-stream.*wb-chat-dock.*wb-chat-composer.*wb-folder-ear-strip/s);
  const completed = render('completed');
  assert.match(completed, /<h1[^>]*>会话标题完整显示<\/h1>/);
  assert.doesNotMatch(completed, /data-testid="chat-workflow-toggle"/);
  assert.match(completed, /data-testid="toggle-swarm-sidebar"/);
  assert.doesNotMatch(completed, /wb-folder-ear-strip/);
});
