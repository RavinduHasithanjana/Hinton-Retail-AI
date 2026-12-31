import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.js'],
    // Integration tests share one scratch database: run files sequentially.
    fileParallelism: false,
    // Remote/WAN database: multi-roundtrip billing tests need generous budgets.
    pool: 'forks',
    testTimeout: 120_000,
    hookTimeout: 300_000,
  },
});
