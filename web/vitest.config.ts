import { defineConfig } from 'vitest/config';

// Pure-logic tests only (node environment, no DOM). Kept apart from vite.config.ts so tests don't
// load the React plugin or the dev server's proxy settings.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
});
