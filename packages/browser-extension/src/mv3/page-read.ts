import { callPage, clampNumber, domObject, evaluate, frameTree, isolatedWorld, listTabFrames, pageCall, pageFunction, releaseObject, type TabSession } from './cdp-session.js';
import { frameAt, lookupRef } from './page-tree.js';
import { extractUrlSecrets, REDACTED, redactSensitiveText, secretNameSource } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

export interface ReadPageOptions {
  maxChars?: number;
  scope?: string;
  includeLinks?: boolean;
  /** Return only the lines of the whole page (menus and sidebars too) that contain this text. */
  search?: string;
}

export interface ReadPageResult {
  url: string;
  title: string;
  text: string;
  truncated: boolean;
  wordCount: number;
  matches?: number;
  links?: { text: string; href: string }[];
}

type Target = TabSession['root'];
type Link = NonNullable<ReadPageResult['links']>[number];
type Content = { text: string; links: Link[]; truncated?: boolean };
type Article = Content & { url: string; title: string };

// Used both as a document reader and as a method on a scoped DOM node in the isolated world.
function extractArticle(this: Node | void, isSecret: (name: string) => boolean, scoped: boolean, limit: number, whole = false): Article | null {
  if (scoped && (!this || this.ownerDocument !== document || !this.isConnected)) return null;
  const MAX_NODES = 25_000, MAX_DEPTH = 64, MAX_LINKS = 250;
  const maxChars = Math.min(limit * 4, 200_000);
  let remaining = MAX_NODES;
  const space = (text: string) => text.replace(/\s+/g, ' ');
  const norm = (text: string) => space(text).trim();
  // Keep adjacent inline controls and links from fusing words before redaction.
  const unmark = (text: string) => text.replace(/(?<=[\p{L}\p{M}\p{N}_])\0+(?=[\p{L}\p{M}\p{N}_])/gu, ' ').replace(/\0/g, '');
  const flatText = (parts: string[], start?: number) => norm(unmark(parts.slice(start).join('')));
  const attr = (el: Element, name: string) => el.getAttribute(name) ?? '';
  const skip = 'script,style,noscript,template,svg,iframe,frame';
  const chrome = 'nav,footer,aside,[role="navigation"],[role="contentinfo"],[role="complementary"]';
  const cookie = /\b(?:onetrust|cookiebot|(?:cookies?(?: consent)?|consent)[ _-]*(?:banner|notice|popup|dialog|overlay|bar|settings|prompt|modal)|(?:cookie|privacy)[ _-]*consent)\b/i;

  function hidden(el: Element): boolean {
    if (el.matches('[hidden],[aria-hidden="true" i]')) return true;
    const { display, visibility, opacity, clipPath, overflow } = getComputedStyle(el);
    if (display === 'none' || visibility === 'hidden' || visibility === 'collapse' ||
        (opacity && Number(opacity) === 0) || clipPath === 'inset(100%)') return true;
    if (overflow !== 'hidden') return false;
    const { width, height } = el.getBoundingClientRect();
    return width <= 1 && height <= 1;
  }

  function boilerplate(el: Element): boolean {
    return el.matches(chrome) || ['id', 'class', 'aria-label', 'data-testid'].some(name =>
      cookie.test(attr(el, name).replace(/([a-z0-9])([A-Z])/g, '$1 $2')));
  }

  function parent(el: Element): Element | null {
    return el.parentElement ?? (el.getRootNode() as ShadowRoot).host ?? null;
  }

  function hasVisibleText(el: Element): boolean {
    const { fontSize, color } = getComputedStyle(el);
    return fontSize !== '0px' && color !== 'transparent' &&
      !/^(?:rgba\(.*,\s*0(?:\.0+)?\s*\)|[^()]+\(.*\/\s*0(?:\.0+)?%?\s*\))$/.test(color);
  }

  function controlValue(el: HTMLInputElement | HTMLTextAreaElement): string {
    if (el.matches('input[type="password" i],input[type="hidden" i]')) return '';
    if (['name', 'id', 'autocomplete', 'aria-label', 'placeholder'].some(name => isSecret(attr(el, name)))
      || Array.from(el.labels ?? []).some(label => isSecret(label.textContent ?? ''))
      || attr(el, 'aria-labelledby').split(/\s+/).some(id =>
        !!id && isSecret((el.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? ''))) return '';
    return el.value;
  }

  function collect(root: Node): Content {
    const links: Link[] = [];
    const seen = new Set<string>();
    let room = maxChars;
    let truncated = false;
    let keepNav = whole;
    for (let el = root.nodeType === 1 ? root as Element : root.parentElement; el; el = parent(el)) {
      if (--remaining < 0) return { text: '', links, truncated: true };
      if (hidden(el) || el.matches(skip)) return { text: '', links };
      if (boilerplate(el)) {
        if (!scoped) return { text: '', links };
        keepNav = true;
      }
    }

    function takeText(value: string) {
      const text = value.slice(0, room);
      truncated ||= text.length < value.length;
      room -= text.length;
      return space(text);
    }

    function canWalk(): boolean {
      if (remaining > 0 && room > 0) return true;
      truncated = true;
      return false;
    }

    function walk(node: Node, out: string[], depth: number, inline = false): void {
      remaining--;
      if (depth > MAX_DEPTH) {
        truncated = true;
        return;
      }
      if (node.nodeType === 3) {
        const el = node.parentElement;
        if (el && hasVisibleText(el)) out.push(takeText(node.nodeValue ?? ''));
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      if (el.matches(skip) || hidden(el) || (!keepNav && boilerplate(el))) return;
      const tag = el.tagName;
      if (el.matches('input,textarea')) {
        if (hasVisibleText(el)) out.push('\0', takeText(controlValue(el as HTMLInputElement | HTMLTextAreaElement)), '\0');
        return;
      }
      if (tag === 'BR') {
        out.push(inline ? ' ' : '\n');
        return;
      }
      if (tag === 'TR' && !inline) {
        const values: string[] = [];
        for (const cell of el.children) {
          if (!canWalk()) break;
          if (!cell.matches('td,th') || hidden(cell)) { remaining--; continue; }
          const parts: string[] = [];
          walk(cell, parts, depth + 1, true);
          values.push(flatText(parts));
        }
        if (values.some(Boolean)) out.push('\n', values.join(' | '), '\n');
        return;
      }

      const heading = /^H([1-6])$/.exec(tag);
      const block = !inline && /^(?:ADDRESS|ARTICLE|BLOCKQUOTE|DD|DIV|DL|DT|FIGCAPTION|FIGURE|HEADER|LI|MAIN|OL|P|PRE|SECTION|TABLE|UL|H[1-6])$/.test(tag);
      const item = tag === 'LI';
      const sep = item ? '\n' : '\n\n';
      if (block) out.push(sep);
      const link = el.matches('a[href]');
      if (link) out.push('\0');
      const start = out.length;
      for (const child of el.childNodes) {
        if (!canWalk()) break;
        const list = child.nodeType === 1 && (child as Element).matches('ul,ol');
        walk(child, out, depth + 1, inline || !!heading || (item && !list));
      }
      if (link) {
        const href = links.length < MAX_LINKS && (el as HTMLAnchorElement).href;
        if (href && !seen.has(href)) {
          seen.add(href);
          links.push({ href, text: flatText(out, start) ||
            (hasVisibleText(el) ? norm(attr(el, 'aria-label').slice(0, maxChars)) : '') });
        }
        out.push('\0');
      }
      if (!inline && (heading || item) && flatText(out, start)) {
        out.splice(start, 0, heading ? `${'#'.repeat(Number(heading[1]))} ` : '- ');
      }
      if (block) out.push(sep);
    }

    const out: string[] = [];
    if (canWalk()) walk(root, out, 0);
    const text = unmark(out.join('')).split('\n').map(norm).join('\n').trim().replace(/\n{3,}/g, '\n\n');
    return { text, links, truncated };
  }

  const wrap = (content: Content): Article => ({ url: location.href, title: document.title, ...content });
  if (scoped) return wrap(collect(this as Node));
  if (!whole) for (const candidate of document.querySelectorAll('main,article,[role="main"]')) {
    if (remaining <= 0) break;
    const content = collect(candidate);
    if (norm(content.text.replace(/^(?:#{1,6}|-) /gm, '')).length >= 80) return wrap(content);
  }
  return wrap(document.body ? collect(document.body) : { text: '', links: [] });
}
const ARTICLE_FN = pageFunction(extractArticle, secretNameSource());

async function readWorld(tab: TabSession, target: Target, frameId: string): Promise<number> {
  tab.check();
  const id = await isolatedWorld(target, frameId);
  if (!id) throw new Error('ISOLATED_WORLD_UNAVAILABLE');
  tab.check();
  return id;
}

async function readScope(tab: TabSession, scope: string, limit: number): Promise<Article> {
  const { backendNodeId, frameId, frameKey, loaderId } = lookupRef(tab.tabId, scope);
  try {
    const target = tab.target(frameKey);
    const frame = frameAt(await frameTree(target), frameId);
    if (!frame || (loaderId && frame.loaderId && loaderId !== frame.loaderId)) throw stale();
    const world = await readWorld(tab, target, frame.id);
    const objectId = await domObject(target, backendNodeId, world);
    if (!objectId) throw stale();
    try {
      tab.check();
      const { result, exceptionDetails: error } = await callPage<Article>(
        target, { objectId }, ARTICLE_FN, [{ value: true }, { value: limit }],
      );
      if (error || !result?.value) throw stale();
      return result.value;
    } finally {
      await releaseObject(target, objectId);
    }
  } catch {
    tab.check();
    throw stale();
  }
}

function stale(): Error {
  return new Error('REF_STALE');
}

const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

async function readDoc(tab: TabSession, limit: number, whole = false): Promise<Article> {
  const expr = pageCall(ARTICLE_FN, false, limit, whole);
  async function readFrame(target: Target, id: string): Promise<Article> {
    return await evaluate(target, expr, await readWorld(tab, target, id)) as Article;
  }

  const { root } = tab;
  const tree = await frameTree(root);
  const main = await readFrame(root, tree.frame.id);
  if (!whole && hasWords(main.text)) return main;
  const frames = await listTabFrames(tab, 13, { root: tree });
  for (const { frame, target } of frames.slice(1)) {
    try {
      const doc = await readFrame(target, frame.id);
      if (doc.text) {
        main.text += (main.text ? '\n\n' : '') + doc.text;
        main.links.push(...doc.links);
      }
      if (doc.truncated) main.truncated = true;
    } catch { tab.check(); /* A child may detach after enumeration. */ }
  }
  return main;
}

function safeArticleUrl(raw: string): string {
  let url: URL;
  try { url = new URL(redactUrl(raw)); } catch { return ''; }
  const { protocol } = url;
  if (/^(mailto|tel):$/.test(protocol)) return protocol;
  if (!/^(https?|file):$/.test(protocol)) return '';
  function part(value: string, query = false): string {
    let decoded: string;
    try { decoded = decodeURIComponent(query ? value.replace(/\+/g, ' ') : value); } catch { return encodeURIComponent(REDACTED); }
    const redacted = redactSensitiveText(decoded);
    return redacted === decoded ? value : encodeURIComponent(redacted);
  }
  url.pathname = url.pathname.replace(/[^/]+/g, value => part(value));
  if (url.search) url.search = url.search.slice(1).replace(/[^=&]+/g, value => part(value, true));
  if (url.hash) url.hash = part(url.hash.slice(1));
  return url.href;
}

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').toLowerCase();
const hasAllWords = (text: string, query: string) => {
  const folded = fold(text);
  return fold(query).split(' ').filter(Boolean).every(word => folded.includes(word));
};

const LINE_ROOM = 300;
const AROUND = 120;

// Some pages put a whole list on one line: a long line keeps only the text around each match.
function excerpt(line: string, folded: string, needles: string[]): string {
  if (line.length <= LINE_ROOM) return line;
  const spans: [number, number][] = [];
  for (const needle of needles) {
    for (let at = folded.indexOf(needle); at !== -1 && spans.length < 20; at = folded.indexOf(needle, at + needle.length)) {
      spans.push([Math.max(0, at - AROUND), Math.min(line.length, at + needle.length + AROUND)]);
    }
  }
  if (!spans.length) return line.slice(0, LINE_ROOM) + '…';
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const span of spans) {
    const previous = merged.at(-1);
    if (previous && span[0] <= previous[1]) previous[1] = Math.max(previous[1], span[1]);
    else merged.push(span);
  }
  return merged.map(([start, end]) => (start > 0 ? '…' : '') + line.slice(start, end) + (end < line.length ? '…' : '')).join(' ');
}

/** Lines holding the phrase (or, failing that, all its words), each with one line of context; gaps marked with "…". */
function searchLines(text: string, query: string): { text: string; matches: number } {
  const lines = text.split('\n').filter(line => line.trim());
  const folded = lines.map(fold);
  const phrase = fold(query).trim();
  let needles = [phrase];
  let hits = folded.flatMap((line, i) => line.includes(phrase) ? [i] : []);
  const words = phrase.split(' ').filter(Boolean);
  if (!hits.length && words.length > 1) {
    needles = words;
    hits = folded.flatMap((line, i) => words.every(word => line.includes(word)) ? [i] : []);
  }
  const hitSet = new Set(hits);
  const keep = new Set<number>();
  for (const i of hits) for (let j = Math.max(0, i - 1); j <= Math.min(lines.length - 1, i + 1); j++) keep.add(j);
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
  const size = Math.trunc(opts.maxChars ?? 15_000);
  const limit = clampNumber(Number.isNaN(size) ? 15_000 : size, 500, 50_000);
  const { scope } = opts;
  const search = opts.search?.trim() || undefined;
  // A search reads the whole page at the largest size, then keeps only the matching lines.
  const readLimit = search ? 50_000 : limit;
  const doc = scope === undefined ? await readDoc(tab, readLimit, search !== undefined) : await readScope(tab, scope, readLimit);
  tab.check();
  const secrets = new Set([doc.url, ...doc.links.map(link => link.href)]
    .flatMap(extractUrlSecrets).flatMap(value => [value, encodeURIComponent(value)]));
  const pattern = secrets.size ? new RegExp([...secrets].sort((a, b) => b.length - a.length)
    .map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g') : null;
  const scrub = (value: string) => pattern ? value.replace(pattern, REDACTED) : value;
  const page = redactSensitiveText(scrub(doc.text), { preserveNewlines: true }).replace(/\n(?:[ \t]*\n){2,}/g, '\n\n').trim();
  const found = search === undefined ? undefined : searchLines(page, search);
  const text = found ? found.text : page;
  const result: ReadPageResult = {
    url: safeArticleUrl(doc.url), title: redactSensitiveText(scrub(doc.title)),
    text: text.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '').trimEnd(), truncated: !!doc.truncated || text.length > limit,
    wordCount: text.split(/\s+/).filter(hasWords).length,
    ...(found ? { matches: found.matches } : {}),
  };
  if (opts.includeLinks !== false) {
    const seen = new Set<string>();
    result.links = [];
    for (const { href: raw, text } of doc.links) {
      const href = safeArticleUrl(raw);
      if (!href || seen.has(href) || (search !== undefined && !hasAllWords(text, search))) continue;
      seen.add(href);
      result.links.push({ href, text: redactSensitiveText(scrub(text)) });
      if (seen.size === 50) break;
    }
  }
  return result;
}
