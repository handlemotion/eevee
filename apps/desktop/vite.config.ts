import { resolve } from 'node:path';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const rendererRoot = resolve(import.meta.dirname, 'src/renderer/ui');
const outDir = resolve(import.meta.dirname, 'dist/renderer');

export default defineConfig({
  root: rendererRoot,
  base: './',
  plugins: [react(), tailwindcss()],
  build: {
    outDir,
    emptyOutDir: false,
    target: 'chrome120',
    assetsDir: 'assets',
    rollupOptions: {
      input: {
        composer: resolve(rendererRoot, 'composer.html'),
        chat: resolve(rendererRoot, 'chat.html'),
      },
    },
  },
  server: {
    fs: {
      allow: [resolve(import.meta.dirname, '..')],
    },
  },
});
