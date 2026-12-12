import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(SCRIPT_DIR, '..');
const CONFIG_PATH = path.join(WEB_ROOT, 'vite.embed.config.ts');
const OUTPUT_DIR = path.join(WEB_ROOT, 'dist-embed');
const OUTPUT_HTML = path.join(OUTPUT_DIR, 'whiteboard-embed.html');
const MAX_EMBED_BYTES = 2 * 1024 * 1024; // Strict < 2 MiB assertion

await build({
  root: WEB_ROOT,
  configFile: CONFIG_PATH,
});

if (!fs.existsSync(OUTPUT_HTML)) {
  throw new Error(`Missing single-file embed output: ${OUTPUT_HTML}`);
}

const entries = fs.readdirSync(OUTPUT_DIR);
if (entries.length !== 1 || entries[0] !== 'whiteboard-embed.html') {
  throw new Error(
    `Expected dist-embed/ to contain ONLY whiteboard-embed.html, found: ${entries.join(', ')}`,
  );
}

const html = fs.readFileSync(OUTPUT_HTML, 'utf8');
const byteLength = Buffer.byteLength(html, 'utf8');
const mib = (byteLength / (1024 * 1024)).toFixed(3);

if (html.includes('__VITE_PRELOAD__')) {
  throw new Error('Unresolved Vite preload marker in the embedded sidebar. Check generateBundle hook order.');
}

if (byteLength <= 0 || byteLength >= MAX_EMBED_BYTES) {
  throw new Error(
    `Embed HTML size ${byteLength} bytes (${mib} MiB) exceeds < 2 MiB budget (${MAX_EMBED_BYTES} bytes)`,
  );
}

if (
  /<script\b[^>]*\bsrc=/i.test(html) ||
  /<link\b[^>]*\bhref=/i.test(html) ||
  /(?:src|href)=["'][^"']*\/assets\//i.test(html)
) {
  throw new Error(
    'Embed HTML contains un-inlined external <script src>, <link href>, or /assets/ references',
  );
}

console.log(
  `[build:embed] Verified single-file dist-embed/whiteboard-embed.html: ${byteLength} bytes (${mib} MiB < 2.000 MiB, zero external /assets/ refs)`,
);
