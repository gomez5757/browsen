type FillElement = HTMLElement & Pick<HTMLInputElement, 'disabled' | 'readOnly' | 'type' | 'select' | 'value'>;
type ElementState = 'visible' | 'hidden' | 'enabled' | 'disabled' | 'checked' | 'unchecked';

export function hitTest(this: HTMLElement, drag?: 'prepare' | 'verify' | 'scroll' | 'invalid') {
  // The browser silently refuses to send a form with a wrong field: remember which ones it complains about.
  const noted = Symbol.for('invalid');
  if (drag === 'invalid') return (this as { [noted]?: string[] })[noted];
  if (!this.isConnected) return 0;
  if (!drag && this.matches(':disabled')) return 1;
  const sender = drag ? null : this.closest<HTMLButtonElement>('button,input'), form = sender && /^(?:submit|image)$/.test(sender.type) ? sender.form : null;
  const invalid = !!form && !form.noValidate && !sender!.formNoValidate && form.matches(':invalid');
  // A javascript: link acts just after the click: its dialog has to be seen before the step ends.
  const late = !drag && this.closest('a')?.protocol === 'javascript:';
  if (invalid) {
    const list: string[] = [];
    Object.defineProperty(this, noted, { value: list, configurable: true });
    form!.addEventListener('invalid', e => {
      const f = e.target as HTMLInputElement, name = f.labels?.[0]?.innerText || f.getAttribute('aria-label') || f.placeholder || f.name || f.id || f.type;
      if (list.length < 10) list.push(`${name.replace(/\s+/g, ' ').trim().slice(0, 60)}: ${f.validationMessage}`.slice(0, 160));
      else list[10] = `+${1 + (parseInt(list[10] ?? '0', 10) || 0)}`;
    }, { capture: true, signal: AbortSignal.timeout(5000) });
  }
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
  const x = r.left + r.width / 2, y = r.top + r.height / 2, ok = { top, x, y, ...((invalid || late) && { invalid: true }) };
  if (drag && (x < 0 || y < 0 || x >= iw || y >= ih)) return { top, hidden: true };
  const rt = this.getRootNode() as Document | ShadowRoot;
  let hit = (typeof rt.elementFromPoint === 'function' ? rt : d).elementFromPoint(x, y);
  while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
    const nx = hit.shadowRoot.elementFromPoint(x, y);
    if (!nx || nx === hit) break;
    hit = nx;
  }
  for (let n: Node | null = hit; n; n = n.parentNode || (n as ShadowRoot).host) if (n === this) return ok;
  if (hit && !drag && hit.contains(this)) {
    // A parent gets the click for its label or for content that lets clicks through; otherwise the parent hides or clips this element.
    if (hit.closest('label') || v.getComputedStyle(this).pointerEvents === 'none') return ok;
    const at = (): Element | null => {
      const b = [...this.getClientRects()].find(c => c.width && c.height);
      let n = b && (typeof rt.elementFromPoint === 'function' ? rt : d).elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
      while (n && !this.contains(n) && n.shadowRoot?.elementFromPoint) {
        const nx: Element | null = n.shadowRoot.elementFromPoint(b!.left + b!.width / 2, b!.top + b!.height / 2);
        if (!nx || nx === n) break;
        n = nx;
      }
      return n ?? null;
    };
    const inside = (n: Element | null) => { for (let p: Node | null = n; p; p = p.parentNode || (p as ShadowRoot).host) if (p === this) return true; return false; };
    if (inside(at())) return ok;
    this.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    const now = at();
    if (inside(now)) return ok;
    hit = now ?? hit;
  }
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

