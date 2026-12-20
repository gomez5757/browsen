import type { Article, Content, Link } from '../mv3/page-read.js';

export function extractArticle(this: Node | void, isSecret: (name: string) => boolean, scoped: boolean, limit: number, whole = false): Article | null {
  const doc = document, cs = getComputedStyle;
  if (scoped && (!this || this.ownerDocument !== doc || !this.isConnected)) return null;
  const maxC = Math.min(limit * 4, 200_000);
  let rem = 25_000;
  const sp = (t: string) => t.replace(/\s+/g, ' '), norm = (t: string) => sp(t).trim();
  const unm = (t: string) => t.replace(/(?<=[\p{L}\p{M}\p{N}_])\0+(?=[\p{L}\p{M}\p{N}_])/gu, ' ').replace(/\0/g, '');
  const flat = (p: string[], s?: number) => norm(unm(p.slice(s).join('')));
  const ga = (e: Element, n: string) => e.getAttribute(n) ?? '', ma = (e: Element, s: string) => e.matches(s);
  const skip = 'script,style,noscript,template,svg,iframe,frame';
  const chrome = 'nav,footer,aside,[role=navigation],[role=contentinfo],[role=complementary]';
  const cookie = /\b(?:onetrust|cookiebot|(?:cookies?(?: consent)?|consent)[ _-]*(?:banner|notice|popup|dialog|overlay|bar|settings|prompt|modal)|(?:cookie|privacy)[ _-]*consent)\b/i;
  const zeroA = /^(?:rgba\(.*,\s*0(?:\.0+)?\s*\)|[^()]+\(.*\/\s*0(?:\.0+)?%?\s*\))$/;
  const vis = (e: Element): [boolean, boolean] => {
    if (ma(e, '[hidden],[aria-hidden=true i]')) return [true, false];
    const s = cs(e);
    if (s.display === 'none' || /hidden|collapse/.test(s.visibility) || (s.opacity && !+s.opacity) || s.clipPath === 'inset(100%)') return [true, false];
    if (s.overflow === 'hidden') { const r = e.getBoundingClientRect(); if (r.width <= 1 && r.height <= 1) return [true, false]; }
    return [false, s.fontSize !== '0px' && s.color !== 'transparent' && !zeroA.test(s.color)];
  };
  const boil = (e: Element) => ma(e, chrome) || ['id', 'class', 'aria-label', 'data-testid'].some(n => cookie.test(ga(e, n).replace(/([a-z0-9])([A-Z])/g, '$1 $2')));
  const ctrl = (e: HTMLInputElement | HTMLTextAreaElement) =>
    ma(e, 'input[type=password i],input[type=hidden i]')
      || ['name', 'id', 'autocomplete', 'aria-label', 'placeholder'].some(n => isSecret(ga(e, n)))
      || [...(e.labels ?? [])].some(l => isSecret(l.textContent ?? ''))
      || ga(e, 'aria-labelledby').split(/\s+/).some(id => !!id && isSecret((e.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? ''))
      ? '' : e.value;
  const collect = (root: Node): Content => {
    const links: Link[] = [], seen = new Set<string>();
    let room = maxC, cut = false, nav = whole;
    for (let e = root.nodeType === 1 ? root as Element : root.parentElement; e; e = e.parentElement ?? (e.getRootNode() as ShadowRoot).host ?? null) {
      if (--rem < 0) return { text: '', links, truncated: true };
      if (vis(e)[0] || ma(e, skip)) return { text: '', links };
      if (boil(e)) { if (!scoped) return { text: '', links }; nav = true; }
    }
    const take = (v: string, ln = false) => {
      const t = v.slice(0, room); cut ||= t.length < v.length; room -= t.length;
      return ln ? t.replace(/[^\S\n]+/g, ' ') : sp(t);
    };
    const can = () => rem > 0 && room > 0 ? true : (cut = true, false);
    const walk = (nd: Node, out: string[], d: number, inl = false, ok = true): void => {
      rem--;
      if (d > 64) { cut = true; return; }
      if (nd.nodeType === 3) { if (ok && nd.parentElement) out.push(take(nd.nodeValue ?? '')); return; }
      if (nd.nodeType !== 1) return;
      const e = nd as Element;
      if (ma(e, skip) || (!nav && boil(e))) return;
      const [h0, vt] = vis(e);
      if (h0) return;
      const tag = e.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') {
        if (vt || (tag === 'TEXTAREA' && ((e as HTMLTextAreaElement).readOnly || ga(e, 'aria-readonly') === 'true'))) {
          out.push('\0', take(ctrl(e as HTMLInputElement), tag === 'TEXTAREA'), '\0');
        }
        return;
      }
      if (tag === 'BR') { out.push(inl ? ' ' : '\n'); return; }
      if (tag === 'TR' && !inl) {
        const vs: string[] = [];
        for (const c of e.children) {
          if (!can()) break;
          if (!ma(c, 'td,th') || vis(c)[0]) { rem--; continue; }
          const ps: string[] = []; walk(c, ps, d + 1, true, vt); vs.push(flat(ps));
        }
        if (vs.some(Boolean)) out.push('\n', vs.join(' | '), '\n');
        return;
      }
      const hd = /^H([1-6])$/.exec(tag), li = tag === 'LI', sep = li ? '\n' : '\n\n';
      const blk = !inl && /^(?:ADDRESS|ARTICLE|BLOCKQUOTE|DD|DIV|DL|DT|FIGCAPTION|FIGURE|HEADER|LI|MAIN|OL|P|PRE|SECTION|TABLE|UL|H[1-6])$/.test(tag);
      if (blk) out.push(sep);
      const lnk = ma(e, 'a[href]');
      if (lnk) out.push('\0');
      const st = out.length, sl = tag === 'SLOT' ? (e as HTMLSlotElement).assignedNodes() : [];
      for (const ch of e.shadowRoot?.childNodes ?? (sl.length ? sl : e.childNodes)) {
        if (!can()) break;
        walk(ch, out, d + 1, inl || !!hd || (li && !(ch.nodeType === 1 && ma(ch as Element, 'ul,ol'))), vt);
      }
      if (lnk) {
        const href = links.length < 250 && (e as HTMLAnchorElement).href;
        if (href && !seen.has(href)) { seen.add(href); links.push({ href, text: flat(out, st) || (vt ? norm(ga(e, 'aria-label').slice(0, maxC)) : '') }); }
        out.push('\0');
      }
      if (!inl && (hd || li) && flat(out, st)) out.splice(st, 0, hd ? `${'#'.repeat(+hd[1]!)} ` : '- ');
      if (blk) out.push(sep);
    };
    const out: string[] = [];
    if (can()) walk(root, out, 0, false, root.nodeType === 1 ? vis(root as Element)[1] : root.parentElement ? vis(root.parentElement)[1] : true);
    return { text: unm(out.join('')).split('\n').map(norm).join('\n').trim().replace(/\n{3,}/g, '\n\n'), links, truncated: cut };
  };
  const wrap = (c: Content): Article => ({ url: location.href, title: doc.title, ...c });
  if (scoped) return wrap(collect(this as Node));
  if (!whole) for (const e of doc.querySelectorAll('main,article,[role=main]')) {
    if (rem <= 0) break;
    const c = collect(e);
    if (norm(c.text.replace(/^(?:#{1,6}|-) /gm, '')).length >= 80) return wrap(c);
  }
  return wrap(doc.body ? collect(doc.body) : { text: '', links: [] });
}
