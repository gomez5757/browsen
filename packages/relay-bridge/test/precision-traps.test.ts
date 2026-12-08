import { MoneyValueSchema } from '@browsen/core-protocol';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { queryRows } from '../src/data/query-cache.js';
import { parseTypedValue } from '../src/data/typed-values.js';
import { extractTableToCsv, VirtualListTracker } from '../src/data/virtual-table.js';
import { reconcile } from '../src/reconcile/engine.js';
import type { ReconcileSource } from '../src/reconcile/engine.js';
import { captureDom, cleanSnapshot } from '../src/snapshot/cleaner.js';
import type { CapturedNode, CleanNode } from '../src/snapshot/cleaner.js';

const document = { origin: 'https://ledger.test', profileId: 'p', tabId: 1, frameId: 0, documentId: 'd', generation: 1 };
const money = (raw: string) => MoneyValueSchema.parse(parseTypedValue(raw));

describe('exact amounts and numbers', () => {
  it.each([
    ['1.234,56 €', 'EUR', 2, '123456'],
    ['$1,234.56', 'USD', 2, '123456'],
    ['(1.250,00 €)', 'EUR', 2, '-125000'],
    ['($1,250.00)', 'USD', 2, '-125000'],
    ['−42,50 €', 'EUR', 2, '-4250'],
    ['1\u00a0234,56\u00a0€', 'EUR', 2, '123456'],
    ['BHD\u202f1\u202f234.567', 'BHD', 3, '1234567'],
    ['12.345 KWD', 'KWD', 3, '12345'],
    ['(0,001 BHD)', 'BHD', 3, '-1'],
    ['¥1,234', 'JPY', 0, '1234'],
    ['KRW 1.234', 'KRW', 0, '1234'],
    ['₩1,234', 'KRW', 0, '1234'],
    ['−0,00 €', 'EUR', 2, '0'],
  ] as const)('parses %j in integer minor units', (raw, currency, scale, value) => {
    expect(money(raw)).toEqual({ raw, type: 'money', value, currency, scale });
  });

  it.each(['(−1,00 €)', 'KRW 1.25', '1\u00a023,45 €', 'BHD 1.2345'])('preserves malformed amount %j', raw => {
    expect(parseTypedValue(raw)).toEqual({ raw, type: 'string', value: raw });
  });

  it.each(['1.234,56', '1,234.56', '1\u00a0234,56'])('normalises decimal %j without floating point', raw => {
    expect(parseTypedValue(raw)).toEqual({ raw, type: 'decimal', value: '1234.56' });
  });

  it('uses the specified locale for ambiguous separators', () => {
    expect(parseTypedValue('1.234 KWD', { locale: 'es-ES' }).value).toBe('1234000');
    expect(parseTypedValue('1.234 KWD', { locale: 'en-US' }).value).toBe('1234');
  });

  it('sums 0.1 and 0.2 exactly in the real query path', () => {
    const rows = ['$0.1', '$0.2'].map((raw, i) => ({
      ref: { ref: `@e${i + 1}` as const, document },
      cells: { amount: parseTypedValue(raw) },
    }));
    expect(queryRows(rows, undefined, { op: 'sum_minor', column: 'amount' })).toMatchObject({
      totals: [{ currency: 'USD', scale: 2, total: money('$0.3').value, count: 2 }],
    });
  });

  it('round-trips grouped accounting debits in three-decimal currencies at any tested magnitude', () => {
    fc.assert(fc.property(fc.bigInt({ min: 1n, max: 10n ** 30n }), minor => {
      const digits = String(minor).padStart(4, '0');
      const whole = digits.slice(0, -3).replace(/\B(?=(\d{3})+(?!\d))/g, '\u202f');
      const raw = `(${whole},${digits.slice(-3)}\u00a0BHD)`;
      expect(MoneyValueSchema.parse(parseTypedValue(raw, { locale: 'es' })).value).toBe(String(-minor));
    }));
  });
});

