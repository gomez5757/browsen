import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { CoverageSchema, MoneyValueSchema } from '@browsen/core-protocol';
import type { Coverage, ElementRef } from '@browsen/core-protocol';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { CursorStore, queryRows, SharedReadCache } from '../src/data/query-cache.js';
import type { QueryRow, ReadScope } from '../src/data/query-cache.js';
import { peekDocumentState, peekHydratedState } from '../src/data/state-peek.js';
import type { StateBlock, StateSource } from '../src/data/state-peek.js';
import { parseTypedValue } from '../src/data/typed-values.js';
import { extractTableToCsv, VirtualListTracker } from '../src/data/virtual-table.js';

function fixture(name: string): string {
  return readFileSync(new URL(`../../../bench-fixtures/pages/${name}.html`, import.meta.url), 'utf8');
}

describe('hydrated state', () => {
  it('extracts only configured scalar fields from the hydrated SPA fixture', () => {
    const scripts = [...fixture('03-spa-hydrated').matchAll(/<script\s+(?:id="([^"]+)"\s+)?type="([^"]+)">([\s\S]*?)<\/script>/g)]
      .map(([, id, type, textContent]) => ({ id, type, textContent }));
    const document = { querySelectorAll: () => scripts } as unknown as Document;
    const id = ['props', 'pageProps', 'product', 'id'];
    const price = ['offers', 'price'];
    expect(peekDocumentState(document, { next: [id, id.slice(0, -1)], json_ld: [price] })).toEqual({
      available: true, fields: [
        { source: 'next', block: 0, path: id, value: '00123' },
        { source: 'json_ld', block: 1, path: price, value: '19.95' },
      ],
    });
  });

  it.each<StateSource>(['nuxt', 'react_query', 'apollo'])('selects fields inside serialized %s state', source => {
    const text = '{"payload":[{"id":"00045","secret":"canary"}]}';
    const path = ['payload', '0', 'id'];
    expect(peekHydratedState([{ source, text }], { [source]: [path] })).toEqual({
      available: true, fields: [{ source, block: 0, path, value: '00045' }],
    });
  });

  it('reports absent, invalid, unavailable and over-limit inputs explicitly', () => {
    const peek = (...texts: string[]) => peekHydratedState(texts.map(text => ({ source: 'next', text })), { next: [['id']] });
    expect(peek()).toEqual({ available: false, reason: 'absent' });
    expect(peek('window.__NEXT_DATA__ = {}')).toEqual({ available: false, reason: 'invalid_json' });
    expect(peek('{"id":9007199254740993}')).toEqual({ available: false, reason: 'no_allowlisted_fields' });
    expect(peek('"' + '€'.repeat(45_000) + '"')).toEqual({ available: false, reason: 'size_limit' });
    expect(peek(...Array<string>(17).fill('{}'))).toEqual({ available: false, reason: 'size_limit' });
    expect(peek(...Array<string>(3).fill(JSON.stringify({ padding: ' '.repeat(90_000) })))).toEqual({ available: false, reason: 'size_limit' });
    expect(peek(JSON.stringify({ id: 'x'.repeat(4_097) }))).toEqual({ available: false, reason: 'size_limit' });
  });

  it('ignores getters and inherited properties', () => {
    const getter = vi.fn(() => '{"id":"canary"}');
    const block = Object.defineProperty({ source: 'next' }, 'text', { get: getter }) as StateBlock;
    expect(peekHydratedState([block], { next: [['id']] })).toEqual({ available: false, reason: 'invalid_json' });
    expect(getter).not.toHaveBeenCalled();
    expect(peekHydratedState([{ source: 'next', text: '{}' }], { next: [['constructor', 'name']] }))
      .toEqual({ available: false, reason: 'no_allowlisted_fields' });
  });

  it('never includes an unselected sibling', () => {
    fc.assert(fc.property(fc.string(), fc.string(), (id, secret) => {
      const text = JSON.stringify({ id, secret });
      expect(peekHydratedState([{ source: 'next', text }], { next: [['id']] })).toEqual({
        available: true, fields: [{ source: 'next', block: 0, path: ['id'], value: id }],
      });
    }));
  });
});

describe('typed values and table CSV', () => {
  it.each([
    ['1.234,50 €', 'EUR', 2, '123450'], ['$1,234.50', 'USD', 2, '123450'], ['¥500', 'JPY', 0, '500'],
    ['12.345 KWD', 'KWD', 3, '12345'], ['-€9.007.199.254.740.993,01', 'EUR', 2, '-900719925474099301'],
  ] as const)('parses %s exactly', (raw, currency, scale, value) => {
    expect(MoneyValueSchema.parse(parseTypedValue(raw))).toEqual({ raw, type: 'money', currency, scale, value });
  });

  it('preserves identifiers and checks calendar validity before resolving dates', () => {
    expect(parseTypedValue('00045')).toEqual({ raw: '00045', type: 'id', value: '00045' });
    expect(parseTypedValue('04/05/2026')).toMatchObject({ type: 'date', ambiguous: true, value: '04/05/2026' });
    expect(parseTypedValue('04/05/2026', { locale: 'es-ES' }).value).toBe('2026-05-04');
    expect(parseTypedValue('04/05/2026', { locale: 'en-US' }).value).toBe('2026-04-05');
    expect(parseTypedValue('29/02/2024').value).toBe('2024-02-29');
    expect(parseTypedValue('29/02/2025').type).toBe('string');
    expect(parseTypedValue('JPY 1.50').type).toBe('string');
    expect(parseTypedValue('$1,23,4').type).toBe('string');
  });

  it('round-trips arbitrarily large signed minor units in ES/EN and keeps leading zeroes', () => {
    fc.assert(fc.property(fc.bigInt({ min: -(10n ** 30n), max: 10n ** 30n }), fc.integer({ min: 1, max: 12 }), (minor, zeros) => {
      const digits = (minor < 0n ? -minor : minor).toString().padStart(3, '0');
      const whole = digits.slice(0, -2);
      const decimal = digits.slice(-2);
      const sign = minor < 0n ? '-' : '';
      expect(parseTypedValue(`${sign}${whole.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${decimal} €`).value).toBe(minor.toString());
      expect(parseTypedValue(`${sign}$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${decimal}`).value).toBe(minor.toString());
      const id = '0'.repeat(zeros) + digits;
      expect(parseTypedValue(id)).toEqual({ raw: id, type: 'id', value: id });
    }));
  });

  it('keeps blank cells, line breaks and original values aligned in the finance fixture', () => {
    const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(fixture('01-table-empty-cells'))![1]!;
    const rows = [...body.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, row]) =>
      [...row!.matchAll(/<td>([\s\S]*?)<\/td>/g)].map(([, cell]) => parseTypedValue(cell!.replace(/<br>/g, '\n'))));
    expect(rows.map(row => row.map(cell => cell.value))).toEqual([
      ['00123', 'North\nDivision', '123456', null, '123456', '1234'], ['00045', 'South', null, '1234', null, null],
    ]);
    expect(extractTableToCsv(rows, { mode: 'literal' })).toBe(
      '00123,"North\nDivision","€1.234,56",,"¥123,456",KWD 1.234\r\n00045,South,,US$12.34,,',
    );
  });

  it('quotes formula cells in safe mode while literal mode and inputs keep the original values', () => {
    const cells = ['=1', '+2', '-3', '@x', ' \t=4', '\t5', 'a,"b"', ''];
    expect(extractTableToCsv([cells], { mode: 'spreadsheet_safe' })).toBe("'=1,'+2,'-3,'@x,' \t=4,'\t5,\"a,\"\"b\"\"\",");
    expect(extractTableToCsv([cells], { mode: 'literal' })).toBe('=1,+2,-3,@x, \t=4,\t5,"a,""b""",');
    fc.assert(fc.property(fc.constantFrom('=', '+', '-', '@'), fc.string(), (prefix, payload) => {
      const raw = `${prefix}${payload}`;
      const cell = { raw };
      expect(extractTableToCsv([[cell]], { mode: 'spreadsheet_safe' })).toMatch(/^"?'/);
      expect(cell.raw).toBe(raw);
    }));
  });
});

