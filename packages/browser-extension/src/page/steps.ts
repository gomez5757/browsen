type FillElement = HTMLElement & Pick<HTMLInputElement, 'disabled' | 'readOnly' | 'type' | 'select' | 'value'>;
type ElementState = 'visible' | 'hidden' | 'enabled' | 'disabled' | 'checked' | 'unchecked';

export function hitTest(this: HTMLElement, drag?: 'prepare' | 'verify' | 'scroll') {
  if (!this.isConnected) return 0;
  if (!drag && this.matches(':disabled')) return 1;
  const d = this.ownerDocument, v = d.defaultView!, top = v === v.top, iw = v.innerWidth, ih = v.innerHeight, rc = () => this.getBoundingClientRect();
  let r = drag ? null : rc();
  if ((drag && drag !== 'verify') || (r && (!top || r.top < 0 || r.left < 0 || r.bottom > ih || r.right > iw))) {
    const a = drag ? 'nearest' : 'center';
    this.scrollIntoView({ block: a, inline: a, behavior: 'instant' });
    r = null;
  }
  if (drag === 'scroll') return;
  r ||= rc();
  if (!r.width || !r.height) return { top, hidden: true };
  const x = r.left + r.width / 2, y = r.top + r.height / 2, ok = { top, x, y };
  if (drag && (x < 0 || y < 0 || x >= iw || y >= ih)) return { top, hidden: true };
  const rt = this.getRootNode() as Document | ShadowRoot;
  let hit = (typeof rt.elementFromPoint === 'function' ? rt : d).elementFromPoint(x, y);
  while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
    const nx = hit.shadowRoot.elementFromPoint(x, y);
    if (!nx || nx === hit) break;
    hit = nx;
  }
  for (let n: Node | null = hit; n; n = n.parentNode || (n as ShadowRoot).host) if (n === this) return ok;
  if (hit && !drag && hit.contains(this)) return ok;
  if (!hit) return { ...ok, covered: '' };
  const l = (hit.getAttribute('aria-label') || (hit as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return { ...ok, covered: hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + (l ? ' ' + JSON.stringify(l) : '') };
}

export function domClick(this: HTMLElement, button: number, buttons: number, detail: number, double: boolean) {
  const r = this.getBoundingClientRect(), ev = (e: Event) => this.dispatchEvent(e);
  const o = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button, detail };
  const p = { ...o, pointerType: 'mouse', isPrimary: true }, m = (t: string, x: MouseEventInit = o) => ev(new MouseEvent(t, x));
  ev(new PointerEvent('pointerdown', { ...p, buttons }));
  m('mousedown', { ...o, buttons });
  if (!button) this.focus?.();
  ev(new PointerEvent('pointerup', p));
  m('mouseup');
  if (!button && !double && this.click) this.click();
  else m(['click', 'auxclick', 'contextmenu'][button] ?? 'click');
  if (detail === 2) m('dblclick');
  return true;
}

export function prepareFill(this: FillElement) {
  const ret = (kind: string) => ({ kind });
  if (!this.isConnected) return ret('REF_STALE');
  const { ownerDocument: d, tagName: tag } = this, v = d.defaultView!, r = this.getBoundingClientRect();
  if (r.top < 0 || r.left < 0 || r.bottom > v.innerHeight || r.right > v.innerWidth) this.scrollIntoView({ block: 'center', behavior: 'instant' });
  if (tag === 'SELECT') return ret('select');
  const ga = (n: string) => this.getAttribute('aria-' + n) === 'true';
  if (this.matches(':disabled') || this.readOnly || ga('disabled') || ga('readonly')) return ret('NOT_EDITABLE');
  let kind = 'NOT_FILLABLE';
  if (tag === 'TEXTAREA') kind = 'input';
  else if (tag === 'INPUT') {
    const t = (this.type || 'text').toLowerCase();
    if (/^(?:checkbox|radio|file|button|submit|reset|image|hidden)$/.test(t)) return ret(kind);
    kind = t === 'password' ? t : /^(?:date|time|datetime-local|month|week|color|range)$/.test(t) ? 'value' : 'input';
  } else if (this.isContentEditable) kind = 'editable';
  if (kind === 'NOT_FILLABLE') return ret(kind);
  this.focus?.();
  const a = (this.getRootNode() as Document | ShadowRoot).activeElement;
  const focused = !!a && (a === this || this.contains(a) || ((a as HTMLElement).isContentEditable && a.contains(this)));
  if (focused) {
    if (kind === 'editable') {
      const rg = d.createRange(), sel = d.getSelection()!;
      rg.selectNodeContents(this); sel.removeAllRanges(); sel.addRange(rg);
    } else this.select?.();
  }
  return { kind, focused };
}

export async function commitValue(this: FillElement, value: string) {
  const ev = (t: string) => this.dispatchEvent(new Event(t, { bubbles: true }));
  if (this.value !== value) {
    const setter = Object.getOwnPropertyDescriptor((this.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement).prototype, 'value')?.set;
    if (setter) setter.call(this, value); else this.value = value;
    ev('input');
  }
  ev('change');
  await 0;
  if (this.type === 'color' && CSS.supports('color', value)) return value;
  return this.isContentEditable ? this.innerText : this.value;
}

