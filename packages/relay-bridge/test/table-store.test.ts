import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TableStore } from '../src/data/table-store.js';
import { CollectJobs } from '../src/data/collect-jobs.js';
import type { CallExtension } from '../src/agent-tools.js';

const metadata = { tabId: 7, origin: 'https://example.test', frameUrl: 'https://example.test/table' };

it('keeps stable collection rows and a 20,000-row cursor with its own projection', { timeout: 20_000 }, () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  const rows = Array.from({ length: 20_000 }, (_, i) => ({ key: 'k' + i, values: { text: 'row ' + i, date: '2026-12-12' } }));
  expect(store.append(id, rows)).toEqual({ added: 20_000, limited: false, tooLong: 0 });
  expect(store.append(id, rows).added).toBe(0);
  expect(store.append(id, [{ key: 'extra', values: {} }]).added).toBe(0);
  const first = store.query(id, { columns: ['_row'], after: '2026-12-11' }, 1);
  expect(first).toMatchObject({ rows: [{ _row: 1 }], matched: 20_000 });
  expect(store.page(first.cursor!, 1, ['text'])).toMatchObject({ rows: [{ text: 'row 1' }], remaining: 19_998 });
  expect(store.page(first.cursor!, 1).rows).toEqual([{ _row: 3 }]);
  expect(store.query(id, { rows: [3], before: '2026-12-13', columns: ['_row'] }).rows).toEqual([{ _row: 3 }]);
});

it('expires unused collections separately from tables and caps their number and row size', () => {
  let now = 0;
  const store = new TableStore({ now: () => now, maxTables: 1 });
  const table = put(store, ['text'], [['hi']]);
  const ids = Array.from({ length: 5 }, () => store.createCollection(7, metadata.origin));
  expect(() => store.createCollection(8, metadata.origin)).toThrow('COLLECT_LIMIT');
  expect(store.describe(table).rowCount).toBe(1);
  expect(store.append(ids[0]!, [{ key: 'large', values: { text: 'a'.repeat(8192) } }, { key: 'next', values: { text: 'b' } }])).toEqual({ added: 1, limited: false, tooLong: 1 });
  now += 60 * 60_000;
  store.describe(ids[0]!);
  now += 60 * 60_000;
  expect(store.hasCollection(ids[0]!)).toBe(true);
  expect(store.hasCollection(ids[1]!)).toBe(false);
  expect(() => store.describe(table)).toThrow('SNAPSHOT_UNKNOWN');
});

it('reserves collection slots before opening background tabs', async () => {
  const store = new TableStore();
  for (let i = 0; i < 4; i++) store.createCollection(i, metadata.origin);
  const jobs = new CollectJobs(store);
  let openedTab = 8;
  const call = vi.fn<CallExtension>(async (action) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: openedTab++, url: metadata.origin } };
    return { ok: true, result: { endOfList: true } };
  });
  const args = { url: metadata.origin, wait: 0 };
  const replies = await Promise.all([jobs.run(args, () => ({ call })), jobs.run(args, () => ({ call }))]);
  expect(replies).toContainEqual(expect.objectContaining({ error: 'COLLECT_LIMIT' }));
  expect(call.mock.calls.filter(([action]) => action === 'tabs.open')).toHaveLength(1);
});

// Found by the tester on 2026-12-17: a "Load more" page on another path was ignored, a requested id vanished
// without a word and a finished job still pointed at the scroll container.
it('follows every call that matches, says which requested fields stay in the daemon and points to the query', async () => {
  const jobs = new CollectJobs(new TableStore());
  const page = (n: number) => JSON.stringify({ items: [1, 2, 3].map(i => ({ id: `a${(n - 1) * 3 + i}`, titulo: `t${(n - 1) * 3 + i}` })) });
  const call = vi.fn<CallExtension>(async (action, _args, _timeout, options) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: 9, url: metadata.origin } };
    for (const n of [1, 2]) options?.onChunk?.({ url: `${metadata.origin}/datos-api-${n}.json`, status: 200, body: page(n) });
    return { ok: true, result: { endOfList: true } };
  });
  const reply = await jobs.run({ url: metadata.origin, match: 'datos-api', items: { fields: { id: 'id', titulo: 'titulo' } }, until: { count: 6 }, wait: 5 },
    () => ({ call }));
  expect(reply).toMatchObject({ status: 'done', endReason: 'count', items: 6, columns: ['_row', 'titulo'], keptInDaemon: ['id'] });
  expect((reply as { next?: string }).next).toBe(`browsen_query {"snapshotId":"${(reply as { jobId: string }).jobId}"}`);
});

// Found by the final tester on 2026-12-17: without match, pages 2..N of /final-datos-N.json were dropped without a word.
it('follows numbered pages of the first API without match and reports other APIs it ignored', async () => {
  const jobs = new CollectJobs(new TableStore());
  const page = (n: number) => JSON.stringify({ items: [1, 2].map(i => ({ id: `p${n}-${i}`, titulo: `t${n}-${i}` })) });
  const call = vi.fn<CallExtension>(async (action, _args, _timeout, options) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: 9, url: metadata.origin } };
    for (const n of [1, 2, 3]) options?.onChunk?.({ url: `${metadata.origin}/final-datos-${n}.json`, status: 200, body: page(n) });
    options?.onChunk?.({ url: `${metadata.origin}/ads.json`, status: 200, body: page(9) });
    return { ok: true, result: { endOfList: true } };
  });
  const reply = await jobs.run({ url: metadata.origin, more: { name: 'Siguiente' }, wait: 5 }, () => ({ call }));
  expect(reply).toMatchObject({ status: 'done', items: 6, diag: { responses: 3, otherApi: 1 },
    otherApiHint: expect.stringContaining('match') });
});

