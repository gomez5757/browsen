import { E_WORLD, fold, normSp, all, callPage, clamp, domObject, encUri, evaluate, fail, frameTree, isolatedWorld, listTabFrames, max, min, pageCall, pageFunction, parseUrl, releaseObject, st, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { scopedAX, lookupRef, stale } from './page-tree.js';
import { extractUrlSecrets, REDACTED, redactSensitiveText, secretNameSource } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

export interface ReadPageOptions { maxChars?: number; scope?: string; includeLinks?: boolean; search?: string }
export interface ReadPageResult {
  url: string; title: string; text: string; truncated: boolean; wordCount: number;
  links?: { text: string; href: string }[];
}
type Target = TabSession['root'];
export type Link = NonNullable<ReadPageResult['links']>[number];
export type Content = { text: string; links: Link[]; truncated?: boolean };
export type Article = Content & { url: string; title: string };

const articleFn = async () => pageFunction(await pageScript(4), '4', secretNameSource());
const foldText = (v: string) => normSp(fold(v));

async function readWorld(tab: TabSession, target: Target, frameId: string): Promise<number> {
  tab.check();
  const id = await isolatedWorld(target, frameId) || fail(E_WORLD);
  tab.check();
  return id;
}

async function readScope(tab: TabSession, scope: string, limit: number): Promise<Article> {
  const ref = lookupRef(tab.tabId, scope, true);
  const { target, ax } = await scopedAX(tab, ref);
  try {
    const oid = await domObject(target, ref.backendNodeId, await readWorld(tab, target, ax.id));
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
  // A page with next to nothing of its own shows what matters in a frame.
  if (!whole && main.text.length > 200) return main;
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

export async function readPageArticle(tab: TabSession, opts: ReadPageOptions = {}): Promise<ReadPageResult> {
  tab.check();
  const limit = clamp(opts.maxChars, 500, 50_000, 15_000), search = opts.search?.trim() || undefined;
  // The daemon searches the whole text, once it has hidden all that the agent may not see.
  const readLimit = search ? 4e6 : limit;
  const doc = opts.scope === undefined ? await readDoc(tab, readLimit, !!search) : await readScope(tab, opts.scope, readLimit);
  tab.check();
  const secrets = st([doc.url, ...doc.links.map(l => l.href)].flatMap(extractUrlSecrets).flatMap(v => [v, encUri(v)]));
  const pat = secrets.size ? new RegExp([...secrets].sort((a, b) => b.length - a.length).map(v => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
  const scrub = (v: string) => pat ? v.replace(pat, REDACTED) : v;
  const text = redactSensitiveText(scrub(doc.text), { preserveNewlines: true }).replace(/\n(?:[ \t]*\n){2,}/g, '\n\n').trim();
  const result: ReadPageResult = {
    url: safeArticleUrl(doc.url), title: redactSensitiveText(scrub(doc.title)),
    text: text.slice(0, readLimit).replace(/[\uD800-\uDBFF]$/, '').trimEnd(), truncated: !!doc.truncated || text.length > readLimit,
    wordCount: text.split(/\s+/).filter(w => /[\p{L}\p{N}]/u.test(w)).length,
  };
  if (opts.includeLinks !== false) {
    const seen = st<string>(), qWords = search ? foldText(search).split(' ').filter(Boolean) : [];
    const maxLinks = result.text.length > 8_000 ? 15 : 20, prio: Link[] = [], rest: Link[] = [];
    for (const { href: raw, text: lt } of doc.links) {
      const href = safeArticleUrl(raw);
      if (!href || seen.has(href)) continue;
      const clean = redactSensitiveText(scrub(lt)), matched = qWords.length > 0 && qWords.every(w => foldText(clean).includes(w));
      if (qWords.length && !matched) continue;
      seen.add(href);
      const short = clean.length > 80 ? clean.slice(0, 77).trimEnd() + '…' : clean;
      (matched || /token=\[?REDACTED\]?/.test(href) ? prio : rest).push({ href, text: short });
    }
    let room = max(limit - result.text.length, limit / 4);
    result.links = [];
    for (const link of [...prio, ...rest]) {
      if ((room -= link.href.length + link.text.length) < 0) break;
      result.links.push(link);
      if (result.links.length === maxLinks) break;
    }
  }
  return result;
}
