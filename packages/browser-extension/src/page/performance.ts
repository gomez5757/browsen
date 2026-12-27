export async function readVitals(listenMs: number) {
  type E = PerformanceEntry & { element?: Element | null; hadRecentInput?: boolean; value?: number; interactionId?: number };
  const obs: [PerformanceObserver, (e: E[]) => void][] = [], pf = performance, PO = typeof PerformanceObserver < 'u' ? PerformanceObserver : 0, max = Math.max;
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
  const t0 = pf.now();
  watch('event', es => { for (const e of es) if (e.interactionId && e.startTime >= t0) inp = max(inp ?? 0, e.duration); }, 16);
  try {
    await new Promise(r => setTimeout(r, listenMs));
    for (const [o, fn] of obs) fn(o.takeRecords());
  } finally { for (const [o] of obs) o.disconnect(); }
  const sc = (v: number | undefined, g: number, p: number) => v === undefined ? null : { value: v, rating: v <= g ? 'good' as const : v <= p ? 'needs-improvement' as const : 'poor' as const };
  const nav = pf.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined, el = lcp?.element;
  return {
    lcp: sc(lcp?.startTime, 2500, 4000),
    lcpElement: el ? { tag: el.localName.slice(0, 40), text: ((el as HTMLElement).innerText ?? '').replace(/\s+/g, ' ').trim().slice(0, 40) } : null,
    cls: sc(hasCls ? +cls.toFixed(8) : undefined, 0.1, 0.25), inp: sc(inp, 200, 500),
    fcp: sc(pf.getEntriesByName('first-contentful-paint', 'paint')[0]?.startTime, 1800, 3000),
    ttfb: sc(nav && nav.responseStart > 0 ? nav.responseStart - nav.startTime : undefined, 800, 1800),
  };
}

