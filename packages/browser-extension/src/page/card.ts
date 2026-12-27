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
    for (const [c, v] of [['title', t.title], ['text', t.text], ['agent', t.agent], ['origin', t.text.includes((t.origin ?? '').replace(/^https?:\/\//, '')) ? '' : t.origin]] as const) {
      if (v) { const p = mk('p', c); p.textContent = v; card.append(p); }
    }
    const shown = new Map<Element, number>();
    const options = { trackVisibility: true, delay: 100, threshold: [1] };
    const visible = (e: IntersectionObserverEntry) => e.isIntersecting && e.intersectionRatio === 1 &&
      (e as IntersectionObserverEntry & { isVisible?: boolean }).isVisible === true;
    const IO = globalThis.IntersectionObserver;
    const obs = IO && new IO(es => {
      for (const e of es) {
        if (!visible(e)) shown.delete(e.target);
        else if (!shown.has(e.target)) shown.set(e.target, Date.now());
      }
    }, options);
    obs?.observe(card);
    let visibleSince = Date.now();
    const reset = () => { visibleSince = Date.now(); };
    const hint = mk('p', 'hint'), row = mk('div', 'row');
    for (const [c, lbl, action] of [['done', t.done, 'done'], ['cancel', t.cancel, 'cancel'], ['site', t.site24h, 'site24h'], ['site', t.siteAlways, 'siteAlways']] as const) {
      if (!lbl) continue;
      const b = mk('button', c) as HTMLButtonElement;
      b.type = 'button'; b.textContent = lbl;
      b.addEventListener('pointerdown', e => e.preventDefault());
      b.addEventListener('click', e => {
        if (!e.isTrusted) return;
        const clear = () => {
          const r = b.getBoundingClientRect();
          return !doc.hidden && host.isConnected && Date.now() - visibleSince >= visibleMs && [b, card].every(el => Date.now() - (shown.get(el) ?? Infinity) >= visibleMs)
            && doc.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === host;
        };
        if (IO && clear()) {
          // A new observation must include any overlay installed since the last delivery.
          const check = new IO(es => {
            check.disconnect();
            if (es.length === 2 && es.every(visible) && clear()) rep(JSON.stringify({ token, action }));
          }, options);
          check.observe(card); check.observe(b);
          // The card goes away between the two clicks of a double click, and the second one pressed the page below.
          // Only at this spot, and never over the button under review: the agent's own click goes there.
          const { clientX: x, clientY: y } = e, at = target?.getBoundingClientRect();
          if (typeof addEventListener === 'function' && !(at && x >= at.left && x <= at.right && y >= at.top && y <= at.bottom)) {
            const types = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick'];
            const hold = (next: Event) => {
              const { clientX, clientY } = next as MouseEvent;
              if (next.isTrusted && Math.hypot(clientX - x, clientY - y) < 8) { next.preventDefault(); next.stopImmediatePropagation(); }
            };
            for (const type of types) addEventListener(type, hold, true);
            setTimeout(() => { for (const type of types) removeEventListener(type, hold, true); }, 700);
          }
        } else if (t.blocked) hint.textContent = t.blocked;
      });
      obs?.observe(b); row.append(b);
    }
    const ring = mk('div', 'ring'), sel = `[data-browsen-handover="${token}"]`, { min, max } = Math, px = (n: number) => n + 'px';
    card.append(row, hint); root.append(st, card, ring);
    let raf = 0, spot = -1, whole = false, cachedRects: DOMRect[] | null = null;
    const target = doc.querySelector(sel);
    // What the person has to review: written text, fields and pictures in view.
    const content = () => {
      const out: DOMRect[] = [], walker = doc.createTreeWalker(doc.body ?? doc.documentElement, 5), range = doc.createRange();
      for (let n = walker.nextNode(), i = 0; n && i < 5000; n = walker.nextNode(), i++) {
        if (n.nodeType === 3) {
          if (!n.nodeValue?.trim()) continue;
          range.selectNodeContents(n); out.push(...range.getClientRects());
        } else if ((n as Element).matches('input,textarea,select,img,video,canvas,iframe,[contenteditable]')) out.push((n as Element).getBoundingClientRect());
      }
      return out.filter(r => r.width && r.height && r.bottom > 0 && r.top < innerHeight);
    };
    const place = () => {
      raf = 0;
      if (!host.isConnected) { if (typeof removeEventListener === 'function') { removeEventListener('scroll', sched, true); removeEventListener('resize', resized); } return; }
      const b = (target?.isConnected ? target : doc.querySelector(sel))?.getBoundingClientRect(), iw = innerWidth, ih = innerHeight;
      const vis = b && b.width > 0 && b.height > 0 && b.bottom > 0 && b.top < ih;
      whole = !!vis && b.top >= 0 && b.bottom <= ih;
      ring.style.display = vis ? 'block' : 'none';
      if (vis) {
        Object.assign(ring.style, { top: px(b.top - 5), left: px(b.left - 5), width: px(b.width + 4), height: px(b.height + 4) });
        const cw = card.offsetWidth, ch = card.offsetHeight, right = max(8, iw - cw - 16);
        const x = min(max(8, b.left), max(8, iw - cw - 8)), y = min(max(8, b.top - 8), max(8, ih - ch - 8));
        // Beside, below, to the left, above, or in a corner. The bottom right one belongs to the system notification.
        const spots = [[b.right + 16, y], [x, b.bottom + 12], [b.left - cw - 16, y], [x, b.top - ch - 12], [right, 16], [16, 16], [16, ih - ch - 16]] as [number, number][];
        const fits = ([l, t]: [number, number]) => l >= 8 && t >= 8 && l + cw <= iw && t + ch <= ih;
        if (spot < 0 || !fits(spots[spot]!)) {
          const rects = cachedRects ??= content(), covered = (l: number, t: number, r: DOMRect) => max(0, min(l + cw, r.right) - max(l, r.left)) * max(0, min(t + ch, r.bottom) - max(t, r.top));
          let least = Infinity;
          spot = 4;
          spots.forEach((s, i) => {
            const cost = fits(s) ? rects.reduce((n, r) => n + covered(...s, r), covered(...s, b) * 1000) : Infinity;
            if (cost < least) { least = cost; spot = i; }
          });
        }
        const [l, t] = spots[spot]!;
        Object.assign(card.style, { top: px(max(8, t)), left: px(max(8, l)), right: '' });
      } else Object.assign(card.style, { top: '16px', right: '16px', left: '' });
    };
    const sched = () => { if (!raf) raf = requestAnimationFrame(place); };
    // The window shrinks when Chrome shows its bars: what was in view stays in view.
    const resized = () => { cachedRects = null; if (whole) look(); sched(); };
    // Re-arm the minimum viewing time when returning from another tab.
    doc.addEventListener('visibilitychange', reset);
    const cleanup = new MutationObserver(() => {
      if (!host.isConnected) {
        doc.removeEventListener('visibilitychange', reset);
        if (typeof removeEventListener === 'function') {
          removeEventListener('scroll', sched, true);
          removeEventListener('resize', resized);
        }
        obs?.disconnect();
        cleanup.disconnect();
      }
    });
    const parent = doc.body ?? doc.documentElement;
    parent.append(host);
    cleanup.observe(parent, { childList: true });
    // The button to review may be far below what is in view.
    const look = () => {
      const at = target?.getBoundingClientRect();
      if (at?.height && (at.bottom > innerHeight || at.top < 0)) target!.scrollIntoView?.({ block: 'center' });
    };
    look();
    place();
    if (target && typeof addEventListener === 'function') {
      addEventListener('scroll', sched, { capture: true, passive: true });
      addEventListener('resize', resized, { passive: true });
    }
  };
  doc.readyState === 'loading' ? doc.addEventListener('DOMContentLoaded', mount, { once: true }) : mount();
}

export function closeCard(): void {
  const mark = 'data-browsen-handover';
  document.querySelectorAll('browsen-handover').forEach(e => e.remove());
  document.querySelectorAll(`[${mark}]`).forEach(e => e.removeAttribute(mark));
}
