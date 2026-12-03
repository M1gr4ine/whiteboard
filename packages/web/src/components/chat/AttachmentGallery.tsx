import { useEffect, useState } from 'react';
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
  Link2,
  Loader2,
  X,
} from 'lucide-react';
import type { BoardAttachment } from '@whiteboard/protocol';
import { whiteboardApi } from '../../api/client';
import { formatByteSize } from '../../api/format';

export interface AttachmentGalleryProps {
  runId: string;
  attachments: readonly BoardAttachment[];
  isOnPrimaryContainer?: boolean;
  compact?: boolean;
  reducedMotion: boolean;
}

export function resolveAttachmentUrl(
  runId: string,
  att: BoardAttachment,
): string | null {
  if (att.url?.trim()) return att.url.trim();
  if (
    att.relPath &&
    att.relPath.startsWith(`.whiteboard/attachments/${runId}/`)
  ) {
    return `/api/runs/${encodeURIComponent(runId)}/attachments/${encodeURIComponent(att.id)}`;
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
  attachments,
  isOnPrimaryContainer = false,
  compact = false,
  reducedMotion,
}: AttachmentGalleryProps) {
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const [snippetModalAtt, setSnippetModalAtt] =
    useState<BoardAttachment | null>(null);
  const [snippetText, setSnippetText] = useState<string>('');
  const [loadingSnippet, setLoadingSnippet] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const imageItems = attachments
    .map((att) => ({
      att,
      src: isImageAttachment(att) ? resolveAttachmentUrl(runId, att) : null,
    }))
    .filter((item): item is { att: BoardAttachment; src: string } =>
      Boolean(item.src),
    );

  const otherItems = attachments.filter(
    (att) => !(isImageAttachment(att) && resolveAttachmentUrl(runId, att)),
  );

  // Keyboard navigation for pure-GPU Image Lightbox & Snippet Dialog
  useEffect(() => {
    if (lightboxIdx === null && !snippetModalAtt) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setLightboxIdx(null);
        setSnippetModalAtt(null);
        return;
      }
      if (lightboxIdx !== null && imageItems.length > 1) {
        if (e.key === 'ArrowLeft') {
          e.preventDefault();
          setLightboxIdx(
            (i) => ((i ?? 0) - 1 + imageItems.length) % imageItems.length,
          );
        } else if (e.key === 'ArrowRight') {
          e.preventDefault();
          setLightboxIdx((i) => ((i ?? 0) + 1) % imageItems.length);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lightboxIdx, snippetModalAtt, imageItems.length]);

  const openSnippetModal = async (att: BoardAttachment) => {
    setSnippetModalAtt(att);
    const inlineContent = att.content ?? att.preview ?? '';
    setSnippetText(inlineContent);
    const downloadUrl = resolveAttachmentUrl(runId, att);
    if (downloadUrl && !att.content) {
      setLoadingSnippet(true);
      try {
        const fetched = await whiteboardApi.fetchAttachmentText(downloadUrl);
        setSnippetText(fetched);
      } catch {
        // Keep preview fallback if fetch fails
      } finally {
        setLoadingSnippet(false);
      }
    }
  };

  const triggerCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } catch {
      // Clipboard unavailable
    }
  };

  if (attachments.length === 0) return null;

  const activeLightbox =
    lightboxIdx !== null ? imageItems[lightboxIdx] ?? null : null;

  return (
    <div className={compact ? 'mt-2 space-y-1.5' : 'mt-2 space-y-2'}>
      {/* Image Thumbnail Grid */}
      {imageItems.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {imageItems.map((item, idx) => {
            const single = imageItems.length === 1 && !compact;
            return (
              <button
                key={item.att.id}
                type="button"
                data-testid={`attachment-image-${item.att.id}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setLightboxIdx(idx);
                }}
                className="m3-interactive group relative overflow-hidden border text-left"
                style={{
                  borderRadius: compact ? '8px' : '12px',
                  width: compact ? '84px' : single ? 'auto' : '112px',
                  maxWidth: single ? '248px' : undefined,
                  height: compact ? '64px' : single ? 'auto' : '84px',
                  maxHeight: single ? '180px' : undefined,
                  borderColor: isOnPrimaryContainer
                    ? 'rgb(0 0 0 / 0.14)'
                    : 'var(--md-sys-color-outline-variant)',
                  backgroundColor:
                    'var(--md-sys-color-surface-container-lowest)',
                }}
                title={`${item.att.label}${
                  item.att.sizeBytes ? ` (${formatByteSize(item.att.sizeBytes)})` : ''
                } · 点击放大预览`}
              >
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
              </button>
            );
          })}
        </div>
      )}

      {/* File / Snippet / Diff / Link Chips */}
      {otherItems.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {otherItems.map((att) => {
            const downloadUrl = resolveAttachmentUrl(runId, att);
            const pathRef = att.path || att.relPath || '';
            const lineSuffix = att.lineRange
              ? `:${att.lineRange[0]}-${att.lineRange[1]}`
              : '';
            const sizeLabel = formatByteSize(att.sizeBytes);
            const isCopied = copiedKey === att.id;
            const isSnippetLike =
              att.kind === 'snippet' ||
              Boolean(att.content || att.preview);

            const Icon =
              att.kind === 'snippet'
                ? Code2
                : att.kind === 'diff'
                  ? GitCompare
                  : att.kind === 'link'
                    ? Link2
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
                  if (isSnippetLike) {
                    void openSnippetModal(att);
                  } else if (att.kind === 'link' && att.url) {
                    window.open(att.url, '_blank', 'noopener,noreferrer');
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
                  isSnippetLike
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
                    {imageItems.length > 1 && lightboxIdx !== null && (
                      <span className="wb-mono shrink-0 rounded-[8px] bg-white/15 px-2 py-0.5 text-[11px]">
                        {lightboxIdx + 1} / {imageItems.length}
                      </span>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-2">
                    <a
                      href={activeLightbox.src}
                      download={activeLightbox.att.label || 'image'}
                      onClick={(e) => e.stopPropagation()}
                      className="m3-interactive inline-flex h-9 items-center gap-1.5 rounded-[18px] bg-white/15 px-3.5 text-[12.5px] font-medium text-white hover:bg-white/25"
                    >
                      <Download size={14} />
                      <span>下载</span>
                    </a>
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
                  {imageItems.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setLightboxIdx(
                          (i) =>
                            ((i ?? 0) - 1 + imageItems.length) %
                            imageItems.length,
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

                  {imageItems.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        setLightboxIdx(
                          (i) => ((i ?? 0) + 1) % imageItems.length,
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
                  onClick={() => setSnippetModalAtt(null)}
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
                        onClick={() => setSnippetModalAtt(null)}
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
                          正在读取完整片段…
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
