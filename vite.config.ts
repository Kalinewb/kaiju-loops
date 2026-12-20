import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { resolve } from 'node:path';
import { stampBuiltServiceWorker } from './web/sw-build.ts';

export default defineConfig({
  root: 'web',
  plugins: [
    react(),
    tailwind(),
    // Fills in sw.js's version and file list, so every deploy replaces the offline shell.
    { name: 'vibmngr-stamp-sw', apply: 'build', writeBundle(options) { stampBuiltServiceWorker(resolve(options.dir ?? 'dist/web')); } },
  ],
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: { port: 5173, proxy: { '/api': 'http://localhost:3210' } },
});
