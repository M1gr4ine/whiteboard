/**
 * Native Tauri v2 window bridge for HUD Mode morphing.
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

function getInvoke() {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as TauriInvokeHolder;
  return w.__TAURI__?.core?.invoke ?? w.__TAURI_INTERNALS__?.invoke ?? null;
}

export function isTauriDesktop(): boolean {
  return getInvoke() !== null;
}

export async function syncNativeHudMode(
  hud: boolean,
  expanded: boolean,
): Promise<boolean> {
  const invoke = getInvoke();
  if (!invoke) return false;
  try {
    await invoke('set_hud_mode', { hud, expanded });
    return true;
  } catch {
    return false;
  }
}

export function startNativeWindowDrag(): void {
  if (typeof window === 'undefined') return;
  const w = window as unknown as TauriInvokeHolder;
  const startDragging = w.__TAURI__?.window?.getCurrentWindow?.()?.startDragging;
  if (typeof startDragging === 'function') {
    void startDragging().catch(() => {});
  }
}
