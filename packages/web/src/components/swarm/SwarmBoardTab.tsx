import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  ArrowRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  ExternalLink,
  ListFilter,
  Search,
  X,
} from 'lucide-react';
import type { BoardPost, RoleProfile, RunDetail } from '@whiteboard/protocol';
import { getRoleDisplayName } from '../../api/format';
import { isTauriDesktop } from '../../api/tauriHud';
import { safeCopyToClipboard, safeStorage } from '../../api/safeStorage';
import { AttachmentGallery } from '../chat/AttachmentGallery';
import { resolvePostDirectedTargets, resolvePostTaskIds } from './hiveCluster';
import {
  cleanHumanBriefText,
  extractHumanBrief,
  getRoleAvatarUrl,
  renderCleanBriefBody,
} from '../chat/chatUtils';
import {
  formatBoardTimestamp,
  SquareBotAvatar,
  type BoardFilterState,
} from './swarmTypes';

export interface SwarmBoardViewState { scrollTop: number; follow: boolean; seenSeq: number; }
export interface SwarmBoardTabProps {
  initialView?: SwarmBoardViewState;
  onViewChange?: (view: SwarmBoardViewState) => void;
  isEmbedded?: boolean;
  runDetail: RunDetail;
  roles: RoleProfile[];
  userAvatarUrl?: string | null;
  focusSeq?: { seq: number; nonce: number } | null;
  theme: 'dark' | 'light';
  reducedMotion: boolean;
  filter: BoardFilterState;
  onFilterChange: (next: BoardFilterState) => void;
  onReturnToGraph?: () => void;
  returnLabel?: string;
  onExitReader?: () => void;
  onNeedHistory?: () => void;
  onExportMarkdown?: (seq: number, open: boolean) => Promise<string>;
  onSelectSeq?: (seq: number) => void;
}

const STATUS_FILTERS: Array<{
  id: BoardFilterState['status'];
  label: string;
}> = [
  { id: 'all', label: '全部' },
  { id: 'done', label: '已交付' },
  { id: 'attention', label: '待调整 / 受阻' },
  { id: 'decision', label: '待决策' },
];

function CodeFenceBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  return (
    <div
      className="my-2 overflow-hidden rounded-[10px] border"
      style={{
        backgroundColor: 'var(--md-sys-color-surface-container-lowest)',
        borderColor: 'var(--md-sys-color-outline-variant)',
      }}
    >
      <div
        className="flex items-center justify-between border-b px-2.5 py-1 text-[10.5px]"
        style={{
          backgroundColor: 'var(--md-sys-color-surface-container)',
          borderColor: 'var(--md-sys-color-outline-variant)',
          color: 'var(--md-sys-color-on-surface-variant)',
        }}
      >
        <span className="wb-mono">{lang || 'code'}</span>
        <button
          type="button"
          onClick={async (e) => {
            e.stopPropagation();
            if (await safeCopyToClipboard(code)) {
              setCopied(true);
              window.setTimeout(() => setCopied(false), 1500);
            }
          }}
          className="inline-flex items-center gap-1 hover:opacity-100 opacity-80"
        >
          {copied ? (
            <>
              <Check size={11} style={{ color: 'var(--m3-status-done)' }} />
              <span>已复制</span>
            </>
          ) : (
            <>
              <Copy size={11} />
              <span>复制</span>
            </>
          )}
        </button>
      </div>
      <pre
        className="wb-mono m-0 overflow-x-auto p-2.5 text-[11.5px] leading-relaxed"
        style={{ color: 'var(--md-sys-color-on-surface)' }}
      >
        {code}
      </pre>
    </div>
  );
}

