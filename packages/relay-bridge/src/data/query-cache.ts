import { randomUUID } from 'node:crypto';
import type { Coverage, ElementRef } from '@browsen/core-protocol';
import type { TypedValue } from './typed-values.js';

export interface QueryRow {
  ref: ElementRef;
  cells: Readonly<Record<string, TypedValue>>;
}

export interface RowFilter {
  column: string;
  equals: string | boolean | null;
  type?: TypedValue['type'];
  currency?: string;
}

export type RowAggregate = { op: 'count' | 'filter' } |
  { op: 'sum_minor'; column: string; currency?: string } |
  { op: 'group_by'; column: string };

interface QueryEvidence {
  count: number;
  sampleRefs: ElementRef[];
  coverage: Coverage;
}

export type QueryResult = QueryEvidence & (
  { op: 'count' } | { op: 'filter'; items: QueryRow[] } |
  { op: 'sum_minor'; totals: { currency: string; scale: number; total: string; count: number; sampleRefs: ElementRef[] }[] } |
  { op: 'group_by'; groups: { cell: TypedValue | undefined; count: number; sampleRefs: ElementRef[] }[] }
);

const sampleSize = 5;

function cellAt(row: QueryRow, column: string): TypedValue | undefined {
  return Object.hasOwn(row.cells, column) ? row.cells[column] : undefined;
}

export function queryRows(
  rows: readonly QueryRow[], filter: RowFilter | undefined, aggregate: RowAggregate,
  coverage: Coverage = { state: 'unknown', observedCount: rows.length },
): QueryResult {
  const items = rows.filter(row => {
    if (!filter) return true;
    const cell = cellAt(row, filter.column);
    return cell !== undefined && cell.value === filter.equals && (!filter.type || filter.type === cell.type) &&
      (!filter.currency || (cell.type === 'money' && cell.currency === filter.currency));
  });
  const evidence = { count: items.length, sampleRefs: items.slice(0, sampleSize).map(row => row.ref), coverage };
  switch (aggregate.op) {
    case 'count': return { ...evidence, op: 'count' };
    case 'filter': return { ...evidence, op: 'filter', items };
    case 'sum_minor': {
      const totals = new Map<string, { currency: string; scale: number; total: bigint; count: number; sampleRefs: ElementRef[] }>();
      for (const row of items) {
        const cell = cellAt(row, aggregate.column);
        if (cell?.type !== 'money' || (aggregate.currency !== undefined && cell.currency !== aggregate.currency)) continue;
        const { currency, scale, value } = cell;
        const key = `${currency}:${scale}`;
        const bucket = totals.get(key) ?? { currency, scale, total: 0n, count: 0, sampleRefs: [] };
        bucket.total += BigInt(value);
        bucket.count++;
        if (bucket.sampleRefs.length < sampleSize) bucket.sampleRefs.push(row.ref);
        totals.set(key, bucket);
      }
      return { ...evidence, op: 'sum_minor', totals: [...totals.values()].map(bucket => ({ ...bucket, total: bucket.total.toString() })) };
    }
    case 'group_by': {
      const groups = new Map<string, { cell: TypedValue | undefined; count: number; sampleRefs: ElementRef[] }>();
      for (const row of items) {
        const cell = cellAt(row, aggregate.column);
        const key = JSON.stringify([cell?.type, cell?.value, cell?.type === 'money' ? cell.currency : null,
          cell?.type === 'money' ? cell.scale : null, cell && 'ambiguous' in cell]);
        const bucket = groups.get(key) ?? { cell, count: 0, sampleRefs: [] };
        bucket.count++;
        if (bucket.sampleRefs.length < sampleSize) bucket.sampleRefs.push(row.ref);
        groups.set(key, bucket);
      }
      return { ...evidence, op: 'group_by', groups: [...groups.values()] };
    }
  }
}

export interface CursorScope {
  principalId: string;
  policyVersion: string;
  snapshotGeneration: number;
}

export interface CursorPage<Item> {
  items: Item[];
  nextCursor: string | null;
  coverage: Coverage;
}

interface CursorSession<Item> {
  scope: CursorScope;
  expiresAt: number;
  items: Item[];
  coverage: Coverage;
  pageSize: number;
  tokens: Map<number, string>;
}

function positiveInteger(value: number, max: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new RangeError(`Invalid ${name}`);
  return value;
}

export class CursorStore<Item> {
  private readonly sessions = new Set<CursorSession<Item>>();
  private readonly tokens = new Map<string, { session: CursorSession<Item>; offset: number }>();
  private readonly ttlMs: number;

  constructor(ttlMs = 30_000, private readonly now: () => number = Date.now) {
    this.ttlMs = positiveInteger(ttlMs, 60_000, 'cursor TTL');
  }

