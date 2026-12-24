import { isSensitive } from './scrub.js';

type Scalar = string | number | boolean | null;
export interface ExtractedRow { key: string; values: Record<string, Scalar>; weak?: boolean; onScreen?: boolean }
export interface Items { path?: string | undefined; key?: string | undefined; fields?: Record<string, string | string[]> | undefined }
type ObjectRow = Record<string, unknown>;
const object = (value: unknown): value is ObjectRow => !!value && typeof value === 'object' && !Array.isArray(value);
const scalar = (value: unknown): value is Scalar => value === null || ['string', 'number', 'boolean'].includes(typeof value);
const identity = /^(?:id|id_str|rest_id|uuid|[\w]+_id)$/i;

export function validateItems(items: Items): void {
  const paths = [items.path, items.key, ...Object.values(items.fields ?? {}).flat()].filter(path => path !== undefined);
  if (paths.some(path => !/^(?:[\w-]+|\*\*?)(?:\.(?:[\w-]+|\*\*?))*$/.test(path) || path.split('.').length > 32)) {
    throw new Error('INVALID_ITEMS_PATH');
  }
  if ([...paths, ...Object.keys(items.fields ?? {})].some(isSensitive)) throw new Error('FIELD_SENSITIVE');
}

function children(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  return object(value) ? Object.entries(value).filter(([key]) => !isSensitive(key)).map(([, child]) => child) : [];
}

function* pathValues(root: unknown, path: string): Generator<unknown> {
  const parts = path.split('.');
  const visited = new WeakMap<object, Set<number>>();
  function* walk(value: unknown, index: number, depth: number): Generator<unknown> {
    if (depth > 64) return;
    if (value && typeof value === 'object') {
      const positions = visited.get(value) ?? new Set<number>();
      if (positions.has(index)) return;
      positions.add(index);
      visited.set(value, positions);
    }
    const part = parts[index];
    if (part === undefined) { yield value; return; }
    if (part === '**') yield* walk(value, index + 1, depth);
    if (part === '*' || part === '**') {
      for (const child of children(value)) yield* walk(child, part === '**' ? index : index + 1, depth + 1);
    } else if (part !== undefined && !isSensitive(part) && value && typeof value === 'object' && Object.hasOwn(value, part)) {
      yield* walk((value as ObjectRow)[part!], index + 1, depth + 1);
    }
  }
  yield* walk(root, 0, 0);
}

function pick(value: unknown, paths: string | string[]): Scalar | undefined {
  for (const path of [paths].flat()) {
    for (const entry of pathValues(value, path)) if (entry !== null && scalar(entry)) return entry;
  }
}

// An API that names no time zone counts as UTC, like the dates of a table and the limits of a query.
const zoned = (text: string) => {
  if (/^\d{4}-\d{2}-\d{2}$/.test(text) || /Z$|\b(?:UTC|GMT|[ECMP][SD]T)\b/i.test(text)) return text;
  if (/:\d{2}(?:\.\d+)? ?(?:[ap]m ?)?[+-]\d{2}(?::?\d{2})?\b/i.test(text)) return text.replace(/([+-]\d{2})$/, '$1:00');
  return /^\d/.test(text) && !/[ap]m$/i.test(text) ? `${text.replace(/,? +/, 'T')}Z` : `${text.replace(/^(\d{4}-\d{2}-\d{2}),/, '$1')} UTC`;
};
export function isoDate(value: Scalar | undefined): string | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return;
  const text = String(value);
  const ms = /^\d{10}(?:\d{3})?$/.test(text) ? Number(text) * (text.length === 10 ? 1000 : 1)
    : /^(?:\d{4}-\d{2}-\d{2}|[A-Z][a-z]{2},?\s)/.test(text) ? Date.parse(zoned(text)) : NaN;
  if (Number.isFinite(ms)) return new Date(ms).toISOString();
}

const ownIds = ['id_str', 'rest_id', 'id', 'uuid'];
function keyOf(row: ObjectRow, names = [...ownIds, ...Object.keys(row).filter(key => identity.test(key))]): string | undefined {
  return names
    .map(key => row[key]).find(value => typeof value === 'string' && value !== '' || Number.isSafeInteger(value))?.toString();
}

/** "createdAt" and "start_date" hold a date; "lifetime_sales", "mandate_number" and "candidate_votes" do not. */
const isDateName = (name: string) => /_at$|(?<![a-z])(?:(?!candidate|mandate|lifetime|runtime|uptime|downtime|overtime|update)[a-z]*(?:date|time)(?:stamp)?|updated)(?![a-z])/i
  .test(name.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));

