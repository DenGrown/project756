import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  root: fileURLToPath(new URL('./harness', import.meta.url)),
  base: './',
  publicDir: fileURLToPath(new URL('../../packages/frontend/public', import.meta.url)),
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL('./harness-dist', import.meta.url)),
    emptyOutDir: true,
    minify: 'esbuild',
    sourcemap: false,
  },
  server: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
    fs: {
      allow: [fileURLToPath(new URL('../..', import.meta.url))],
    },
  },
  preview: {
    host: '127.0.0.1',
    port: 5174,
    strictPort: true,
  },
  logLevel: 'info',
  configFile: false,
});