describe('virtual windows', () => {
  it('reads the actual 25-row windows generated by the 10k fixture', () => {
    const html = fixture('02-virtual-list-10k');
    const count = /aria-rowcount="(\d+)"/.exec(html)![1]!;
    class Node {
      attrs = new Map<string, string>();
      style = {};
      setAttribute(name: string, value: number | string) { this.attrs.set(name, String(value)); }
      append() {}
    }
    let rendered: Node[] = [];
    let scroll!: () => void;
    const list = { scrollTop: 0, getAttribute: () => count, addEventListener: (_event: string, render: () => void) => { scroll = render; } };
    const spacer = { replaceChildren: (...rows: Node[]) => { rendered = rows; } };
    const document = { querySelector: (selector: string) => selector === '#virtual-list' ? list : spacer, createElement: () => new Node() };
    runInNewContext(/<script>([\s\S]*?)<\/script>/.exec(html)![1]!, { document }, { timeout: 1000 });

    const tracker = new VirtualListTracker();
    const observe = (atEnd: boolean) => tracker.observe({ ariaRowCount: count, atEnd,
      rows: rendered.map(node => ({ ariaRowIndex: node.attrs.get('aria-rowindex')! })) });
    expect(observe(false)).toMatchObject({ coverage: { state: 'partial', observedCount: 25 }, gaps: [{ first: 26, last: 10_000 }] });
    list.scrollTop = 10_000 * 28;
    scroll();
    observe(true);
    expect(observe(true)).toMatchObject({ coverage: { state: 'partial', observedCount: 50, reachedEnd: true, stable: true },
      gaps: [{ first: 26, last: 9_975 }] });

    for (let index = 25; index < 9_975; index += 25) {
      list.scrollTop = index * 28;
      scroll();
      observe(false);
    }
    list.scrollTop = 10_000 * 28;
    scroll();
    expect(observe(true).coverage.state).toBe('partial');
    expect(CoverageSchema.parse(observe(true).coverage)).toMatchObject({ state: 'complete', observedCount: 10_000 });
  });

  it('detects overlaps, conflicting keys and duplicates inside a window', () => {
    const tracker = new VirtualListTracker();
    const rows = [{ ariaRowIndex: 1, key: 'a' }, { ariaRowIndex: 2, key: 'b' }];
    const page = { ariaRowCount: 2, rows, atEnd: true };
    tracker.observe(page);
    expect(tracker.observe(page).duplicateIndices).toEqual([]);
    tracker.observe({ ...page, rows: [...rows, { ariaRowIndex: 2, key: 'a' }] });
    expect(tracker.observe(page)).toMatchObject({ duplicateIndices: [1, 2], coverage: { state: 'partial' } });
    expect(new VirtualListTracker().observe({ ...page, ariaRowCount: -1 }).coverage.state).toBe('unknown');
  });

  it('cannot complete a stable but incomplete final window', () => {
    fc.assert(fc.property(fc.integer({ min: 2, max: 1000 }), fc.nat(), (count, seed) => {
      const missing = seed % count + 1;
      const rows = Array.from({ length: count }, (_, i) => ({ ariaRowIndex: i + 1 })).filter(row => row.ariaRowIndex !== missing);
      const tracker = new VirtualListTracker();
      tracker.observe({ ariaRowCount: count, atEnd: true, rows });
      expect(tracker.observe({ ariaRowCount: count, atEnd: true, rows })).toMatchObject({
        gaps: [{ first: missing, last: missing }], coverage: { state: 'partial', stable: true },
      });
    }));
  });
});

