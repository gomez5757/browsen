import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Binding = { sessionId: string; ownerId: string; modeEpoch: number };
type Tree = { pid: number; closed: Promise<boolean>; stop(): Promise<{ stopped: true }> };
type Launch = (file: string, args: string[], profile: string, temporary: true) => Promise<Tree>;

const launchBrowser: Launch = async (...args) => {
  // Resolve alongside the installed native host, including nested npm installations.
  const url = new URL('./platform/supervisor.js', import.meta.resolve('@browsen/native-host'));
  const { supervise } = await import(url.href);
  return supervise(...args);
};

export class IsolatedSessionManager {
  private readonly sessions = new Map<string, { ownerId: string; close(): Promise<void> }>();
  constructor(private readonly launch: Launch = launchBrowser) {}

  get active() { return this.sessions.size > 0; }

  async open(request: Binding & { isolated: true; executable: string }) {
    const { sessionId, ownerId, modeEpoch, executable } = request;
    if (request.isolated !== true || !sessionId || !ownerId || !Number.isSafeInteger(modeEpoch) || modeEpoch < 0 ||
        this.sessions.has(sessionId) || Object.keys(request).some(key =>
          !['sessionId', 'ownerId', 'modeEpoch', 'isolated', 'executable'].includes(key))) throw new Error('INVALID_REQUEST');
    const profile = mkdtempSync(join(tmpdir(), 'browsen-isolated-'));
    // No caller-supplied switches, URLs, protocol handlers or profile paths.
    const args = ['--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-sync', '--disable-external-protocol-dialog', 'about:blank'];
    const pending = Promise.resolve().then(() => this.launch(executable, args, profile, true));
    let closing: Promise<void> | undefined;
    const cleanup = () => {
      if (this.sessions.get(sessionId) !== entry) return;
      rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
      this.sessions.delete(sessionId);
    };
    const close = (): Promise<void> => closing ??= pending.then(tree => tree.stop(), () => undefined)
      .then(cleanup).catch(error => { closing = undefined; throw error; });
    const entry = { ownerId, close };
    this.sessions.set(sessionId, entry);
    try {
      const tree = await pending;
      void tree.closed.then(ok => { if (ok) cleanup(); }).catch(() => {
        // Keep the entry for a retry during shutdown if removal failed.
      });
      if (closing) throw new Error('CANCELLED');
      return { sessionId, ownerId, modeEpoch, profile, pid: tree.pid, close };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async closeAll(ownerId?: string) {
    const entries = [...this.sessions.values()].filter(entry => ownerId === undefined || entry.ownerId === ownerId);
    const results = await Promise.allSettled(entries.map(entry => entry.close()));
    return results.every(result => result.status === 'fulfilled');
  }
}
