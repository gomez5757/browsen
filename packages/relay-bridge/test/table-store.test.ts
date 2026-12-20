import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TableStore } from '../src/data/table-store.js';
import { CollectJobs } from '../src/data/collect-jobs.js';
import type { CallExtension } from '../src/agent-tools.js';

const metadata = { tabId: 7, origin: 'https://example.test', frameUrl: 'https://example.test/table' };

it('keeps stable collection rows and a 20,000-row cursor with its own projection', () => {
  const store = new TableStore();
  const id = store.createCollection(7, metadata.origin);
  const rows = Array.from({ length: 20_000 }, (_, i) => ({ key: 'k' + i, values: { text: 'row ' + i, date: '2026-12-12' } }));
  expect(store.append(id, rows)).toEqual({ added: 20_000, limited: false });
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
  expect(store.append(ids[0]!, [{ key: 'large', values: { text: 'a'.repeat(8192) } }])).toEqual({ added: 0, limited: true });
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

// Found by the tester on 2026-12-17: at five collections nothing let the agent free one.
it('frees a finished collection on stop so a new one fits under the limit', async () => {
  const jobs = new CollectJobs(new TableStore());
  let tab = 30;
  const call = vi.fn<CallExtension>(async (action, _args, _timeout, options) => {
    if (action === 'permissions.get') return { ok: true, result: { level: 'no_ask' } };
    if (action === 'tabs.open') return { ok: true, result: { id: tab++, url: metadata.origin } };
    options?.onChunk?.({ url: `${metadata.origin}/api`, status: 200, body: JSON.stringify({ items: [{ id: 'a', titulo: 'Uno' }] }) });
    return { ok: true, result: { endOfList: true } };
  });
  const start = () => jobs.run({ url: metadata.origin, wait: 5 }, () => ({ call })) as Promise<Record<string, unknown>>;
  const first = await start();
  for (let i = 0; i < 4; i++) expect(await start()).toMatchObject({ status: 'done' });
  const full = await start() as { collections?: { jobId: string }[] };
  expect(full).toMatchObject({ error: 'COLLECT_LIMIT', next: expect.stringContaining('stop: true') });
  // Found in the real phase on 2026-12-18: a session that lost its jobIds needs the list to free one.
  expect(full.collections).toHaveLength(5);
  expect(full.collections).toContainEqual({ jobId: first.jobId, status: 'done', origin: metadata.origin, items: 1 });
  expect(await jobs.run({ jobId: String(first.jobId), stop: true }, () => ({ call }))).toEqual({ jobId: first.jobId, status: 'released' });
  expect(await start()).toMatchObject({ status: 'done' });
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
    const result = store.query(table.snapshotId, { equals: 'ignored without a field' });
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
    expect(() => store.query(id, { field: 'constructor' })).toThrow('FIELD_UNKNOWN');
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

  it('evicts the oldest snapshot and expires snapshots and cursors via the injected clock', () => {
    let now = 0;
    const store = new TableStore({ now: () => now, ttlMs: 100, maxTables: 2 });
    const first = put(store, ['id'], [['1']]);
    now = 1;
    const second = put(store, ['id'], [['2'], ['3']]);
    store.describe(first);
    now = 2;
    const third = put(store, ['id'], [['4']]);
    expect(() => store.describe(first)).toThrow('SNAPSHOT_UNKNOWN');
    const { cursor } = store.query(second, {}, 1);
    now = 101;
    expect(() => store.query(second, {})).toThrow('SNAPSHOT_UNKNOWN');
    expect(store.describe(third).rowCount).toBe(1);
    now = 102;
    expect(() => store.page(cursor!)).toThrow('CURSOR_UNKNOWN');
    expect(() => store.toCsv(third)).toThrow('SNAPSHOT_UNKNOWN');
    expect(() => store.reconcile(third, second, [], [])).toThrow('SNAPSHOT_UNKNOWN');
  });

  it('exports spreadsheet-safe CSV, escaping dangerous headers and cells as well as quotes and separators', () => {
    const store = new TableStore();
    const id = put(store, ['=header', 'Text'], [
      ['=1', 'a,"b"'], ['+1', 'line\nbreak'], ['-1', 'plain'],
      ['@x', 'plain'], ['\tx', 'plain'], ['\rx', 'plain'],
    ]);
    expect(store.toCsv(id)).toBe([
      "'=header,Text", "'=1,\"a,\"\"b\"\"\"", "'+1,\"line\nbreak\"", "'-1,plain",
      "'@x,plain", "'\tx,plain", "\"'\rx\",plain",
    ].join('\r\n'));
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
