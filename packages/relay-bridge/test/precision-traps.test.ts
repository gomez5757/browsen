import { describe, expect, it } from 'vitest';
import { extractTableToCsv, VirtualListTracker } from '../src/data/virtual-table.js';

describe('identifiers and reconciliation', () => {
  it('does not guess a count from a repeated last viewport with unknown total', () => {
    const tracker = new VirtualListTracker();
    const window = { ariaRowCount: '-1', rows: [{ ariaRowIndex: 1 }], atEnd: true };
    tracker.observe(window);
    expect(tracker.observe(window).coverage).toMatchObject({ state: 'unknown', stable: true });
  });
});

describe('table columns and CSV', () => {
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
