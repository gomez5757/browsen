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
  const emit = (s: object) => rep(JSON.stringify(s)), mk = (t: string) => doc.createElement(t), ga = (e: Element, n: string) => e.getAttribute(n);
  const host = mk('browsen-rec'), st = mk('style'), stop = mk('button');
  st.textContent = ':host{all:initial;position:fixed;inset:16px 16px auto auto;z-index:2147483647;color-scheme:light dark;background:Canvas;color:CanvasText;padding:8px;font:14px system-ui;border-radius:10px;box-shadow:0 6px 24px #0004}button{margin-left:8px;border:0;border-radius:6px;background:#1a5fd0;color:#fff}';
  stop.textContent = 'Detener';
  host.attachShadow({ mode: 'closed' }).append(st, 'Grabando', stop);
  const close = () => { ac.abort(); host.remove(); delete g[cl]; };
  g[cl] = close;
  const on = (t: EventTarget, ev: string, fn: EventListener, o?: AddEventListenerOptions) => t.addEventListener(ev, fn, o);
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
