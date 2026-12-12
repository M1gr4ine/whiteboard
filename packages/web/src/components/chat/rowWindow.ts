/** Keep interacted rows mounted so in-progress edits and decisions retain their state. */
export function shouldMountRow(enabled: boolean, key: string, visible: ReadonlySet<string>, pinned: ReadonlySet<string>): boolean {
  return !enabled || visible.has(key) || pinned.has(key);
}

export function placeholderHeight(heights: ReadonlyMap<string, number>, key: string): number {
  return heights.get(key) ?? 140;
}

/** First ordered row whose bottom is below the viewport top; returns count if none. */
export function firstVisibleRowIndex(count: number, viewportTop: number, bottomAt: (index: number) => number): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (bottomAt(mid) <= viewportTop) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Visit only viewport rows after a logarithmic seek; bounds are read from the current layout. */
export function visitVisibleRows(
  count: number,
  viewportTop: number,
  viewportBottom: number,
  boundsAt: (index: number) => { top: number; bottom: number },
  visit: (index: number, bounds: { top: number; bottom: number }) => void,
): void {
  const first = firstVisibleRowIndex(count, viewportTop, (index) => boundsAt(index).bottom);
  for (let i = first; i < count; i++) {
    const bounds = boundsAt(i);
    if (bounds.top > viewportBottom) break;
    visit(i, bounds);
  }
}

export interface ChatRowRegistry {
  observe: (node: HTMLElement, key: string, onVisible: (visible: boolean) => void) => () => void;
  disconnect: () => void;
}

/** One observer pair per chat, with incremental registration as rows mount/unmount. */
export function createChatRowRegistry(
  getRoot: () => HTMLElement | null,
  onHeight: (key: string, height: number) => void,
  onLayout: () => void,
  isPinned: (key: string) => boolean,
): ChatRowRegistry {
  const rows = new Map<Element, { key: string; onVisible: (visible: boolean) => void }>();
  let intersection: IntersectionObserver | null = null;
  let resize: ResizeObserver | null = null;
  const disconnect = () => { intersection?.disconnect(); resize?.disconnect(); intersection = null; resize = null; };
  return {
    observe(node, key, onVisible) {
      if (!intersection) {
        resize = new ResizeObserver((entries) => {
          for (const entry of entries) {
            const row = rows.get(entry.target);
            if (row && entry.contentRect.height > 0) onHeight(row.key, entry.contentRect.height);
          }
          onLayout();
        });
        intersection = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            const row = rows.get(entry.target);
            if (!row) continue;
            if (entry.isIntersecting) resize?.observe(entry.target);
            else if (!isPinned(row.key)) resize?.unobserve(entry.target);
            row.onVisible(entry.isIntersecting);
          }
          onLayout();
        }, { root: getRoot(), rootMargin: '900px 0px' });
      }
      rows.set(node, { key, onVisible });
      intersection.observe(node);
      return () => {
        intersection?.unobserve(node);
        resize?.unobserve(node);
        rows.delete(node);
        if (!rows.size) disconnect();
      };
    },
    disconnect() { disconnect(); rows.clear(); },
  };
}