function CollapsibleDetailsBlock({
  summary,
  children,
}: {
  summary: string;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(true);
  return (
    <div
      className="my-2 overflow-hidden rounded-[10px] border"
      style={{
        backgroundColor: 'var(--md-sys-color-surface-container)',
        borderColor: 'var(--md-sys-color-outline-variant)',
      }}
    >
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        className="flex w-full items-center gap-1.5 px-2.5 py-1.5 text-left text-[12px] font-medium"
        style={{ color: 'var(--md-sys-color-on-surface)' }}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        <span>{summary || '技术明细'}</span>
      </button>
      {open && (
        <div
          className="border-t px-3 py-2"
          style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
        >
          {children}
        </div>
      )}
    </div>
  );
}

/**
 * Safe zero-XSS structured Markdown renderer for full technical board entries
 * (supports `<details>`, fenced code blocks, tables, headings, lists, `@role`, and `#seq`).
 */
function renderBoardFullMarkdown(
  rawBody: string,
  roles: readonly RoleProfile[],
  onJumpBoardSeq: (seq: number) => void,
): ReactNode {
  const cleaned = rawBody.trim();

  // Split top-level `<details>...</details>` sections first
  const detailsRegex =
    /<details>\s*(?:<summary>([\s\S]*?)<\/summary>)?([\s\S]*?)<\/details>/gi;
  const segments: Array<
    | { kind: 'md'; text: string }
    | { kind: 'details'; summary: string; inner: string }
  > = [];
  let lastIdx = 0;
  let dMatch: RegExpExecArray | null;
  while ((dMatch = detailsRegex.exec(cleaned)) !== null) {
    if (dMatch.index > lastIdx) {
      segments.push({ kind: 'md', text: cleaned.slice(lastIdx, dMatch.index) });
    }
    segments.push({
      kind: 'details',
      summary: (dMatch[1] ?? '展开明细').trim(),
      inner: (dMatch[2] ?? '').trim(),
    });
    lastIdx = dMatch.index + dMatch[0].length;
  }
  if (lastIdx < cleaned.length) {
    segments.push({ kind: 'md', text: cleaned.slice(lastIdx) });
  }

  const renderMarkdownChunk = (chunk: string, chunkKey: string): ReactNode => {
    const lines = chunk.split(/\r?\n/);
    const blocks: ReactNode[] = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) {
        i++;
        continue;
      }

      // Fenced code block
      const fenceMatch = /^```(.*)$/.exec(trimmed);
      if (fenceMatch) {
        const lang = fenceMatch[1];
        const codeLines: string[] = [];
        i++;
        while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        blocks.push(
          <CodeFenceBlock
            key={`${chunkKey}-code-${i}`}
            lang={lang}
            code={codeLines.join('\n')}
          />,
        );
        continue;
      }

      // Horizontal rule
      if (/^[-*_]{3,}$/.test(trimmed)) {
        blocks.push(
          <hr
            key={`${chunkKey}-hr-${i}`}
            className="my-2 border-0 border-t"
            style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
          />,
        );
        i++;
        continue;
      }

      // Markdown table
      if (
        trimmed.startsWith('|') &&
        trimmed.endsWith('|') &&
        i + 1 < lines.length &&
        /^\|[\s:|-]+\|$/.test(lines[i + 1].trim())
      ) {
        const parseCells = (row: string) =>
          row
            .trim()
            .replace(/^\||\|$/g, '')
            .split('|')
            .map((c) => c.trim());
        const headers = parseCells(trimmed);
        i += 2;
        const rows: string[][] = [];
        while (
          i < lines.length &&
          lines[i].trim().startsWith('|') &&
          lines[i].trim().endsWith('|')
        ) {
          rows.push(parseCells(lines[i]));
          i++;
        }
        blocks.push(
          <div
            key={`${chunkKey}-tbl-${i}`}
            className="my-2 overflow-x-auto rounded-[8px] border"
            style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
          >
            <table className="w-full border-collapse text-left text-[11.5px]">
              <thead>
                <tr
                  style={{
                    backgroundColor: 'var(--md-sys-color-surface-container)',
                    color: 'var(--md-sys-color-on-surface)',
                  }}
                >
                  {headers.map((h, hi) => (
                    <th
                      key={hi}
                      className="border-b px-2.5 py-1.5 font-semibold"
                      style={{
                        borderColor: 'var(--md-sys-color-outline-variant)',
                      }}
                    >
                      {renderCleanBriefBody(h, roles, false, onJumpBoardSeq, true)}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((r, ri) => (
                  <tr
                    key={ri}
                    className="border-b last:border-b-0"
                    style={{
                      borderColor: 'var(--md-sys-color-outline-variant)',
                    }}
                  >
                    {r.map((cell, ci) => (
                      <td key={ci} className="px-2.5 py-1.5 align-top">
                        {renderCleanBriefBody(
                          cell,
                          roles,
                          false,
                          onJumpBoardSeq, true,
                        )}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>,
        );
        continue;
      }

      // Heading
      const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
      if (headingMatch) {
        const level = headingMatch[1].length;
        blocks.push(
          <div
            key={`${chunkKey}-h-${i}`}
            className={`mt-2 mb-1 font-semibold ${
              level <= 2 ? 'text-[13px]' : 'text-[12.5px]'
            }`}
            style={{ color: 'var(--md-sys-color-on-surface)' }}
          >
            {renderCleanBriefBody(
              headingMatch[2],
              roles,
              false,
              onJumpBoardSeq, true,
            )}
          </div>,
        );
        i++;
        continue;
      }

      // Paragraph / list lines grouped until blank line or block boundary
      const paraLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i];
        const curTrim = cur.trim();
        if (
          !curTrim ||
          /^```/.test(curTrim) ||
          /^[-*_]{3,}$/.test(curTrim) ||
          /^#{1,4}\s+/.test(curTrim) ||
          (curTrim.startsWith('|') &&
            curTrim.endsWith('|') &&
            i + 1 < lines.length &&
            /^\|[\s:|-]+\|$/.test(lines[i + 1].trim()))
        ) {
          break;
        }
        paraLines.push(cur);
        i++;
      }

      if (paraLines.length > 0) {
        blocks.push(
          <div
            key={`${chunkKey}-p-${i}`}
            className="my-1 leading-[1.6]"
            style={{ color: 'var(--md-sys-color-on-surface)' }}
          >
            {renderCleanBriefBody(
              paraLines.join('\n'),
              roles,
              false,
              onJumpBoardSeq, true,
            )}
          </div>,
        );
      }
    }

    return blocks;
  };

  return segments.map((seg, idx) =>
    seg.kind === 'details' ? (
      <CollapsibleDetailsBlock key={`det-${idx}`} summary={seg.summary}>
        {renderMarkdownChunk(seg.inner, `det-${idx}`)}
      </CollapsibleDetailsBlock>
    ) : (
      <div key={`md-${idx}`}>{renderMarkdownChunk(seg.text, `md-${idx}`)}</div>
    ),
  );
}

