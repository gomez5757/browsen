import { DOM_DOC, E_EVAL, all, callPage, clamp, clampNumber, dataEval, domObject, enc, fail, frameTree, interruptible, isInt, isStr, isolatedWorld, jParse, jStr, listTabFrames, min, pageCall, pageFunction, parseUrl, quiet, releaseObject, RT_EVAL, sendQ, st, uuid, type TabSession } from './cdp-session.js';
import { lookupRef } from './page-tree.js';
import { isSecretName, REDACTED, redactSensitiveText, secretNameSource } from './redact-sensitive.js';
import { pageScript } from './page-scripts.js';
import { redactUrl } from './urls.js';

type Target = TabSession['root'];
interface TableSummary { index: number; frameUrl: string; caption: string; headers: string[]; rowCount: number }
interface TableData extends Omit<TableSummary, 'rowCount'> { rows: string[][]; totalRows: number; truncated: boolean; virtualized?: boolean }
interface TableOptions { ref?: string; index?: number; maxRows?: number }
type TableResult = { tables: TableSummary[]; truncated?: boolean; closedShadow?: boolean } | { table: TableData };
export type FrameTable = Omit<TableSummary, 'frameUrl'> & { rows?: string[][]; virtualized?: boolean; truncated?: boolean };
export type TableScan = { count: number; closedShadow?: boolean; selected?: FrameTable; summaries?: FrameTable[] };
export interface StateBlock { source: 'next' | 'nuxt' | 'react_query' | 'apollo' | 'json_ld'; text: string }
export interface FetchResult { status: number; ok: boolean; contentType: string; url: string; text: string; truncated: boolean; binary?: boolean; bytes?: number | null }

const STATE_LIMIT = 1_000_000, MAX_STATE_BYTES = 4 << 20, MAX_DATA_BYTES = 8 << 20, DATA_WORLD = 'browsen-data';
const cleanUrl = (raw: string) => { const u = parseUrl(raw); return u ? redactUrl(u.origin + u.pathname.replace(/;[^/]*/g, '')) : ''; };
const jsonBytes = (v: unknown) => enc.encode(jStr(v)).byteLength;
export const shadowReader = async (op: 7 | 13, ...helpers: string[]) =>
  pageFunction(await pageScript('readStateScripts'), pageFunction(await pageScript(op), String(op), ...helpers), String(op));
const tableReader = () => shadowReader(7, secretNameSource(), jStr(REDACTED), String(MAX_DATA_BYTES));

async function readRefTable(target: Target, contextId: number, backendNodeId: number, maxRows: number): Promise<FrameTable | null> {
  const objectId = await quiet(domObject(target, backendNodeId, contextId));
  if (!objectId) return null;
  try {
    const r = await callPage<FrameTable | null>(target, { objectId }, await tableReader(), [{ value: null }, { value: maxRows }]);
    if (r.exceptionDetails) fail(r.exceptionDetails.text ?? E_EVAL);
    return r.result!.value as FrameTable | null;
  } finally { void releaseObject(target, objectId); }
}

function tableData(value: FrameTable, offset: number, frameUrl: string): TableData {
  const { index, caption, headers, rowCount: totalRows, rows = [], virtualized } = value;
  const table: TableData = { index: index < 0 ? -1 : offset + index, frameUrl, caption, headers, rows: [], totalRows, truncated: true, ...(virtualized && { virtualized }) };
  let remaining = MAX_DATA_BYTES - jsonBytes({ table }) - 1;
  for (const row of rows) {
    const safe = row.map(c => redactSensitiveText(c));
    if ((remaining -= jsonBytes(safe) + 1) < 0) break;
    table.rows.push(safe);
  }
  table.truncated = !!value.truncated || table.rows.length < totalRows;
  return table;
}

