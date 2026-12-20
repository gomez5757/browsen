import type { CardText } from '../mv3/handover-card.js';
import type { Snapshot, TabAction } from '../mv3/live-exec.js';
import type { FetchResult, FrameTable, TableScan } from '../mv3/page-data.js';
import type { Candidate } from '../mv3/page-fields.js';
import type { Article, Content, Link } from '../mv3/page-read.js';
import type { DecoratedPage, Decorations } from '../mv3/page-screenshot.js';
import type { WebmcpCallResult, WebmcpListResult } from './webmcp.js';

type SecretFn = (v: string) => boolean;
type JsonRecord = Record<string, unknown>;
type Annotations = Partial<Record<'readOnlyHint' | 'consequentialHint' | 'untrustedContentHint' | 'debugging', boolean>>;
type McpTool = { name: string; title?: string; description?: string; inputSchema?: unknown; annotations?: Annotations; source?: Window };
type ModelContext = { getTools(): Promise<McpTool[]>; executeTool(tool: McpTool, input: object, options: { signal: AbortSignal }): Promise<unknown> };
type LegacyContext = { listTools(): McpTool[]; executeTool(name: string, input: string): Promise<unknown> };
type CallGuard = { url: string; timeOrigin: number; readOnly: boolean; consequential: boolean; title: string };

