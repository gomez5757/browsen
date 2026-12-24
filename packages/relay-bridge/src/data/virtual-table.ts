import type { Coverage } from '@browsen/core-protocol';

export interface VirtualWindow {
  ariaRowCount?: string | number | null;
  rows: readonly { ariaRowIndex: string | number | null; key?: string }[];
  atEnd: boolean;
}

export interface VirtualCoverage {
  coverage: Coverage;
  declaredCount: number | null;
  observedIndices: number[];
  gaps: { first: number; last: number }[];
  duplicateIndices: number[];
  unindexedRowsSeen: boolean;
  inconsistentRowCount: boolean;
}

function indexValue(raw: string | number | null | undefined): number | null {
  if (raw == null || (typeof raw === 'string' && !/^\d+$/.test(raw))) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Create one tracker per list and snapshot generation. Repeated viewport overlap is expected. */
export class VirtualListTracker {
  private declaredCount: number | null = null;
  private readonly observed = new Map<number, string | undefined>();
  private readonly keyIndices = new Map<string, number>();
  private readonly duplicates = new Set<number>();
  private unindexedRowsSeen = false;
  private inconsistentRowCount = false;
  private endSignature: string | undefined;
  private stable = false;
  private endMatchesCount = false;

  observe(window: VirtualWindow): VirtualCoverage {
    const count = indexValue(window.ariaRowCount);
    if (count !== null) {
      this.inconsistentRowCount ||= this.declaredCount !== null && count !== this.declaredCount;
      this.declaredCount = count;
    }
    const viewport = new Map<number, string | undefined>();
    for (const row of window.rows) {
      const index = indexValue(row.ariaRowIndex);
      if (!index) {
        this.unindexedRowsSeen = true;
        continue;
      }
      const priorKey = this.observed.get(index);
      if (viewport.has(index) || (row.key !== undefined && priorKey !== undefined && row.key !== priorKey)) {
        this.duplicates.add(index);
      }
      if (row.key !== undefined) {
        const priorIndex = this.keyIndices.get(row.key);
        if (priorIndex !== undefined && priorIndex !== index) {
          this.duplicates.add(priorIndex);
          this.duplicates.add(index);
        }
        this.keyIndices.set(row.key, index);
      }
      viewport.set(index, row.key);
      this.observed.set(index, row.key ?? priorKey);
    }
    const signature = window.atEnd
      ? JSON.stringify([count, [...viewport].sort(([a], [b]) => a - b)]) : undefined;
    this.stable = signature !== undefined && signature === this.endSignature;
    this.endSignature = signature;
    this.endMatchesCount = count === 0 ? window.rows.length === 0 : count !== null && viewport.has(count);
    return this.report();
  }

  report(): VirtualCoverage {
    const observedIndices = [...this.observed.keys()].sort((a, b) => a - b);
    const first = observedIndices[0];
    const last = observedIndices.at(-1);
    const count = this.declaredCount;
    const gaps: VirtualCoverage['gaps'] = [];
    let next = 1;
    for (const index of observedIndices) {
      if (count !== null && index > count) break;
      if (index > next) gaps.push({ first: next, last: index - 1 });
      next = index + 1;
    }
    if (count !== null && next <= count) gaps.push({ first: next, last: count });

    const reachedEnd = this.endSignature !== undefined;
    const evidenceKey = (index: number) => {
      const key = this.observed.get(index);
      return key && key.length <= 256 && key.trim() === key ? key : String(index);
    };
    const evidence = {
      observedCount: observedIndices.length,
      ...(first === undefined ? {} : { firstKey: evidenceKey(first) }),
      ...(last === undefined ? {} : { lastKey: evidenceKey(last) }),
      reachedEnd,
      stable: this.stable,
    };
    const complete = count !== null && observedIndices.length === count && !gaps.length &&
      !this.duplicates.size && !this.unindexedRowsSeen && !this.inconsistentRowCount && reachedEnd && this.stable &&
      this.endMatchesCount;
    const coverage: Coverage = complete
      ? { ...evidence, state: 'complete', reachedEnd: true, stable: true }
      : { ...evidence, state: count !== null || gaps.length || this.duplicates.size ? 'partial' : 'unknown' };
    return {
      coverage, declaredCount: count, observedIndices, gaps,
      duplicateIndices: [...this.duplicates].sort((a, b) => a - b),
      unindexedRowsSeen: this.unindexedRowsSeen, inconsistentRowCount: this.inconsistentRowCount,
    };
  }
}

export function extractTableToCsv(
  rows: readonly (readonly (string | { raw: string })[])[],
  { mode }: { mode: 'literal' | 'spreadsheet_safe' },
): string {
  return rows.map(row => row.map(cell => {
    const raw = typeof cell === 'string' ? cell : cell.raw;
    // A negative amount, "-30,00" or "-1.234,56 €", is a number and not a formula.
    const formula = !/^-\d+(?:[.,]\d+)*(?:\s?(?:[€$£%]|EUR|USD|GBP))?$/.test(raw) && /^[\s\p{Cf}]*[\t\r\n=+\-@＝＋－＠]/u.test(raw);
    const text = mode === 'spreadsheet_safe' && formula ? `'${raw}` : raw;
    return /[",\r\n]/.test(text) || (text === '' && row.length === 1) ? `"${text.replace(/"/g, '""')}"` : text;
  }).join(',')).join('\r\n');
}
