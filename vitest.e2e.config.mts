import { defineConfig } from 'vitest/config'

// End-to-end tests drive the built Electron app (run `npm run build` first).
export default defineConfig({
  test: {
    include: ['apps/*/e2e/**/*.e2e.ts'],
    hookTimeout: 180_000,
    testTimeout: 60_000,
    fileParallelism: false
  }
})
