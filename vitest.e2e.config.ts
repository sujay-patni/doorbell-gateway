import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['**/*.e2e.test.ts'],
    exclude: [
      '**/node_modules/**',
      ...(process.env['DOORBELL_E2E_TARGET'] === 'cloudflare' ? [] : ['gateway/adapters/cloudflare/**']),
    ],
    testTimeout: 120_000,
    hookTimeout: 120_000,
    fileParallelism: false,
  },
});
