/// <reference types="vitest/config" />
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the API runs locally (cd cloud && RELAY_STORE=memory uvicorn
// service:app --port 8080); the dev server forwards API calls to it, so the
// app stays same-origin as in production.
const api = { target: 'http://127.0.0.1:8080', changeOrigin: false };

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: { '/api': api, '/whoami': api, '/extract': api },
  },
  test: { environment: 'node' },
});
