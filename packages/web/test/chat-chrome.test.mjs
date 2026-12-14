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

test('the archive control is exclusive to desktop main window appearance settings', async t => {
  const server = await createRenderer(t);
  const { SettingsView } = await server.ssrLoadModule('/src/components/SettingsView.tsx');
  const render = () => renderToStaticMarkup(React.createElement(SettingsView, {
    initialTab: 'appearance', theme: 'light', reducedMotion: true, hudPrefs: { scale: 'md' },
    roles: [], providers: [], workflows: [], standaloneSessions: [], userAvatarUrl: null,
  }));
  assert.doesNotMatch(render(), /plan-archive-settings/);
  t.after(() => { delete globalThis.window; });
  globalThis.window = {
    location: { pathname: '/', search: '' },
    __TAURI_INTERNALS__: { invoke: () => assert.fail('rendering should not invoke the desktop') },
  };
  assert.match(render(), /plan-archive-enabled/);
  window.location.search = '?mode=hud';
  assert.doesNotMatch(render(), /plan-archive-settings/);
});

test('compact host integrations require detection and model selectors show host labels', async t => {
  const server = await createRenderer(t);
  const { isIntegrationInstallable } = await server.ssrLoadModule('/src/components/IntegrationsSettingsPanel.tsx');
  const { getDefaultModelLabel, getEffectiveModelLabel, resolveModelReasoningCapability } =
    await server.ssrLoadModule('/src/api/format.ts');
  const item = { supportTier: 'compact', installStatus: 'not_installed' };
  assert.equal(isIntegrationInstallable(item), false);
  assert.ok(isIntegrationInstallable({ ...item, configDirDetected: true }));
  assert.ok(isIntegrationInstallable({ ...item, cliAvailable: true }));
  assert.equal(isIntegrationInstallable({ ...item, cliAvailable: true, installStatus: 'unsupported' }), false);
  const id = JSON.stringify(['deepseek-official', 'deepseek-v4-flash']);
  const dsh = { client: 'deepseek', defaultModel: id, models: [{ id, label: 'deepseek-v4-flash' }] };
  const claude = { client: 'claude', defaultModel: '', models: [], supportedReasoningEfforts: [{ id: 'high', label: 'High' }] };
  assert.equal(getDefaultModelLabel(dsh), '默认 · deepseek-v4-flash');
  assert.equal(getEffectiveModelLabel('deepseek', id, [dsh]), 'deepseek-v4-flash');
  assert.equal(getDefaultModelLabel(claude), '宿主默认');
  assert.equal(resolveModelReasoningCapability('claude', null, [claude]).options[0].id, 'high');
});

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

  const draggingHtml = renderToStaticMarkup(React.createElement(GroupChatPane, {
    runDetail: {
      run: { runId: 'chrome-drop', projectId: 'test', workspaceCwd: 'F:/repo', title: '拖入文件测试', status: 'running', nextSeq: 1 },
      preset: { mode: 'swarm', name: '主导人智能编排', stages: [], coordinatorRoleId: 'tech-lead' },
      members: [member], posts: [], stages: [], activeDecisions: [],
    },
    roles: [], providers: [], theme: 'dark', reducedMotion: true,
    desktopDragOver: { active: true, count: 2 },
    onPostMessage: never, onEditPost: never, onRetractPost: never,
    onUndoRetract: never, onPullBoard: never, onAnswerDecision: never,
  }));
  assert.match(draggingHtml, /data-testid="chat-drop-overlay"[^>]*data-active="true"/);
  assert.match(draggingHtml, /松开将 2 个项目加入当前会话/);

  const { resolveAttachmentUrl } = await server.ssrLoadModule('/src/components/chat/AttachmentGallery.tsx');
  assert.equal(
    resolveAttachmentUrl('run_a', { id: 'att_111111111111', kind: 'image', label: 'shot.png', relPath: 'docs/shot.png' }, 3),
    '/api/runs/run_a/attachments/att_111111111111?postSeq=3',
  );
  assert.equal(
    resolveAttachmentUrl('run_a', { id: 'att_222222222222', kind: 'file', label: 'App.tsx', relPath: 'src/App.tsx' }, 3),
    null,
  );
});
