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

async function completeMarkup(element) {
  const stream = await renderToReadableStream(element);
  await stream.allReady;
  return new Response(stream).text();
}

test('workspace style is a two-way preference independent of theme and invalid saved values', async t => {
  const server = await createRenderer(t);
  const { readWorkspaceStyle, saveWorkspaceStyle } = await server.ssrLoadModule('/src/components/workspaceStyle.ts');
  const { safeStorage } = await server.ssrLoadModule('/src/api/safeStorage.ts');
  assert.equal(readWorkspaceStyle(), 'm3');
  safeStorage.setItem('whiteboard-theme', 'dark');
  saveWorkspaceStyle('dialogue');
  assert.equal(readWorkspaceStyle(), 'dialogue');
  assert.equal(safeStorage.getItem('whiteboard-theme'), 'dark');
  safeStorage.setItem('whiteboard.workspaceStyle', 'unknown');
  assert.equal(readWorkspaceStyle(), 'm3');
  const { SettingsView } = await server.ssrLoadModule('/src/components/SettingsView.tsx');
  const html = renderToStaticMarkup(React.createElement(SettingsView, {
    initialTab: 'appearance', theme: 'dark', workspaceStyle: 'dialogue',
    reducedMotion: true, hudPrefs: { scale: 'md' }, roles: [], providers: [],
    workflows: [], standaloneSessions: [], userAvatarUrl: null,
  }));
  const radios = html.match(/<button[^>]+role="radio"[^>]*>/g) ?? [];
  const styles = radios.filter(r => r.includes('workspace-style-'));
  assert.equal(styles.length, 2);
  assert.match(styles[0], /tabindex="-1"/i);
  assert.match(styles[1], /tabindex="0"/i);
  assert.match(styles[1], /aria-checked="true"/);
  assert.match(html, /data-testid="theme-option-dark" aria-pressed="true"/);
});

test('workspace style and theme are selected only in appearance settings', async t => {
  const server = await createRenderer(t);
  const { Sidebar } = await server.ssrLoadModule('/src/components/Sidebar.tsx');
  const { SettingsView } = await server.ssrLoadModule('/src/components/SettingsView.tsx');
  const { WorkspaceStyleContext } = await server.ssrLoadModule('/src/components/workspaceStyle.ts');
  for (const style of ['m3', 'dialogue']) {
    const sidebar = renderToStaticMarkup(React.createElement(
      WorkspaceStyleContext.Provider, { value: style }, React.createElement(Sidebar, {
        route: { kind: 'chat', runId: null }, runs: [], offeredProjects: [],
        pendingDecisionCount: 0, reducedMotion: true,
      }),
    ));
    assert.match(sidebar, /data-testid="sidebar-hud-button"/);
    assert.match(sidebar, /data-testid="sidebar-settings-button"/);
    assert.doesNotMatch(sidebar, /sidebar-style-|workspace-style-|sidebar-dark-mode|theme-option-|原版 M3|快速切换工作台样式|深色|浅色/);
    for (const theme of ['dark', 'light']) {
      const settings = renderToStaticMarkup(React.createElement(SettingsView, {
        initialTab: 'appearance', theme, workspaceStyle: style,
        reducedMotion: true, hudPrefs: { scale: 'md' }, roles: [], providers: [],
        workflows: [], standaloneSessions: [], userAvatarUrl: null,
      }));
      const styleButtons = (settings.match(/<button\b[^>]*>/g) ?? []).filter(b => b.includes('data-testid="workspace-style-'));
      assert.equal(styleButtons.length, 2);
      for (const choice of ['m3', 'dialogue']) {
        const button = styleButtons.find(b => b.includes(`data-testid="workspace-style-${choice}"`));
        assert.ok(button);
        assert.ok(button.includes(`aria-checked="${style === choice}"`));
      }
      for (const mode of ['dark', 'light']) {
        assert.ok(settings.includes(`data-testid="theme-option-${mode}" aria-pressed="${theme === mode}"`));
      }
    }
  }
});

test('dialogue portraits stay member-specific and preserve custom artwork and user initials', async t => {
  const server = await createRenderer(t);
  const { WorkspaceStyleContext } = await server.ssrLoadModule('/src/components/workspaceStyle.ts');
  const { ChatAvatar } = await server.ssrLoadModule('/src/components/chat/chatUtils.tsx');
  const { portraitFor } = await server.ssrLoadModule('/src/hud-bots/DialoguePortrait.tsx');
  const builtin = ['Gemini 4 Neon', 'GPT-6.2 Astra', 'Gemini 4 Carbon', 'GPT-6.1 Terra', 'GPT-6.2 Sol'];
  assert.equal(new Set(builtin.map(portraitFor)).size, 5);
  const avatar = (style, extra = {}) => completeMarkup(React.createElement(
    WorkspaceStyleContext.Provider, { value: style }, React.createElement(ChatAvatar, {
      name: builtin[1], client: 'codex', frameSize: 36, botSize: 24,
      activity: 'idle', isLight: true, reducedMotion: true, ...extra,
    }),
  ));
  assert.match(await avatar('dialogue'), /<canvas[^>]*aria-label="GPT-6.2 Astra"/);
  assert.doesNotMatch(await avatar('m3'), /<canvas/);
  assert.doesNotMatch(await avatar('dialogue', { monogram: '我' }), /<canvas/);
  assert.match(await avatar('dialogue', { avatarUrl: '/personal.png' }), /<img[^>]*personal.png/);
});