export function selectOption(this: HTMLSelectElement, wanted: string, dry?: boolean) {
  const fail = (error: string, options?: string[]) => ({ ok: false, error, ...(options && { options }) });
  if (!this.isConnected) return fail('REF_STALE');
  if (this.tagName !== 'SELECT') return fail('NOT_A_SELECT');
  if (this.matches(':disabled')) return fail('NOT_EDITABLE');
  const norm = (s: string) => String(s).replace(/\s+/g, ' ').trim().toLowerCase(), wn = norm(wanted);
  const opts = [...this.options].filter(o => !o.matches(':disabled'));
  const part = opts.filter(o => norm(o.label).includes(wn));
  const opt = opts.find(o => o.value === wanted) || opts.find(o => norm(o.label) === wn) || (part.length === 1 ? part[0] : undefined);
  if (!opt) return fail(part.length > 1 ? 'OPTION_AMBIGUOUS' : 'OPTION_NOT_FOUND', (part.length > 1 ? part : opts).slice(0, 30).map(o => o.label));
  if (dry) return { ok: true, selected: opt.label };
  this.value = opt.value; opt.selected = true;
  for (const t of ['input', 'change']) this.dispatchEvent(new Event(t, { bubbles: true }));
  return this.value !== opt.value ? fail('SELECT_REVERTED') : { ok: true, selected: opt.label };
}

export function listChoices(this: Element, arrow: boolean) {
  const txt = (e: Element) => String(e.getAttribute('aria-label') || (e as HTMLInputElement).labels?.[0]?.textContent || e.textContent || '').replace(/\s+/g, ' ').trim();
  if (this.tagName === 'SELECT') return [...(this as HTMLSelectElement).options].map(o => o.label);
  if (!arrow) return [];
  const i = this as HTMLInputElement;
  if (this.tagName === 'INPUT' && i.type === 'radio' && i.name) {
    return [...((i.form ?? this.getRootNode()) as ParentNode).querySelectorAll('input[type=radio]')]
      .filter(r => r !== this && (r as HTMLInputElement).name === i.name).map(txt);
  }
  const g = this.closest('[role=radiogroup],[role=listbox]');
  return g ? [...g.querySelectorAll('[role=radio],[role=option]')].filter(r => r !== this).map(txt) : [];
}

export function findPopups(this: HTMLElement, previous?: Element[]) {
  const d = this.ownerDocument, rt = this.getRootNode() as Document | ShadowRoot;
  const sel = '[role~=listbox],[role~=menu],[role~=grid],[role~=tree]';
  const vis = (e: Element | null): e is Element => !!e && e.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  if (previous) {
    const linked = ['controls', 'owns'].flatMap(a => (this.getAttribute('aria-' + a) ?? '').trim().split(/\s+/))
      .filter(Boolean).map(id => rt.getElementById(id) ?? d.getElementById(id)).filter(vis);
    if (linked.length) return [...new Set(linked)];
  }
  return [...d.querySelectorAll(sel), ...(rt === d ? [] : rt.querySelectorAll(sel))].filter(e => vis(e) && !previous?.includes(e));
}

export function choiceValue(this: HTMLInputElement) {
  if (!this.isConnected) return null;
  return {
    value: this.type === 'password' ? '' : String(this.value ?? this.getAttribute('aria-valuetext') ?? ''),
    text: this.innerText || '', active: this.getAttribute('aria-activedescendant'), id: this.id,
  };
}

export function captureCopy(this: Element) {
  const w = this.ownerDocument.defaultView as Window, d = w.document, c = w.navigator.clipboard, wr = c?.writeText, ex = d.execCommand;
  return new Promise<string>(done => {
    const end = (t = '') => { if (c) c.writeText = wr; d.execCommand = ex; clearTimeout(tm); done(t); };
    const tm = setTimeout(end, 3000);
    if (c) c.writeText = async t => end(String(t));
    d.execCommand = (cmd, ...rest) => {
      if (String(cmd).toLowerCase() !== 'copy') return ex.call(d, cmd, ...rest);
      const a = d.activeElement as HTMLInputElement | null;
      end(a && typeof a.selectionStart == 'number' ? a.value.slice(a.selectionStart, a.selectionEnd!) : String(w.getSelection()));
      return true;
    };
  });
}

export function elementCondition(this: HTMLInputElement, state: ElementState, valueContains?: string) {
  if (!this.isConnected) return state === 'hidden' && valueContains === undefined;
  const ga = (n: string) => this.getAttribute('aria-' + n);
  if (valueContains !== undefined) {
    if (this.type === 'password') return false;
    const v = this.value ?? (this.isContentEditable ? this.innerText : ga('valuetext') ?? ga('valuenow'));
    if (v == null || !String(v).includes(valueContains)) return false;
  }
  if (state === 'visible' || state === 'hidden') {
    return (this.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && [...this.getClientRects()].some(r => r.width > 0 && r.height > 0)) === (state === 'visible');
  }
  if (state === 'enabled' || state === 'disabled') return (this.matches(':disabled') || !!this.closest('[aria-disabled=true]')) === (state === 'disabled');
  return (this.matches('input[type=checkbox],input[type=radio]') ? this.indeterminate ? 'mixed' : String(this.checked) : ga('checked')) === String(state === 'checked');
}

