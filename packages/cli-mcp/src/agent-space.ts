import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { bridgeRoot } from './bridge-lifecycle.js';
import { join } from 'node:path';

export const BASE_SPACE = 'agente';
const MAX_SLOTS = 50;

function defaultDir(): string {
  return join(bridgeRoot(), 'spaces');
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function owner(file: string): number | undefined {
  try {
    const pid = Number(readFileSync(file, 'utf8'));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

// One lock file per slot holds the owner's process id; a slot whose owner is gone is free again.
function claim(dir: string): string {
  try { mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch { return BASE_SPACE; }
  for (let slot = 1; slot <= MAX_SLOTS; slot++) {
    const file = join(dir, `${slot}.lock`);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(file, 'wx');
        try { writeSync(fd, String(process.pid)); } finally { closeSync(fd); }
        process.once('exit', () => { try { unlinkSync(file); } catch { /* Already gone. */ } });
        return slot === 1 ? BASE_SPACE : `${BASE_SPACE} ${slot}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return BASE_SPACE;
        const pid = owner(file);
        // Unreadable or still being written counts as taken.
        if (pid === undefined || alive(pid)) break;
        try { unlinkSync(file); } catch { break; }
      }
    }
  }
  return BASE_SPACE;
}

/**
 * These slots only provide friendly display names. The daemon owns isolation even if claiming a slot fails.
 * The slot is claimed on first use, not at start-up,
 * so idle sessions take none, and it is freed when the process exits.
 */
export function sessionSpace(dir = defaultDir()): () => string {
  let name: string | undefined;
  return () => (name ??= claim(dir));
}

export const ownershipHandshake = {
  minVersion: 3, maxVersion: 3, capabilities: { features: ['ownership-v1'], security: [] },
  requiredFeatures: ['ownership-v1'],
};