export function prepareFill(this: FillElement, value = '') {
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
  // A native field drops an impossible value, and a script can write past maxlength where a person cannot.
  if (value && kind !== 'editable') {
    if (this.type !== 'number' && (this as HTMLInputElement).maxLength >= 0 && value.length > (this as HTMLInputElement).maxLength) return ret('VALUE_NOT_ACCEPTED');
    if (kind === 'value' && !/^(?:color|range)$/.test(this.type)) {
      const probe = d.createElement('input');
      probe.type = this.type; probe.value = value;
      if (!probe.value) return ret('VALUE_NOT_ACCEPTED');
    }
  }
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

export async function commitValue(this: FillElement, wanted: string) {
  // A number field only takes a point. "1.200" could be 1200 or 1.2, and "1,200" too, so both are left to fail.
  const number = this.type === 'number', unclear = number && /^\s*-?[1-9]\d{0,2}(?:\.\d{3})+\s*$/.test(wanted) && !/\.\d{3}/.test((this as HTMLInputElement).step);
  const value = unclear ? '' : number && /^\s*-?\d+,(\d\d?|\d{4,})\s*$/.test(wanted) ? wanted.trim().replace(',', '.') : wanted;
  const ev = (t: string) => this.dispatchEvent(new Event(t, { bubbles: true }));
  if (this.value !== value) {
    const setter = Object.getOwnPropertyDescriptor((this.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement).prototype, 'value')?.set;
    if (setter) setter.call(this, value); else this.value = value;
    ev('input');
  }
  ev('change');
  // The browser says it again when the field is left. Found by the tester on 2026-12-25: a page that saves on each change saved twice.
  const root = this.getRootNode(), said = this.value, hush = (e: Event) => {
    if (e.target !== this || !e.isTrusted) return;
    root.removeEventListener('change', hush, true);
    if (this.value === said) e.stopImmediatePropagation();
  };
  root.addEventListener('change', hush, true);
  await 0;
  if (this.type === 'color' && CSS.supports('color', value)) return value;
  const now = this.isContentEditable ? this.innerText : this.value;
  return now === value && !unclear ? wanted : now;
}

export function selectOption(this: HTMLSelectElement, wanted: string, dry?: boolean) {
  const fail = (error: string, options?: string[]) => ({ ok: false, error, ...(options && { options }) });
  if (!this.isConnected) return fail('REF_STALE');
  // Found by the tester on 2026-12-25: some pages send it when the field is left, or through a function of their own.
  const sends = dry && [this, this.form].some(e => ['onchange', 'oninput', 'onblur', 'onfocusout'].some(on => /submit|(?:send(?!Beacon|Event)|envia|pagar|pay(?!load)|buy|compra|(?<!b|re)order|pedido|delete|borra|elimina|publish|publica|transferir|checkout|donar)\w*\s*\(/i.test(e?.getAttribute?.(on) ?? '')));
  // Filling in a field that sends its form is sending it.
  if (sends && this.tagName !== 'SELECT') return { ok: true, selected: `Enviar «${this.getAttribute('aria-label') || this.labels?.[0]?.textContent?.trim() || this.name}»` };
  if (this.tagName !== 'SELECT') return fail('NOT_A_SELECT');
  if (this.matches(':disabled')) return fail('NOT_EDITABLE');
  const norm = (s: string) => String(s).replace(/\s+/g, ' ').trim().toLowerCase(), wn = norm(wanted);
  const opts = [...this.options].filter(o => !o.matches(':disabled'));
  // "Atico" finds "Ático" when no other option reads the same.
  const bare = (s: string) => norm(s).normalize('NFD').replace(/\p{M}/gu, ''), alike = opts.filter(o => bare(o.label) === bare(wanted));
  const part = alike.length ? alike : opts.filter(o => bare(o.label).includes(bare(wanted)));
  const opt = opts.find(o => o.value === wanted) || opts.find(o => norm(o.label) === wn) || (part.length === 1 ? part[0] : undefined);
  if (!opt) return fail(part.length > 1 ? 'OPTION_AMBIGUOUS' : 'OPTION_NOT_FOUND', (part.length > 1 ? part : opts).slice(0, 30).map(o => o.label));
  if (dry) return { ok: true, selected: sends ? `Enviar «${opt.label}»` : opt.label, labels: [this.getAttribute?.('aria-label'), this.labels?.[0]?.textContent] };
  this.value = opt.value; opt.selected = true;
  for (const t of ['input', 'change']) this.dispatchEvent(new Event(t, { bubbles: true }));
  return this.value !== opt.value ? fail('SELECT_REVERTED') : { ok: true, selected: opt.label };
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
  const open = [...d.querySelectorAll(sel), ...(rt === d ? [] : rt.querySelectorAll(sel))].filter(vis), fresh = open.filter(e => !previous?.includes(e));
  // Suggestions that were already on screen, because the text was typed before, belong to the field they stand beside.
  if (previous && !fresh.length && this.tagName === 'INPUT' && (this as HTMLInputElement).value) {
    for (let up = this.parentElement, i = 0; up && i < 3; up = up.parentElement, i++) { const own = open.filter(e => up!.contains(e)); if (own.length) return own; }
  }
  return fresh;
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

export function clickDestination(this: HTMLElement, click?: boolean) {
  const cl = <T extends Element>(e: Element | null | undefined, s: string) => e?.closest<T>(s), rc = (e: Element) => e.getBoundingClientRect();
  const goes = (el: Element | null | undefined): string | undefined => {
    const l = cl<HTMLAnchorElement>(el, 'a[href],area[href]');
    if (l) return l.href;
    const i = cl<HTMLButtonElement>(el, 'button,input');
    // Found by the tester on 2026-12-24: a click that only puts the cursor in a field asked as if it sent the form.
    if (i?.form && !(click && i.tagName === 'INPUT' && !/^(?:submit|image|button)$/.test(i.type))) {
      const u = new URL(i.hasAttribute('formaction') ? i.formAction : i.form.action);
      for (const [k, v] of new FormData(i.form)) if (typeof v === 'string') u.searchParams.append(k, v);
      return u.href;
    }
    const c = cl<HTMLLabelElement>(el, 'label')?.control;
    return c && c !== el ? goes(c) : undefined;
  };
  const item = cl(this, '[role^="menuitem"],[role="option"],[role="gridcell"],[role="row"],[role="treeitem"],[role="tab"],li,tr,label'), sc = item ?? this;
  const ins = [...sc.querySelectorAll<HTMLElement>('a[href],area[href],button,input[type="submit"],input[type="image"],label')].slice(0, 50);
  const b = rc(this), x = b.left + b.width / 2, y = b.top + b.height / 2;
  const cen = ins.find(e => {
    const r = rc(e);
    return /^(?:A|AREA)$/.test(e.tagName) && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  });
  // Found by the tester on 2026-12-24: a click on empty space asked about a link elsewhere on the page. A card that reacts shows a hand.
  const empty = !item && (this.matches('html,body,main') || b.width * b.height > innerWidth * innerHeight / 2
    || (ins.length > 3 && getComputedStyle(this).cursor !== 'pointer'));
  return [goes(this) ?? goes(cen) ?? '', ...(empty ? [] : ins).flatMap(e => {
    if (e.tagName === 'BUTTON' && (e as HTMLButtonElement).type !== 'submit') return [];
    const u = goes(e.tagName === 'LABEL' ? (e as HTMLLabelElement).control : e);
    return u ? [u] : [];
  })];
}

export function submission(this: HTMLInputElement, enter: boolean, space: boolean, typing = false, key = '', combo = '', sends = false) {
  if ((enter || space) && /^I?FRAME$/.test(this.tagName)) return 'frame';
  // Found by the tester on 2026-12-25: Enter in a chat, Ctrl+Enter in a mail and Delete on a list of mails did it unasked.
  const writes = this.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/.test(this.tagName);
  if (/^(?:Delete|Backspace|#)$/.test(key)) return !writes;
  // In a tall box Enter is a new line. In the low one of a chat it sends. Found by the tester on 2026-12-25: so it does in a
  // plain field without a form, and in the box that Messenger calls "Aa".
  const box = this.isContentEditable ? this.closest<HTMLElement>('[contenteditable]') ?? this : this;
  const said = ['aria-label', 'aria-placeholder', 'placeholder', 'data-placeholder'].map(name => box.getAttribute?.(name)?.trim() ?? '');
  const chat = sends || said.some(text => /^aa$|mensaje|message|chat|coment|comment|respuesta|reply|nachricht|mensagem|messaggio|responder|r[eé]pon|antwort|kommentar|rispondi/i.test(text));
  if (enter && (this.isContentEditable || this.tagName === 'TEXTAREA') && chat)
    return /control|ctrl|meta|cmd/i.test(combo) || box.getBoundingClientRect().height < 120;
  if (enter && chat && this.tagName === 'INPUT' && !said.some(text => /search|busca|filtr/i.test(text)) && !this.form && !this.disabled && /^(?:text|email|tel|url|number)$/.test(this.type)) return true;
  const input = this.closest<HTMLInputElement>('button,input') ?? this.closest('label')?.control as HTMLInputElement | null | undefined;
  const form = input?.form;
  // The page sends the form as soon as this field changes. Found by the tester on 2026-12-24: choosing "Pro 99 €" was an order.
  if (input && [input, input.form].some(e => ['onchange', 'oninput'].some(on => /submit|(?:send(?!Beacon|Event)|envia|pagar|pay(?!load)|buy|compra|(?<!b|re)order|pedido|delete|borra|elimina|publish|publica|transferir|checkout|donar)\w*\s*\(/i.test(e?.getAttribute?.(on) ?? '')))) return true;
  if (!input || !form || input.disabled) return false;
  const submit = /^(submit|image)$/.test(input.type);
  if (!submit && !(enter && input.tagName === 'INPUT' && /^(text|search|url|tel|email|password|date|month|week|time|datetime-local|number)$/.test(input.type))) return false;
  const controls = [...form.elements] as HTMLInputElement[];
  const button = submit ? input : controls.find(e => /^(submit|image)$/.test(e.type));
  if ((button?.getAttribute('formmethod') || form.method).toLowerCase() !== 'get') return true;
  // A search landmark alone does not make hidden parameters or filled fields safe.
  const action = button?.getAttribute('formaction') || form.action;
  if (action) {
    const url = new URL(action, location.href);
    if (url.origin !== location.origin || /delete|remove|update|save|borrar|eliminar|guardar/i.test(url.pathname)) return true;
  }
  return controls.some(e => !e.disabled && (e.value || (typing && e === input)) && !/^(button|reset|submit|image)$/.test(e.type) &&
    !(e === input && (e.type === 'search' || (e.type === 'text' && /^(q|query|search|buscar)$/i.test(e.name || e.id)))));
}

/** What the person reads on what will be pressed: its accessible name may say something else. After a \0, the row it stands in; after another, whether the name says something else. */
export function shownText(this: HTMLElement): string {
  // Only what is meant to be pressed. A list, a row or the main part of the page also have a role.
  const holder = this.closest?.<HTMLElement>('button,a,summary,label,input,[onclick],[role=button],[role=link],[role=switch],[role=checkbox],[role=radio],[role=option],[role^=menuitem],[role=tab]');
  const LINES = 'li,tr,article,[role=row],[role=listitem],[role=article],[role=treeitem]', TEXTS = LINES + ',td,th,dt,dd,p,h1,h2,h3,h4,h5,h6,[role=cell],[role=gridcell],[role=heading]';
  let button = holder, alt = '', own = false;
  // Found by the tester on 2026-12-24: a page may listen without saying so, and "Pagar 99 €" in a plain box went through
  // unasked. A drawing or an empty layer says nothing itself: what holds it does.
  if (!button) {
    alt = this.getAttribute?.('alt') ?? '';
    button = this.closest?.<HTMLElement>('svg') ?? this;
    for (let i = 0; !alt && i < 3 && button.parentElement && button.parentElement !== document.body && !button.textContent?.trim(); i++) button = button.parentElement;
    // The hand starts where the page made something to press.
    const hand = (e: Element) => getComputedStyle(e).cursor === 'pointer';
    let start = button;
    if (hand(start)) {
      for (let i = 0; i < 8 && start.parentElement && hand(start.parentElement); i++) start = start.parentElement;
      own = !start.matches(LINES) && !start.querySelector(LINES);
    }
  }
  if (!button || button.isContentEditable || button.matches('textarea,select,[role=textbox],[role=combobox]')) return '';
  // What a label belongs to is what gets pressed. A choice inside a form does nothing until the form is sent.
  const control = holder?.tagName === 'LABEL' ? (holder as HTMLLabelElement).control as HTMLInputElement | null : holder as HTMLInputElement | null;
  const box = !!control && (control.type === 'checkbox' || control.getAttribute('role') === 'checkbox');
  if (control !== holder && control && !box && !/^(?:submit|button|reset|image)$/.test(control.type)) return '';
  if (box && control!.closest('form,[role=form]')) return '';
  // Found by the tester on 2026-12-25: "Activar pago automático" acts as soon as it is ticked, and nothing asked.
  const ticked = box ? (control!.labels?.[0]?.innerText || control!.getAttribute('aria-label') || control!.innerText || '') : '';
  // Found by the tester on 2026-12-25: a row, a cell, a paragraph or a picture may act too, but mostly they only tell. A mail
  // about "Confirma tu cuenta" is no button: only a few words that begin with the action count. The mark says so to the rules.
  const passive = !own && (box ? !!control!.closest(LINES) : holder ? holder.matches(TEXTS) && !holder.matches('[role=button],[role=link],[role=switch],[role=option],[role^=menuitem],[role=tab]') : !!alt || !!button.closest(TEXTS));
  // A style may write the words too.
  const styled = [button, ...[...button.querySelectorAll('*')].slice(0, 30)].flatMap(e => ['::before', '::after'].map(part => /^"(.*)"$/.exec(getComputedStyle(e, part).content)?.[1] ?? '')).join(' ').replace(/\p{Co}/gu, '');
  const text = ((box ? ticked : button instanceof HTMLInputElement ? /^(?:submit|button|reset)$/.test(button.type) ? button.value : '' : alt || (button.innerText ?? button.textContent ?? '')) + ' ' + styled).replace(/\s+/g, ' ').trim();
  // Found by the tester on 2026-12-24: forty invoices with the same "Descargar", and the question did not say which one.
  const row = button.closest<HTMLElement>('tr,li,article,[role=row],[role=listitem]'), twin = (e: Element) => (e.textContent ?? '').trim() === (button.textContent ?? '').trim();
  const which = row && text && [...document.querySelectorAll(button.tagName)].some(e => e !== button && !row.contains(e) && twin(e))
    ? (row.innerText ?? '').split(/[\n\t]+/).map(part => part.trim()).filter(part => part && part !== text).slice(0, 2).join(' · ').slice(0, 40) : '';
  // A box over the page that does not say it is one.
  const floating = (e: HTMLElement) => { for (let box = e.parentElement, i = 0; box && box !== document.body && i < 8; box = box.parentElement, i++) if (getComputedStyle(box).position === 'fixed' || /modal|dialog|popup/i.test(box.className)) return box; return null; };
  // "Yes" says nothing: the question above it does ("¿Eliminar tu cuenta?").
  const dialog = /^(?:s[ií]|yes|ok|vale|aceptar?|accept|continuar?|continue|de acuerdo|adelante|oui|ja|sim|weiter|continuer|accepter|akzeptieren|accetta)(?!\p{L}).{0,12}$/iu.test(text)
    ? button.closest<HTMLElement>('dialog,[role=dialog],[role=alertdialog],[aria-modal=true],[popover]') ?? floating(button) : null;
  const asked = dialog ? `${dialog.getAttribute('aria-label') ?? ''}\n${dialog.innerText ?? ''}`.split(/\n+/).map(line => line.trim()).filter(line => line && line !== text).slice(0, 2).join(' ').slice(0, 100) : '';
  const flat = (words: string) => words.replace(/\s+/g, ' ').trim().toLowerCase(), tail = (which || '') + '\0';
  // Found by the tester on 2026-12-25: a button that read "Seguir con 500 euros" was named "Ver saldo" in the question.
  const spoken = flat(button.getAttribute('aria-label') || (button.getAttribute('aria-labelledby') ?? '').split(/\s+/).map(id => id && document.getElementById(id)?.textContent || '').join(' '));
  const differs = spoken && /\p{L}{2}/u.test(text) && !spoken.includes(flat(text)) ? '1' : '';
  const said = passive ? text.length > 40 || text.split(' ').length > 5 ? '' : text && '\u2800' + text
    // A long button is still a button. Other long text is not what gets pressed.
    : asked ? `${text}: ${asked}` : text.length <= 80 || holder || own ? text.slice(0, 300) : '';
  return said || which ? `${said}\0${tail}${differs}`.replace(/\0+$/, '') : '';
}

export function defaultButton(this: HTMLInputElement) {
  const field = this.tagName === 'INPUT';
  if (field && this.form) return [...this.form.elements].find(e => /^(?:BUTTON|INPUT)$/.test(e.tagName) && /^(?:submit|image)$/.test((e as HTMLInputElement).type));
  // Enter in a search box searches, whatever stands beside it.
  if (!this.isContentEditable && this.tagName !== 'TEXTAREA' && !(field && /^(?:text|email|tel|url|number)$/.test(this.type)
    && !/^(?:q|query|search|buscar)$|search|busca/i.test([this.name, this.id, this.placeholder, this.getAttribute('aria-label'), this.getAttribute('role')].join(' ')))) return;
  // The button that sends what is written here, a few boxes up at most. For a one-line field, only while it is alone in its box.
  for (let box = this.parentElement, i = 0; box && box !== document.body && i < 7; box = box.parentElement, i++) {
    if (field && [...box.querySelectorAll<HTMLInputElement>('input,textarea,select,[contenteditable]')].some(e => e !== this && !/^(?:hidden|button|submit|image|file|checkbox|radio)$/.test(e.type))) return;
    const found = [...box.querySelectorAll<HTMLElement>('button,[role=button],input[type=submit]')].find(e =>
      /(?:^|[^\p{L}])(?:send|submit|envi(?:ar|a|e)|mandar|publi(?:car|ca|sh)|post|reply|responder|coment(?:ar|a)|comment|tweet|envoyer|senden|invia)(?!\p{L})|\u27a4/iu.test([e.getAttribute('aria-label'), e.title, e.getAttribute('data-testid'), e.innerText, (e as HTMLInputElement).value].join(' ')));
    if (found) return found;
  }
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
/** What an element says, or what a field holds or is about to. A password, a card or a code stays in its field. */
export function readText(this: HTMLElement, typed?: string) {
  const field = this as unknown as HTMLInputElement;
  const names = [field.type, field.name, field.id, field.autocomplete, field.placeholder, this.getAttribute('aria-label'), field.labels?.[0]?.textContent].join(' ');
  const secret = /passw|contrase|\bpwd|clave|secret|token|\bpin\b|cvv|cvc|cc-|one-time|\botp|c[oó]digo de (?:seguridad|verificaci)|security code|tarjeta|card.?n|iban/i.test(names);
  if (typed !== undefined) return secret ? '' : typed.replace(/\s+/g, ' ').trim();
  if (this.tagName === 'SELECT') return [...(this as unknown as HTMLSelectElement).selectedOptions].map(option => option.text).join(', ');
  if (!/^(?:INPUT|TEXTAREA)$/.test(this.tagName) || /^(?:checkbox|radio|file|hidden|submit|button|image|reset)$/.test(field.type)) return this.innerText || this.textContent || '';
  return secret && field.value ? '[REDACTED]' : field.value;
}
export function readOwn(this: HTMLInputElement) { return /^(?:INPUT|TEXTAREA)$/.test(this.tagName) ? this.value : this.innerText || this.textContent || ''; }
export function checkState(this: HTMLInputElement) { 
  const aria = this.getAttribute('aria-checked');
  if (typeof this.checked !== 'boolean' && aria === null && !/^(?:checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(this.getAttribute('role') ?? '')) return null;
  return this.checked === true || aria === 'true';
}
export function closestHref(this: HTMLElement) { return this.closest<HTMLAnchorElement | HTMLAreaElement>('a[href],area[href]')?.href; }
export function scrollCenter(this: HTMLElement) { this.scrollIntoView({ block: 'center', behavior: 'instant' }); return true; }
export function isServerError() { return (((performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming & { responseStatus?: number } | undefined)?.responseStatus ?? 0) / 100 | 0) === 5; }

// Compare with the pinned node, including every accessible ancestor frame.
export function keyReceiver(this: Element, explicit: boolean, origin?: string) {
  let node: Element = this;
  if (/^I?FRAME$/.test(node.tagName)) return 'frame';
  if (origin && location.origin !== origin) return false;
  for (;;) {
    const d: Document = node.ownerDocument;
    let active = d.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    if (!node.isConnected || active !== node) return false;
    const w: Window | null = d.defaultView;
    if (!w) return false;
    // A space typed in a field presses nothing; on a button it is a click.
    if (w === w.top) return this.matches('textarea,input:not([type=checkbox],[type=radio],[type=submit],[type=button],[type=reset]),[contenteditable],[contenteditable] *') ? 'text' : true;
    if (!w.frameElement) return explicit && d.hasFocus();
    node = w.frameElement;
  }
}

/**
 * Whether the page takes the files being dragged over it. Where no page takes them, Chrome opens the file itself in a new
 * tab in front of the person (found by the tester on 2026-12-24), so the drop must not even be sent.
 */
export function acceptsDrop(): Promise<boolean> {
  return new Promise(resolve => {
    const wins: Window[] = [];
    const visit = (win: Window) => {
      try { void win.document.body; } catch { return; }
      wins.push(win);
      for (let i = 0; i < win.frames.length; i++) visit(win.frames[i]!);
    };
    visit(window);
    const over = (event: Event) => { setTimeout(() => done(event.defaultPrevented)); };
    // A page that takes the drag and forgets the drop would let Chrome open the file too.
    const drop = (event: Event) => event.preventDefault();
    const done = (taken: boolean) => {
      for (const win of wins) win.removeEventListener('dragover', over, true);
      resolve(taken);
    };
    for (const win of wins) { win.addEventListener('dragover', over, true); win.addEventListener('drop', drop, { capture: true, once: true }); }
    setTimeout(() => done(false), 2000);
    setTimeout(() => { for (const win of wins) win.removeEventListener('drop', drop, true); }, 5000);
  });
}