// Found by the tester on 2026-12-17: a list paged only with a "Load more" button ended pointing at the scroll container.
it('does not call a list paged by its more button stuck when it ends without scrolling', async () => {
  const jobs = new CollectJobs(new TableStore());
  const call = vi.fn<CallExtension>(async (action, _args, _timeout, options) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: 9, url: metadata.origin } };
    options?.onChunk?.({ url: `${metadata.origin}/api`, status: 200, body: JSON.stringify({ items: [{ id: 'a', titulo: 'Uno' }] }) });
    return { ok: true, result: { endOfList: true } };
  });
  const reply = await jobs.run({ url: metadata.origin, more: { name: 'Cargar más' }, wait: 5 }, () => ({ call }));
  expect(reply).toMatchObject({ status: 'done', endReason: 'end_of_list', next: expect.stringMatching(/^browsen_query/) });
});

// Found by the final tester on 2026-12-17: a short list that fit on screen ended pointing at browsen_tree.
it('points a list that never scrolled to its rows and adds the scroll doubt apart', async () => {
  const jobs = new CollectJobs(new TableStore());
  const call = vi.fn<CallExtension>(async (action, _args, _timeout, options) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: 9, url: metadata.origin } };
    options?.onChunk?.({ url: `${metadata.origin}/api`, status: 200, body: JSON.stringify({ items: [{ id: 'a', titulo: 'Uno' }] }) });
    return { ok: true, result: { endOfList: true } };
  });
  const reply = await jobs.run({ url: metadata.origin, wait: 5 }, () => ({ call }));
  expect(reply).toMatchObject({ status: 'done', next: expect.stringMatching(/^browsen_query/), scrollHint: expect.stringContaining('browsen_tree') });
});

// Found in the real phase on 2026-12-18: Open Library has no list API, and the job scrolled the whole page for 26 s
// although the requested rows were already on screen.
it('ends a page-row collection as soon as it has the requested count', async () => {
  const jobs = new CollectJobs(new TableStore());
  let aborted = false;
  const call = vi.fn<CallExtension>(async (action, _args, _timeout, options) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: 40, url: metadata.origin } };
    options?.onChunk?.({ dom: ['Uno', 'Dos', 'Tres'].map(text => ({ key: '/works/' + text, text })) });
    aborted = !!options?.signal?.aborted;
    if (!aborted) await new Promise<void>(resolve => {
      const timer = setTimeout(resolve, 4000);
      options?.signal?.addEventListener('abort', () => { aborted = true; clearTimeout(timer); resolve(); });
    });
    return { ok: true, result: { endOfList: false, rounds: 1 } };
  });
  const started = Date.now();
  const reply = await jobs.run({ url: metadata.origin, until: { count: 2 }, wait: 10 }, () => ({ call }));
  expect(reply).toMatchObject({ status: 'done', endReason: 'count', items: 2 });
  expect(aborted).toBe(true);
  expect(Date.now() - started).toBeLessThan(2000);
});

// Evicts finished collections automatically (LRU) when at the limit, while still allowing explicit stop/release
// and still enforcing COLLECT_LIMIT when no finished collection can be evicted.
it('evicts the oldest finished collection automatically instead of hitting COLLECT_LIMIT', async () => {
  const store = new TableStore();
  const jobs = new CollectJobs(store);
  let tab = 30;
  const call = vi.fn<CallExtension>(async (action, _args, _timeout, options) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: tab++, url: metadata.origin } };
    options?.onChunk?.({ url: `${metadata.origin}/api`, status: 200, body: JSON.stringify({ items: [{ id: 'a', titulo: 'Uno' }] }) });
    return { ok: true, result: { endOfList: true } };
  });
  const start = () => jobs.run({ url: metadata.origin, wait: 5 }, () => ({ call })) as Promise<Record<string, unknown>>;
  const first = await start();
  const second = await start();
  for (let i = 0; i < 3; i++) expect(await start()).toMatchObject({ status: 'done' });
  // Creating a 6th finished collection evicts the oldest finished one automatically.
  const sixth = await start();
  expect(sixth).toMatchObject({ status: 'done' });
  expect(store.hasCollection(String(first.jobId))).toBe(false);
  expect(store.hasCollection(String(second.jobId))).toBe(true);
  // Explicit stop on a finished collection still releases it.
  expect(await jobs.run({ jobId: String(second.jobId), stop: true }, () => ({ call }))).toEqual({ jobId: second.jobId, status: 'released' });
  expect(store.hasCollection(String(second.jobId))).toBe(false);
});

it('still returns COLLECT_LIMIT when all slots at the limit are occupied by active or unreleased collections', async () => {
  const store = new TableStore();
  // Occupy 4 slots outside finished jobs, plus 1 running job = 5 active slots.
  for (let i = 0; i < 4; i++) store.createCollection(i, metadata.origin);
  const jobs = new CollectJobs(store);
  let releaseRunning!: () => void;
  const runningGate = new Promise<void>(resolve => { releaseRunning = resolve; });
  const call = vi.fn<CallExtension>(async (action) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: 50, url: metadata.origin } };
    await runningGate;
    return { ok: true, result: { endOfList: true } };
  });
  const active = await jobs.run({ url: metadata.origin, wait: 0 }, () => ({ call })) as { jobId: string; status: string };
  expect(active.status).toBe('running');
  const full = await jobs.run({ url: metadata.origin, wait: 0 }, () => ({ call })) as { error?: string; collections?: { jobId: string }[] };
  expect(full).toMatchObject({ error: 'COLLECT_LIMIT' });
  expect(full.collections).toContainEqual(expect.objectContaining({ jobId: active.jobId, status: 'running' }));
  releaseRunning();
  await jobs.run({ jobId: active.jobId, stop: true }, () => ({ call }));
});

it('keeps DOM rows whose key is their own text readable, while emails stay hidden', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  const texts = ['A1 - Elemento uno (10 EUR) 2026-01-05', 'Manzana', 'Pedido de ana@example.test'];
  store.append(id, texts.map(text => ({ key: text, values: { text, date: null } })));
  expect(store.query(id, {}, 10).rows.map(row => row.text)).toEqual([texts[0], texts[1], 'Pedido de [REDACTED]']);
});