test('work indicators honour reduced motion and mount the actual libraries on active surfaces', async t => {
  const server = await createRenderer(t);
  const { WorkingStatus, ProcessingGlow, FolderBeam } = await server.ssrLoadModule('/src/components/chat/AgentActivity.tsx');
  const render = reducedMotion => completeMarkup(React.createElement('div', {},
    ...[WorkingStatus, ProcessingGlow, FolderBeam].map(C => React.createElement(C, {
      reducedMotion, isLight: true, count: 2,
    })),
  ));
  const still = await render(true);
  assert.match(still, /2 位执行中/);
  assert.doesNotMatch(still, /<canvas|data-voice-beam|data-beam=/);
  const active = await render(false);
  assert.match(active, /<canvas/);
  assert.match(active, /data-voice-beam=/);
  assert.match(active, /data-beam=/);
});

test('decision layout keeps detailed options stacked and exposes multi-select state', async t => {
  const server = await createRenderer(t);
  const { InlineDecisionCard } = await server.ssrLoadModule('/src/components/chat/InlineDecisionCard.tsx');
  const render = (options, multiSelect = false) => renderToStaticMarkup(React.createElement(InlineDecisionCard, {
    seq: 3, speakerName: 'Neon', authorClient: 'codex', reducedMotion: true, isLight: true,
    decision: { question: '怎么合并？', options, multiSelect, freeformAllowed: true },
    onAnswerDecision: () => assert.fail('rendering must not submit a decision'),
  }));
  const options = [{ id: 'both', label: '保留两份', recommended: true }, { id: 'last', label: '以最新为准' }];
  const choice = render(options);
  assert.match(choice, /data-compact="true"/);
  assert.match(choice, /data-recommended="true"/);
  assert.match(choice, /aria-label="补充说明或回复"/);
  const details = render([{ ...options[0], description: '另存一个副本' }, options[1]], true);
  assert.match(details, /data-compact="false"/);
  assert.match(details, /aria-pressed="true"/);
  assert.match(details, /aria-pressed="false"/);
});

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
  const { WorkspaceStyleContext } = await server.ssrLoadModule('/src/components/workspaceStyle.ts');
  const never = () => assert.fail('rendering must not invoke actions');
  const member = {
    roleId: 'tech-lead', templateRoleId: null, effectiveClient: 'codex',
    materialization: 'ready', sessionState: 'working', updatedAtMs: Date.now(),
    lastPulledSeq: 0, statusReason: null, executionMode: 'hosted',
  };
  const chat = status => React.createElement(GroupChatPane, {
    runDetail: {
      run: {
        runId: `chrome-${status}`, projectId: 'test', title: '会话标题完整显示', status, nextSeq: 1,
        swarmPlan: { goal: '检验状态', groups: [{ id: 'work', title: '核对进度', ownerRoleIds: ['tech-lead'], status: 'in_progress' }] },
      },
      preset: { mode: 'swarm', name: '主导人智能编排', stages: [], coordinatorRoleId: 'tech-lead' },
      members: [member], posts: [], stages: [], activeDecisions: [],
    },
    roles: [], providers: [], theme: 'dark', reducedMotion: true,
    onPostMessage: never, onEditPost: never, onRetractPost: never,
    onUndoRetract: never, onPullBoard: never, onAnswerDecision: never,
  });
  const dialogue = await completeMarkup(React.createElement(
    WorkspaceStyleContext.Provider, { value: 'dialogue' }, chat('running'),
  ));
  assert.match(dialogue, /data-testid="live-working-folder-stack" data-collapsed="true"/);
  const paused = renderToStaticMarkup(chat('paused'));
  assert.match(paused, /已暂停/);
  assert.doesNotMatch(paused, /位执行中|wb-working-status|wb-folder-ear-strip/);
  assert.match(renderToStaticMarkup(chat('waiting_decision')), /1 位执行中/);
  for (const status of ['running', 'completed']) {
    const html = renderToStaticMarkup(chat(status));
    const header = html.match(/<header\b[^>]*>(.*?)<\/header>/s)?.[1];
    assert.ok(header);
    assert.match(header, /<h1[^>]*>会话标题完整显示<\/h1>/);
    const toggles = header.match(/<button\b[^>]*aria-expanded="(?:true|false)"[^>]*>/g) ?? [];
    assert.equal(toggles.length, 1);
    assert.match(toggles[0], /title="(?:收起|展开)协作侧边栏"/);
    if (status === 'running') {
      assert.match(html, /data-testid="live-working-folder-stack" data-collapsed="false"/);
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
