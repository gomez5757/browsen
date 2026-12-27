import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { pruneResults, saveEvalResults } from '../src/daemon.js';

it('removes saved results after a day and leaves newer ones and other files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browsen-results-'));
  try {
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const name of ['old.json', 'new.json', 'old.txt']) writeFileSync(join(dir, name), '1');
    for (const name of ['old.json', 'old.txt']) utimesSync(join(dir, name), old, old);
    pruneResults(dir);
    expect(['old.json', 'new.json', 'old.txt'].filter(name => existsSync(join(dir, name)))).toEqual(['new.json', 'old.txt']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('saves large eval results for both tab.run and direct tab.eval and refuses symlinks', async () => {
  const root = mkdtempSync(join(tmpdir(), 'browsen-eval-save-'));
  const dir = join(root, 'results');
  const outside = join(root, 'outside');
  const link = join(root, 'link');
  mkdirSync(outside, { mode: 0o700 });
  try {
    const runOut = await saveEvalResults({ results: [{ do: 'eval', save: true, value: [1, 2, 3] }] }, 'tab.run', dir) as {
      results: [{ file: string; bytes: number; items: number }];
    };
    expect(runOut.results[0]).toMatchObject({ bytes: 7, items: 3 });
    expect(JSON.parse(readFileSync(runOut.results[0].file, 'utf8'))).toEqual([1, 2, 3]);
    if (process.platform !== 'win32') {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(runOut.results[0].file).mode & 0o777).toBe(0o600);
    }

    const directOut = await saveEvalResults({ save: true, value: { ok: true } }, 'tab.eval', dir) as {
      file: string; bytes: number;
    };
    expect(directOut.bytes).toBe(11);
    expect(JSON.parse(readFileSync(directOut.file, 'utf8'))).toEqual({ ok: true });

    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const target = join(outside, 'keep.json');
    writeFileSync(target, 'keep');
    utimesSync(target, old, old);
    symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
    pruneResults(link);
    expect(existsSync(target)).toBe(true);
    await expect(saveEvalResults({ save: true, value: 1 }, 'tab.eval', link)).rejects.toThrow('RESULT_SAVE_FAILED');

    const fileLink = join(dir, 'escape.json');
    try {
      symlinkSync(target, fileLink, 'file');
      pruneResults(dir);
      expect(existsSync(target)).toBe(true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