it('keeps public slug keys inside links and text, but still hides keys with digits', () => {
  // Found in the real phase on 2026-12-18: crates.io rows came back as https://[REDACTED].rs.
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  store.append(id, [
    { key: 'serde', values: { id: 'serde', name: 'serde', homepage: 'https://serde.rs', repository: 'https://github.com/serde-rs/serde', description: 'Paquete serde' } },
    { key: 'gitlab-runner', values: { url: 'https://gitlab.com/gitlab-org/gitlab-runner', text: 'gitlab-runner docs' } },
    // Found in the real phase on 2026-12-19: crates.io base64 has digits, but its name shows the same word.
    { key: 'base64', values: { id: 'base64', name: 'base64', documentation: 'https://docs.rs/base64', description: 'encodes and decodes base64 as bytes' } },
    // An id field alone does not make the key visible.
    { key: 'OL1234W', values: { id: 'OL1234W', url: 'https://openlibrary.org/works/OL1234W', text: 'Obra OL1234W' } },
  ]);
  expect(store.query(id, {}, 10).rows).toEqual([
    expect.objectContaining({ name: 'serde', homepage: 'https://serde.rs', repository: 'https://github.com/serde-rs/serde', description: 'Paquete serde' }),
    expect.objectContaining({ url: 'https://gitlab.com/gitlab-org/gitlab-runner', text: 'gitlab-runner docs' }),
    expect.objectContaining({ name: 'base64', documentation: 'https://docs.rs/base64', description: 'encodes and decodes base64 as bytes' }),
    expect.objectContaining({ url: 'https://openlibrary.org/works/[REDACTED]', text: 'Obra [REDACTED]' }),
  ]);
});