export function clickDestination(this: HTMLElement) {
  const cl = <T extends Element>(e: Element | null | undefined, s: string) => e?.closest<T>(s), rc = (e: Element) => e.getBoundingClientRect();
  const goes = (el: Element | null | undefined): string | undefined => {
    const l = cl<HTMLAnchorElement>(el, 'a[href],area[href]');
    if (l) return l.href;
    const i = cl<HTMLButtonElement>(el, 'button,input');
    if (i?.form) {
      const u = new URL(i.hasAttribute('formaction') ? i.formAction : i.form.action);
      for (const [k, v] of new FormData(i.form)) if (typeof v === 'string') u.searchParams.append(k, v);
      return u.href;
    }
    const c = cl<HTMLLabelElement>(el, 'label')?.control;
    return c && c !== el ? goes(c) : undefined;
  };
  const sc = cl(this, '[role^="menuitem"],[role="option"],[role="gridcell"],[role="row"],[role="treeitem"],[role="tab"],li,tr,label') ?? this;
  const ins = [...sc.querySelectorAll<HTMLElement>('a[href],area[href],button,input[type="submit"],input[type="image"],label')].slice(0, 50);
  const b = rc(this), x = b.left + b.width / 2, y = b.top + b.height / 2;
  const cen = ins.find(e => {
    const r = rc(e);
    return /^(?:A|AREA)$/.test(e.tagName) && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  });
  return [goes(this) ?? goes(cen) ?? '', ...ins.flatMap(e => {
    if (e.tagName === 'BUTTON' && (e as HTMLButtonElement).type !== 'submit') return [];
    const u = goes(e.tagName === 'LABEL' ? (e as HTMLLabelElement).control : e);
    return u ? [u] : [];
  })];
}

export function submission(this: HTMLInputElement, enter: boolean, space: boolean) {
  if ((enter || space) && /^I?FRAME$/.test(this.tagName)) return 'frame';
  const input = this.closest<HTMLInputElement>('button,input');
  if (input?.form?.method === 'get' && input.form.closest('search,[role=search]')) return false;
  return !!input?.form && !input.disabled && (/^(?:submit|image)$/.test(input.type) ||
    (enter && input.tagName === 'INPUT' && /^(?:text|search|url|tel|email|password|date|month|week|time|datetime-local|number)$/.test(input.type)));
}

export function defaultButton(this: HTMLInputElement) {
  return this.tagName === 'INPUT' && this.form
    ? [...this.form.elements].find(e => /^(?:BUTTON|INPUT)$/.test(e.tagName) && /^(?:submit|image)$/.test((e as HTMLInputElement).type)) : undefined;
}

export function fileInputError(this: HTMLInputElement, count: number) {
  return this.tagName !== 'INPUT' || this.type !== 'file' ? 'NOT_FILE_INPUT'
    : count > 1 && !this.multiple ? 'NOT_MULTIPLE' : this.matches(':disabled') ? 'NOT_EDITABLE' : '';
}

export function focusElement(this: HTMLElement, checkFrame: boolean) {
  this.focus();
  let a = this.ownerDocument.activeElement;
  while (a && a !== this && a.shadowRoot?.activeElement) a = a.shadowRoot.activeElement;
  return !(checkFrame && /^I?FRAME$/.test(a?.tagName ?? '')) && (a === this || this.contains(a) || !!this.shadowRoot?.activeElement);
}

export function deepFocus(checkFrame: boolean) {
  let a: Element | null = document.activeElement, nx: Element | null | undefined;
  while (nx = a?.shadowRoot?.activeElement ?? (a as HTMLIFrameElement | null)?.contentDocument?.activeElement) a = nx;
  return checkFrame ? /^I?FRAME$/.test(a?.tagName ?? '') : a;
}

export function readValue(this: HTMLElement & { value?: string }) { return this.isContentEditable ? this.innerText : this.value; }
export function deleteSelection(this: HTMLElement) { return this.ownerDocument.execCommand('delete'); }
export function readText(this: HTMLElement) { return this.innerText || this.textContent || ''; }
export function readOwn(this: HTMLInputElement) { return /^(?:INPUT|TEXTAREA)$/.test(this.tagName) ? this.value : this.innerText || this.textContent || ''; }
export function checkState(this: HTMLInputElement) { return this.checked === true || this.getAttribute('aria-checked') === 'true'; }
export function closestHref(this: HTMLElement) { return this.closest<HTMLAnchorElement | HTMLAreaElement>('a[href],area[href]')?.href; }
export function scrollCenter(this: HTMLElement) { this.scrollIntoView({ block: 'center', behavior: 'instant' }); return true; }
export function isServerError() { return (((performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming & { responseStatus?: number } | undefined)?.responseStatus ?? 0) / 100 | 0) === 5; }