export function auditAccessibility(limit: number) {
  type Impact = 'minor' | 'moderate' | 'serious' | 'critical';
  const IMPS: Impact[] = ['minor', 'moderate', 'serious', 'critical'];
  const doc = document, rules = new Map<string, { id: string; impact: Impact; count: number; examples: { selector: string; text: string }[] }>();
  const ga = (n: Element, a: string) => n.getAttribute(a), ha = (n: Element, a: string) => n.hasAttribute(a), tr = (s?: string | null) => s?.trim() ?? '';
  const rep = (id: string, imp: number, n: Element) => {
    let r = rules.get(id);
    if (!r) rules.set(id, r = { id, impact: IMPS[imp]!, count: 0, examples: [] });
    if (++r.count > 5) return;
    const c = n.classList[0], esc = CSS.escape;
    r.examples.push({
      selector: (n.localName.slice(0, 24) + (n.id ? '#' + esc(n.id.slice(0, 32)) : '') + (c ? '.' + esc(c.slice(0, 24)) : '')).slice(0, 80),
      text: ((n as HTMLElement).innerText?.replace(/\s+/g, ' ').trim() ?? '').slice(0, 40),
    });
  };
  const nodes: Element[] = [], roots = [doc.createTreeWalker(doc, 1)], ids = new Map<Node, Map<string, Element[]>>();
  const maxN = Number.isFinite(limit) ? Math.min(5000, Math.max(1, limit | 0)) : 5000;
  let truncated = false;
  while (roots.length) {
    const n = roots.at(-1)!.nextNode() as Element | null;
    if (!n) { roots.pop(); continue; }
    if (nodes.length === maxN) { truncated = true; break; }
    nodes.push(n);
    if (n.shadowRoot) roots.push(doc.createTreeWalker(n.shadowRoot, 1));
    if (!n.id) continue;
    const rt = n.getRootNode();
    let ix = ids.get(rt);
    if (!ix) ids.set(rt, ix = new Map());
    const m = ix.get(n.id);
    if (m) m.push(n); else ix.set(n.id, [n]);
  }
  const toks = (v: string | null) => tr(v).split(/\s+/).filter(Boolean);
  const idRefs = 'activedescendant controls describedby details errormessage flowto labelledby owns'.split(' ').map(s => 'aria-' + s).concat('for');
  const names = new Map<Element, boolean>(), hidden = new Map<Element, number>(), styles: CSSStyleDeclaration[] = [];
  const parentOf = (n: Element) => n.assignedSlot ?? n.parentElement ?? (n.getRootNode() as ShadowRoot).host;
  const directText = (n: Element) => { for (let c = n.firstChild; c; c = c.nextSibling) if (c.nodeType === 3 && tr(c.textContent)) return true; return false; };
  for (let i = nodes.length; i--;) {
    const n = nodes[i]!, st = styles[i] = getComputedStyle(n);
    if (ga(n, 'aria-hidden') === 'true' || st.display === 'none' || st.visibility !== 'visible') { names.delete(n); continue; }
    if (!tr(ga(n, 'aria-label')) && !tr(ga(n, 'alt')) && !directText(n) && !names.get(n)) continue;
    names.set(n, true);
    const p = parentOf(n);
    if (p) names.set(p, true);
  }
  type C = [number, number, number, number];
  const bgs = new Map<Element, C | null>();
  const col = (v: string): C | undefined => {
    const m = /^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\s*\)$/.exec(v);
    return m ? [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 1)] : undefined;
  };
  const blend = (f: C, b: C): C => { const a = f[3], ia = 1 - a; return [f[0] * a + b[0] * ia, f[1] * a + b[1] * ia, f[2] * a + b[2] * ia, 1]; };
  const lum = (c: C) => {
    const ch = (v: number) => { const s = v / 255; return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    return ch(c[0]) * 0.2126 + ch(c[1]) * 0.7152 + ch(c[2]) * 0.0722;
  };
  const html = doc.documentElement;
  if (html?.localName === 'html' && !tr(ga(html, 'lang'))) rep('html-has-lang', 2, html);
  const dups = new Set<Element[]>();
  let prevH = 0;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!, tag = n.localName, st = styles[i]!, ix = ids.get(n.getRootNode());
    for (const a of idRefs) for (const id of toks(ga(n, a))) { const m = ix?.get(id); if (m && m.length > 1) dups.add(m); }
    const p = parentOf(n), bits = (ga(n, 'aria-hidden') === 'true' ? 1 : 0) | (ha(n, 'inert') ? 2 : 0) | (+st.opacity < 1 ? 4 : 0) | ((p && hidden.get(p)) || 0);
    hidden.set(n, bits);
    const behind = p ? bgs.get(p) : undefined, bg = col(st.backgroundColor);
    const background = st.backgroundImage !== 'none' || (bits & 4) || !bg ? null : bg[3] === 1 ? bg : behind === null ? null : blend(bg, behind ?? [255, 255, 255, 1]);
    bgs.set(n, background);
    if (st.visibility !== 'visible' || (!n.getClientRects().length && st.display !== 'contents') || (bits & 2)) continue;
    const ti = ga(n, 'tabindex'), dis = n.matches(':disabled');
    if (ti !== null && +ti > 0) rep('tabindex', 2, n);
    if ((bits & 1) && !dis && ((n as HTMLElement).tabIndex >= 0 || (n as HTMLElement).isContentEditable || /^[-+]?\d+$/.test(tr(ti)))) rep('aria-hidden-focus', 2, n);
    if (bits & 1) continue;
    const role = toks(ga(n, 'role'))[0], title = tr(ga(n, 'title')), labels = (n as HTMLInputElement).labels;
    const named = !!(tr(ga(n, 'aria-label')) || title
      || toks(ga(n, 'aria-labelledby')).some(id => ix?.get(id)?.some(l => tr(l.textContent) || tr(ga(l, 'aria-label'))))
      || (labels && [...labels].some(l => names.get(l))));
    const cn = named || names.get(n), inp = n as HTMLInputElement, bt = tag === 'input' && /^(?:button|image|submit|reset)$/.test(inp.type);
    if (tag === 'img' && !ha(n, 'alt') && !named && role !== 'presentation' && role !== 'none') rep('image-alt', 3, n);
    if (tag === 'button' || role === 'button' || bt) {
      if (!cn && !(bt && (inp.type === 'image' ? tr(ga(n, 'alt')) : inp.type === 'button' ? tr(inp.value) : tr(inp.value) || !ha(n, 'value')))) rep('button-name', 3, n);
    } else if (role === 'link' || ((tag === 'a' || tag === 'area') && ha(n, 'href'))) {
      if (!cn && !tr(ga(n, 'alt'))) rep('link-name', 2, n);
    } else if (/^(?:input|textarea|select)$/.test(tag) || /^(?:combobox|textbox|listbox|slider|spinbutton|checkbox|radio|switch)$/.test(role ?? '')) {
      if (!named && inp.type !== 'hidden') rep('label', 3, n);
    }
    if (tag === 'iframe' && !title) rep('frame-title', 2, n);
    const h = role === 'heading' ? +ga(n, 'aria-level')! || 2 : /^h[1-6]$/.test(tag) ? +tag[1]! : 0;
    if (h) { if (!cn) rep('empty-heading', 0, n); if (prevH && h > prevH + 1) rep('heading-order', 1, n); prevH = h; }
    const fg = !dis && directText(n) && col(st.color);
    if (fg && fg[3] > 0 && background) {
      const l1 = lum(blend(fg, background)), l2 = lum(background);
      if ((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05) < (parseFloat(st.fontSize) >= (+st.fontWeight >= 700 ? 56 / 3 : 24) ? 3 : 4.5)) rep('color-contrast', 2, n);
    }
  }
  for (const m of dups) for (const n of m.slice(1)) rep('duplicate-id-aria', 3, n);
  return { scanned: nodes.length, truncated, rules: [...rules.values()] };
}

