import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { extractTableToCsv } from './virtual-table.js';
import { secretColumns } from '../pii/patterns.js';
import { hideLabelled, isSensitive, scrubCollectionText } from './scrub.js';
import type { ExtractedRow } from './extract.js';
import { checkField } from './field-values.js';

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
  totals?: Record<string, string>;
  /** Rows that already were a total, and so are not in the totals. */
  totalRowsLeftOut?: number;
  /** The page has more rows than the ones added. */
  totalsPartial?: true;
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
  differences: { key: string; field: string; left: string; right: string; oppositeSign?: true }[];
  duplicateKeys: string[];
  /** Differences that are the same amount with the other sign, such as a charge in the bank against its invoice. */
  oppositeSign?: number;
  /** _row of the pairs that agree, and of those that only differ in the sign, ready for from.rows of a batch. */
  rows?: Record<'matched' | 'oppositeSign', { left: number[]; right: number[] }>;
  truncated: boolean;
}

interface Snapshot {
  description: TableDescription;
  rows: Row[];
  expiresAt: number;
  lastUsed: number;
  totalsCache?: Map<string, ReturnType<typeof moneyTotals>>;
  commaCache?: Map<string, Comma>;
  collection?: {
    keys: Set<string>;
    raw: ExtractedRow[];
    rawByKey: Map<string, ExtractedRow>;
    weakValues: Map<string, Set<string>>;
    columnCache: Map<string, { sensitive: boolean; clean: string }>;
    columnSet: Set<string>;
    bytes: number;
    unfinished?: Set<string>;
    lost?: boolean;
  };
}

/** The page has more rows than were read. */
const incomplete = ({ description, collection }: Snapshot) => !!collection?.unfinished?.size || collection?.lost === true || description.truncated === true || description.virtualized === true ||
  (description.totalRows !== undefined && description.totalRows > description.rowCount);

interface Cursor {
  snapshotId: string;
  rows: Row[];
  offset: number;
  columns?: string[] | undefined;
}

export const collectionByteLimit = 32_000_000;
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

// "REF100" is a reference, not a hundred of anything: before a number, only the code of a currency counts.
const currencies = Intl.supportedValuesOf('currency').join('|');
const currencyFirst = new RegExp(`^(?:${currencies})\\s*(?=[+-]?\\d)|(?<=\\d)\\s*[A-Z]{3}$`, 'g');
const unitOf = new RegExp(`[\\p{Sc}%]|^(?:${currencies})(?=\\s*[+-]?\\d)|(?<=\\d\\s*)[A-Z]{3}$`, 'u');

/** What the comma means in a column of amounts. "€1,234" beside "€2,500.50" is a thousand and something (tester, 2026-12-24). */
type Comma = 'groups' | 'decimal' | 'unknown';
function commaIn(cells: string[]): Comma {
  const groups = cells.some(cell => /\d,\d{3}\.\d|(?:,\d{3}){2}|^[^.,]*\d\.\d{1,2}(?!\d)[^.,]*$/.test(cell));
  const decimal = cells.some(cell => /\d\.\d{3},\d|(?:\.\d{3}){2}|\d,\d{1,2}(?!\d)/.test(cell));
  if (groups !== decimal) return groups ? 'groups' : 'decimal';
  const doubtful = cells.filter(cell => /^[^\d]*[1-9]\d{0,2},\d{3}(?!\d)/.test(cell));
  if (groups || !doubtful.length) return 'unknown';
  // English writes the sign first. After the number, three decimals in every row is a price per litre.
  return doubtful.every(cell => /^[+\-\u2212\s]*(?:\p{Sc}|[A-Z]{3})/u.test(cell)) ? 'groups'
    : doubtful.length === cells.filter(cell => /\d/.test(cell)).length ? 'decimal' : 'unknown';
}

