import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';

const rawDevPort = Number(process.env.WORKBENCH_DEV_PORT);
const devPort = Number.isInteger(rawDevPort) && rawDevPort >= 1 && rawDevPort <= 65535 ? rawDevPort : 5173;
const rawApiPort = Number(process.env.WORKBENCH_PORT);
const apiPort = Number.isInteger(rawApiPort) && rawApiPort >= 1 && rawApiPort <= 65535 ? rawApiPort : 4310;

export default defineConfig({
  plugins: [react()],
  root: path.resolve(__dirname, 'src/web'),
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, 'src/shared'),
    },
  },
  server: {
    host: '127.0.0.1',
    port: devPort,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${apiPort}`,
        changeOrigin: true,
      },
    },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist/web'),
    emptyOutDir: true,
  },
});
