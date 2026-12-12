import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import type { RunDetail, RunSummaryCard } from '@whiteboard/protocol';

interface Props {
  runs: RunSummaryCard[];
  detail: RunDetail | null;
  hasOlder: boolean;
  requestHistory: () => Promise<void>;
  close: () => void;
  select: (id: string, seq?: number) => void;
}

export function QuickFind({ runs, detail, hasOlder, requestHistory, close, select }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [limit, setLimit] = useState(20);
  const term = useDeferredValue(query.trim().toLowerCase());
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);
  useEffect(() => {
    if (!term || !hasOlder) return;
    setFailed(false);
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void requestHistory().catch(() => { if (!cancelled) setFailed(true); });
    }, 160);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [term, hasOlder, requestHistory, detail?.run.runId, attempt]);
  const results = useMemo(() => {
    const matches: { id: string; seq?: number; label: string; prefix: string }[] = [];
    if (term && detail) {
      for (let i = detail.posts.length - 1; i >= 0; i--) {
        const p = detail.posts[i];
        if (p.status === 'retracted' || p.status === 'expired' || p.isDeadChain) continue;
        const d = p.decision;
        const content = [d?.question, d?.whyAsking, d?.options.map(o => [o.label, o.description].join(' ')).join(' '),
          p.summary, p.body, p.taskId, ...p.mentions, ...p.attachments.map(a => a.label)].filter(Boolean).join(' ');
        const offset = content.toLowerCase().indexOf(term);
        if (offset < 0 && term !== '#' + p.seq && !('@' + p.authorRole).includes(term)) continue;
        const start = Math.max(0, offset - 28);
        matches.push({ id: detail.run.runId, seq: p.seq, label: (start ? '…' : '') + content.slice(start, start + 160),
          prefix: '#' + p.seq + ' · @' + p.authorRole });
      }
    }
    const sessions: typeof matches = runs.filter(r => !term || r.title.toLowerCase().includes(term))
      .map(r => ({ id: r.runId, label: r.title, prefix: '会话' }));
    return [...sessions.slice(0, 6), ...matches, ...sessions.slice(6)];
  }, [detail?.posts, detail?.run.runId, term, runs]);
  const choose = (i: number) => {
    const item = results[i];
    if (item) { close(); select(item.id, item.seq); }
  };
  const move = (i: number) => {
    const next = Math.max(0, Math.min(i, results.length - 1));
    setIndex(next);
    setLimit(value => Math.max(value, next + 1));
    requestAnimationFrame(() => document.getElementById('wb-hit-' + next)?.scrollIntoView({ block: 'nearest' }));
  };
  return <dialog className="mx-auto mt-[13vh] w-[min(570px,92vw)] rounded-3xl p-3 backdrop:bg-black/35"
    style={{ background: 'var(--md-sys-color-surface-container-high)', color: 'var(--md-sys-color-on-surface)' }}
    aria-label="快捷查找" ref={dialog} onCancel={close} onClick={e => { if (e.target === dialog.current) close(); }}>
    <div className="flex items-center gap-3 p-2">
      <Search size={18} />
      <input autoFocus className="min-w-0 flex-1 bg-transparent px-1 py-2 text-sm" value={query}
        role="combobox" aria-label="输入会话标题、消息、成员或 #序号" aria-expanded="true" aria-controls="wb-results"
        aria-activedescendant={results[index] ? 'wb-hit-' + index : undefined}
        placeholder="查找会话、本会话全文、@成员或 #序号"
        onChange={e => { setQuery(e.target.value); setIndex(0); setLimit(20); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); move(index + (e.key === 'ArrowUp' ? -1 : 1)); }
          if (e.key === 'Enter' && term === query.trim().toLowerCase()) choose(index);
        }} />
      <button aria-label="关闭查找" className="rounded-full p-2" onClick={close}><X size={16} /></button>
    </div>
    <p role="status" className="px-3 py-1 text-xs" style={{ color: 'var(--md-sys-color-on-surface-variant)' }}>
      {hasOlder && term ? failed ? '历史加载失败，仅显示已加载的消息' : '正在搜索本会话全部历史…' : results.length + ' 条结果'}
      {failed && hasOlder && term && <button type="button" className="ml-3 underline" onClick={() => setAttempt(n => n + 1)}>重新加载</button>}
    </p>
    <div id="wb-results" role="listbox" className="max-h-[50vh] overflow-y-auto">
      {results.slice(0, limit).map((hit, i) => <button role="option" aria-selected={i === index} tabIndex={-1}
        id={'wb-hit-' + i} key={hit.id + '-' + hit.seq} onClick={() => choose(i)} onMouseMove={() => setIndex(i)}
        className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-[13px]"
        style={i === index ? { background: 'var(--md-sys-color-secondary-container)', color: 'var(--md-sys-color-on-secondary-container)' } : undefined}>
        <span className="shrink-0 text-xs">{hit.prefix}</span><span className="truncate">{hit.label}</span>
      </button>)}
    </div>
    {results.length > limit && <button onClick={() => setLimit(limit + 40)} className="p-3 text-sm">更多结果</button>}
  </dialog>;
}