export function parseNumber(raw: string, comma?: Comma): number | undefined {
  // Accountants write a negative amount in brackets.
  let value = raw
    .replace(/^\s*((?:\p{Sc}|[A-Z]{3})\s*)?\(\s*([^()+-]*\d[^()]*)\)\s*((?:\p{Sc}|[A-Z]{3})?)\s*$/u,
      (full, pre = '', inner: string, post = '') => pre && post ? full : `${pre}-${inner}${post}`)
    .replace(/\u2212/g, '-').replace(/[\p{Sc}%]/gu, '').trim().replace(currencyFirst, '').trim()
    .replace(/^([+-])\s+/, '$1');
  if (/^[+-]?\d{1,3}(?:\s\d{3})+(?:[.,]\d+)?$/.test(value)) value = value.replace(/\s/g, '');
  if (/^[+-]?[1-9]\d{0,2}(?:(?:,\d{3})+\.\d+|(?:,\d{3}){2,})$/.test(value)) value = value.replace(/,/g, '');
  // "1,234" is one thousand on an English page and one and a bit on a Spanish one. Only its currency tells.
  if (/^[+-]?[1-9]\d{0,2},\d{3}$/.test(value)) {
    const currency = unit(raw);
    if (comma === 'groups' || /^(?:USD|GBP|JPY)$/.test(currency ?? '')) value = value.replace(',', '');
    else if (currency !== 'EUR' || comma === 'unknown') return undefined;
  }
  if (/^[+-]?(?:\d+|\d{1,3}(?:\.\d{3})+),\d+$/.test(value)) {
    value = value.replace(/\./g, '').replace(',', '.');
  } else if (/^[+-]?[1-9]\d{0,2}(?:\.\d{3})+$/.test(value)) {
    // "€1.529" beside "€1.60": the point is the decimal one in that column.
    if (comma === 'groups' && /^[^.]*\.[^.]*$/.test(value)) return Number(value);
    // "€1.459" alone, with the sign first, may be either.
    if (comma !== 'decimal' && /^[^.]*\.[^.]*$/.test(value) && /^[+\-\s]*€/.test(raw.trim())) return undefined;
    // "$1.234" is a price with three decimals or a thousand and something written the Spanish way.
    if (/^[^.]*\.[^.]*$/.test(value) && /^(?:USD|GBP)$/.test(unit(raw) ?? '')) return undefined;
    // Spanish tables: "1.234" is one thousand two hundred thirty-four.
    value = value.replace(/\./g, '');
  }
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

const plainTotal = /^(?:sub-?|gran |grand )?(?:total(?:es|s|e)?|suma|sum|summe|gesamt)(?:\s*(?:general|a pagar|del? \S+|factura))?\s*:?$/i;
const startsAsTotal = /^(?:(?:gran|grand|importe|suma|monto|valor|precio|amount|order|invoice) )?(?:sub-?)?total(?:es|s|e)?\b|^(?:suma|sum|summe|gesamt\S*|base imponible)\b/i;
// "Total pedido" closes a table; "Total Clean, limpiador" is something on sale.
const closesAs = /total(?:es|s|e)?\W*(?:$|\d|(?:del?|la|el|of|the|a|con|sin|with|without|general|pagar|factura|pedido|compra|carrito|cuenta|recibo|importe|neto|bruto|iva|impuestos?|incl\S*|art[ií]culos?|productos?|unidades|mes|mensual|anual|a[ñn]o|order|invoice|amount|due|tax|vat|items?|net|gross|price|cost)(?!\p{L}))/iu;
const namesTotal = /(?:^|\P{L})(?:sub-?)?total(?:es|s|e)?(?!\p{L})/iu;

/** The first cell that says something: a row that closes a table says there that it is a total. */
function rowLabel(row: Row): string {
  const cell = Object.values(row).map(value => String(value ?? '').trim()).find(value => /\p{L}/u.test(value) && parseNumber(value) === undefined) ?? '';
  return cell.length <= 60 ? cell.toLowerCase() : '';
}

/**
 * The rows of a column that already add up others, told by their label and by their amount matching what came before.
 * undefined when that cannot be told: "Total" may also be a kind of refund (found by the tester on 2026-12-25).
 * In the values, undefined is an empty cell and NaN one that is not an amount.
 */
function closingRows(labels: string[], values: (number | undefined)[]): Set<number> | undefined {
  const same = (one: number, other: number) => Math.abs(one - other) < 0.005;
  const categories = new Set<string>();
  for (;;) {
    const closing = new Set<number>(), unmatched: number[] = [];
    let all = 0, group = 0, count = 0, last = -1;
    for (const [index, value] of values.entries()) {
      const label = labels[index]!, asCategory = categories.has(label), starts = startsAsTotal.test(label);
      if (value === undefined) continue;
      if (!asCategory && (starts ? count > 0 : count > 1 && namesTotal.test(label)) && (same(value, all) || same(value, group))) {
        closing.add(index);
        group = 0;
      } else if (starts && !asCategory && !label.startsWith('base imponible') && (count > 0 || index === values.length - 1 || closesAs.test(label) || !/^(?:sub-?)?total/.test(label))) {
        closing.add(index);
        unmatched.push(index);
      } else {
        all += value;
        group += value;
        count++;
        last = index;
      }
    }
    const repeated = unmatched.map(index => labels[index]!).find(label => !label.startsWith('sub') && labels.indexOf(label) !== labels.lastIndexOf(label));
    if (repeated !== undefined) { categories.add(repeated); continue; }
    // A filtered table keeps a total that matches nothing: only one that says so plainly, and closes, is left out.
    const clear = unmatched.every(index => same(values[index]!, all) || plainTotal.test(labels[index]!) && (index > last || labels[index]!.startsWith('sub')));
    // Amounts after the total, such as a tax or one more refund, make it unclear what it closed.
    const open = [...closing].some(index => !unmatched.includes(index) && !labels[index]!.startsWith('sub')) && Math.max(...closing) < last;
    return clear && !open ? closing : undefined;
  }
}

/** What every matched row adds up to, for the columns that hold nothing but amounts of one currency. */
function moneyTotals(all: Row[], columns: string[]): { totals: Record<string, string>; totalRowsLeftOut?: number } | undefined {
  if (all.length < 2) return;
  const totals: Record<string, string> = {}, labels = all.map(rowLabel), leftOut = new Set<number>();
  for (const column of columns) {
    const written = all.map(row => String(row[column] ?? '').trim()).map(cell => /^[—–-]$/.test(cell) ? '' : cell);
    const comma = commaIn(written.filter(Boolean));
    const currency = unit(written.find((cell, index) => cell && !startsAsTotal.test(labels[index]!)) ?? written.find(Boolean) ?? '');
    const values = written.map(cell => !cell ? undefined : (unit(cell) === currency ? parseNumber(cell, comma) : undefined) ?? NaN);
    // Many banks and invoice lists write the amount without its currency.
    if (currency === '%' || (!currency && !/^\W*(?:importes?|total(?:es)?|subtotal|precios?|cargos?|abonos?|base imponible|iva|gastos?|amounts?|prices?|charges?)\b/i.test(column))) continue;
    const closing = closingRows(labels, values);
    if (!closing) continue;
    const cells = written.filter((cell, index) => cell && !closing.has(index));
    if (cells.length < 2 || values.some((value, index) => Number.isNaN(value) && !closing.has(index))) continue;
    const places = Math.min(8, Math.max(2, ...cells.map(cell => /[.,](\d+)\D*$/.exec(cell)?.[1]?.length ?? 0).filter(length => length !== 3)));
    const sum = values.reduce<number>((total, value, index) => closing.has(index) ? total : total + (value ?? 0), 0);
    totals[column] = `${sum.toFixed(places)} ${currency ?? ''}`.trim();
    for (const index of closing) if (written[index]) leftOut.add(index);
  }
  return Object.keys(totals).length ? { totals, ...(leftOut.size && { totalRowsLeftOut: leftOut.size }) } : undefined;
}

/** Dates as pages write them: day first, as in Spain, ISO, or with an English month. Without a time zone they count as UTC, like the limits. */
export function parseDate(raw: string): number {
  const [, day, time] = /^(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2} de [a-z]+ de \d{4})(?:[ ,T]+(\d{1,2}:\d{2}(?::\d{2})?))?$/i.exec(raw.trim()) ?? [];
  const checked = day ? checkField('date', day) : undefined;
  return checked && 'value' in checked ? Date.parse(`${checked.value}${time ? `T${time.padStart(time.length + (time.indexOf(':') === 1 ? 1 : 0), '0')}Z` : ''}`) : englishOrIso(raw.trim());
}
const englishMonth = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const englishDate = new RegExp(`^(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,? )?(?:\\d{1,2}[ -])?${englishMonth}\\.?[ -](?:\\d{1,2},? +)?(?:[\\d:]+ (?:[A-Z]{3,4} )?)?\\d{4}\\b`, 'i');
function englishOrIso(raw: string): number {
  if (/^\d{4}-\d{2}$/.test(raw)) return Date.parse(raw);
  const [, year, month, day, hour, rest = '', zone = 'Z'] =
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:(?:,? +|T)(\d{1,2})(:\d{2}(?::\d{2}(?:\.\d+)?)?) ?(Z|UTC|GMT|[+-]\d{2}:?\d{2})?)?$/i.exec(raw) ?? [];
  if (year) {
    const date = [year, month!.padStart(2, '0'), day!.padStart(2, '0')].join('-');
    return Date.parse(hour ? `${date}T${hour.padStart(2, '0')}${rest}${/^[A-Z]/i.test(zone) ? 'Z' : zone}` : date);
  }
  // The month must be a whole word beside its day or year: "Marta Garcia 2026" is a name.
  if (!englishDate.test(raw) && !/^\d{4}\/\d{1,2}\/\d{1,2}\b/.test(raw)) return NaN;
  return Date.parse(/\b(?:UTC|GMT|Z|[ECMP][SD]T)\b|:\d{2}(?:\.\d+)?(?: ?[AP]M)? ?[+-]\d{2}:?\d{2}\b|\dZ$/i.test(raw) ? raw : `${raw} UTC`);
}

