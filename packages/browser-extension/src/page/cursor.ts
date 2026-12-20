export async function cursorOverlay(key: string, point: { x: number; y: number } | null): Promise<void> {
  const doc = document, g = globalThis as typeof globalThis & Record<string, HTMLElement | undefined>;
  g[key]?.remove(); delete g[key];
  if (!point) return;
  const mk = (css: string) => { const e = doc.createElement('div'); e.style.cssText = css; return e; }, abs = 'position:absolute;pointer-events:none;';
  const host = mk(`all:initial;position:fixed;z-index:2147483647;pointer-events:none;display:block;left:${point.x}px;top:${point.y}px;width:0;height:0`.replace(/;|$/g, '!important;'));
  host.setAttribute('aria-hidden', 'true');
  const ring = mk(abs + 'box-sizing:border-box;left:-12px;top:-12px;width:24px;height:24px;border:3px solid #42a5f5;border-radius:50%');
  host.attachShadow({ mode: 'closed' }).append(ring, mk(abs + 'width:18px;height:24px;background:#1565c0;clip-path:polygon(0 0,100% 58%,55% 61%,73% 93%,49% 100%,30% 66%,0 86%)'));
  doc.documentElement.append(host);
  g[key] = host;
  ring.animate([{ transform: 'scale(.5)', opacity: 1 }, { transform: 'scale(2)', opacity: 0 }], { duration: 450, fill: 'forwards' });
  setTimeout(() => { host.remove(); if (g[key] === host) delete g[key]; }, 1500);
  await new Promise<void>(r => { const t = setTimeout(r, 80); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(t); r(); })); });
}