it('exports only the redacted projection and keeps raw keys inside the daemon', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-collection-'));
  vi.stubEnv('BROWSEN_DATA_DIR', dir);
  try {
    const store = new TableStore();
    const id = store.createCollection(7, metadata.origin);
    const key = '1823456789012345678';
    const text = `id=${key} Bearer fake-bearer cookie: fake-cookie\nx-csrf-token: fake-csrf`;
    store.append(id, [{ key, values: { text, date: '2026-12-12', id: key } }]);
    expect(store.collectionRow(id, 1)?.key).toBe(key);
    const view = store.query(id, {}, 1);
    expect(view.rows[0]).toMatchObject({ _row: 1, text: expect.stringContaining('[REDACTED]') });
    const { file, rows, bytes } = await store.export(id, 'jsonl', { columns: ['_row', 'text'] });
    const output = await readFile(file, 'utf8');
    expect(rows).toBe(1);
    expect(bytes).toBe(Buffer.byteLength(output));
    expect(JSON.parse(output.split('\n')[0]!)).toEqual({ _meta: { untrusted: true, origin: metadata.origin, columns: ['_row', 'text'] } });
    for (const secret of [key, 'fake-bearer', 'fake-cookie', 'fake-csrf']) {
      expect(output + JSON.stringify(view)).not.toContain(secret);
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it('omits a private item key from column names and text', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  const key = 'q7mc3';
  store.append(id, [{ key, values: { [`${key}.label`]: 'Open', text: `Item ${key} is ready.` } }]);
  expect(store.collectionRow(id, 1)?.key).toBe(key);
  expect(JSON.stringify([store.describe(id), store.query(id, {}, 1)])).not.toContain(key);
});

function put(store: TableStore, headers: string[], rows: string[][]) {
  return store.put({ ...metadata, headers, rows }).snapshotId;
}

describe('TableStore', () => {
  it('reports absent keys only on the side with complete coverage', () => {
    const store = new TableStore();
    const partial = store.put({ ...metadata, headers: ['id'], rows: [['partial']], totalRows: 2 }).snapshotId;
    const complete = put(store, ['id'], [['complete']]);
    expect(store.reconcile(partial, complete, ['id'], [])).toMatchObject({
      status: 'incomplete_evidence', missingInLeft: [], missingInRight: ['partial'],
    });
    expect(store.reconcile(complete, partial, ['id'], [])).toMatchObject({
      status: 'incomplete_evidence', missingInLeft: ['partial'], missingInRight: [],
    });
  });

  it.each([{ truncated: true }, { virtualized: true }])('marks matching rows as incomplete with %j', flags => {
    const store = new TableStore();
    const data = { ...metadata, headers: ['id'], rows: [['1']] };
    const partial = store.put({ ...data, ...flags, totalRows: 2 });
    const complete = store.put(data);
    expect(partial).toMatchObject({ ...flags, totalRows: 2 });
    expect(store.describe(partial.snapshotId)).toMatchObject(partial);
    for (const [left, right] of [[partial, complete], [complete, partial]] as const) {
      expect(store.reconcilePreview(left.snapshotId, right.snapshotId, ['id'], [])).toMatchObject({
        status: 'incomplete_evidence', incompleteEvidence: true, matched: 1,
      });
    }
  });

  it('does not report absences from a collection that has not finished', () => {
    const store = new TableStore();
    const id = store.createCollection(7, metadata.origin);
    store.append(id, [{ key: 'a', values: { order: 'P1' } }]);
    const full = put(store, ['order'], [['P1'], ['P2']]);
    store.setUnfinished(id, true);
    expect(store.reconcile(id, full, ['order'], [])).toMatchObject({ status: 'incomplete_evidence', missingInLeft: [] });
    store.setUnfinished(id, false);
    expect(store.reconcile(id, full, ['order'], [])).toMatchObject({ status: 'differences', missingInLeft: ['P2'] });
    // Another list that ends says nothing of the one that failed.
    store.setUnfinished(id, true, '/a');
    store.setUnfinished(id, true, '/b');
    store.setUnfinished(id, false, '/b');
    expect(store.reconcile(id, full, ['order'], []).status).toBe('incomplete_evidence');
    store.setUnfinished(id, false, '/a');
    expect(store.reconcile(id, full, ['order'], []).status).toBe('differences');
    const prices = put(store, ['price'], [['$1.234'], ['1.234 €'], ['$1.234.567']]);
    expect(store.query(prices, { field: 'price', gt: 100 })).toMatchObject({ rows: [{ price: '1.234 €' }, { price: '$1.234.567' }], unparsed: 1 });
  });

  it('tells apart long account numbers that round to the same number', () => {
    const store = new TableStore();
    const compare = (left: string, right: string) => store.reconcile(put(store, ['id', 'ref'], [['1', left]]), put(store, ['id', 'ref'], [['1', right]]), ['id'], ['ref']).status;
    expect(compare('12345678901234567', '12345678901234568')).toBe('differences');
    expect(compare('12.345.678.901.234.567', '12345678901234567')).toBe('all_matched');
  });

  it('compares a number as it is, without reading its text as a Spanish thousand', () => {
    const store = new TableStore();
    const id = store.createCollection(7, metadata.origin);
    store.append(id, [{ key: 'a', values: { order: 'P1', price: 1.659 } }]);
    const compare = (price: string) => store.reconcile(id, put(store, ['order', 'price'], [['P1', price]]), ['order'], ['price']).status;
    expect([compare('1,659 €'), compare('1659')]).toEqual(['all_matched', 'differences']);
  });

  it('distinguishes composite keys whose display labels are identical', () => {
    const store = new TableStore();
    const rows = [['A | B', 'C'], ['A', 'B | C']];
    const left = put(store, ['a', 'b'], rows);
    const right = put(store, ['a', 'b'], [...rows].reverse());
    expect(store.reconcile(left, right, ['a', 'b'], [])).toMatchObject({
      status: 'all_matched', matched: 2, duplicateKeys: [],
    });
  });

  it('bounds pagination and invalidates cursors on eviction and at snapshot expiry', () => {
    let now = 0;
    const store = new TableStore({ now: () => now, ttlMs: 100, maxTables: 1 });
    const id = put(store, ['id'], [['1'], ['2']]);
    const cursors = Array.from({ length: 101 }, () => store.query(id, {}, 1).cursor!);
    expect(() => store.page(cursors[0]!)).toThrow('CURSOR_UNKNOWN');
    expect(store.page(cursors[1]!).rows).toEqual([{ id: '2' }]);
    const replacement = put(store, ['id'], [['3'], ['4']]);
    for (const cursor of cursors) expect(() => store.page(cursor)).toThrow('CURSOR_UNKNOWN');
    now = 99;
    const cursor = store.query(replacement, {}, 1).cursor!;
    now = 100;
    expect(() => store.page(cursor)).toThrow('CURSOR_UNKNOWN');
    const large = put(store, ['id'], Array.from({ length: 10_001 }, () => ['1']));
    expect(() => store.query(large, {}, 1)).toThrow('Cursor row limit exceeded');
    expect(store.query(large, { field: 'id', equals: 'other' }).matched).toBe(0);
  });
  it('reads "1.234" as a Spanish thousand, not a decimal', () => {
    const store = new TableStore();
    const id = put(store, ['Kg'], [['1.234'], ['1,5'], ['999']]);
    expect(store.query(id, { field: 'Kg', gt: 1000 }).rows).toEqual([{ Kg: '1.234' }]);
  });

  it('leaves out "1,234" unless its currency says what the comma means', () => {
    const store = new TableStore();
    const id = put(store, ['likes'], [['1,234'], ['12'], ['25,900']]);
    expect(store.query(id, { field: 'likes', lt: 100 })).toMatchObject({ rows: [{ likes: '12' }], unparsed: 2 });
    // Another row of the column may settle it.
    const settled = put(store, ['likes'], [['1,234'], ['12'], ['1,234,567']]);
    expect(store.query(settled, { field: 'likes', gt: 1000 }).rows).toEqual([{ likes: '1,234' }, { likes: '1,234,567' }]);
    const prices = put(store, ['price'], [['$1,234'], ['1,234 €'], ['£12,500']]);
    expect(store.query(prices, { field: 'price', gt: 1000 }).rows).toEqual([{ price: '$1,234' }, { price: '£12,500' }]);
    const compare = (left: string, right: string) => store.reconcile(put(store, ['id', 'p'], [['1', left]]), put(store, ['id', 'p'], [['1', right]]), ['id'], ['p']).status;
    expect(compare('$1,234', '$1,234.00')).toBe('all_matched');
  });

  // Found by the tester on 2026-12-24: 4.733,50 € came out as 3500.73 without a word.
  it.each([
    [['€1,234', '€2,500.50', '€999'], '4733.50 EUR'], [['€1,234', '€2,500'], '3734.00 EUR'], [['1,234 €', '2,500.50 €'], '3734.50 EUR'],
    [['1.234,00 €', '2.500,50 €'], '3734.50 EUR'], [['1,459 €', '1,502 €'], '2.96 EUR'], [['1,234 €', '999 €'], undefined], [['1,234 €', '2,5 €'], '3.73 EUR'],
  ])('adds up %j', (cells, total) => {
    const store = new TableStore();
    expect(store.query(put(store, ['Importe'], cells.map(cell => [cell])), {}).totals?.Importe).toBe(total);
  });

  it('does not filter two long numbers as the same one', () => {
    const store = new TableStore();
    const id = put(store, ['ref'], [['123456789012345678'], ['123456789012345999']]);
    expect(store.query(id, { field: 'ref', equals: 123456789012345678 })).toMatchObject({ matched: 0, unparsed: 1 });
  });

  it('keeps a collection marked as incomplete when a row too long comes again', () => {
    const store = new TableStore();
    const id = store.createCollection(7, metadata.origin);
    const rows = () => [{ key: 'n1', values: { order: 'P1' } }, { key: 'n3', values: { order: 'P3', text: 'x'.repeat(9000) } }];
    expect(store.append(id, rows()).tooLong).toBe(1);
    store.setUnfinished(id, true);
    expect(store.append(id, rows()).tooLong).toBe(0);
    store.setUnfinished(id, false);
    expect(store.reconcile(put(store, ['order'], [['P1'], ['P3']]), id, ['order'], []).status).toBe('incomplete_evidence');
  });

  it('stores metadata and maps trimmed, empty, duplicate and reserved-property headers to unique columns', () => {
    const store = new TableStore();
    const table = store.put({
      ...metadata, caption: 'Orders', headers: [' ', ' Name ', 'Name', 'Name_2', '__proto__'],
      rows: [['a', 'b', 'c', 'd', 'e'], ['f']],
    });
    const columns = ['col1', 'Name', 'Name_3', 'Name_2', '__proto__'];
    expect(table).toEqual({ snapshotId: expect.stringMatching(/^t_[0-9a-z]+$/), columns, rowCount: 2 });
    const description = store.describe(table.snapshotId);
    expect(description).toEqual({ ...table, ...metadata, caption: 'Orders' });
    table.columns.length = 0;
    description.columns.length = 0;
    const result = store.query(table.snapshotId, {});
    expect(result).toEqual({
      snapshotId: table.snapshotId, matched: 2,
      rows: [
        { col1: 'a', Name: 'b', Name_3: 'c', Name_2: 'd', ['__proto__']: 'e' },
        { col1: 'f', Name: '', Name_3: '', Name_2: '', ['__proto__']: '' },
      ],
    });
    result.rows[0]!.Name = 'changed';
    expect(store.describe(table.snapshotId).columns).toEqual(columns);
    expect(store.query(table.snapshotId, { field: 'Name', equals: 'b' }).matched).toBe(1);
    expect(store.query(table.snapshotId, { field: 'Name', equals: 'B' }).matched).toBe(0);
    const duplicateId = put(store, ['Name', 'Name'], []);
    expect(duplicateId).not.toBe(table.snapshotId);
    expect(store.describe(duplicateId).columns).toEqual(['Name', 'Name_2']);
  });

  it('filters accent-insensitively and parses decimal commas, currencies and percentages', () => {
    const store = new TableStore();
    const id = put(store, ['City', 'Value'], [
      ['Ávila', '1.234,56 €'], ['ÀVILA', '1234.56'], ['León', '-2,5 %'],
      ['Madrid', '9abc'], ['Valencia', '€'],
    ]);
    expect(store.query(id, { field: 'City', contains: 'aViLa' }).matched).toBe(2);
    expect(store.query(id, { field: 'Value', equals: 1234.56 }).matched).toBe(2);
    expect(store.query(id, { field: 'Value', gt: 1234, lt: 1235 }).matched).toBe(2);
    expect(store.query(id, { field: 'Value', gt: -3, lt: 0 }).rows).toEqual([{ City: 'León', Value: '-2,5 %' }]);
    expect(store.query(id, { field: 'Value', gt: 1234.56 }).matched).toBe(0);
    expect(() => store.query(id, { field: 'constructor' })).toThrow('FIELD_UNKNOWN: "constructor". Columns: City, Value');
  });

  it('paginates filtered rows in order with per-call limits and retires an exhausted cursor', () => {
    const store = new TableStore();
    const id = put(store, ['id'], Array.from({ length: 602 }, (_, index) => [String(index)]));
    const first = store.query(id, { field: 'id', gt: 0 }, 0);
    expect(first).toEqual({ snapshotId: id, matched: 601, rows: [{ id: '1' }], cursor: expect.any(String) });
    const second = store.page(first.cursor!, 1000);
    expect(second.rows).toHaveLength(500);
    expect(second.rows[499]).toEqual({ id: '501' });
    expect(second.remaining).toBe(100);
    const third = store.page(second.cursor!);
    expect(third.rows).toHaveLength(50);
    expect(third.remaining).toBe(50);
    const last = store.page(third.cursor!);
    expect(last.rows[49]).toEqual({ id: '601' });
    expect(last.remaining).toBe(0);
    expect(last.cursor).toBeUndefined();
    expect(() => store.page(first.cursor!)).toThrow('CURSOR_UNKNOWN');
    expect(store.query(id, {}, 1000).rows).toHaveLength(500);
    expect(store.query(id, {}).rows).toHaveLength(50);
  });

  it('evicts the least recently used snapshot and expires snapshots and cursors via the injected clock', () => {
    let now = 0;
    const store = new TableStore({ now: () => now, ttlMs: 100, maxTables: 2 });
    const first = put(store, ['id'], [['1'], ['0']]);
    now = 1;
    const second = put(store, ['id'], [['2'], ['3']]);
    store.describe(first);
    now = 2;
    const third = put(store, ['id'], [['4']]);
    expect(() => store.describe(second)).toThrow('SNAPSHOT_UNKNOWN');
    const { cursor } = store.query(first, {}, 1);
    now = 100;
    expect(() => store.query(first, {})).toThrow('SNAPSHOT_UNKNOWN');
    expect(store.describe(third).rowCount).toBe(1);
    now = 102;
    expect(() => store.page(cursor!)).toThrow('CURSOR_UNKNOWN');
    expect(() => store.toCsv(third)).toThrow('SNAPSHOT_UNKNOWN');
    expect(() => store.reconcile(third, first, [], [])).toThrow('SNAPSHOT_UNKNOWN');
  });

  it('adds up a column of amounts written without their currency, and no other numbers', () => {
    const store = new TableStore();
    const id = put(store, ['Factura', 'Importe'], [['101', '1.234,56'], ['102', '-30,00'], ['103', '10,00']]);
    expect(store.query(id, {})).toMatchObject({ totals: { Importe: '1214.56' } });
    expect(store.query(id, {}).totals).not.toHaveProperty('Factura');
  });

  // Found by the tester on 2026-12-25: a refund of kind "Total" was left out, and a total with other words was added twice.
  it.each<[string, [string, string][], string | undefined, number | undefined]>([
    ['a category', [['Total', '100,00'], ['Parcial', '20,50'], ['Parcial', '30,00'], ['Total', '10,00']], '160.50', undefined],
    ['one refund of that kind', [['Total', '100,00'], ['Parcial', '20,50'], ['Parcial', '30,00']], undefined, undefined],
    ['other words', [['Pan', '10,00'], ['Vino', '20,00'], ['Total pedido', '30,00']], '30.00', 1],
    ['VAT included', [['Pan', '10,00'], ['Vino', '20,00'], ['Total IVA incluido', '30,00']], '30.00', 1],
    ['the word at the end', [['Pan', '10,00'], ['Vino', '20,00'], ['Importe total', '30,00']], '30.00', 1],
    ['a count', [['Pan', '10,00'], ['Vino', '20,00'], ['TOTAL (2 artículos)', '30,00']], '30.00', 1],
    ['base, tax and total', [['Base imponible', '30,00'], ['IVA', '6,30'], ['Total a pagar', '36,30']], '36.30', 1],
    ['subtotal, tax and total', [['Pan', '10,00'], ['Vino', '20,00'], ['Subtotal', '30,00'], ['IVA', '6,30'], ['Total', '36,30']], '36.30', 2],
    ['products, base, tax and total', [['Pan', '10,00'], ['Vino', '20,00'], ['Base imponible', '30,00'], ['IVA', '6,30'], ['Total', '36,30']], '36.30', 2],
    ['groups', [['A', '1,00'], ['B', '2,00'], ['Subtotal', '3,00'], ['C', '4,00'], ['D', '5,00'], ['Subtotal', '9,00'], ['Total general', '12,00']], '12.00', 3],
    ['a filtered table', [['Pan', '10,00'], ['Vino', '20,00'], ['Total', '95,00']], '30.00', 1],
    ['a filtered table with other words', [['Pan', '10,00'], ['Vino', '20,00'], ['Total pedido', '95,00']], undefined, undefined],
    ['the total on top', [['Total', '30,00'], ['Pan', '10,00'], ['Vino', '20,00']], '30.00', 1],
    ['a tax after the total', [['Pan', '10,00'], ['Vino', '20,00'], ['Total', '30,00'], ['IVA', '6,30']], undefined, undefined],
    ['a product called so', [['Cepillo', '4,00'], ['Colgate Total', '3,00'], ['Hilo', '2,00']], '9.00', undefined],
    ['nothing but the total', [['Total', '36,30']], undefined, undefined],
    ['a product called so on top', [['Total Clean, limpiador', '10,00'], ['Jabón', '5,00']], '15.00', undefined],
    ['the total with other words on top of a filtered table', [['Total pedido', '30,00'], ['Pan', '10,00'], ['Vino', '15,00']], undefined, undefined],
    ['an empty total', [['Pan', '10,00'], ['Vino', '20,00'], ['Total pedido', '']], '30.00', undefined],
  ])('adds up a table with %s', (_name, rows, total, leftOut) => {
    const store = new TableStore();
    const result = store.query(put(store, ['Concepto', 'Importe'], rows), {});
    expect([result.totals?.Importe, result.totalRowsLeftOut]).toEqual([total, leftOut]);
  });

  it('exports spreadsheet-safe CSV, escaping dangerous headers and cells as well as quotes and separators', () => {
    const store = new TableStore();
    const id = put(store, ['=header', 'Text'], [
      ['=1', 'a,"b"'], ['+1', 'line\nbreak'], ['-1', 'plain'],
      ['@x', 'plain'], ['\tx', 'plain'], ['\rx', 'plain'],
    ]);
    expect(store.toCsv(id)).toBe([
      "'=header,Text", "'=1,\"a,\"\"b\"\"\"", "'+1,\"line\nbreak\"", "-1,plain",
      "'@x,plain", "'\tx,plain", "\"'\rx\",plain",
    ].join('\r\n'));
  });

  it('pairs columns with other names, finds a key inside a text and tells a changed sign', () => {
    const store = new TableStore();
    const bills = put(store, ['Número', 'Total'], [['F-1', '10,00 €'], ['F-10', '20,00 €'], ['F-3', '30,00 €'], ['F-4', '5,00 €']]);
    const bank = put(store, ['Concepto', 'Importe'], [['Recibo F-1 Luz', '-10,00 €'], ['RECIBO f-10', '20,00 €'], ['Pago F-3-B', '-30,00 €'], ['Nómina', '900,00 €']]);
    expect(store.reconcile(bills, bank, ['Número~Concepto'], ['Total=Importe'])).toEqual({
      status: 'differences', matched: 1, missingInRight: ['F-3', 'F-4'], missingInLeft: ['Pago F-3-B', 'Nómina'], duplicateKeys: [],
      differences: [{ key: 'F-1', field: 'Total=Importe', left: '10,00 €', right: '-10,00 €', oppositeSign: true }], oppositeSign: 1, truncated: false,
    });
    // Collections number their rows: those go straight to a batch.
    const [left, right] = [store.createCollection(1, 'https://a.test'), store.createCollection(2, 'https://b.test')];
    store.append(left, [['A-1', '10'], ['A-2', '20'], ['A-3', '30']].map(([Id, Total]) => ({ key: `l ${Id}`, values: { Ref: Id!, Total: Total! } })));
    store.append(right, [['A-3', '31'], ['A-2', '-20'], ['A-1', '10']].map(([Id, Total]) => ({ key: `r ${Id}`, values: { Ref: Id!, Total: Total! } })));
    expect(store.reconcile(left, right, ['Ref'], ['Total'])).toMatchObject({ matched: 1, oppositeSign: 1,
      rows: { matched: { left: [1], right: [3] }, oppositeSign: { left: [2], right: [2] } } });
    const both = put(store, ['Concepto'], [['F-1 y F-10'], ['F-4'], ['F-4 otra vez']]);
    expect(store.reconcile(bills, both, ['Número~Concepto'], []).duplicateKeys).toEqual(['F-1', 'F-10', 'F-4']);
    expect(() => store.reconcile(bills, bank, ['Número=Concepto'], ['Total~Importe'])).toThrow('FIELD_UNKNOWN');
    expect(() => store.reconcile(bills, bank, ['Número=Nada'], [])).toThrow('FIELD_UNKNOWN: "Nada"');
  });

  it('reconciles composite keys, numeric equality, missing rows, differences and duplicates', () => {
    const store = new TableStore();
    const columns = ['Shop', 'ID', 'Value', 'Label'];
    const left = put(store, columns, [
      [' North ', ' A ', '1.234,56 €', ' text '], ['North', 'B', '1', 'foo'],
      ['North', 'C', '1', 'one'], ['North', 'D', '1', 'one'], [' north ', ' d ', '2', 'two'],
    ]);
    const right = put(store, columns, [
      ['north', 'a', '1234.56', 'text'], ['North', 'B', '2', 'FOO'],
      ['North', 'D', '1', 'one'], ['South', 'C', '1', 'one'],
      ['South', 'E', '1', 'one'], ['south', 'e', '2', 'two'],
    ]);
    expect(store.reconcile(left, right, ['Shop', 'ID'], ['Value', 'Label'])).toEqual({
      status: 'differences', matched: 1, missingInRight: ['North | C'],
      missingInLeft: ['South | C', 'South | E'], duplicateKeys: ['North | D', 'South | E'],
      differences: [
        { key: 'North | B', field: 'Value', left: '1', right: '2' },
        { key: 'North | B', field: 'Label', left: 'foo', right: 'FOO' },
      ],
      truncated: false,
    });
    const single = put(store, columns, [['north', 'a', '1234.56', 'text']]);
    expect(store.reconcile(single, single, ['ID'], ['Value'])).toEqual({
      status: 'all_matched', matched: 1, missingInRight: [], missingInLeft: [],
      duplicateKeys: [], differences: [], truncated: false,
    });
    expect(() => store.reconcile(left, put(store, ['ID'], []), ['ID'], ['Value'])).toThrow('FIELD_UNKNOWN');
  });

  it('caps each reconciliation list independently and signals truncation', () => {
    const store = new TableStore();
    const columns = ['key', 'value'];
    const keys = Array.from({ length: 201 }, (_, index) => String(index));
    const left = put(store, columns, keys.flatMap(key => [
      [`left${key}`, '1'], [`diff${key}`, '1'], [`dup${key}`, '1'], [`dup${key}`, '1'],
    ]));
    const right = put(store, columns, keys.flatMap(key => [
      [`right${key}`, '2'], [`diff${key}`, '2'], [`dup${key}`, '1'],
    ]));
    const result = store.reconcile(left, right, ['key'], ['value']);
    expect(result.truncated).toBe(true);
    expect(result.missingInRight).toHaveLength(200);
    expect(result.missingInLeft).toHaveLength(200);
    expect(result.duplicateKeys).toHaveLength(200);
    expect(result.differences).toHaveLength(200);
  });
});

it('exports no more rows than asked for', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-export-'));
  vi.stubEnv('BROWSEN_DATA_DIR', dir);
  try {
    const store = new TableStore();
    const id = store.createCollection(7, metadata.origin);
    store.append(id, [1, 2, 3].map(i => ({ key: 'k' + i, values: { text: 'row ' + i } })));
    expect((await store.export(id, 'jsonl', {}, 2)).rows).toBe(2);
    expect((await store.export(id, 'jsonl', {})).rows).toBe(3);
  } finally { vi.unstubAllEnvs(); await rm(dir, { recursive: true, force: true }); }
});

// Found by the round 3 reviewer on 2026-12-23: local time moved dates a day, and "Pedido 3" passed for a date.
it('reads page dates in UTC, refuses text that is no date, and tells currencies apart', () => {
  const store = new TableStore();
  const dated = store.createCollection(7, metadata.origin);
  const dates = ['2026-01-05', '2026-01-05T23:30', 'Jan 5, 2026', '5 January 2026', 'Mon, 05 Jan 2026 23:30:00 GMT', '2026/01/05', '05/01/2026', 'Pedido 3'];
  store.append(dated, dates.map((date, i) => ({ key: `d${i}`, values: { date } })));
  expect(store.query(dated, { after: '2026-01-04', before: '2026-01-06', columns: ['_row'] }, 20)).toMatchObject({ matched: 7 });
  const prices = (list: string[]) => put(store, ['id', 'price'], list.map((price, i) => [`p${i}`, price]));
  expect(store.reconcile(prices(['100 USD', '100 EUR', '100 €', '100']), prices(['100 EUR', '100 €', '100', '100,00 €']), ['id'], ['price']))
    .toMatchObject({ matched: 3, differences: [{ field: 'price', left: '100 USD', right: '100 EUR' }] });
});

// Found by the tester on 2026-12-24: "from 01/11 to 30/11" lost the rows of both days.
it('counts both days when the bounds are plain dates', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  store.append(id, ['31/10/2026', '01/11/2026', '15/11/2026', '30/11/2026', '2026-11-30T18:00:00Z', '01/12/2026'].map((date, i) => ({ key: `d${i}`, values: { date } })));
  expect(store.query(id, { after: '2026-11-01', before: '2026-11-30' }, 20)).toMatchObject({ matched: 4 });
});

