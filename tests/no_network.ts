import { beforeEach, vi } from 'vitest';

/** Every test brings its own fake fetch; reaching for the real one is a bug in the test. */
beforeEach(() => {
  vi.stubGlobal('fetch', () => {
    throw new Error('a test tried to use the real network');
  });
});
