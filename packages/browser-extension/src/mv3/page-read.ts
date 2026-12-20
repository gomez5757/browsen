import { all, callPage, clamp, domObject, encUri, evaluate, fail, frameTree, isolatedWorld, listTabFrames, max, min, pageCall, pageFunction, parseUrl, releaseObject, st, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { frameAt, lookupRef, stale } from './page-tree.js';
import { extractUrlSecrets, REDACTED, redactSensitiveText, secretNameSource } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

export interface ReadPageOptions { maxChars?: number; scope?: string; includeLinks?: boolean; search?: string }
export interface ReadPageResult {
  url: string; title: string; text: string; truncated: boolean; wordCount: number;
  matches?: number; links?: { text: string; href: string }[];
}
type Target = TabSession['root'];
export type Link = NonNullable<ReadPageResult['links']>[number];
export type Content = { text: string; links: Link[]; truncated?: boolean };
export type Article = Content & { url: string; title: string };

const articleFn = async () => pageFunction(await pageScript(4), '4', secretNameSource());
const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);
const fold = (v: string) => v.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').toLowerCase();

async function readWorld(tab: TabSession, target: Target, frameId: string): Promise<number> {
  tab.check();
  const id = await isolatedWorld(target, frameId) || fail('ISOLATED_WORLD_UNAVAILABLE');
  tab.check();
  return id;
}

async function readScope(tab: TabSession, scope: string, limit: number): Promise<Article> {
  const { backendNodeId, frameId, frameKey, loaderId } = lookupRef(tab.tabId, scope);
  try {
    const target = tab.target(frameKey), frame = frameAt(await frameTree(target), frameId);
    if (!frame || (loaderId && frame.loaderId && loaderId !== frame.loaderId)) stale();
    const oid = await domObject(target, backendNodeId, await readWorld(tab, target, frame.id));
    if (!oid) stale();
    try {
      tab.check();
      const { result, exceptionDetails } = await callPage<Article>(target, { objectId: oid }, await articleFn(), [{ value: true }, { value: limit }]);
      if (exceptionDetails || !result?.value) stale();
      return result.value;
    } finally { void releaseObject(target, oid); }
  } catch { tab.check(); stale(); }
}

async function readDoc(tab: TabSession, limit: number, whole = false): Promise<Article> {
  const expr = pageCall(await articleFn(), false, limit, whole);
  const readFrame = async (t: Target, id: string) => await evaluate(t, expr, await readWorld(tab, t, id)) as Article;
  const tree = await frameTree(tab.root), main = await readFrame(tab.root, tree.frame.id);
  if (!whole && hasWords(main.text)) return main;
  const frames = await listTabFrames(tab, 13, { root: tree });
  const docs = await all(frames.slice(1).map(({ frame, target }) => readFrame(target, frame.id).catch(() => { tab.check(); return undefined; })));
  for (const doc of docs) {
    if (!doc) continue;
    if (doc.text) { main.text += (main.text ? '\n\n' : '') + doc.text; main.links.push(...doc.links); }
    if (doc.truncated) main.truncated = true;
  }
  return main;
}

function safeArticleUrl(raw: string): string {
  const url = parseUrl(redactUrl(raw));
  if (!url) return '';
  const { protocol } = url;
  if (/^(?:mailto|tel):$/.test(protocol)) return protocol;
  if (!/^(?:https?|file):$/.test(protocol)) return '';
  const part = (v: string, q = false) => {
    let dec: string;
    try { dec = decodeURIComponent(q ? v.replace(/\+/g, ' ') : v); } catch { return encUri(REDACTED); }
    const r = redactSensitiveText(dec);
    return r === dec ? v : encUri(r);
  };
  url.pathname = url.pathname.replace(/[^/]+/g, v => part(v));
  if (url.search) url.search = url.search.slice(1).replace(/[^=&]+/g, v => part(v, true));
  if (url.hash) url.hash = part(url.hash.slice(1));
  return url.href;
}

