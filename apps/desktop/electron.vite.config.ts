import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Workspace packages ship TypeScript source, so they are bundled instead of externalized.
const workspace = ['@meridian/core', '@meridian/ipc-contract']

export default defineConfig({
  main: {
    build: {
      externalizeDeps: { exclude: workspace },
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          worker: resolve(__dirname, 'src/worker/index.ts')
        }
      }
    }
  },
  preload: {
    build: { externalizeDeps: { exclude: workspace } }
  },
  renderer: {
    plugins: [react()]
  }
})