export async function extractTables(session: TabSession, opts: TableOptions): Promise<TableResult> {
  const maxRows = clamp(opts.maxRows, 1, 5000, 500), E_NF = 'TABLE_NOT_FOUND';
  let ref: ReturnType<typeof lookupRef> | undefined;
  if (opts.ref !== undefined) { try { ref = lookupRef(session.tabId, opts.ref); } catch { fail(E_NF); } }
  const frames = await listTabFrames(session), listing = opts.ref === undefined && opts.index === undefined;
  let offset = 0;

  const readFrame = async ({ frame, target, fk }: typeof frames[number]): Promise<TableScan | undefined> => {
    try {
      const contextId = await isolatedWorld(target, frame.id, DATA_WORLD);
      if (ref?.fk === fk) {
        const selected = await readRefTable(target, contextId, ref.backendNodeId, maxRows);
        if (selected) return { count: 0, selected };
      }
      const idx = opts.index === undefined ? -1 : opts.index - offset;
      const args = listing ? [] : [!ref && isInt(idx) ? idx : -1, maxRows];
      return await dataEval<TableScan>(target, { contextId, expression: pageCall(await tableReader(), ...args) });
    } catch (e) { if (frame === frames[0]?.frame) throw e; }
  };

  if (listing) {
    const scans = await all(frames.map(readFrame)), tables: TableSummary[] = [];
    let remaining = MAX_DATA_BYTES - 128, truncated = false;
    for (const [i, scan] of scans.entries()) {
      if (!scan?.summaries) continue;
      const frameUrl = cleanUrl(frames[i]!.frame.url);
      for (const { index, caption, headers, rowCount, truncated: cut } of scan.summaries) {
        const summary = { index: offset + index, frameUrl, caption, headers, rowCount };
        if ((remaining -= jsonBytes(summary) + 1) < 0) return { tables, truncated: true };
        tables.push(summary);
        truncated ||= !!cut;
      }
      truncated ||= scan.summaries.length < scan.count;
      offset += scan.count;
    }
    // A CDP isolated world may lack chrome.dom. A null shadowRoot alone proves nothing.
    type DomNode = { shadowRootType?: string; shadowRoots?: DomNode[]; children?: DomNode[]; contentDocument?: DomNode };
    const closed = (n?: DomNode): boolean | undefined => n && (n.shadowRootType === 'closed' ||
      n.shadowRoots?.some(closed) || n.children?.some(closed) || closed(n.contentDocument));
    const targets = st(frames.map(f => f.target));
    const closedShadow = scans.some(s => s?.closedShadow) || (!tables.length && (await all([...targets].map(async target => {
      const n = await quiet(dataEval<number>(target, { expression: 'document.all.length' }));
      return !(n && n > 2000) && closed((await sendQ(target, DOM_DOC, { depth: -1, pierce: true }) as { root?: DomNode } | undefined)?.root);
    }))).some(Boolean));
    return { tables, ...(truncated && { truncated }), ...(closedShadow && { closedShadow }) };
  }
  for (const frame of frames) {
    const scan = await readFrame(frame);
    if (!scan) continue;
    if (scan.selected) return { table: tableData(scan.selected, offset, cleanUrl(frame.frame.url)) };
    offset += scan.count;
  }
  fail(E_NF);
}

export async function collectStateBlocks(session: TabSession): Promise<StateBlock[]> {
  const { frame } = await frameTree(session.root), contextId = await isolatedWorld(session.root, frame.id, DATA_WORLD);
  const stateScript = await pageScript('readStateScripts');
  const scripts = await dataEval<StateBlock[]>(session.root, { contextId, expression: pageCall(stateScript, STATE_LIMIT, MAX_STATE_BYTES) });
  let remaining = MAX_STATE_BYTES - jsonBytes(scripts) - 1;
  const globals = await dataEval<StateBlock[]>(session.root, { timeout: 2000, expression: pageCall(stateScript, STATE_LIMIT, remaining, 32 - scripts.length) });
  const blocks: StateBlock[] = [];
  remaining = MAX_STATE_BYTES - 2;
  for (const { source, text } of [...scripts, ...globals]) {
    if (blocks.length === 32) break;
    if (text.length > STATE_LIMIT) continue;
    const block = { source, text: maskSecrets(text) }, bytes = jsonBytes(block) + 1;
    if (bytes <= remaining) { remaining -= bytes; blocks.push(block); }
  }
  return blocks;
}