it('asks for the column instead of ignoring a filter without field', () => {
  const store = new TableStore();
  const id = put(store, ['text'], [['uno'], ['dos']]);
  for (const filter of [{ contains: 'zzz' }, { equals: 'uno' }, { gt: 9 }]) expect(() => store.query(id, filter)).toThrow('FIELD_REQUIRED');
  expect(store.query(id, {}).matched).toBe(2);
});

// Found by the round 4 reviewer on 2026-12-23.
it('reads dates with a zone, one-digit parts or a hyphened month, and never a name', async () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  const inside = ['2026-01-05 10:30 UTC', '2026-01-05 9:30', '2026-01-05, 10:30', '2026-1-5', '05-Jan-2026', 'Jan 4, 2026 22:30 PST', 'Jan 6, 2026 00:30 +02:00', '2026-01-06T00:30+02:00'];
  const outside = ['Jan 5, 2026 22:30 PST', 'Marta García 2026'];
  store.append(id, [...inside, ...outside].map((date, i) => ({ key: `d${i}`, values: { date } })));
  const filter = { after: '2026-01-04T23:59:59Z', before: '2026-01-06T00:00:00Z' };
  expect(store.query(id, { ...filter, columns: ['date'] }, 20)).toMatchObject({ matched: inside.length, unparsed: 1 });
  const skipped = { unparsed: 0 };
  expect(store.selectCollection(id, filter, skipped)).toHaveLength(inside.length);
  expect(skipped.unparsed).toBe(1);
});

