import type { FetchResult, FrameTable, StateBlock, TableScan } from '../mv3/page-data.js';

export function readTables(
  this: Node | undefined, isSecret: (name: string) => boolean, redacted: string, maxBytes: number,
  index?: number | null, maxRows?: number,
): TableScan | FrameTable | null {
  return readStateScripts.call(this, readLightTables, 7, isSecret, redacted, maxBytes, index, maxRows) as TableScan | FrameTable | null;
}

function readLightTables(
  this: Node | undefined, isSecret: (name: string) => boolean, redacted: string, maxBytes: number,
  index?: number | null, maxRows?: number,
): TableScan | FrameTable | null {
  const doc = document, GRID = '[role=grid],[role=treegrid],[role=table]', TBL = GRID + ',table', { max, min } = Math;
  const qa = <T extends Element>(r: Document | Element, s: string) => [...r.querySelectorAll<T>(s)];
  const ga = (e: Element, n: string) => e.getAttribute?.(n);
  const ref = index === null ? this : undefined;
  const refTbl = ref?.ownerDocument === doc ? (ref.nodeType === 1 ? ref as Element : ref.parentElement)?.closest(TBL) : null;
  if (index === null && !refTbl) return null;

  const tables = [
    ...qa<HTMLTableElement>(doc, 'table').filter(t => t.rows.length >= 2 && (!t.querySelector('table') || [...t.rows].some(r => [...r.cells].some(c => c.tagName === 'TH')))),
    ...qa(doc, GRID).filter(g => g.tagName !== 'TABLE'),
  ];
  let cut = false;
  const cl = (t: string) => { const s = t.replace(/\s+/g, ' ').trim(); cut ||= s.length > 500; return s.slice(0, 500); };
  const enc = new TextEncoder(), bytes = (v: unknown) => enc.encode(JSON.stringify(v)).byteLength;
  const shown = (c: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) => c.type === 'password' || isSecret(c.name || '') ? redacted
    : c.tagName === 'SELECT' ? [...(c as HTMLSelectElement).selectedOptions ?? []].map(o => o.text).join(', ') || (c.value ?? '')
    : /^(?:checkbox|radio)$/.test(c.type) ? ((c as HTMLInputElement).checked ? '[x]' : '[ ]') : c.value;
  // A select shows only its choice, but innerText lists every option: the text around it is read apart.
  const around = (n: Node): string => {
    if (n.nodeType === 3) return n.nodeValue ?? '';
    if ((n as Element).tagName === 'SELECT') return (n as Element).checkVisibility?.() === false ? ' ' : ` ${shown(n as HTMLSelectElement)} `;
    if (n.nodeType !== 1 || (n as Element).tagName === 'BR') return ' ';
    const { display, visibility } = getComputedStyle(n as Element);
    if (display === 'none' || visibility === 'hidden') return ' ';
    const text = (n as Element).querySelector('select') ? [...n.childNodes].map(around).join('') : (n as HTMLElement).innerText ?? '';
    return /^(?:inline|contents)/.test(display) ? text : ` ${text} `;
  };
  const cellTxt = (cell: HTMLElement) => cl([
    qa(cell, 'select').length ? [...cell.childNodes].map(around).join('') : cell.innerText ?? '',
    ...qa<HTMLInputElement | HTMLTextAreaElement>(cell, 'input:not([type=hidden]),textarea').map(shown),
  ].join(' '));
  const matrix = (rows: HTMLElement[][], hdrs: number, hRows?: HTMLTableRowElement[]) => {
    const sp = (v: number) => min(max((v || 1) | 0, 1), 100), out: string[][] = [];
    rows.forEach((cells, r) => {
      const row = out[r] ??= [];
      let c = 0;
      for (const cell of cells) {
        while (row[c] !== undefined) c++;
        const t = cellTxt(cell), hc = /^T[DH]$/.test(cell.tagName) ? cell as HTMLTableCellElement : 0, sg = hc && !hc.rowSpan;
        const rs = sg ? rows.length - r : sp(hc ? hc.rowSpan : +ga(cell, 'aria-rowspan')!), cs = sp(hc ? hc.colSpan : +ga(cell, 'aria-colspan')!);
        for (let dr = 0; dr < rs && r + dr < rows.length; dr++) {
          if (sg && hRows?.[r + dr]?.parentElement !== hRows?.[r]?.parentElement) break;
          const d = out[r + dr] ??= [];
          for (let dc = 0; dc < cs; dc++) d[c + dc] = dc && r >= hdrs ? '' : t;
        }
        c += cs;
      }
    });
    return out.map(r => Array.from(r, v => v ?? ''));
  };
  const read = (tbl: Element, idx: number, lim?: number): FrameTable => {
    let rows: HTMLElement[][], hdrs: number, total: number, hRows: HTMLTableRowElement[] | undefined, virt = false;
    const ht = tbl as HTMLTableElement;
    if (tbl.tagName === 'TABLE') {
      hRows = [...ht.rows]; rows = hRows.map(r => [...r.cells]);
      hdrs = ht.tHead?.rows.length || (rows[0]?.some(c => c.tagName === 'TH') && rows[0].every(c => c.tagName === 'TH' || !cl(c.innerText ?? '')) ? 1 : 0);
    } else {
      rows = qa(tbl, '[role=row]').filter(r => r.closest(TBL) === tbl).map(r => qa<HTMLElement>(r, '[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]'));
      hdrs = rows.findIndex(cs => !cs.some(c => ga(c, 'role') === 'columnheader'));
      if (hdrs < 0) hdrs = rows.length;
    }
    const dec = +ga(tbl, 'aria-rowcount')!;
    virt = dec > rows.length;
    total = (virt ? dec : rows.length) - hdrs;
    cut = false;
    const cells = matrix(rows.slice(0, max(hdrs, 1) + (lim ?? 0)), hdrs, hRows), w = max(0, ...cells.map(r => r.length)), hr = cells.slice(0, hdrs);
    const headers = Array.from({ length: w }, (_, c) => hdrs ? [...new Set(hr.map(r => r[c] ?? '').filter(Boolean))].join(' / ') : `col_${c + 1}`);
    const res: FrameTable = { index: idx, caption: cl(ht.caption?.innerText ?? ga(tbl, 'aria-label') ?? ''), headers, rowCount: max(0, total), ...(virt && { virtualized: true }) };
    if (bytes(res) > maxBytes - 128) { res.headers = []; res.truncated = true; }
    if (lim !== undefined) {
      res.rows = [];
      let rem = maxBytes - bytes(res) - 128;
      for (const row of cells.slice(hdrs, hdrs + lim)) {
        if ((rem -= bytes(row) + 1) < 0) { res.truncated = true; break; }
        res.rows.push(row);
      }
    }
    if (cut) res.truncated = true;
    return res;
  };
  if (index === null) return read(refTbl!, tables.indexOf(refTbl!), maxRows);
  if (index === undefined) {
    const summaries: FrameTable[] = [];
    let rem = maxBytes - 128;
    for (const [i, t] of tables.entries()) { const s = read(t, i); if ((rem -= bytes(s) + 1) < 0) break; summaries.push(s); }
    return { count: tables.length, summaries };
  }
  const sel = tables[index];
  return { count: tables.length, ...(sel && { selected: read(sel, index, maxRows) }) };
}

