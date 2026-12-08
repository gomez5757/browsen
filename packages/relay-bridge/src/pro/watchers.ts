import { createHash, randomUUID } from 'node:crypto';

type WatcherState = 'active' | 'paused_sleep' | 'expired';
type TabId = number;

export interface WatcherChange {
  readonly watcherId: string;
  readonly tabId: TabId;
  readonly previousHash: string;
  readonly currentHash: string;
  readonly observedAt: number;
}

type Notify = (change: WatcherChange) => void | Promise<void>;

interface Watcher {
  id: string;
  tabId: TabId;
  expiresAt: number;
  hash?: string;
  sinks: readonly Notify[];
}

export class PageWatchers {
  readonly #watchers = new Map<string, Watcher>();
  #sleeping = false;

  constructor(private readonly now = Date.now) {}

  watch(tabId: TabId, ttlMs: number, notifications: { agent?: Notify; webhook?: Notify } = {}) {
    const expiresAt = this.now() + ttlMs;
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isSafeInteger(expiresAt)) {
      throw new Error('Invalid watcher TTL');
    }
    const id = randomUUID();
    const sinks = [notifications.agent, notifications.webhook].filter((sink) => sink !== undefined);
    this.#watchers.set(id, { id, tabId, expiresAt, sinks });
    return id;
  }

  get(id: string) {
    const watcher = this.#watchers.get(id);
    if (!watcher) return undefined;
    const state: WatcherState = this.now() >= watcher.expiresAt
      ? 'expired'
      : this.#sleeping ? 'paused_sleep' : 'active';
    return { id, tabId: watcher.tabId, expiresAt: watcher.expiresAt, state };
  }

  remove(id: string) {
    return this.#watchers.delete(id);
  }

  setSleeping(sleeping: boolean) {
    this.#sleeping = sleeping;
  }

  async observe(tabId: TabId, content: string): Promise<readonly WatcherChange[]> {
    if (this.#sleeping) return [];
    const observedAt = this.now();
    const currentHash = createHash('sha256').update(content).digest('hex');
    const changes: WatcherChange[] = [];
    const deliveries: Promise<void>[] = [];
    for (const watcher of this.#watchers.values()) {
      if (watcher.tabId !== tabId || observedAt >= watcher.expiresAt) continue;
      const previousHash = watcher.hash;
      watcher.hash = currentHash;
      if (previousHash === undefined || previousHash === currentHash) continue;
      const change = Object.freeze({ watcherId: watcher.id, tabId, previousHash, currentHash, observedAt });
      changes.push(change);
      for (const notify of watcher.sinks) deliveries.push(Promise.resolve().then(() => notify(change)));
    }
    const failures = (await Promise.allSettled(deliveries)).flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : [],
    );
    if (failures.length) throw new AggregateError(failures, 'Watcher notification failed');
    return changes;
  }
}
