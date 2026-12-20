import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.ts', 'cloud-relay/test/**/*.test.ts'],
    setupFiles: ['packages/browser-extension/test/setup-page-scripts.ts'],
  },
});
