import { homedir } from 'node:os';
import { join } from 'node:path';

export function bridgeRoot() {
  if (process.platform !== 'win32') return join(homedir(), '.browsen');
  if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is required');
  return join(process.env.LOCALAPPDATA, 'Browsen');
}

const closers = new Set<() => void>();

export function registerBridgeClose(closer: () => void): () => void {
  closers.add(closer);
  return () => { closers.delete(closer); };
}

/** CLI cleanup must not load a bridge that the command never used. */
export function closeBridge(): void {
  for (const close of [...closers]) close();
}
