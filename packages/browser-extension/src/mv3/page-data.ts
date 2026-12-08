import { callPage, clampNumber, domObject, frameTree, interruptible, isolatedWorld, listTabFrames, pageCall, pageFunction, releaseObject, send, type TabSession } from './cdp-session.js';
import { lookupRef } from './page-tree.js';
import { REDACTED, redactSensitiveText, secretNameSource } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

type Target = TabSession['root'];

interface TableSummary {
  index: number;
  frameUrl: string;
  caption: string;
  headers: string[];
  rowCount: number;
}

interface TableData extends Omit<TableSummary, 'rowCount'> {
  rows: string[][];
  totalRows: number;
  truncated: boolean;
  /** The grid only renders the visible rows: scroll it to read the rest. */
  virtualized?: boolean;
}

interface TableOptions { ref?: string; index?: number; maxRows?: number }
type TableResult = { tables: TableSummary[]; truncated?: boolean } | { table: TableData };
type FrameTable = Omit<TableSummary, 'frameUrl'> & { rows?: string[][]; virtualized?: boolean; truncated?: boolean };
type TableScan = { count: number; selected?: FrameTable; summaries?: FrameTable[] };

export interface StateBlock {
  source: 'next' | 'nuxt' | 'react_query' | 'apollo' | 'json_ld';
  text: string;
}

interface FetchResult {
  status: number;
  ok: boolean;
  contentType: string;
  url: string;
  text: string;
  truncated: boolean;
  /** Not text (a PDF, an image): only its size is reported. */
  binary?: boolean;
  bytes?: number | null;
}

const STATE_LIMIT = 1_000_000;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_DATA_BYTES = 8 * 1024 * 1024;

function clamp(value: number, min: number, max: number, fallback: number): number {
  return Number.isNaN(value) ? fallback : clampNumber(Math.trunc(value), min, max);
}

function cleanUrl(raw: string): string {
  try {
    const url = new URL(raw);
    return redactUrl(url.origin + url.pathname.replace(/;[^/]*/g, ''));
  } catch {
    return '';
  }
}

const DATA_WORLD = 'browsen-data';

function dataValue<T>(response: { result?: { value?: T }; exceptionDetails?: { text?: string } }): T {
  if (response.exceptionDetails) throw new Error(response.exceptionDetails.text ?? 'EVALUATE_FAILED');
  return response.result!.value as T;
}

async function runtimeValue<T>(target: Target, params: Record<string, unknown>): Promise<T> {
  return dataValue<T>(await send(target, 'Runtime.evaluate', { ...params, returnByValue: true }));
}