export function toolOp(this: unknown, op: number, ...a: unknown[]): unknown {
  const G = globalThis as unknown as Record<string, unknown>, D = G.document as Document, L = G.location as Location, DE = D?.documentElement;
  const PF = G.performance as Performance, { min, max, round: rnd } = Math, J = JSON.stringify, OA = Object.assign, AF = Array.from, isF = Number.isFinite;
  const CS = (e: Element) => getComputedStyle(e), mp = <K, V>() => new Map<K, V>(), st = <T>(v?: Iterable<T>) => new Set<T>(v);
  const gr = (e: Element, n: string) => e.getAttribute(n), ga = (e: Element, n: string) => gr(e, n) ?? '', ag = (e: Element, n: string) => ga(e, 'aria-' + n), aL = (e: Element) => ag(e, 'label');
  const ha = (e: Element, n: string) => e.hasAttribute(n), sa = (e: Element, n: string, v: string) => e.setAttribute(n, v), ra = (e: Element, n: string) => e.removeAttribute(n);
  const ma = (e: Element, s: string) => e.matches(s), rc = (e: Element) => e.getBoundingClientRect(), posR = (r: DOMRect) => r.width > 0 && r.height > 0;
  const co = <T extends Element = Element>(e: Element, s: string) => e.closest<T>(s), nes = (e: Element) => e.nextElementSibling;
  const qs = <T extends Element = Element>(r: ParentNode, s: string) => r.querySelector<T>(s), qa = <T extends Element = Element>(r: ParentNode, s: string) => [...r.querySelectorAll<T>(s)];
  const mk = (t: string, c?: string, tx?: string, d = D) => { const e = d.createElement(t); if (c) e.className = c; if (tx) e.textContent = tx; return e; };
  const cssEl = (t: string, s: string, tx?: string) => { const e = mk(t, '', tx); (e as HTMLElement).style.cssText = s; return e; };
  const sh = (e: Element) => e.attachShadow({ mode: 'closed' }), BD = () => D.body ?? DE, AC = () => new AbortController(), raf = (f: FrameRequestCallback) => requestAnimationFrame(f);
  const sp = (t: string) => t.replace(/\s+/g, ' '), tr = (t?: string | null) => t ? t.trim() : '', cl = (t?: string | null) => t ? tr(sp(t)) : '';
  const sl = <T extends string | unknown[]>(t: T, n: number) => t.slice(0, n) as T, lc = (t: string) => t.toLowerCase();
  const tc = (n: Node | null | undefined) => n?.textContent ?? '', it = (e: Element) => (e as HTMLElement).innerText ?? '';
  const pe = (n: Node) => n.parentElement, sr = (e: Element) => e.shadowRoot, rn = (n: Node) => n.getRootNode(), ic = (n: Node) => n.isConnected;
  const tn = (e: Element) => e.tagName, ln = (e: Element) => e.localName, od = (n: Node) => n.ownerDocument, nt = (n: Node) => n.nodeType, isE = (n: Node) => nt(n) === 1;
  const isH = (n: unknown): n is HTMLElement => n instanceof HTMLElement, ice = (e: Element) => (e as HTMLElement).isContentEditable, dis = (e: Element) => ma(e, ':disabled');
  const gcr = (e: Element) => e.getClientRects(), on = (t: EventTarget, e: string, f: EventListener, o?: AddEventListenerOptions) => t.addEventListener(e, f, o);
  const onR = (f: () => void, o?: AddEventListenerOptions) => D.readyState === 'loading' ? on(D, 'DOMContentLoaded', f, { once: true, ...o }) : f();
  const imp = (s: string) => s.replace(/;|$/g, '!important;'), isS = (v: unknown): v is string => typeof v === 'string', sOr = (v: unknown) => isS(v) ? v : '';
  const par = (e: Element) => pe(e) ?? (rn(e) as ShadowRoot).host ?? null, lbls = (e: Element) => [...((e as HTMLInputElement).labels ?? [])];
  const ariaEls = (e: Element) => cl(ag(e, 'labelledby')).split(' ').map(id => id ? (rn(e) as Document).getElementById(id) : null).filter((x): x is HTMLElement => !!x);
  const secFld = (e: Element, fn: SecretFn, fs: string[]) => fs.some(f => fn(ga(e, f))) || lbls(e).some(l => fn(tc(l))) || ariaEls(e).some(l => fn(tc(l)));
  const hid = (s: CSSStyleDeclaration) => s.display === NO || /hidden|collapse/.test(s.visibility) || (!!s.opacity && !+s.opacity), isCt = (s: CSSStyleDeclaration) => s.display === 'contents';
  const tw = (r: Node, m: number) => D.createTreeWalker(r, m), spl = (s: string) => s.split(','), ge = (t: string) => PF.getEntriesByType?.(t) ?? [];
  const pr = <T>(f: (r: (v: T) => void) => void) => new Promise<T>(f), sT = G.setTimeout as typeof setTimeout, cT = G.clearTimeout as typeof clearTimeout, esc = (s: string) => CSS.escape(s);
  const cleanUrl = (raw: string, base?: string) => {
    try { const u = new URL(raw, base); return u.origin === 'null' ? u.protocol : u.protocol === 'blob:' ? 'blob:' + u.origin : u.origin + u.pathname.replace(/;[^/]*/g, ''); }
    catch { return ''; }
  };
  const vp = () => {
    const n0 = (v: unknown) => typeof v === 'number' ? v : 0;
    return {
      url: location.href, vw: +(DE?.clientWidth || n0(typeof innerWidth < 'u' && innerWidth)) || 0,
      vh: +(DE?.clientHeight || n0(typeof innerHeight < 'u' && innerHeight)) || 0,
      sx: n0(typeof scrollX < 'u' && scrollX), sy: n0(typeof scrollY < 'u' && scrollY),
      dpr: typeof devicePixelRatio === 'number' && isF(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1,
    };
  };
  const IN = 'INPUT', TA = 'TEXTAREA', SE = 'SELECT', PW = 'password', HI = 'hidden', VI = 'visible', NO = 'none', TR = 'true', BU = 'button', LB = 'label', ST = 'style', DV = 'div', AH = 'aria-hidden', AHREF = 'a[href]';
  const SKIP = 'script,style,noscript,template,svg', FLD = spl('name,id,autocomplete,aria-label,placeholder,title');
  const BTN_SEL = 'button,input[type=submit],input[type=button],[role=button]', CV = { opacityProperty: true, visibilityProperty: true };
  const BTN_T = /^(?:button|image|submit|reset)$/, CHK_T = /^(?:checkbox|radio)$/, HF = /^(?:hidden|file)$/i;
  const ALL = 'all:initial;position:', PN = 'pointer-events:none', ZI = 'z-index:2147483647';

  switch (op) {
    case 0: return vp();
    case 1: {
      const [isSecret, priv, { attribute: mark, mask, refs, closedCount = 0, maxWidth }, ...nodes] = a as [SecretFn, SecretFn, Decorations, ...Node[]];
      const undo: (() => void)[] = [], frames: [HTMLIFrameElement, Document, string | undefined][] = [], win = G as unknown as EventTarget;
      let count = 0;
      const markEl = (e: Element) => { const p = gr(e, mark); undo.push(() => p === null ? ra(e, mark) : sa(e, mark, p)); sa(e, mark, ''); };
      const restore = () => {
        cT(tm); removeEventListener('pagehide', restore); delete G[mark];
        for (let i = undo.length; i--;) undo[i]!();
        return frames.some(([e, d, h]) => !ic(e) || e.contentDocument !== d || d.location?.href !== h) ? null : L.href;
      };
      const tm = sT(restore, 60_000);
      G[mark] = restore; on(win, 'pagehide', restore, { once: true });
      const pw = 'input[type="password" i]', failM = (): never => { throw new Error('SCREENSHOT_MASK_FAILED'); }, TP = 'transition-property', OP = 'opacity';
      const sens = (v: string) => isSecret(v) || priv(v), named = (e: Element) => secFld(e, sens, FLD), gpv = (s: CSSStyleDeclaration, p: string) => s.getPropertyValue(p);
      const hide = (e: Element, prop: string, val: string) => {
        const s = (e as HTMLElement).style, had = ha(e, ST);
        for (const [n, v] of [[TP, NO], [prop, val]] as const) {
          const prev = gpv(s, n), p = s.getPropertyPriority(n);
          undo.push(() => { prev ? s.setProperty(n, prev, p) : s.removeProperty(n); if (!had && !s.length) ra(e, ST); });
          s.setProperty(n, v, 'important');
        }
        if (gpv(CS(e), prop) !== val && gcr(e).length) failM();
      };
      const visit = (root: Document | ShadowRoot) => {
        const d = od(root) ?? root as Document, masked: Element[] = [];
        let sheet: HTMLStyleElement | undefined;
        for (const e of qa(root, '*')) {
          if (sr(e)) visit(sr(e)!);
          let mf = false;
          if (ic(e) && ma(e, 'iframe,frame')) {
            let ch: Document | null = null;
            try { ch = (e as HTMLIFrameElement).contentDocument; } catch { mf = true; }
            if (ch?.documentElement) { frames.push([e as HTMLIFrameElement, ch, ch.location?.href]); visit(ch); }
            else if (!mf) mf = ha(e, 'src') || posR(rc(e));
          }
          const inp = ma(e, 'input,textarea'), ed = ma(e, '[contenteditable=""],[contenteditable="true" i],[contenteditable="plaintext-only" i]');
          const img = ma(e, 'img,svg') && spl('alt,aria-label,title,src').some(n => sens(ga(e, n)));
          const cc = ma(e, 'canvas') && posR(rc(e)) ? CS(e) : 0, cv = !!cc && cc.visibility === VI && +cc.opacity > 0;
          if (!mf && !img && !cv && !ma(e, pw) && !((inp || ed) && named(e))) {
            const v = inp ? (e as HTMLInputElement).value
              : ed || (!e.childElementCount && !ma(e, 'script,style,title')) || ma(e, 'td,th,[role="cell"],[role="gridcell"]') ? tc(e) : '';
            if (!v || !priv(v)) continue;
          }
          if (!sheet) {
            const s = sheet = mk(ST, '', `[${mark}]{${imp(`${TP}:${NO};${OP}:0;visibility:${HI}`)}}`, d) as HTMLStyleElement;
            undo.push(() => s.remove());
            ('documentElement' in root ? root.head ?? root.documentElement : root).append(s);
          }
          markEl(e); masked.push(e);
        }
        for (const e of masked) { const c = CS(e), ct = isCt(c), p = ct ? 'visibility' : OP, v = ct ? HI : '0'; if (gpv(c, p) !== v) hide(e, p, v); }
        count += masked.length;
      };
      const okAnn = (e: Element): boolean => {
        if (!ic(e) || od(e) !== D) return false;
        for (let n: Element | null = e; n; n = par(n)) if (n.getAttributeNames().some(x => x.startsWith('data-browsen-mask-')) || (n === e && named(n)) || ma(n, pw)) return false;
        const { value } = e as HTMLInputElement;
        return !sens(tc(e)) && !(isS(value) && priv(value)) && !priv(ga(e, 'href')) && !/hidden|collapse/.test(CS(e).visibility);
      };
      const v = vp();
      try {
        if (mask) visit(D);
        for (const nd of nodes.splice(refs.length, closedCount)) {
          if (!isE(nd) || !ic(nd)) failM();
          const e = nd as Element, ct = isCt(CS(e));
          hide(e, ct ? 'display' : OP, ct ? NO : '0'); markEl(e); count++;
        }
        let annotatedCount = 0;
        if (nodes.length) {
          const abs = imp(ALL + 'absolute;' + PN), ov = cssEl(DV, abs + imp(`left:0;top:0;width:0;height:0;${ZI}`));
          sa(ov, AH, TR);
          const bg = sh(ov);
          undo.push(() => ov.remove()); DE.append(ov);
          const o = rc(ov), px = maxWidth && v.vw > maxWidth ? min(22, max(11, rnd(11 * v.vw / maxWidth))) : 11;
          for (let i = 0; i < nodes.length; i++) {
            const nd = nodes[i]!, ref = refs[i];
            if (!ref || !/^e\d+$/.test(ref) || !isE(nd) || !okAnn(nd as Element)) continue;
            const r = rc(nd as Element);
            if (posR(r)) {
              bg.append(cssEl('span', abs + imp(`padding:1px 3px;border-radius:3px;color:#fff;background:#143d9c;font:bold ${px}px/1.3 monospace;white-space:nowrap;left:${r.left - o.left}px;top:${r.top - o.top}px`), ref));
              annotatedCount++;
            }
          }
          if (!annotatedCount) ov.remove();
        }
        return { count, annotatedCount, ...(v.vw > 0 && v.vh > 0 ? v : { url: v.url }) } as DecoratedPage;
      } catch (e) { restore(); throw e; }
    }
    case 2: {
      const listenMs = a[0] as number;
      return (async () => {
        type E = PerformanceEntry & { element?: Element | null; hadRecentInput?: boolean; value?: number; interactionId?: number };
        const obs: [PerformanceObserver, (e: E[]) => void][] = [], PO = typeof PerformanceObserver < 'u' ? PerformanceObserver : 0;
        const watch = (type: string, fn: (e: E[]) => void, dt?: number) => {
          if (!PO || !PO.supportedEntryTypes.includes(type)) return false;
          const o = new PO(l => fn(l.getEntries()));
          try { o.observe({ type, buffered: true, ...(dt !== undefined && { durationThreshold: dt }) }); obs.push([o, fn]); return true; }
          catch { o.disconnect(); return false; }
        };
        let lcp: E | undefined, cls = 0, win = 0, f = -1 / 0, l = -1 / 0, inp: number | undefined;
        watch('largest-contentful-paint', es => { for (const e of es) if (!lcp || e.startTime >= lcp.startTime) lcp = e; });
        const hasCls = watch('layout-shift', es => {
          for (const e of es) {
            if (e.hadRecentInput) continue;
            const t = e.startTime;
            if (t - l >= 1000 || t - f >= 5000) { f = t; win = 0; }
            l = t; cls = max(cls, win += e.value ?? 0);
          }
        });
        const t0 = PF.now();
        watch('event', es => { for (const e of es) if (e.interactionId && e.startTime >= t0) inp = max(inp ?? 0, e.duration); }, 16);
        try { await pr<void>(r => { sT(r, listenMs); }); for (const [o, fn] of obs) fn(o.takeRecords()); }
        finally { for (const [o] of obs) o.disconnect(); }
        const sc = (v: number | undefined, g: number, p: number) => v === undefined ? null : { value: v, rating: v <= g ? 'good' : v <= p ? 'needs-improvement' : 'poor' };
        const nav = ge('navigation')[0] as PerformanceNavigationTiming | undefined, el = lcp?.element;
        return {
          lcp: sc(lcp?.startTime, 2500, 4e3), lcpElement: el ? { tag: sl(ln(el), 40), text: sl(cl(it(el)), 40) } : null,
          cls: sc(hasCls ? +cls.toFixed(8) : undefined, .1, .25), inp: sc(inp, 200, 500),
          fcp: sc(PF.getEntriesByName('first-contentful-paint', 'paint')[0]?.startTime, 1800, 3e3),
          ttfb: sc(nav?.responseStart ? nav.responseStart - nav.startTime : undefined, 800, 1800),
        };
      })();
    }
    case 3: {
      const limit = a[0] as number, IMPS = spl('minor,moderate,serious,critical'), rules = mp<string, { id: string; impact: string; count: number; examples: { selector: string; text: string }[] }>();
      const ta = (n: Element, k: string) => tr(ga(n, k)), toks = (v: string) => tr(v).split(/\s+/).filter(Boolean);
      const rep = (id: string, m: number, n: Element) => {
        let r = rules.get(id);
        if (!r) rules.set(id, r = { id, impact: IMPS[m]!, count: 0, examples: [] });
        if (++r.count > 5) return;
        const c = n.classList[0];
        r.examples.push({ selector: sl(sl(ln(n), 24) + (n.id ? '#' + esc(sl(n.id, 32)) : '') + (c ? '.' + esc(sl(c, 24)) : ''), 80), text: sl(cl(it(n)), 40) });
      };
      const nodes: Element[] = [], roots = [tw(D, 1)], ids = mp<Node, Map<string, Element[]>>(), maxN = isF(limit) ? min(5000, max(1, limit | 0)) : 5000;
      let truncated = false;
      while (roots.length) {
        const n = roots.at(-1)!.nextNode() as Element | null;
        if (!n) { roots.pop(); continue; }
        if (nodes.length === maxN) { truncated = true; break; }
        nodes.push(n);
        if (sr(n)) roots.push(tw(sr(n)!, 1));
        if (!n.id) continue;
        const rt = rn(n), ix = ids.get(rt) ?? (ids.set(rt, mp()), ids.get(rt)!), m = ix.get(n.id);
        m ? m.push(n) : ix.set(n.id, [n]);
      }
      const idRefs = [...spl('activedescendant,controls,describedby,details,errormessage,flowto,labelledby,owns').map(s => 'aria-' + s), 'for'];
      const names = mp<Element, boolean>(), hidden = mp<Element, number>(), styles: CSSStyleDeclaration[] = [], pOf = (n: Element) => n.assignedSlot ?? par(n);
      const dTxt = (n: Element) => { for (let c = n.firstChild; c; c = c.nextSibling) if (nt(c) === 3 && tr(tc(c))) return true; return false; };
      for (let i = nodes.length; i--;) {
        const n = nodes[i]!, s = styles[i] = CS(n);
        if (ag(n, HI) === TR || s.display === NO || s.visibility !== VI) { names.delete(n); continue; }
        if (!tr(aL(n)) && !ta(n, 'alt') && !dTxt(n) && !names.get(n)) continue;
        names.set(n, true);
        const p = pOf(n);
        if (p) names.set(p, true);
      }
      type C = [number, number, number, number];
      const bgs = mp<Element, C | null>(), dups = st<Element[]>();
      const col = (v: string): C | undefined => { const m = /^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\s*\)$/.exec(v); return m ? [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 1)] : undefined; };
      const blend = (f: C, b: C): C => { const al = f[3], ia = 1 - al; return [f[0] * al + b[0] * ia, f[1] * al + b[1] * ia, f[2] * al + b[2] * ia, 1]; };
      const lum = (c: C) => [0.2126, 0.7152, 0.0722].reduce((s, w, j) => { const v = c[j]! / 255; return s + w * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); }, 0);
      if (DE && ln(DE) === 'html' && !ta(DE, 'lang')) rep('html-has-lang', 2, DE);
      let prevH = 0;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i]!, tag = ln(n), s = styles[i]!, ix = ids.get(rn(n));
        for (const ar of idRefs) for (const id of toks(ga(n, ar))) { const m = ix?.get(id); if (m && m.length > 1) dups.add(m); }
        const p = pOf(n), bits = +(ag(n, HI) === TR) | (+ha(n, 'inert') << 1) | (+(+s.opacity < 1) << 2) | ((p && hidden.get(p)) || 0);
        hidden.set(n, bits);
        const behind = p ? bgs.get(p) : undefined, bg = col(s.backgroundColor);
        const bkg = s.backgroundImage !== NO || (bits & 4) || !bg ? null : bg[3] === 1 ? bg : behind === null ? null : blend(bg, behind ?? [255, 255, 255, 1]);
        bgs.set(n, bkg);
        if (s.visibility !== VI || (!gcr(n).length && !isCt(s)) || (bits & 2)) continue;
        const ti = gr(n, 'tabindex'), d = dis(n);
        if (ti !== null && +ti > 0) rep('tabindex', 2, n);
        if ((bits & 1) && !d && ((n as HTMLElement).tabIndex >= 0 || ice(n) || /^[-+]?\d+$/.test(tr(ti)))) rep('aria-hidden-focus', 2, n);
        if (bits & 1) continue;
        const role = toks(ga(n, 'role'))[0], title = ta(n, 'title');
        const named = !!(tr(aL(n)) || title || toks(ag(n, 'labelledby')).some(id => ix?.get(id)?.some(l => tr(tc(l)) || tr(aL(l)))) || lbls(n).some(l => names.get(l)));
        const cn = named || names.get(n), inp = n as HTMLInputElement, itype = inp.type, bt = tag === 'input' && BTN_T.test(itype);
        if (tag === 'img' && !ha(n, 'alt') && !named && role !== 'presentation' && role !== NO) rep('image-alt', 3, n);
        if (tag === BU || role === BU || bt) {
          if (!cn && !(bt && (itype === 'image' ? ta(n, 'alt') : itype === BU ? tr(inp.value) : tr(inp.value) || !ha(n, 'value')))) rep('button-name', 3, n);
        } else if (role === 'link' || (/^a(?:rea)?$/.test(tag) && ha(n, 'href'))) {
          if (!cn && !ta(n, 'alt')) rep('link-name', 2, n);
        } else if (/^(?:input|textarea|select)$/.test(tag) || /^(?:combobox|textbox|listbox|slider|spinbutton|checkbox|radio|switch)$/.test(role ?? '')) {
          if (!named && itype !== HI) rep(LB, 3, n);
        }
        if (tag === 'iframe' && !title) rep('frame-title', 2, n);
        const h = role === 'heading' ? +ag(n, 'level') || 2 : /^h[1-6]$/.test(tag) ? +tag[1]! : 0;
        if (h) { if (!cn) rep('empty-heading', 0, n); if (prevH && h > prevH + 1) rep('heading-order', 1, n); prevH = h; }
        const fg = !d && dTxt(n) && col(s.color);
        if (fg && fg[3] > 0 && bkg) {
          const l1 = lum(blend(fg, bkg)), l2 = lum(bkg);
          if ((max(l1, l2) + 0.05) / (min(l1, l2) + 0.05) < (parseFloat(s.fontSize) >= (+s.fontWeight >= 700 ? 56 / 3 : 24) ? 3 : 4.5)) rep('color-contrast', 2, n);
        }
      }
      for (const m of dups) for (const n of m.slice(1)) rep('duplicate-id-aria', 3, n);
      return { scanned: nodes.length, truncated, rules: [...rules.values()] };
    }
    case 4: {
      const [isSecret, scoped, limit, whole = false] = a as [SecretFn, boolean, number, boolean?], selfNode = this as Node | undefined;
      if (scoped && (!selfNode || od(selfNode) !== D || !ic(selfNode))) return null;
      const maxC = min(limit * 4, 200_000);
      let rem = 25_000;
      const unm = (t: string) => t.replace(/(?<=[\p{L}\p{M}\p{N}_])\0+(?=[\p{L}\p{M}\p{N}_])/gu, ' ').replace(/\0/g, '');
      const flat = (p: string[], s?: number) => cl(unm(p.slice(s).join('')));
      const skip = SKIP + ',iframe,frame', chrome = 'nav,footer,aside,[role="navigation"],[role="contentinfo"],[role="complementary"]';
      const cookie = /\b(?:onetrust|cookiebot|(?:cookies?(?: consent)?|consent)[ _-]*(?:banner|notice|popup|dialog|overlay|bar|settings|prompt|modal)|(?:cookie|privacy)[ _-]*consent)\b/i;
      const zeroA = /^(?:rgba\(.*,\s*0(?:\.0+)?\s*\)|[^()]+\(.*\/\s*0(?:\.0+)?%?\s*\))$/, BAD_VIS: [boolean, boolean] = [true, false];
      const vis = (e: Element): [boolean, boolean] => {
        if (ma(e, '[hidden],[aria-hidden="true" i]')) return BAD_VIS;
        const s = CS(e);
        if (hid(s) || s.clipPath === 'inset(100%)') return BAD_VIS;
        if (s.overflow === HI) { const r = rc(e); if (r.width <= 1 && r.height <= 1) return BAD_VIS; }
        return [false, s.fontSize !== '0px' && s.color !== 'transparent' && !zeroA.test(s.color)];
      };
      const boil = (e: Element) => ma(e, chrome) || spl('id,class,aria-label,data-testid').some(n => cookie.test(ga(e, n).replace(/([a-z0-9])([A-Z])/g, '$1 $2')));
      const ctrl = (e: HTMLInputElement | HTMLTextAreaElement) =>
        ma(e, 'input[type="password" i],input[type="hidden" i]') || secFld(e, isSecret, sl(FLD, 5)) ? '' : e.value;
      const collect = (root: Node): Content => {
        const links: Link[] = [], seen = st<string>(), empty = (truncated?: true): Content => ({ text: '', links, ...(truncated && { truncated }) });
        let room = maxC, cut = false, nav = whole;
        for (let e = isE(root) ? root as Element : pe(root); e; e = par(e)) {
          if (--rem < 0) return empty(true);
          if (vis(e)[0] || ma(e, skip)) return empty();
          if (boil(e)) { if (!scoped) return empty(); nav = true; }
        }
        const take = (v: string, l = false) => { const t = sl(v, room); cut ||= t.length < v.length; room -= t.length; return l ? t.replace(/[^\S\n]+/g, ' ') : sp(t); };
        const can = () => rem > 0 && room > 0 ? true : (cut = true, false);
        const walk = (nd: Node, out: string[], d: number, inl = false, ok = true): void => {
          rem--;
          if (d > 64) { cut = true; return; }
          if (nt(nd) === 3) { if (ok && pe(nd)) out.push(take(nd.nodeValue ?? '')); return; }
          if (!isE(nd)) return;
          const e = nd as Element;
          if (ma(e, skip) || (!nav && boil(e))) return;
          const [h0, vt] = vis(e);
          if (h0) return;
          const tag = tn(e);
          if (tag === IN || tag === TA) {
            if (vt || (tag === TA && ((e as HTMLTextAreaElement).readOnly || ag(e, 'readonly') === TR))) out.push('\0', take(ctrl(e as HTMLInputElement), tag === TA), '\0');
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
          const hd = /^H([1-6])$/.exec(tag), li = tag === 'LI', sep = li ? '\n' : '\n\n', lnk = ma(e, AHREF);
          const blk = !inl && /^(?:ADDRESS|ARTICLE|BLOCKQUOTE|DD|DIV|DL|DT|FIGCAPTION|FIGURE|HEADER|LI|MAIN|OL|P|PRE|SECTION|TABLE|UL|H[1-6])$/.test(tag);
          if (blk) out.push(sep);
          if (lnk) out.push('\0');
          const stI = out.length, slot = tag === 'SLOT' ? (e as HTMLSlotElement).assignedNodes() : [];
          for (const ch of sr(e)?.childNodes ?? (slot.length ? slot : e.childNodes)) {
            if (!can()) break;
            walk(ch, out, d + 1, inl || !!hd || (li && !(isE(ch) && ma(ch as Element, 'ul,ol'))), vt);
          }
          if (lnk) {
            const href = links.length < 250 && (e as HTMLAnchorElement).href;
            if (href && !seen.has(href)) { seen.add(href); links.push({ href, text: flat(out, stI) || (vt ? cl(sl(aL(e), maxC)) : '') }); }
            out.push('\0');
          }
          if (!inl && (hd || li) && flat(out, stI)) out.splice(stI, 0, hd ? `${'#'.repeat(+hd[1]!)} ` : '- ');
          if (blk) out.push(sep);
        };
        const out: string[] = [];
        if (can()) walk(root, out, 0, false, isE(root) ? vis(root as Element)[1] : pe(root) ? vis(pe(root)!)[1] : true);
        return { text: tr(unm(out.join('')).split('\n').map(cl).join('\n')).replace(/\n{3,}/g, '\n\n'), links, truncated: cut };
      };
      const wrap = (c: Content): Article => ({ url: L.href, title: D.title, ...c });
      if (scoped) return wrap(collect(selfNode!));
      if (!whole) for (const e of qa(D, 'main,article,[role="main"]')) {
        if (rem <= 0) break;
        const c = collect(e);
        if (cl(c.text.replace(/^(?:#{1,6}|-) /gm, '')).length >= 80) return wrap(c);
      }
      return wrap(D.body ? collect(D.body) : { text: '', links: [] });
    }
    case 5: {
      const [binding, origin, secretName] = a as [string, string, SecretFn], win = window;
      if (win !== win.top || L.origin !== origin) return;
      const rep = G[binding] as ((p: string) => void) | undefined, clKey = binding + 'Stop';
      if (!rep || G[clKey]) return;
      const ac = AC(), { signal } = ac, emit = (s: object) => rep(J(s));
      const host = mk('browsen-rec'), stop = mk(BU, '', 'Detener');
      sh(host).append(mk(ST, '', `:host{${ALL}fixed;top:16px;right:16px;${ZI};color-scheme:light dark;background:Canvas;color:CanvasText;padding:8px;font:14px system-ui;border-radius:10px;box-shadow:0 6px 24px #0004}button{margin-left:8px;border:0;border-radius:6px;background:#1a5fd0;color:#fff}`), 'Grabando', stop);
      const close = () => { ac.abort(); host.remove(); delete G[clKey]; };
      G[clKey] = close;
      on(stop, 'click', e => { if (e.isTrusted) { e.stopPropagation(); rep('stop'); close(); } }, { signal });
      onR(() => BD().append(host), { signal });
      const pend = new WeakMap<Element, boolean>();
      let subKey = false;
      const txtFld = (e: HTMLElement) => ice(e) || tn(e) === TA
        || (tn(e) === IN && !BTN_T.test((e as HTMLInputElement).type) && !CHK_T.test((e as HTMLInputElement).type) && !HF.test((e as HTMLInputElement).type));
      const roleFor = (tag: string, tp: string, exp: string, ed: boolean, lst: boolean) =>
        tag === 'input' && HF.test(tp) ? '' : exp ? exp.split(/\s+/)[0]!
        : tag === BU || BTN_T.test(tp) ? BU
        : tag === 'a' ? 'link' : tag === 'select' ? (tp === 'select-multiple' ? 'listbox' : 'combobox')
        : tag === 'input' ? (CHK_T.test(tp) ? tp : tp === 'number' ? 'spinbutton' : tp === 'range' ? 'slider' : lst ? 'combobox' : tp === 'search' ? 'searchbox' : 'textbox')
        : tag === 'textarea' || ed ? 'textbox' : '';
      const ident = (e: HTMLElement) => {
        const inp = tn(e) === IN, tp = inp || tn(e) === SE ? (e as HTMLInputElement).type : '';
        const role = roleFor(ln(e), tp, ga(e, 'role'), ice(e), ha(e, 'list'));
        if (!role) return;
        const lt = (l: Element) => [...l.childNodes].map(n => n === e ? '' : tc(n)).join(' '), wp = co(e, LB);
        const name = sl([
          ariaEls(e).map(tc).join(' '), aL(e), lbls(e).map(lt).join(' '), wp && lt(wp),
          role === BU && inp ? gr(e, 'value') ?? ga(e, 'alt') : '',
          !tp && !txtFld(e) ? tc(e) : '', ga(e, 'placeholder'), e.title,
        ].map(cl).find(Boolean) ?? '', 300);
        if (name) return { role, name };
      };
      const fld = (e: HTMLElement, find: { role: string; name: string }) => ({
        find, secret: (tn(e) === IN && (e as HTMLInputElement).type === PW) ||
          [find.name, e.id, ga(e, 'name'), ga(e, 'autocomplete'), ga(e, 'placeholder')].some(v => v && secretName(v)),
      });
      const cap = (e: Event) => {
        if (!e.isTrusted || e.target === host) return;
        const el = e.composedPath().find(n => isH(n) && ma(n, 'button,a[href],input,textarea,select,[role],[contenteditable]'));
        if (!isH(el)) return;
        const { type } = e, ed = txtFld(el), inp = tn(el) === IN;
        if (type === 'input') { if (ed) pend.set(el, true); return; }
        const ent = e instanceof KeyboardEvent && e.key === 'Enter' && !e.repeat && !e.isComposing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
        if (type === 'keydown' && !ent) return;
        const find = ident(el);
        if (!find) return;
        if (type === 'click') {
          if ((subKey && e instanceof MouseEvent && !e.detail) || ed || tn(el) === SE || (inp && find.role !== BU)) return;
          emit({ do: 'click', find });
        } else if (ed) {
          if (pend.get(el) ?? type === 'change') { pend.set(el, false); emit({ do: 'fill', ...fld(el, find) }); }
          if (ent) { emit({ do: 'press', find, key: 'Enter' }); subKey = true; sT(() => { subKey = false; }, 0); }
        } else if (type === 'change') {
          const t = fld(el, find);
          if (tn(el) === SE) emit({ do: 'select', ...t });
          if (inp && CHK_T.test((el as HTMLInputElement).type)) emit({ do: 'check', ...t, ...(!t.secret && { checked: (el as HTMLInputElement).checked }) });
        }
      };
      for (const t of spl('input,blur,change,click,keydown')) on(D, t, cap, { capture: true, signal });
      on(win, 'pagehide', e => {
        if (e.isTrusted) { close(); if ((e as PageTransitionEvent).persisted) on(win, 'pageshow', () => rep('restore'), { once: true }); }
      }, { signal });
      return;
    }
    case 6: {
      const [isSecret, origin, labels, refIndexes, ...refs] = a as [SecretFn, string | null | undefined, (string | null)[], number[], ...Node[]];
      const res: Candidate[] = labels.map(() => null);
      if (isS(origin) && self.origin !== origin) return res;
      const key = (t: string) => lc(cl(t).normalize('NFD').replace(/\p{M}/gu, '')).replace(/\s*:\s*$/, '');
      const txt = (e: Element) => (e as HTMLElement).innerText ?? tc(e), vc = mp<Element, boolean>();
      const vis = (e: Element): boolean => {
        let ok = vc.get(e);
        if (ok !== undefined) return ok;
        if ((ok = !ma(e, 'script,style,template,[hidden]'))) ok = !hid(CS(e)) && (!pe(e) || vis(pe(e)!));
        vc.set(e, ok); return ok;
      };
      let wh = false;
      const sec = (n: string) => {
        const h = isSecret(n.replace(/([a-z0-9])([A-Z])|_/g, '$1 $2').replace(/\b(?:iban|dni|nie|nif)\b|cuenta(?=.*iban)|(?<=iban.*)cuenta/gi, ''));
        return wh ||= h, h;
      };
      const LDT = 'label,dt,th';
      const read = (e: Element): string => {
        if (!vis(e)) return '';
        const p = e.previousElementSibling, t = tn(e);
        if ((p && (ma(p, LDT) || txt(p).trimEnd().endsWith(':')) && sec(key(txt(p)))) || ariaEls(e).map(txt).some(sec) || sec(aL(e))) return '';
        if (t === 'LABEL' && (e as HTMLLabelElement).control) return read((e as HTMLLabelElement).control!);
        if (/^(?:INPUT|TEXTAREA|SELECT)$/.test(t)) {
          const i = e as HTMLInputElement;
          return HF.test(i.type) || [i.type, i.name, i.id, i.autocomplete, ...lbls(i).map(txt)].some(sec) ? ''
            : t === SE ? (e as HTMLSelectElement).selectedOptions[0]?.text ?? '' : i.value;
        }
        return txt(e);
      };
      const ms = mp<string, Map<Node, string>>();
      for (const l of labels) if (l !== null) ms.set(key(l), mp());
      const add = (n: string, nd: Node, v: string) => { const r = ms.get(n), raw = cl(v); if (r && r.size < 2 && raw && !sec(n)) r.set(nd, sl(raw, 1000)); };
      const assoc = st<Element>();
      if (ms.size) {
        const rts: (Document | ShadowRoot)[] = [D];
        for (let i = 0; i < rts.length; i++) for (const e of qa(rts[i]!, '*')) if (sr(e)) rts.push(sr(e)!);
        for (const r of rts) {
          for (const l of qa<HTMLLabelElement>(r, LB)) if (l.control) { assoc.add(l); if (vis(l)) add(key(txt(l)), l.control, read(l.control)); }
          for (const e of qa(r, '[aria-labelledby]')) {
            const src = ariaEls(e).filter(vis);
            for (const l of src) assoc.add(l);
            const n = key(src.map(txt).join(' '));
            if (ms.has(n)) add(n, e, read(e));
          }
        }
        for (const l of qa(D, 'dt,th')) {
          const n = vis(l) ? key(txt(l)) : '';
          if (!n || !ms.has(n)) continue;
          assoc.add(l);
          const nx = nes(l), dt = tn(l) === 'DT';
          if (nx && ma(nx, dt ? 'dd' : 'td') && (dt || ga(l, 'scope') !== 'col')) add(n, nx, read(nx));
          else if (!dt && ga(l, 'scope') !== 'row') {
            const row = pe(l) as HTMLTableRowElement | null, tbl = co<HTMLTableElement>(l, 'table');
            if (!tbl || !row) continue;
            let col = 0;
            for (let i = 0; i < (l as HTMLTableCellElement).cellIndex; i++) { const c = row.children[i]; if (c && /^T[DH]$/.test(tn(c))) col += (c as HTMLTableCellElement).colSpan; }
            for (let r = row.rowIndex + 1; r < tbl.rows.length; r++) {
              let off = 0;
              const cell = [...tbl.rows[r]!.cells].find(c => (off += c.colSpan) > col);
              if (cell && tn(cell) === 'TD') add(n, cell, read(cell));
            }
          }
        }
        const w = tw(BD(), 4);
        for (let nd = w.nextNode(); nd; nd = w.nextNode()) {
          const p = pe(nd);
          if (!p || assoc.has(p) || assoc.has(co(p, LDT) ?? p) || co(p, 'textarea,select,script,style,template')) continue;
          const raw = nd.nodeValue ?? '', c = raw.indexOf(':'), n = key(c < 0 ? raw : sl(raw, c));
          if (!ms.has(n) || !vis(p)) continue;
          const inl = c < 0 ? '' : cl(raw.slice(c + 1));
          if (inl) add(n, p, inl);
          else {
            let nx = nd.nextSibling;
            while (nx && !isE(nx) && !tr(tc(nx))) nx = nx.nextSibling;
            const sib = nx && isE(nx) ? nx as Element : key(txt(p)) === n ? nes(p) : null;
            if (sib) add(n, sib, read(sib));
          }
        }
        labels.forEach((l, i) => { if (l !== null) { const f = ms.get(key(l)); res[i] = f && f.size > 1 ? false : f?.values().next().value ?? null; } });
      }
      refs.forEach((nd, i) => { const e = nd instanceof Element ? nd : pe(nd); wh = false; if (e && od(e) === D) res[refIndexes[i]!] = sl(cl(read(e)), 1000) || (wh ? 0 : null); });
      return res;
    }
    case 7: {
      const [isSecret, redacted, maxBytes, index, maxRows] = a as [SecretFn, string, number, number | null | undefined, number?];
      const GRID = '[role=grid],[role=treegrid],[role=table]', TBL = GRID + ',table', cap = maxBytes - 128;
      const ref = index === null ? this as Node | undefined : undefined;
      const refTbl = ref && od(ref) === D ? (isE(ref) ? ref as Element : pe(ref))?.closest(TBL) : null;
      if (index === null && !refTbl) return null;
      const tables = [
        ...qa<HTMLTableElement>(D, 'table').filter(t => t.rows.length >= 2 && (!qs(t, 'table') || [...t.rows].some(r => [...r.cells].some(c => tn(c) === 'TH')))),
        ...qa(D, GRID).filter(g => tn(g) !== 'TABLE'),
      ];
      const enc = new TextEncoder(), bytes = (v: unknown) => enc.encode(J(v)).byteLength, sel = tables[index!];
      const cellTxt = (cell: HTMLElement) => sl(cl([
        it(cell),
        ...qa<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(cell, 'input:not([type=hidden]),select,textarea').map(c =>
          c.type === PW || isSecret(c.name || '') ? redacted
            : tn(c) === SE ? (c as HTMLSelectElement).selectedOptions?.[0]?.text ?? c.value ?? ''
            : CHK_T.test(c.type) ? ((c as HTMLInputElement).checked ? '[x]' : '[ ]') : c.value),
      ].join(' ')), 500);
      const matrix = (rows: HTMLElement[][], hdrs: number, hRows?: HTMLTableRowElement[]) => {
        const sv = (v: number) => min(max((v || 1) | 0, 1), 100), out: string[][] = [];
        rows.forEach((cells, r) => {
          const row = out[r] ??= [];
          let c = 0;
          for (const cell of cells) {
            while (row[c] !== undefined) c++;
            const t = cellTxt(cell), hc = /^T[DH]$/.test(tn(cell)) ? cell as HTMLTableCellElement : 0, sg = hc && hc.rowSpan === 0;
            const rs = sg ? rows.length - r : sv(hc ? hc.rowSpan : +ag(cell, 'rowspan')), cs = sv(hc ? hc.colSpan : +ag(cell, 'colspan'));
            for (let dr = 0; dr < rs && r + dr < rows.length; dr++) {
              if (sg && hRows?.[r + dr]?.parentElement !== hRows?.[r]?.parentElement) break;
              const d = out[r + dr] ??= [];
              for (let dc = 0; dc < cs; dc++) d[c + dc] = dc && r >= hdrs ? '' : t;
            }
            c += cs;
          }
        });
        return out.map(r => AF(r, v => v ?? ''));
      };
      const read = (tbl: Element, idx: number, lim?: number): FrameTable => {
        let rows: HTMLElement[][], hdrs: number, total: number, hRows: HTMLTableRowElement[] | undefined, virt = false;
        const ht = tbl as HTMLTableElement;
        if (tn(tbl) === 'TABLE') {
          hRows = [...ht.rows]; rows = hRows.map(r => [...r.cells]);
          hdrs = ht.tHead?.rows.length || +!!rows[0]?.some(c => tn(c) === 'TH');
          total = rows.length - hdrs;
        } else {
          rows = qa(tbl, '[role=row]').filter(r => co(r, TBL) === tbl).map(r => qa<HTMLElement>(r, '[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]'));
          hdrs = rows.findIndex(cs => !cs.some(c => ga(c, 'role') === 'columnheader'));
          if (hdrs < 0) hdrs = rows.length;
          const dec = +ag(tbl, 'rowcount');
          virt = dec > rows.length;
          total = (virt ? dec : rows.length) - hdrs;
        }
        const cells = matrix(sl(rows, max(hdrs, 1) + (lim ?? 0)), hdrs, hRows), w = max(0, ...cells.map(r => r.length)), hr = sl(cells, hdrs);
        const headers = AF({ length: w }, (_, c) => hdrs ? [...st(hr.map(r => r[c] ?? '').filter(Boolean))].join(' / ') : `col_${c + 1}`);
        const res: FrameTable = { index: idx, caption: sl(cl(ht.caption?.innerText ?? aL(tbl)), 500), headers, rowCount: max(0, total), ...(virt && { virtualized: true }) };
        if (bytes(res) > cap) { res.headers = []; res.truncated = true; }
        if (lim !== undefined) {
          res.rows = [];
          let rem = cap - bytes(res);
          for (const row of cells.slice(hdrs, hdrs + lim)) { if ((rem -= bytes(row) + 1) < 0) { res.truncated = true; break; } res.rows.push(row); }
        }
        return res;
      };
      if (index === null) return read(refTbl!, tables.indexOf(refTbl!), maxRows);
      if (index !== undefined) return { count: tables.length, ...(sel && { selected: read(sel, index, maxRows) }) } as TableScan;
      const summaries: FrameTable[] = [];
      let rem = cap;
      for (const [i, t] of tables.entries()) { const s = read(t, i); if ((rem -= bytes(s) + 1) < 0) break; summaries.push(s); }
      return { count: tables.length, summaries } as TableScan;
    }
    case 8: {
      const [url, origin, controllerKey, timeoutMs, maxBytes, maxChars] = a as [string, string, string, number, number, number];
      return (async (): Promise<FetchResult | { redirect: true } | null> => {
        if (L.origin !== origin) return null;
        const ac = AC();
        G[controllerKey] = ac;
        try {
          const r = await fetch(url, { credentials: 'include', redirect: 'manual', signal: AbortSignal.any([ac.signal, AbortSignal.timeout(timeoutMs)]) });
          if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) return { redirect: true };
          if (new URL(r.url).origin !== L.origin) return null;
          const rh = (k: string) => r.headers.get(k), ct = rh('content-type') ?? '', out = { status: r.status, ok: r.ok, contentType: ct, url: cleanUrl(r.url), text: '', truncated: false };
          if (ct && !/^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|javascript)\b)/i.test(ct)) {
            void r.body?.cancel();
            const l = rh('content-length');
            return { ...out, binary: true, bytes: l !== null && /^\d+$/.test(tr(l)) ? +l : null };
          }
          if (!r.body) return out;
          const rd = r.body.getReader(), dec = new TextDecoder();
          let text = '', bytes = 0, cut = false;
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            bytes += value.byteLength;
            text += dec.decode(value, { stream: true });
            if (bytes > maxBytes) { cut = true; await rd.cancel(); break; }
          }
          text += dec.decode();
          if (/^text\/html(?:\s*;|\s*$)/i.test(ct)) {
            const b = new DOMParser().parseFromString(text, 'text/html').body;
            if (b) {
              for (const n of qa(b, SKIP)) n.remove();
              for (const n of qa(b, 'br,p,div,li,section,article,header,footer,h1,h2,h3,h4,h5,h6,td,th,tr')) { n.before(' '); n.after(' '); }
            }
            text = cl(tc(b));
          }
          return { ...out, text: sl(text, maxChars), truncated: cut || text.length > maxChars };
        } finally { delete G[controllerKey]; }
      })();
    }
    case 9: {
      const [binding, token, t, css, visibleMs] = a as [string, string, CardText, string, number], rep = G[binding] as ((p: string) => void) | undefined;
      if (typeof rep !== 'function' || ((G as unknown as Window).top && (G as unknown as Window).top !== (G as unknown as Window))) return;
      onR(() => {
        if (qs(D, 'browsen-handover')) return;
        const host = mk('browsen-handover'), root = sh(host), card = mk(DV, 'card'), dn = Date.now, win = G as unknown as Window & EventTarget;
        sa(card, 'role', 'alertdialog'); sa(card, 'aria-label', t.title);
        for (const c of spl('title,text,agent,origin') as (keyof CardText)[]) if (t[c]) card.append(mk('p', c, t[c]));
        const shown = mp<Element, number>(), IO = G.IntersectionObserver as (new (cb: (e: { target: Element; isIntersecting: boolean; isVisible?: boolean }[]) => void, o: object) => { observe(t: Element): void }) | undefined;
        const obs = IO && new IO(es => {
          for (const e of es) if (e.isIntersecting && e.isVisible === true) { if (!shown.has(e.target)) shown.set(e.target, dn()); } else shown.delete(e.target);
        }, { trackVisibility: true, delay: 100, threshold: [1] });
        const hint = mk('p', 'hint'), row = mk(DV, 'row');
        for (const action of spl('done,cancel,site24h,siteAlways') as (keyof CardText)[]) {
          const lbl = t[action]; if (!lbl) continue;
          const b = mk(BU, action.startsWith('site') ? 'site' : action, lbl) as HTMLButtonElement;
          b.type = BU;
          on(b, 'pointerdown', e => e.preventDefault());
          on(b, 'click', e => {
            if (!e.isTrusted) return;
            const s = shown.get(b);
            if (s !== undefined && dn() - s >= visibleMs) rep(J({ token, action }));
            else if (t.blocked) hint.textContent = t.blocked;
          });
          obs?.observe(b); row.append(b);
        }
        const ring = mk(DV, 'ring'), sel = `[data-browsen-handover="${token}"]`, px = (n: number) => n + 'px', clp = (v: number, hi: number) => min(max(8, v), max(8, hi)), S = (e: HTMLElement, o: object) => OA(e.style, o);
        card.append(row, hint); root.append(mk(ST, '', css), card, ring);
        let rafId = 0;
        const place = () => {
          rafId = 0;
          if (!ic(host)) { win.removeEventListener?.('scroll', sched, true); win.removeEventListener?.('resize', sched); return; }
          const b = qs(D, sel)?.getBoundingClientRect(), iw = innerWidth, ih = innerHeight, vis = b && posR(b) && b.bottom > 0 && b.top < ih;
          ring.style.display = vis ? 'block' : NO;
          if (vis) {
            const { top: T, left: X, width: W, height: H, bottom: B, right: R } = b, cw = card.offsetWidth, ch = card.offsetHeight, side = R + 16 + cw < iw;
            S(ring, { top: px(T - 5), left: px(X - 5), width: px(W + 4), height: px(H + 4) });
            S(card, { top: px(side ? clp(T - 8, ih - ch - 8) : B + 12 + ch < ih ? B + 12 : max(8, T - ch - 12)), left: px(side ? R + 16 : clp(X, iw - cw - 8)), right: '' });
          } else S(card, { top: '16px', right: '16px', left: '' });
        };
        const sched = () => { if (!rafId) rafId = raf(place); };
        BD().append(host);
        place();
        if (qs(D, sel) && typeof win.addEventListener === 'function') { on(win, 'scroll', sched, { capture: true, passive: true }); on(win, 'resize', sched, { passive: true }); }
      });
      return;
    }
    case 10: {
      const limit = (a[0] as number | undefined) ?? 1200, cutQ = (u: string) => u.replace(/[?#].*$/, ''), vis = (e: HTMLElement) => !e.hidden && !hid(CS(e)) && posR(rc(e));
      const sel = (e: Element) => {
        if (e.id) return '#' + esc(e.id);
        const t = lc(tn(e)), n = ga(e, 'name'), y = ga(e, 'type');
        return n ? `${t}[name="${n.replaceAll('"', '\\"')}"]` : y ? `${t}[type="${y}"]` : t;
      };
      const pick = <T extends HTMLElement>(s: string, m: number) => sl(qa<T>(D, s).filter(vis), m);
      const flds = pick<HTMLInputElement>('input,textarea,select', 40), lForms = st(flds.filter(e => e.type === PW && e.form).map(e => e.form));
      const inputs = flds.map(e => ({ tag: lc(tn(e)), type: ga(e, 'type') || 'text', id: e.id || '', name: ga(e, 'name'), placeholder: ga(e, 'placeholder'), autocomplete: ga(e, 'autocomplete'), selector: sel(e) }));
      const buttons = sl(pick<HTMLButtonElement>(BTN_SEL, 1e9).sort((x, y) => +lForms.has(y.form) - +lForms.has(x.form)), 30)
        .map(e => ({ text: sl(tr(tc(e) || (e as HTMLInputElement).value || aL(e)), 80), selector: sel(e) }));
      const links = pick<HTMLAnchorElement>(AHREF, 30).map(e => ({ text: sl(tr(tc(e)), 80), href: cutQ(e.href) }));
      return {
        url: cutQ(L.href), title: D.title, textSummary: sl(cl(D.body ? it(D.body) : ''), limit),
        inputs, buttons, links, hasLoginForm: inputs.some(i => i.type === PW),
        hasTotpField: inputs.some(i => i.autocomplete === 'one-time-code' || /otp|totp|2fa|codigo|code|token/i.test(`${i.name} ${i.id} ${i.placeholder}`)),
        hasCaptcha: !!qs(D, 'iframe[src*=recaptcha],iframe[src*=hcaptcha],iframe[src*=turnstile],.g-recaptcha,.h-captcha,.cf-turnstile'),
        hasPasskey: !!qs(D, '[autocomplete*=webauthn]'),
      } as Snapshot;
    }
    case 11: {
      const { kind, selector, text, value, sensitive, expectedOrigin, dry } = a[0] as TabAction, err = (error: string) => ({ ok: false, error }), NF = 'ELEMENT_NOT_FOUND', hasO = expectedOrigin !== undefined;
      const qSel = <T extends Element = HTMLElement>() => selector ? qs<T>(D, selector) : null;
      const findClick = () => qSel() || (text ? qa<HTMLElement>(D, 'a,' + BTN_SEL).find(n => lc(tr(tc(n) || (n as HTMLInputElement).value)).includes(lc(text))) || null : null);
      if (dry) {
        const e = kind === 'submit' ? (qSel() ?? D.activeElement) : findClick(), c = e && co(e, 'a[href],input[type=image],[role=link],' + BTN_SEL);
        return (c && (aL(c) || tr(tc(c)) || (c as HTMLInputElement).value)) || '';
      }
      if (hasO && L.origin !== expectedOrigin) return err('ORIGIN_CHANGED');
      const cross = err('CROSS_ORIGIN_FORM_ACTION'), sub = (e: Element | null) => {
        const c = e?.closest?.('button,input') as HTMLButtonElement | HTMLInputElement | null;
        return c && (c.type === 'submit' || c.type === 'image') ? c : undefined;
      };
      const okOrg = (f: HTMLFormElement, b?: HTMLButtonElement | HTMLInputElement, org = expectedOrigin) => {
        if (org === undefined) return true;
        try { return [ga(f, 'action'), b ? ga(b, 'formaction') : ''].every(v => { const u = new URL(v || L.href, D.baseURI); return /^https?:$/.test(u.protocol) && u.origin === org; }); }
        catch { return false; }
      };
      if (kind === 'click') {
        const e = findClick();
        if (!e) return err(NF);
        e.scrollIntoView({ block: 'center' });
        const b = sub(e);
        if (b?.form && !okOrg(b.form, b)) return cross;
        e.click();
        return { ok: true, tag: lc(tn(e)), url: L.href };
      }
      if (kind === 'fill') {
        const e = qSel<HTMLInputElement | HTMLTextAreaElement>();
        if (!e) return err(NF);
        const f = e.form;
        if (f && (sensitive || e.type === PW || hasO)) {
          const org = expectedOrigin ?? L.origin;
          if (!okOrg(f, undefined, org) || qa<HTMLButtonElement | HTMLInputElement>(D, 'button[formaction],input[formaction]').some(c => c.form === f && sub(c) && !okOrg(f, c, org))) return cross;
        }
        e.focus();
        const set = Object.getOwnPropertyDescriptor((tn(e) === TA ? HTMLTextAreaElement : HTMLInputElement).prototype, 'value')?.set;
        set ? set.call(e, value) : (e.value = value);
        for (const t of ['input', 'change']) e.dispatchEvent(new Event(t, { bubbles: true }));
        return { ok: true, filled: true, sensitive: sensitive || e.type === PW };
      }
      const e = selector ? qSel() : D.activeElement, b = sub(e), f = b?.form ?? (e?.closest ? co<HTMLFormElement>(e, 'form') : qs<HTMLFormElement>(D, 'form'));
      if (f) { if (!okOrg(f, b)) return cross; f.requestSubmit ? (b ? f.requestSubmit(b) : f.requestSubmit()) : f.submit(); }
      else if (e) e.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      else return err('FORM_NOT_FOUND');
      return { ok: true, submitted: true } as JsonRecord;
    }
    case 12: {
      const [name, input, timeoutMs, guard] = a as [string?, object?, number?, CallGuard?];
      return (async (): Promise<WebmcpListResult | WebmcpCallResult> => {
        const isFn = (v: unknown) => typeof v === 'function', ownT = (t: McpTool) => t.source === undefined || t.source === (G as unknown);
        const get = () => {
          const m = (D as Document & { modelContext?: ModelContext }).modelContext, l = (navigator as Navigator & { modelContextTesting?: LegacyContext }).modelContextTesting;
          return isFn(m?.getTools) && isFn(m?.executeTool) ? { m, list: () => m!.getTools() }
            : isFn(l?.listTools) && isFn(l?.executeTool) ? { l, list: () => Promise.resolve(l!.listTools()) } : 0;
        };
        if (name === undefined) {
          const c = get(), aKeys = spl('readOnlyHint,consequentialHint,untrustedContentHint,debugging') as (keyof Annotations)[];
          return c ? {
            available: true,
            tools: (await c.list()).filter(t => ownT(t) && isS(t.name)).map(t => {
              const annotations: Annotations = {}, s = t.inputSchema, j = (isS(s) ? s : J(s ?? null)) ?? 'null';
              for (const k of aKeys) if (typeof t.annotations?.[k] === 'boolean') annotations[k] = t.annotations[k];
              return { name: t.name, title: sOr(t.title), description: sl(sOr(t.description), 500), inputSchema: j.length <= 4000 ? j : null, ...(j.length > 4000 && { inputSchemaTruncated: true as const }), annotations };
            }),
          } : { available: false, tools: [] };
        }
        const ac = AC(), W = 'WEBMCP_', err = (error: string): WebmcpCallResult => ({ status: 'error', error }), TO = W + 'TIMEOUT', DC = 'DOCUMENT_CHANGED';
        let tm: ReturnType<typeof setTimeout> | undefined;
        try {
          return await Promise.race([
            pr<WebmcpCallResult>(r => { tm = sT(() => { ac.abort(); r(err(TO)); }, timeoutMs); }),
            (async (): Promise<WebmcpCallResult> => {
              const same = () => !guard || (L.href === guard.url && PF.timeOrigin === guard.timeOrigin), c = same() ? get() : 0;
              if (!same()) return err(DC);
              if (!c) return err(W + 'UNAVAILABLE');
              const tools = await c.list();
              if (ac.signal.aborted) return err(TO);
              if (!same()) return err(DC);
              const t = tools.find(x => x.name === name && ownT(x)), an = t?.annotations;
              if (!t) return err(W + 'TOOL_NOT_FOUND');
              if (guard && (guard.readOnly !== (an?.readOnlyHint === true) || guard.consequential !== (an?.consequentialHint === true) || guard.title !== sOr(t.title))) return err(W + 'TOOL_CHANGED');
              const output = c.m ? await c.m.executeTool(t, input!, { signal: ac.signal }) : await c.l!.executeTool(name, J(input));
              return output === null ? { status: 'navigated' } : { status: 'ok', output };
            })(),
          ]);
        } catch { return err(ac.signal.aborted ? TO : W + 'FAILED'); } finally { cT(tm); }
      })();
    }
    case 13: {
      const [dom, last] = a as [boolean, string?], iw = innerWidth, ih = innerHeight, rows: { key: string; text: string; date?: string | undefined }[] = [], CHROME = 'nav,header,footer';
      let gone = false;
      const keyOf = (e: Element, text?: string) => {
        const l = qs<HTMLAnchorElement>(e, 'a[href*="/status/"],' + AHREF);
        return sl(ga(e, 'data-id') || l?.pathname.match(/\/status\/(\d+)/)?.[1] || l?.href || text || tr(it(e)), 800);
      };
      let nd = D.elementFromPoint(iw / 2, ih / 2), scroll = scrollY;
      for (; nd && nd !== D.body; nd = pe(nd)) if (isH(nd) && nd.scrollHeight > nd.clientHeight && /auto|scroll/.test(CS(nd).overflowY)) { scroll = nd.scrollTop; break; }
      if (dom) {
        const rt = qs(D, 'main,[role=main]') ?? D.body;
        const list = rt ? qa(rt, 'article,[role=article],[role=listitem],li,:is([role=row],tr:has(td)):not(thead *,tfoot *),[data-id]').filter(e => !co(e, CHROME)) : [];
        const grp = !list.length && rt ? sl(qa(rt, 'div,section'), 1000).find(e => e.children.length >= 3 && [...e.children].every(c =>
          tn(c) === e.firstElementChild?.tagName && c.className === e.firstElementChild.className && !!qs(c, 'a[href],time,img'))) : 0;
        const cs = list.length ? list : grp ? [...grp.children] : [];
        const lf = cs.map(e => { const as = qa(e, 'a'); return as.length === 1 && !as[0]!.children.length && tr(tc(as[0])) === tr(tc(e)); });
        const full = lf.filter(Boolean).length * 2 < cs.length;
        gone = last !== undefined && !cs.some(e => keyOf(e) === last);
        for (let i = 0; i < cs.length; i++) {
          const e = cs[i]!, b = rc(e);
          if (!b.width || b.bottom < 0 || b.top > ih || (full && lf[i]) || (!list.length && co(e, CHROME))) continue;
          const text = sl(tr(it(e)), 800);
          if (!text || text === rows.at(-1)?.text) continue;
          rows.push({ key: keyOf(e, text), text, date: qs<HTMLTimeElement>(e, 'time')?.dateTime?.slice(0, 200) });
          if (rows.length >= 100) break;
        }
      }
      return { origin: L.origin, path: L.pathname, visible: D.visibilityState, scroll, w: iw, h: ih, rows, gone };
    }
    case 14: {
      const limit = a[0] as number, loc = L.href, done = (e: number, s = 0) => e > 0 ? rnd(e - s) : null;
      const kb = (r: PerformanceResourceTiming) => r.transferSize > 0 ? rnd(r.transferSize / 1024) : r.responseStart > 0 ? 0 : null;
      const tm = (r: PerformanceResourceTiming, nav = false) => ({ waitMs: done(r.responseStart, r.requestStart), downloadMs: nav || r.responseStart > 0 ? done(r.responseEnd, r.responseStart) : null, kb: kb(r) });
      const n = ge('navigation')[0] as PerformanceNavigationTiming | undefined, res = ge('resource') as PerformanceResourceTiming[];
      return {
        url: cleanUrl(loc), ageMs: rnd(PF.now()), complete: D.readyState === 'complete',
        navigation: n ? { type: n.type, durationMs: done(n.loadEventEnd ? n.duration : 0), dnsMs: rnd(n.domainLookupEnd - n.domainLookupStart), connectMs: rnd(n.connectEnd - n.connectStart), domReadyMs: done(n.domContentLoadedEventEnd), loadMs: done(n.loadEventEnd), ...tm(n, true) } : null,
        resources: res.length, ...(res.length >= 250 && { resourcesBufferFull: true }),
        resourcesTotalKb: rnd(res.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024),
        resourcesUnknownSize: res.filter(r => kb(r) === null).length,
        slowest: sl([...res].sort((x, y) => y.duration - x.duration), limit).map(r => ({ url: cleanUrl(r.name, loc), type: r.initiatorType, startMs: rnd(r.startTime), durationMs: rnd(r.duration), ...tm(r) })),
      };
    }
    case 15: {
      const [key, point] = a as [string, { x: number; y: number } | null];
      return (async () => {
        (G[key] as HTMLElement | undefined)?.remove(); delete G[key];
        if (!point) return;
        const abs = `position:absolute;${PN};`, host = cssEl(DV, imp(`${ALL}fixed;${ZI};${PN};display:block;left:${point.x}px;top:${point.y}px;width:0;height:0`));
        sa(host, AH, TR);
        const ring = cssEl(DV, abs + 'box-sizing:border-box;left:-12px;top:-12px;width:24px;height:24px;border:3px solid #42a5f5;border-radius:50%');
        sh(host).append(ring, cssEl(DV, abs + 'width:18px;height:24px;background:#1565c0;clip-path:polygon(0 0,100% 58%,55% 61%,73% 93%,49% 100%,30% 66%,0 86%)'));
        DE.append(host); G[key] = host;
        ring.animate([{ transform: 'scale(.5)', opacity: 1 }, { transform: 'scale(2)', opacity: 0 }], { duration: 450, fill: 'forwards' });
        sT(() => { host.remove(); if (G[key] === host) delete G[key]; }, 1500);
        await pr<void>(r => { const t = sT(r, 80); raf(() => raf(() => { cT(t); r(); })); });
      })();
    }
    case 16: {
      const [origin, arg, scoped] = a as [string, number | null | [string, string][], [string, string][]?], ls = localStorage, ss = sessionStorage;
      if (L.origin !== origin) return null;
      if (Array.isArray(arg)) {
        for (const [k, v] of arg) ls.setItem(k, v);
        for (const [k, v] of scoped ?? []) ss.setItem(k, v);
        return { localStorage: arg.length, sessionStorage: scoped?.length ?? 0 };
      }
      const read = (s: Storage) => {
        const entries: [string, string][] = [], n = s.length;
        for (let i = 0; i < min(n, arg ?? n); i++) { const k = s.key(i), v = k !== null ? s.getItem(k) : null; if (k !== null && v !== null) entries.push([k, v]); }
        return { entries, truncated: arg !== null && n > arg };
      };
      return { localStorage: read(ls), sessionStorage: read(ss) };
    }
    case 18: {
      const me = this as HTMLInputElement, txt = (e: Element) => cl(String(aL(e) || tc(lbls(e)[0]) || tc(e))), t = tn(me);
      if (t === SE) return [...(me as unknown as HTMLSelectElement).options].map(o => o.label);
      if (!a[0]) return [];
      if (t === IN && me.type === 'radio' && me.name) return qa<HTMLInputElement>((me.form ?? rn(me)) as ParentNode, 'input[type=radio]').filter(r => r !== me && r.name === me.name).map(txt);
      const g = co(me, '[role=radiogroup],[role=listbox]');
      return g ? qa(g, '[role=radio],[role=option]').filter(r => r !== me).map(txt) : [];
    }
    case 21: { const me = this as HTMLInputElement; return tn(me) !== IN || me.type !== 'file' ? 'NOT_FILE_INPUT' : (a[0] as number) > 1 && !me.multiple ? 'NOT_MULTIPLE' : dis(me) ? 'NOT_EDITABLE' : ''; }
    case 22: {
      const walk = (r: Document | ShadowRoot): HTMLInputElement[] => qa(r, '*').flatMap(e =>
        sr(e) ? walk(sr(e)!) : (e as HTMLInputElement).type === 'file' && tn(e) === IN && !e.checkVisibility({ visibilityProperty: true }) ? [e as HTMLInputElement] : []);
      const f = sl(walk(D), a[0] as number);
      return f.length ? f : null;
    }
    case 23: {
      const link = a[0] as string;
      return qa<HTMLAnchorElement>(D, AHREF).find(e => { try { return new URL(e.href, D.baseURI).pathname.includes(link); } catch { return false; } })
        ?.closest('article,[role=article],li,[role=listitem],[role=row],tr,[role=dialog]') ?? null;
    }
    case 24: return (((ge('navigation')[0] as PerformanceNavigationTiming & { responseStatus?: number } | undefined)?.responseStatus ?? 0) / 100 | 0) === 5;
    default: return (this as HTMLInputElement[]).map(e => tr(e.labels?.[0]?.innerText || aL(e) || tr(ag(e, 'labelledby').split(/\s+/).map(id => tc((rn(e) as Document).getElementById?.(id))).join(' ')) || e.title || e.name || e.id || ''));
  }
}