describe('identifiers and reconciliation', () => {
  it.each(['0000', '00123', '00123-A'])('preserves reference %j', raw => {
    expect(parseTypedValue(raw)).toEqual({ raw, type: 'id', value: raw });
  });

  function source(keys: string[], coverage: ReconcileSource['coverage'] = 'complete'): ReconcileSource {
    return { origin: document.origin, document, tableSelector: 'table', coverage, rows: keys.map((key, i) => ({
      reference: { raw: key, type: 'id', value: key }, amount: money('$1.00'), row: i + 1, selector: `tr:nth-child(${i + 1})`,
    })) };
  }

  it('keeps all leading-zero references distinct across both sources', () => {
    const a = source(['0000', '00123', '00123-A']);
    const b = source(['0', '123', '123-A']);
    const result = reconcile(a, b);
    expect(result.verdict).toBe('differences');
    expect(result.matches).toEqual([]);
    expect(result.missingInA.map(item => item.key)).toEqual(['0', '123', '123-A']);
    expect(result.missingInB.map(item => item.key)).toEqual(['0000', '00123', '00123-A']);
  });

  it('matches exact signed zero for the same currency', () => {
    const a = source(['00123']);
    const b = { ...a, rows: a.rows.map(row => ({ ...row, amount: { ...row.amount, raw: '-$0', value: '-0' } })) };
    expect(reconcile({ ...a, rows: a.rows.map(row => ({ ...row, amount: money('$0') })) }, b).verdict)
      .toBe('all_match');
  });

  it.each(['partial', 'unknown'] as const)('refuses all_match on either side with %s coverage', coverage => {
    const a = source(['00123']);
    const b = source(['00123'], coverage);
    expect(reconcile(a, b)).toMatchObject({ verdict: 'incomplete_evidence', matches: [{ key: '00123' }] });
    expect(reconcile(b, a).verdict).toBe('incomplete_evidence');
  });

  it('does not mistake a stable last viewport with a gap for a complete list', () => {
    const tracker = new VirtualListTracker();
    const window = { ariaRowCount: 3, rows: [{ ariaRowIndex: 1 }, { ariaRowIndex: 3 }], atEnd: true };
    tracker.observe(window);
    const { coverage, gaps } = tracker.observe(window);
    expect(gaps).toEqual([{ first: 2, last: 2 }]);
    expect(reconcile(source([]), source([], coverage.state)).verdict).toBe('incomplete_evidence');
  });

  it('does not guess a count from a repeated last viewport with unknown total', () => {
    const tracker = new VirtualListTracker();
    const window = { ariaRowCount: '-1', rows: [{ ariaRowIndex: 1 }], atEnd: true };
    tracker.observe(window);
    expect(tracker.observe(window).coverage).toMatchObject({ state: 'unknown', stable: true });
  });
});

describe('table columns and CSV', () => {
  function rowCells(root: CapturedNode): string[][] {
    function collect(node: CleanNode): string[][] {
      return [...(node.cells ? [[...node.cells]] : []), ...node.children.flatMap(collect)];
    }
    return collect(cleanSnapshot({ document, root }));
  }
  const cell = (text = '', colSpan = 1, rowSpan = 1): CapturedNode => ({ tag: 'td', text, colSpan, rowSpan });
  const row = (...children: CapturedNode[]): CapturedNode => ({ tag: 'tr', children });
  const table = (...children: CapturedNode[]): CapturedNode => ({ tag: 'table', children });

  it('keeps leading, interior and trailing blanks through capture and CSV', () => {
    const cells = rowCells(table(row(cell(), cell('A'), cell(), cell('B'), cell())));
    expect(cells).toEqual([['', 'A', '', 'B', '']]);
    expect(extractTableToCsv(cells, { mode: 'literal' })).toBe(',A,,B,');
  });

  it('reserves both axes of a combined span and releases them on expiry', () => {
    expect(rowCells(table(row(cell('A'), cell('B', 2, 2), cell('C')), row(cell('D'), cell('E')),
      row(cell('F'), cell('G'), cell('H'), cell('I'))))).toEqual([
      ['A', 'B', '', 'C'], ['D', '', '', 'E'], ['F', 'G', 'H', 'I'],
    ]);
  });

  it('preserves trailing covered slots even when a row has no own cells', () => {
    expect(rowCells(table(row(cell('A', 3, 2)), row()))).toEqual([['A', '', ''], ['', '', '']]);
  });

  it('bounds a zero rowspan to its own row group', () => {
    expect(rowCells(table({ tag: 'tbody', children: [row(cell('A', 1, 0), cell('B')), row(cell('C'))] },
      { tag: 'tbody', children: [row(cell('D'))] }))).toEqual([['A', 'B'], ['', 'C'], ['D']]);
  });

  it('captures native span metadata from the DOM', () => {
    function element(localName: string, childNodes: unknown[], spans: Record<string, number> = {}) {
      return { localName, childNodes, nodeType: 1, ownerDocument: { defaultView: null }, ...spans,
        getAttribute: () => null, hasAttribute: () => false, getRootNode: () => ({}),
        getBoundingClientRect: () => ({ width: 1, height: 1 }) };
    }
    const textCell = (nodeValue: string, spans?: Record<string, number>) =>
      element('td', [{ nodeType: 3, nodeValue }], spans);
    const dom = element('table', [element('tr', [textCell('A', { colSpan: 2, rowSpan: 2 }), textCell('B')]),
      element('tr', [textCell('C')])]);
    expect(rowCells(captureDom(dom as unknown as Node, { elementKey: () => 'key' })))
      .toEqual([['A', '', 'B'], ['', '', 'C']]);
  });

  it.each(['=', '+', '-', '@', '\t=', '\r=', '\n=', ' \t=', '  -', '\u00a0@'])(
    'neutralises %j and retains embedded quotes, separators and line breaks', prefix => {
      const raw = prefix + '"a,b"\r\nc';
      const quoted = raw.replace(/"/g, '""');
      expect(extractTableToCsv([['head', ''], [{ raw }, 'tail']], { mode: 'spreadsheet_safe' }))
        .toBe(`head,\r\n"'${quoted}",tail`);
      expect(extractTableToCsv([[{ raw }]], { mode: 'literal' })).toBe(`"${quoted}"`);
    },
  );
});
