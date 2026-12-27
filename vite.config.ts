import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const API_PATHS = ['/tenants', '/system', '/transfers', '/payout-batches', '/webhook-events', '/mock-webhook', '/simulations'];

export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: 'dist', emptyOutDir: true },
  // Only for `npm run dev:web`. In production the API serves the built files itself.
  server: { port: 5174, proxy: Object.fromEntries(API_PATHS.map((path) => [path, 'http://localhost:3000'])) },
});
