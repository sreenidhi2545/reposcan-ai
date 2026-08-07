import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Override with VITE_API_TARGET when the API runs on a non-default port.
const API_TARGET = process.env.VITE_API_TARGET || 'http://127.0.0.1:8000'

export default defineConfig({
  plugins: [
    react(),
    tailwindcss(),
  ],
  server: {
    port: 5173,
    proxy: {
      '/analyze': {
        target: API_TARGET,
        changeOrigin: true,
      },
      '/health': {
        target: API_TARGET,
        changeOrigin: true,
      },
      '/repo-health': {
        target: API_TARGET,
        changeOrigin: true,
      },
      '/chat': {
        target: API_TARGET,
        changeOrigin: true,
      },
      '/generate-fix-pr': {
        target: API_TARGET,
        changeOrigin: true,
      },
    },
  },
})
