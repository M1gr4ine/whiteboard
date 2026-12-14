import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Code2,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  GitCompare,
  Image as ImageIcon,
  Link2,
  Loader2,
  X,
} from 'lucide-react';
import type { BoardAttachment } from '@whiteboard/protocol';
import { formatByteSize } from '../../api/format';
import { safeCopyToClipboard } from '../../api/safeStorage';
import {
  useBoardTransport,
  type BoardDataTransport,
  type FetchedAttachmentContent,
} from '../../api/transport';

export interface AttachmentGalleryProps {
  runId: string;
  postSeq?: number;
  attachments: readonly BoardAttachment[];
  isOnPrimaryContainer?: boolean;
  compact?: boolean;
  reducedMotion: boolean;
  transport?: BoardDataTransport;
}

const MAX_INLINE_PREVIEW_BYTES = 2 * 1024 * 1024;
const mcpAttachmentCache = new Map<string, FetchedAttachmentContent>();

function cacheAttachment(
  key: string,
  value: FetchedAttachmentContent,
): FetchedAttachmentContent {
  if (mcpAttachmentCache.size >= 64) {
    const oldest = mcpAttachmentCache.keys().next().value;
    if (oldest) mcpAttachmentCache.delete(oldest);
  }
  mcpAttachmentCache.set(key, value);
  return value;
}

export function resolveAttachmentUrl(
  runId: string,
  att: BoardAttachment,
  postSeq?: number,
): string | null {
  if (att.url?.trim()) return att.url.trim();
  const rel = att.relPath ?? att.path;
  if (
    rel &&
    rel.startsWith(`.whiteboard/attachments/${runId}/`)
  ) {
    const base = `/api/runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(att.id)}`;
    return postSeq !== undefined
      ? `${base}?postSeq=${encodeURIComponent(String(postSeq))}`
      : base;
  }
  if (
    postSeq !== undefined &&
    isImageAttachment(att) &&
    rel &&
    !rel.toLowerCase().startsWith('.whiteboard/')
  ) {
    return `/api/runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(att.id)}?postSeq=${encodeURIComponent(String(postSeq))}`;
  }
  return null;
}

export function isImageAttachment(att: BoardAttachment): boolean {
  if (att.kind === 'image') return true;
  if (att.mimeType && att.mimeType.toLowerCase().startsWith('image/')) {
    return true;
  }
  return false;
}

