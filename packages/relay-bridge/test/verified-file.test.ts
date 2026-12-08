import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readVerifiedFile } from '../src/io/verified-file.js';

let root: string;
let file: string;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'browsen verified long name '));
  file = join(root, 'receta de prueba.json');
  await writeFile(file, '{"ok":true}');
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

function shortPath(path: string): string {
  const script = `(New-Object -ComObject Scripting.FileSystemObject).GetFile($env:TARGET).ShortPath`;
  return execFileSync('powershell', ['-NoProfile', '-Command', script], { env: { ...process.env, TARGET: path }, encoding: 'utf8' }).trim();
}

describe('readVerifiedFile', () => {
  it('reads a file through its 8.3 short path on Windows', async ({ skip }) => {
    if (process.platform !== 'win32') skip();
    const short = shortPath(file);
    if (!short.includes('~')) skip();
    await expect(readVerifiedFile(short, 1000)).resolves.toEqual(Buffer.from('{"ok":true}'));
  });

  it('still rejects a link anywhere in the path', async ({ skip }) => {
    const link = join(root, 'enlace');
    try { await symlink(root, link, 'junction'); } catch { skip(); }
    await expect(readVerifiedFile(join(link, 'receta de prueba.json'), 1000)).rejects.toMatchObject({ code: 'INVALID_PATH' });
  });
});
