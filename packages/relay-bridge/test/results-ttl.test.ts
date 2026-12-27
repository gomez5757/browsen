import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { pruneResults } from '../src/daemon.js';

it('removes saved results after a day and leaves newer ones and other files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browsen-results-'));
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
  for (const name of ['old.json', 'new.json', 'old.txt']) writeFileSync(join(dir, name), '1');
  for (const name of ['old.json', 'old.txt']) utimesSync(join(dir, name), old, old);
  pruneResults(dir);
  expect(['old.json', 'new.json', 'old.txt'].filter(name => existsSync(join(dir, name)))).toEqual(['new.json', 'old.txt']);
  rmSync(dir, { recursive: true });
});
