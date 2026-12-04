import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['gateway/**/test/**/*.test.ts', 'conformance/**/test/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/*.e2e.test.ts'],
    testTimeout: 15_000,
  },
});
