import type { HudEdge } from './hudPrefs';
import { safeStorage } from './safeStorage.ts';

/**
 * Native Tauri v2 window bridge for transparent HUD window morphing & edge docking.
 * Gracefully degrades to a no-op when running in a standard browser tab.
 */

interface TauriInvokeHolder {
  __TAURI__?: {
    core?: {
      invoke?: <T = unknown>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>;
    };
    window?: {
      getCurrentWindow?: () => {
        startDragging?: () => Promise<void>;
      };
    };
  };
  __TAURI_INTERNALS__?: {
    invoke?: <T = unknown>(
      cmd: string,
      args?: Record<string, unknown>,
    ) => Promise<T>;
  };
}

export interface SyncHudModeOptions {
  hud: boolean;
  expanded: boolean;
  edge?: HudEdge;
  width?: number;
  height?: number;
  anchorReset?: boolean;
  preserveAxis?: boolean;
}

export function getInvoke() {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as TauriInvokeHolder;
  return w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke ?? null;
}

export function exportDesktopPlan(seq: number, markdown: string, open: boolean): Promise<string> {
  const invoke = getInvoke();
  if (!invoke) return Promise.reject(new Error('未连接桌面窗口'));
  return invoke<string>('export_plan', { seq, markdown, open }).catch(error => { throw new Error(String(error)); });
}

export function isTauriDesktop(): boolean {
  return getInvoke() !== null;
}

export function isDedicatedHudWindow(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('mode') === 'hud';
}

export function isEmbedWindow(): boolean {
  if (typeof window === 'undefined') return false;
  return new URLSearchParams(window.location.search).get('mode') === 'embed';
}

export async function syncNativeHudMode(
  options: SyncHudModeOptions,
): Promise<boolean> {
  const invoke = getInvoke();
  if (!invoke) return false;
  try {
    await invoke('set_hud_mode', {
      hud: options.hud,
      expanded: options.expanded,
      ...(options.edge ? { edge: options.edge } : {}),
      ...(typeof options.width === 'number' ? { width: options.width } : {}),
      ...(typeof options.height === 'number' ? { height: options.height } : {}),
      ...(typeof options.anchorReset === 'boolean'
        ? { anchorReset: options.anchorReset }
        : {}),
      ...(typeof options.preserveAxis === 'boolean'
        ? { preserveAxis: options.preserveAxis }
        : {}),
    });
    return true;
  } catch {
    return false;
  }
}

export async function startNativeWindowDrag(): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const invoke = getInvoke();
  if (invoke) {
    try {
      const started = await invoke<boolean>('start_hud_drag');
      return started !== false;
    } catch {
      const w = window as unknown as TauriInvokeHolder;
      const win = w.__TAURI__?.window?.getCurrentWindow?.();
      if (win && typeof win.startDragging === 'function') {
        try {
          await win.startDragging();
          return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }
  const w = window as unknown as TauriInvokeHolder;
  const win = w.__TAURI__?.window?.getCurrentWindow?.();
  if (win && typeof win.startDragging === 'function') {
    try {
      await win.startDragging();
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

export const CLOSE_TO_TRAY_STORAGE_KEY = 'whiteboard.closeToTray';

function readFallbackCloseToTray(): boolean {
  if (typeof window === 'undefined') return true;
  const raw = safeStorage.getItem(CLOSE_TO_TRAY_STORAGE_KEY);
  if (raw === 'false') return false;
  if (raw === 'true') return true;
  return true;
}

function writeFallbackCloseToTray(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  safeStorage.setItem(CLOSE_TO_TRAY_STORAGE_KEY, enabled ? 'true' : 'false');
}

export async function getCloseToTray(): Promise<boolean> {
  const invoke = getInvoke();
  if (!invoke) {
    return readFallbackCloseToTray();
  }
  try {
    const enabled = await invoke<boolean>('get_close_to_tray');
    const resolved = typeof enabled === 'boolean' ? enabled : true;
    writeFallbackCloseToTray(resolved);
    return resolved;
  } catch {
    return readFallbackCloseToTray();
  }
}

export async function setCloseToTray(enabled: boolean): Promise<boolean> {
  writeFallbackCloseToTray(enabled);
  const invoke = getInvoke();
  if (!invoke) {
    return enabled;
  }
  try {
    const updated = await invoke<boolean>('set_close_to_tray', { enabled });
    const resolved = typeof updated === 'boolean' ? updated : enabled;
    writeFallbackCloseToTray(resolved);
    return resolved;
  } catch {
    return enabled;
  }
}

export async function quitDesktopApp(): Promise<boolean> {
  const invoke = getInvoke();
  if (!invoke) return false;
  try {
    await invoke('quit_app');
    return true;
  } catch {
    return false;
  }
}

export const get_close_to_tray = getCloseToTray;
export const set_close_to_tray = setCloseToTray;
export const quit_app = quitDesktopApp;
