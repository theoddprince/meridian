import { resolve } from 'node:path'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'

// Workspace packages ship TypeScript source, so they are bundled instead of externalized.
const workspace = ['@meridian/core', '@meridian/ipc-contract', '@meridian/sql-tools']
// Only "dependencies" stay external (installed in the app's node_modules). devDependencies used at runtime,
// such as @sentry/electron, are bundled, so the installer carries only the code used.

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
    plugins: [react()],
    resolve: {
      // Monaco's export map only serves .js files; its stylesheets are imported through this alias.
      alias: { '@monaco-esm': resolve(__dirname, '../../node_modules/monaco-editor/esm/vs') }
    }
  }
})