/** What a trace says about the page: time by kind of work, without counting nested tasks twice, and its longest tasks. */
export function summarizeTrace(
  _op: number,
  traced: { s: number; e: number; n: string; u?: string; p?: number; d?: number }[],
  truncated: boolean,
  pid?: number | null,
  threadEntries?: [number, number][],
  framePidList?: number[],
) {
  let list = traced;
  if (threadEntries) {
    const threads = new Map(threadEntries);
    if (pid == null) {
      const renderers = [...threads.keys()], framePids = new Set(framePidList), own = renderers.filter(p => framePids.has(p));
      pid = renderers.length === 1 ? renderers[0] : own.length === 1 ? own[0] : undefined;
    }
    const tid = threads.get(pid!);
    if (tid === undefined) return null;
    list = traced.filter(e => e.p === pid && e.d === tid);
  }
  const events = list.map(({ s, e, n, u }) => {
    const c = /^(Paint|Raster|Composite|Commit|Layerize|PrePaint)/.test(n) ? 3
      : /^(Layout|UpdateLayoutTree|RecalculateStyles|UpdateLayerTree)/.test(n) ? 2
      : /^(EvaluateScript|FunctionCall|EventDispatch|RunMicrotasks|TimerFire|FireAnimationFrame|CompileScript|V8\.|v8\.)/.test(n) ? 1 : 0;
    const t = n === 'RunTask' || n === 'ThreadControllerImpl::RunTask';
    return { s, e, c, t, u: c === 1 || t ? u : undefined };
  });
  const categories = ['other', 'scripting', 'rendering', 'painting'] as const;
  const bounds = events.flatMap(({ s, e, c }) => [[s, c, 1] as const, [e, c, -1] as const]).sort((a, b) => a[0] - b[0]);
  const categoryMs = { scripting: 0, rendering: 0, painting: 0, other: 0 }, active = [0, 0, 0, 0];
  let prev = bounds[0]?.[0] ?? 0;
  for (const [time, c, d] of bounds) {
    let i = 3;
    while (i >= 0 && !active[i]) i--;
    if (i >= 0) categoryMs[categories[i]!] += (time - prev) / 1000;
    active[c] = active[c]! + d;
    prev = time;
  }
  const scripts = events.filter(e => e.u).sort((a, b) => a.s - b.s), tasks: typeof events = [];
  for (const t of events.filter(e => e.t).sort((a, b) => a.s - b.s || b.e - a.e)) {
    const outer = tasks.at(-1);
    if (!outer || t.s >= outer.e) tasks.push(t);
  }
  const longTasks = tasks.filter(t => t.e - t.s > 50_000).sort((a, b) => (b.e - b.s) - (a.e - a.s)).slice(0, 10).map(t => {
    const scriptUrl = t.u ?? scripts.find(e => e.s >= t.s && e.e <= t.e)?.u;
    return { durationMs: (t.e - t.s) / 1000, ...(scriptUrl && { scriptUrl }) };
  });
  return { categoryMs, longTasks, truncated };
}