const coverage: Coverage = { observedCount: 4, state: 'partial' };
function row(index: number, amount: string, id = '00123'): QueryRow {
  const ref: ElementRef = { ref: `@e${index}`, document: { profileId: 'p', tabId: 1, frameId: 0, documentId: 'd', generation: 2 } };
  return { ref, cells: { amount: parseTypedValue(amount), id: parseTypedValue(id) } };
}

describe('computed queries', () => {
  const rows = [row(1, '$9007199254740993.00'), row(2, '$-0.01'), row(3, '¥500'), row(4, '', '00045')];
  const filter = { column: 'id', type: 'id', equals: '00123' } as const;

  it('counts, filters and groups with scoped refs and source coverage', () => {
    const refs = rows.slice(0, 3).map(item => item.ref);
    expect(queryRows(rows, filter, { op: 'count' }, coverage)).toEqual({ op: 'count', count: 3, sampleRefs: refs, coverage });
    expect(queryRows(rows, filter, { op: 'filter' })).toMatchObject({ items: rows.slice(0, 3), coverage: { state: 'unknown' } });
    expect(queryRows(rows, undefined, { op: 'group_by', column: 'id' }, coverage)).toMatchObject({
      count: 4, coverage, groups: [{ cell: { value: '00123' }, count: 3, sampleRefs: refs }, { cell: { value: '00045' }, count: 1 }],
    });
  });

  it('keeps currency totals exact and attaches contributing refs to each total', () => {
    expect(queryRows(rows, undefined, { op: 'sum_minor', column: 'amount' }, coverage)).toMatchObject({ count: 4, coverage, totals: [
      { currency: 'USD', scale: 2, total: '900719925474099299', count: 2, sampleRefs: rows.slice(0, 2).map(item => item.ref) },
      { currency: 'JPY', scale: 0, total: '500', count: 1, sampleRefs: [rows[2]!.ref] },
    ] });
  });
});