// The packaged entry point also wraps the synchronous table and list readers.
export function readStateScripts(limit: number, maxTotal?: number, maxBlocks?: number): StateBlock[];
export function readStateScripts(this: unknown, limit: (...args: never[]) => unknown, maxTotal: number, ...args: unknown[]): unknown;
export function readStateScripts(this: unknown, limit: number | ((...args: never[]) => unknown), maxTotal = 4_000_000, ...args: unknown[]): unknown {
  if (typeof limit === 'function') {
    const list = maxTotal === 13;
    const base = list ? document.querySelector('main,[role=main]') ?? document.body : document;
    if (!base || (list && !args[0])) return limit.apply(this, args as never[]);
    const roots: (ParentNode & Node)[] = [base];
    let closed = false;
    for (const root of roots) for (const el of root.querySelectorAll('*')) {
      const shadow = el.shadowRoot;
      if (shadow?.mode === 'closed') closed = true;
      else if (shadow) roots.push(shadow);
      else if (globalThis.chrome?.dom && el instanceof HTMLElement && chrome.dom.openOrClosedShadowRoot(el)?.mode === 'closed') closed = true;
    }
    // Only the isolated world's own property is shadowed, for this synchronous call.
    const own = Object.getOwnPropertyDescriptor(base, 'querySelectorAll'), query = base.querySelectorAll.bind(base);
    if (roots.length > 1) Object.defineProperty(base, 'querySelectorAll', {
      configurable: true, value: (s: string) => roots.flatMap(r => [...(r === base ? query(s) : r.querySelectorAll(s))]),
    });
    try {
      const result = limit.apply(this, args as never[]);
      if (closed && result) Object.assign(result, { closedShadow: true });
      return result;
    } finally {
      if (roots.length > 1) {
        if (own) Object.defineProperty(base, 'querySelectorAll', own);
        else Reflect.deleteProperty(base, 'querySelectorAll');
      }
    }
  }
  const maxBlocks = args[0] as number | undefined;
  const blocks: StateBlock[] = [], enc = typeof TextEncoder < 'u' ? new TextEncoder() : 0, J = JSON.stringify;
  let rem = maxTotal - (maxBlocks === undefined ? 2 : 0);
  const push = (source: StateBlock['source'], text: unknown) => {
    if (typeof text !== 'string' || text.length > limit || blocks.length >= (maxBlocks ?? 32)) return;
    const b = { source, text }, j = J(b), n = (enc ? enc.encode(j).byteLength : encodeURIComponent(j).replace(/%[\da-f]{2}/gi, 'x').length) + 1;
    if (n <= rem) { rem -= n; blocks.push(b); }
  };
  if (maxBlocks !== undefined) {
    const w = window as unknown as Record<string, unknown>;
    for (const [s, k] of [['nuxt', '__NUXT__'], ['apollo', '__APOLLO_STATE__'], ['react_query', '__REACT_QUERY_STATE__']] as const) {
      if (blocks.length >= maxBlocks || rem <= 0) break;
      try { push(s, J(w[k])); } catch {}
    }
    return blocks;
  }
  const d = document, q = (s: string) => d.querySelector(s)?.textContent;
  push('next', q('script#__NEXT_DATA__'));
  push('nuxt', q('script#__NUXT_DATA__'));
  for (const s of d.querySelectorAll('script[type="application/ld+json" i]')) push('json_ld', s.textContent);
  return blocks;
}