function flatten(row: ObjectRow): Record<string, Scalar> {
  const entries: [string, Scalar][] = [];
  function visit(value: ObjectRow, prefix: string, depth: number) {
    for (const [key, child] of Object.entries(value)) {
      if (entries.length >= 30) return;
      if (isSensitive(key) || identity.test(key) || key === '_row') continue;
      const path = prefix + key;
      if (scalar(child)) entries.push([path, isDateName(key) ? isoDate(child) ?? child : child]);
      else if (depth < 3 && object(child)) visit(child, path + '.', depth + 1);
    }
  }
  visit(row, '', 1);
  return Object.fromEntries(entries);
}

const xFields = {
  date: 'legacy.created_at',
  text: ['note_tweet.note_tweet_results.result.text', 'legacy.full_text'],
  author: ['core.user_results.result.core.screen_name', 'core.user_results.result.legacy.screen_name'],
  likes: 'legacy.favorite_count', reposts: 'legacy.retweet_count', replies: 'legacy.reply_count', views: 'views.count',
};

/** Where the list was found in the first answer, so a short later page cannot switch to a side list. */
export interface ListPath { path?: string[] }

function detect(root: unknown, found: ListPath): ObjectRow[] {
  if (found.path) {
    let value = root;
    for (const part of found.path) value = value && typeof value === 'object' && Object.hasOwn(value, part) ? (value as ObjectRow)[part] : undefined;
    if (value && typeof value === 'object') return children(value).filter((entry): entry is ObjectRow => object(entry) && keyOf(entry) !== undefined);
  }
  let best: ObjectRow[] = [];
  let bestScore = 0;
  let bestPath: string[] = [];
  function visit(value: unknown, depth: number, path: string[]) {
    if (depth > 40 || !value || typeof value !== 'object') return;
    const group = children(value).filter((entry): entry is ObjectRow => object(entry) && keyOf(entry) !== undefined);
    if (group.length) {
      const fields = Object.keys(flatten(group[0]!));
      const score = Math.log2(group.length + 1) * 4 + fields.length +
        (Object.values(group[0]!).some(entry => typeof entry === 'string' && (entry.length > 40 || isoDate(entry))) ? 5 : 0);
      if (score > bestScore) { best = group; bestScore = score; bestPath = path; }
    }
    for (const [key, child] of Object.entries(value)) visit(child, depth + 1, [...path, key]);
  }
  visit(root, 0, []);
  if (best.length) found.path ??= bestPath;
  return best;
}

export function extractRows(root: unknown, items: Items = {}, preset = 'none', found: ListPath = {}): ExtractedRow[] {
  const x = preset === 'x_posts' && !items.path;
  const path = items.path ?? (x ? '**.tweet_results.result' : undefined);
  const candidates = path ? Array.from(pathValues(root, path)).flat() : detect(root, found);
  const rows: ExtractedRow[] = [];
  for (const candidate of candidates) {
    const row = x && object(candidate) && candidate.__typename === 'TweetWithVisibilityResults' ? candidate.tweet : candidate;
    if (!object(row)) continue;
    const key = items.key || x ? pick(row, items.key ?? 'rest_id') : keyOf(row);
    if (typeof key !== 'string' && !Number.isSafeInteger(key) || key === '') continue;
    const fields = items.fields ?? (x ? xFields : undefined);
    const values = fields ? Object.fromEntries(Object.entries(fields).filter(([name]) => name !== '_row').map(([name, paths]) => {
      const value = pick(row, paths);
      return [name, isDateName(name) ? isoDate(value) ?? value ?? null : value ?? null];
    })) : flatten(row);
    if (x && !items.fields) {
      const legacy = object(row.legacy) ? row.legacy : {};
      const kind = legacy.retweeted_status_result ? 'repost' : legacy.in_reply_to_status_id_str ? 'reply' : legacy.is_quote_status ? 'quote' : 'post';
      const { date, author, text, ...counts } = values;
      rows.push({ key: String(key), values: { date: date ?? null, kind, author: author ?? null, text: text ?? null, ...counts } });
      continue;
    }
    // Without an id of its own, a field such as customer_id may belong to several rows.
    const weak = !items.key && !x && keyOf(row, ownIds) === undefined;
    rows.push({ key: String(key), values, ...(weak && { weak }) });
  }
  return rows;
}
