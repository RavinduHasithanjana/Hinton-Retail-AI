import { resolve } from 'node:path';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

// Editor terminals can inherit Node mode, which disables Electron's desktop APIs.
delete process.env.ELECTRON_RUN_AS_NODE;

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        output: {
          // Sandboxed renderers cannot execute ESM preloads — must be CJS.
          format: 'cjs',
          entryFileNames: '[name].cjs',
        },
      },
    },
  },
  renderer: {
    plugins: [
      react(),
      tailwindcss(),
      {
        // The strict CSP meta tag is for the packaged app (file://). In dev it
        // blocks Vite's inline react-refresh preamble → white screen.
        name: 'strip-csp-in-dev',
        apply: 'serve',
        transformIndexHtml(html: string): string {
          return html.replace(
            /<meta[^>]*Content-Security-Policy[^>]*>\s*/i,
            '',
          );
        },
      },
    ],
    resolve: {
      alias: {
        '@': resolve('src/renderer/src'),
      },
    },
  },
});
