/**
 * Sandbox-safe storage & clipboard helpers.
 *
 * MCP App iframes (Antigravity App `aux_pane`, Codex `ui://` iframes) run without
 * persistent browser storage and may throw `SecurityError` even when reading the
 * `window.localStorage` getter. `safeStorage` transparently degrades to an
 * in-memory `Map` without ever throwing.
 */

const memoryStore = new Map<string, string>();

function getNativeStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    const ls = window.localStorage;
    return ls ?? null;
  } catch {
    return null;
  }
}

export const safeStorage = {
  getItem(key: string): string | null {
    const ls = getNativeStorage();
    if (ls) {
      try {
        const val = ls.getItem(key);
        if (val !== null) return val;
      } catch {
        // Fall through to memory store
      }
    }
    return memoryStore.get(key) ?? null;
  },

  setItem(key: string, value: string): void {
    memoryStore.set(key, value);
    const ls = getNativeStorage();
    if (ls) {
      try {
        ls.setItem(key, value);
      } catch {
        // Quota or SecurityError — memory store already updated
      }
    }
  },

  removeItem(key: string): void {
    memoryStore.delete(key);
    const ls = getNativeStorage();
    if (ls) {
      try {
        ls.removeItem(key);
      } catch {
        // Ignore
      }
    }
  },

  isPersistentAvailable(): boolean {
    const ls = getNativeStorage();
    if (!ls) return false;
    const probeKey = '__wb_storage_probe__';
    try {
      ls.setItem(probeKey, '1');
      ls.removeItem(probeKey);
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * Copies text to the clipboard safely inside both standard windows and
 * permission-restricted MCP App iframes, never throwing unhandled rejections.
 */
export async function safeCopyToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand inside restricted iframes
    }
  }

  if (typeof document === 'undefined' || !document.body) {
    return false;
  }

  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', 'true');
    textarea.style.position = 'fixed';
    textarea.style.top = '-9999px';
    textarea.style.left = '-9999px';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}