export function AttachmentGallery({
  runId,
  postSeq,
  attachments,
  isOnPrimaryContainer = false,
  compact = false,
  reducedMotion,
  transport: explicitTransport,
}: AttachmentGalleryProps) {
  const ctxTransport = useBoardTransport();
  const transport = explicitTransport ?? ctxTransport;
  const isMcpApp = transport.mode === 'mcp-app';
  const scopeKey = `${runId}:${postSeq ?? ''}`;

  const [lightboxState, setLightboxState] = useState<{
    scope: string;
    idx: number;
  } | null>(null);
  const [snippetModalState, setSnippetModalState] = useState<{
    scope: string;
    att: BoardAttachment;
  } | null>(null);
  const [snippetText, setSnippetText] = useState<string>('');
  const [snippetRelPath, setSnippetRelPath] = useState<string | null>(null);
  const [snippetTruncated, setSnippetTruncated] = useState<boolean>(false);
  const [loadingSnippet, setLoadingSnippet] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [mcpImages, setMcpImages] = useState<
    Record<string, FetchedAttachmentContent | 'error'>
  >({});
  const snippetRequestSeqRef = useRef(0);
  const activeScopeRef = useRef(scopeKey);
  activeScopeRef.current = scopeKey;

  const lightboxIdx =
    lightboxState?.scope === scopeKey ? lightboxState.idx : null;
  const snippetModalAtt =
    snippetModalState?.scope === scopeKey ? snippetModalState.att : null;

  const setLightboxIdx = (
    next: number | null | ((prev: number | null) => number | null),
  ) => {
    setLightboxState((prev) => {
      const current = prev?.scope === scopeKey ? prev.idx : null;
      const resolved = typeof next === 'function' ? next(current) : next;
      return resolved === null ? null : { scope: scopeKey, idx: resolved };
    });
  };

  // Reset transient modal/request state whenever runId or postSeq changes (#51 P2)
  useEffect(() => {
    snippetRequestSeqRef.current += 1;
    setLightboxState(null);
    setSnippetModalState(null);
    setSnippetText('');
    setSnippetRelPath(null);
    setSnippetTruncated(false);
    setLoadingSnippet(false);
    setCopiedKey(null);
  }, [scopeKey]);

  const closeSnippetModal = () => {
    snippetRequestSeqRef.current += 1;
    setLoadingSnippet(false);
    setSnippetModalState(null);
  };

  // In MCP App iframe mode, lazily pull inline `data:` URLs for images <= 2 MiB
  useEffect(() => {
    if (!isMcpApp) return;
    let cancelled = false;
    for (const att of attachments) {
      if (!isImageAttachment(att)) continue;
      if (att.url?.startsWith('data:')) continue;
      if (att.sizeBytes && att.sizeBytes > MAX_INLINE_PREVIEW_BYTES) continue;

      const cacheKey = `${runId}:${postSeq ?? ''}:${att.id}`;
      const cached = mcpAttachmentCache.get(cacheKey);
      if (cached) {
        setMcpImages((prev) =>
          prev[cacheKey] ? prev : { ...prev, [cacheKey]: cached },
        );
        continue;
      }

      void transport
        .fetchAttachment(runId, att.id, att, postSeq)
        .then((fetched) => {
          cacheAttachment(cacheKey, fetched);
          if (!cancelled && activeScopeRef.current === scopeKey) {
            setMcpImages((prev) => ({ ...prev, [cacheKey]: fetched }));
          }
        })
        .catch(() => {
          if (!cancelled && activeScopeRef.current === scopeKey) {
            setMcpImages((prev) => ({ ...prev, [cacheKey]: 'error' }));
          }
        });
    }
    return () => {
      cancelled = true;
    };
  }, [attachments, isMcpApp, postSeq, runId, scopeKey, transport]);

  const imageItems: Array<{ att: BoardAttachment; src: string }> = [];
  const otherItems: BoardAttachment[] = [];

  for (const att of attachments) {
    if (isImageAttachment(att)) {
      if (att.url?.startsWith('data:')) {
        imageItems.push({ att, src: att.url });
        continue;
      }
      if (!isMcpApp) {
        const direct = resolveAttachmentUrl(runId, att, postSeq);
        if (direct) {
          imageItems.push({ att, src: direct });
          continue;
        }
      } else {
        const state = mcpImages[`${runId}:${postSeq ?? ''}:${att.id}`];
        if (state && state !== 'error' && state.dataUrl) {
          imageItems.push({ att, src: state.dataUrl });
          continue;
        }
        const tooBig =
          Boolean(att.sizeBytes && att.sizeBytes > MAX_INLINE_PREVIEW_BYTES) ||
          (state && state !== 'error' && Boolean(state.truncated));
        if (!tooBig && state !== 'error' && !state) {
          // Still loading in MCP App mode — keep placeholder in image grid
          imageItems.push({ att, src: '' });
          continue;
        }
      }
    }
    otherItems.push(att);
  }

  const readyImageItems = imageItems.filter((item) => Boolean(item.src));

  // Keyboard navigation for pure-GPU Image Lightbox & Snippet Dialog
  useEffect(() => {
    if (lightboxIdx === null && !snippetModalAtt) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxIdx(null);
        closeSnippetModal();
        return;
      }
      if (lightboxIdx !== null && readyImageItems.length > 1) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setLightboxIdx(
            (i) =>
              ((i ?? 0) - 1 + readyImageItems.length) % readyImageItems.length,
          );
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setLightboxIdx((i) => ((i ?? 0) + 1) % readyImageItems.length);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxIdx, snippetModalAtt, readyImageItems.length]);

  const triggerCopy = async (key: string, text: string): Promise<boolean> => {
    const ok = await safeCopyToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    }
    return ok;
  };

  const openSnippetOrAttachmentModal = async (att: BoardAttachment) => {
    const reqSeq = ++snippetRequestSeqRef.current;
    const reqScope = scopeKey;
    const isCurrentReq = () =>
      activeScopeRef.current === reqScope &&
      snippetRequestSeqRef.current === reqSeq;

    const fallbackPath = att.relPath || att.path || null;
    const lineSuffix = att.lineRange
      ? `:${att.lineRange[0]}-${att.lineRange[1]}`
      : '';
    setSnippetModalState({ scope: reqScope, att });
    setSnippetRelPath(fallbackPath ? `${fallbackPath}${lineSuffix}` : null);
    setSnippetTruncated(false);
    setLoadingSnippet(false);

    if (att.content) {
      setSnippetText(att.content);
      return;
    }

    const initialPreview = att.preview ?? '';
    setSnippetText(initialPreview);

    const cacheKey = `${runId}:${postSeq ?? ''}:${att.id}`;
    const cached = isMcpApp ? mcpAttachmentCache.get(cacheKey) : undefined;
    if (cached) {
      setSnippetRelPath(
        cached.workspaceRelPath
          ? `${cached.workspaceRelPath}${lineSuffix}`
          : fallbackPath
            ? `${fallbackPath}${lineSuffix}`
            : null,
      );
      setSnippetTruncated(Boolean(cached.truncated));
      if (cached.textContent !== undefined) {
        setSnippetText(cached.textContent);
      } else if (cached.kind === 'binary') {
        setSnippetText(
          cached.truncated
            ? `该文件体积超过 2 MB 内联预览上限，请在工作区直接打开：\n${cached.workspaceRelPath || fallbackPath || att.label}`
            : `二进制附件不支持文本预览，工作区路径：\n${cached.workspaceRelPath || fallbackPath || att.label}`,
        );
      }
      return;
    }

    const canFetch = isMcpApp || Boolean(resolveAttachmentUrl(runId, att, postSeq));
    if (!canFetch) {
      if (!initialPreview && fallbackPath) {
        setSnippetText(`工作区文件路径：\n${fallbackPath}${lineSuffix}`);
      }
      return;
    }

    setLoadingSnippet(true);
    try {
      const fetched = await transport.fetchAttachment(
        runId,
        att.id,
        att,
        postSeq,
      );
      if (isMcpApp) {
        cacheAttachment(cacheKey, fetched);
      }
      if (fetched.kind === 'image' && fetched.dataUrl) {
        if (activeScopeRef.current === reqScope) {
          setMcpImages((prev) => ({ ...prev, [cacheKey]: fetched }));
        }
        if (isCurrentReq()) {
          setSnippetModalState(null);
        }
        return;
      }
      if (!isCurrentReq()) {
        return;
      }
      if (fetched.workspaceRelPath) {
        setSnippetRelPath(`${fetched.workspaceRelPath}${lineSuffix}`);
      }
      setSnippetTruncated(Boolean(fetched.truncated));
      if (fetched.textContent !== undefined) {
        setSnippetText(fetched.textContent);
      } else {
        setSnippetText(
          fetched.truncated
            ? `该文件体积超过 2 MB 内联预览上限，请在工作区查看：\n${fetched.workspaceRelPath || fallbackPath || att.label}`
            : `此文件为二进制格式，不支持内联文本预览。\n工作区路径：${fetched.workspaceRelPath || fallbackPath || att.label}`,
        );
      }
    } catch {
      if (isCurrentReq() && !initialPreview && fallbackPath) {
        setSnippetText(`工作区文件路径：\n${fallbackPath}${lineSuffix}`);
      }
    } finally {
      if (isCurrentReq()) {
        setLoadingSnippet(false);
      }
    }
  };

  if (attachments.length === 0) return null;

  const activeLightbox =
    lightboxIdx !== null ? readyImageItems[lightboxIdx] ?? null : null;

  return (
    <div className={compact ? 'mt-2 space-y-1.5' : 'mt-2 space-y-2'}>
      {/* Image Thumbnail Grid */}
      {imageItems.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {imageItems.map((item) => {
            const single = imageItems.length === 1 && !compact;
            const readyIdx = item.src
              ? readyImageItems.findIndex((r) => r.att.id === item.att.id)
              : -1;
            return (
              <button
                key={item.att.id}
                type="button"
                disabled={!item.src}
                data-testid={`attachment-image-${item.att.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (readyIdx >= 0) {
                    setLightboxIdx(readyIdx);
                  }
                }}
                className="m3-interactive group relative flex items-center justify-center overflow-hidden border text-left disabled:cursor-wait"
                style={{
                  borderRadius: compact ? '8px' : '12px',
                  width:
                    !item.src || !single
                      ? compact
                        ? '84px'
                        : '112px'
                      : 'auto',
                  maxWidth: single ? '248px' : undefined,
                  height:
                    !item.src || !single
                      ? compact
                        ? '64px'
                        : '84px'
                      : 'auto',
                  maxHeight: single ? '180px' : undefined,
                  borderColor: isOnPrimaryContainer
                    ? 'rgb(0 0 0 / 0.14)'
                    : 'var(--md-sys-color-outline-variant)',
                  backgroundColor:
                    'var(--md-sys-color-surface-container-lowest)',
                }}
                title={`${item.att.label}${
                  item.att.sizeBytes
                    ? ` (${formatByteSize(item.att.sizeBytes)})`
                    : ''
                }${item.src ? ' · 点击放大预览' : ' · 正在加载预览…'}`}
              >
                {item.src ? (
                  <img
                    src={item.src}
                    alt={item.att.label}
                    loading="lazy"
                    className={
                      single
                        ? 'block max-h-[180px] max-w-[248px] object-contain'
                        : 'h-full w-full object-cover'
                    }
                  />
                ) : (
                  <div
                    className="flex flex-col items-center gap-1 px-2 text-center text-[10.5px]"
                    style={{ color: 'var(--md-sys-color-on-surface-variant)' }}
                  >
                    <Loader2 size={14} className="wb-animate-spin" />
                    <span className="max-w-full truncate">
                      {item.att.label || '图片加载中'}
                    </span>
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* File / Snippet / Diff / Link Chips */}
      {otherItems.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {otherItems.map((att) => {
            const downloadUrl = !isMcpApp
              ? resolveAttachmentUrl(runId, att, postSeq)
              : null;
            const pathRef = att.path || att.relPath || '';
            const lineSuffix = att.lineRange
              ? `:${att.lineRange[0]}-${att.lineRange[1]}`
              : '';
            const sizeLabel = formatByteSize(att.sizeBytes);
            const isCopied = copiedKey === att.id;
            const isSnippetLike =
              att.kind === 'snippet' || Boolean(att.content || att.preview);

            const Icon =
              att.kind === 'snippet'
                ? Code2
                : att.kind === 'diff'
                  ? GitCompare
                  : att.kind === 'link'
                    ? Link2
                    : isImageAttachment(att)
                      ? ImageIcon
                      : pathRef.match(/\.(ts|tsx|js|jsx|rs|py|json|css|md|sql)$/i)
                        ? FileCode2
                        : FileText;

            return (
              <button
                key={att.id}
                type="button"
                data-testid={`attachment-chip-${att.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  if (att.kind === 'link' && att.url) {
                    if (!isMcpApp) {
                      window.open(att.url, '_blank', 'noopener,noreferrer');
                    } else {
                      void triggerCopy(att.id, att.url);
                    }
                    return;
                  }
                  if (isMcpApp) {
                    void openSnippetOrAttachmentModal(att);
                    return;
                  }
                  if (isSnippetLike) {
                    void openSnippetOrAttachmentModal(att);
                  } else if (downloadUrl && !att.path) {
                    const a = document.createElement('a');
                    a.href = downloadUrl;
                    a.download = att.label || 'attachment';
                    a.click();
                  } else if (pathRef) {
                    void triggerCopy(att.id, `${pathRef}${lineSuffix}`);
                  }
                }}
                className="m3-interactive inline-flex max-w-full items-center gap-1.5 border px-2.5 py-1 text-left text-[12px]"
                style={{
                  borderRadius: '10px',
                  backgroundColor: isOnPrimaryContainer
                    ? 'rgb(0 0 0 / 0.1)'
                    : 'var(--md-sys-color-surface-container)',
                  borderColor: isOnPrimaryContainer
                    ? 'rgb(0 0 0 / 0.14)'
                    : 'var(--md-sys-color-outline-variant)',
                  color: isOnPrimaryContainer
                    ? 'var(--md-sys-color-on-primary-container)'
                    : 'var(--md-sys-color-on-surface)',
                }}
                title={
                  isMcpApp
                    ? `${att.label || pathRef} · 点击预览或查看工作区路径`
                    : isSnippetLike
                      ? `${att.label} · 点击查看完整片段`
                      : downloadUrl && !att.path
                        ? `${att.label} · 点击下载附件`
                        : pathRef
                          ? `${pathRef}${lineSuffix} · 点击复制路径`
                          : att.label
                }
              >
                {isCopied ? (
                  <Check
                    size={13}
                    className="shrink-0"
                    style={{ color: 'var(--m3-status-done)' }}
                  />
                ) : (
                  <Icon
                    size={13}
                    className="shrink-0 opacity-80"
                    style={{
                      color: isOnPrimaryContainer
                        ? 'var(--md-sys-color-on-primary-container)'
                        : 'var(--md-sys-color-primary)',
                    }}
                  />
                )}
                <span className="max-w-[200px] truncate font-medium">
                  {att.label || pathRef}
                </span>
                {lineSuffix && (
                  <span className="wb-mono shrink-0 text-[11px] opacity-75">
                    {lineSuffix}
                  </span>
                )}
                {sizeLabel && (
                  <span className="wb-mono shrink-0 text-[10.5px] opacity-70">
                    {sizeLabel}
                  </span>
                )}
                {att.kind === 'link' && (
                  <ExternalLink size={11} className="shrink-0 opacity-70" />
                )}
              </button>
            );
          })}
        </div>
      )}

      {/* Pure GPU Image Lightbox (opacity + scale ONLY — zero filter/backdrop-filter) */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {activeLightbox && (
              <div
                className="fixed inset-0 z-[80] flex flex-col items-center justify-center p-6"
                role="dialog"
                aria-modal="true"
                aria-label={`预览图片 ${activeLightbox.att.label}`}
                data-testid="attachment-lightbox"
              >
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: reducedMotion ? 0 : 0.16 }}
                  onClick={() => setLightboxIdx(null)}
                  className="absolute inset-0"
                  style={{ backgroundColor: 'rgb(0 0 0 / 0.82)' }}
                />

                {/* Top Controls */}
                <div className="relative z-10 mb-3 flex w-full max-w-[960px] items-center justify-between gap-3 text-white">
                  <div className="flex min-w-0 items-center gap-2 text-[13px]">
                    <span className="truncate font-medium">
                      {activeLightbox.att.label}
                    </span>
                    {activeLightbox.att.sizeBytes ? (
                      <span className="wb-mono shrink-0 text-[11.5px] opacity-75">
                        {formatByteSize(activeLightbox.att.sizeBytes)}
                      </span>
                    ) : null}
                    {readyImageItems.length > 1 && lightboxIdx !== null && (
                      <span className="wb-mono shrink-0 rounded-[8px] bg-white/15 px-2 py-0.5 text-[11px]">
                        {lightboxIdx + 1} / {readyImageItems.length}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    {activeLightbox.att.relPath || activeLightbox.att.path ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void triggerCopy(
                            '__lightbox_path__',
                            activeLightbox.att.relPath ||
                              activeLightbox.att.path ||
                              '',
                          );
                        }}
                        className="m3-interactive inline-flex h-9 items-center gap-1.5 rounded-[18px] bg-white/15 px-3.5 text-[12px] font-medium text-white hover:bg-white/25"
                      >
                        {copiedKey === '__lightbox_path__' ? (
                          <>
                            <Check size={14} />
                            <span>已复制路径</span>
                          </>
                        ) : (
                          <>
                            <Copy size={14} />
                            <span>复制路径</span>
                          </>
                        )}
                      </button>
                    ) : null}
                    {!isMcpApp && (
                      <a
                        href={activeLightbox.src}
                        download={activeLightbox.att.label || 'image'}
                        onClick={(e) => e.stopPropagation()}
                        className="m3-interactive inline-flex h-9 items-center gap-1.5 rounded-[18px] bg-white/15 px-3.5 text-[12.5px] font-medium text-white hover:bg-white/25"
                      >
                        <Download size={14} />
                        <span>下载</span>
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => setLightboxIdx(null)}
                      className="m3-interactive flex h-9 w-9 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
                      aria-label="关闭预览"
                    >
                      <X size={18} />
                    </button>
                  </div>
                </div>

                {/* Image Stage */}
                <motion.div
                  key={activeLightbox.att.id}
                  initial={
                    reducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.96 }
                  }
                  animate={{ opacity: 1, scale: 1 }}
                  exit={
                    reducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.97 }
                  }
                  transition={{
                    duration: reducedMotion ? 0 : 0.18,
                    ease: [0.22, 1, 0.36, 1],
                  }}
                  className="relative z-10 flex max-h-[82vh] max-w-[92vw] items-center justify-center"
                >
                  {readyImageItems.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setLightboxIdx(
                          (i) =>
                            ((i ?? 0) - 1 + readyImageItems.length) %
                            readyImageItems.length,
                        );
                      }}
                      className="m3-interactive mr-3 flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
                      aria-label="上一张"
                    >
                      <ChevronLeft size={20} />
                    </button>
                  )}

                  <img
                    src={activeLightbox.src}
                    alt={activeLightbox.att.label}
                    className="max-h-[80vh] max-w-[82vw] rounded-[14px] object-contain"
                    style={{ boxShadow: 'var(--md-sys-elevation-level3)' }}
                  />

                  {readyImageItems.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setLightboxIdx(
                          (i) => ((i ?? 0) + 1) % readyImageItems.length,
                        );
                      }}
                      className="m3-interactive ml-3 flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
                      aria-label="下一张"
                    >
                      <ChevronRight size={20} />
                    </button>
                  )}
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body,
        )}

      {/* Pure GPU Snippet / Text Attachment Viewer Dialog */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {snippetModalAtt && (
              <div
                className="fixed inset-0 z-[80] flex items-center justify-center p-4"
                role="dialog"
                aria-modal="true"
                aria-label={snippetModalAtt.label}
                data-testid="attachment-snippet-dialog"
              >
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: reducedMotion ? 0 : 0.15 }}
                  onClick={closeSnippetModal}
                  className="absolute inset-0 bg-black/55"
                />

                <motion.div
                  initial={
                    reducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.96, y: 6 }
                  }
                  animate={{ opacity: 1, scale: 1, y: 0 }}
                  exit={
                    reducedMotion
                      ? { opacity: 0 }
                      : { opacity: 0, scale: 0.97, y: 4 }
                  }
                  transition={{
                    duration: reducedMotion ? 0 : 0.18,
                    ease: [0.22, 1, 0.36, 1],
                  }}
                  className="relative z-10 flex max-h-[82vh] w-full max-w-[720px] flex-col overflow-hidden border"
                  style={{
                    borderRadius: '20px',
                    backgroundColor:
                      'var(--md-sys-color-surface-container-high)',
                    borderColor: 'var(--md-sys-color-outline-variant)',
                    color: 'var(--md-sys-color-on-surface)',
                    boxShadow: 'var(--md-sys-elevation-level3)',
                  }}
                >
                  <div
                    className="flex items-center justify-between gap-3 border-b px-5 py-3.5"
                    style={{
                      borderColor: 'var(--md-sys-color-outline-variant)',
                    }}
                  >
                    <div className="flex min-w-0 items-center gap-2">
                      <Code2
                        size={16}
                        className="shrink-0"
                        style={{ color: 'var(--md-sys-color-primary)' }}
                      />
                      <span className="truncate text-[14px] font-medium">
                        {snippetModalAtt.label}
                      </span>
                      {snippetModalAtt.sizeBytes ? (
                        <span
                          className="wb-mono shrink-0 text-[11.5px]"
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          {formatByteSize(snippetModalAtt.sizeBytes)}
                        </span>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-2">
                      {snippetRelPath && (
                        <button
                          type="button"
                          onClick={() =>
                            void triggerCopy('__modal_path__', snippetRelPath)
                          }
                          className="m3-interactive inline-flex h-8 items-center gap-1.5 rounded-[16px] px-3 text-[12px] font-medium"
                          style={{
                            backgroundColor:
                              'var(--md-sys-color-surface-container)',
                            color: 'var(--md-sys-color-on-surface)',
                          }}
                        >
                          {copiedKey === '__modal_path__' ? (
                            <>
                              <Check size={13} />
                              <span>已复制路径</span>
                            </>
                          ) : (
                            <>
                              <Copy size={13} />
                              <span>复制路径</span>
                            </>
                          )}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          void triggerCopy('__modal__', snippetText)
                        }
                        className="m3-interactive inline-flex h-8 items-center gap-1.5 rounded-[16px] px-3 text-[12px] font-medium"
                        style={{
                          backgroundColor:
                            'var(--md-sys-color-secondary-container)',
                          color: 'var(--md-sys-color-on-secondary-container)',
                        }}
                      >
                        {copiedKey === '__modal__' ? (
                          <>
                            <Check size={13} />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy size={13} />
                            <span>复制内容</span>
                          </>
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={closeSnippetModal}
                        className="m3-interactive flex h-8 w-8 items-center justify-center rounded-full"
                        style={{
                          color: 'var(--md-sys-color-on-surface-variant)',
                        }}
                        aria-label="关闭"
                      >
                        <X size={17} />
                      </button>
                    </div>
                  </div>

                  {(snippetRelPath || snippetTruncated) && (
                    <div
                      className="flex flex-wrap items-center justify-between gap-2 border-b px-5 py-2 text-[11.5px]"
                      style={{
                        backgroundColor: 'var(--md-sys-color-surface-container)',
                        borderColor: 'var(--md-sys-color-outline-variant)',
                        color: 'var(--md-sys-color-on-surface-variant)',
                      }}
                    >
                      {snippetRelPath ? (
                        <span className="wb-mono select-all break-all">
                          工作区路径：{snippetRelPath}
                        </span>
                      ) : null}
                      {snippetTruncated ? (
                        <span style={{ color: 'var(--m3-status-waiting)' }}>
                          内联预览已限制在 2 MB 以内
                        </span>
                      ) : null}
                    </div>
                  )}

                  <div
                    className="flex-1 overflow-auto p-4"
                    style={{
                      backgroundColor:
                        'var(--md-sys-color-surface-container-lowest)',
                    }}
                  >
                    {loadingSnippet ? (
                      <div className="flex items-center gap-2 py-6 text-[12.5px]">
                        <Loader2
                          size={15}
                          className="wb-animate-spin"
                          style={{ color: 'var(--md-sys-color-primary)' }}
                        />
                        <span
                          style={{
                            color: 'var(--md-sys-color-on-surface-variant)',
                          }}
                        >
                          正在读取附件内容…
                        </span>
                      </div>
                    ) : (
                      <pre
                        className="wb-mono m-0 whitespace-pre-wrap break-words text-[12.5px] leading-relaxed"
                        style={{ color: 'var(--md-sys-color-on-surface)' }}
                      >
                        {snippetText || '（暂无可预览内容）'}
                      </pre>
                    )}
                  </div>
                </motion.div>
              </div>
            )}
          </AnimatePresence>,
          document.body,
        )}
    </div>
  );
}
