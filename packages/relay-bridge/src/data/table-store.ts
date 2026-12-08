import { randomBytes, randomUUID } from 'node:crypto';
import { extractTableToCsv } from './virtual-table.js';

type Row = Record<string, string>;

interface TableStoreOptions {
  ttlMs?: number;
  maxTables?: number;
  now?: () => number;
}

interface TableMetadata {
  tabId: number;
  origin: string;
  frameUrl: string;
  caption?: string | undefined;
}

interface TableCoverage {
  truncated?: boolean;
  virtualized?: boolean;
  totalRows?: number;
}

interface TableInput extends TableMetadata, TableCoverage {
  headers: string[];
  rows: string[][];
}

interface TableSummary extends TableCoverage {
  snapshotId: string;
  columns: string[];
  rowCount: number;
}

type TableDescription = TableSummary & TableMetadata;

interface TableFilter {
  field?: string;
  equals?: string | number;
  contains?: string;
  gt?: number;
  lt?: number;
}

interface TableQuery {
  snapshotId: string;
  matched: number;
  rows: Row[];
  cursor?: string;
}

interface TablePage {
  rows: Row[];
  cursor?: string;
  remaining: number;
}

interface Reconciliation {
  status: 'all_matched' | 'differences' | 'incomplete_evidence';
  incompleteEvidence?: true;
  matched: number;
  missingInRight: string[];
  missingInLeft: string[];
  differences: { key: string; field: string; left: string; right: string }[];
  duplicateKeys: string[];
  truncated: boolean;
}

interface Snapshot {
  description: TableDescription;
  rows: Row[];
  expiresAt: number;
}

interface Cursor {
  snapshotId: string;
  rows: Row[];
  offset: number;
}

const maxCursors = 100;
const maxCursorRows = 10_000;

function columnNames(headers: string[]): string[] {
  const trimmed = headers.map(header => header.trim());
  const reserved = new Set(trimmed);
  const used = new Set<string>();
  return trimmed.map((header, index) => {
    const base = header || `col${index + 1}`;
    let name = base;
    for (let suffix = 2; used.has(name) || (name !== header && reserved.has(name)); suffix++) {
      name = `${base}_${suffix}`;
    }
    used.add(name);
    return name;
  });
}