// This code runs in the frame's isolated world. Ignore short tables and wrappers
// around nested tables when the wrapper has no header cells of its own. ARIA grids
// (div-based business grids) count as tables too.
function readTables(
  this: Node | undefined, isSecret: (name: string) => boolean, redacted: string, maxBytes: number,
  index?: number | null, maxRows?: number,
): TableScan | FrameTable | null {
  const GRID = '[role=grid],[role=treegrid],[role=table]';
  const TABLE = GRID + ',table';
  const ref = index === null ? this : undefined;
  const refTable = ref?.ownerDocument === document
    ? (ref.nodeType === 1 ? ref as Element : ref.parentElement)?.closest(TABLE)
    : null;
  if (index === null && !refTable) return null;

  const tables = [
    ...Array.from(document.querySelectorAll('table')).filter(table =>
      table.rows.length >= 2 && (!table.querySelector('table') ||
        Array.from(table.rows).some(row => Array.from(row.cells).some(cell => cell.tagName === 'TH')))),
    ...Array.from(document.querySelectorAll(GRID)).filter(grid => grid.tagName !== 'TABLE'),
  ];
  const clean = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, 500);
  const encoder = new TextEncoder();
  const bytes = (value: unknown) => encoder.encode(JSON.stringify(value)).byteLength;
  const cellText = (cell: HTMLElement) => clean([
    cell.innerText ?? '',
    ...Array.from(cell.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(
      'input:not([type=hidden]),select,textarea',
    ), control => {
      if (control.type === 'password' || isSecret(control.name || '')) return redacted;
      if (control.tagName === 'SELECT') return (control as HTMLSelectElement).selectedOptions?.[0]?.text ?? control.value ?? '';
      if (control.type === 'checkbox' || control.type === 'radio') return (control as HTMLInputElement).checked ? '[x]' : '[ ]';
      return control.value;
    }),
  ].join(' '));
  // Rows as a matrix: rowspan repeats a value down, colspan repeats header text across.
  const matrix = (rows: HTMLElement[][], headerCount: number, htmlRows?: HTMLTableRowElement[]) => {
    const span = (value: number) => Math.min(Math.max(Math.trunc(value || 1), 1), 100);
    const out: string[][] = [];
    rows.forEach((cells, r) => {
      const row = out[r] ??= [];
      let c = 0;
      for (const cell of cells) {
        while (row[c] !== undefined) c++;
        const text = cellText(cell);
        const htmlCell = cell.tagName === 'TH' || cell.tagName === 'TD' ? cell as HTMLTableCellElement : undefined;
        const spansGroup = htmlCell?.rowSpan === 0;
        const rowSpan = spansGroup ? rows.length - r : span(htmlCell ? htmlCell.rowSpan : Number(cell.getAttribute?.('aria-rowspan')));
        const colSpan = span(htmlCell ? htmlCell.colSpan : Number(cell.getAttribute?.('aria-colspan')));
        for (let dr = 0; dr < rowSpan && r + dr < rows.length; dr++) {
          if (spansGroup && htmlRows?.[r + dr]?.parentElement !== htmlRows?.[r]?.parentElement) break;
          const dest = out[r + dr] ??= [];
          for (let dc = 0; dc < colSpan; dc++) dest[c + dc] = dc && r >= headerCount ? '' : text;
        }
        c += colSpan;
      }
    });
    return out.map(row => Array.from(row, value => value ?? ''));
  };
  const readTable = (table: Element, index: number, maxRows?: number): FrameTable => {
    let rows: HTMLElement[][], headerCount: number, total: number, htmlRows: HTMLTableRowElement[] | undefined;
    const htmlTable = table as HTMLTableElement;
    let virtualized = false;
    if (table.tagName === 'TABLE') {
      htmlRows = Array.from(htmlTable.rows);
      rows = htmlRows.map(row => Array.from(row.cells));
      const theadRows = htmlTable.tHead?.rows.length ?? 0;
      headerCount = theadRows || (rows[0]?.some(cell => cell.tagName === 'TH') ? 1 : 0);
      total = rows.length - headerCount;
    } else {
      rows = Array.from(table.querySelectorAll('[role=row]')).filter(row => row.closest(TABLE) === table)
        .map(row => Array.from(row.querySelectorAll<HTMLElement>('[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]')));
      headerCount = rows.findIndex(cells => !cells.some(cell => cell.getAttribute?.('role') === 'columnheader'));
      if (headerCount < 0) headerCount = rows.length;
      // Virtualised grids only render what is on screen; aria-rowcount tells the real size.
      const declared = Number(table.getAttribute('aria-rowcount'));
      virtualized = declared > rows.length;
      total = (virtualized ? declared : rows.length) - headerCount;
    }
    // Without header rows the first row still names the columns, so it is always read.
    const cells = matrix(rows.slice(0, Math.max(headerCount, 1) + (maxRows ?? 0)), headerCount, htmlRows);
    const width = Math.max(0, ...cells.map(row => row.length));
    const headerRows = cells.slice(0, headerCount);
    const headers = headerCount
      ? Array.from({ length: width }, (_, c) => [...new Set(headerRows.map(row => row[c] ?? '').filter(Boolean))].join(' / '))
      : Array.from({ length: width }, (_, c) => `col_${c + 1}`);
    const result: FrameTable = { index, caption: clean(htmlTable.caption?.innerText ?? table.getAttribute('aria-label') ?? ''), headers,
      rowCount: Math.max(0, total) };
    if (virtualized) result.virtualized = true;
    if (bytes(result) > maxBytes - 128) {
      result.headers = [];
      result.truncated = true;
    }
    if (maxRows !== undefined) {
      result.rows = [];
      let remaining = maxBytes - bytes(result) - 128;
      const start = headerCount;
      for (const row of cells.slice(start, start + maxRows)) {
        remaining -= bytes(row) + 1;
        if (remaining < 0) { result.truncated = true; break; }
        result.rows.push(row);
      }
    }
    return result;
  };
  if (index === null) return readTable(refTable!, tables.indexOf(refTable!), maxRows);
  if (index === undefined) {
    const result: FrameTable[] = [];
    let remaining = maxBytes - 128;
    for (const [i, table] of tables.entries()) {
      const summary = readTable(table, i);
      remaining -= bytes(summary) + 1;
      if (remaining < 0) break;
      result.push(summary);
    }
    return { count: tables.length, summaries: result };
  }
  const selected = tables[index];
  const scan: TableScan = { count: tables.length };
  if (selected) scan.selected = readTable(selected, index, maxRows);
  return scan;
}

const TABLE_READER = pageFunction(readTables, secretNameSource(), JSON.stringify(REDACTED), String(MAX_DATA_BYTES));

