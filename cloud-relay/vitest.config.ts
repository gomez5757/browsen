import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: fileURLToPath(new URL('../', import.meta.url)),
  test: {
    include: ['cloud-relay/test/relay.test.ts', 'packages/relay-bridge/test/enterprise.test.ts'],
  },
});
