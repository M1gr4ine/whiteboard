#!/usr/bin/env node
/**
 * 白板 (Whiteboard) 一键编译独立桌面端 Whiteboard.exe 脚本
 *
 * 流程：
 * 1. 确保定制图标 apps/desktop/src-tauri/icons/{icon.png,icon.ico} 已生成
 * 2. 运行 pnpm.cmd run build（protocol -> engine -> server -> web）
 * 3. 使用 workspace 内置 esbuild 打包零依赖单文件后端：
 *    - whiteboard-server.mjs
 *    - whiteboard-mcp.mjs
 * 4. 复制 packages/web/dist -> apps/desktop/src-tauri/resources/web
 * 5. 自动探测 Rust + MSVC 环境并执行 cargo build --release
 * 6. 组装完全自包含便携包 release/Whiteboard/（含 Whiteboard.exe、server/mcp、web、node.exe）
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const DESKTOP_TAURI_DIR = path.join(REPO_ROOT, 'apps', 'desktop', 'src-tauri');
const ICONS_DIR = path.join(DESKTOP_TAURI_DIR, 'icons');
const RESOURCES_DIR = path.join(DESKTOP_TAURI_DIR, 'resources');
const RESOURCES_SERVER_DIR = path.join(RESOURCES_DIR, 'server');
const RESOURCES_WEB_DIR = path.join(RESOURCES_DIR, 'web');
const RESOURCES_PLUGINS_DIR = path.join(RESOURCES_DIR, 'plugins');

const PACKAGES_SERVER_DIR = path.join(REPO_ROOT, 'packages', 'server');
const PACKAGES_WEB_DIR = path.join(REPO_ROOT, 'packages', 'web');
const PACKAGES_WEB_DIST_DIR = path.join(PACKAGES_WEB_DIR, 'dist');

const RELEASE_DIR = path.join(REPO_ROOT, 'release', 'Whiteboard');
const RELEASE_RESOURCES_DIR = path.join(RELEASE_DIR, 'resources');

const DEFAULT_RUST_BIN_CANDIDATES = [
  'E:\\DevTools\\rust-1.91.0\\toolchain\\bin',
  'F:\\DevTools\\rust-1.91.0\\toolchain\\bin',
];
const DEFAULT_MSVC_SETUP_BAT_CANDIDATES = [
  process.env.WHITEBOARD_MSVC_SETUP_BAT,
  'E:\\DevTools\\msvc\\setup_x64.bat',
  'F:\\DevTools\\yesplaymusic-build\\msvc\\setup_x64.bat',
].filter(Boolean);
const DEFAULT_CARGO_CACHE_CANDIDATES = [
  'E:\\DevTools\\cargo-cache',
  'F:\\DevTools\\yesplaymusic-build\\cargo-cache',
];

const ARGS = new Set(process.argv.slice(2));
const ICONS_ONLY = ARGS.has('--icons-only');
const REGEN_ICONS = ARGS.has('--regen-icons');
const SKIP_PNPM_BUILD = ARGS.has('--skip-pnpm-build');

// ---------------------------------------------------------------------------
// 1. Bespoke Pure-Node Whiteboard Icon Generator (PNG 256px + Multi-Size ICO)
// ---------------------------------------------------------------------------

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function sdRoundedBox(px, py, cx, cy, hw, hh, r) {
  const qx = Math.abs(px - cx) - hw + r;
  const qy = Math.abs(py - cy) - hh + r;
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function sdSegment(px, py, ax, ay, bx, by) {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const h = denom > 0 ? clamp01((pax * bax + pay * bay) / denom) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h);
}

function sdTriangle(px, py, x0, y0, x1, y1, x2, y2) {
  const e0x = x1 - x0, e0y = y1 - y0;
  const e1x = x2 - x1, e1y = y2 - y1;
  const e2x = x0 - x2, e2y = y0 - y2;
  const v0x = px - x0, v0y = py - y0;
  const v1x = px - x1, v1y = py - y1;
  const v2x = px - x2, v2y = py - y2;

  const t0 = clamp01((v0x * e0x + v0y * e0y) / (e0x * e0x + e0y * e0y));
  const t1 = clamp01((v1x * e1x + v1y * e1y) / (e1x * e1x + e1y * e1y));
  const t2 = clamp01((v2x * e2x + v2y * e2y) / (e2x * e2x + e2y * e2y));

  const pq0x = v0x - e0x * t0, pq0y = v0y - e0y * t0;
  const pq1x = v1x - e1x * t1, pq1y = v1y - e1y * t1;
  const pq2x = v2x - e2x * t2, pq2y = v2y - e2y * t2;

  const s = Math.sign(e0x * e2y - e0y * e2x) || 1;
  const d0 = pq0x * pq0x + pq0y * pq0y;
  const d1 = pq1x * pq1x + pq1y * pq1y;
  const d2 = pq2x * pq2x + pq2y * pq2y;

  const c0 = s * (v0x * e0y - v0y * e0x);
  const c1 = s * (v1x * e1y - v1y * e1x);
  const c2 = s * (v2x * e2y - v2y * e2x);

  const minD = Math.min(d0, d1, d2);
  const minC = Math.min(c0, c1, c2);
  return -Math.sqrt(minD) * Math.sign(minC);
}

function blendOver(dst, sr, sg, sb, sa) {
  if (sa <= 0) return;
  const outA = sa + dst[3] * (1 - sa);
  if (outA <= 0) return;
  dst[0] = (sr * sa + dst[0] * dst[3] * (1 - sa)) / outA;
  dst[1] = (sg * sa + dst[1] * dst[3] * (1 - sa)) / outA;
  dst[2] = (sb * sa + dst[2] * dst[3] * (1 - sa)) / outA;
  dst[3] = outA;
}

function sdFoldedCard(x, y) {
  // Rounded sheet [13..51] x [13..51], r = 6.5, cut along top-right diagonal (39.5, 13) -> (51, 24.5)
  const dBox = sdRoundedBox(x, y, 32, 32, 19, 19, 6.5);
  // Half-plane x - y <= 26.5  (normalized by sqrt(2))
  const dCut = (x - y - 26.5) * Math.SQRT1_2;
  return Math.max(dBox, dCut);
}

function sdFoldFlap(x, y) {
  // Top-right dog-ear fold: x >= 39.5, y <= 24.5, x - y <= 26.5, bottom-left corner rounded r=3.5
  // Rounded bottom-left corner is equivalent to intersection with rounded box [39.5..55] x [9..24.5] r=3.5
  const dCornerBox = sdRoundedBox(x, y, 47.25, 16.75, 7.75, 7.75, 3.5);
  const dDiag = (x - y - 26.5) * Math.SQRT1_2;
  const dTop = 13 - y;
  const dRight = x - 51;
  return Math.max(dCornerBox, dDiag, dTop, dRight);
}

function sampleIconPixel(x, y) {
  const c = [0, 0, 0, 0];

  // 1. Refined rounded squircle tile [2..62] x [2..62], rx=15
  const dBase = sdRoundedBox(x, y, 32, 32, 30, 30, 15);
  if (dBase < 0.08) {
    const cov = clamp01(0.5 - dBase / 0.16);
    // Diagonal deep luminous slate-teal gradient: (8, 4) #1D3042 -> (56, 60) #0D1620
    const dx = 48;
    const dy = 56;
    const tGrad = clamp01(((x - 8) * dx + (y - 4) * dy) / (dx * dx + dy * dy));
    let r = lerp(0x1d, 0x0d, tGrad);
    let g = lerp(0x30, 0x16, tGrad);
    let b = lerp(0x42, 0x20, tGrad);

    // Subtle top ambient cool sheen for depth
    const glow = Math.exp(-((x - 24) ** 2 + (y - 11) ** 2) / 520);
    r += glow * 10;
    g += glow * 18;
    b += glow * 26;

    blendOver(c, r, g, b, cov);

    // Crisp 1.5px top-lit glass rim: (12, 2) white 22% -> (52, 62) white 4%
    const rimBand = Math.abs(dBase + 0.75) - 0.75;
    if (rimBand < 0.1) {
      const rdx = 40;
      const rdy = 60;
      const tRim = clamp01(((x - 12) * rdx + (y - 2) * rdy) / (rdx * rdx + rdy * rdy));
      const rimAlpha = lerp(0.22, 0.04, tRim) * cov * clamp01(0.5 - rimBand / 0.2);
      blendOver(c, 255, 255, 255, rimAlpha);
    }
  } else {
    return c;
  }

  // 2. Soft sculpted contact shadow beneath the elevated alabaster whiteboard card
  const dShadow = sdFoldedCard(x, y - 2.2);
  if (dShadow < 5.5) {
    const sh = dShadow <= 0 ? 1 : Math.exp(-(dShadow * dShadow) / 6.2);
    blendOver(c, 3, 8, 15, 0.42 * sh);
  }

  // 3. Crisp elevated alabaster whiteboard card (#FFFFFF -> #EFF4F9)
  const dCard = sdFoldedCard(x, y);
  if (dCard < 0.08) {
    const cardCov = clamp01(0.5 - dCard / 0.16);
    const cdx = 32;
    const cdy = 40;
    const tCard = clamp01(((x - 16) * cdx + (y - 12) * cdy) / (cdx * cdx + cdy * cdy));
    blendOver(
      c,
      lerp(255, 0xef, tCard),
      lerp(255, 0xf4, tCard),
      lerp(255, 0xf9, tCard),
      cardCov,
    );

    // Subtle soft shadow cast by the top-right folded flap onto the whiteboard surface
    const dFlapShadow = sdFoldFlap(x + 0.6, y - 1.1);
    if (dFlapShadow < 2.4) {
      const fsAlpha =
        (dFlapShadow <= 0 ? 1 : Math.exp(-(dFlapShadow * dFlapShadow) / 1.8)) *
        0.14 *
        cardCov;
      blendOver(c, 15, 23, 42, fsAlpha);
    }
  }

  // 4. Top-right folded corner flap (#CBD7E4 with gentle paper crease shading)
  const dFlap = sdFoldFlap(x, y);
  if (dFlap < 0.08) {
    const flapCov = clamp01(0.5 - dFlap / 0.16);
    const tFlap = clamp01(((x - 39.5) + (24.5 - y)) / 18);
    blendOver(
      c,
      lerp(0xd6, 0xc3, tFlap),
      lerp(0xe1, 0xd1, tFlap),
      lerp(0xec, 0xe0, tFlap),
      flapCov,
    );
  }

  // Helper to paint crisp rounded pill strokes on the alabaster whiteboard
  const fillPill = (x0, y0, w, h, radius, r, g, b, a = 1) => {
    const d = sdRoundedBox(x, y, x0 + w / 2, y0 + h / 2, w / 2, h / 2, radius);
    if (d < 0.08) {
      blendOver(c, r, g, b, a * clamp01(0.5 - d / 0.16));
    }
  };

  // 5. Minimalist collaborative strokes & collaborator accent dot
  // Sky-blue pill: (20, 24, 15, 5, rx=2.5) #5CC8FF
  fillPill(20, 24, 15, 5, 2.5, 0x5c, 0xc8, 0xff, 1);
  // Warm emerald pill: (20, 33, 23, 5, rx=2.5) #34D399
  fillPill(20, 33, 23, 5, 2.5, 0x34, 0xd3, 0x99, 1);
  // Slate secondary pill: (20, 42, 11, 4, rx=2) #94A3B8
  fillPill(20, 42, 11, 4, 2.0, 0x94, 0xa3, 0xb8, 1);

  // Sky-blue collaborator dot: circle(40, 44, r=2.8) #38BDF8
  const dDot = Math.hypot(x - 40, y - 44) - 2.8;
  if (dDot < 0.08) {
    blendOver(c, 0x38, 0xbd, 0xf8, clamp01(0.5 - dDot / 0.16));
  }

  return c;
}

function renderIconRgba(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const samples = size <= 48 ? 8 : 6;
  const invSamples2 = 1 / (samples * samples);

  for (let py = 0; py < size; py += 1) {
    for (let px = 0; px < size; px += 1) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < samples; sy += 1) {
        const uy = ((py + (sy + 0.5) / samples) / size) * 64;
        for (let sx = 0; sx < samples; sx += 1) {
          const ux = ((px + (sx + 0.5) / samples) / size) * 64;
          const s = sampleIconPixel(ux, uy);
          r += s[0] * s[3];
          g += s[1] * s[3];
          b += s[2] * s[3];
          a += s[3];
        }
      }
      const outA = a * invSamples2;
      const offset = (py * size + px) * 4;
      if (outA > 0) {
        rgba[offset] = Math.round(clamp01(r / a / 255) * 255);
        rgba[offset + 1] = Math.round(clamp01(g / a / 255) * 255);
        rgba[offset + 2] = Math.round(clamp01(b / a / 255) * 255);
        rgba[offset + 3] = Math.round(clamp01(outA) * 255);
      }
    }
  }
  return rgba;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0; // filter type None
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const idat = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function encodeIcoDibEntry(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0); // biSize
  header.writeInt32LE(size, 4); // biWidth
  header.writeInt32LE(size * 2, 8); // biHeight (XOR + AND)
  header.writeUInt16LE(1, 12); // biPlanes
  header.writeUInt16LE(32, 14); // biBitCount
  header.writeUInt32LE(0, 16); // biCompression = BI_RGB

  const xorData = Buffer.alloc(size * size * 4);
  const andRowStride = Math.ceil(size / 32) * 4;
  const andData = Buffer.alloc(andRowStride * size);

  for (let y = 0; y < size; y += 1) {
    const srcY = size - 1 - y; // BMP bottom-up
    for (let x = 0; x < size; x += 1) {
      const srcOff = (srcY * size + x) * 4;
      const dstOff = (y * size + x) * 4;
      xorData[dstOff] = rgba[srcOff + 2]; // B
      xorData[dstOff + 1] = rgba[srcOff + 1]; // G
      xorData[dstOff + 2] = rgba[srcOff]; // R
      xorData[dstOff + 3] = rgba[srcOff + 3]; // A

      if (rgba[srcOff + 3] < 16) {
        const byteIndex = y * andRowStride + (x >> 3);
        andData[byteIndex] |= 0x80 >> (x & 7);
      }
    }
  }

  header.writeUInt32LE(xorData.length + andData.length, 20);
  return Buffer.concat([header, xorData, andData]);
}

function encodeIco(frames) {
  const count = frames.length;
  const iconDir = Buffer.alloc(6);
  iconDir.writeUInt16LE(0, 0); // reserved
  iconDir.writeUInt16LE(1, 2); // type = ICO
  iconDir.writeUInt16LE(count, 4);

  const entries = [];
  const payloads = [];
  let offset = 6 + count * 16;

  for (const frame of frames) {
    const entry = Buffer.alloc(16);
    entry[0] = frame.size >= 256 ? 0 : frame.size;
    entry[1] = frame.size >= 256 ? 0 : frame.size;
    entry[2] = 0; // palette colors
    entry[3] = 0; // reserved
    entry.writeUInt16LE(1, 4); // color planes
    entry.writeUInt16LE(32, 6); // bpp
    entry.writeUInt32LE(frame.data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    payloads.push(frame.data);
    offset += frame.data.length;
  }

  return Buffer.concat([iconDir, ...entries, ...payloads]);
}

function ensureIcons() {
  const iconPngPath = path.join(ICONS_DIR, 'icon.png');
  const iconIcoPath = path.join(ICONS_DIR, 'icon.ico');
  if (
    !REGEN_ICONS &&
    !ICONS_ONLY &&
    fs.existsSync(iconPngPath) &&
    fs.existsSync(iconIcoPath)
  ) {
    console.log(
      `[icons] 使用已有桌面图标: ${path.relative(REPO_ROOT, iconPngPath)} (${formatBytes(fs.statSync(iconPngPath).size)}), ${path.relative(REPO_ROOT, iconIcoPath)} (${formatBytes(fs.statSync(iconIcoPath).size)})`,
    );
    return;
  }
  generateIcons();
}

function generateIcons() {
  fs.mkdirSync(ICONS_DIR, { recursive: true });
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const icoFrames = [];
  let png256 = null;

  for (const size of sizes) {
    const rgba = renderIconRgba(size);
    if (size === 256) {
      png256 = encodePng(size, size, rgba);
      icoFrames.push({ size, data: png256 });
    } else {
      icoFrames.push({ size, data: encodeIcoDibEntry(size, rgba) });
    }
  }

  const iconPngPath = path.join(ICONS_DIR, 'icon.png');
  const iconIcoPath = path.join(ICONS_DIR, 'icon.ico');
  fs.writeFileSync(iconPngPath, png256);
  fs.writeFileSync(iconIcoPath, encodeIco(icoFrames));

  console.log(
    `[icons] 已生成定制图标: ${path.relative(REPO_ROOT, iconPngPath)} (${formatBytes(png256.length)}), ${path.relative(REPO_ROOT, iconIcoPath)} (${formatBytes(fs.statSync(iconIcoPath).size)})`,
  );
}

// ---------------------------------------------------------------------------
// 2. Build Helpers
// ---------------------------------------------------------------------------

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function directorySizeBytes(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += directorySizeBytes(full);
    } else if (entry.isFile()) {
      total += fs.statSync(full).size;
    }
  }
  return total;
}

function getEnvPathKey(env) {
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') {
      return key;
    }
  }
  return 'PATH';
}

function prependPath(env, dir) {
  const key = getEnvPathKey(env);
  const current = env[key] ?? '';
  const sep = path.delimiter;
  const parts = current.split(sep).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === dir.toLowerCase())) {
    env[key] = [dir, ...parts].join(sep);
  }
}

function findInPath(env, filename) {
  const key = getEnvPathKey(env);
  const current = env[key] ?? '';
  for (const dir of current.split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, filename);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

function runStep(label, command, args, options = {}) {
  console.log(`\n==> ${label}`);
  const result = spawnSync(command, args, {
    stdio: 'inherit',
    ...options,
  });
  if (result.error) {
    throw new Error(`${label} 启动失败: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${label} 失败，退出码: ${result.status}`);
  }
}

function loadEsbuild() {
  const webRequire = createRequire(path.join(PACKAGES_WEB_DIR, 'package.json'));
  try {
    const viteEntry = webRequire.resolve('vite');
    const viteRequire = createRequire(viteEntry);
    return viteRequire('esbuild');
  } catch {
    // Fallback to direct resolution
  }

  try {
    return webRequire('esbuild');
  } catch {
    const rootRequire = createRequire(path.join(REPO_ROOT, 'package.json'));
    return rootRequire('esbuild');
  }
}

async function bundleServerEntrypoints() {
  console.log('\n==> 使用 esbuild 打包零依赖后端 (whiteboard-server.mjs & whiteboard-mcp.mjs)');
  const esbuild = loadEsbuild();
  fs.mkdirSync(RESOURCES_SERVER_DIR, { recursive: true });

  const commonOptions = {
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node24',
    external: ['node:*'],
    absWorkingDir: PACKAGES_SERVER_DIR,
    logLevel: 'info',
  };

  const serverOut = path.join(RESOURCES_SERVER_DIR, 'whiteboard-server.mjs');
  const mcpOut = path.join(RESOURCES_SERVER_DIR, 'whiteboard-mcp.mjs');

  await esbuild.build({
    ...commonOptions,
    entryPoints: [path.join(PACKAGES_SERVER_DIR, 'src', 'index.ts')],
    outfile: serverOut,
  });

  await esbuild.build({
    ...commonOptions,
    entryPoints: [path.join(PACKAGES_SERVER_DIR, 'src', 'cli-mcp.ts')],
    outfile: mcpOut,
  });

  console.log(
    `[esbuild] whiteboard-server.mjs (${formatBytes(fs.statSync(serverOut).size)}), whiteboard-mcp.mjs (${formatBytes(fs.statSync(mcpOut).size)})`,
  );
}

function copyWebDistToResources() {
  console.log('\n==> 复制前端构建产物到 Tauri resources/web');
  const indexHtml = path.join(PACKAGES_WEB_DIST_DIR, 'index.html');
  if (!fs.existsSync(indexHtml)) {
    throw new Error(
      `未找到前端构建产物 ${indexHtml}，请先运行 pnpm.cmd run build。`,
    );
  }
  fs.rmSync(RESOURCES_WEB_DIR, { recursive: true, force: true });
  fs.mkdirSync(RESOURCES_WEB_DIR, { recursive: true });
  fs.cpSync(PACKAGES_WEB_DIST_DIR, RESOURCES_WEB_DIR, { recursive: true });
  console.log(
    `[web] 已复制 ${path.relative(REPO_ROOT, PACKAGES_WEB_DIST_DIR)} -> ${path.relative(REPO_ROOT, RESOURCES_WEB_DIR)} (${formatBytes(directorySizeBytes(RESOURCES_WEB_DIR))})`,
  );
}

function applyMsvcSetupBat(env, batPath) {
  const raw = fs.readFileSync(batPath, 'utf8');
  const baseDir = `${path.dirname(batPath)}\\`;
  const pathKey = getEnvPathKey(env);

  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!/^set\s+/i.test(line)) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;

    const varName = line.slice(4, eqIdx).trim();
    let varValue = line.slice(eqIdx + 1).trim();
    varValue = varValue.replaceAll('%~dp0', baseDir);
    varValue = varValue.replace(/%PATH%/gi, env[pathKey] ?? '');

    if (varName.toLowerCase() === 'path') {
      env[pathKey] = varValue;
    } else {
      env[varName] = varValue;
    }
  }
}

function prepareRustAndMsvcEnv() {
  const env = { ...process.env };
  const isWin = process.platform === 'win32';

  // 1. Detect Rust / Cargo
  let cargoExe = findInPath(env, isWin ? 'cargo.exe' : 'cargo');
  if (!cargoExe) {
    const rustCandidates = [
      ...DEFAULT_RUST_BIN_CANDIDATES,
      path.join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.cargo', 'bin'),
    ];
    for (const dir of rustCandidates) {
      const candidate = path.join(dir, isWin ? 'cargo.exe' : 'cargo');
      if (fs.existsSync(candidate)) {
        prependPath(env, dir);
        cargoExe = candidate;
        break;
      }
    }
  }
  if (!cargoExe) {
    throw new Error(
      `未检测到 Rust 工具链 (cargo.exe)。请安装 Rust 或将其加入 PATH。`,
    );
  }

  // Reuse warm Cargo cache when CARGO_HOME is unset
  if (!env.CARGO_HOME) {
    const warmCache = DEFAULT_CARGO_CACHE_CANDIDATES.find((c) => fs.existsSync(c));
    if (warmCache) {
      env.CARGO_HOME = warmCache;
    }
  }

  // 2. Detect MSVC + Windows SDK on Windows
  if (isWin) {
    const hasLink = Boolean(findInPath(env, 'link.exe'));
    const hasRc = Boolean(findInPath(env, 'rc.exe'));
    const hasLib = Boolean(env.LIB && env.INCLUDE);

    if (!hasLink || !hasRc || !hasLib) {
      const setupBat = DEFAULT_MSVC_SETUP_BAT_CANDIDATES.find((b) => fs.existsSync(b));
      if (setupBat) {
        applyMsvcSetupBat(env, setupBat);
        console.log(`[msvc] 已加载便携版 MSVC + Windows SDK 环境: ${setupBat}`);
      } else {
        throw new Error(
          `未检测到 MSVC link.exe / rc.exe / LIB / INCLUDE，且未找到便携版 setup_x64.bat (${DEFAULT_MSVC_SETUP_BAT_CANDIDATES.join(', ')})。`,
        );
      }
    }

    const linkExe = findInPath(env, 'link.exe');
    const rcExe = findInPath(env, 'rc.exe');
    if (!linkExe || !rcExe) {
      throw new Error(
        `MSVC 环境不完整: link.exe=${linkExe ?? '缺失'}, rc.exe=${rcExe ?? '缺失'}`,
      );
    }
    console.log(`[rust] cargo=${cargoExe}`);
    console.log(`[msvc] link=${linkExe}`);
    console.log(`[sdk]  rc=${rcExe}`);
  }

  return { cargoExe, env };
}

function cleanupStaleParkedBinaries() {
  const releaseParent = path.dirname(RELEASE_DIR);
  if (!fs.existsSync(releaseParent)) return;
  for (const name of fs.readdirSync(releaseParent)) {
    if (!name.startsWith('.Whiteboard-prev-')) continue;
    try {
      fs.rmSync(path.join(releaseParent, name), { force: true });
    } catch {
      // Still running; will be cleaned on a future build after user closes old window.
    }
  }
}

function copyFileSafe(src, dst, label, allowWindowsHotSwap = false) {
  try {
    fs.copyFileSync(src, dst);
    return;
  } catch (err) {
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM')) {
      if (allowWindowsHotSwap && process.platform === 'win32' && fs.existsSync(dst)) {
        const parked = path.join(
          path.dirname(RELEASE_DIR),
          `.Whiteboard-prev-${Date.now()}.exe`,
        );
        try {
          fs.renameSync(dst, parked);
          fs.copyFileSync(src, dst);
          console.log(
            `[release] 检测到旧版 ${label} 正在运行，已安全热替换为新版（旧镜像暂存至 ${path.relative(REPO_ROOT, parked)}，关闭旧窗口后将自动清理）`,
          );
          return;
        } catch {
          // Fall through to helpful error below
        }
      }
      throw new Error(
        `无法覆盖 ${label} (${dst}): 文件正被占用。请先关闭正在运行的 Whiteboard.exe 后重试。`,
      );
    }
    throw err;
  }
}

export function bundlePluginAssets(templatesDir, embedHtml, resourcesDir) {
  const target = path.join(resourcesDir, 'plugins');
  fs.rmSync(target, { recursive: true, force: true });
  fs.mkdirSync(target, { recursive: true });
  for (const name of ['shared', 'antigravity', 'codex', 'deepseek']) {
    fs.cpSync(path.join(templatesDir, name), path.join(target, name), { recursive: true });
  }
  fs.copyFileSync(embedHtml, path.join(target, 'whiteboard-embed.html'));
}

function assemblePortableRelease() {
  console.log('\n==> 组装独立便携桌面端 release/Whiteboard/');
  const exeName = process.platform === 'win32' ? 'Whiteboard.exe' : 'Whiteboard';
  const builtExe = path.join(DESKTOP_TAURI_DIR, 'target', 'release', exeName);
  if (!fs.existsSync(builtExe)) {
    throw new Error(`未找到编译产物: ${builtExe}`);
  }

  cleanupStaleParkedBinaries();
  fs.mkdirSync(path.join(RELEASE_RESOURCES_DIR, 'server'), { recursive: true });
  fs.mkdirSync(path.join(RELEASE_RESOURCES_DIR, 'runtime'), { recursive: true });

  const dstExe = path.join(RELEASE_DIR, exeName);
  copyFileSafe(builtExe, dstExe, exeName, true);

  copyFileSafe(
    path.join(RESOURCES_SERVER_DIR, 'whiteboard-server.mjs'),
    path.join(RELEASE_RESOURCES_DIR, 'server', 'whiteboard-server.mjs'),
    'whiteboard-server.mjs',
  );
  copyFileSafe(
    path.join(RESOURCES_SERVER_DIR, 'whiteboard-mcp.mjs'),
    path.join(RELEASE_RESOURCES_DIR, 'server', 'whiteboard-mcp.mjs'),
    'whiteboard-mcp.mjs',
  );

  const releaseWebDir = path.join(RELEASE_RESOURCES_DIR, 'web');
  fs.rmSync(releaseWebDir, { recursive: true, force: true });
  fs.mkdirSync(releaseWebDir, { recursive: true });
  fs.cpSync(RESOURCES_WEB_DIR, releaseWebDir, { recursive: true });
  bundlePluginAssets(RESOURCES_PLUGINS_DIR, path.join(RESOURCES_PLUGINS_DIR, 'whiteboard-embed.html'), RELEASE_RESOURCES_DIR);

  const runtimeName = process.platform === 'win32' ? 'node.exe' : 'node';
  const dstNode = path.join(RELEASE_RESOURCES_DIR, 'runtime', runtimeName);
  const srcNodeSize = fs.statSync(process.execPath).size;
  const needCopyNode =
    !fs.existsSync(dstNode) || fs.statSync(dstNode).size !== srcNodeSize;
  if (needCopyNode) {
    copyFileSafe(process.execPath, dstNode, runtimeName);
  }

  return {
    exePath: dstExe,
    exeSize: fs.statSync(dstExe).size,
    serverSize: fs.statSync(
      path.join(RELEASE_RESOURCES_DIR, 'server', 'whiteboard-server.mjs'),
    ).size,
    mcpSize: fs.statSync(
      path.join(RELEASE_RESOURCES_DIR, 'server', 'whiteboard-mcp.mjs'),
    ).size,
    nodeSize: fs.statSync(dstNode).size,
    totalSize: directorySizeBytes(RELEASE_DIR),
  };
}

// ---------------------------------------------------------------------------
// 3. Main Pipeline
// ---------------------------------------------------------------------------

async function main() {
  const startedAt = Date.now();
  console.log('==========================================================');
  console.log(' 白板 (Whiteboard) · Tauri v2 独立 Windows 桌面端构建');
  console.log('==========================================================');

  ensureIcons();
  if (ICONS_ONLY) {
    return;
  }

  if (!SKIP_PNPM_BUILD) {
    if (process.platform === 'win32') {
      runStep(
        '构建 Workspace 包 (protocol -> engine -> server -> web)',
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', 'pnpm.cmd run build'],
        { cwd: REPO_ROOT },
      );
    } else {
      runStep(
        '构建 Workspace 包 (protocol -> engine -> server -> web)',
        'pnpm',
        ['run', 'build'],
        { cwd: REPO_ROOT },
      );
    }
  }

  await bundleServerEntrypoints();
  copyWebDistToResources();
  bundlePluginAssets(path.join(REPO_ROOT, 'packages/plugins'), path.join(PACKAGES_WEB_DIR, 'dist-embed', 'whiteboard-embed.html'), RESOURCES_DIR);

  const { cargoExe, env } = prepareRustAndMsvcEnv();
  const forceOffline = process.env.WHITEBOARD_CARGO_OFFLINE === '1';
  const forceOnline = process.env.WHITEBOARD_CARGO_ONLINE === '1';
  const hasWarmCache = Boolean(
    env.CARGO_HOME &&
      fs.existsSync(path.join(env.CARGO_HOME, 'registry', 'cache')),
  );

  if (forceOffline || (!forceOnline && hasWarmCache)) {
    console.log('\n==> 编译 Tauri v2 原生可执行文件 (cargo build --release --offline)');
    const offlineRes = spawnSync(cargoExe, ['build', '--release', '--offline'], {
      cwd: DESKTOP_TAURI_DIR,
      env,
      stdio: 'inherit',
    });
    if (offlineRes.error) {
      throw new Error(`cargo 启动失败: ${offlineRes.error.message}`);
    }
    if (offlineRes.status !== 0) {
      if (forceOffline) {
        throw new Error(`cargo build --release --offline 失败，退出码: ${offlineRes.status}`);
      }
      console.log('\n[cargo] 离线缓存未命中全部依赖，自动回退在线模式重试 cargo build --release ...');
      runStep('编译 Tauri v2 原生可执行文件 (cargo build --release)', cargoExe, ['build', '--release'], {
        cwd: DESKTOP_TAURI_DIR,
        env,
      });
    }
  } else {
    runStep('编译 Tauri v2 原生可执行文件 (cargo build --release)', cargoExe, ['build', '--release'], {
      cwd: DESKTOP_TAURI_DIR,
      env,
    });
  }

  const summary = assemblePortableRelease();
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);

  console.log('\n==========================================================');
  console.log(` ✅ 编译完成！耗时 ${elapsedSec}s`);
  console.log(` 可执行文件: ${summary.exePath}`);
  console.log(` 相对路径  : ${path.relative(REPO_ROOT, summary.exePath)}`);
  console.log(` Exe 体积  : ${formatBytes(summary.exeSize)}`);
  console.log(` 后端打包  : whiteboard-server.mjs (${formatBytes(summary.serverSize)}) + whiteboard-mcp.mjs (${formatBytes(summary.mcpSize)})`);
  console.log(` 内置运行时: node.exe (${formatBytes(summary.nodeSize)})`);
  console.log(` 便携包总计: ${formatBytes(summary.totalSize)} (${path.relative(REPO_ROOT, RELEASE_DIR)})`);
  console.log(' 使用方式  : 直接双击 Whiteboard.exe 打开 1360×860 独立窗口（零黑框 / 零 PowerShell）');
  console.log('==========================================================');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) main().catch((err) => {
  console.error(`\n❌ 构建失败: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
