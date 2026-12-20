import type { CardText } from '../mv3/handover-card.js';

export function cardScript(binding: string, token: string, t: CardText, css: string, visibleMs: number): void {
  const g = globalThis as unknown as Record<string, ((p: string) => void) | undefined>, doc = document, rep = g[binding];
  if (typeof rep !== 'function' || ((globalThis as unknown as Window).top && (globalThis as unknown as Window).top !== (globalThis as unknown as Window))) return;
  const mk = (tag: string, cls?: string) => { const e = doc.createElement(tag); if (cls) e.className = cls; return e; };
  const mount = () => {
    if (doc.querySelector('browsen-handover')) return;
    const host = mk('browsen-handover'), root = host.attachShadow({ mode: 'closed' }), st = mk('style'), card = mk('div', 'card');
    st.textContent = css;
    card.setAttribute('role', 'alertdialog'); card.setAttribute('aria-label', t.title);
    for (const [c, v] of [['title', t.title], ['text', t.text], ['agent', t.agent], ['origin', t.origin]] as const) {
      if (v) { const p = mk('p', c); p.textContent = v; card.append(p); }
    }
    const shown = new Map<Element, number>(), IO = (g as unknown as { IntersectionObserver?: new (cb: (e: { target: Element; isIntersecting: boolean; isVisible?: boolean }[]) => void, o: object) => { observe(t: Element): void } }).IntersectionObserver;
    const obs = IO && new IO(es => {
      for (const e of es) {
        if (e.isIntersecting && e.isVisible === true) { if (!shown.has(e.target)) shown.set(e.target, Date.now()); }
        else shown.delete(e.target);
      }
    }, { trackVisibility: true, delay: 100, threshold: [1] });
    const hint = mk('p', 'hint'), row = mk('div', 'row');
    for (const [c, lbl, action] of [['done', t.done, 'done'], ['cancel', t.cancel, 'cancel'], ['site', t.site24h, 'site24h'], ['site', t.siteAlways, 'siteAlways']] as const) {
      if (!lbl) continue;
      const b = mk('button', c) as HTMLButtonElement;
      b.type = 'button'; b.textContent = lbl;
      b.addEventListener('pointerdown', e => e.preventDefault());
      b.addEventListener('click', e => {
        if (!e.isTrusted) return;
        const s = shown.get(b);
        if (s !== undefined && Date.now() - s >= visibleMs) rep(JSON.stringify({ token, action }));
        else if (t.blocked) hint.textContent = t.blocked;
      });
      obs?.observe(b); row.append(b);
    }
    const ring = mk('div', 'ring'), sel = `[data-browsen-handover="${token}"]`, { min, max } = Math, px = (n: number) => n + 'px';
    card.append(row, hint); root.append(st, card, ring);
    let raf = 0;
    const place = () => {
      raf = 0;
      if (!host.isConnected) { if (typeof removeEventListener === 'function') { removeEventListener('scroll', sched, true); removeEventListener('resize', sched); } return; }
      const b = doc.querySelector(sel)?.getBoundingClientRect(), iw = innerWidth, ih = innerHeight;
      const vis = b && b.width > 0 && b.height > 0 && b.bottom > 0 && b.top < ih;
      ring.style.display = vis ? 'block' : 'none';
      if (vis) {
        Object.assign(ring.style, { top: px(b.top - 5), left: px(b.left - 5), width: px(b.width + 4), height: px(b.height + 4) });
        const cw = card.offsetWidth, ch = card.offsetHeight, side = b.right + 16 + cw < iw;
        Object.assign(card.style, {
          top: px(side ? min(max(8, b.top - 8), max(8, ih - ch - 8)) : b.bottom + 12 + ch < ih ? b.bottom + 12 : max(8, b.top - ch - 12)),
          left: px(side ? b.right + 16 : min(max(8, b.left), max(8, iw - cw - 8))), right: '',
        });
      } else Object.assign(card.style, { top: '16px', right: '16px', left: '' });
    };
    const sched = () => { if (!raf) raf = requestAnimationFrame(place); };
    (doc.body ?? doc.documentElement).append(host);
    place();
    if (doc.querySelector(sel) && typeof addEventListener === 'function') {
      addEventListener('scroll', sched, { capture: true, passive: true });
      addEventListener('resize', sched, { passive: true });
    }
  };
  doc.readyState === 'loading' ? doc.addEventListener('DOMContentLoaded', mount, { once: true }) : mount();
}
