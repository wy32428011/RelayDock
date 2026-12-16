import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const csp = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; base-uri 'none'; form-action 'none'; connect-src 'none'; frame-src 'none'; object-src 'none'";

export default defineConfig({
  root: fileURLToPath(new URL('./', import.meta.url)),
  base: './',
  plugins: [react(), {
    name: 'relaydock-local-csp',
    apply: 'build',
    transformIndexHtml: () => [{ tag: 'meta', attrs: { 'http-equiv': 'Content-Security-Policy', content: csp }, injectTo: 'head-prepend' }],
  }],
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    target: 'es2023',
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: 'vendor-react',
              test: /node_modules[\\/](react|react-dom|scheduler)[\\/]/,
              priority: 40,
            },
            {
              name: 'chunk-db-shared',
              test: /node_modules[\\/](zustand|use-sync-external-store)[\\/]/,
              priority: 30,
            },
            {
              name: 'chunk-db-editor',
              test: /node_modules[\\/](@codemirror|@lezer|sql-formatter|crelt|style-mod|w3c-keyname)[\\/]/,
              priority: 20,
            },
            {
              name: 'chunk-db-grid',
              test: /node_modules[\\/]@tanstack[\\/]/,
              priority: 20,
            },
            {
              name: 'chunk-db-er',
              test: /node_modules[\\/](@xyflow|@dagrejs|d3-[^\\/]+|classcat|react-compiler-runtime)[\\/]/,
              priority: 20,
            },
            {
              name: 'chunk-db-bi',
              test: /node_modules[\\/](echarts|zrender)[\\/]/,
              priority: 20,
            },
          ],
        },
      },
    },
  },
});