it('keeps prices and dates whole when they contain a short row id', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  store.append(id, [{ key: '12', values: { a: 12.5, b: '2026-01-12', c: '12,00 €', d: '12 €', e: 'Pedido 12' } }]);
  expect(store.query(id, {}).rows[0]).toMatchObject({ a: 12.5, b: '2026-01-12', c: '12,00 €', d: '12 €', e: 'Pedido 12' });
  store.append(id, [{ key: '48213', values: { b: '2026-48213', e: 'Pedido 48213' } }]);
  expect(store.query(id, {}).rows[1]).toMatchObject({ e: 'Pedido [REDACTED]' });
});

it('hides the password column of an extracted table', () => {
  const store = new TableStore();
  const id = put(store, ['Servicio', 'Usuario', ' Contraseña\n'], [['Router', 'admin', 'caballoazul'], ['Nas', 'root', '']]);
  expect(store.query(id, {}, 5).rows.map(row => Object.values(row).at(-1))).toEqual(['[REDACTED]', '']);
});

// Found by the tester on 2026-12-24.
it('says why a filter found nothing when only capitals differ, and which column a date filter needs', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  store.append(id, [{ key: 'a', values: { ciudad: 'Málaga' } }]);
  expect(store.query(id, { field: 'ciudad', equals: 'malaga' })).toMatchObject({ matched: 0, hint: expect.stringContaining('contains') });
  expect(store.query(id, { field: 'ciudad', equals: 'Lugo' })).not.toHaveProperty('hint');
  expect(() => store.query(id, { after: '2026-01-01' })).toThrow('FIELD_REQUIRED');
});