function excerpt(line: string, folded: string, needles: string[]): string {
  if (line.length <= 300) return line;
  const spans: [number, number][] = [];
  for (const n of needles) {
    for (let at = folded.indexOf(n); at !== -1 && spans.length < 20; at = folded.indexOf(n, at + n.length)) {
      spans.push([max(0, at - 120), min(line.length, at + n.length + 120)]);
    }
  }
  if (!spans.length) return line.slice(0, 300) + '…';
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const s of spans) {
    const p = merged.at(-1);
    if (p && s[0] <= p[1]) p[1] = max(p[1], s[1]); else merged.push(s);
  }
  return merged.map(([a, b]) => (a > 0 ? '…' : '') + line.slice(a, b) + (b < line.length ? '…' : '')).join(' ');
}

function searchLines(text: string, query: string): { text: string; matches: number } {
  const lines = text.split('\n').filter(l => l.trim()), folded = lines.map(fold), phrase = fold(query).trim();
  let needles = [phrase], hits = folded.flatMap((l, i) => l.includes(phrase) ? [i] : []);
  const words = phrase.split(' ').filter(Boolean);
  if (!hits.length && words.length > 1) { needles = words; hits = folded.flatMap((l, i) => words.every(w => l.includes(w)) ? [i] : []); }
  const hitSet = st(hits), keep = st<number>();
  for (const i of hits) for (let j = max(0, i - 1); j <= min(lines.length - 1, i + 1); j++) keep.add(j);
  const out: string[] = [];
  let last = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (out.length && i > last + 1) out.push('…');
    out.push(excerpt(lines[i]!, folded[i]!, hitSet.has(i) ? needles : []));
    last = i;
  }
  return { text: out.join('\n'), matches: hits.length };
}

export async function readPageArticle(tab: TabSession, opts: ReadPageOptions = {}): Promise<ReadPageResult> {
  tab.check();
  const limit = clamp(opts.maxChars, 500, 50_000, 15_000), search = opts.search?.trim() || undefined;
  const readLimit = search ? 50_000 : limit;
  const doc = opts.scope === undefined ? await readDoc(tab, readLimit, !!search) : await readScope(tab, opts.scope, readLimit);
  tab.check();
  const secrets = st([doc.url, ...doc.links.map(l => l.href)].flatMap(extractUrlSecrets).flatMap(v => [v, encUri(v)]));
  const pat = secrets.size ? new RegExp([...secrets].sort((a, b) => b.length - a.length).map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
  const scrub = (v: string) => pat ? v.replace(pat, REDACTED) : v;
  const page = redactSensitiveText(scrub(doc.text), { preserveNewlines: true }).replace(/\n(?:[ \t]*\n){2,}/g, '\n\n').trim();
  const found = search ? searchLines(page, search) : undefined, text = found ? found.text : page;
  const result: ReadPageResult = {
    url: safeArticleUrl(doc.url), title: redactSensitiveText(scrub(doc.title)),
    text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd(), truncated: !!doc.truncated || text.length > limit,
    wordCount: text.split(/\s+/).filter(hasWords).length, ...(found && { matches: found.matches }),
  };
  if (opts.includeLinks !== false) {
    const seen = st<string>(), qWords = search ? fold(search).split(' ').filter(Boolean) : [];
    let room = max(limit - result.text.length, limit / 4);
    result.links = [];
    for (const { href: raw, text: lt } of doc.links) {
      const href = safeArticleUrl(raw);
      if (!href || seen.has(href) || (qWords.length && !qWords.every(w => fold(lt).includes(w)))) continue;
      if ((room -= href.length + lt.length) < 0) break;
      seen.add(href);
      result.links.push({ href, text: redactSensitiveText(scrub(lt)) });
      if (seen.size === 50) break;
    }
  }
  return result;
}
