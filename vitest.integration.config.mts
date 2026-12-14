import { defineConfig } from 'vitest/config'

// Integration tests run against real database servers (see docker-compose.yml and docs/TESTING.md).
export default defineConfig({
  test: {
    include: ['packages/*/src/**/*.integration.ts'],
    hookTimeout: 180_000,
    testTimeout: 60_000,
    fileParallelism: false
  }
})