function normalizeText(value: string): string {
  return value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function pageSize(limit: number): number {
  return Number.isNaN(limit) ? 50 : Math.min(500, Math.max(1, Math.trunc(limit)));
}

type RowIndex = Map<string, { key: string; row: Row; duplicate: boolean }>;
function indexRows(rows: Row[], fields: string[]): RowIndex {
  const index: RowIndex = new Map();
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

/** Rows whose text holds a key of the other table, such as "Recibo F-2026-106 Luz". A row with two keys, or a key in two rows, counts as repeated. */
function indexInside(rows: Row[], field: string, keys: RowIndex): RowIndex {
  const index: RowIndex = new Map();
  // Only the keys whose last word is in the text are looked at: comparing every key with every row froze the daemon on long tables.
  const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const known = new Map<string, { normalized: string; key: string; text: string }[]>();
  for (const [normalized, { key }] of keys) {
    const text = key.toLowerCase(), last = words(text).at(-1);
    if (last) known.set(last, [...known.get(last) ?? [], { normalized, key, text }]);
  }
  // "F-1" is not in "F-10" nor in "F-1-2".
  const holds = (text: string, key: string) => {
    for (let at = text.indexOf(key); at >= 0; at = text.indexOf(key, at + 1)) {
      if (!/[\p{L}\p{N}][-/.]?$/u.test(text.slice(Math.max(0, at - 4), at)) && !/^[-/.]?[\p{L}\p{N}]/u.test(text.slice(at + key.length, at + key.length + 4))) return true;
    }
    return false;
  };
  for (const row of rows) {
    const cell = String(row[field] ?? '').trim(), text = cell.toLowerCase();
    const found = [...new Set(words(text))].flatMap(word => known.get(word) ?? []).filter(({ text: key }) => holds(text, key));
    for (const { normalized, key } of found.length ? found : [{ normalized: JSON.stringify([text]), key: cell }]) {
      const entry = index.get(normalized);
      if (entry) entry.duplicate = true;
      else index.set(normalized, { key, row, duplicate: found.length > 1 });
    }
  }
  return index;
}

const signs: Record<string, string> = { '€': 'EUR', $: 'USD', '£': 'GBP', '¥': 'JPY' };
function unit(raw: string): string | undefined {
  const found = unitOf.exec(raw.trim())?.[0];
  return found && (signs[found] ?? found);
}

const asNumber = (cell: unknown, text: string, comma?: Comma) => typeof cell === 'number' ? cell : parseNumber(text, comma);

function equalValues(leftCell: unknown, rightCell: unknown, commas: [Comma?, Comma?] = []): boolean {
  const left = String(leftCell ?? ''), right = String(rightCell ?? '');
  const leftUnit = unit(left), rightUnit = unit(right);
  if (leftUnit && rightUnit && leftUnit !== rightUnit) return false;
  const leftNumber = asNumber(leftCell, left, commas[0]);
  const rightNumber = asNumber(rightCell, right, commas[1]);
  // Account and tracking numbers do not fit in a number: equal once rounded is not equal.
  const digits = (text: string) => text.replace(/\D/g, '');
  return leftNumber !== undefined && rightNumber !== undefined
    ? leftNumber === rightNumber && (Math.abs(leftNumber) <= Number.MAX_SAFE_INTEGER || digits(left) === digits(right))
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
    const secret = new Set(secretColumns(headers));
    const records = rows.map(hideLabelled).map(row => Object.fromEntries(columns.map((column, index) => [column, row[index] && secret.has(index) ? '[REDACTED]' : row[index] ?? ''])));
    const summary: TableSummary = {
      snapshotId, columns, rowCount: records.length,
      ...(truncated === undefined ? {} : { truncated }),
      ...(virtualized === undefined ? {} : { virtualized }),
      ...(totalRows === undefined ? {} : { totalRows }),
    };
    const description = { ...summary, tabId, origin, frameUrl, caption };
    this.evictIfFull();
    this.snapshots.set(snapshotId, { description, rows: records, expiresAt: now + this.ttlMs, lastUsed: now });
    return { ...summary, columns: [...columns] };
  }

  private evictIfFull(keepId?: string): void {
    let count = 0, victim: string | undefined, victimUsed = Infinity;
    for (const [id, snapshot] of this.snapshots) {
      if (snapshot.collection || id === keepId) continue;
      count++;
      if (snapshot.lastUsed < victimUsed) { victim = id; victimUsed = snapshot.lastUsed; }
    }
    if (count >= this.maxTables && victim !== undefined) this.removeSnapshot(victim);
  }

  requireCollectionCapacity(reserved = 0): void {
    this.purgeExpired(this.now());
    if ([...this.snapshots.values()].filter(snapshot => snapshot.collection).length + reserved >= 5) throw new Error('COLLECT_LIMIT');
  }

  createCollection(tabId: number, origin: string): string {
    this.requireCollectionCapacity();
    const snapshotId = 'c_' + randomBytes(10).toString('hex');
    const ts = this.now();
    this.snapshots.set(snapshotId, {
      description: { snapshotId, columns: ['_row'], rowCount: 0, tabId, origin, frameUrl: origin },
      rows: [], expiresAt: ts + collectionTtl, lastUsed: ts,
      collection: {
        keys: new Set(), raw: [], rawByKey: new Map(), weakValues: new Map(),
        columnCache: new Map(), columnSet: new Set(['_row']), bytes: 0,
      },
    });
    return snapshotId;
  }

  /** A collection still running, stopped or failed may lack rows the list has. */
  setUnfinished(id: string, unfinished: boolean, list = ''): void {
    const collection = this.snapshots.get(id)?.collection;
    // A row too long to keep is still missing after collecting again into the same table.
    // Each list collected into the same table has to end by itself: another one that ends says nothing of the first.
    if (collection && unfinished) (collection.unfinished ??= new Set()).add(list);
    else collection?.unfinished?.delete(list);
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

  selectCollection(id: string, filter: TableFilter, skipped?: { unparsed: number }) {
    const snapshot = this.getSnapshot(id);
    if (!snapshot.collection) throw new Error('COLLECT_UNKNOWN');
    return this.matching(snapshot, filter, skipped);
  }

  hasBatchSource(id: string): boolean {
    this.purgeExpired(this.now());
    const snapshot = this.snapshots.get(id);
    return snapshot !== undefined && (snapshot.collection !== undefined || id.startsWith('t_'));
  }

  batchSourceOrigin(id: string): string {
    const snapshot = this.getSnapshot(id);
    if (!snapshot.collection && !id.startsWith('t_')) throw new Error('COLLECT_UNKNOWN');
    return snapshot.description.origin;
  }

  batchSourceRow(id: string, row: number): ExtractedRow | undefined {
    const snapshot = this.getSnapshot(id);
    if (snapshot.collection) return snapshot.collection.raw[row - 1];
    if (!id.startsWith('t_')) return undefined;
    const values = snapshot.rows[row - 1];
    return values ? { key: String(row), values } : undefined;
  }

  selectBatchSource(id: string, filter: TableFilter, skipped?: { unparsed: number }): Row[] {
    const snapshot = this.getSnapshot(id);
    if (snapshot.collection) return this.matching(snapshot, filter, skipped);
    if (!id.startsWith('t_')) throw new Error('COLLECT_UNKNOWN');
    return this.matching(snapshot, filter, skipped)
      .map(row => Object.hasOwn(row, '_row') ? row : { _row: snapshot.rows.indexOf(row) + 1, ...row });
  }

  putRecipeReport(snapshotId: string, origin: string, rows: Row[]) {
    const columns = ['_row', 'item', 'status', 'error', 'attempts'];
    const ts = this.now();
    this.purgeExpired(ts);
    this.evictIfFull(snapshotId);
    this.snapshots.set(snapshotId, {
      description: { snapshotId, columns, rowCount: rows.length, origin, frameUrl: origin, tabId: 0 },
      rows, expiresAt: ts + this.ttlMs, lastUsed: ts,
    });
    return columns;
  }

  append(id: string, incoming: ExtractedRow[], count = collectionRowLimit): { added: number; limited: boolean; tooLong: number } {
    const snapshot = this.getSnapshot(id);
    const collection = snapshot.collection;
    if (!collection) throw new Error('COLLECT_UNKNOWN');
    let added = 0;
    let limited = false, tooLong = 0;
    for (const row of incoming) {
      let weakSeen: Set<string> | undefined;
      let weakSerialized: string | undefined;
      if (collection.keys.has(row.key)) {
        if (!row.weak) continue;
        weakSerialized = JSON.stringify(row.values);
        weakSeen = collection.weakValues.get(row.key);
        if (!weakSeen) {
          weakSeen = new Set();
          const first = collection.rawByKey.get(row.key);
          if (first) weakSeen.add(JSON.stringify(first.values));
          collection.weakValues.set(row.key, weakSeen);
        }
        if (weakSeen.has(weakSerialized)) continue;
        row.key += `#${createHash('sha256').update(weakSerialized).digest('hex').slice(0, 16)}`;
        if (collection.keys.has(row.key)) continue;
      }
      if (snapshot.rows.length >= collectionRowLimit) { limited = true; break; }
      if (snapshot.rows.length >= count) break;
      const bytes = Buffer.byteLength(JSON.stringify(row));
      if (bytes > 8192) { collection.keys.add(row.key); collection.lost = true; tooLong++; continue; }
      const { key } = row;
      // Found by the tester on 2026-12-24: the "Id" column of a table on the page vanished without a word. The user sees that one.
      const hiddenId = (name: string) => idField.test(name) && (!row.onScreen || name === '_row');
      // Keys hide ids (numbers, paths). A DOM row without an id uses its own text as key: that is content, not an id.
      // A key without digits is a public slug (crates.io "serde"), and a key that is the whole value of a shown field
      // (crates.io name "base64") is already visible: hiding it inside the other fields only broke their links.
      // Found by the round 4 reviewer on 2026-12-23: a short number such as 12 is also part of prices and dates, and hiding it there broke them.
      // Found by the tester on 2026-12-24: ids 1, 2, 3 emptied the text of 199 rows out of 200. So short a number identifies nobody.
      const keyMayRedact = Boolean(key && /\d/.test(key) && !/^\d{1,4}$/.test(key) && !/\s/.test(key));
      const entries = Object.entries(row.values);
      let shown = false;
      const scrubbedValues = new Map<string, string>();
      if (keyMayRedact) {
        for (const [name, value] of entries) {
          let cached = collection.columnCache.get(name);
          if (!cached) {
            const sensitive = isSensitive(name);
            cached = { sensitive, clean: sensitive ? '' : scrubCollectionText(name) };
            collection.columnCache.set(name, cached);
          }
          if (cached.sensitive || hiddenId(name)) continue;
          const text = String(value);
          const scrubbed = scrubCollectionText(text);
          scrubbedValues.set(name, scrubbed);
          if (scrubbed === key) { shown = true; break; }
        }
      }
      const redactKey = (text: string) => keyMayRedact && !shown && key !== text && text.includes(key) ? text.replaceAll(key, (match, offset: number) => {
        const before = text.slice(0, offset), after = text.slice(offset + key.length);
        return key.length < 8 && (/[\p{L}\p{N}]$|\d[.,:/-]$|\p{Sc}\s?$/u.test(before) || /^(?:[\p{L}\p{N}]|[.,:/-]\d|\s?[\p{Sc}%])/u.test(after)) ? match : '[REDACTED]';
      }) : text;
      const view: Row = { _row: snapshot.rows.length + 1 };
      const addedColumns: string[] = [];
      let columnCount = collection.columnSet.size;
      for (const [name, value] of entries) {
        let cached = collection.columnCache.get(name);
        if (!cached) {
          const sensitive = isSensitive(name);
          cached = { sensitive, clean: sensitive ? '' : scrubCollectionText(name) };
          collection.columnCache.set(name, cached);
        }
        if (cached.sensitive || hiddenId(name)) continue;
        const column = keyMayRedact && !shown && name.includes(key) ? scrubCollectionText(redactKey(name)) : cached.clean;
        const isNewColumn = !collection.columnSet.has(column) && !addedColumns.includes(column);
        if (column !== name || column === '__proto__' || (isNewColumn && columnCount >= 31)) continue;
        const text = String(value);
        const redacted = redactKey(text);
        if (redacted !== text) {
          view[column] = scrubCollectionText(redacted);
        } else if (typeof value === 'string' || (typeof value === 'number' && !Number.isSafeInteger(value) && Math.abs(value) >= 1e15)) {
          view[column] = scrubbedValues.get(name) ?? scrubCollectionText(text);
        } else {
          view[column] = value;
        }
        if (isNewColumn) {
          addedColumns.push(column);
          columnCount++;
        }
      }
      const total = bytes + Buffer.byteLength(JSON.stringify(view));
      if (collection.bytes + total > collectionByteLimit) { limited = true; break; }
      collection.keys.add(row.key);
      collection.rawByKey.set(row.key, row);
      if (weakSeen && weakSerialized !== undefined) weakSeen.add(weakSerialized);
      collection.raw.push(row);
      collection.bytes += total;
      if (addedColumns.length) {
        for (const col of addedColumns) {
          collection.columnSet.add(col);
          snapshot.description.columns.push(col);
        }
      }
      snapshot.rows.push(view);
      added++;
    }
    if (added > 0) {
      snapshot.totalsCache?.clear();
      snapshot.commaCache?.clear();
    }
    snapshot.description.rowCount = snapshot.rows.length;
    return { added, limited, tooLong };
  }

  private matching(snapshot: Snapshot, filter: TableFilter, skipped = { unparsed: 0 }): Row[] {
    const { equals, contains, gt, lt, after, before } = filter;
    const field = filter.field ?? (after !== undefined || before !== undefined ? 'date' : undefined);
    if (filter.field === undefined && field !== undefined && !snapshot.description.columns.includes(field)) throw new Error('FIELD_REQUIRED');
    if (field === undefined && [equals, contains, gt, lt].some(limit => limit !== undefined)) throw new Error('FIELD_REQUIRED');
    // "This author since that day": the limits of value read the field, and the dates read the date column.
    // It is called "date" in what was read from the screen, and "Fecha" or anything else in a table: the only column that holds dates.
    const holdsDates = (column: string) => {
      const cells = snapshot.rows.slice(0, 50).map(row => String(row[column] ?? '').trim()).filter(Boolean);
      return cells.filter(cell => !Number.isNaN(parseDate(cell))).length > cells.length / 2;
    };
    let dated = field;
    if ((after !== undefined || before !== undefined) && [equals, contains, gt, lt].some(limit => limit !== undefined) && !holdsDates(field!)) {
      const columns = snapshot.description.columns.filter(holdsDates);
      if (columns.includes('date')) dated = 'date';
      else if (columns.length === 1) dated = columns[0];
    }
    let matches = snapshot.rows;
    if (filter.rows) {
      const selected = new Set(filter.rows);
      matches = matches.filter((row, index) => selected.has(Number(row._row ?? index + 1)));
    }
    if (field !== undefined) {
      this.checkFields(snapshot, [field]);
      const needle = contains === undefined ? undefined : normalizeText(contains);
      const comma = gt !== undefined || lt !== undefined || typeof equals === 'number' ? this.columnComma(snapshot, field) : undefined;
      matches = matches.filter(row => {
        const cell = row[field];
        const value = String(cell ?? '');
        if (after !== undefined || before !== undefined) {
          const when = String(row[dated!] ?? '');
          const date = parseDate(when);
          if (Number.isNaN(date) && when.trim()) skipped.unparsed++;
          // A bound without a time covers that whole day: "from the 1st to the 30th" counts both.
          const day = (bound: string) => bound.length === 10;
          if (after !== undefined && !(day(after) ? date >= Date.parse(after) : date > Date.parse(after))) return false;
          if (before !== undefined && !(date < Date.parse(before) + (day(before) ? 86_400_000 : 0))) return false;
        }
        if (typeof equals === 'string' && value !== equals) return false;
        if (needle !== undefined && !normalizeText(value).includes(needle)) return false;
        if (typeof equals !== 'number' && gt === undefined && lt === undefined) return true;
        const number = typeof cell === 'number' ? cell : parseNumber(value, comma);
        // A number this long arrives rounded: a cell that only matches once rounded is a doubt, not an answer.
        if ((number === undefined && value.trim()) || (number === equals && !equalValues(equals, cell))) skipped.unparsed++;
        return number !== undefined &&
          (typeof equals !== 'number' || equalValues(equals, cell)) &&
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
    const skipped = { unparsed: 0 };
    const matches = this.matching(snapshot, filter, skipped);
    if (filter.columns) this.checkFields(snapshot, filter.columns);
    const columns = filter.columns ?? (snapshot.collection ? [...snapshot.description.columns] : undefined);
    const size = pageSize(limit);
    const rows = this.project(matches.slice(0, size), columns);
    const { equals, field } = filter;
    const alike = !matches.length && typeof equals === 'string' && field ? snapshot.rows.filter(row => String(row[field] ?? '') !== equals && normalizeText(String(row[field] ?? '')) === normalizeText(equals)).length : 0;
    const totalsColumns = columns ?? snapshot.description.columns;
    const isUnfiltered = !filter.rows && filter.field === undefined && filter.after === undefined && filter.before === undefined;
    let totals: ReturnType<typeof moneyTotals>;
    if (isUnfiltered) {
      snapshot.totalsCache ??= new Map();
      const cacheKey = totalsColumns.join('\0');
      if (snapshot.totalsCache.has(cacheKey)) {
        totals = snapshot.totalsCache.get(cacheKey);
      } else {
        totals = moneyTotals(matches, totalsColumns);
        snapshot.totalsCache.set(cacheKey, totals);
      }
    } else {
      totals = moneyTotals(matches, totalsColumns);
    }
    // Rows whose value is not a number or date the filter understands are left out: say how many.
    const result = { snapshotId, matched: matches.length, rows, ...(totals && { ...totals, ...(incomplete(snapshot) && { totalsPartial: true as const }) }), ...(skipped.unparsed && { unparsed: skipped.unparsed }),
      ...(alike && { hint: `equals is exact: ${alike} rows differ only in capitals or accents. Use contains.` }) };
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

  async export(id: string, format: 'jsonl' | 'csv', filter: TableFilter, limit?: number) {
    const snapshot = this.getSnapshot(id);
    const columns = filter.columns ?? snapshot.description.columns;
    this.checkFields(snapshot, columns);
    const rawOrigin = snapshot.description.origin;
    const origin = URL.canParse(rawOrigin) ? new URL(rawOrigin).origin : '';
    const skipped = { unparsed: 0 };
    const rows = this.project(this.matching(snapshot, filter, skipped).slice(0, limit), columns);
    // Two hidden names are still two columns.
    const names = columnNames(columns.map(scrubCollectionText));
    const clean = rows.map(row => Object.fromEntries(columns.filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]] as const)
      .map(([key, value]) => [names[columns.indexOf(key)]!,
        isSensitive(key) ? '[REDACTED]' : typeof value === 'string' ? scrubCollectionText(value) : value])));
    const data = format === 'jsonl'
      ? [JSON.stringify({ _meta: { untrusted: true, origin: scrubCollectionText(origin), columns: names } }), ...clean.map(row => JSON.stringify(row))].join('\n') + '\n'
      : extractTableToCsv([names, ...clean.map(row => names.map(name => String(row[name] ?? '')))], { mode: 'spreadsheet_safe' });
    const dir = resolve(process.env.BROWSEN_DATA_DIR || join(homedir(), 'Browsen', 'datos'));
    await mkdir(dir, { recursive: true });
    const host = origin && origin !== 'null' ? scrubCollectionText(new URL(origin).hostname) : 'page';
    const base = `${new Date(this.now()).toISOString().slice(0, 10)}-${host.replace(/[^\w.-]/g, '_')}-${id}`;
    let file = join(dir, `${base}.${format}`);
    try { await writeFile(file, data, { flag: 'wx', mode: 0o600 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw new Error('EXPORT_FAILED');
      file = join(dir, `${base}-${randomUUID()}.${format}`);
      await writeFile(file, data, { flag: 'wx', mode: 0o600 });
    }
    return { file, rows: rows.length, bytes: Buffer.byteLength(data), ...(skipped.unparsed && { unparsed: skipped.unparsed }) };
  }

  reconcile(leftId: string, rightId: string, keyFields: string[], compareFields: string[]): Reconciliation {
    return this.reconcilePreview(leftId, rightId, keyFields, compareFields);
  }

  reconcilePreview(leftId: string, rightId: string, keyFields: string[], compareFields: string[]): Reconciliation {
    const now = this.now();
    const left = this.getSnapshot(leftId, now);
    const right = this.getSnapshot(rightId, now);
    // Found by the tester on 2026-12-24: a bank and an invoice list never name their columns alike. "Número=Concepto" pairs them; "Número~Concepto" looks inside the text.
    const pair = (field: string, inside = false) => {
      const [, from = field, sign, to = field] = [left, right].every(({ description }) => description.columns.includes(field)) ? [] : /^(.+?)\s*([=~])\s*(.+)$/.exec(field) ?? [];
      return sign === '~' && !inside ? { field, from: field, to: field } : { field, from, to, inside: sign === '~' };
    };
    const keys = keyFields.map(field => pair(field, keyFields.length === 1)), compared = compareFields.map(field => pair(field)).map(field => ({ ...field,
      commas: [this.columnComma(left, field.from), this.columnComma(right, field.to)] as [Comma, Comma] }));
    this.checkFields(left, [...keys, ...compared].map(({ from }) => from));
    this.checkFields(right, [...keys, ...compared].map(({ to }) => to));
    const leftIndex = indexRows(left.rows, keys.map(({ from }) => from));
    const rightIndex = keys[0]?.inside ? indexInside(right.rows, keys[0].to, leftIndex) : indexRows(right.rows, keys.map(({ to }) => to));
    const leftPartial = incomplete(left);
    const rightPartial = incomplete(right);
    const result: Reconciliation = {
      status: 'all_matched', matched: 0, missingInRight: [], missingInLeft: [],
      differences: [], duplicateKeys: [], truncated: false,
    };
    let hidden = false;
    const rows: NonNullable<Reconciliation['rows']> = { matched: { left: [], right: [] }, oppositeSign: { left: [], right: [] } };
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

      // Two hidden values look the same without being the same.
      const isHidden = (value: string) => value.includes('[REDACTED]');
      let matched = !isHidden(key);
      if (!matched) hidden = true;
      let sameButSign = matched;
      for (const { field, from, to, commas } of compared) {
        const leftValue = String(leftEntry.row[from] ?? '');
        const rightValue = String(rightEntry.row[to] ?? '');
        if (isHidden(leftValue) || isHidden(rightValue)) { hidden = true; matched = sameButSign = false; continue; }
        if (equalValues(leftEntry.row[from], rightEntry.row[to], commas)) continue;
        matched = false;
        const [one, other] = [asNumber(leftEntry.row[from], leftValue, commas[0]), asNumber(rightEntry.row[to], rightValue, commas[1])];
        const opposite = !!one && other === -one;
        if (opposite) result.oppositeSign = (result.oppositeSign ?? 0) + 1;
        else sameButSign = false;
        report(result.differences, { key, field, left: leftValue, right: rightValue, ...(opposite && { oppositeSign: true as const }) });
      }
      if (matched) result.matched++;
      const [leftRow, rightRow] = [leftEntry.row._row, rightEntry.row._row];
      if (sameButSign && typeof leftRow === 'number' && typeof rightRow === 'number') {
        const pairs = rows[matched ? 'matched' : 'oppositeSign'];
        if (pairs.left.length < 500) { pairs.left.push(leftRow); pairs.right.push(rightRow); } else result.truncated = true;
      }
    }
    for (const [normalized, rightEntry] of rightIndex) {
      if (leftIndex.has(normalized)) continue;
      if (!leftPartial) report(result.missingInLeft, rightEntry.key);
      if (rightEntry.duplicate) report(result.duplicateKeys, rightEntry.key);
    }
    if (rows.matched.left.length || rows.oppositeSign.left.length) result.rows = rows;
    if (leftPartial || rightPartial || hidden) {
      return { ...result, status: 'incomplete_evidence', incompleteEvidence: true };
    }
    return result;
  }

  describe(snapshotId: string): TableDescription {
    const { description } = this.getSnapshot(snapshotId);
    return { ...description, columns: [...description.columns] };
  }

  private columnComma(snapshot: Snapshot, field: string): Comma {
    snapshot.commaCache ??= new Map();
    const cached = snapshot.commaCache.get(field);
    if (cached !== undefined) return cached;
    const computed = commaIn(snapshot.rows.map(row => String(row[field] ?? '')));
    snapshot.commaCache.set(field, computed);
    return computed;
  }

  private getSnapshot(snapshotId: string, now = this.now()): Snapshot {
    this.purgeExpired(now);
    const snapshot = this.snapshots.get(snapshotId);
    if (!snapshot) throw new Error('SNAPSHOT_UNKNOWN');
    snapshot.lastUsed = now;
    if (snapshot.collection) snapshot.expiresAt = now + collectionTtl;
    this.snapshots.delete(snapshotId);
    this.snapshots.set(snapshotId, snapshot);
    return snapshot;
  }

  private checkFields(snapshot: Snapshot, fields: string[]): void {
    const { columns } = snapshot.description, missing = fields.find(field => !columns.includes(field));
    // Found by the tester on 2026-12-24: asking for "importe" did not say that the column is "Importe".
    if (missing !== undefined) throw new Error(`FIELD_UNKNOWN: ${JSON.stringify(missing)}. Columns: ${columns.join(', ')}`.slice(0, 300));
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