async function readRefTable(target: Target, contextId: number, backendNodeId: number, maxRows: number): Promise<FrameTable | null> {
  const objectId = await domObject(target, backendNodeId, contextId).catch(() => undefined);
  if (!objectId) return null;
  try {
    return dataValue(await callPage<FrameTable | null>(target, { objectId }, TABLE_READER, [{ value: null }, { value: maxRows }]));
  } finally {
    await releaseObject(target, objectId);
  }
}

function tableData(value: FrameTable, offset: number, frameUrl: string): TableData {
  const { index, caption, headers, rowCount: totalRows, rows = [], virtualized } = value;
  // A ref can address a table excluded from the numbered listing.
  const table: TableData = { index: index < 0 ? -1 : offset + index, frameUrl, caption, headers, rows: [],
    totalRows, truncated: true,
    ...(virtualized ? { virtualized } : {}) };
  const encoder = new TextEncoder();
  let remaining = MAX_DATA_BYTES - encoder.encode(JSON.stringify({ table })).byteLength - 1;
  for (const row of rows) {
    const safe = row.map(cell => redactSensitiveText(cell));
    remaining -= encoder.encode(JSON.stringify(safe)).byteLength + 1;
    if (remaining < 0) break;
    table.rows.push(safe);
  }
  table.truncated = !!value.truncated || table.rows.length < totalRows;
  return table;
}

export async function extractTables(session: TabSession, opts: TableOptions): Promise<TableResult> {
  const maxRows = clamp(opts.maxRows ?? 500, 1, 5000, 500);
  let ref: ReturnType<typeof lookupRef> | undefined;
  if (opts.ref !== undefined) {
    try { ref = lookupRef(session.tabId, opts.ref); }
    catch { throw new Error('TABLE_NOT_FOUND'); }
  }
  const frames = await listTabFrames(session);
  const listing = opts.ref === undefined && opts.index === undefined;
  let offset = 0;

  async function readFrame({ frame, target, frameKey }: typeof frames[number]): Promise<TableScan | undefined> {
    try {
      const contextId = await isolatedWorld(target, frame.id, DATA_WORLD);
      if (ref?.frameKey === frameKey) {
        const selected = await readRefTable(target, contextId, ref.backendNodeId, maxRows);
        if (selected) return { count: 0, selected };
      }
      const index = opts.index === undefined ? -1 : opts.index - offset;
      const args = listing ? [] : [!ref && Number.isInteger(index) ? index : -1, maxRows];
      return await runtimeValue(target, { contextId, expression: pageCall(TABLE_READER, ...args) });
    } catch (error) {
      if (frame === frames[0]?.frame) throw error;
      // Frames can disappear while Chrome changes their targets during navigation.
    }
  }

  if (listing) {
    const scans = await Promise.all(frames.map(readFrame));
    const tables: TableSummary[] = [];
    const encoder = new TextEncoder();
    let remaining = MAX_DATA_BYTES - 128;
    let truncated = false;
    for (const [i, scan] of scans.entries()) {
      if (!scan?.summaries) continue;
      const frameUrl = cleanUrl(frames[i]!.frame.url);
      for (const { index, caption, headers, rowCount, truncated: cut } of scan.summaries) {
        const summary = { index: offset + index, frameUrl, caption, headers, rowCount };
        remaining -= encoder.encode(JSON.stringify(summary)).byteLength + 1;
        if (remaining < 0) return { tables, truncated: true };
        tables.push(summary);
        truncated ||= !!cut;
      }
      truncated ||= scan.summaries.length < scan.count;
      offset += scan.count;
    }
    return { tables, ...(truncated ? { truncated } : {}) };
  }
  for (const frame of frames) {
    const scan = await readFrame(frame);
    if (!scan) continue;
    if (scan.selected) return { table: tableData(scan.selected, offset, cleanUrl(frame.frame.url)) };
    offset += scan.count;
  }
  throw new Error('TABLE_NOT_FOUND');
}

export function readStateScripts(limit: number, maxTotal = 4_000_000): StateBlock[] {
  const blocks: StateBlock[] = [];
  const encoder = typeof TextEncoder === 'undefined' ? undefined : new TextEncoder();
  let remaining = maxTotal - 2;
  const add = (source: StateBlock['source'], script: Element | null) => {
    const text = script?.textContent;
    if (typeof text !== 'string' || text.length > limit || blocks.length >= 32) return;
    const block = { source, text };
    const json = JSON.stringify(block);
    const bytes = (encoder?.encode(json).byteLength ?? encodeURIComponent(json).replace(/%[\da-f]{2}/gi, 'x').length) + 1;
    if (bytes <= remaining) { remaining -= bytes; blocks.push(block); }
  };
  add('next', document.querySelector('script#__NEXT_DATA__'));
  add('nuxt', document.querySelector('script#__NUXT_DATA__'));
  for (const script of document.querySelectorAll('script[type="application/ld+json" i]')) add('json_ld', script);
  return blocks;
}