function parseNumber(raw: string): number | undefined {
  let value = raw.replace(/[\p{Sc}%]/gu, '').trim();
  if (/^[+-]?(?:\d+|\d{1,3}(?:\.\d{3})+),\d+$/.test(value)) {
    value = value.replace(/\./g, '').replace(',', '.');
  } else if (/^[+-]?\d{1,3}(?:\.\d{3})+$/.test(value)) {
    // Spanish tables: "1.234" is one thousand two hundred thirty-four.
    value = value.replace(/\./g, '');
  }
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function normalizeText(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function pageSize(limit: number): number {
  return Number.isNaN(limit) ? 50 : Math.min(500, Math.max(1, Math.trunc(limit)));
}

function indexRows(rows: Row[], fields: string[]) {
  const index = new Map<string, { key: string; row: Row; duplicate: boolean }>();
  for (const row of rows) {
    const parts = fields.map(field => row[field]!.trim());
    const key = parts.join(' | ');
    const normalized = JSON.stringify(parts.map(part => part.toLowerCase()));
    const entry = index.get(normalized);
    if (entry) entry.duplicate = true;
    else index.set(normalized, { key, row, duplicate: false });
  }
  return index;
}

function equalValues(left: string, right: string): boolean {
  const leftNumber = parseNumber(left);
  const rightNumber = parseNumber(right);
  return leftNumber !== undefined && rightNumber !== undefined
    ? leftNumber === rightNumber
    : left.trim() === right.trim();
}

export class TableStore {
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly cursors = new Map<string, Cursor>();
  private readonly ttlMs: number;
  private readonly maxTables: number;
  private readonly now: () => number;

  constructor(opts?: TableStoreOptions) {
    this.ttlMs = opts?.ttlMs ?? 15 * 60_000;
    this.maxTables = opts?.maxTables ?? 30;
    this.now = opts?.now ?? Date.now;
  }

  put(table: TableInput): TableSummary {
    const now = this.now();
    this.purgeExpired(now);
    const { headers, rows, tabId, origin, frameUrl, caption, truncated, virtualized, totalRows } = table;
    const columns = columnNames(headers);
    const snapshotId = `t_${BigInt(`0x${randomBytes(16).toString('hex')}`).toString(36)}`;
    const records = rows.map(row => Object.fromEntries(columns.map((column, index) => [column, row[index] ?? ''])));
    const summary: TableSummary = {
      snapshotId, columns, rowCount: records.length,
      ...(truncated === undefined ? {} : { truncated }),
      ...(virtualized === undefined ? {} : { virtualized }),
      ...(totalRows === undefined ? {} : { totalRows }),
    };
    const description = { ...summary, tabId, origin, frameUrl, caption };
    this.snapshots.set(snapshotId, { description, rows: records, expiresAt: now + this.ttlMs });
    for (const id of this.snapshots.keys()) {
      if (this.snapshots.size <= this.maxTables) break;
      this.removeSnapshot(id);
    }
    return { ...summary, columns: [...columns] };
  }

  query(snapshotId: string, filter: TableFilter, limit = 50): TableQuery {
    const now = this.now();
    const snapshot = this.getSnapshot(snapshotId, now);
    const { field, equals, contains, gt, lt } = filter;
    let matches = snapshot.rows;
    if (field !== undefined) {
      this.checkFields(snapshot, [field]);
      const needle = contains === undefined ? undefined : normalizeText(contains);
      matches = matches.filter(row => {
        const value = row[field]!;
        if (typeof equals === 'string' && value !== equals) return false;
        if (needle !== undefined && !normalizeText(value).includes(needle)) return false;
        if (typeof equals !== 'number' && gt === undefined && lt === undefined) return true;
        const number = parseNumber(value);
        return number !== undefined &&
          (typeof equals !== 'number' || number === equals) &&
          (gt === undefined || number > gt) && (lt === undefined || number < lt);
      });
    }
    const size = pageSize(limit);
    const rows = matches.slice(0, size).map(row => ({ ...row }));
    const result = { snapshotId, matched: matches.length, rows };
    if (matches.length <= size) return result;

    if (matches.length > maxCursorRows) throw new RangeError('Cursor row limit exceeded');
    const oldest = this.cursors.keys().next().value;
    if (this.cursors.size >= maxCursors && oldest !== undefined) this.cursors.delete(oldest);
    const cursor = randomUUID();
    this.cursors.set(cursor, { snapshotId, rows: matches, offset: size });
    return { ...result, cursor };
  }

  page(cursor: string, limit = 50): TablePage {
    this.purgeExpired(this.now());
    const entry = this.cursors.get(cursor);
    if (!entry) throw new Error('CURSOR_UNKNOWN');
    const end = Math.min(entry.offset + pageSize(limit), entry.rows.length);
    const rows = entry.rows.slice(entry.offset, end).map(row => ({ ...row }));
    const remaining = entry.rows.length - end;
    if (remaining === 0) {
      this.cursors.delete(cursor);
      return { rows, remaining };
    }
    entry.offset = end;
    return { rows, cursor, remaining };
  }

  toCsv(snapshotId: string): string {
    const { description: { columns }, rows } = this.getSnapshot(snapshotId);
    return extractTableToCsv([columns, ...rows.map(row => columns.map(column => row[column]!))],
      { mode: 'spreadsheet_safe' });
  }

  reconcile(leftId: string, rightId: string, keyFields: string[], compareFields: string[]): Reconciliation {
    return this.reconcilePreview(leftId, rightId, keyFields, compareFields);
  }

  reconcilePreview(leftId: string, rightId: string, keyFields: string[], compareFields: string[]): Reconciliation {
    const now = this.now();
    const left = this.getSnapshot(leftId, now);
    const right = this.getSnapshot(rightId, now);
    const fields = [...keyFields, ...compareFields];
    this.checkFields(left, fields);
    this.checkFields(right, fields);
    const leftIndex = indexRows(left.rows, keyFields);
    const rightIndex = indexRows(right.rows, keyFields);
    const partial = ({ description }: Snapshot) => description.truncated === true || description.virtualized === true ||
      (description.totalRows !== undefined && description.totalRows > description.rowCount);
    const leftPartial = partial(left);
    const rightPartial = partial(right);
    const result: Reconciliation = {
      status: 'all_matched', matched: 0, missingInRight: [], missingInLeft: [],
      differences: [], duplicateKeys: [], truncated: false,
    };
    function report<T>(list: T[], item: T): void {
      result.status = 'differences';
      if (list.length < 200) list.push(item);
      else result.truncated = true;
    }

    for (const [normalized, leftEntry] of leftIndex) {
      const rightEntry = rightIndex.get(normalized);
      const { key } = leftEntry;
      if (leftEntry.duplicate || rightEntry?.duplicate) report(result.duplicateKeys, key);
      if (!rightEntry) {
        if (!rightPartial) report(result.missingInRight, key);
        continue;
      }
      if (leftEntry.duplicate || rightEntry.duplicate) continue;

      let matched = true;
      for (const field of compareFields) {
        const leftValue = leftEntry.row[field]!;
        const rightValue = rightEntry.row[field]!;
        if (equalValues(leftValue, rightValue)) continue;
        matched = false;
        report(result.differences, { key, field, left: leftValue, right: rightValue });
      }
      if (matched) result.matched++;
    }
    for (const [normalized, rightEntry] of rightIndex) {
      if (leftIndex.has(normalized)) continue;
      if (!leftPartial) report(result.missingInLeft, rightEntry.key);
      if (rightEntry.duplicate) report(result.duplicateKeys, rightEntry.key);
    }
    if (leftPartial || rightPartial) {
      return { ...result, status: 'incomplete_evidence', incompleteEvidence: true };
    }
    return result;
  }

  describe(snapshotId: string): TableDescription {
    const { description } = this.getSnapshot(snapshotId);
    return { ...description, columns: [...description.columns] };
  }

  private getSnapshot(snapshotId: string, now = this.now()): Snapshot {
    this.purgeExpired(now);
    const snapshot = this.snapshots.get(snapshotId);
    if (!snapshot) throw new Error('SNAPSHOT_UNKNOWN');
    return snapshot;
  }

  private checkFields(snapshot: Snapshot, fields: string[]): void {
    if (fields.some(field => !snapshot.description.columns.includes(field))) throw new Error('FIELD_UNKNOWN');
  }

  private purgeExpired(now: number): void {
    for (const [id, snapshot] of this.snapshots) {
      if (snapshot.expiresAt <= now) this.removeSnapshot(id);
    }
  }

  private removeSnapshot(snapshotId: string): void {
    this.snapshots.delete(snapshotId);
    for (const [cursor, entry] of this.cursors) {
      if (entry.snapshotId === snapshotId) this.cursors.delete(cursor);
    }
  }
}
