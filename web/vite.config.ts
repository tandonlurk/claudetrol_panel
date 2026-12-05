import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The server checks that the WS Origin host matches Host, so the proxy must keep the
// browser's Host header: do not set changeOrigin.
const target = 'http://127.0.0.1:7777';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/ws': { target, ws: true },
      '/auth': { target },
      '/api': { target },
    },
  },
});