// Found by the tester on 2026-12-24: the "Id" column of a table on the page vanished without a word.
it('keeps an id column the page shows, and still hides the ids of an API', () => {
  const store = new TableStore();
  const shown = store.createCollection(7, metadata.origin), hidden = store.createCollection(7, metadata.origin);
  store.append(shown, [{ key: 'P1', onScreen: true, values: { Id: 'P1', Importe: '10,00' } }]);
  store.append(hidden, [{ key: 'P1', values: { id: 'P1', importe: '10,00' } }]);
  expect(store.query(shown, {}).rows).toEqual([{ _row: 1, Id: 'P1', Importe: '10,00' }]);
  expect(store.query(hidden, {}).rows).toEqual([{ _row: 1, importe: '10,00' }]);
});

it('finds the only column with dates whatever its name, and asks when there are two', () => {
  const store = new TableStore();
  const fill = (row: object) => { const id = store.createCollection(7, metadata.origin); store.append(id, ['05/11/2026', '20/11/2026'].map(day => ({ key: day, values: { Cliente: 'Peña S.L.', Fecha: day, ...row } }))); return id; };
  const filter = { field: 'Cliente', equals: 'Peña S.L.', after: '2026-11-10' };
  expect(store.query(fill({}), filter)).toMatchObject({ matched: 1, rows: [{ Fecha: '20/11/2026' }] });
  expect(store.query(fill({ Vence: '01/12/2026' }), filter)).toMatchObject({ matched: 0, unparsed: 2 });
});

