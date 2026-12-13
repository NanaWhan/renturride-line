import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  root: resolve(import.meta.dirname, 'web'),
  base: '/demo-3d/',
  build: {
    outDir: resolve(import.meta.dirname, 'public/demo-3d'),
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      input: resolve(import.meta.dirname, 'web/src/main.tsx'),
      output: {
        entryFileNames: 'demo-3d.js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        assetFileNames: 'demo-3d.[ext]',
      },
    },
  },
});
