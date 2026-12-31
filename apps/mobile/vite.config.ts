import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
const proxy = {
  '/api': { target: process.env.MOBILE_API_TARGET || 'http://127.0.0.1:4000', changeOrigin: true },
};
export default defineConfig({
  plugins: [react()],
  server: { port: 5174, strictPort: true, proxy },
  preview: { port: 4174, proxy },
});