  open(scope: CursorScope, items: readonly Item[], coverage: Coverage, pageSize = 100): CursorPage<Item> {
    positiveInteger(pageSize, 500, 'page size');
    if (items.length > 10_000) throw new RangeError('Cursor row limit exceeded');
    this.purgeExpired();
    if (items.length > pageSize && this.sessions.size >= 32) throw new RangeError('Cursor capacity exceeded');
    const session = {
      scope: { ...scope }, expiresAt: this.now() + this.ttlMs,
      items: structuredClone([...items]), coverage: structuredClone(coverage), pageSize, tokens: new Map<number, string>(),
    };
    if (items.length > pageSize) this.sessions.add(session);
    return this.page(session, 0);
  }

  next(scope: CursorScope, cursor: string): CursorPage<Item> | null {
    this.purgeExpired();
    const entry = this.tokens.get(cursor);
    if (!entry) return null;
    const stored = entry.session.scope;
    if (stored.principalId !== scope.principalId || stored.policyVersion !== scope.policyVersion ||
      stored.snapshotGeneration !== scope.snapshotGeneration) return null;
    return this.page(entry.session, entry.offset);
  }

  revoke(principalId: string): void {
    for (const session of this.sessions) if (session.scope.principalId === principalId) this.remove(session);
  }

  private page(session: CursorSession<Item>, offset: number): CursorPage<Item> {
    const end = offset + session.pageSize;
    let nextCursor = null;
    if (end < session.items.length) {
      nextCursor = session.tokens.get(end) ?? randomUUID();
      session.tokens.set(end, nextCursor);
      this.tokens.set(nextCursor, { session, offset: end });
    }
    return { items: structuredClone(session.items.slice(offset, end)), nextCursor, coverage: structuredClone(session.coverage) };
  }

  private purgeExpired(): void {
    const now = this.now();
    for (const session of this.sessions) if (session.expiresAt <= now) this.remove(session);
  }

  private remove(session: CursorSession<Item>): void {
    this.sessions.delete(session);
    for (const token of session.tokens.values()) this.tokens.delete(token);
  }
}

export interface ReadScope {
  principalId: string;
  profileId: string;
  origin: string;
  generation: number;
  policyVersion: string;
  redactionVersion: string;
}

interface ReadEntry<Value> {
  principalId: string;
  result: Promise<Value>;
  expiresAt: number;
  revoke: () => void;
}

export class SharedReadCache<Value> {
  private readonly entries = new Map<string, ReadEntry<Value>>();
  private activeLoads = 0;
  private readonly ttlMs: number;
  private readonly loaderTimeoutMs: number;

  constructor(ttlMs = 1_000, private readonly now: () => number = Date.now, loaderTimeoutMs = 30_000) {
    this.ttlMs = positiveInteger(ttlMs, 60_000, 'read cache TTL');
    this.loaderTimeoutMs = positiveInteger(loaderTimeoutMs, 2_147_483_647, 'loader timeout');
  }

  /** Call after authorizing each request. The fingerprint identifies the full read, including target and projection. */
  async read(scope: ReadScope, fingerprint: string, load: (signal: AbortSignal) => Value | Promise<Value>): Promise<Value> {
    const { principalId, profileId, origin, generation, policyVersion, redactionVersion } = scope;
    const key = JSON.stringify([principalId, profileId, origin, generation, policyVersion, redactionVersion, fingerprint]);
    const now = this.now();
    for (const [id, entry] of this.entries) if (entry.expiresAt <= now) this.entries.delete(id);
    let entry = this.entries.get(key);
    if (!entry) {
      if (this.entries.size >= 128 || this.activeLoads >= 128) throw new RangeError('Read cache capacity exceeded');
      entry = this.startRead(key, principalId, load);
    }
    const value = await entry.result;
    if (this.revoked.has(entry)) throw new Error('Read revoked');
    return structuredClone(value);
  }

  private readonly revoked = new WeakSet<ReadEntry<Value>>();

  revoke(principalId: string): void {
    for (const [key, entry] of this.entries) {
      if (entry.principalId !== principalId) continue;
      this.entries.delete(key);
      this.revoked.add(entry);
      entry.revoke();
    }
  }

  private startRead(key: string, principalId: string, load: (signal: AbortSignal) => Value | Promise<Value>): ReadEntry<Value> {
    const controller = new AbortController();
    const cancelled = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });
    const timer = setTimeout(() => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      controller.abort(new Error('Read loader timed out'));
    }, this.loaderTimeoutMs);
    this.activeLoads++;
    const loading = Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return load(controller.signal);
    }).finally(() => { this.activeLoads--; }).then(value => structuredClone(value));
    const entry: ReadEntry<Value> = {
      principalId, expiresAt: Infinity, result: Promise.race([loading, cancelled]),
      revoke: () => {
        clearTimeout(timer);
        controller.abort(new Error('Read revoked'));
      },
    };
    this.entries.set(key, entry);
    void entry.result.then(
      () => {
        clearTimeout(timer);
        entry.expiresAt = this.now() + this.ttlMs;
      },
      () => {
        clearTimeout(timer);
        if (this.entries.get(key) === entry) this.entries.delete(key);
      },
    );
    return entry;
  }
}