function readStateGlobals(limit: number, remaining: number, maxBlocks: number): StateBlock[] {
  const blocks: StateBlock[] = [];
  const encoder = new TextEncoder();
  for (const [source, key] of [
    ['nuxt', '__NUXT__'], ['apollo', '__APOLLO_STATE__'], ['react_query', '__REACT_QUERY_STATE__'],
  ] as const) {
    if (blocks.length >= maxBlocks || remaining <= 0) break;
    try {
      const text = JSON.stringify((window as unknown as Record<string, unknown>)[key]);
      if (typeof text !== 'string' || text.length > limit) continue;
      const block = { source, text };
      const bytes = encoder.encode(JSON.stringify(block)).byteLength + 1;
      if (bytes <= remaining) { remaining -= bytes; blocks.push(block); }
    } catch { /* A state value may be circular or have a throwing getter. */ }
  }
  return blocks;
}

export async function collectStateBlocks(session: TabSession): Promise<StateBlock[]> {
  const { frame } = await frameTree(session.root);
  const contextId = await isolatedWorld(session.root, frame.id, DATA_WORLD);
  const scripts = await runtimeValue<StateBlock[]>(session.root, {
    contextId, expression: pageCall(readStateScripts.toString(), STATE_LIMIT, MAX_STATE_BYTES),
  });
  const encoder = new TextEncoder();
  let remaining = MAX_STATE_BYTES - encoder.encode(JSON.stringify(scripts)).byteLength - 1;
  // Page-world getters run here, so the evaluation gets a time limit.
  const globals = await runtimeValue<StateBlock[]>(session.root, {
    timeout: 2000, expression: pageCall(readStateGlobals.toString(), STATE_LIMIT, remaining, 32 - scripts.length),
  });
  const blocks: StateBlock[] = [];
  remaining = MAX_STATE_BYTES - 2;
  for (const { source, text } of [...scripts, ...globals]) {
    if (blocks.length === 32) break;
    if (text.length > STATE_LIMIT) continue;
    const block = { source, text: maskSecrets(text) };
    const bytes = encoder.encode(JSON.stringify(block)).byteLength + 1;
    if (bytes <= remaining) { remaining -= bytes; blocks.push(block); }
  }
  return blocks;
}

const SECRET_KEY = /(?:^|[_-])(?:token|access_?token|refresh_?token|id_?token|secret|password|passwd|pwd|contrase(?:ñ|n)a|clave|api_?key|session(?:_?id)?|csrf(?:_?token)?|xsrf|authorization|auth|jwt|cookie|iban|dni|nie|nif|ssn|card|cvv|cvc|otp|pin|private_?key|client_?secret)$/i;
const JWT = /eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const SECRET_VALUE = new RegExp(`^(?:${JWT.source}$|Bearer\\s+\\S{8,})`);

function isSecretKey(key: string): boolean {
  const separated = key.replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').replace(/([a-z\d])([A-Z])/g, '$1_$2');
  return SECRET_KEY.test(separated);
}

function readJsonString(quoted: string): string {
  try { return JSON.parse(quoted) as string; }
  catch { return quoted.slice(1, quoted.endsWith('"') ? -1 : undefined); }
}

/** Hides sensitive values embedded in app state before returning it. */
function maskSecrets(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), (key, value) => (
      (isSecretKey(key) && value !== null && typeof value !== 'object') ||
      (typeof value === 'string' && SECRET_VALUE.test(value)) ? REDACTED : value
    ));
  } catch {
    // Keep scanning when the final string or the enclosing JSON was cut short.
    const strings = /("(?:[^"\\]|\\[\s\S])*")(\s*:\s*)("(?:[^"\\]|\\[\s\S])*(?:"|\\?$))|"(?:[^"\\]|\\[\s\S])*(?:"|\\?$)/g;
    const bareTokens = new RegExp(`\\b(?:${JWT.source}|Bearer\\s+[^\\s"\\\\,}\\]]{8,})`, 'g');
    return text.replace(strings, (match, key?: string, separator?: string, value?: string) => {
      if (key !== undefined && value !== undefined) {
        return isSecretKey(readJsonString(key)) || SECRET_VALUE.test(readJsonString(value))
          ? `${key}${separator}"${REDACTED}"` : match;
      }
      return SECRET_VALUE.test(readJsonString(match)) ? `"${REDACTED}"` : match;
    }).replace(bareTokens, REDACTED);
  }
}

