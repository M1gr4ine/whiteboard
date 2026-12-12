import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const ROOT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * Inlines emitted JS chunks and CSS stylesheets directly into `whiteboard-embed.html`
 * and deletes external `/assets/*` files from the output bundle so MCP Apps (`ui://`)
 * receive a 100% self-contained single-file HTML document.
 */
function inlineSingleFileHtmlPlugin(): Plugin {
  return {
    name: 'whiteboard-inline-singlefile-embed',
    enforce: 'post',
    // Vite resolves lazy-import preload markers during generateBundle, after user plugins.
    // Inline and remove the entry chunk only once that transform has run.
    generateBundle: {
      order: 'post',
      handler(_options, bundle) {
        const htmlKey = Object.keys(bundle).find((k) =>
          k.endsWith('whiteboard-embed.html'),
        );
        if (!htmlKey) {
          throw new Error('Expected whiteboard-embed.html in bundle output');
        }
        const htmlAsset = bundle[htmlKey];
        if (htmlAsset.type !== 'asset' || typeof htmlAsset.source !== 'string') {
          throw new Error('whiteboard-embed.html must be a string asset');
        }

        const cssBlocks: string[] = [];
        const jsBlocks: string[] = [];

        for (const [fileName, item] of Object.entries(bundle)) {
          if (fileName === htmlKey) continue;
          if (item.type === 'asset' && fileName.endsWith('.css')) {
            const cssText =
              typeof item.source === 'string'
                ? item.source
                : Buffer.from(item.source).toString('utf8');
            cssBlocks.push(cssText.replace(/<\/(style)/gi, '<\\/$1'));
            delete bundle[fileName];
          } else if (item.type === 'chunk' && item.isEntry) {
            jsBlocks.push(item.code.replace(/<\/(script)/gi, '<\\/$1'));
            delete bundle[fileName];
          } else {
            delete bundle[fileName];
          }
        }

        let html = htmlAsset.source;
        // Strip external stylesheet & modulepreload links
        html = html.replace(
          /<link\b[^>]*rel=["'](?:stylesheet|modulepreload)["'][^>]*>\s*/gi,
          '',
        );
        // Strip external entry module script tag
        html = html.replace(
          /<script\b[^>]*type=["']module["'][^>]*src=["'][^"']+["'][^>]*><\/script>\s*/gi,
          '',
        );

        if (cssBlocks.length > 0) {
          const inlineStyle = `<style>${cssBlocks.join('\n')}</style>\n  `;
          html = html.replace(/<\/head>/i, () => `${inlineStyle}</head>`);
        }

        if (jsBlocks.length > 0) {
          const inlineScript = `<script type="module">${jsBlocks.join('\n')}</script>\n  `;
          html = html.replace(/<\/body>/i, () => `${inlineScript}</body>`);
        }

        htmlAsset.source = html;
      },
    },
  };
}

export default defineConfig({
  publicDir: false,
  plugins: [react(), tailwindcss(), inlineSingleFileHtmlPlugin()],
  build: {
    outDir: 'dist-embed',
    emptyOutDir: true,
    sourcemap: false,
    cssCodeSplit: false,
    assetsInlineLimit: 10 * 1024 * 1024,
    modulePreload: false,
    rollupOptions: {
      input: path.resolve(ROOT_DIR, 'whiteboard-embed.html'),
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
