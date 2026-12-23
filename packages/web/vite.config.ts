import { defineConfig, type PluginOption } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

export default defineConfig({
  plugins: [react() as unknown as PluginOption, tailwindcss() as unknown as PluginOption],
  server: {
    host: '127.0.0.1',
    port: 41974,
    proxy: {
      '/api': 'http://127.0.0.1:41973',
      '/oauth': 'http://127.0.0.1:41973',
      '/bootstrap': 'http://127.0.0.1:41973',
      '/ws': {
        target: 'ws://127.0.0.1:41973',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: process.env.VITE_SOURCEMAP === 'true',
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes('node_modules/react/') || id.includes('node_modules/react-dom/') || id.includes('node_modules/scheduler/')) {
            return 'react-vendor';
          }
          if (id.includes('node_modules/lightweight-charts/') || id.includes('node_modules/fancy-canvas/')) {
            return 'charts-vendor';
          }
          if (id.includes('node_modules/lucide-react/') || id.includes('node_modules/zod/')) {
            return 'ui-vendor';
          }
          return undefined;
        },
      },
    },
  },
});
