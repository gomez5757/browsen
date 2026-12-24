import { afterEach, expect, it, vi } from 'vitest';
import type { CallExtension } from '../src/agent-tools.js';
import { CollectJobs } from '../src/data/collect-jobs.js';
import { TableStore } from '../src/data/table-store.js';

const url = 'https://example.org';
const start = { url, source: 'dom' as const };
const connection = (page: CallExtension) => {
  const call: CallExtension = async (action, input, timeout, stream) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: 1, url } };
    return page(action, input, timeout, stream);
  };
  return () => ({ call });
};
const row = (text: string) => ({ dom: [{ key: '/' + text, text }] });
const idOf = (reply: Awaited<ReturnType<CollectJobs['run']>>) => {
  if (!('jobId' in reply)) throw new Error(JSON.stringify(reply));
  return reply.jobId;
};

afterEach(() => { vi.useRealTimers(); });

// Found by the tester on 2026-12-24: continuing with into and no items added new columns and left half of each row null.
it('keeps the fields of the first collection when it is continued without items', async () => {
  const jobs = new CollectJobs(new TableStore());
  let n = 0;
  const connect = connection(async (_action, _args, _timeout, stream) => {
    n++;
    stream?.onChunk?.({ url: url + '/api', status: 200, body: JSON.stringify({ posts: [{ id: n, autor: 'a' + n, texto: 't' + n }] }) });
    return { ok: true, result: { endOfList: true } };
  });
  const into = idOf(await jobs.run({ url, source: 'api', items: { path: 'posts', key: 'id', fields: { who: 'autor', t: 'texto' } } }, connect));
  const reply = await jobs.run({ url, source: 'api', into, previewRows: 5 }, connect);
  expect(reply).toMatchObject({ jobId: into, items: 2 });
  expect(JSON.stringify(reply)).not.toMatch(/autor|texto|null/);
});

it('rejects foreign, malformed and expired snapshots before opening a tab, even with a shared store', async () => {
  let now = 0;
  const store = new TableStore({ now: () => now });
  const a = new CollectJobs(store, 'alice'), b = new CollectJobs(store, 'bob');
  const connect = connection(async (_action, _args, _timeout, stream) => {
    stream?.onChunk?.(row('one'));
    return { ok: true, result: { endOfList: true } };
  });
  const into = idOf(await a.run(start, connect));
  const blocked = vi.fn(connect);
  const unknown = { ok: false, error: 'SNAPSHOT_UNKNOWN' };
  expect(await b.run({ ...start, into }, blocked)).toMatchObject(unknown);
  for (const invalid of ['', 'bad', into + '!', 'c_00000000000000000000']) {
    expect(await a.run({ ...start, into: invalid }, blocked)).toMatchObject(unknown);
  }
  expect(await a.run({ ...start, into }, connect)).toMatchObject({ jobId: into, status: 'done', items: 1 });
  now += 2 * 60 * 60_000 + 1;
  expect(await a.run({ ...start, into }, blocked)).toMatchObject(unknown);
  expect(blocked).not.toHaveBeenCalled();
});

// Found by the tester on 2026-12-24: stopping a list read from the page, or losing its tab, threw away every row.
it.each([['stopped', undefined], ['failed', 'TAB_CLOSED']] as const)('keeps what was read from the page when the job ends %s', async (status, error) => {
  const store = new TableStore(), jobs = new CollectJobs(store);
  let end: (() => void) | undefined;
  const connect = connection(async (_action, _args, _timeout, stream) => {
    for (const text of ['uno', 'dos']) stream?.onChunk?.(row(text));
    await new Promise<void>(resolve => { end = resolve; stream?.signal?.addEventListener('abort', () => resolve()); });
    return error ? { ok: false, error } : { ok: true, result: {} };
  });
  const jobId = idOf(await jobs.run({ url, wait: 0 }, connect));
  await vi.waitFor(async () => expect(await jobs.run({ jobId, wait: 0 }, connect)).toMatchObject({ status: 'running', items: 2 }));
  if (error) end!();
  await vi.waitFor(async () => expect(await jobs.run({ jobId, ...(error ? { wait: 0 } : { stop: true }) }, connect)).toMatchObject({ status, items: 2 }));
  expect(store.query(jobId, {}).rows).toHaveLength(2);
});

