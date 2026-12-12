import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';

async function createRenderer(t) {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), configFile: false,
    server: { middlewareMode: true, watch: null, hmr: false, ws: false },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  return server;
}

test('avatars load a canvas only for working agents with motion enabled', async t => {
  const server = await createRenderer(t);
  const { AgentBotAvatar } = await server.ssrLoadModule('/src/hud-bots/AgentBotAvatar.tsx');
  const render = async (activity, reducedMotion = false) => {
    const stream = await renderToReadableStream(React.createElement(AgentBotAvatar, {
      client: 'codex', activity, reducedMotion,
    }));
    await stream.allReady;
    return new Response(stream).text();
  };

  assert.match(await render('working'), /<canvas\b/);
  const idle = await render('idle');
  assert.doesNotMatch(idle, /<canvas\b/);
  assert.equal(await render('waiting'), idle);
  assert.equal(await render('done'), idle);
  assert.equal(await render('working', true), idle);
});

test('chat keeps the session title and sidebar control while the activity ears follow the run state', async t => {
  const server = await createRenderer(t);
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
  for (const status of ['running', 'completed']) {
    const html = render(status);
    const header = html.match(/<header\b[^>]*>(.*?)<\/header>/s)?.[1];
    assert.ok(header);
    assert.match(header, /<h1[^>]*>会话标题完整显示<\/h1>/);
    const toggles = header.match(/<button\b[^>]*aria-expanded="(?:true|false)"[^>]*>/g) ?? [];
    assert.equal(toggles.length, 1);
    assert.match(toggles[0], /title="(?:收起|展开)协作侧边栏"/);
    if (status === 'running') {
      assert.match(html, /wb-chat-stream.*wb-chat-dock.*wb-chat-composer.*wb-folder-ear-strip/s);
    } else {
      assert.doesNotMatch(html, /wb-folder-ear-strip/);
    }
  }
});
