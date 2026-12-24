import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    testTimeout: 20_000,
    // No test may reach the network: every HTTP call goes through a fake fetch.
    setupFiles: ['tests/no_network.ts'],
  },
});
