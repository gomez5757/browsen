import { createHash } from 'node:crypto';
import { OriginSchema } from '@browsen/core-protocol';

interface LocatorKey {
  origin: string;
  route: string;
  intent: string;
  policyVersion: string;
}

function normalizedRoute(origin: string, route: string): string {
  const url = new URL(route, OriginSchema.parse(origin));
  if (url.origin !== origin || url.username || url.password) throw new Error('Route belongs to another origin');
  return url.pathname + url.search + url.hash;
}

function cacheKey(key: LocatorKey): string {
  return JSON.stringify([key.origin, normalizedRoute(key.origin, key.route), key.intent, key.policyVersion]);
}

function structuralHash(structure: string): string {
  return createHash('sha256').update(structure).digest('hex');
}

export class IntentLocatorCache {
  private readonly entries = new Map<string, { selector: string; hash: string }>();

  constructor(private readonly capacity = 1024) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid locator cache capacity');
  }

  /** Pass the current structural fingerprint input from the live document. */
  set(key: LocatorKey, selector: string, structure: string): void {
    const id = cacheKey(key);
    const entry = { selector, hash: structuralHash(structure) };
    this.entries.delete(id);
    this.entries.set(id, entry);
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!);
  }

  get(key: LocatorKey, structure: string): string | undefined {
    const id = cacheKey(key);
    const entry = this.entries.get(id);
    if (!entry) return;
    this.entries.delete(id);
    if (entry.hash !== structuralHash(structure)) return;
    this.entries.set(id, entry);
    return entry.selector;
  }

  invalidateDocument(origin: string, route: string): void {
    const prefix = JSON.stringify([origin, normalizedRoute(origin, route)]).slice(0, -1) + ',';
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }
}
