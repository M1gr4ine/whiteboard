/** @jsxImportSource @opentui/solid */
import { createEffect, createSignal, For, onCleanup, Show } from 'solid-js';
import { workspaceBoard } from './shared/workspace-board.mjs';
import { boardLines } from './shared/compact-board.mjs';
import { loadBinding } from './shared/session-store.mjs';
import { connectBoard, openBoardWindow } from './shared/native-board.mjs';

export function Board(props: { session: string; cwd?: string; request: { id?: string } }) {
  const [ids, list] = createSignal<string[]>([]);
  const [lines, show] = createSignal<string[]>([]);
  const [selected, select] = createSignal<string>();
  const [bound, bind] = createSignal(false);
  let generation = 0;
  onCleanup(() => { generation++; });

  async function load(cwd?: string, id?: string) {
    const stamp = ++generation;
    select(undefined);
    bind(false);
    list([]);
    show([]);
    if (!cwd) return;
    try {
      const binding = id ? null : await loadBinding({ host: 'opencode', sessionId: props.session, workspaceCwd: cwd });
      const result = await workspaceBoard(cwd, id || binding?.runId);
      if (stamp !== generation) return;
      if (binding) {
        bind(true);
        select(binding.runId);
        show(result.board ? boardLines(result.board, 3) : []);
        return;
      }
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
  async function reopen() {
    const stamp = generation;
    try {
      const board = await connectBoard({ host: 'opencode', sessionId: props.session, workspaceCwd: props.cwd }, '');
      if (!board || stamp !== generation) return;
      const warning = await openBoardWindow(board.url);
      if (warning && stamp === generation) show([warning]);
    } catch (error) {
      if (stamp === generation) show([String(error)]);
    }
  }
  createEffect(() => {
    const session = props.session;
    void load(session ? props.cwd : undefined, props.request.id);
  });
  return <box flexDirection="column" gap={0}>
    <text onMouseUp={() => void load(props.cwd, bound() ? undefined : selected())}>Whiteboard · 刷新 ↻</text>
    <Show when={bound()} fallback={<text>@whiteboard + 需求启动协作</text>}>
      <text onMouseUp={() => void reopen()}>打开实时看板 · {selected()}</text>
    </Show>
    <Show when={selected() && !bound()}>
      <text onMouseUp={() => void load(props.cwd)}>{selected()}{ids().length > 1 ? ' · 切换' : ' · 只读'}</text>
    </Show>
    <For each={lines()}>{line => <text wrapMode="word">{line}</text>}</For>
    <Show when={!selected()}>
      <For each={ids()}>{id => <text onMouseUp={() => void load(props.cwd, id)}>› {id}</text>}</For>
    </Show>
  </box>;
}