type BoardRowRegistry = {
  observe: (node: HTMLElement, root: HTMLElement | null, callback: (visible: boolean) => void) => () => void;
  disconnect: () => void;
};
function createBoardRowRegistry(): BoardRowRegistry {
  const callbacks = new Map<Element, (visible: boolean) => void>();
  let observer: IntersectionObserver | null = null;
  return {
    observe(node, root, callback) {
      if (typeof IntersectionObserver === 'undefined') { callback(true); return () => {}; }
      if (!observer) observer = new IntersectionObserver((entries) => {
        for (const entry of entries) callbacks.get(entry.target)?.(entry.isIntersecting);
      }, { root, rootMargin: '600px 0px' });
      callbacks.set(node, callback);
      observer.observe(node);
      return () => {
        observer?.unobserve(node);
        callbacks.delete(node);
        if (!callbacks.size) { observer?.disconnect(); observer = null; }
      };
    },
    disconnect() { observer?.disconnect(); observer = null; callbacks.clear(); },
  };
}

/** Keep a measured placeholder while the row's contents are off screen. */
function BoardVisibleRow({ root, registry, heights, seq, pinned, render }: {
  root: React.RefObject<HTMLDivElement | null>;
  registry: BoardRowRegistry;
  heights: Map<number, number>;
  seq: number;
  pinned: boolean;
  render: () => ReactNode;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === 'undefined');
  const show = visible || pinned;
  useEffect(() => {
    const node = element.current;
    if (!node) return;
    return registry.observe(node, root.current, (isVisible) => {
      if (!isVisible && node.contains(document.activeElement)) return;
      setVisible(isVisible);
    });
  }, [root, registry]);
  useEffect(() => {
    const node = element.current;
    if (!node || !show) return;
    const measure = () => { if (node.offsetHeight) heights.set(seq, node.offsetHeight); };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [show, heights, seq]);
  return <div ref={element} onBlur={(event) => {
    const node = event.currentTarget;
    if (event.relatedTarget instanceof Node && node.contains(event.relatedTarget)) return;
    const rect = node.getBoundingClientRect();
    const rootRect = root.current?.getBoundingClientRect();
    if (rootRect && (rect.bottom < rootRect.top - 600 || rect.top > rootRect.bottom + 600)) setVisible(false);
  }} style={show ? undefined : { height: heights.get(seq) ?? 120 }}>{show ? render() : null}</div>;
}

export function SwarmBoardTab({
  isEmbedded = false,
  runDetail,
  roles,
  userAvatarUrl,
  focusSeq,
  theme,
  reducedMotion,
  filter,
  onFilterChange,
  initialView,
  onViewChange,
  onReturnToGraph,
  returnLabel,
  onExitReader,
  onNeedHistory,
  onExportMarkdown,
  onSelectSeq,
}: SwarmBoardTabProps) {
  const isLight = theme === 'light';
  const { run, members, posts } = runDetail;
  const [filterDrawerOpen, setFilterDrawerOpen] = useState(false);
  const rowHeightsRef = useRef(new Map<number, number>());
  const rowRegistry = useMemo(createBoardRowRegistry, []);
  const optimizeRows = useMemo(() => safeStorage.getItem('whiteboard.history.virtual') !== 'off', []);
  useEffect(() => () => rowRegistry.disconnect(), [rowRegistry]);
  const [readingSeq, setReadingSeq] = useState<number | null>(focusSeq?.seq ?? null);
  const latestSeq = posts.reduce((latest, post) => Math.max(latest, post.seq), 0);
  const [follow, setFollow] = useState(!focusSeq && (initialView?.follow ?? true));
  const [seenSeq, setSeenSeq] = useState(initialView?.seenSeq ?? latestSeq);
  const initialScrollRef = useRef(initialView?.scrollTop ?? 0);
  const lastScrollRef = useRef(initialView?.scrollTop ?? 0);
  useEffect(() => {
    if (follow) {
      setSeenSeq(latestSeq);
      const frame = window.requestAnimationFrame(() => {
        if (feedRef.current) feedRef.current.scrollTop = feedRef.current.scrollHeight;
      });
      return () => window.cancelAnimationFrame(frame);
    }
  }, [latestSeq, follow]);
  useEffect(() => {
    onViewChange?.({ scrollTop: lastScrollRef.current, follow, seenSeq });
  }, [follow, seenSeq, onViewChange]);
  const [exportNotice, setExportNotice] = useState('');
  const exportPost = async (seq: number, open: boolean) => {
    if (!onExportMarkdown) return;
    try { setExportNotice(await onExportMarkdown(seq, open)); }
    catch (error) { setExportNotice(error instanceof Error ? error.message : String(error)); }
  };
  const [expandedSeqs, setExpandedSeqs] = useState<Set<number>>(
    () => new Set(),
  );
  const feedRef = useRef<HTMLDivElement>(null);
  const lastHandledFocusNonceRef = useRef<number>(0);
  const focusAndExpandBoardSeq = useCallback((seq: number) => {
    setFollow(false);
    setExportNotice('');
    setReadingSeq(seq);
  }, []);

  // Deep-link focus from GroupChatPane `在看板查看完整详情 (#seq)`
  useEffect(() => {
    if (!focusSeq || focusSeq.nonce === lastHandledFocusNonceRef.current) {
      return;
    }
    lastHandledFocusNonceRef.current = focusSeq.nonce;
    focusAndExpandBoardSeq(focusSeq.seq);
  }, [focusSeq, focusAndExpandBoardSeq]);

  const memberMap = useMemo(
    () => new Map(members.map((m) => [m.roleId, m])),
    [members],
  );

  const liveBoardPosts = useMemo(
    () =>
      [...posts]
        .filter((p) => p.status !== 'retracted' && !p.isDeadChain)
        .sort((a, b) => a.seq - b.seq),
    [posts],
  );

  const taskBySeq = useMemo(() => resolvePostTaskIds(posts), [posts]);
  useEffect(() => {
    if (readingSeq !== null && !posts.some(post => post.seq === readingSeq)) onNeedHistory?.();
  }, [readingSeq, posts, onNeedHistory]);
  const filteredPosts = useMemo(() => {
    const q = filter.query.trim().toLowerCase();
    const roleSet =
      filter.roleIds.length > 0 ? new Set(filter.roleIds) : null;

    const authors = new Map(posts.map((post) => [post.seq, post.authorRole]));
    const allRoles = new Set(members.map((member) => member.roleId));
    return liveBoardPosts.filter((post) => {
      if (filter.cutoffSeq !== undefined && post.seq > filter.cutoffSeq) return false;
      if (filter.taskIds && (!taskBySeq.has(post.seq) || !filter.taskIds.includes(taskBySeq.get(post.seq)!))) return false;
      if (filter.pair) {
        const [a, b] = filter.pair;
        const target = post.authorRole === a ? b : post.authorRole === b ? a : null;
        if (!target || !resolvePostDirectedTargets(post, allRoles, authors).includes(target)) return false;
      }
      if (roleSet) {
        const mentionsRole = resolvePostDirectedTargets(post, allRoles, authors).some(id => roleSet.has(id));
        if (!roleSet.has(post.authorRole) && !mentionsRole) {
          return false;
        }
      }

      if (filter.status === 'done') {
        if (post.statusTag !== 'done' && post.statusTag !== 'approved') {
          return false;
        }
      } else if (filter.status === 'attention') {
        if (
          post.statusTag !== 'blocked' &&
          post.statusTag !== 'changes-requested'
        ) {
          return false;
        }
      } else if (filter.status === 'decision') {
        if (post.kind !== 'decision' || post.decision?.resolution) return false;
      }

      if (!q) return true;

      const seqMatch = `#${post.seq}` === q || String(post.seq) === q;
      if (seqMatch) return true;

      const member = memberMap.get(post.authorRole);
      const speakerName = getRoleDisplayName(
        post.authorRole,
        roles,
        member?.templateRoleId,
      ).toLowerCase();
      if (
        post.authorRole.toLowerCase().includes(q) ||
        speakerName.includes(q) ||
        post.body.toLowerCase().includes(q) ||
        post.taskId?.toLowerCase().includes(q) ||
        post.decision?.question.toLowerCase().includes(q) ||
        post.decision?.whyAsking?.toLowerCase().includes(q) ||
        post.decision?.options.some(o => o.label.toLowerCase().includes(q) || o.description?.toLowerCase().includes(q)) ||
        post.attachments.some(a => a.label.toLowerCase().includes(q)) ||
        Boolean(post.summary?.toLowerCase().includes(q)) ||
        post.mentions.some((m) => m.toLowerCase().includes(q))
      ) {
        return true;
      }
      return false;
    });
  }, [liveBoardPosts, filter, roles, memberMap, posts, members, taskBySeq]);

  const unreadCount = useMemo(() => follow ? 0 : filteredPosts.reduce((n, p) => n + Number(p.seq > seenSeq), 0),
    [filteredPosts, follow, seenSeq]);
  const firstNewSeq = useMemo(
    () => filteredPosts.find((post) => post.seq > seenSeq)?.seq,
    [filteredPosts, seenSeq],
  );

  const toggleExpanded = (seq: number) => {
    setExpandedSeqs((prev) => {
      const next = new Set(prev);
      if (next.has(seq)) next.delete(seq);
      else next.add(seq);
      return next;
    });
  };

  const renderTargetMentions = (post: BoardPost) => {
    const targets = post.mentions
      .map((m) => (m.startsWith('@') ? m.slice(1).toLowerCase() : m.toLowerCase()))
      .filter((r) => r && r !== post.authorRole);
    if (targets.length === 0) {
      if (post.kind === 'spec' || post.seq === 1) return '@全体';
      return null;
    }
    return targets
      .slice(0, 3)
      .map((r) => {
        if (r === 'all' || r === 'at-all') return '@全体';
        const targetMem = memberMap.get(r);
        return `@${getRoleDisplayName(r, roles, targetMem?.templateRoleId)}`;
      })
      .join(' ');
  };

  const getStatusPrefix = (post: BoardPost) => {
    if (post.kind === 'spec' || post.seq === 1) {
      return { text: '[目标]', color: 'var(--md-sys-color-primary)' };
    }
    if (post.kind === 'decision') {
      if (!post.decision) {
        return { text: '[决策]', color: 'var(--md-sys-color-primary)' };
      }
      const resolved = Boolean(post.decision.resolution);
      return {
        text: resolved ? '[已拍板]' : '[待决策]',
        color: resolved
          ? 'var(--m3-status-done)'
          : 'var(--m3-status-waiting)',
      };
    }
    if (post.statusTag === 'done') {
      return { text: '[done]', color: 'var(--m3-status-done)' };
    }
    if (post.statusTag === 'approved') {
      return { text: '[approved]', color: 'var(--m3-status-done)' };
    }
    if (post.statusTag === 'changes-requested') {
      return { text: '[修订]', color: 'var(--m3-status-waiting)' };
    }
    if (post.statusTag === 'blocked') {
      return { text: '[blocked]', color: 'var(--md-sys-color-error)' };
    }
    return null;
  };

  const hasActiveFilter =
    filter.roleIds.length > 0 || filter.status !== 'all';

  useEffect(() => {
    if (readingSeq === null || onReturnToGraph) return;
    const back = (event: KeyboardEvent) => {
      if ((!event.altKey || event.key !== 'ArrowLeft') && event.key !== 'Escape') return;
      if (event.isComposing || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      event.stopPropagation();
      initialScrollRef.current = lastScrollRef.current;
      onExitReader?.();
      setReadingSeq(null);
    };
    window.addEventListener('keydown', back, true);
    return () => window.removeEventListener('keydown', back, true);
  }, [readingSeq, onReturnToGraph, onExitReader]);

  const readingPost = readingSeq === null ? null : liveBoardPosts.find((post) => post.seq === readingSeq);
  if (readingPost) {
    return <div data-testid="swarm-board-reader" className="flex min-h-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-3 border-b px-4 py-3 text-xs" style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}>
        <button type="button" onClick={() => {
          initialScrollRef.current = lastScrollRef.current;
          onExitReader?.();
          setReadingSeq(null);
        }}>← 返回看板列表</button>
        {onReturnToGraph && <button type="button" onClick={onReturnToGraph}>返回{returnLabel}</button>}
        {!isEmbedded && onSelectSeq && <button type="button" onClick={() => onSelectSeq(readingPost.seq)}>返回原消息</button>}
        <span>#{readingPost.seq} · {getRoleDisplayName(readingPost.authorRole, roles)}</span>
      </div>
      <article key={readingPost.seq} tabIndex={0} className="min-h-0 flex-1 overflow-y-auto break-words px-4 py-4 text-[13px] leading-relaxed">
        {readingPost.decision && <>
          <h3>问题</h3>
          {renderBoardFullMarkdown(readingPost.decision.question, roles, focusAndExpandBoardSeq)}
          {readingPost.decision.whyAsking && <><h3>原因</h3>{renderBoardFullMarkdown(readingPost.decision.whyAsking, roles, focusAndExpandBoardSeq)}</>}
          {readingPost.decision.options.length > 0 && <><h3>选项</h3>
            {readingPost.decision.options.map((option) => <div key={option.id}>
              <strong>{option.label}{option.recommended ? '（推荐）' : ''}</strong>
              {option.description && renderBoardFullMarkdown(option.description, roles, focusAndExpandBoardSeq)}
            </div>)}</>}
        </>}
        {readingPost.body && readingPost.body !== readingPost.decision?.question && readingPost.body !== readingPost.decision?.whyAsking &&
          renderBoardFullMarkdown(readingPost.body, roles, focusAndExpandBoardSeq)}
        {readingPost.attachments.length > 0 && <AttachmentGallery runId={run.runId} postSeq={readingPost.seq}
          attachments={readingPost.attachments} reducedMotion={reducedMotion} />}
        {onExportMarkdown && <div className="mt-3 flex gap-3">
          <button type="button" onClick={() => void exportPost(readingPost.seq, false)}>保存 Markdown</button>
          {!isEmbedded && isTauriDesktop() && <button type="button" onClick={() => void exportPost(readingPost.seq, true)}>在编辑器打开</button>}
        </div>}
        {exportNotice && <p role="status">{exportNotice}</p>}
      </article>
    </div>;
  }

  return (
    <div
      data-testid="swarm-board-tab"
      className="flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      {readingSeq !== null && !readingPost && <p role="status" className="px-4 pt-2 text-xs">
        消息 #{readingSeq} 不在当前可用记录中。<button type="button" onClick={() => { onExitReader?.(); setReadingSeq(null); }}>返回列表</button>
      </p>}
      {onReturnToGraph && <div className="flex flex-wrap items-center gap-2 break-words px-4 pt-2 text-xs">
        <button type="button" onClick={onReturnToGraph}>← 返回{returnLabel}</button>
        <span>{filter.label}{filter.cutoffSeq !== undefined ? ` · 截至 #${filter.cutoffSeq}` : ''}</span>
        {(filter.label || filter.cutoffSeq !== undefined) && <button type="button" onClick={() => onFilterChange({
          query: '', roleIds: [], label: null, status: 'all',
        })}>清除筛选</button>}
      </div>}
      {filter.taskIds && filter.fallbackRoleIds?.length ? <div className="px-4 pt-2 text-xs">
        <button type="button" onClick={() => onFilterChange({ ...filter, taskIds: undefined,
          roleIds: filter.fallbackRoleIds ?? [], fallbackRoleIds: undefined, label: '相关成员（非任务精确关联）' })}>
          按相关成员查看无法确认归属的记录
        </button>
      </div> : null}
      {exportNotice && <p role="status" className="px-4 pt-2 text-xs">{exportNotice}</p>}
      <div className="flex items-center justify-between px-4 pt-2 text-xs">
        {filter.cutoffSeq === undefined && <label><input type="checkbox" checked={follow} onChange={(event) => setFollow(event.target.checked)} /> 跟随新消息</label>}
        {unreadCount > 0 && <button type="button" onClick={() => setFollow(true)}>
          {unreadCount} 条新消息 · 回到最新
        </button>}
      </div>
      {/* Top Search & Filter Bar */}
      <div className="shrink-0 space-y-2 px-4 pb-2.5 pt-3">
        <div className="flex items-center gap-2">
          <div
            className="flex h-9 flex-1 items-center gap-2 rounded-[10px] border px-3"
            style={{
              backgroundColor: 'var(--md-sys-color-surface-container)',
              borderColor: 'var(--md-sys-color-outline-variant)',
            }}
          >
            <Search
              size={14}
              className="shrink-0"
              style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
            />
            <input
              type="text"
              value={filter.query}
              onChange={(e) =>
                onFilterChange({ ...filter, query: e.target.value })
              }
              placeholder="搜索消息、@成员或 #序号…"
              className="wb-plain-input min-w-0 flex-1 bg-transparent text-[12.5px]"
              style={{ color: 'var(--md-sys-color-on-surface)' }}
            />
            {filter.query && (
              <button
                type="button"
                onClick={() => onFilterChange({ ...filter, query: '' })}
                className="rounded p-0.5 opacity-70 hover:opacity-100"
                aria-label="清空搜索"
              >
                <X size={13} />
              </button>
            )}
          </div>

          <button
            type="button"
            onClick={() => setFilterDrawerOpen((v) => !v)}
            aria-label="筛选看板"
            aria-expanded={filterDrawerOpen}
            className="m3-interactive flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border"
            style={{
              backgroundColor:
                filterDrawerOpen || filter.status !== 'all'
                  ? 'var(--md-sys-color-secondary-container)'
                  : 'var(--md-sys-color-surface-container)',
              borderColor:
                filterDrawerOpen || filter.status !== 'all'
                  ? 'var(--md-sys-color-primary)'
                  : 'var(--md-sys-color-outline-variant)',
              color:
                filterDrawerOpen || filter.status !== 'all'
                  ? 'var(--md-sys-color-on-secondary-container)'
                  : 'var(--md-sys-color-on-surface-variant)',
            }}
          >
            <ListFilter size={15} />
          </button>
        </div>

        {/* Status Filter Pills Drawer */}
        {filterDrawerOpen && (
          <div className="flex flex-wrap items-center gap-1.5">
            {STATUS_FILTERS.map((sf) => {
              const active = filter.status === sf.id;
              return (
                <button
                  key={sf.id}
                  type="button"
                  onClick={() =>
                    onFilterChange({ ...filter, status: sf.id })
                  }
                  className="m3-interactive rounded-[8px] border px-2.5 py-1 text-[11.5px] font-medium"
                  style={{
                    backgroundColor: active
                      ? 'var(--md-sys-color-secondary-container)'
                      : 'var(--md-sys-color-surface-container-low)',
                    borderColor: active
                      ? 'var(--md-sys-color-primary)'
                      : 'var(--md-sys-color-outline-variant)',
                    color: active
                      ? 'var(--md-sys-color-on-secondary-container)'
                      : 'var(--md-sys-color-on-surface-variant)',
                  }}
                >
                  {sf.label}
                </button>
              );
            })}
          </div>
        )}

        {/* Active Context Filter Chip */}
        {hasActiveFilter && (
          <div className="flex flex-wrap items-center gap-1.5">
            {filter.roleIds.length > 0 && (
              <span
                className="inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[11.5px] font-medium"
                style={{
                  backgroundColor: 'var(--md-sys-color-primary-container)',
                  color: 'var(--md-sys-color-on-primary-container)',
                }}
              >
                <span className="max-w-[240px] truncate">
                  {filter.label ||
                    filter.roleIds
                      .map((r) => getRoleDisplayName(r, roles))
                      .join('、')}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onFilterChange({ ...filter, roleIds: [], label: null })
                  }
                  className="hover:opacity-80"
                  aria-label="清除成员筛选"
                >
                  <X size={12} />
                </button>
              </span>
            )}

            {filter.status !== 'all' && !filterDrawerOpen && (
              <span
                className="inline-flex items-center gap-1.5 rounded-[8px] px-2.5 py-1 text-[11.5px] font-medium"
                style={{
                  backgroundColor: 'var(--md-sys-color-secondary-container)',
                  color: 'var(--md-sys-color-on-secondary-container)',
                }}
              >
                <span>
                  {STATUS_FILTERS.find((s) => s.id === filter.status)?.label}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    onFilterChange({ ...filter, status: 'all' })
                  }
                  className="hover:opacity-80"
                  aria-label="清除状态筛选"
                >
                  <X size={12} />
                </button>
              </span>
            )}
          </div>
        )}
      </div>

      {/* Flat Hairline-Divided Board Feed */}
      <div ref={(element) => {
        feedRef.current = element;
        if (element && initialScrollRef.current) {
          element.scrollTop = initialScrollRef.current;
          initialScrollRef.current = 0;
        }
      }} onScroll={(event) => {
        const el = event.currentTarget;
        lastScrollRef.current = el.scrollTop;
        if (el.scrollHeight - el.scrollTop - el.clientHeight > 80 && follow) setFollow(false);
        onViewChange?.({ scrollTop: el.scrollTop, follow, seenSeq });
      }} className="flex-1 overflow-y-auto px-4 pb-6">
        {filteredPosts.length === 0 ? (
          <div
            className="py-12 text-center text-[12.5px]"
            style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
          >
            暂无匹配的看板记录
          </div>
        ) : (
          <div
            className="divide-y"
            style={{ borderColor: 'var(--md-sys-color-outline-variant)' }}
          >
            {filteredPosts.map((post) => {
              const member = memberMap.get(post.authorRole);
              const isUser = post.authorRole === 'user';
              const isSystem = post.authorRole === 'system';
              const authorLabel = isUser
                ? '@你'
                : isSystem
                  ? '系统'
                  : `@${getRoleDisplayName(
                      post.authorRole,
                      roles,
                      member?.templateRoleId,
                    )}`;
              const targetStr = renderTargetMentions(post);
              const isExpanded = expandedSeqs.has(post.seq);

              return (
                <BoardVisibleRow key={post.seq} root={feedRef} registry={rowRegistry}
                  heights={rowHeightsRef.current} seq={post.seq} pinned={isExpanded || !optimizeRows}
                  render={() => {
                    const prefix = getStatusPrefix(post);
                    const cleaned = cleanHumanBriefText(post.body);
                    const isLong =
                      post.kind === 'decision' || cleaned.length > 180 ||
                      cleaned.split('\n').length > 4 ||
                      /(?:^|\n)\s*```|<details[\s>]/i.test(cleaned);
                    const previewCopy = post.summary?.trim() ||
                      (isLong ? extractHumanBrief(cleaned, 4, 240) : cleaned);
                    return <article
                  data-board-seq={post.seq}
                  className="group rounded-[10px] px-2 py-3.5 transition-colors"
                  style={{
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    backgroundColor: 'transparent',
                    opacity: post.supersededBySeq !== null ? 0.6 : 1,
                  }}
                >
                  {!follow && post.seq === firstNewSeq &&
                    <div className="mb-2 text-center text-xs" role="separator">新消息</div>}
                  <div className="flex items-start gap-2.5">
                    <SquareBotAvatar
                      client={member?.effectiveClient ?? 'antigravity'}
                      avatarUrl={
                        isUser
                          ? userAvatarUrl
                          : getRoleAvatarUrl(
                              post.authorRole,
                              roles,
                              member?.templateRoleId,
                            )
                      }
                      monogram={isUser ? '你' : isSystem ? '系' : undefined}
                      name={authorLabel}
                      size={28}
                      botSize={17}
                      radius={8}
                      activity="idle"
                      isLight={isLight}
                      reducedMotion={reducedMotion}
                      className="mt-0.5"
                    />

                    <div className="min-w-0 flex-1">
                      {/* Header Row: @sender -> @targets   #seq · timestamp */}
                      <div className="flex items-center justify-between gap-2 text-[12px]">
                        <div className="flex min-w-0 items-center gap-1 truncate">
                          <span
                            className="truncate font-semibold"
                            style={{ color: 'var(--md-sys-color-on-surface)' }}
                          >
                            {authorLabel}
                          </span>
                          {targetStr && (
                            <>
                              <ArrowRight
                                size={11}
                                className="shrink-0 opacity-65"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                              />
                              <span
                                className="truncate"
                                style={{
                                  color:
                                    'var(--md-sys-color-on-surface-variant)',
                                }}
                              >
                                {targetStr}
                              </span>
                            </>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              if (isEmbedded) {
                                focusAndExpandBoardSeq(post.seq);
                              }
                              onSelectSeq?.(post.seq);
                            }}
                            className="wb-mono inline-flex items-center gap-1 text-[11px] hover:underline"
                            style={{
                              color: 'var(--md-sys-color-on-surface-variant)',
                            }}
                            title={
                              isEmbedded
                                ? `展开并定位看板记录 #${post.seq}`
                                : '在左侧对话中定位此条消息'
                            }
                          >
                            <span>#{post.seq}</span>
                            <span>·</span>
                            <span>{formatBoardTimestamp(post.createdAtMs)}</span>
                            {!isEmbedded && (
                              <ExternalLink
                                size={10}
                                className="opacity-0 transition-opacity group-hover:opacity-80"
                              />
                            )}
                          </button>
                        </div>
                      </div>

                      {/* Body Preview / Structured Full Markdown */}
                      <div
                        onClick={
                          isLong && !isExpanded
                            ? () => toggleExpanded(post.seq)
                            : undefined
                        }
                        className={`mt-1 break-words text-[12.5px] leading-[1.55] ${
                          !isExpanded ? 'line-clamp-4' : ''
                        } ${isLong && !isExpanded ? 'cursor-pointer' : ''}`}
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                      >
                        {prefix && !isExpanded && (
                          <span
                            className="wb-mono mr-1.5 font-semibold"
                            style={{ color: prefix.color }}
                          >
                            {prefix.text}
                          </span>
                        )}
                        {isExpanded ? (
                          <div>
                            {post.decision && <>
                              <strong>问题</strong>
                              {renderBoardFullMarkdown(post.decision.question, roles, focusAndExpandBoardSeq)}
                              {post.decision.whyAsking && <><strong>原因</strong>{renderBoardFullMarkdown(post.decision.whyAsking, roles, focusAndExpandBoardSeq)}</>}
                              {post.decision.options.length > 0 && <><strong>选项</strong>
                                {post.decision.options.map((option) => <div key={option.id}>
                                  <b>{option.label}{option.recommended ? '（推荐）' : ''}</b>
                                  {option.description && renderBoardFullMarkdown(option.description, roles, focusAndExpandBoardSeq)}
                                </div>)}</>}
                            </>}
                            {post.body && post.body !== post.decision?.question && post.body !== post.decision?.whyAsking &&
                              renderBoardFullMarkdown(post.body, roles, focusAndExpandBoardSeq)}
                            {onExportMarkdown && <div className="mt-2 flex gap-3">
                              <button type="button" onClick={() => void exportPost(post.seq, false)}>保存 Markdown</button>
                              {!isEmbedded && <button type="button" onClick={() => void exportPost(post.seq, true)}>在编辑器打开</button>}
                            </div>}
                          </div>
                        ) : (
                          renderCleanBriefBody(
                            post.decision ? `${post.decision.question} ${post.decision.whyAsking}` : previewCopy,
                            roles,
                            false,
                            focusAndExpandBoardSeq,
                          )
                        )}
                      </div>

                      {post.attachments.length > 0 && (
                        <AttachmentGallery
                          key={`${run.runId}:${post.seq}`}
                          runId={run.runId}
                          postSeq={post.seq}
                          attachments={post.attachments}
                          compact
                          reducedMotion={reducedMotion}
                        />
                      )}

                      <button type="button" className="mt-1.5 mr-3 text-[11px] font-medium"
                        style={{ color: 'var(--md-sys-color-primary)' }}
                        onClick={() => { setFollow(false); setReadingSeq(post.seq); }}>独立阅读</button>
                      {isLong && (
                        <button
                          type="button"
                          onClick={() => toggleExpanded(post.seq)}
                          className="mt-1.5 text-[11px] font-medium"
                          style={{ color: 'var(--md-sys-color-primary)' }}
                        >
                          {isExpanded ? '收起完整详情' : '展开全文'}
                        </button>
                      )}
                    </div>
                  </div>
                </article>;
                  }} />
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
