import { constants, realpath as portableRealpath } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, join, parse, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const resolvePortablePath = promisify(portableRealpath);

function resolveVerifiedPath(path: string): Promise<string> {
  return realpath(path).catch((error: NodeJS.ErrnoException) => {
    // The Windows native resolver can reject a traversable ancestor under restricted directory grants.
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    return resolvePortablePath(path);
  });
}

export class VerifiedFileError extends Error {
  constructor(readonly code: 'INVALID_PATH' | 'TOO_LARGE' | 'FILE_UNAVAILABLE') {
    super(code);
  }
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function inspectPath(path: string): Promise<BigIntStats[]> {
  const root = parse(path).root;
  const entries = [root];
  for (const segment of path.slice(root.length).split(sep)) {
    entries.push(resolve(entries.at(-1)!, segment));
  }
  const stats: BigIntStats[] = [];
  for (const [index, entry] of entries.entries()) {
    const info = await lstat(entry, { bigint: true });
    const leaf = index === entries.length - 1;
    if (info.isSymbolicLink() || (leaf ? !info.isFile() : !info.isDirectory()) ||
        relative(entry, await resolveVerifiedPath(entry)) !== '') {
      throw new VerifiedFileError('INVALID_PATH');
    }
    stats.push(info);
  }
  return stats;
}

// Windows may hand out 8.3 aliases such as RUNNER~1; spell each one out so the link check compares like with like.
async function expandShortNames(path: string): Promise<string> {
  if (process.platform !== 'win32' || !path.includes('~')) return path;
  let current = parse(path).root;
  for (const segment of path.slice(current.length).split(sep)) {
    let next = join(current, segment);
    if (segment.includes('~') && !(await lstat(next)).isSymbolicLink()) next = join(current, basename(await resolveVerifiedPath(next)));
    current = next;
  }
  return current;
}

async function openVerifiedFile(requested: string) {
  const path = await expandShortNames(requested);
  const before = await inspectPath(path);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    const after = await inspectPath(path);
    if (!info.isFile() || info.nlink !== 1n || !sameFile(info, before.at(-1)!) ||
        info.dev !== before.at(-2)!.dev || !before.every((entry, index) => sameFile(entry, after[index]!))) {
      throw new VerifiedFileError('INVALID_PATH');
    }
    return { handle, info };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function verifyRegularFile(path: string): Promise<void> {
  const { handle } = await openVerifiedFile(resolve(path));
  await handle.close();
}

export async function readVerifiedFile(path: string, maxBytes: number): Promise<Buffer> {
  const { handle, info } = await openVerifiedFile(resolve(path));
  try {
    if (info.size > BigInt(maxBytes)) throw new VerifiedFileError('TOO_LARGE');
    const data = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new VerifiedFileError('FILE_UNAVAILABLE');
      offset += bytesRead;
    }
    const final = await handle.stat({ bigint: true });
    if (final.size > BigInt(maxBytes)) throw new VerifiedFileError('TOO_LARGE');
    if (final.size !== info.size || final.mtimeNs !== info.mtimeNs || final.ctimeNs !== info.ctimeNs) {
      throw new VerifiedFileError('FILE_UNAVAILABLE');
    }
    return data;
  } finally {
    await handle.close();
  }
}