const FETCH_TIMEOUT_MS = 30_000;

async function fetchPage(
  url: string, origin: string, controllerKey: string, timeoutMs: number, maxBytes: number, maxChars: number,
): Promise<FetchResult | { redirect: true } | null> {
  if (location.origin !== origin) return null;
  const controller = new AbortController();
  const controllers = globalThis as unknown as Record<string, AbortController>;
  controllers[controllerKey] = controller;
  try {
    // Check redirects before a request can reach another site.
    const response = await fetch(url, {
      credentials: 'include', redirect: 'manual',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]),
    });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) return { redirect: true };
    const final = new URL(response.url);
    if (final.origin !== location.origin) return null;
    const contentType = response.headers.get('content-type') ?? '';
    const result = { status: response.status, ok: response.ok, contentType,
      url: final.origin + final.pathname.replace(/;[^/]*/g, ''), text: '', truncated: false };
    if (contentType && !/^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|javascript)\b)/i.test(contentType)) {
      void response.body?.cancel();
      const len = response.headers.get('content-length');
      const bytes = len !== null && /^\d+$/.test(len.trim()) ? Number(len) : null;
      return { ...result, binary: true, bytes };
    }
    if (!response.body) return result;

    // Bound the bytes read from a large export before trimming the returned text.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let bytes = 0;
    let cut = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      text += decoder.decode(value, { stream: true });
      if (bytes > maxBytes) { cut = true; await reader.cancel(); break; }
    }
    text += decoder.decode();
    if (/^text\/html(?:\s*;|\s*$)/i.test(contentType)) {
      const body = new DOMParser().parseFromString(text, 'text/html').body;
      if (body) {
        for (const node of body.querySelectorAll('script,style,noscript,template,svg')) node.remove();
        for (const node of body.querySelectorAll('br,p,div,li,section,article,header,footer,h1,h2,h3,h4,h5,h6,td,th,tr')) {
          node.before(' ');
          node.after(' ');
        }
      }
      text = (body?.textContent ?? '').replace(/\s+/g, ' ').trim();
    }
    return { ...result, text: text.slice(0, maxChars), truncated: cut || text.length > maxChars };
  } finally {
    delete controllers[controllerKey];
  }
}

export async function fetchInSession(session: TabSession, url: string, opts: { maxChars?: number }): Promise<FetchResult> {
  session.check();
  let requested: URL;
  try { requested = new URL(url); }
  catch { throw new Error('ORIGIN_MISMATCH'); }
  if (requested.protocol !== 'http:' && requested.protocol !== 'https:') throw new Error('ORIGIN_MISMATCH');

  const { root, signal } = session;
  let abortFetch: (() => void) | undefined;
  try {
    return await interruptible(signal, fetchFromFrame, { remaining: () => session.remaining(), stop: () => abortFetch?.() });
  } catch (error) {
    session.check();
    throw error;
  }

  async function fetchFromFrame(): Promise<FetchResult> {
    const { frame } = await frameTree(root);
    session.check();
    const contextId = await isolatedWorld(root, frame.id, DATA_WORLD);
    session.check();
    const origin = await runtimeValue<string>(root, { contextId, expression: 'location.origin' });
    session.check();
    if (requested.origin !== origin) throw new Error('ORIGIN_MISMATCH');

    const timeoutMs = clampNumber(session.remaining(), 1000, FETCH_TIMEOUT_MS);
    const maxChars = clamp(opts.maxChars ?? 20_000, 500, 200_000, 20_000);
    // HTML shrinks a lot once tags are removed, so it may read more bytes than it returns.
    const maxBytes = Math.min(maxChars * 8, 5 * 1024 * 1024);
    // The host signal cannot cross CDP. Abort its counterpart in the same isolated world.
    const controllerKey = `browsen-fetch:${crypto.randomUUID()}`;
    abortFetch = () => {
      void send(root, 'Runtime.evaluate', { contextId, expression: `globalThis[${JSON.stringify(controllerKey)}]?.abort()` })
        .catch(() => undefined);
    };
    const result = await runtimeValue<FetchResult | { redirect: true } | null>(root, {
      contextId, awaitPromise: true,
      expression: pageCall(fetchPage.toString(), requested.href, origin, controllerKey, timeoutMs, maxBytes, maxChars),
    });
    session.check();
    if (!result) throw new Error('ORIGIN_MISMATCH');
    if ('redirect' in result) throw new Error('REDIRECT_BLOCKED');
    return result;
  }
}
