import type { DecoratedPage, Decorations } from '../mv3/page-screenshot.js';

export function decoratePage(
  isSecret: (name: string) => boolean, priv: (value: string) => boolean,
  { attribute: mark, mask, refs, closedCount = 0, maxWidth }: Decorations, ...nodes: Node[]
): DecoratedPage {
  const doc = document, cs = getComputedStyle, g = globalThis as unknown as Record<string, () => string | null>;
  const undo: (() => void)[] = [], frames: [HTMLIFrameElement, Document, string | undefined][] = [];
  let count = 0;
  const ga = (e: Element, n: string) => e.getAttribute(n) ?? '';
  const ma = (e: Element, s: string) => e.matches(s), rc = (e: Element) => e.getBoundingClientRect();
  const mk = (t: string) => doc.createElement(t), imp = (s: string) => s.replace(/;|$/g, '!important;');
  const markEl = (e: Element) => {
    const p = e.getAttribute(mark);
    undo.push(() => p === null ? e.removeAttribute(mark) : e.setAttribute(mark, p));
    e.setAttribute(mark, '');
  };
  const restore = () => {
    clearTimeout(tm); removeEventListener('pagehide', restore); delete g[mark];
    for (let i = undo.length; i--;) undo[i]!();
    return frames.some(([e, d, h]) => !e.isConnected || e.contentDocument !== d || d.location?.href !== h) ? null : location.href;
  };
  const tm = setTimeout(restore, 60_000);
  g[mark] = restore;
  addEventListener('pagehide', restore, { once: true });

  const fields = 'name,id,autocomplete,aria-label,placeholder,title'.split(','), pw = 'input[type=password i]', ERR = 'SCREENSHOT_MASK_FAILED';
  const sens = (v: string) => isSecret(v) || priv(v);
  const named = (e: Element) => fields.some(f => sens(ga(e, f)))
    || [...((e as HTMLInputElement).labels ?? [])].some(l => sens(l.textContent ?? ''))
    || ga(e, 'aria-labelledby').split(/\s+/).some(id => !!id && sens((e.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? ''));

  const hide = (e: Element, prop: string, val: string) => {
    const st = (e as HTMLElement).style, had = e.hasAttribute('style');
    for (const [n, v] of [['transition-property', 'none'], [prop, val]] as const) {
      const prev = st.getPropertyValue(n), pr = st.getPropertyPriority(n);
      undo.push(() => { prev ? st.setProperty(n, prev, pr) : st.removeProperty(n); if (!had && !st.length) e.removeAttribute('style'); });
      st.setProperty(n, v, 'important');
    }
    if (cs(e).getPropertyValue(prop) !== val && e.getClientRects().length) throw new Error(ERR);
  };

  const visit = (root: Document | ShadowRoot) => {
    const d = root.ownerDocument ?? root as Document, masked: Element[] = [];
    let sheet: HTMLStyleElement | undefined;
    for (const e of root.querySelectorAll('*')) {
      if (e.shadowRoot) visit(e.shadowRoot);
      let mf = false;
      if (e.isConnected && ma(e, 'iframe,frame')) {
        let ch: Document | null = null;
        try { ch = (e as HTMLIFrameElement).contentDocument; } catch { mf = true; }
        if (ch?.documentElement) { frames.push([e as HTMLIFrameElement, ch, ch.location?.href]); visit(ch); }
        else if (!mf) { const r = rc(e); mf = e.hasAttribute('src') || (r.width > 0 && r.height > 0); }
      }
      const inp = ma(e, 'input,textarea'), ed = ma(e, '[contenteditable=""],[contenteditable=true i],[contenteditable=plaintext-only i]');
      const img = ma(e, 'img,svg') && ['alt', 'aria-label', 'title', 'src'].some(n => sens(ga(e, n)));
      let cv = false;
      if (ma(e, 'canvas')) { const r = rc(e), c = cs(e); cv = r.width > 0 && r.height > 0 && c.visibility === 'visible' && +c.opacity > 0; }
      if (!mf && !img && !cv && !ma(e, pw) && !((inp || ed) && named(e))) {
        const v = inp ? (e as HTMLInputElement).value
          : ed || (!e.childElementCount && !ma(e, 'script,style,title')) || ma(e, 'td,th,[role=cell],[role=gridcell]') ? e.textContent ?? '' : '';
        if (!v || !priv(v)) continue;
      }
      if (!sheet) {
        sheet = d.createElement('style');
        sheet.textContent = `[${mark}]{${imp('transition-property:none;opacity:0;visibility:hidden')}}`;
        const s = sheet; undo.push(() => s.remove());
        ('documentElement' in root ? root.head ?? root.documentElement : root).append(sheet);
      }
      markEl(e); masked.push(e);
    }
    for (const e of masked) {
      const c = cs(e), ct = c.display === 'contents', p = ct ? 'visibility' : 'opacity', v = ct ? 'hidden' : '0';
      if (c.getPropertyValue(p) !== v) hide(e, p, v);
    }
    count += masked.length;
  };

  const okAnn = (e: Element): boolean => {
    if (!e.isConnected || e.ownerDocument !== doc) return false;
    for (let n: Element | null = e; n; n = n.parentElement ?? (n.getRootNode() as ShadowRoot).host ?? null) {
      if (n.getAttributeNames().some(a => a.startsWith('data-browsen-mask-')) || (n === e && named(n)) || ma(n, pw)) return false;
    }
    const { value } = e as HTMLInputElement;
    if (sens(e.textContent ?? '') || (typeof value === 'string' && priv(value)) || priv(ga(e, 'href'))) return false;
    return !/hidden|collapse/.test(cs(e).visibility);
  };

  const de = doc.documentElement, n0 = (v: unknown) => typeof v === 'number' ? v : 0;
  const vw = +(de?.clientWidth || n0(typeof innerWidth < 'u' && innerWidth)) || 0;
  const vh = +(de?.clientHeight || n0(typeof innerHeight < 'u' && innerHeight)) || 0;
  const sx = n0(typeof scrollX < 'u' && scrollX), sy = n0(typeof scrollY < 'u' && scrollY);
  const dpr = typeof devicePixelRatio === 'number' && Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;

  const annotate = () => {
    if (!nodes.length) return 0;
    const ov = mk('div'), abs = imp('all:initial;position:absolute;pointer-events:none');
    ov.setAttribute('aria-hidden', 'true');
    ov.style.cssText = abs + imp('left:0;top:0;width:0;height:0;z-index:2147483647');
    const bg = ov.attachShadow({ mode: 'closed' });
    undo.push(() => ov.remove()); de.append(ov);
    const o = rc(ov), px = maxWidth && vw > maxWidth ? Math.min(22, Math.max(11, Math.round(11 * vw / maxWidth))) : 11;
    let n = 0;
    for (let i = 0; i < nodes.length; i++) {
      const nd = nodes[i]!, ref = refs[i];
      if (!ref || !/^e\d+$/.test(ref) || nd.nodeType !== 1 || !okAnn(nd as Element)) continue;
      const r = rc(nd as Element);
      if (r.width <= 0 || r.height <= 0) continue;
      const b = mk('span');
      b.style.cssText = abs + imp(`padding:1px 3px;border-radius:3px;color:#fff;background:#143d9c;font:bold ${px}px/1.3 monospace;white-space:nowrap;left:${r.left - o.left}px;top:${r.top - o.top}px`);
      b.textContent = ref; bg.append(b); n++;
    }
    if (!n) ov.remove();
    return n;
  };

  try {
    if (mask) visit(doc);
    for (const nd of nodes.splice(refs.length, closedCount)) {
      if (nd.nodeType !== 1 || !nd.isConnected) throw new Error(ERR);
      const e = nd as Element, ct = cs(e).display === 'contents';
      hide(e, ct ? 'display' : 'opacity', ct ? 'none' : '0'); markEl(e); count++;
    }
    return { count, annotatedCount: annotate(), url: location.href, ...(vw > 0 && vh > 0 && { vw, vh, sx, sy, dpr }) };
  } catch (e) { restore(); throw e; }
}

export function readViewport() {
  const d = document.documentElement;
  return { url: location.href, vw: d.clientWidth, vh: d.clientHeight, sx: scrollX, sy: scrollY, dpr: devicePixelRatio };
}
