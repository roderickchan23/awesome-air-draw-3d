import { defineConfig } from 'vite';

export default defineConfig({
  // GitHub Pages 项目站点路径：https://roderickchan23.github.io/awesome-air-draw-3d/
  base: '/awesome-air-draw-3d/',
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: false
  },
  preview: {
    host: '127.0.0.1',
    port: 4173
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 1200
  }
});
