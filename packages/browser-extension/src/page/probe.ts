export function hasLargeCanvas(): boolean {
  const vw = innerWidth || document.documentElement.clientWidth || 1;
  const vh = innerHeight || document.documentElement.clientHeight || 1;
  for (const canvas of document.querySelectorAll('canvas')) {
    const { width, height } = canvas.getBoundingClientRect();
    if (width >= 200 && height >= 150 && (width * height) / (vw * vh) >= 0.35) return true;
  }
  return false;
}

export function idleSample(): string | null {
  if (document.readyState !== 'complete') return null;
  const pending: Window[] = [window];
  let count = 0;
  while (pending.length) {
    const frame = pending.pop()!;
    try { count += frame.performance.getEntriesByType('resource').length; } catch { /* Cross-origin frame. */ }
    for (let i = 0; i < frame.length; i++) pending.push(frame.frames[i]!);
  }
  return window.performance.timeOrigin + ':' + count;
}

export function diffProbe(chk: boolean) {
  try {
    const d = document, u = location.href;
    if (d.querySelector('iframe,frame')) return null;
    const K = Symbol.for('browsen.dp');
    let st = (d as unknown as Record<symbol, {
      d: Document; u: string; dirty: boolean; sh: boolean; o: MutationObserver | null;
      wm: WeakMap<Element, number>; nid: number;
    }>)[K];
    if (!st || st.d !== d || st.u !== u) {
      if (st?.o) try { st.o.disconnect(); } catch { /* already gone */ }
      const ns = { d, u, dirty: true, sh: false, o: null as MutationObserver | null, wm: new WeakMap<Element, number>(), nid: 1 };
      const EP = Element.prototype as Element & { attachShadow?: ((init: ShadowRootInit) => ShadowRoot) & Record<symbol, number> };
      const orig = EP.attachShadow;
      if (orig && !orig[K]) {
        const w = function (this: Element, init: ShadowRootInit) {
          try {
            ns.sh = true;
            const cur = (d as unknown as Record<symbol, { sh: boolean }>)[K];
            if (cur) cur.sh = true;
          } catch { /* ignore */ }
          return orig.call(this, init);
        };
        Object.defineProperty(w, K, { value: 1 });
        try { EP.attachShadow = w as typeof orig; } catch { return null; }
      }
      if (typeof MutationObserver !== 'function') return null;
      ns.o = new MutationObserver(() => { ns.dirty = true; });
      ns.o.observe(d.documentElement || d, { subtree: true, childList: true, attributes: true, characterData: true });
      Object.defineProperty(d, K, { value: ns, configurable: true });
      st = ns;
    }
    if (chk && st.dirty) return null;
    if (st.sh) return null;
    const ad = (d as Document & { adoptedStyleSheets?: readonly unknown[] }).adoptedStyleSheets;
    if (ad?.length) return null;
    const a = d.getElementsByTagName('*');
    let fc = 0, h = 2166136261, ch = 2166136261;
    const m = (v: number, x: unknown) => {
      const t = String(x);
      for (let i = 0; i < t.length; i++) v = Math.imul(v ^ t.charCodeAt(i), 16777619);
      return Math.imul(v ^ 31, 16777619);
    };
    for (let i = 0; i < a.length; i++) {
      const e = a[i]!;
      if (e.shadowRoot) return null;
      const g = e.localName;
      if (g && g.indexOf('-') >= 0) return null;
      if (g === 'iframe' || g === 'frame') return null;
      if (g === 'template' && e.hasAttribute?.('shadowrootmode')) return null;
      if (g === 'input' || g === 'textarea' || g === 'select') {
        const ctrl = e as HTMLInputElement & HTMLSelectElement;
        fc++;
        h = m(h, g);
        h = m(h, ctrl.value);
        h = m(h, ctrl.checked ? 1 : 0);
        h = m(h, ctrl.indeterminate ? 1 : 0);
        h = m(h, ctrl.selectedIndex);
        h = m(h, ctrl.disabled ? 1 : 0);
        h = m(h, ctrl.readOnly ? 1 : 0);
        h = m(h, ctrl.hidden ? 1 : 0);
        h = m(h, ctrl.files ? ctrl.files.length : 0);
        if (g === 'select' && ctrl.multiple && ctrl.options) {
          for (let j = 0; j < ctrl.options.length; j++) h = m(h, ctrl.options[j]!.selected ? 1 : 0);
        }
      } else if (g === 'style' || g === 'link') {
        h = m(h, g);
        h = m(h, e.textContent || '');
        h = m(h, e.getAttribute?.('href') || '');
        h = m(h, (e as HTMLLinkElement).disabled ? 1 : 0);
      }
    }
    const ss = d.styleSheets;
    if (!ss) return null;
    ch = m(ch, ss.length);
    for (let i = 0; i < ss.length; i++) {
      const s = ss[i]!;
      ch = m(ch, s.disabled ? 1 : 0);
      ch = m(ch, s.href || '');
      ch = m(ch, s.media ? s.media.mediaText : '');
      let r: CSSRuleList;
      try { r = s.cssRules; } catch { return null; }
      if (!r || r.length > 200) return null;
      ch = m(ch, r.length);
      for (let j = 0; j < r.length; j++) ch = m(ch, r[j]!.cssText);
    }
    const ae = d.activeElement;
    let fid = 0;
    if (ae) {
      fid = st.wm.get(ae) ?? 0;
      if (!fid) st.wm.set(ae, fid = st.nid++);
    }
    if (!chk) st.dirty = false;
    return `${u}\0${a.length}\0${fc}\0${h >>> 0}\0${ch >>> 0}\0${fid}`;
  } catch {
    return null;
  }
}