describe('paged cursors and shared reads', () => {
  const scope = { principalId: 'principal', policyVersion: 'v1', snapshotGeneration: 2 };
  const readScope: ReadScope = { principalId: scope.principalId, policyVersion: scope.policyVersion, generation: 2,
    profileId: 'profile', origin: 'https://example.com', redactionVersion: 'v1' };

  it('paginates immutable snapshot results with TTL, scope checks, retries and revocation', () => {
    let time = 10;
    const store = new CursorStore<{ id: number }>(10, () => time);
    const items = [1, 2, 3, 4].map(id => ({ id }));
    const first = store.open(scope, items, coverage, 1);
    expect(first).toMatchObject({ items: [{ id: 1 }], coverage });
    const token = first.nextCursor!;
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    for (const changed of [{ principalId: 'other' }, { policyVersion: 'v2' }, { snapshotGeneration: 3 }]) {
      expect(store.next({ ...scope, ...changed }, token)).toBeNull();
    }
    items[1]!.id = 99;
    const second = store.next(scope, token)!;
    expect(second).toMatchObject({ items: [{ id: 2 }], coverage });
    second.items[0]!.id = 99;
    expect(store.next(scope, token)).toMatchObject({ items: [{ id: 2 }], nextCursor: second.nextCursor });
    const third = store.next(scope, second.nextCursor!)!;
    expect(store.next(scope, third.nextCursor!)).toEqual({ items: [{ id: 4 }], nextCursor: null, coverage });
    time += 10;
    expect(store.next(scope, token)).toBeNull();
    const current = store.open(scope, items, coverage, 2).nextCursor!;
    store.revoke(scope.principalId);
    expect(store.next(scope, current)).toBeNull();
    expect(() => store.open(scope, items, coverage, 501)).toThrow(RangeError);
  });

  it('coalesces concurrent reads only within all matching scope and fingerprint fields', async () => {
    let time = 10;
    const cache = new SharedReadCache<{ id: number }>(10, () => time);
    const load = vi.fn(async () => ({ id: 1 }));
    const [first, second] = await Promise.all([cache.read(readScope, 'table', load), cache.read(readScope, 'table', load)]);
    first.id = 9;
    expect(second.id).toBe(1);
    expect(load).toHaveBeenCalledTimes(1);
    for (const changed of [{ principalId: 'other' }, { profileId: 'other' }, { origin: 'https://other.com' },
      { generation: 3 }, { policyVersion: 'v2' }, { redactionVersion: 'v2' }]) {
      await cache.read({ ...readScope, ...changed }, 'table', load);
    }
    await cache.read(readScope, 'other table', load);
    expect(load).toHaveBeenCalledTimes(8);
    await cache.read(readScope, 'table', load);
    expect(load).toHaveBeenCalledTimes(8);
    time += 10;
    await cache.read(readScope, 'table', load);
    expect(load).toHaveBeenCalledTimes(9);
  });

  it('keeps timed-out loaders charged until they settle and ignores late completions', async () => {
    vi.useFakeTimers();
    try {
      const cache = new SharedReadCache<number>(1000, Date.now, 25);
      let finish!: (value: number) => void;
      const load = vi.fn((_signal: AbortSignal) => new Promise<number>(done => { finish = done; }));
      const first = cache.read(readScope, '0', load);
      const shared = cache.read(readScope, '0', load);
      const rest = Array.from({ length: 127 }, (_, i) =>
        cache.read(readScope, String(i + 1), () => new Promise<number>(() => {})));
      const settled = Promise.allSettled([first, shared, ...rest]);
      await expect(cache.read(readScope, 'overflow', () => 1)).rejects.toThrow('capacity exceeded');
      await vi.advanceTimersByTimeAsync(25);
      expect(load).toHaveBeenCalledTimes(1);
      expect(load.mock.calls[0]![0].aborted).toBe(true);
      expect(await settled).toEqual(Array.from({ length: 129 }, () => ({
        status: 'rejected', reason: new Error('Read loader timed out'),
      })));
      await expect(cache.read(readScope, '0', () => 2)).rejects.toThrow('capacity exceeded');
      finish(99);
      await vi.advanceTimersByTimeAsync(0);
      await expect(cache.read(readScope, '0', () => 2)).resolves.toBe(2);
      await expect(cache.read(readScope, '0', () => 3)).resolves.toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects pending revoked readers and does not keep failed or revoked results', async () => {
    const cache = new SharedReadCache<number>();
    let signal!: AbortSignal;
    let resolve!: (value: number) => void;
    const load = vi.fn((input: AbortSignal) => { signal = input; return new Promise<number>(done => { resolve = done; }); });
    const first = cache.read(readScope, 'table', load);
    const second = cache.read(readScope, 'table', load);
    await Promise.resolve();
    const settled = Promise.allSettled([first, second]);
    cache.revoke(readScope.principalId);
    expect(signal.aborted).toBe(true);
    expect((await settled).map(result => result.status)).toEqual(['rejected', 'rejected']);
    resolve(999);
    await expect(cache.read(readScope, 'table', () => { throw new Error('failed'); })).rejects.toThrow('failed');
    await expect(cache.read(readScope, 'table', () => 10)).resolves.toBe(10);
  });
});
