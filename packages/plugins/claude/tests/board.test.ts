import { expect, test } from 'claude-code/testing';

test('renders the chosen workspace run on terminal and desktop, without an agent turn', async ($, on) => {
  const entries = [
    { name: 'run-run_a.md', kind: 'file', size: 120, isLink: false, mtimeMs: 0 },
    { name: 'run-run_b.md', kind: 'file', size: 120, isLink: false, mtimeMs: 0 },
    { name: 'run-run_c.md', kind: 'file', size: 120, isLink: true, mtimeMs: 0 },
  ];
  let reads = 0;
  on('fs.list', ($, e) => ({ value: e.path.endsWith('.whiteboard') ? entries : [
    { name: '.whiteboard', kind: 'dir', isLink: false, size: 0, mtimeMs: 0 },
  ] }));
  on('fs.read', ($, e) => {
    reads++;
    expect(e.path.replace(/\\/g, '/').endsWith('/.whiteboard/run-run_b.md')).toBe(true);
    return { value: '# Review (run_b)\n\nMode: swarm · Coordinator: @neon · epoch 1 · running\n\n## #5 · @sol · note\nHello' };
  });
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({
      plugin: 'whiteboard', component: 'Pane', requestId: 'whiteboard', surface,
      viewport: { columns: 100, rows: 30 },
      props: { title: 'Whiteboard', isFocused: true, bodyColumns: 60, placement: 'inline',
        scroll: { offset: 0, bodyRows: 10 }, view: {} },
    });
    await ui.press({ key: 'refresh' });
    expect(await ui.find({ key: 'run_b' })).toBeDefined();
    expect(await ui.find({ key: 'run_c' })).toBeUndefined();
    await ui.press({ key: 'run_b' });
    expect(await ui.find({ type: 'Text', text: /Review/ })).toBeDefined();
    expect(await ui.find({ type: 'Text', text: /#5 @sol/ })).toBeDefined();
    await ui.press({ key: 'switch' });
    await ui.unmount();
  }
  expect(reads).toBe(2);
});
