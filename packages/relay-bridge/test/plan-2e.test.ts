import { expect, it, vi } from 'vitest';
import { BatchTreeResponseSchema } from '@browsen/core-protocol';
import type { CallExtension } from '../src/agent-tools.js';
import { BatchReads } from '../src/jobs/batch.js';

const items = Array.from({ length: 10 }, (_, i) => ({ key: String(i), open: { url: 'https://example.org/' + i, reuseExisting: true } }));

function browser() {
  let next = 0;
  const tabs = new Set<number>();
  const closed: number[] = [];
  const blocked = new Map<number, Promise<void>>();
  const call: CallExtension = async (action, input) => {
    const args = input as { tabId: number; reuseExisting?: boolean };
    if (action === 'tabs.open') {
      expect(args.reuseExisting).toBe(false);
      tabs.add(++next);
      return { ok: true, result: { id: next } };
    }
    const id = args.tabId;
    if (action === 'tab.close') {
      closed.push(id);
      tabs.delete(id);
      return { ok: true, result: { closed: true } };
    }
    await blocked.get(id);
    return id === 3 ? { ok: false, error: 'READ_ERROR' } : { ok: true, result: { text: 'page ' + id } };
  };
  return { call, tabs, closed, block(id: number) {
    let release!: () => void;
    blocked.set(id, new Promise<void>(resolve => { release = resolve; }));
    return release;
  } };
}

it('returns ordered partials, isolates failures and wakes a version waiter', async () => {
  const b = browser(), batch = new BatchReads();
  const release = b.block(1);
  const first = await batch.run('a', { items, waitMs: 40 }, b.call, true);
  expect(first.done).toBe(false);
  expect(first.items.map(row => row.key)).toEqual(items.map(row => row.key));
  expect(first.items[2]).toMatchObject({ status: 'failed', reason: 'READ_ERROR' });
  expect(first.items[9]).toMatchObject({ confirmed: true, extract: 'page 10' });
  // Its tab is closed by then: the number would lead nowhere.
  expect(first.items[9]).not.toHaveProperty('tabId');
  expect([...b.tabs]).toEqual([1]);
  const waiting = batch.run('a', { jobId: first.jobId, afterVersion: first.version }, b.call, true);
  release();
  const last = BatchTreeResponseSchema.parse(await waiting);
  expect(last.done).toBe(true);
  expect(last.version).toBeGreaterThan(first.version);
  expect(b.tabs.size).toBe(0);
});

it('cancels queued and running reads while preserving confirmed results', async () => {
  const b = browser(), batch = new BatchReads(1);
  const release = b.block(2);
  const first = await batch.run('a', { items, waitMs: 20 }, b.call, true);
  const last = await batch.run('a', { jobId: first.jobId, afterVersion: first.version, cancel: true }, b.call, true);
  expect(last.items[0]).toEqual(first.items[0]);
  expect(last.items.slice(1).every(row => row.status === 'cancelled')).toBe(true);
  release();
  await vi.waitFor(() => expect(b.closed).toEqual([1, 2]));
});

it('shares four slots between two owners and denies foreign status and cancellation', async () => {
  const batch = new BatchReads(), a = browser(), b = browser();
  const release = [a.block(1), a.block(2), b.block(1), b.block(2)];
  const [first, second] = await Promise.all([a, b].map((client, i) =>
    batch.run(String(i), { items, waitMs: 15 }, client.call, true)));
  expect([a.tabs.size, b.tabs.size]).toEqual([2, 2]);
  for (const cancel of [true, false]) await expect(batch.run('1', { jobId: first!.jobId, cancel }, b.call, true)).rejects.toThrow('JOB_NOT_FOUND');
  release.forEach(fn => fn());
  await vi.waitFor(() => expect([a.closed.length, b.closed.length]).toEqual([10, 10]));
  expect(second!.jobId).not.toBe(first!.jobId);
});

it('expires results, leaves supplied tabs alone and preflights read-only and malformed inputs', async () => {
  vi.useFakeTimers();
  try {
    const batch = new BatchReads(2, 300000), b = browser();
    const mixed = [{ key: 'existing', tabId: 99 }, items[0]];
    await expect(batch.run('a', { items: mixed }, b.call, false)).rejects.toThrow('ACTION_NOT_ALLOWED');
    await expect(batch.run('a', { items: [items[0], items[0]] }, b.call, true)).rejects.toThrow('INVALID_BATCH');
    const result = await batch.run('a', { items: mixed }, b.call, true);
    expect(result.done).toBe(true);
    expect(b.closed).toEqual([1]);
    expect(b.tabs.size).toBe(0);
    await vi.advanceTimersByTimeAsync(300000);
    await expect(batch.run('a', { jobId: result.jobId }, b.call, true)).rejects.toThrow('JOB_NOT_FOUND');
  } finally { vi.useRealTimers(); }
});

it('bounds serialized UTF-8 bytes including escaped text', async () => {
  const result = await new BatchReads().run('a', { items: [{ key: 'x', tabId: 1 }] },
    async () => ({ ok: true, result: { text: '界"'.repeat(50000) } }), false);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(65536);
  expect(result.items[0]?.truncated).toBe(true);
});
