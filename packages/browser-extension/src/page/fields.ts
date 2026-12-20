import type { Candidate } from '../mv3/page-fields.js';

export function readFields(
  isSecret: (name: string) => boolean, origin: string | null | undefined, labels: (string | null)[], refIndexes: number[], ...refs: Node[]
): Candidate[] {
  const doc = document, res: Candidate[] = labels.map(() => null);
  if (typeof origin === 'string' && self.origin !== origin) return res;
  const cl = (t: string) => t.replace(/\s+/g, ' ').trim();
  const key = (t: string) => cl(t).normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/\s*:\s*$/, '');
  const txt = (e: Element) => (e as HTMLElement).innerText ?? e.textContent ?? '';
  const ga = (e: Element, n: string) => e.getAttribute(n) ?? '', qa = (r: Document | ShadowRoot, s: string) => r.querySelectorAll(s);
  const vc = new Map<Element, boolean>();
  const vis = (e: Element): boolean => {
    let ok = vc.get(e);
    if (ok !== undefined) return ok;
    if ((ok = !e.matches('script,style,template,[hidden]'))) {
      const s = getComputedStyle(e);
      ok = s.display !== 'none' && !/hidden|collapse/.test(s.visibility) && s.opacity !== '0' && (!e.parentElement || vis(e.parentElement));
    }
    vc.set(e, ok); return ok;
  };
  let wh = false;
  const sec = (n: string) => {
    const h = isSecret(n.replace(/([a-z0-9])([A-Z])|_/g, '$1 $2').replace(/\b(?:iban|dni|nie|nif)\b|cuenta(?=.*iban)|(?<=iban.*)cuenta/gi, ''));
    return wh ||= h, h;
  };
  const aria = (e: Element) => ga(e, 'aria-labelledby').split(/\s+/).map(id => (e.getRootNode() as Document).getElementById(id)).filter((x): x is HTMLElement => !!x);
  const read = (e: Element): string => {
    if (!vis(e)) return '';
    const p = e.previousElementSibling;
    if (p && (p.matches('label,dt,th') || txt(p).trimEnd().endsWith(':')) && sec(key(txt(p)))) return '';
    if (aria(e).map(txt).some(sec) || sec(ga(e, 'aria-label'))) return '';
    const t = e.tagName;
    if (t === 'LABEL' && (e as HTMLLabelElement).control) return read((e as HTMLLabelElement).control!);
    if (/^(?:INPUT|TEXTAREA|SELECT)$/.test(t)) {
      const i = e as HTMLInputElement;
      if (/^(?:hidden|file)$/i.test(i.type) || [i.type, i.name, i.id, i.autocomplete, ...[...(i.labels ?? [])].map(txt)].some(sec)) return '';
      return t === 'SELECT' ? (e as HTMLSelectElement).selectedOptions[0]?.text ?? '' : i.value;
    }
    return txt(e);
  };
  const ms = new Map<string, Map<Node, string>>();
  for (const l of labels) if (l !== null) ms.set(key(l), new Map());
  const add = (n: string, nd: Node, v: string) => {
    const r = ms.get(n), raw = cl(v);
    if (r && r.size < 2 && raw && !sec(n)) r.set(nd, raw.slice(0, 1000));
  };
  const assoc = new Set<Element>();
  if (ms.size) {
    const rts: (Document | ShadowRoot)[] = [doc];
    for (let i = 0; i < rts.length; i++) for (const e of qa(rts[i]!, '*')) if (e.shadowRoot) rts.push(e.shadowRoot);
    for (const r of rts) {
      for (const l of qa(r, 'label') as NodeListOf<HTMLLabelElement>) {
        if (!l.control) continue;
        assoc.add(l); if (vis(l)) add(key(txt(l)), l.control, read(l.control));
      }
      for (const e of qa(r, '[aria-labelledby]')) {
        const src = aria(e).filter(vis);
        for (const l of src) assoc.add(l);
        const n = key(src.map(txt).join(' '));
        if (ms.has(n)) add(n, e, read(e));
      }
    }
    for (const l of qa(doc, 'dt,th')) {
      const n = vis(l) ? key(txt(l)) : '';
      if (!n || !ms.has(n)) continue;
      assoc.add(l);
      const nx = l.nextElementSibling, dt = l.tagName === 'DT';
      if (nx?.matches(dt ? 'dd' : 'td') && (dt || ga(l, 'scope') !== 'col')) add(n, nx, read(nx));
      else if (!dt && ga(l, 'scope') !== 'row') {
        const row = l.parentElement as HTMLTableRowElement | null, tbl = l.closest('table');
        if (!tbl || !row) continue;
        let col = 0;
        for (let i = 0; i < (l as HTMLTableCellElement).cellIndex; i++) {
          const c = row.children[i];
          if (c && /^T[DH]$/.test(c.tagName)) col += (c as HTMLTableCellElement).colSpan;
        }
        for (let r = row.rowIndex + 1; r < tbl.rows.length; r++) {
          let off = 0;
          const cell = [...tbl.rows[r]!.cells].find(c => (off += c.colSpan) > col);
          if (cell?.tagName === 'TD') add(n, cell, read(cell));
        }
      }
    }
    const tw = doc.createTreeWalker(doc.body ?? doc.documentElement, 4);
    for (let nd = tw.nextNode(); nd; nd = tw.nextNode()) {
      const p = nd.parentElement;
      if (!p || assoc.has(p) || assoc.has(p.closest('label,dt,th') ?? p) || p.closest('textarea,select,script,style,template')) continue;
      const raw = nd.nodeValue ?? '', c = raw.indexOf(':'), n = key(c < 0 ? raw : raw.slice(0, c));
      if (!ms.has(n) || !vis(p)) continue;
      const inl = c < 0 ? '' : cl(raw.slice(c + 1));
      if (inl) add(n, p, inl);
      else {
        let nx = nd.nextSibling;
        while (nx && nx.nodeType !== 1 && !nx.textContent?.trim()) nx = nx.nextSibling;
        const sib = nx?.nodeType === 1 ? nx as Element : key(txt(p)) === n ? p.nextElementSibling : null;
        if (sib) add(n, sib, read(sib));
      }
    }
    labels.forEach((l, i) => {
      if (l !== null) { const f = ms.get(key(l)); res[i] = f && f.size > 1 ? false : f?.values().next().value ?? null; }
    });
  }
  refs.forEach((nd, i) => {
    const e = nd instanceof Element ? nd : nd.parentElement;
    wh = false;
    if (e?.ownerDocument === doc) res[refIndexes[i]!] = cl(read(e)).slice(0, 1000) || (wh ? 0 : null);
  });
  return res;
}
