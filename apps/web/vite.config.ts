import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  // Workspace paketlerini (@voice/shared) dist yerine kaynaktan çöz — dev
  // sunucusu shared build edilmeden de çalışsın (api'nin --conditions karşılığı).
  resolve: { conditions: ['@voice/source'] },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:4000',
    },
  },
});
