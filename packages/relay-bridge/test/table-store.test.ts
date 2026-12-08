import { describe, expect, it } from 'vitest';
import { TableStore } from '../src/data/table-store.js';

const metadata = { tabId: 7, origin: 'https://example.test', frameUrl: 'https://example.test/table' };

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
