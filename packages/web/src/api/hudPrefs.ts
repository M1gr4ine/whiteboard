/**
 * HUD preferences (edge docking + size scale), user avatar persistence,
 * cross-window storage sync, and client-side avatar image compression.
 */

export type HudEdge = 'top' | 'bottom' | 'left' | 'right';
export type HudScale = 'sm' | 'md' | 'lg';
export type HudPanelMode = 'collapsed' | 'hover' | 'decision';

export interface HudPrefs {
  edge: HudEdge;
  scale: HudScale;
}

export const HUD_PREFS_STORAGE_KEY = 'whiteboard_hud_prefs_v1';
export const USER_AVATAR_STORAGE_KEY = 'whiteboard_user_avatar_v1';
export const THEME_STORAGE_KEY = 'whiteboard-theme';
export const REDUCED_MOTION_STORAGE_KEY = 'whiteboard-reduced-motion';

export const DEFAULT_HUD_PREFS: HudPrefs = {
  edge: 'top',
  scale: 'md',
};

export const HUD_SCALE_FACTOR: Record<HudScale, number> = {
  sm: 0.88,
  md: 1.0,
  lg: 1.15,
};

export function readHudPrefs(): HudPrefs {
  if (typeof window === 'undefined') return DEFAULT_HUD_PREFS;
  try {
    const raw = window.localStorage.getItem(HUD_PREFS_STORAGE_KEY);
    if (!raw) return DEFAULT_HUD_PREFS;
    const parsed = JSON.parse(raw) as Partial<HudPrefs>;
    const edge: HudEdge =
      parsed.edge === 'top' ||
      parsed.edge === 'bottom' ||
      parsed.edge === 'left' ||
      parsed.edge === 'right'
        ? parsed.edge
        : 'top';
    const scale: HudScale =
      parsed.scale === 'sm' || parsed.scale === 'md' || parsed.scale === 'lg'
        ? parsed.scale
        : 'md';
    return { edge, scale };
  } catch {
    return DEFAULT_HUD_PREFS;
  }
}

export function writeHudPrefs(prefs: HudPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(HUD_PREFS_STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors
  }
}

export function readUserAvatar(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const val = window.localStorage.getItem(USER_AVATAR_STORAGE_KEY);
    return val && val.length > 0 ? val : null;
  } catch {
    return null;
  }
}

export function writeUserAvatar(dataUrl: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (dataUrl) {
      window.localStorage.setItem(USER_AVATAR_STORAGE_KEY, dataUrl);
    } else {
      window.localStorage.removeItem(USER_AVATAR_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota errors
  }
}

export interface HudWindowMetrics {
  width: number;
  height: number;
  factor: number;
  isVertical: boolean;
  ringSize: number;
  ringStroke: number;
  botSize: number;
  capsuleWidth: number;
  capsuleHeight: number;
  sidePanelWidth: number;
}

/**
 * Exact logical pixel geometry shared between HudModeView and Tauri set_hud_mode.
 * Includes a 4px transparent outer safe margin so rounded borders never clip under Windows DPI scaling.
 */
export function getHudWindowMetrics(
  prefs: HudPrefs,
  panelMode: HudPanelMode,
): HudWindowMetrics {
  const factor = HUD_SCALE_FACTOR[prefs.scale];
  const isVertical = prefs.edge === 'left' || prefs.edge === 'right';

  const ringSize = Math.round(32 * factor);
  const ringStroke = Number((2.6 * factor).toFixed(2));
  const botSize = Math.round(18 * factor);

  if (isVertical) {
    const baseW =
      panelMode === 'decision' ? 444 : panelMode === 'hover' ? 388 : 76;
    const baseH =
      panelMode === 'decision' ? 412 : panelMode === 'hover' ? 296 : 288;
    const width = Math.round(baseW * factor);
    const height = Math.round(baseH * factor);
    const capsuleWidth = Math.round(68 * factor);
    const sidePanelWidth = Math.round(
      (panelMode === 'decision' ? 364 : 308) * factor,
    );
    return {
      width,
      height,
      factor,
      isVertical: true,
      ringSize,
      ringStroke,
      botSize,
      capsuleWidth,
      capsuleHeight: Math.round(280 * factor),
      sidePanelWidth,
    };
  }

  const baseW = 396;
  const baseH =
    panelMode === 'decision' ? 428 : panelMode === 'hover' ? 292 : 68;
  const width = Math.round(baseW * factor);
  const height = Math.round(baseH * factor);
  return {
    width,
    height,
    factor,
    isVertical: false,
    ringSize,
    ringStroke,
    botSize,
    capsuleWidth: width - 8,
    capsuleHeight: Math.round(60 * factor),
    sidePanelWidth: width - 8,
  };
}

/**
 * Center-crops an uploaded image file onto a 128×128 canvas and encodes a compact
 * WebP (or PNG fallback) data URL safe for SQLite & localStorage persistence.
 */
export async function resizeAvatarFileToDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith('image/')) {
    throw new Error('请选择图片文件');
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('无法读取该图片'));
      el.src = objectUrl;
    });

    const target = 128;
    const canvas = document.createElement('canvas');
    canvas.width = target;
    canvas.height = target;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('浏览器不支持画布压缩');
    }

    const side = Math.min(img.naturalWidth || img.width, img.naturalHeight || img.height);
    const sx = Math.max(0, Math.floor(((img.naturalWidth || img.width) - side) / 2));
    const sy = Math.max(0, Math.floor(((img.naturalHeight || img.height) - side) / 2));

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, sx, sy, side, side, 0, 0, target, target);

    const webp = canvas.toDataURL('image/webp', 0.88);
    if (webp.startsWith('data:image/webp;base64,')) {
      return webp;
    }
    return canvas.toDataURL('image/png');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}