const EXTRA_SECRET_KEY = /(?:^|[_-])(?:session|csrf|xsrf|auth|jwt|cookie)$/i;
const JWT = 'eyJ[A-Za-z0-9_-]{8,}\\.eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}';
const SECRET_VALUE = new RegExp(`^(?:${JWT}$|Bearer\\s+\\S{8,})`);
const S_Q = '"(?:[^"\\\\]|\\\\[\\s\\S])*', S_U = S_Q + '(?:"|\\\\?$)';
const STRINGS_RE = new RegExp(`(${S_Q}")(\\s*:\\s*)(${S_U})|${S_U}`, 'g');
const BARE_TOKENS_RE = new RegExp(`\\b(?:${JWT}|Bearer\\s+[^\\s"\\\\,}\\]]{8,})`, 'g');
const isSecretKey = (k: string) => isSecretName(k) || EXTRA_SECRET_KEY.test(k);
const readJsonStr = (q: string) => { try { return jParse(q) as string; } catch { return q.slice(1, q.endsWith('"') ? -1 : undefined); } };

function maskSecrets(text: string): string {
  try {
    return jStr(jParse(text), (k, v) => (
      (isSecretKey(k) && v !== null && typeof v !== 'object') || (isStr(v) && SECRET_VALUE.test(v)) ? REDACTED : v
    ));
  } catch {
    return text.replace(STRINGS_RE, (m, k?: string, sep?: string, v?: string) =>
      k !== undefined && v !== undefined
        ? (isSecretKey(readJsonStr(k)) || SECRET_VALUE.test(readJsonStr(v)) ? `${k}${sep}"${REDACTED}"` : m)
        : (SECRET_VALUE.test(readJsonStr(m)) ? `"${REDACTED}"` : m),
    ).replace(BARE_TOKENS_RE, REDACTED);
  }
}

export async function fetchInSession(session: TabSession, url: string, opts: { maxChars?: number }): Promise<FetchResult> {
  session.check();
  const E_OM = 'ORIGIN_MISMATCH', req = parseUrl(url);
  if (!req || (req.protocol !== 'http:' && req.protocol !== 'https:')) fail(E_OM);
  const { root, signal } = session;
  let abortFetch: (() => void) | undefined;
  try {
    return await interruptible(signal, async () => {
      const { frame } = await frameTree(root); session.check();
      const contextId = await isolatedWorld(root, frame.id, DATA_WORLD); session.check();
      const origin = await dataEval<string>(root, { contextId, expression: 'location.origin' }); session.check();
      if (req.origin !== origin) fail(E_OM);
      const timeoutMs = clampNumber(session.left(), 1000, 30_000), maxChars = clamp(opts.maxChars, 500, 200_000, 20_000);
      const key = `browsen-fetch:${uuid()}`;
      abortFetch = () => void sendQ(root, RT_EVAL, { contextId, expression: `globalThis[${jStr(key)}]?.abort()` });
      const res = await dataEval<FetchResult | { redirect: true } | null>(root, {
        contextId, awaitPromise: true,
        expression: pageCall(await pageScript(8), 8, req.href, origin, key, timeoutMs, min(maxChars * 8, 5 << 20), maxChars),
      });
      session.check();
      if (!res) fail(E_OM);
      if ('redirect' in res) fail('REDIRECT_BLOCKED');
      return res;
    }, { left: () => session.left(), stop: () => abortFetch?.() });
  } catch (e) { session.check(); throw e; }
}