export async function fetchPage(
  url: string, origin: string, controllerKey: string, timeoutMs: number, maxBytes: number, maxChars: number,
): Promise<FetchResult | { redirect: true } | null> {
  if (location.origin !== origin) return null;
  const ac = new AbortController(), g = globalThis as unknown as Record<string, AbortController>;
  g[controllerKey] = ac;
  try {
    const r = await fetch(url, { credentials: 'include', redirect: 'manual', signal: AbortSignal.any([ac.signal, AbortSignal.timeout(timeoutMs)]) });
    if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) return { redirect: true };
    const u = new URL(r.url);
    if (u.origin !== location.origin) return null;
    const ct = r.headers.get('content-type') ?? '';
    const out = { status: r.status, ok: r.ok, contentType: ct, url: u.origin + u.pathname.replace(/;[^/]*/g, ''), text: '', truncated: false };
    if (ct && !/^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|javascript)\b)/i.test(ct)) {
      void r.body?.cancel();
      const l = r.headers.get('content-length');
      return { ...out, binary: true, bytes: l !== null && /^\d+$/.test(l.trim()) ? +l : null };
    }
    if (!r.body) return out;
    const rd = r.body.getReader();
    let dec = new TextDecoder();
    try { dec = new TextDecoder(/charset="?([\w-]+)/i.exec(ct)?.[1]); } catch { /* An unknown name reads as UTF-8. */ }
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
        for (const n of b.querySelectorAll('script,style,noscript,template,svg')) n.remove();
        for (const n of b.querySelectorAll('br,p,div,li,section,article,header,footer,h1,h2,h3,h4,h5,h6,td,th,tr')) { n.before(' '); n.after(' '); }
      }
      text = (b?.textContent ?? '').replace(/\s+/g, ' ').trim();
    }
    return { ...out, text: text.slice(0, maxChars), truncated: cut || text.length > maxChars };
  } finally { delete g[controllerKey]; }
}
