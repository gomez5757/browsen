import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { downloadFolder, safeFilePart } from '@browsen/core-protocol';
import { expect, it, vi } from 'vitest';
import { savePdf } from '../src/io/pdf.js';

it('sanitises filenames and picks a single recipe or site directory', () => {
  expect(safeFilePart('CON .txt', 'page')).toBe('_CON .txt');
  expect(safeFilePart('LPT¹', 'page')).toBe('_LPT¹');
  expect(safeFilePart('..\\a/b:<c>?*|. ', 'page')).toBe('.._a_b__c____');
  expect(safeFilePart('...', 'page')).toBe('page');
  expect(safeFilePart('x'.repeat(119) + '🙂', 'page')).toHaveLength(119);
  expect(downloadFolder(undefined, 'https://example.test:8443/path')).toBe('Browsen/example.test');
  expect(downloadFolder('recipe-1', 'https://example.test/path')).toBe('Browsen/recipe-1');
  expect(downloadFolder('../../elsewhere', '')).toBe('Browsen/.._.._elsewhere');
});

it('writes PDFs without overwriting existing files or traversing directories', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browsen-pdf-'));
  vi.stubEnv('BROWSEN_DOWNLOAD_DIR', root);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 8, 12));
  const payload = { data: Buffer.from('%PDF-1.7\ncontent').toString('base64'), name: '../CON.pdf', folder: 'Browsen/../recipes' };
  try {
    const files = await Promise.all([savePdf(payload), savePdf(payload), savePdf(payload)]);
    expect(files.map(file => basename(file)).sort()).toEqual([
      '2026-12-08-.._CON-2.pdf', '2026-12-08-.._CON-3.pdf', '2026-12-08-.._CON.pdf',
    ]);
    for (const file of files) {
      expect(dirname(file)).toBe(join(root, 'Browsen', '.._recipes'));
      expect(await readFile(file, 'base64')).toBe(payload.data);
    }
    await expect(savePdf({ ...payload, data: 'c2VjcmV0' })).rejects.toThrow('PDF_INVALID');
    await expect(savePdf({ ...payload, data: 'A'.repeat(16_000_004) })).rejects.toThrow('PDF_TOO_LARGE');
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});
