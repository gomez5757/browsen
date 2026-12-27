import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

// Keep the bridge lifecycle external so commands and the entry point share one closer.
// Only inline modules needed for initialize and tools/list. Other commands stay lazy.
const inline = new Set(['./mcp-server.js', './agent-space.js', './tool-catalog.js', '@browsen/core-protocol/limits']);
const entry = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const bundle = await rolldown({
  input: entry,
  platform: 'node',
  external: (id, importer, resolved) => Boolean(importer) && !resolved && !inline.has(id),
});
try {
  const { output } = await bundle.generate({
    format: 'esm',
    codeSplitting: false,
    comments: false,
    minify: { compress: true, mangle: { toplevel: true } },
  });
  if (output.length !== 1 || !output[0].code?.startsWith('#!/usr/bin/env node')) {
    throw new Error('Expected a single executable CLI entry point');
  }
  await writeFile(entry, output[0].code);
} finally {
  await bundle.close();
}
