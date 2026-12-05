import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The Claudetrol server to proxy to: CLAUDETROL_PORT (its --port), default 7777. A bad value fails
// here instead of silently proxying to someone else's server on 7777.
const port = process.env.CLAUDETROL_PORT || '7777';
if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) {
  throw new Error(`CLAUDETROL_PORT must be a TCP port number, not ${JSON.stringify(port)}`);
}

// The server checks that the WS Origin host matches Host, so the proxy must keep the
// browser's Host header: do not set changeOrigin.
const target = `http://127.0.0.1:${port}`;

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // The app makes no cross-origin requests. Vite's default CORS lets a page on any other
    // localhost port read the app's source and the repo through /@fs/ (F17).
    cors: false,
    proxy: {
      '/ws': { target, ws: true },
      '/auth': { target },
      '/api': { target },
    },
  },
});
