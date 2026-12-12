/** @jsxImportSource @opentui/solid */
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { workspaceBoard } from './shared/workspace-board.mjs';
import { boardLines } from './shared/compact-board.mjs';

export function Board(props: { session: string; cwd?: string; request: { id?: string } }) {
  const [ids, list] = createSignal<string[]>([]);
  const [lines, show] = createSignal<string[]>([]);
  const [selected, select] = createSignal<string>();
  let generation = 0;
  onCleanup(() => { generation++; });

  async function load(cwd?: string, id?: string) {
    const stamp = ++generation;
    select(undefined);
    list([]);
    show([]);
    if (!cwd) return;
    try {
      const result = await workspaceBoard(cwd, id);
      if (stamp !== generation) return;
      list(result.ids);
      if (result.board) {
        select(result.board.id);
        show(boardLines(result.board, 3));
      } else {
        show([result.ids.length ? '请选择任务' : '当前项目没有镜像']);
      }
    } catch {
      if (stamp === generation) show(['无法读取镜像，请检查工作区']);
    }
  }
  createEffect(() => {
    const session = props.session;
    void load(session ? props.cwd : undefined, props.request.id);
  });
  return <box flexDirection="column" gap={0}>
    <text onMouseUp={() => void load(props.cwd, selected())}>Whiteboard · 刷新 ↻</text>
    <Show when={selected()}>
      <text onMouseUp={() => void load(props.cwd)}>{selected()}{ids().length > 1 ? ' · 切换' : ' · 只读'}</text>
    </Show>
    <For each={lines()}>{line => <text wrapMode="word">{line}</text>}</For>
    <Show when={!selected()}>
      <For each={ids()}>{id => <text onMouseUp={() => void load(props.cwd, id)}>› {id}</text>}</For>
    </Show>
  </box>;
}