it('adds up a column of amounts with a dash in the empty cells', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  store.append(id, ['100,00 €', '—', '50,00 €'].map((Importe, index) => ({ key: String(index), values: { Importe } })));
  expect(JSON.stringify(store.query(id, {}))).toContain('150.00 EUR');
});

it('reads the dates from the date column when another field is compared too', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  store.append(id, ['2026-12-18', '2026-12-22'].flatMap(date => ['Ana', 'Luis'].map(autor => ({ key: autor + date, values: { autor, date } }))));
  expect(store.query(id, { field: 'autor', equals: 'Ana', after: '2026-12-20' }).rows).toEqual([{ _row: 3, autor: 'Ana', date: '2026-12-22' }]);
  const none = store.query(id, { field: 'autor', equals: 'Ana', after: '2027-01-01' });
  expect(none.matched).toBe(0);
  expect(none).not.toHaveProperty('hint');
});

it('deduplicates weak keys in O(1), caches unfiltered totals, and invalidates totals on append', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  expect(store.append(id, [
    { key: 'dup', weak: true, values: { Concepto: 'Luz', Importe: '10,00 €' } },
    { key: 'dup', weak: true, values: { Concepto: 'Luz', Importe: '10,00 €' } },
    { key: 'dup', weak: true, values: { Concepto: 'Agua', Importe: '20,00 €' } },
  ]).added).toBe(2);
  expect(store.query(id, {}, 20).totals?.Importe).toBe('30.00 EUR');
  expect(store.query(id, {}, 20).totals?.Importe).toBe('30.00 EUR');
  expect(store.append(id, [
    { key: 'dup', weak: true, values: { Concepto: 'Gas', Importe: '5,00 €' } },
  ]).added).toBe(1);
  expect(store.query(id, {}, 20).totals?.Importe).toBe('35.00 EUR');
});

it('parses accounting negatives with currency outside or before brackets', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  store.append(id, [
    { key: 'a', values: { Importe: '€(15,00)' } },
    { key: 'b', values: { Importe: '$(45.50)' } },
    { key: 'c', values: { Importe: '(120,00) EUR' } },
    { key: 'd', values: { Importe: '(-120,00 €)' } },
  ]);
  expect(store.query(id, { field: 'Importe', lt: -10 }, 20)).toMatchObject({
    matched: 3,
    unparsed: 1,
  });
});

it('propagates WAIT_TIMEOUT when a fresh collection fails on reload timeout', async () => {
  const jobs = new CollectJobs(new TableStore());
  const call = vi.fn<CallExtension>(async action => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: 77, url: metadata.origin } };
    return { ok: false, error: 'WAIT_TIMEOUT' };
  });
  const reply = await jobs.run({ url: metadata.origin, fresh: true, wait: 5 }, () => ({ call }));
  expect(reply).toMatchObject({ status: 'failed', error: 'WAIT_TIMEOUT' });
});
