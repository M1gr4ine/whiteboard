/** @jsxImportSource @opentui/solid */
import { Plugin } from '@opencode/plugin/tui';
import { createSignal } from 'solid-js';
import { Board } from './board';

export default Plugin.define({
  id: 'whiteboard',
  setup(ctx) {
    const [request, refresh] = createSignal<{ id?: string }>({});
    ctx.keymap.layer(() => ({ commands: [{
      id: 'whiteboard.refresh', title: '刷新 Whiteboard', palette: true,
      slash: { name: 'whiteboard', arguments: true },
      run(input) { refresh({ id: input?.trim() }); },
    }] }));
    return ctx.ui.slot({
      append: 'sidebar.content',
      render: input => <Board session={input.sessionID}
        cwd={ctx.data.session.get(input.sessionID)?.location.directory} request={request()} />,
    });
  },
});
