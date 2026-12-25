import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_');
  return {
    plugins: [react()],
    server: {
      host: '127.0.0.1',
      proxy: {
        '/api': { target: `http://127.0.0.1:${env.VITE_API_PORT || 4317}`, changeOrigin: true },
      },
    },
    worker: { format: 'es' },
  };
});
