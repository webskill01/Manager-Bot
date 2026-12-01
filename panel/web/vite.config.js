import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Two pages, one theme: index.html = EaseCab team panel, bots.html = bots panel (botpanel/).
// Dev: `node panel/server.js` (8110) + `npm run dev`; for the bots panel run
// `node botpanel/server.js` (8121) + `API=8121 npm run dev` and open /bots.html.
export default defineConfig({
  plugins: [react()],
  build: { rollupOptions: { input: { main: 'index.html', bots: 'bots.html' } } },
  server: { proxy: { '/api': `http://127.0.0.1:${process.env.API || 8110}` } },
});
