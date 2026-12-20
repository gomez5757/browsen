import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractTableToCsv } from './virtual-table.js';
import { isSensitive, scrubCollectionText } from './scrub.js';
import type { ExtractedRow } from './extract.js';

type Row = ExtractedRow['values'];
const collectionTtl = 2 * 60 * 60_000;
// Fields that hold the row id: they stay in the daemon.
const idField = /^(?:_row|key|id|id_str|rest_id|uuid|.*_id)$/i;
export const collectionRowLimit = 20_000;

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
  equals?: string | number | undefined;
  contains?: string | undefined;
  gt?: number | undefined;
  lt?: number | undefined;
  after?: string | undefined;
  before?: string | undefined;
  rows?: number[];
  columns?: string[];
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
  collection?: { keys: Set<string>; raw: ExtractedRow[]; bytes: number };
}

interface Cursor {
  snapshotId: string;
  rows: Row[];
  offset: number;
  columns?: string[] | undefined;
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
    const parts = fields.map(field => String(row[field] ?? '').trim());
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
    const tables = [...this.snapshots].filter(([, snapshot]) => !snapshot.collection);
    if (tables.length > this.maxTables) this.removeSnapshot(tables[0]![0]);
    return { ...summary, columns: [...columns] };
  }

  requireCollectionCapacity(reserved = 0): void {
    this.purgeExpired(this.now());
    if ([...this.snapshots.values()].filter(snapshot => snapshot.collection).length + reserved >= 5) throw new Error('COLLECT_LIMIT');
  }

  createCollection(tabId: number, origin: string): string {
    this.requireCollectionCapacity();
    const snapshotId = 'c_' + randomBytes(10).toString('hex');
    this.snapshots.set(snapshotId, {
      description: { snapshotId, columns: ['_row'], rowCount: 0, tabId, origin, frameUrl: origin },
      rows: [], expiresAt: this.now() + collectionTtl, collection: { keys: new Set(), raw: [], bytes: 0 },
    });
    return snapshotId;
  }

  collectionOrigin(id: string): string {
    const snapshot = this.getSnapshot(id);
    if (!snapshot.collection) throw new Error('COLLECT_UNKNOWN');
    return snapshot.description.origin;
  }

  releaseCollection(id: string): boolean {
    if (!this.hasCollection(id)) return false;
    this.removeSnapshot(id);
    return true;
  }

  hasCollection(id: string): boolean {
    this.purgeExpired(this.now());
    return this.snapshots.get(id)?.collection !== undefined;
  }

  collectionRow(id: string, row: number): ExtractedRow | undefined {
    return this.getSnapshot(id).collection?.raw[row - 1];
  }

  selectCollection(id: string, filter: TableFilter) {
    const snapshot = this.getSnapshot(id);
    if (!snapshot.collection) throw new Error('COLLECT_UNKNOWN');
    return this.matching(snapshot, filter);
  }

  putRecipeReport(snapshotId: string, origin: string, rows: Row[]) {
    const columns = ['_row', 'item', 'status', 'error', 'attempts'];
    this.purgeExpired(this.now());
    const tables = [...this.snapshots].filter(([, snapshot]) => !snapshot.collection);
    if (!this.snapshots.has(snapshotId) && tables.length >= this.maxTables) this.removeSnapshot(tables[0]![0]);
    this.snapshots.set(snapshotId, {
      description: { snapshotId, columns, rowCount: rows.length, origin, frameUrl: origin, tabId: 0 },
      rows, expiresAt: this.now() + this.ttlMs,
    });
    return columns;
  }

  append(id: string, incoming: ExtractedRow[], count = collectionRowLimit): { added: number; limited: boolean } {
    const snapshot = this.getSnapshot(id);
    const collection = snapshot.collection;
    if (!collection) throw new Error('COLLECT_UNKNOWN');
    let added = 0;
    let limited = false;
    for (const row of incoming) {
      if (collection.keys.has(row.key)) continue;
      if (snapshot.rows.length >= collectionRowLimit) { limited = true; break; }
      if (snapshot.rows.length >= count) break;
      const bytes = Buffer.byteLength(JSON.stringify(row));
      if (bytes > 8192) { limited = true; continue; }
      const { key } = row;
      // Keys hide ids (numbers, paths). A DOM row without an id uses its own text as key: that is content, not an id.
      // A key without digits is a public slug (crates.io "serde"), and a key that is the whole value of a shown field
      // (crates.io name "base64") is already visible: hiding it inside the other fields only broke their links.
      const shown = Object.entries(row.values).some(([name, value]) => scrubCollectionText(String(value)) === key && !isSensitive(name) && !idField.test(name));
      const redactKey = (text: string) => key && /\d/.test(key) && !shown && !/\s/.test(key) && key !== text ? text.replaceAll(key, (match, offset: number) => {
        const neighbours = (text[offset - 1] ?? '') + (text[offset + key.length] ?? '');
        return key.length < 8 && /[\p{L}\p{N}]/u.test(neighbours) ? match : '[REDACTED]';
      }) : text;
      const view: Row = { _row: snapshot.rows.length + 1 };
      const columns = [...snapshot.description.columns];
      for (const [name, value] of Object.entries(row.values)) {
        if (isSensitive(name) || idField.test(name)) continue;
        const column = scrubCollectionText(redactKey(name));
        if (column !== name || column === '__proto__' || (!columns.includes(column) && columns.length >= 31)) continue;
        const text = String(value);
        const redacted = redactKey(text);
        view[column] = redacted !== text
          ? scrubCollectionText(redacted)
          : typeof value === 'string' || (typeof value === 'number' && !Number.isSafeInteger(value) && Math.abs(value) >= 1e15)
            ? scrubCollectionText(text) : value;
        if (!columns.includes(column)) columns.push(column);
      }
      const total = bytes + Buffer.byteLength(JSON.stringify(view));
      if (collection.bytes + total > 32_000_000) { limited = true; break; }
      collection.keys.add(row.key);
      collection.raw.push(row);
      collection.bytes += total;
      snapshot.description.columns = columns;
      snapshot.rows.push(view);
      added++;
    }
    snapshot.description.rowCount = snapshot.rows.length;
    return { added, limited };
  }

  private matching(snapshot: Snapshot, filter: TableFilter): Row[] {
    const { equals, contains, gt, lt, after, before } = filter;
    const field = filter.field ?? (after !== undefined || before !== undefined ? 'date' : undefined);
    let matches = snapshot.rows;
    if (filter.rows) {
      const selected = new Set(filter.rows);
      matches = matches.filter((row, index) => selected.has(Number(row._row ?? index + 1)));
    }
    if (field !== undefined) {
      this.checkFields(snapshot, [field]);
      const needle = contains === undefined ? undefined : normalizeText(contains);
      matches = matches.filter(row => {
        const value = String(row[field] ?? '');
        if (after !== undefined && !(Date.parse(value) > Date.parse(after))) return false;
        if (before !== undefined && !(Date.parse(value) < Date.parse(before))) return false;
        if (typeof equals === 'string' && value !== equals) return false;
        if (needle !== undefined && !normalizeText(value).includes(needle)) return false;
        if (typeof equals !== 'number' && gt === undefined && lt === undefined) return true;
        const number = parseNumber(value);
        return number !== undefined &&
          (typeof equals !== 'number' || number === equals) &&
          (gt === undefined || number > gt) && (lt === undefined || number < lt);
      });
    }
    return matches;
  }

  private project(rows: Row[], columns?: string[]): Row[] {
    return rows.map(row => columns ? Object.fromEntries(columns.map(column => [column, Object.hasOwn(row, column) ? row[column] ?? null : null])) : { ...row });
  }

  query(snapshotId: string, filter: TableFilter, limit = 50): TableQuery {
    const snapshot = this.getSnapshot(snapshotId);
    const matches = this.matching(snapshot, filter);
    if (filter.columns) this.checkFields(snapshot, filter.columns);
    const columns = filter.columns ?? (snapshot.collection ? [...snapshot.description.columns] : undefined);
    const size = pageSize(limit);
    const rows = this.project(matches.slice(0, size), columns);
    const result = { snapshotId, matched: matches.length, rows };
    if (matches.length <= size) return result;

    if (matches.length > (snapshot.collection ? collectionRowLimit : maxCursorRows)) throw new RangeError('Cursor row limit exceeded');
    const oldest = this.cursors.keys().next().value;
    if (this.cursors.size >= maxCursors && oldest !== undefined) this.cursors.delete(oldest);
    const cursor = randomUUID();
    this.cursors.set(cursor, { snapshotId, rows: snapshot.collection ? [...matches] : matches, offset: size, columns });
    return { ...result, cursor };
  }

  page(cursor: string, limit = 50, projection?: string[]): TablePage {
    this.purgeExpired(this.now());
    const entry = this.cursors.get(cursor);
    if (!entry) throw new Error('CURSOR_UNKNOWN');
    const snapshot = this.getSnapshot(entry.snapshotId);
    if (projection) this.checkFields(snapshot, projection);
    const end = Math.min(entry.offset + pageSize(limit), entry.rows.length);
    const rows = this.project(entry.rows.slice(entry.offset, end), projection ?? entry.columns);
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
    return extractTableToCsv([columns, ...rows.map(row => columns.map(column => String(row[column] ?? '')))],
      { mode: 'spreadsheet_safe' });
  }

  async export(id: string, format: 'jsonl' | 'csv', filter: TableFilter) {
    const snapshot = this.getSnapshot(id);
    const columns = filter.columns ?? snapshot.description.columns;
    this.checkFields(snapshot, columns);
    const rawOrigin = snapshot.description.origin;
    const origin = URL.canParse(rawOrigin) ? new URL(rawOrigin).origin : '';
    const rows = this.project(this.matching(snapshot, filter), columns);
    const clean = rows.map(row => Object.fromEntries(Object.entries(row)
      .map(([key, value]) => [scrubCollectionText(key),
        isSensitive(key) ? '[REDACTED]' : typeof value === 'string' ? scrubCollectionText(value) : value])));
    const data = format === 'jsonl'
      ? [JSON.stringify({ _meta: { untrusted: true, origin: scrubCollectionText(origin), columns: columns.map(scrubCollectionText) } }), ...clean.map(row => JSON.stringify(row))].join('\n') + '\n'
      : extractTableToCsv([columns.map(scrubCollectionText), ...clean.map(row => columns.map(column => String(row[scrubCollectionText(column)] ?? '')))], { mode: 'spreadsheet_safe' });
    const dir = resolve(process.env.BROWSEN_DATA_DIR || join(homedir(), 'Browsen', 'datos'));
    await mkdir(dir, { recursive: true });
    const host = origin && origin !== 'null' ? scrubCollectionText(new URL(origin).hostname) : 'page';
    const base = `${new Date(this.now()).toISOString().slice(0, 10)}-${host.replace(/[^\w.-]/g, '_')}-${id}`;
    let file = join(dir, `${base}.${format}`);
    try { await writeFile(file, data, { flag: 'wx' }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('EXPORT_FAILED');
      file = join(dir, `${base}-${randomUUID()}.${format}`);
      await writeFile(file, data, { flag: 'wx' });
    }
    return { file, rows: rows.length, bytes: Buffer.byteLength(data) };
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
        const leftValue = String(leftEntry.row[field] ?? '');
        const rightValue = String(rightEntry.row[field] ?? '');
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
    if (snapshot.collection) snapshot.expiresAt = now + collectionTtl;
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