it('resumes in order, preserving the page cursor, query cursor and collect output', async () => {
  vi.useFakeTimers();
  const store = new TableStore(), jobs = new CollectJobs(store);
  const cursor = { idle: 0, still: true, top: false };
  let n = 0;
  const page = vi.fn<CallExtension>(async (_action, _args, _timeout, stream) => {
    n++;
    stream?.onChunk?.(row(String(n)));
    if (n === 2) {
      stream?.onChunk?.({ url, status: 429, retryAfter: 2 });
      stream?.onChunk?.(row('late'));
    }
    return { ok: true, result: { cursor, rounds: 1, endOfList: n === 3 } };
  });
  const connect = connection(page);
  const waiting = await jobs.run(start, connect);
  const jobId = idOf(waiting);
  expect(waiting).toEqual({ jobId, status: 'waiting', items: 2, reason: 'RATE_LIMIT', resumeAt: new Date(Date.now() + 2000).toISOString() });
  await vi.advanceTimersByTimeAsync(1999);
  expect(page).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(page).toHaveBeenCalledTimes(3);
  expect(page.mock.calls[2]?.[1]).toMatchObject({ jobId, fresh: false, cursor });
  const done = await jobs.run({ jobId }, connect);
  expect(done).toMatchObject({ jobId, status: 'done', endReason: 'end_of_list', items: 3, source: 'dom',
    next: `browsen_query {"snapshotId":"${jobId}"}` });
  const first = store.query(jobId, {}, 1);
  expect(first.rows[0]?.text).toBe('1');
  expect(store.page(first.cursor!).rows.map(r => r.text)).toEqual(['2', '3']);
  expect(done).toMatchObject({ columns: store.describe(jobId).columns,
    preview: store.query(jobId, {}).rows.map(r => store.describe(jobId).columns.map(c => r[c] ?? null)) });
});

it('cancels the pending wake and ignores late chunks', async () => {
  vi.useFakeTimers();
  const store = new TableStore(), jobs = new CollectJobs(store);
  const page = vi.fn<CallExtension>(async (_action, _args, _timeout, stream) => {
    stream?.onChunk?.(row('first'));
    stream?.onChunk?.({ url, status: 429, retryAfter: 2 });
    return { ok: true, result: {} };
  });
  const connect = connection(page);
  const jobId = idOf(await jobs.run(start, connect));
  expect(await jobs.run({ jobId, stop: true }, connect)).toMatchObject({ jobId, status: 'stopped', items: 1 });
  page.mock.calls[0]?.[3]?.onChunk?.(row('late'));
  await vi.advanceTimersByTimeAsync(3000);
  expect(page).toHaveBeenCalledTimes(1);
  expect(store.describe(jobId).rowCount).toBe(1);
});

it('does not reload a tab the user shared unless asked, so what they typed stays', async () => {
  const asked: unknown[] = [];
  const connect = (shared: boolean) => () => ({ call: (async (action, input) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.list') return { ok: true, result: [{ id: 1, url, ...(shared && { shared }) }] };
    asked.push((input as { fresh?: boolean }).fresh);
    return { ok: true, result: { endOfList: true } };
  }) as CallExtension });
  const run = (shared: boolean, fresh?: boolean) =>
    new CollectJobs(new TableStore()).run({ tabId: 1, source: 'dom', ...(fresh !== undefined && { fresh }) }, connect(shared));
  await run(true); await run(true, true); await run(false); await run(false, false);
  expect(asked).toEqual([false, true, true, false]);
});
