type Find = { role: string; name: string };

export function recordingRole(tag: string, type: string, explicit: string | null, editable: boolean, linkedList: boolean): string {
  if (tag === 'input' && ['hidden', 'file'].includes(type)) return '';
  if (explicit) return explicit.split(/\s+/)[0]!;
  if (tag === 'button' || ['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
  if (tag === 'a') return 'link';
  if (tag === 'select') return type === 'select-multiple' ? 'listbox' : 'combobox';
  if (tag === 'input') {
    if (['checkbox', 'radio'].includes(type)) return type;
    if (type === 'number') return 'spinbutton';
    if (type === 'range') return 'slider';
    if (linkedList) return 'combobox';
    if (type === 'search') return 'searchbox';
    return 'textbox';
  }
  return tag === 'textarea' || editable ? 'textbox' : '';
}

export function recordingName(...sources: (string | null | undefined)[]): string {
  return sources.map(text => text?.replace(/\s+/g, ' ').trim()).find(Boolean)?.slice(0, 300) ?? '';
}

export function recipePage(binding: string, origin: string, secretName: (name: string) => boolean): void {
  const doc = document, win = window;
  if (win !== win.top || location.origin !== origin) return;
  const g = globalThis as unknown as Record<string, ((p: string) => void) | undefined>;
  const rep = g[binding], cl = binding + 'Stop';
  if (!rep || g[cl]) return;
  const ac = new AbortController(), { signal } = ac;
  const mk = (t: string) => doc.createElement(t), ga = (e: Element, n: string) => e.getAttribute(n);
  const host = mk('browsen-rec'), st = mk('style'), dot = mk('span'), lbl = mk('span'), stop = mk('button');
  dot.className = 'dot'; lbl.textContent = 'Grabando · 0 pasos';
  st.textContent = ':host{all:initial;position:fixed;top:16px;right:16px;z-index:2147483647;display:inline-flex;align-items:center;gap:10px;background:#fbfbf9;color:#212326;border:1px solid #e6e7e9;padding:10px 12px;font:14px/1.4 system-ui,sans-serif;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.16);cursor:grab;user-select:none}:host(:active){cursor:grabbing}.dot{width:8px;height:8px;border-radius:50%;background:#bd352d;flex:none;animation:p 1.2s ease-in-out infinite}@keyframes p{0%,100%{opacity:1}50%{opacity:.35}}button{padding:5px 11px;border:1px solid #bd352d;border-radius:6px;background:#bd352d;color:#fff;font:inherit;font-weight:500;cursor:pointer}button:hover{background:#9e2922;border-color:#9e2922}button:focus-visible{outline:2px solid #c84f00;outline-offset:2px}@media(prefers-color-scheme:dark){:host{background:#212326;color:#f3f4f6;border-color:#3a3d42}}';
  stop.textContent = 'Detener';
  host.attachShadow({ mode: 'closed' }).append(st, dot, lbl, stop);
  let steps = 0;
  const emit = (s: object) => { steps++; lbl.textContent = `Grabando · ${steps} paso${steps === 1 ? '' : 's'}`; rep(JSON.stringify(s)); };
  const close = () => { ac.abort(); host.remove(); delete g[cl]; };
  g[cl] = close;
  const on = (t: EventTarget, ev: string, fn: EventListener, o?: AddEventListenerOptions) => t.addEventListener(ev, fn, o);
  on(host, 'pointerdown', e => {
    const pe = e as PointerEvent;
    if (!pe.isTrusted || pe.button !== 0 || pe.composedPath().includes(stop)) return;
    const r = host.getBoundingClientRect(), ox = pe.clientX - r.left, oy = pe.clientY - r.top;
    const mv = (m: Event) => {
      const pm = m as PointerEvent;
      host.style.left = Math.max(8, Math.min(innerWidth - r.width - 8, pm.clientX - ox)) + 'px';
      host.style.top = Math.max(8, Math.min(innerHeight - r.height - 8, pm.clientY - oy)) + 'px';
      host.style.right = 'auto';
    };
    const up = () => { removeEventListener('pointermove', mv, true); removeEventListener('pointerup', up, true); };
    on(win, 'pointermove', mv, { capture: true, signal });
    on(win, 'pointerup', up, { capture: true, signal });
  }, { signal });
  on(stop, 'click', e => { if (e.isTrusted) { e.stopPropagation(); rep('stop'); close(); } }, { signal });
  const mount = () => (doc.body ?? doc.documentElement).append(host);
  doc.readyState === 'loading' ? on(doc, 'DOMContentLoaded', mount, { once: true, signal }) : mount();

  const pend = new WeakMap<Element, boolean>();
  let subKey = false;
  const isTag = (e: Element, t: string) => e.tagName === t;
  const txtFld = (e: HTMLElement) => e.isContentEditable || isTag(e, 'TEXTAREA')
    || (isTag(e, 'INPUT') && !/^(?:button|submit|reset|image|hidden|file|checkbox|radio)$/.test((e as HTMLInputElement).type));
  const roleFor = (tag: string, tp: string, exp: string | null, ed: boolean, lst: boolean) =>
    tag === 'input' && /^(?:hidden|file)$/.test(tp) ? '' : exp ? exp.split(/\s+/)[0]!
    : tag === 'button' || /^(?:button|submit|reset|image)$/.test(tp) ? 'button'
    : tag === 'a' ? 'link' : tag === 'select' ? (tp === 'select-multiple' ? 'listbox' : 'combobox')
    : tag === 'input' ? ({ checkbox: tp, radio: tp, number: 'spinbutton', range: 'slider', search: lst ? 'combobox' : 'searchbox' }[tp] ?? (lst ? 'combobox' : 'textbox'))
    : tag === 'textarea' || ed ? 'textbox' : '';
  const ident = (e: HTMLElement): Find | undefined => {
    const inp = isTag(e, 'INPUT'), tp = inp || isTag(e, 'SELECT') ? (e as HTMLInputElement).type : '';
    const role = roleFor(e.localName, tp, ga(e, 'role'), e.isContentEditable, e.hasAttribute('list'));
    if (!role) return;
    const lbls = (e as HTMLInputElement).labels, lt = (l: Element) => [...l.childNodes].map(n => n === e ? '' : n.textContent).join(' ');
    const rt = e.getRootNode() as Document | ShadowRoot, wp = e.closest('label');
    const name = [
      ga(e, 'aria-labelledby')?.trim().split(/\s+/).map(id => rt.getElementById(id)?.textContent).join(' '),
      ga(e, 'aria-label'), lbls && [...lbls].map(lt).join(' '), wp && lt(wp),
      role === 'button' && inp ? ga(e, 'value') ?? ga(e, 'alt') : null,
      !tp && !txtFld(e) ? e.textContent : null, ga(e, 'placeholder'), e.title,
    ].map(t => t?.replace(/\s+/g, ' ').trim()).find(Boolean)?.slice(0, 300) ?? '';
    if (name) return { role, name };
  };
  const fld = (e: HTMLElement, find: Find) => ({
    find, secret: (isTag(e, 'INPUT') && (e as HTMLInputElement).type === 'password') ||
      [find.name, e.id, ga(e, 'name'), ga(e, 'autocomplete'), ga(e, 'placeholder')].some(v => v && secretName(v)),
  });
  const cap = (e: Event) => {
    if (!e.isTrusted || e.target === host) return;
    const el = e.composedPath().find(n => n instanceof HTMLElement && n.matches('button,a[href],input,textarea,select,[role],[contenteditable]'));
    if (!(el instanceof HTMLElement)) return;
    const { type } = e, ed = txtFld(el), inp = isTag(el, 'INPUT');
    if (type === 'input') { if (ed) pend.set(el, true); return; }
    const ent = e instanceof KeyboardEvent && e.key === 'Enter' && !e.repeat && !e.isComposing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
    if (type === 'keydown' && !ent) return;
    const find = ident(el);
    if (!find) return;
    if (type === 'click') {
      if ((subKey && e instanceof MouseEvent && !e.detail) || ed || isTag(el, 'SELECT') || (inp && find.role !== 'button')) return;
      emit({ do: 'click', find });
    } else if (ed) {
      if (pend.get(el) ?? type === 'change') { pend.set(el, false); emit({ do: 'fill', ...fld(el, find) }); }
      if (ent) { emit({ do: 'press', find, key: 'Enter' }); subKey = true; setTimeout(() => { subKey = false; }, 0); }
    } else if (type === 'change') {
      const t = fld(el, find);
      if (isTag(el, 'SELECT')) emit({ do: 'select', ...t });
      if (inp && /^(?:checkbox|radio)$/.test((el as HTMLInputElement).type)) emit({ do: 'check', ...t, ...(!t.secret && { checked: (el as HTMLInputElement).checked }) });
    }
  };
  for (const t of 'input,blur,change,click,keydown'.split(',')) on(doc, t, cap, { capture: true, signal });
  on(win, 'pagehide', e => {
    if (e.isTrusted) { close(); if ((e as PageTransitionEvent).persisted) on(win, 'pageshow', () => rep('restore'), { once: true }); }
  }, { signal });
}
