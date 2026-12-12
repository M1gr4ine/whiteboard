import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createServer } from 'vite';
import { proposalMarkdown } from '../src/api/exportMarkdown.ts';

const decision = {
  decisionId: 'd', question: '确认这份长方案吗？'.repeat(20),
  whyAsking: '## 变更依据\n\n| 模块 | 风险 |\n| --- | --- |\n| 输入 | 数据丢失 |\n\n[查看依据](https://example.org/docs)',
  options: [{ id: 'ok', label: '继续', recommended: true, description: '限制条件\n\n```ts title=file.ts\nconst a = 1\n```' }],
  multiSelect: true, freeformAllowed: true,
};
const original = { seq: 7, kind: 'decision', decision, authorRole: 'system', status: 'active', mentions: [],
  body: '原文保留 <script>notExecutable()</script> [危险](javascript:void)\n\n```\n[不是链接](https://example.org/)\n```', attachments: [] };

test('export keeps full question, explanation, options and raw body, with no duplicate body', () => {
  const raw = proposalMarkdown(original);
  for (const part of [decision.question, decision.whyAsking, decision.options[0].description, original.body]) assert.ok(raw.includes(part));
  assert.ok(raw.includes('推荐'));
  const duplicate = proposalMarkdown({ ...original, body: decision.question });
  assert.equal(duplicate.split(decision.question).length, 2);
});

test('decision brief and deep-linked reader render full Markdown safely without answering', async t => {
  const server = await createServer({
    root: fileURLToPath(new URL('../', import.meta.url)), configFile: false,
    server: { middlewareMode: true, watch: null, hmr: false, ws: false }, optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  const { InlineDecisionCard } = await server.ssrLoadModule('/src/components/chat/InlineDecisionCard.tsx');
  const { SwarmBoardTab } = await server.ssrLoadModule('/src/components/swarm/SwarmBoardTab.tsx');
  const never = () => assert.fail('rendering must not submit or fetch');
  const brief = renderToStaticMarkup(React.createElement(InlineDecisionCard, {
    seq: 7, runId: 'run', decision, speakerName: '系统', authorClient: 'system',
    isLight: true, reducedMotion: true, onAnswerDecision: never, onOpenInBoard: never,
  }));
  assert.match(brief, /查看完整方案/);
  assert.match(brief, /line-clamp-2/);
  assert.match(brief, /line-clamp-3/);
  for (const isEmbedded of [true, false]) {
    const html = renderToStaticMarkup(React.createElement(SwarmBoardTab, {
      runDetail: { run: { runId: 'run' }, posts: [original], members: [] }, roles: [],
      theme: isEmbedded ? 'light' : 'dark', reducedMotion: true, isEmbedded,
      focusSeq: { seq: 7, nonce: 1 }, filter: { roleIds: [], status: 'all', query: '' },
      onSelectSeq: never, onFilterChange: never, onNeedHistory: never, onExportMarkdown: never,
    }));
    assert.match(html, /swarm-board-reader/);
    assert.ok(html.includes(decision.question));
    assert.match(html, /<table/);
    assert.match(html, /<pre/);
    assert.match(html, /限制条件/);
    assert.match(html, /href="https:\/\/example.org\/docs"/);
    assert.doesNotMatch(html, /<script|href="javascript:|href="https:\/\/example.org\/"/);
    assert.equal(html.includes('返回原消息'), !isEmbedded);
    assert.match(html, /保存 Markdown/);
  }
});
