import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { defineConfig } from 'vitest/config';

// Browsen refuses paths that go through links or short names, and a temporary folder is often one:
// C:\Users\RUNNER~1 on Windows, /var on macOS, where it is also too long for a socket.
process.env.TEMP = process.env.TMP = process.env.TMPDIR = realpathSync.native(process.platform === 'darwin' ? '/tmp' : tmpdir());

export default defineConfig({
  test: {
    // A busy computer takes over a second to write a file: vitest only waits one.
    expect: { poll: { timeout: 5_000 } },
    include: ['packages/*/test/**/*.test.ts', 'cloud-relay/test/**/*.test.ts'],
    setupFiles: ['packages/browser-extension/test/setup-page-scripts.ts'],
  },
});
