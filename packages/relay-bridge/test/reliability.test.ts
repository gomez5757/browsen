import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { downloadWatch, uploadLocal } from '../src/io/files.js';

describe('local files', () => {
  it.each(['../../Windows/System32', '..\\..\\Windows\\System32', 'C:\\Windows\\System32', 'C:relative',
    '/etc/passwd', '\\\\server\\share\\file', 'safe.txt:stream', 'dir./file', 'NUL.txt'])(
    'rejects unsafe upload paths (%s)', async path => {
      await expect(uploadLocal('unneeded', path, 10)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    });

  it('rejects linked ancestors of the upload and download roots', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'browsen-file-root-'));
    try {
      const actual = join(directory, 'actual');
      const alias = join(directory, 'alias');
      await mkdir(join(actual, 'nested'), { recursive: true });
      await writeFile(join(actual, 'nested', 'report.txt'), 'report');
      await symlink(actual, alias, process.platform === 'win32' ? 'junction' : 'dir');
      const root = join(alias, 'nested');
      await expect(uploadLocal(root, 'report.txt', 10)).rejects.toMatchObject({ code: 'INVALID_PATH' });
      await expect(downloadWatch(1, root, new Set([1]), async () => ({
        id: 1, state: 'complete', filename: join(root, 'report.txt'),
      }))).rejects.toMatchObject({ code: 'INVALID_PATH' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('limits upload size and rejects a symlink or junction leading outside the root', async () => {
    const base = await mkdtemp(join(tmpdir(), 'browsen-reliability-'));
    try {
      const root = join(base, 'root');
      await mkdir(root);
      await writeFile(join(root, 'hello.txt'), 'hello');
      expect(await uploadLocal(root, 'hello.txt', 5)).toEqual({ name: 'hello.txt', data: Buffer.from('hello') });
      await expect(uploadLocal(root, 'hello.txt', 4)).rejects.toMatchObject({ code: 'TOO_LARGE' });
      const other = join(base, 'other');
      await mkdir(other);
      await writeFile(join(other, 'hello.txt'), 'secret');
      await symlink(other, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
      await expect(uploadLocal(root, 'escape/hello.txt', 100)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it('discloses only contained relative paths for authorized downloads, even after revocation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'browsen-download-'));
    try {
      const ids = new Set([7]);
      const filename = join(root, 'report.txt');
      await writeFile(filename, 'report');
      const lookup = vi.fn(async () => ({ id: 7, filename, state: 'complete' as const }));
      await expect(downloadWatch(8, root, ids, lookup)).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
      expect(lookup).not.toHaveBeenCalled();
      expect(await downloadWatch(7, root, ids, lookup)).toEqual({ state: 'complete', relativePath: 'report.txt' });
      const report = await lookup();
      expect(await downloadWatch(7, root, ids, async () => ({ ...report, requiresUserAction: true })))
        .toEqual({ state: 'HANDOVER_REQUIRED' });
      await expect(downloadWatch(7, root, ids, async () => ({ ...report, filename: '../outside' })))
        .rejects.toMatchObject({ code: 'INVALID_PATH' });
      await expect(downloadWatch(7, root, ids, async () => { ids.clear(); return report; }))
        .rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
