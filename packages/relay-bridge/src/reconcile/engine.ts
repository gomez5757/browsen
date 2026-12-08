import { MoneyValueSchema } from '@browsen/core-protocol';
import type { Coverage, DocumentTarget, MoneyValue } from '@browsen/core-protocol';

export interface ReconcileRow {
  reference: { raw: string; type: 'id' | 'string'; value: string };
  amount: MoneyValue;
  row: number;
  selector: string;
}

interface SourceBinding {
  origin: string;
  tableSelector: string;
}

export interface ReconcileSource extends DocumentTarget {
  tableSelector: string;
  coverage: Coverage['state'];
  rows: readonly ReconcileRow[];
}

export interface RowEvidence extends DocumentTarget {
  row: number;
  selector: string;
}

interface Evidence {
  key: string;
  sourceA: RowEvidence[];
  sourceB: RowEvidence[];
}

interface ReviewedException {
  key: string;
  cellsA: string;
  cellsB: string;
}

/** JSON saved by the caller. Resolve each table afresh for a recurring run. */
export interface RecurringReconcileConfig {
  sourceA: SourceBinding;
  sourceB: SourceBinding;
  reviewedExceptions: readonly ReviewedException[];
}

function indexRows(rows: readonly ReconcileRow[]): Map<string, ReconcileRow[]> {
  const index = new Map<string, ReconcileRow[]>();
  for (const row of rows) {
    const key = row.reference.value;
    if (typeof key !== 'string' || !key || !Number.isSafeInteger(row.row) || row.row < 1 || !row.selector.trim()) {
      throw new Error('Invalid row reference or evidence');
    }
    MoneyValueSchema.parse(row.amount);
    const group = index.get(key);
    if (group) group.push(row);
    else index.set(key, [row]);
  }
  return index;
}

function evidence(source: ReconcileSource, rows: readonly ReconcileRow[]): RowEvidence[] {
  return rows.map(({ row, selector }) => ({
    origin: source.origin, document: { ...source.document }, row, selector,
  }));
}

function cellValues({ reference, amount }: ReconcileRow): string {
  return JSON.stringify([reference.raw, reference.value, amount.raw, amount.value, amount.currency, amount.scale]);
}

function bindingMatches(source: ReconcileSource, binding: SourceBinding): boolean {
  return source.origin === binding.origin && source.tableSelector === binding.tableSelector;
}

export function reconcile(sourceA: ReconcileSource, sourceB: ReconcileSource, config?: RecurringReconcileConfig) {
  if (config && (!bindingMatches(sourceA, config.sourceA) || !bindingMatches(sourceB, config.sourceB))) {
    throw new Error('Sources do not match the saved reconciliation');
  }
  const indexA = indexRows(sourceA.rows);
  const indexB = indexRows(sourceB.rows);
  const complete = sourceA.coverage === 'complete' && sourceB.coverage === 'complete';
  const matches: Evidence[] = [];
  const missingInA: Evidence[] = [];
  const missingInB: Evidence[] = [];
  const duplicatesA: Evidence[] = [];
  const duplicatesB: Evidence[] = [];
  const amountMismatches: (Evidence & { amountA: MoneyValue; amountB: MoneyValue;
    reviewed: boolean; exception: ReviewedException })[] = [];
  const evidenceLinks: Evidence[] = [];

  function unchanged(rows: readonly ReconcileRow[] | undefined, cells: string, source: ReconcileSource): boolean {
    return rows ? rows.length === 1 && cellValues(rows[0]!) === cells : source.coverage !== 'complete';
  }
  const reviewedExceptions = (config?.reviewedExceptions ?? []).filter(({ key, cellsA, cellsB }) =>
    unchanged(indexA.get(key), cellsA, sourceA) && unchanged(indexB.get(key), cellsB, sourceB));
  const reviewedKeys = new Set(reviewedExceptions.map(item => item.key));

  for (const key of new Set([...indexA.keys(), ...indexB.keys()])) {
    const rowsA = indexA.get(key) ?? [];
    const rowsB = indexB.get(key) ?? [];
    const link = { key, sourceA: evidence(sourceA, rowsA), sourceB: evidence(sourceB, rowsB) };
    evidenceLinks.push(link);
    if (rowsA.length > 1) duplicatesA.push(link);
    if (rowsB.length > 1) duplicatesB.push(link);
    if (rowsA.length === 0 && sourceA.coverage === 'complete') missingInA.push(link);
    if (rowsB.length === 0 && sourceB.coverage === 'complete') missingInB.push(link);
    if (rowsA.length !== 1 || rowsB.length !== 1) continue;
    const rowA = rowsA[0]!;
    const rowB = rowsB[0]!;
    const amountA = rowA.amount;
    const amountB = rowB.amount;
    if (amountA.currency === amountB.currency && BigInt(amountA.value) === BigInt(amountB.value)) {
      matches.push(link);
    } else {
      amountMismatches.push({
        ...link, amountA: { ...amountA }, amountB: { ...amountB }, reviewed: reviewedKeys.has(key),
        exception: { key, cellsA: cellValues(rowA), cellsB: cellValues(rowB) },
      });
    }
  }

  const differences = missingInA.length + missingInB.length + duplicatesA.length + duplicatesB.length + amountMismatches.length;
  const verdict = !complete ? 'incomplete_evidence' as const : differences ? 'differences' as const : 'all_match' as const;
  const nextConfig: RecurringReconcileConfig = {
    sourceA: { origin: sourceA.origin, tableSelector: sourceA.tableSelector },
    sourceB: { origin: sourceB.origin, tableSelector: sourceB.tableSelector },
    reviewedExceptions,
  };
  return { verdict, matches, missingInA, missingInB, duplicatesA, duplicatesB, amountMismatches, evidenceLinks, nextConfig };
}
