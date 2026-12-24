import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readVerifiedFile, writeVerifiedFile } from '../src/io/verified-file.js';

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

function permissions(path: string): string {
  return execFileSync('powershell', ['-NoProfile', '-Command', '[IO.Directory]::GetAccessControl($env:TARGET).Sddl'], { env: { ...process.env, TARGET: path }, encoding: 'utf8' }).trim();
}

describe('writeVerifiedFile', () => {
  it('closes the new file only, never the working folder or the folder around it', async ({ skip }) => {
    if (process.platform !== 'win32') skip();
    // The name has the characters that once were read as paths of their own: "." is the working folder.
    const folder = join(root, 'privada.v1');
    await mkdir(folder);
    const target = join(folder, 'a.b.json');
    const before = [permissions(process.cwd()), permissions(folder)];
    await writeVerifiedFile(target, Buffer.from('{}'), 100);
    expect([permissions(process.cwd()), permissions(folder)]).toEqual(before);
    expect(permissions(target)).toMatch(/D:P/);
    await expect(readVerifiedFile(target, 100)).resolves.toEqual(Buffer.from('{}'));
  // Six PowerShell starts take longer when the whole suite loads the machine.
  }, 20_000);

  it('checks files that are read together one by one', async () => {
    const good = join(root, 'buena.json');
    await writeFile(good, '1');
    const results = await Promise.allSettled([readVerifiedFile(good, 10), readVerifiedFile(join(root, 'no existe.json'), 10), readVerifiedFile(file, 100)]);
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'fulfilled']);
  });
});
