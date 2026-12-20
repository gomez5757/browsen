import type { Snapshot, TabAction } from '../mv3/live-exec.js';

type JsonRecord = Record<string, unknown>;

export function collectSnapshot(limit = 1200): Snapshot {
  const doc = document, ga = (e: Element, n: string) => e.getAttribute(n) || '';
  const vis = (e: HTMLElement) => {
    if (e.hidden) return false;
    const s = getComputedStyle(e);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity || 1) === 0) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const sel = (e: Element) => {
    if (e.id) return '#' + CSS.escape(e.id);
    const t = e.tagName.toLowerCase(), n = ga(e, 'name'), y = ga(e, 'type');
    return n ? `${t}[name="${n.replaceAll('"', '\\"')}"]` : y ? `${t}[type="${y}"]` : t;
  };
  const pick = <T extends HTMLElement>(s: string, m: number) => [...doc.querySelectorAll<T>(s)].filter(vis).slice(0, m);
  const flds = pick<HTMLInputElement>('input,textarea,select', 40);
  const lForms = new Set(flds.filter(e => e.type === 'password' && e.form).map(e => e.form));
  const inputs = flds.map(e => ({
    tag: e.tagName.toLowerCase(), type: ga(e, 'type') || 'text', id: e.id || '',
    name: ga(e, 'name'), placeholder: ga(e, 'placeholder'), autocomplete: ga(e, 'autocomplete'), selector: sel(e),
  }));
  const buttons = pick<HTMLButtonElement>('button,input[type=submit],input[type=button],[role=button]', 1e9)
    .sort((a, b) => +lForms.has(b.form) - +lForms.has(a.form)).slice(0, 30)
    .map(e => ({ text: (e.textContent || (e as HTMLInputElement).value || ga(e, 'aria-label')).trim().slice(0, 80), selector: sel(e) }));
  const links = pick<HTMLAnchorElement>('a[href]', 30).map(a => ({ text: (a.textContent || '').trim().slice(0, 80), href: a.href.replace(/[?#].*$/, '') }));
  return {
    url: location.href.replace(/[?#].*$/, ''), title: doc.title,
    textSummary: (doc.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, limit),
    inputs, buttons, links,
    hasLoginForm: inputs.some(i => i.type === 'password'),
    hasTotpField: inputs.some(i => i.autocomplete === 'one-time-code' || /otp|totp|2fa|codigo|code|token/i.test(`${i.name} ${i.id} ${i.placeholder}`)),
    hasCaptcha: !!doc.querySelector('iframe[src*=recaptcha],iframe[src*=hcaptcha],iframe[src*=turnstile],.g-recaptcha,.h-captcha,.cf-turnstile'),
    hasPasskey: !!doc.querySelector('[autocomplete*=webauthn]'),
  };
}

export function performTabAction({ kind, selector, text, value, sensitive, expectedOrigin, dry }: TabAction): JsonRecord | string {
  const doc = document, q = <T extends Element>(s: string) => doc.querySelector<T>(s), err = (error: string) => ({ ok: false, error });
  const findClick = () => {
    let e = selector ? q<HTMLElement>(selector) : null;
    if (!e && text) {
      const w = text.toLowerCase();
      e = [...doc.querySelectorAll<HTMLElement>('button,a,input[type=submit],input[type=button],[role=button]')]
        .find(n => (n.textContent || (n as HTMLInputElement).value || '').trim().toLowerCase().includes(w)) || null;
    }
    return e;
  };
  if (dry) {
    const e = kind === 'submit' ? (selector ? q(selector) : doc.activeElement) : findClick();
    const c = e?.closest('button,a[href],input[type=submit],input[type=image],input[type=button],[role=button],[role=link]');
    return c?.getAttribute('aria-label') || c?.textContent?.trim() || (c as HTMLInputElement | undefined)?.value || '';
  }
  if (expectedOrigin !== undefined && location.origin !== expectedOrigin) return err('ORIGIN_CHANGED');
  const cross = err('CROSS_ORIGIN_FORM_ACTION');
  const sub = (e: Element | null) => {
    const c = e?.closest?.('button,input') as HTMLButtonElement | HTMLInputElement | null;
    return c && (c.type === 'submit' || c.type === 'image') ? c : undefined;
  };
  const okOrg = (f: HTMLFormElement, b?: HTMLButtonElement | HTMLInputElement, org = expectedOrigin) => {
    if (org === undefined) return true;
    try {
      return [f.getAttribute('action'), b?.getAttribute('formaction')].every(v => {
        const u = new URL(v || location.href, doc.baseURI);
        return /^https?:$/.test(u.protocol) && u.origin === org;
      });
    } catch { return false; }
  };
  if (kind === 'click') {
    const e = findClick();
    if (!e) return err('ELEMENT_NOT_FOUND');
    e.scrollIntoView({ block: 'center' });
    const b = sub(e);
    if (b?.form && !okOrg(b.form, b)) return cross;
    e.click();
    return { ok: true, tag: e.tagName.toLowerCase(), url: location.href };
  }
  if (kind === 'fill') {
    const e = selector ? q<HTMLInputElement | HTMLTextAreaElement>(selector) : null;
    if (!e) return err('ELEMENT_NOT_FOUND');
    const f = e.form;
    if (f && (sensitive || e.type === 'password' || expectedOrigin !== undefined)) {
      const org = expectedOrigin ?? location.origin;
      if (!okOrg(f, undefined, org)) return cross;
      for (const c of doc.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button[formaction],input[formaction]')) {
        if (c.form === f && sub(c) && !okOrg(f, c, org)) return cross;
      }
    }
    e.focus();
    const set = Object.getOwnPropertyDescriptor((e.tagName === 'TEXTAREA' ? HTMLTextAreaElement : HTMLInputElement).prototype, 'value')?.set;
    if (set) set.call(e, value); else e.value = value;
    for (const t of ['input', 'change']) e.dispatchEvent(new Event(t, { bubbles: true }));
    return { ok: true, filled: true, sensitive: sensitive || e.type === 'password' };
  }
  const e = selector ? q(selector) : doc.activeElement, b = sub(e), f = b?.form ?? (e?.closest ? e.closest('form') : q<HTMLFormElement>('form'));
  if (f) {
    if (!okOrg(f, b)) return cross;
    f.requestSubmit ? (b ? f.requestSubmit(b) : f.requestSubmit()) : f.submit();
  } else if (e) e.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  else return err('FORM_NOT_FOUND');
  return { ok: true, submitted: true };
}
