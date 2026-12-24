import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

export function readStateFile(path: string, code: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return '';
    throw new Error(code);
  }
}

/** Adds one line and waits until it is on disk. */
export function durableAppend(path: string, line: string, code: string): void {
  try {
    const file = openSync(path, 'a', 0o600);
    try {
      writeFileSync(file, line, 'utf8');
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  } catch {
    throw new Error(code);
  }
}

export function atomicWrite(dir: string, path: string, data: string, code: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(file, data, 'utf8');
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } catch {
    throw new Error(code);
  } finally {
    rmSync(temporary, { force: true });
  }
}
