import preact from '@preact/preset-vite';
import { defineConfig } from 'vite';

const api = process.env.API_ORIGIN ?? 'http://127.0.0.1:3000';

export default defineConfig({
  root: 'web',
  plugins: [preact()],
  build: { outDir: '../dist/web', emptyOutDir: true },
  server: {
    port: 5173,
    strictPort: true,
    // In development the API and admin are served by the Hono server; Vite proxies to it.
    proxy: Object.fromEntries(
      ['/api', '/admin', '/health'].map((path) => [
        path,
        { target: api, changeOrigin: false, xfwd: true },
      ]),
    ),
  },
});
