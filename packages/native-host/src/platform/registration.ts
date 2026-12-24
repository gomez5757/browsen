import { randomUUID } from 'node:crypto';
import { chmod, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const dir = await lstat(path);
  if (!dir.isDirectory() || dir.uid !== process.getuid?.()) throw new Error('Unsafe native host directory');
  if ((dir.mode & 0o777) !== 0o700) await chmod(path, 0o700);
}

export async function publishFile(path: string, data: string, mode: 0o600 | 0o700 = 0o600) {
  await privateDirectory(dirname(path));
  const pending = path + '.' + randomUUID();
  try {
    await writeFile(pending, data, { mode, flag: 'wx', flush: true });
    await chmod(pending, mode);
    await rename(pending, path);
  } finally { await rm(pending, { force: true }); }
}

export async function protectedFile(path: string, executable = false) {
  const stat = await lstat(path).catch(() => undefined);
  return !!stat && stat.isFile() && stat.uid === process.getuid?.() &&
    (executable ? [0o700, 0o755].includes(stat.mode & 0o777) : (stat.mode & 0o777) === 0o600);
}
