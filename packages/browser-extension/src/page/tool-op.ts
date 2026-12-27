import type { Snapshot, TabAction } from '../mv3/live-exec.js';
import type { FetchResult, FrameTable, TableScan } from '../mv3/page-data.js';
import type { Candidate } from '../mv3/page-fields.js';
import type { Article, Content, Link } from '../mv3/page-read.js';
import type { DecoratedPage, Decorations } from '../mv3/page-screenshot.js';

type SecretFn = (v: string) => boolean;
type JsonRecord = Record<string, unknown>;

export function toolOp(this: unknown, op: number, ...a: unknown[]): unknown {
  const G = globalThis as unknown as Record<string, unknown>, D = G.document as Document, L = G.location as Location, DE = D?.documentElement;
  const PF = G.performance as Performance, { min, max, round: rnd } = Math, J = JSON.stringify, OA = Object.assign, AF = Array.from, isF = Number.isFinite;
  const CS = (e: Element) => getComputedStyle(e), mp = <K, V>() => new Map<K, V>(), st = <T>(v?: Iterable<T>) => new Set<T>(v);
  const gr = (e: Element, n: string) => e.getAttribute(n), ga = (e: Element, n: string) => gr(e, n) ?? '', ag = (e: Element, n: string) => ga(e, 'aria-' + n), aL = (e: Element) => ag(e, 'label');
  const ha = (e: Element, n: string) => e.hasAttribute(n), sa = (e: Element, n: string, v: string) => e.setAttribute(n, v), ra = (e: Element, n: string) => e.removeAttribute(n);
  const ma = (e: Element, s: string) => e.matches(s), rc = (e: Element) => e.getBoundingClientRect(), posR = (r: DOMRect) => r.width > 0 && r.height > 0;
  const co = <T extends Element = Element>(e: Element, s: string) => e.closest<T>(s), nes = (e: Element) => e.nextElementSibling;
  const qs = <T extends Element = Element>(r: ParentNode, s: string) => r.querySelector<T>(s), qa = <T extends Element = Element>(r: ParentNode, s: string) => [...r.querySelectorAll<T>(s)];
  const mk = (t: string, c?: string, tx?: string, d = D) => { const e = d.createElement(t); if (c) e.className = c; if (tx) e.textContent = tx; return e; };
  const cssEl = (t: string, s: string, tx?: string) => { const e = mk(t, '', tx); (e as HTMLElement).style.cssText = s; return e; };
  const sh = (e: Element) => e.attachShadow({ mode: 'closed' }), BD = () => D.body ?? DE, AC = () => new AbortController(), raf = (f: FrameRequestCallback) => requestAnimationFrame(f);
  const sp = (t: string) => t.replace(/\s+/g, ' '), tr = (t?: string | null) => t ? t.trim() : '', cl = (t?: string | null) => t ? tr(sp(t)) : '';
  const sl = <T extends string | unknown[]>(t: T, n: number) => t.slice(0, n) as T, lc = (t: string) => t.toLowerCase();
  const tc = (n: Node | null | undefined) => n?.textContent ?? '', it = (e: Element) => (e as HTMLElement).innerText ?? '';
  const pe = (n: Node) => n.parentElement, sr = (e: Element) => e.shadowRoot, rn = (n: Node) => n.getRootNode(), ic = (n: Node) => n.isConnected;
  const tn = (e: Element) => e.tagName, ln = (e: Element) => e.localName, od = (n: Node) => n.ownerDocument, nt = (n: Node) => n.nodeType, isE = (n: Node) => nt(n) === 1;
  const isH = (n: unknown): n is HTMLElement => n instanceof HTMLElement, ice = (e: Element) => (e as HTMLElement).isContentEditable, dis = (e: Element) => ma(e, ':disabled');
  const gcr = (e: Element) => e.getClientRects(), on = (t: EventTarget, e: string, f: EventListener, o?: AddEventListenerOptions) => t.addEventListener(e, f, o);
  const onR = (f: () => void, o?: AddEventListenerOptions) => D.readyState === 'loading' ? on(D, 'DOMContentLoaded', f, { once: true, ...o }) : f();
  const imp = (s: string) => s.replace(/;|$/g, '!important;'), isS = (v: unknown): v is string => typeof v === 'string', sOr = (v: unknown) => isS(v) ? v : '';
  const par = (e: Element) => pe(e) ?? (rn(e) as ShadowRoot).host ?? null, lbls = (e: Element) => [...((e as HTMLInputElement).labels ?? [])];
  const ariaEls = (e: Element) => cl(ag(e, 'labelledby')).split(' ').map(id => id ? (rn(e) as Document).getElementById(id) : null).filter((x): x is HTMLElement => !!x);
  const secFld = (e: Element, fn: SecretFn, fs: string[]) => fs.some(f => fn(ga(e, f))) || lbls(e).some(l => fn(tc(l))) || ariaEls(e).some(l => fn(tc(l)));
  const hid = (s: CSSStyleDeclaration) => s.display === NO || /hidden|collapse/.test(s.visibility) || (!!s.opacity && !+s.opacity), isCt = (s: CSSStyleDeclaration) => s.display === 'contents';
  const tw = (r: Node, m: number) => D.createTreeWalker(r, m), spl = (s: string) => s.split(','), ge = (t: string) => PF.getEntriesByType?.(t) ?? [];
  const pr = <T>(f: (r: (v: T) => void) => void) => new Promise<T>(f), sT = G.setTimeout as typeof setTimeout, cT = G.clearTimeout as typeof clearTimeout, esc = (s: string) => CSS.escape(s);
  const cleanUrl = (raw: string, base?: string) => {
    try { const u = new URL(raw, base); return u.origin === 'null' ? u.protocol : u.protocol === 'blob:' ? 'blob:' + u.origin : u.origin + u.pathname.replace(/;[^/]*/g, ''); }
    catch { return ''; }
  };
  const vp = () => {
    const n0 = (v: unknown) => typeof v === 'number' ? v : 0;
    return {
      url: location.href, vw: +(DE?.clientWidth || n0(typeof innerWidth < 'u' && innerWidth)) || 0,
      vh: +(DE?.clientHeight || n0(typeof innerHeight < 'u' && innerHeight)) || 0,
      sx: n0(typeof scrollX < 'u' && scrollX), sy: n0(typeof scrollY < 'u' && scrollY),
      dpr: typeof devicePixelRatio === 'number' && isF(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1,
    };
  };
  const IN = 'INPUT', TA = 'TEXTAREA', SE = 'SELECT', PW = 'password', HI = 'hidden', VI = 'visible', NO = 'none', TR = 'true', BU = 'button', LB = 'label', ST = 'style', DV = 'div', AH = 'aria-hidden', AHREF = 'a[href]';
  const SKIP = 'script,style,noscript,template,svg', FLD = spl('name,id,autocomplete,aria-label,placeholder,title');
  const BTN_SEL = 'button,input[type=submit],input[type=button],[role=button]', CV = { opacityProperty: true, visibilityProperty: true };
  const BTN_T = /^(?:button|image|submit|reset)$/, CHK_T = /^(?:checkbox|radio)$/, HF = /^(?:hidden|file)$/i;
  const ALL = 'all:initial;position:', PN = 'pointer-events:none', ZI = 'z-index:2147483647';

  switch (op) {
    case 0: return vp();
    case 1: {
      const [isSecret, known, { attribute: mark, mask, refs, closedCount = 0, maxWidth, inView }, ...nodes] = a as [SecretFn, SecretFn, Decorations, ...Node[]];
      const undo: (() => void)[] = [], frames: [HTMLIFrameElement, Document, string | undefined][] = [], win = G as unknown as EventTarget;
      let count = 0;
      const markEl = (e: Element, how = '') => { const p = gr(e, mark); undo.push(() => p === null ? ra(e, mark) : sa(e, mark, p)); sa(e, mark, how); };
      const restore = () => {
        cT(tm); removeEventListener('pagehide', restore); delete G[mark];
        for (let i = undo.length; i--;) undo[i]!();
        return frames.some(([e, d, h]) => !ic(e) || e.contentDocument !== d || d.location?.href !== h) ? null : L.href;
      };
      const tm = sT(restore, 60_000);
      G[mark] = restore; on(win, 'pagehide', restore, { once: true });
      const pw = 'input[type="password" i]', failM = (): never => { throw new Error('SCREENSHOT_MASK_FAILED'); }, TP = 'transition-property', OP = 'opacity';
      // Phone numbers, and a password, PIN or card code that stands beside its label.
      const phone = /(?<![\w.,-])(?:(?:\+|00)\d{1,3}[ .-]?\d(?:[ .-]?\d){7,11}|[6-9]\d\d([ .-]?)\d{3}\1\d{3}|[6-9]\d\d([ .-]?)\d\d\2\d\d\2\d\d)(?![\w,]|\.\d|\/20\d\d)/;
      const labelRe = /^(?:(?:tu|mi|nueva|your|new) )?(?:contrase[ñn]a(?: temporal)?|clave(?: de acceso(?: online)?| de firma| de un solo uso| permanente| secreta| personal| (?:del? )?wi-?fi)?|contrase[ñn]a (?:del? )?wi-?fi|n[uú]mero secreto|passcode|kennwort|passwort|password|passwd|pass|credentials?|credencial(?:es)?|pin(?: (?:del? |de la |de tu )?tarjeta)?|cvv2?|cvc2?|c[oó]digo (?:de seguridad|(?:de )?verificaci[oó]n|sms)|(?:security|verification) code|(?:aws_)?secret_access_key|secreto aws|pasaporte|passport|n(?:af|u?ss)|(?:n[ºo°]|n[uú]mero)\.? (?:de )?(?:afiliaci[oó]n )?(?:(?:a|de) la )?seguridad social)\s*:?$/i;
      // Cells read together, "F-11", "2026-11-12" and "143,00", would add up to a card number. So would "2023 2024 2025 2026".
      const priv = (t: string, v = t.replace(/\d{4}-\d\d-\d\d|\d\d-\d\d-\d{4}|(?<![\d-] ?)(?:(?:19|20)\d\d[ -]){2,}(?:19|20)\d\d(?![ -]?\d)/g, ' ')) => known(v) || phone.test(v.replace(/\p{Zs}/gu, ' ')) || /\b(?:cvv2?|cvc2?|pin)(?: (?:del?|de la|de tu) \p{L}+)?(?: es| is)?[\s:]{1,3}\d{3,8}\b/iu.test(v)
        // Landline and Spanish account number. Written in one go, only its check digits tell it from a parcel number.
        || /(?<![\w.,/-])(?:[89]\d|\([89]\d\))([ .-])\d{3}\1\d\d\1\d\d(?![\w,])|(?<!\d)\d{4}([ -])\d{4}\2\d\d\2\d{10}(?!\d)/.test(v) || (v.match(/(?<!\d)\d{20}(?!\d)/g) ?? []).some(n => {
          const digit = (s: string) => { const r = 11 - [...s].reduce((t, c, i) => t + +c * [1, 2, 4, 8, 5, 10, 9, 7, 3, 6][i]!, 0) % 11; return r > 9 ? 11 - r : r; };
          return n.slice(8, 10) === `${digit('00' + sl(n, 8))}${digit(n.slice(10))}`; })
        // A password, code or key told in a sentence, as the daemon hides it in text.
        || /(?<![\p{L}\d]|palabras? )(?:contrase[ñn]a|clave|password|pass)(?: (?:temporal|provisional|inicial|nueva|actual|personal|secreta|de acceso))?(?: (?:del?|de la|para(?: el| la)?|for|of)(?: [\p{L}-]+){1,2}?)?(?: es| is)?\s*[:=→]?\s+(?=[^\s]*\d)(?=[^\s]*[^\d\s])[^\s]{6,}/iu.test(v)
        || /(?<![\p{L}\d])(?:contrase[ñn]a|password)(?: (?:del?|de la|para(?: el| la)?|for|of)(?: [\p{L}-]+){1,2}?)?(?: es| is)[\s:]+(?!(?:obligatori|necesari|requerid|(?:in)?correct|(?:in)?v[aá]lid|(?:in)?segur|d[eé]bil|fuerte|robusta|distint|diferent|demasiado|personal|privad|confidencial|secret|caducad|temporal|opcional|cifrad|protegid|required|wrong|expired|secure|strong|missing|optional|hidden|visible|encrypted|protected|different)\p{L}*)\S{6,}\s*$/iu.test(v)
        || /(?<![\p{L}\d]|palabras? )(?:pin(?: [\p{L}-]+){1,4}\s*[:=→]\s*\d{4,8}(?!\d)|(?:contrase[ñn]a(?: [\p{L}-]+){0,3}|clave (?:permanente|online|digital|din[aá]mica|de un solo uso|de acceso(?: [\p{L}-]+){1,2})|n[uú]mero secreto|passcode|kennwort|passwort|credentials?|credencial(?:es)?|(?:secret|access) code)\s*(?:[:=→]|[–-] )\s*(?:\d{4,12}(?![\d.,/-]*\d)|(?=\S*\d)(?=\S*\p{L})\S{6,}))/iu.test(v)
        // An environment variable, a passport, an access key made of digits.
        || /\buser_?pass\s*[:=]\s*\S{6,}|\bclave (?:del? )?wi-?fi\s*[:=]\s*\S{6,}/i.test(v)
        || /(?<![a-z\d])[a-z\d]+(?:_[a-z\d]+)*_(?:password|passwd|pwd|secret|key|token)["']?\s*[:=]\s*["']?\S{6,}/i.test(v)
        || /(?:pasaporte|passport)[^\n\d]{0,20}?(?:\b[A-Z]{2,3}\d{6,7}|(?:no|n[uú]mero|number|n[ºo°])\.?:? ?\d{8,9})\b|clave (?:de (?:acceso|firma)|personal|secreta)\W{1,3}\d{4,}/i.test(v)
        || /(?<![\d.,/]|\d-|[\p{L}\d]{2}-)\d{4,8} (?:es|is) (?:tu|su|el|your|the)(?: \p{L}+){0,2} (?:c[oó]digo|code)|(?<!\p{L})(?:usa|use|introduce|escribe|teclea|enter)(?: el c[oó]digo| (?:the )?code)? \d{4,8} (?:para|to) (?:iniciar|verificar|entrar|acceder|confirmar|sign|log|verify|confirm)/iu.test(v)
        || /(?:c[oó]digo|code|otp|pin)(?: (?:de (?:verificaci[oó]n|seguridad|acceso|confirmaci[oó]n)|sms))?(?: es| is)?[\s:]{1,3}\d{3}[ -]?\d{3}(?!\d)|c[oó]digo sms(?: es)?[\s:]{1,3}\d{4,8}(?!\d)/i.test(v)
        || /-----BEGIN [A-Z ]*PRIVATE KEY|secret_access_key[\s:="]+[\w/+]{20}|(?:recovery|backup) (?:codes?|key)\W|c[oó]digos? de (?:recuperaci[oó]n|respaldo)\W+[\w-]*\d|(?:frase semilla|(?:seed|recovery) phrase|frase de recuperaci[oó]n|mnemonic)\W+(?:[a-z]+\s+){11}/i.test(v)
        || /\/(?:reset|verify|invite|magic|token)\/[\w-]{16,}/i.test(v)
        || /(?<!\p{L})(?:secreto|secret key|clave secreta|(?:clave|clave de) api)["*]{0,2}\s*[:=]\s*(?=\S*\d)[\w/+=.-]{12,}/iu.test(v)
        // Social security number.
        || /(?<![\w/])\d{2}[/ -]\d{7,8}[/ -]\d{2}(?![\w/])|(?:seguridad social|\bn(?:af|u?ss))\D{1,12}\d{12}(?!\d)/i.test(v)
        // An AWS secret key with no name beside it.
        || /(?<![\w/+=])(?=[a-z\d/+]*[A-Z])(?=[A-Z\d/+]*[a-z])(?=[A-Za-z/+]*\d)[A-Za-z\d/+]{40}(?![\w/+=])/.test(v);
      const labelled = (e: Element) => {
        // A label is never the value of the label before it.
        if (ma(e, 'th,dt,label')) return false;
        const p = e.previousElementSibling, row = e.parentElement as HTMLTableRowElement | null, head = tn(e) === 'TD' ? (e.closest('table') as HTMLTableElement).rows?.[0] : null;
        if (head && head !== row && row?.cells.length === head.cells.length) {
          const name = tr(tc(head.cells[(e as HTMLTableCellElement).cellIndex]!));
          if (/^claves?$/i.test(name) ? [...head.cells].some(c => /^(?:usuari[oa]s?|user(?:name)?|login|e-?mail|correo.*|cuenta|account)$/i.test(tr(tc(c)))) : head.cells.length > 1 && /^contrase[ñn]as$|^passwords$/i.test(name) || labelRe.test(name) && !/^claves?(?! .*wi-?fi)/i.test(name)) return !!tr(tc(e));
        }
        // A label with its own field inside says nothing about what comes next.
        return !!p && !qs(p, 'input,select,textarea') && !!tr(tc(e)) && tc(p).length < 60 && labelRe.test(tr(tc(p))); };
      const sens = (v: string) => isSecret(v) || priv(v), named = (e: Element) => secFld(e, sens, FLD), gpv = (s: CSSStyleDeclaration, p: string) => s.getPropertyValue(p);
      const hide = (e: Element, prop: string, val: string) => {
        const s = (e as HTMLElement).style, had = ha(e, ST);
        for (const [n, v] of [[TP, NO], [prop, val]] as const) {
          const prev = gpv(s, n), p = s.getPropertyPriority(n);
          undo.push(() => { prev ? s.setProperty(n, prev, p) : s.removeProperty(n); if (!had && !s.length) ra(e, ST); });
          s.setProperty(n, v, 'important');
        }
        if (gpv(CS(e), prop) !== val && gcr(e).length) failM();
      };
      const blanks: DOMRect[] = [], spot0 = (e: Element) => { const r = rc(e), c = CS(e); if (od(e) === D && r.width > 20 && r.height > 12 && c.visibility === VI && +c.opacity > 0) blanks.push(r); };
      const MAIL = /[\p{L}\p{N}\p{M}.!#$%'*+^_`{|}~-]{1,64}@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]+/gu;
      const visit = (root: Document | ShadowRoot) => {
        const d = od(root) ?? root as Document, masked: Element[] = [], view = d.defaultView as unknown as { CSS?: { highlights?: Map<string, unknown> }; Highlight?: new () => Set<Range> & { priority: number }; getSelection?(): Selection | null } | null;
        // What the page has selected is painted over any other colour, so there the selection itself goes grey.
        const picked = view?.getSelection?.()?.isCollapsed === false;
        const PICK = 'data-browsen-picked';
        let sheet: HTMLStyleElement | undefined;
        const style = () => {
          if (sheet) return;
          const s = sheet = mk(ST, '', `[${mark}]:not([${mark}=box]){${imp(`${TP}:${NO};${OP}:0;visibility:${HI}`)}}*::highlight(${mark}){color:transparent;-webkit-text-fill-color:transparent;background-color:#9aa0a6;text-shadow:none;text-decoration:none}${picked ? `[${PICK}]:not(#_):not(#_)::selection{${imp('color:transparent;-webkit-text-fill-color:transparent;background-color:#9aa0a6;text-shadow:none')}}` : ''}`, d) as HTMLStyleElement;
          undo.push(() => s.remove());
          ('documentElement' in root ? root.head ?? root.documentElement : root).append(s);
        };
        // Only the private part of a sentence is covered, even told in several pieces, one element for each: the words around it, the row and its buttons stay.
        const START = /\b[A-Z]{2}\d\d(?: ?\d{4})* +\|/, known2 = (t: string) => priv(t) || START.test(t);
        const words = (e: Element, deep: boolean): [Text | null, string][] => [...e.childNodes].flatMap((n): [Text | null, string][] => nt(n) === 3 ? [[n as Text, n.nodeValue ?? '']]
          : !isE(n) || ma(n as Element, 'script,style,title,option,select') ? []
          // What a child holds whole is covered in its turn.
          : !deep ? [[null, ' ']] : priv(tc(n)) || labelled(n as Element) ? [[null, ' | ']] : words(n as Element, deep));
        const cover = (e: Element, deep = false): boolean => {
          const all = view?.CSS?.highlights, spots: [Text, number, number][] = [];
          // Drawn text takes its colour from "fill", which a highlight does not change.
          if (!all || !view?.Highlight || (e as SVGElement).ownerSVGElement || ma(e, 'script,style,title,option,select')) return false;
          const parts = words(e, deep);
          let text = parts.map(part => part[1]).join('');
          const spot = (from: number, to: number) => {
            let at = 0;
            for (const [n, t] of parts) {
              const start = Math.max(from - at, 0), end = Math.min(to - at, t.length);
              if (n && start < end && t.slice(start, end).trim()) spots.push([n, start, end]);
              at += t.length;
            }
            text = sl(text, from) + ' '.repeat(to - from) + text.slice(to);
          };
          if (labelled(e)) spot(0, text.length);
          while (known2(text)) {
            const list = [...text.matchAll(/\S+/g)], begin = (i: number) => list[i]!.index, end = (i: number) => begin(i) + list[i]![0].length;
            let first = 0, last = list.length - 1;
            // The shortest stretch of words that still gives it away.
            for (let lo = 0, hi = last; lo < hi;) { const mid = (lo + hi + 1) >> 1; if (known2(text.slice(begin(mid)))) first = lo = mid; else hi = mid - 1; }
            for (let lo = first, hi = last; lo < hi;) { const mid = (lo + hi) >> 1; if (known2(text.slice(begin(first), end(mid)))) last = hi = mid; else lo = mid + 1; }
            // The other groups of the same number.
            const group = /^(?:[+(]{0,2}[A-Z]{0,2}\d[\d.\/()-]*[A-Z]?|[A-Z])[,.;)]?$/, told = first < last && /^\p{L}{3}/u.test(list[first]![0]);
            while (first && group.test(list[first - 1]![0])) first--;
            while (last < list.length - 1 && group.test(list[last + 1]![0])) last++;
            let from = begin(first), to = end(last);
            // A secret known by its label goes on until the sentence ends, and a private key or a list of codes until everything does.
            if (told) {
              to = /PRIVATE KEY-|recuperaci|respaldo|recovery|backup|semilla|seed|mnemonic/i.test(text.slice(from, to)) ? text.length : Math.max(to, to + text.slice(to).search(/[·|\n]|$/));
              // Its label stays when it says nothing by itself.
              const label = /^[^:\d]{2,40}:\s+(?=\S)/.exec(text.slice(from, to))?.[0].length ?? 0;
              text = sl(text, from) + ' '.repeat(label) + text.slice(from + label);
              from += label;
            }
            spot(from, to);
          }
          style();
          let set = all.get(mark) as InstanceType<NonNullable<typeof view.Highlight>> | undefined;
          if (!set) { set = new view.Highlight(); set.priority = 2 ** 31 - 1; all.set(mark, set); undo.push(() => { all.delete(mark); }); }
          for (const h of new Set(spots.map(s => s[0].parentElement ?? e))) {
            const c = CS(h);
            if (gpv(c, '-webkit-background-clip') === 'text') return false;
            if (picked && !ha(h, PICK)) { sa(h, PICK, ''); undo.push(() => ra(h, PICK)); }
            if ([`::highlight(${mark})`, ...(picked ? ['::selection'] : [])].some(p => !/^(?:transparent|rgba\(0, 0, 0, 0\))$/.test(d.defaultView!.getComputedStyle(h, p).color))) return false;
            if (c.textShadow !== NO) hide(h, 'text-shadow', NO);
          }
          for (const [n, from, to] of spots) { const r = d.createRange(); r.setStart(n, from); r.setEnd(n, to); set.add(r); }
          count += spots.length;
          return true;
        };
        // A private key told in several lines, each in its own element: from its first line to its last.
        const BEG = /-BEGIN [A-Z ]*PRIVATE KEY-/, END = /-END [A-Z ]*PRIVATE KEY-/, pem = (n: Node) => { const t = tc(n), at = t.search(BEG); return at >= 0 && END.test(t.slice(at)); };
        if (pem((root as Document).documentElement ?? root)) for (const e of qa(root, '*')) {
          if (!e.childElementCount || ma(e, 'script,style') || !pem(e)) continue;
          const kids = [...e.childNodes];
          if (kids.some(pem)) continue;
          const part = kids.slice(kids.findIndex(n => BEG.test(tc(n))), kids.reduce((last, n, i) => END.test(tc(n)) ? i : last, 0) + 1);
          style();
          for (const n of part.some(n => !isE(n) && tr(tc(n))) ? [e] : part) if (isE(n)) { markEl(n as Element); masked.push(n as Element); }
        }
        for (const e of qa(root, '*')) {
          if (sr(e)) visit(sr(e)!);
          if (masked.includes(e)) continue;
          // Found by the tester on 2026-12-25: a page of 3,000 rows took 1.3 s to hide what the picture does not show. A screen of margin on each side.
          if (inView && root === D) { const r = rc(e); if (posR(r) && (r.bottom < -innerHeight || r.top > 2 * innerHeight || r.right < -innerWidth || r.left > 2 * innerWidth)) continue; }
          let mf = false;
          if (ic(e) && ma(e, 'iframe,frame')) {
            let ch: Document | null = null;
            try { ch = (e as HTMLIFrameElement).contentDocument; } catch { mf = true; }
            if (ch?.documentElement) { frames.push([e as HTMLIFrameElement, ch, ch.location?.href]); visit(ch); }
            else if (!mf) mf = ha(e, 'src') || posR(rc(e));
          }
          const inp = ma(e, 'input,textarea'), ed = ma(e, '[contenteditable=""],[contenteditable="true" i],[contenteditable="plaintext-only" i]');
          const img = ma(e, 'img,svg') && spl('alt,aria-label,title,src').some(n => sens(ga(e, n)));
          const cc = ma(e, 'canvas') && posR(rc(e)) ? CS(e) : 0, cv = !!cc && cc.visibility === VI && +cc.opacity > 0;
          const beside = !inp && !ed && labelled(e);
          // A field or a picture under the label is hidden with everything around it.
          if (beside && !qs(e, 'input,select,textarea,img,svg,canvas,video,iframe') && cover(e, true)) continue;
          if (!mf && !img && !cv && !ma(e, pw) && !((inp || ed) && named(e)) && !beside && !(inp && labelled(e))) {
            const v = inp ? (e as HTMLInputElement).value
              : ma(e, 'script,style,title') ? '' : tn(e) === SE ? tc((e as HTMLSelectElement).selectedOptions[0])
              : ed || !e.childElementCount || ma(e, 'td,th,[role="cell"],[role="gridcell"]') ? tc(e)
              // Its own words, next to a button, an icon or a label.
              : [...e.childNodes].map(n => nt(n) === 3 ? n.nodeValue : ' ').join(' ');
            // Or a number told in pieces, one element for each group. The closest element that holds them all is enough.
            const pieces = () => {
              // A paragraph with words of its own may be long; a mere container of other blocks may not.
              const own = !!v?.trim(), t = e.childElementCount && (own || e.childElementCount < 25) && !ma(e, 'script,style,title') ? tc(e) : '';
              if (!t || t.length > (own ? 2000 : 200) || !priv(t)) return false;
              return known2(words(e, true).map(part => part[1]).join(''));
            };
            // Words the styles add.
            const added = () => ['::before', '::after', '::marker'].some(p => { const content = d.defaultView?.getComputedStyle(e, p).content ?? ''; return content.length > 9 && priv(content.slice(1, -1)); });
            const own = !!v && priv(v), deep = pieces(), more = added();
            if (!own && !deep && !more) continue;
            if (!inp && !ed && !more && (!own || cover(e, ma(e, 'td,th,[role="cell"],[role="gridcell"]'))) && (!deep || cover(e, true))) continue;
          }
          // A field stays in place as a grey box, so the form is still understood.
          if (inp) { markEl(e, 'box'); hide(e, 'background-image', NO); hide(e, 'background-color', 'rgb(154, 160, 166)'); hide(e, 'filter', 'contrast(0)'); count++; continue; }
          style();
          if (ma(e, 'iframe,frame')) spot0(e);
          markEl(e); masked.push(e);
        }
        for (const e of masked) { const c = CS(e), ct = isCt(c), p = ct ? 'visibility' : OP, v = ct ? HI : '0'; if (gpv(c, p) !== v) hide(e, p, v); }
        count += masked.length;
      };
      const okAnn = (e: Element): boolean => {
        if (!ic(e) || od(e) !== D) return false;
        // A field covered with a grey box still says which one it is. Its number tells nothing about its value.
        const box = ma(e, 'input,textarea');
        for (let n: Element | null = box ? par(e) : e; n; n = par(n)) if (n.getAttributeNames().some(x => x.startsWith('data-browsen-mask-')) || (n === e && named(n)) || ma(n, pw)) return false;
        const { value } = e as HTMLInputElement;
        return (box || !priv(tc(e)) && !(isS(value) && priv(value)) && !priv(ga(e, 'href'))) && !/hidden|collapse/.test(CS(e).visibility);
      };
      const v = vp();
      try {
        if (mask) visit(D);
        for (const nd of nodes.splice(refs.length, closedCount)) {
          if (!isE(nd) || !ic(nd)) failM();
          const e = nd as Element, ct = isCt(CS(e));
          spot0(e); hide(e, ct ? 'display' : OP, ct ? NO : '0'); markEl(e); count++;
        }
        let annotatedCount = 0;
        const abs = imp(ALL + 'absolute;' + PN);
        // Without a trace, a payment frame left out of the picture looks like an empty page.
        if (blanks.length) {
          const cv = cssEl(DV, abs + imp(`left:0;top:0;width:0;height:0;${ZI}`));
          sa(cv, AH, TR);
          const bg = sh(cv);
          undo.push(() => cv.remove()); DE.append(cv);
          const o = rc(cv);
          for (const r of blanks) bg.append(cssEl('span', abs + imp(`left:${r.left - o.left}px;top:${r.top - o.top}px;width:${r.width}px;height:${r.height}px;box-sizing:border-box;padding:4px;overflow:hidden;color:#202124;background:#9aa0a6;font:12px/1.2 sans-serif`), 'Hidden by Browsen (maskSensitive)'));
        }
        if (nodes.length) {
          const ov = cssEl(DV, abs + imp(`left:0;top:0;width:0;height:0;${ZI}`));
          sa(ov, AH, TR);
          const bg = sh(ov);
          undo.push(() => ov.remove()); DE.append(ov);
          const o = rc(ov), px = maxWidth && v.vw > maxWidth ? min(22, max(11, rnd(11 * v.vw / maxWidth))) : 11;
          // The words next to a control are as useful as the control. A line of text is taller than its letters.
          const words = (e: Element) => {
            const out: DOMRect[] = [], from: Node[] = [...(e as HTMLInputElement).labels ?? []];
            // A heading above names the section, not the field.
            for (const n of new Set([e.previousSibling, e.previousElementSibling, e.nextSibling, e.nextElementSibling])) if (n && !/^(?:H\d|S(?:TYLE|CRIPT))$/.test(n.nodeName)) from.push(n);
            for (const f of from) {
              const list = (n: Node): Node[] => nt(n) === 3 ? [n] : [...n.childNodes ?? []].flatMap(list);
              for (const t of list(f).slice(0, 9)) if (t.nodeValue?.trim() && pe(t) !== e) { const g = D.createRange(); g.selectNodeContents(t); out.push(...[...g.getClientRects()].filter(posR).map(r => ({ left: r.left, right: r.right, top: r.top + r.height / 5, bottom: r.bottom - r.height / 5 }) as DOMRect)); }
            }
            return out;
          };
          // The label goes beside the control, never over its words or over another control, unless there is no room.
          const taken = nodes.filter(isE).map(n => rc(n as Element)).filter(posR).concat(nodes.filter(isE).flatMap(n => words(n as Element)));
          const spot = (r: DOMRect, chars: number, size: number): [number, number, number] => {
            const wide = chars * size * 0.62 + 6, high = rnd(size * 1.3) + 2, mid = r.top + (r.height - high) / 2;
            // How much it would cover. With no free place, a smaller label, and then the one that hides the least.
            const over = ([x, y]: [number, number]) => x >= 0 && y >= 0 && x + wide <= max(v.vw, r.right)
              ? taken.reduce((sum, t) => sum + max(0, min(x + wide, t.right) - max(x, t.left)) * max(0, min(y + high, t.bottom) - max(y, t.top)), 0) : 1 / 0;
            const [to, hidden] = ([[r.left, r.top - high], [r.left - wide - 1, mid], [r.right + 1, mid], [r.left, r.bottom], [r.right - wide, r.top - high], [r.right - wide, r.bottom], [r.left, r.top]] as [number, number][])
              .map((at): [[number, number], number] => [at, over(at)]).reduce((best, next) => next[1] < best[1] ? next : best, [[r.left, r.top], 1 / 0]);
            if (hidden > 0 && size === px && px > 13) return spot(r, chars, rnd(px * .72));
            taken.push({ left: to[0], top: to[1], right: to[0] + wide, bottom: to[1] + high } as DOMRect);
            return [...to, size];
          };
          for (let i = 0; i < nodes.length; i++) {
            const nd = nodes[i]!, ref = refs[i];
            if (!ref || !/^e\d+$/.test(ref) || !isE(nd) || !okAnn(nd as Element)) continue;
            const r = rc(nd as Element);
            if (posR(r)) {
              const [x, y, size] = spot(r, ref.length, px);
              bg.append(cssEl('span', abs + imp(`padding:1px 3px;border-radius:3px;color:#fff;background:#143d9c;font:bold ${size}px/1.3 monospace;white-space:nowrap;left:${x - o.left}px;top:${y - o.top}px`), ref));
              annotatedCount++;
            }
          }
          if (!annotatedCount) ov.remove();
        }
        return { count, annotatedCount, ...(v.vw > 0 && v.vh > 0 ? v : { url: v.url }) } as DecoratedPage;
      } catch (e) { restore(); throw e; }
    }
    case 2: {
      const listenMs = a[0] as number;
      return (async () => {
        type E = PerformanceEntry & { element?: Element | null; hadRecentInput?: boolean; value?: number; interactionId?: number };
        const obs: [PerformanceObserver, (e: E[]) => void][] = [], PO = typeof PerformanceObserver < 'u' ? PerformanceObserver : 0;
        const watch = (type: string, fn: (e: E[]) => void, dt?: number) => {
          if (!PO || !PO.supportedEntryTypes.includes(type)) return false;
          const o = new PO(l => fn(l.getEntries()));
          try { o.observe({ type, buffered: true, ...(dt !== undefined && { durationThreshold: dt }) }); obs.push([o, fn]); return true; }
          catch { o.disconnect(); return false; }
        };
        let lcp: E | undefined, cls = 0, win = 0, f = -1 / 0, l = -1 / 0, inp: number | undefined;
        watch('largest-contentful-paint', es => { for (const e of es) if (!lcp || e.startTime >= lcp.startTime) lcp = e; });
        const hasCls = watch('layout-shift', es => {
          for (const e of es) {
            if (e.hadRecentInput) continue;
            const t = e.startTime;
            if (t - l >= 1000 || t - f >= 5000) { f = t; win = 0; }
            l = t; cls = max(cls, win += e.value ?? 0);
          }
        });
        const t0 = PF.now();
        watch('event', es => { for (const e of es) if (e.interactionId && e.startTime >= t0) inp = max(inp ?? 0, e.duration); }, 16);
        try { await pr<void>(r => { sT(r, listenMs); }); for (const [o, fn] of obs) fn(o.takeRecords()); }
        finally { for (const [o] of obs) o.disconnect(); }
        const sc = (v: number | undefined, g: number, p: number) => v === undefined ? null : { value: v, rating: v <= g ? 'good' : v <= p ? 'needs-improvement' : 'poor' };
        const nav = ge('navigation')[0] as PerformanceNavigationTiming | undefined, el = lcp?.element;
        return {
          lcp: sc(lcp?.startTime, 2500, 4e3), lcpElement: el ? { tag: sl(ln(el), 40), text: sl(cl(it(el)), 40) } : null,
          cls: sc(hasCls ? +cls.toFixed(8) : undefined, .1, .25), inp: sc(inp, 200, 500),
          fcp: sc(PF.getEntriesByName('first-contentful-paint', 'paint')[0]?.startTime, 1800, 3e3),
          ttfb: sc(nav?.responseStart ? nav.responseStart - nav.startTime : undefined, 800, 1800),
        };
      })();
    }
    case 3: {
      const limit = a[0] as number, IMPS = spl('minor,moderate,serious,critical'), rules = mp<string, { id: string; impact: string; count: number; examples: { selector: string; text: string }[] }>();
      const ta = (n: Element, k: string) => tr(ga(n, k)), toks = (v: string) => tr(v).split(/\s+/).filter(Boolean);
      const rep = (id: string, m: number, n: Element) => {
        let r = rules.get(id);
        if (!r) rules.set(id, r = { id, impact: IMPS[m]!, count: 0, examples: [] });
        if (++r.count > 5) return;
        const c = n.classList[0];
        r.examples.push({ selector: sl(sl(ln(n), 24) + (n.id ? '#' + esc(sl(n.id, 32)) : '') + (c ? '.' + esc(sl(c, 24)) : ''), 80), text: sl(cl(it(n)), 40) });
      };
      const nodes: Element[] = [], roots = [tw(D, 1)], ids = mp<Node, Map<string, Element[]>>(), maxN = isF(limit) ? min(5000, max(1, limit | 0)) : 5000;
      let truncated = false;
      while (roots.length) {
        const n = roots.at(-1)!.nextNode() as Element | null;
        if (!n) { roots.pop(); continue; }
        if (nodes.length === maxN) { truncated = true; break; }
        nodes.push(n);
        if (sr(n)) roots.push(tw(sr(n)!, 1));
        if (!n.id) continue;
        const rt = rn(n), ix = ids.get(rt) ?? (ids.set(rt, mp()), ids.get(rt)!), m = ix.get(n.id);
        m ? m.push(n) : ix.set(n.id, [n]);
      }
      const idRefs = [...spl('activedescendant,controls,describedby,details,errormessage,flowto,labelledby,owns').map(s => 'aria-' + s), 'for'];
      const names = mp<Element, boolean>(), hidden = mp<Element, number>(), styles: CSSStyleDeclaration[] = [], pOf = (n: Element) => n.assignedSlot ?? par(n);
      const dTxt = (n: Element) => { for (let c = n.firstChild; c; c = c.nextSibling) if (nt(c) === 3 && tr(tc(c))) return true; return false; };
      for (let i = nodes.length; i--;) {
        const n = nodes[i]!, s = styles[i] = CS(n);
        if (ag(n, HI) === TR || s.display === NO || s.visibility !== VI) { names.delete(n); continue; }
        if (!tr(aL(n)) && !ta(n, 'alt') && !dTxt(n) && !names.get(n)) continue;
        names.set(n, true);
        const p = pOf(n);
        if (p) names.set(p, true);
      }
      type C = [number, number, number, number];
      const bgs = mp<Element, C | null>(), dups = st<Element[]>();
      const col = (v: string): C | undefined => { const m = /^rgba?\(\s*([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\s*\)$/.exec(v); return m ? [+m[1]!, +m[2]!, +m[3]!, +(m[4] ?? 1)] : undefined; };
      const blend = (f: C, b: C): C => { const al = f[3], ia = 1 - al; return [f[0] * al + b[0] * ia, f[1] * al + b[1] * ia, f[2] * al + b[2] * ia, 1]; };
      const lum = (c: C) => [0.2126, 0.7152, 0.0722].reduce((s, w, j) => { const v = c[j]! / 255; return s + w * (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); }, 0);
      if (DE && ln(DE) === 'html' && !ta(DE, 'lang')) rep('html-has-lang', 2, DE);
      let prevH = 0;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i]!, tag = ln(n), s = styles[i]!, ix = ids.get(rn(n));
        for (const ar of idRefs) for (const id of toks(ga(n, ar))) { const m = ix?.get(id); if (m && m.length > 1) dups.add(m); }
        const p = pOf(n), bits = +(ag(n, HI) === TR) | (+ha(n, 'inert') << 1) | (+(+s.opacity < 1) << 2) | ((p && hidden.get(p)) || 0);
        hidden.set(n, bits);
        const behind = p ? bgs.get(p) : undefined, bg = col(s.backgroundColor);
        const bkg = s.backgroundImage !== NO || (bits & 4) || !bg ? null : bg[3] === 1 ? bg : behind === null ? null : blend(bg, behind ?? [255, 255, 255, 1]);
        bgs.set(n, bkg);
        if (s.visibility !== VI || (!gcr(n).length && !isCt(s)) || (bits & 2)) continue;
        const ti = gr(n, 'tabindex'), d = dis(n);
        if (ti !== null && +ti > 0) rep('tabindex', 2, n);
        if ((bits & 1) && !d && ((n as HTMLElement).tabIndex >= 0 || ice(n) || /^[-+]?\d+$/.test(tr(ti)))) rep('aria-hidden-focus', 2, n);
        if (bits & 1) continue;
        const role = toks(ga(n, 'role'))[0], title = ta(n, 'title');
        const named = !!(tr(aL(n)) || title || toks(ag(n, 'labelledby')).some(id => ix?.get(id)?.some(l => tr(tc(l)) || tr(aL(l)))) || lbls(n).some(l => names.get(l)));
        const cn = named || names.get(n), inp = n as HTMLInputElement, itype = inp.type, bt = tag === 'input' && BTN_T.test(itype);
        if (tag === 'img' && !ha(n, 'alt') && !named && role !== 'presentation' && role !== NO) rep('image-alt', 3, n);
        if (tag === BU || role === BU || bt) {
          if (!cn && !(bt && (itype === 'image' ? ta(n, 'alt') : itype === BU ? tr(inp.value) : tr(inp.value) || !ha(n, 'value')))) rep('button-name', 3, n);
        } else if (role === 'link' || (/^a(?:rea)?$/.test(tag) && ha(n, 'href'))) {
          if (!cn && !ta(n, 'alt')) rep('link-name', 2, n);
        } else if (/^(?:input|textarea|select)$/.test(tag) || /^(?:combobox|textbox|listbox|slider|spinbutton|checkbox|radio|switch)$/.test(role ?? '')) {
          if (!named && itype !== HI) rep(LB, 3, n);
        }
        if (tag === 'iframe' && !title) rep('frame-title', 2, n);
        const h = role === 'heading' ? +ag(n, 'level') || 2 : /^h[1-6]$/.test(tag) ? +tag[1]! : 0;
        if (h) { if (!cn) rep('empty-heading', 0, n); if (prevH && h > prevH + 1) rep('heading-order', 1, n); prevH = h; }
        const fg = !d && dTxt(n) && col(s.color);
        if (fg && fg[3] > 0 && bkg) {
          const l1 = lum(blend(fg, bkg)), l2 = lum(bkg);
          if ((max(l1, l2) + 0.05) / (min(l1, l2) + 0.05) < (parseFloat(s.fontSize) >= (+s.fontWeight >= 700 ? 56 / 3 : 24) ? 3 : 4.5)) rep('color-contrast', 2, n);
        }
      }
      for (const m of dups) for (const n of m.slice(1)) rep('duplicate-id-aria', 3, n);
      return { scanned: nodes.length, truncated, rules: [...rules.values()] };
    }
    case 4: {
      const [isSecret, scoped, limit, whole = false] = a as [SecretFn, boolean, number, boolean?], selfNode = this as Node | undefined;
      if (scoped && (!selfNode || od(selfNode) !== D || !ic(selfNode))) return null;
      const maxC = whole ? limit : min(limit * 4, 200_000);
      let rem = whole ? 300_000 : 25_000;
      const unm = (t: string) => t.replace(/(?<=[\p{L}\p{M}\p{N}_])\0+(?=[\p{L}\p{M}\p{N}_])/gu, ' ').replace(/\0/g, '');
      const flat = (p: string[], s?: number) => cl(unm(p.slice(s).join('')));
      const CELL = 'td,th,[role="cell"],[role="gridcell"],[role="columnheader"],[role="rowheader"]';
      const skip = SKIP + ',iframe,frame', chrome = 'nav,footer,aside,[role="navigation"],[role="contentinfo"],[role="complementary"]';
      const cookie = /\b(?:onetrust|cookiebot|(?:cookies?(?: consent)?|consent)[ _-]*(?:banner|notice|popup|dialog|overlay|bar|settings|prompt|modal)|(?:cookie|privacy)[ _-]*consent)\b/i;
      const zeroA = /^(?:rgba\(.*,\s*0(?:\.0+)?\s*\)|[^()]+\(.*\/\s*0(?:\.0+)?%?\s*\))$/, BAD_VIS: [boolean, boolean] = [true, false];
      const twin = (e: Element) => tc(e).length < 40 ? [e.previousElementSibling, e.nextElementSibling].find(x => x && ma(x, '[aria-hidden="true" i]') && /\d/.test(tc(x))) : undefined;
      const vis = (e: Element): [boolean, boolean] => {
        if (ma(e, '[hidden],[aria-hidden="true" i]')) return BAD_VIS;
        const s = CS(e);
        // A price written twice, drawn for the eye and hidden for the screen reader, is read from the second.
        if (twin(e) && s.display !== NO && s.visibility === VI) return [false, true];
        if (hid(s) || s.clipPath === 'inset(100%)') return BAD_VIS;
        if (s.overflow === HI) { const r = rc(e); if (r.width <= 1 && r.height <= 1) return BAD_VIS; }
        return [false, s.fontSize !== '0px' && s.color !== 'transparent' && !zeroA.test(s.color)];
      };
      const boil = (e: Element) => ma(e, chrome) || spl('id,class,aria-label,data-testid').some(n => cookie.test(ga(e, n).replace(/([a-z0-9])([A-Z])/g, '$1 $2')));
      const ctrl = (e: HTMLInputElement | HTMLTextAreaElement) =>
        ma(e, 'input[type="password" i],input[type="hidden" i]') || secFld(e, isSecret, sl(FLD, 5)) ? '' : e.value;
      const collect = (root: Node): Content => {
        const links: Link[] = [], seen = st<string>(), empty = (truncated?: true): Content => ({ text: '', links, ...(truncated && { truncated }) });
        let room = maxC, cut = false, nav = whole;
        for (let e = isE(root) ? root as Element : pe(root); e; e = par(e)) {
          if (--rem < 0) return empty(true);
          if (vis(e)[0] || ma(e, skip)) return empty();
          if (boil(e)) { if (!scoped) return empty(); nav = true; }
        }
        const take = (v: string, l = false) => { const t = sl(v, room); cut ||= t.length < v.length; room -= t.length; return l ? t.replace(/[^\S\n]+/g, ' ') : sp(t); };
        const can = () => rem > 0 && room > 0 ? true : (cut = true, false);
        const walk = (nd: Node, out: string[], d: number, inl = false, ok = true): void => {
          rem--;
          if (d > 64) { cut = true; return; }
          if (nt(nd) === 3) { if (ok && pe(nd)) out.push(take(nd.nodeValue ?? '')); return; }
          if (!isE(nd)) return;
          const e = nd as Element;
          if (ma(e, skip) || (!nav && boil(e))) return;
          const [h0, vt] = vis(e);
          if (h0) return;
          const tag = tn(e);
          if (tag === IN || tag === TA) {
            if (vt || (tag === TA && ((e as HTMLTextAreaElement).readOnly || ag(e, 'readonly') === TR))) out.push('\0', take(ctrl(e as HTMLInputElement), tag === TA), '\0');
            return;
          }
          if (tag === SE) { if (vt) out.push('\0', take([...(e as HTMLSelectElement).selectedOptions].map(o => o.label).join(', ')), '\0'); return; }
          if (tag === 'BR') { out.push(inl ? ' ' : '\n'); return; }
          // Rows and cells may be only roles, on plain blocks.
          if (!inl && (tag === 'TR' || (ma(e, '[role="row"]') && e.children[0] && [...e.children].every(c => ma(c, CELL))))) {
            const vs: string[] = [];
            for (const c of e.children) {
              if (!can()) break;
              if (!ma(c, CELL) || vis(c)[0]) { rem--; continue; }
              const ps: string[] = []; walk(c, ps, d + 1, true, vt); vs.push(flat(ps));
            }
            if (vs.some(Boolean)) out.push('\n', vs.join(' | '), '\n');
            return;
          }
          const hd = /^H([1-6])$/.exec(tag), li = tag === 'LI', sep = li ? '\n' : '\n\n', lnk = ma(e, AHREF);
          const blk = !inl && /^(?:ADDRESS|ARTICLE|BLOCKQUOTE|DD|DIV|DL|DT|FIGCAPTION|FIGURE|HEADER|LI|MAIN|OL|P|PRE|SECTION|TABLE|UL|H[1-6])$/.test(tag);
          if (blk) out.push(sep);
          if (lnk) out.push('\0');
          const stI = out.length, slot = tag === 'SLOT' ? (e as HTMLSlotElement).assignedNodes() : [];
          for (const ch of sr(e)?.childNodes ?? (slot.length ? slot : e.childNodes)) {
            if (!can()) break;
            walk(ch, out, d + 1, inl || !!hd || (li && !(isE(ch) && ma(ch as Element, 'ul,ol'))), vt);
          }
          if (lnk) {
            const href = links.length < 250 && (e as HTMLAnchorElement).href;
            if (href && !seen.has(href)) { seen.add(href); links.push({ href, text: flat(out, stI) || (vt ? cl(sl(aL(e), maxC)) : '') }); }
            out.push('\0');
          }
          // A crossed-out price is the old one.
          if (/line-through/.test(CS(e).textDecorationLine + (twin(e) ? CS(twin(e)!).textDecorationLine : '')) && flat(out, stI)) { out.splice(stI, 0, '~~'); out.push('~~'); }
          if (!inl && (hd || li) && flat(out, stI)) out.splice(stI, 0, hd ? `${'#'.repeat(+hd[1]!)} ` : '- ');
          if (blk) out.push(sep);
        };
        const out: string[] = [];
        if (can()) walk(root, out, 0, false, isE(root) ? vis(root as Element)[1] : pe(root) ? vis(pe(root)!)[1] : true);
        // Icon fonts draw their pictures with private characters, which say nothing as text.
        return { text: tr(unm(out.join('')).replace(/[\ue000-\uf8ff]/g, '').split('\n').map(cl).join('\n')).replace(/\n{3,}/g, '\n\n'), links, truncated: cut };
      };
      const wrap = (c: Content): Article => ({ url: L.href, title: D.title, ...c });
      if (scoped) return wrap(collect(selfNode!));
      // A frame that is not drawn has no size.
      if (window.top !== window && (!innerWidth || !innerHeight || window.frameElement?.checkVisibility({ visibilityProperty: true }) === false)) return wrap({ text: '', links: [] });
      if (!whole) for (const e of qa(D, 'main,article,[role="main"]')) {
        if (rem <= 0) break;
        const c = collect(e);
        if (cl(c.text.replace(/^(?:#{1,6}|-) /gm, '')).length >= 80) return wrap(c);
      }
      return wrap(D.body ? collect(D.body) : { text: '', links: [] });
    }
    case 5: {
      const [binding, origin, secretName] = a as [string, string, SecretFn], win = window;
      if (win !== win.top || L.origin !== origin) return;
      const rep = G[binding] as ((p: string) => void) | undefined, clKey = binding + 'Stop';
      if (!rep || G[clKey]) return;
      const ac = AC(), { signal } = ac;
      let steps = 0, lastFill: Element | null = null;
      const lbl = mk('span', 'lbl', 'Grabando · 0 pasos'), dot = mk('span', 'dot'), stop = mk(BU, '', 'Detener'), host = mk('browsen-rec');
      const recCss = `:host{${ALL}fixed;top:16px;right:16px;${ZI};display:inline-flex;align-items:center;gap:10px;background:#fbfbf9;color:#212326;border:1px solid #e6e7e9;padding:10px 12px;font:14px/1.4 system-ui,sans-serif;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.16);cursor:grab;user-select:none}:host(:active){cursor:grabbing}.dot{width:8px;height:8px;border-radius:50%;background:#bd352d;flex:none;animation:p 1.2s ease-in-out infinite}@keyframes p{0%,100%{opacity:1}50%{opacity:.35}}button{padding:5px 11px;border:1px solid #bd352d;border-radius:6px;background:#bd352d;color:#fff;font:inherit;font-weight:500;cursor:pointer}button:hover{background:#9e2922;border-color:#9e2922}button:focus-visible{outline:2px solid #c84f00;outline-offset:2px}@media(prefers-color-scheme:dark){:host{background:#212326;color:#f3f4f6;border-color:#3a3d42}}`;
      sh(host).append(mk(ST, '', recCss), dot, lbl, stop);
      const setSteps = (n: number) => { steps = n; lbl.textContent = `Grabando · ${steps} paso${steps === 1 ? '' : 's'}`; };
      const emit = (s: Record<string, unknown>, el?: Element) => {
        if (s.do !== 'fill' || el !== lastFill) {
          lastFill = s.do === 'fill' ? (el ?? null) : null;
          setSteps(steps + 1);
        }
        rep(J(s));
      };
      on(host, 'pointerdown', e => {
        const pe = e as PointerEvent;
        if (!pe.isTrusted || pe.button !== 0 || pe.composedPath().includes(stop)) return;
        const r = rc(host), ox = pe.clientX - r.left, oy = pe.clientY - r.top;
        const mv = (m: Event) => {
          const pm = m as PointerEvent;
          host.style.left = max(8, min(innerWidth - r.width - 8, pm.clientX - ox)) + 'px';
          host.style.top = max(8, min(innerHeight - r.height - 8, pm.clientY - oy)) + 'px';
          host.style.right = 'auto';
        };
        const up = () => { removeEventListener('pointermove', mv, true); removeEventListener('pointerup', up, true); };
        on(win, 'pointermove', mv, { capture: true, signal });
        on(win, 'pointerup', up, { capture: true, signal });
      }, { signal });
      const close = () => { ac.abort(); host.remove(); delete G[clKey]; delete G[binding + 'N']; };
      G[clKey] = close; G[binding + 'N'] = setSteps; rep('init');
      on(stop, 'click', e => { if (e.isTrusted) { e.stopPropagation(); rep('stop'); close(); const said = mk('browsen-rec'); sh(said).append(mk(ST, '', `:host{${ALL}fixed;top:16px;right:16px;${ZI};background:#fbfbf9;color:#212326;border:1px solid #e6e7e9;padding:10px 14px;font:14px/1.4 system-ui,sans-serif;border-radius:8px;box-shadow:0 6px 24px rgba(0,0,0,.16)}@media(prefers-color-scheme:dark){:host{background:#212326;color:#f3f4f6;border-color:#3a3d42}}`), 'Grabado. Vuelve a tu agente para guardar la tarea.'); BD().append(said); sT(() => said.remove(), 6000); } }, { signal });
      onR(() => BD().append(host), { signal });
      const pend = new WeakMap<Element, boolean>(), first = new WeakMap<Element, { role: string; name: string }>();
      let subKey = false, line = false;
      const txtFld = (e: HTMLElement) => ice(e) || tn(e) === TA
        || (tn(e) === IN && !BTN_T.test((e as HTMLInputElement).type) && !CHK_T.test((e as HTMLInputElement).type) && !HF.test((e as HTMLInputElement).type));
      const roleFor = (tag: string, tp: string, exp: string, ed: boolean, lst: boolean) =>
        tag === 'input' && HF.test(tp) ? '' : exp ? exp.split(/\s+/)[0]!
        : tag === BU || BTN_T.test(tp) ? BU
        : tag === 'a' ? 'link' : tag === 'select' ? (tp === 'select-multiple' ? 'listbox' : 'combobox')
        : tag === 'input' ? (CHK_T.test(tp) ? tp : tp === 'number' ? 'spinbutton' : tp === 'range' ? 'slider' : lst ? 'combobox' : tp === 'search' ? 'searchbox' : 'textbox')
        : tag === 'textarea' || ed ? 'textbox' : '';
      const ident = (e: HTMLElement) => {
        const inp = tn(e) === IN, tp = inp || tn(e) === SE ? (e as HTMLInputElement).type : '';
        const role = roleFor(ln(e), tp, ga(e, 'role'), ice(e), ha(e, 'list'));
        if (!role) return;
        const lt = (l: Element) => [...l.childNodes].map(n => n === e ? '' : tc(n)).join(' '), wp = co(e, LB);
        const name = sl([
          ariaEls(e).map(tc).join(' '), aL(e), lbls(e).map(lt).join(' '), wp && lt(wp),
          role === BU && inp ? gr(e, 'value') ?? ga(e, 'alt') : '',
          !tp && !txtFld(e) ? tc(e) : '', ga(e, 'placeholder'), e.title,
        ].map(cl).find(Boolean) ?? '', 300);
        if (name) return { role, name };
      };
      const fld = (e: HTMLElement, find: { role: string; name: string }) => ({
        find, secret: (tn(e) === IN && (e as HTMLInputElement).type === PW) ||
          [find.name, e.id, ga(e, 'name'), ga(e, 'autocomplete'), ga(e, 'placeholder')].some(v => v && secretName(v)),
      });
      // Only to know whether the last heading repeats it: it is never kept.
      const typed = (e: HTMLElement) => tn(e) === SE ? [tc((e as HTMLSelectElement).selectedOptions[0]), (e as HTMLSelectElement).value] : (e as HTMLInputElement).value ?? tc(e);
      const cap = (e: Event) => {
        if (!e.isTrusted || e.target === host) return;
        const el = e.composedPath().find(n => isH(n) && ma(n, 'button,a[href],input,textarea,select,[role],[contenteditable]'));
        if (!isH(el)) return;
        const { type } = e, ed = txtFld(el), inp = tn(el) === IN;
        // At every key, since a page may move or change its address while the user types. The worker keeps one step per field.
        if (type === 'input') {
          line ||= /^insert(?:Line|Par)/.test((e as InputEvent).inputType);
          let find = ed && ident(el);
          // A label that counts the letters changes at every key: the field keeps the name it had.
          const was = first.get(el), bare = (n: string) => n.replace(/\d+/g, '');
          if (find && was && bare(was.name) === bare(find.name)) find = was;
          if (find) {
            first.set(el, find);
            pend.set(el, false); const f = fld(el, find); emit({ do: 'fill', ...f, ...(!f.secret && { typed: typed(el) }) }, el); }
          return;
        }
        const ent = e instanceof KeyboardEvent && e.key === 'Enter' && !e.repeat && !e.isComposing && !e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey;
        if (type === 'keydown' && !ent) return;
        const find = ident(el);
        if (!find) return;
        if (type === 'click') {
          if ((subKey && e instanceof MouseEvent && !e.detail) || ed || tn(el) === SE || (inp && find.role !== BU)) return;
          emit({ do: 'click', find });
        } else if (ed) {
          if (pend.get(el) ?? type === 'change') { pend.set(el, false); const f = fld(el, find); emit({ do: 'fill', ...f, ...(!f.secret && { typed: typed(el) }) }); }
          const enter = () => emit({ do: 'press', find, key: 'Enter' });
          // In a long text Enter is one more line of it, unless the page takes the key, as a chat does to send.
          if (ent && !inp) { line = false; sT(() => { e.defaultPrevented ? enter() : sT(() => { line || enter(); }, 50); }, 0); }
          else if (ent) { enter(); subKey = true; sT(() => { subKey = false; }, 0); }
        } else if (type === 'change') {
          const t = fld(el, find);
          if (tn(el) === SE) emit({ do: 'select', ...t, ...(!t.secret && { typed: typed(el) }) });
          if (inp && CHK_T.test((el as HTMLInputElement).type)) emit({ do: 'check', ...t, ...(!t.secret && { checked: (el as HTMLInputElement).checked }) });
        }
      };
      for (const t of spl('input,blur,change,click,keydown')) on(D, t, cap, { capture: true, signal });
      on(win, 'pagehide', e => {
        if (e.isTrusted) { close(); if ((e as PageTransitionEvent).persisted) on(win, 'pageshow', () => rep('restore'), { once: true }); }
      }, { signal });
      return;
    }
    case 6: {
      const [isSecret, origin, labels, refIndexes, ...refs] = a as [SecretFn, string | null | undefined, (string | null)[], number[], ...Node[]];
      const res: Candidate[] = labels.map(() => null);
      if (isS(origin) && self.origin !== origin) return res;
      const key = (t: string) => lc(cl(t).normalize('NFD').replace(/\p{M}/gu, '')).replace(/\s*:\s*$/, '');
      const txt = (e: Element) => (e as HTMLElement).innerText ?? tc(e), vc = mp<Element, boolean>();
      const vis = (e: Element): boolean => {
        let ok = vc.get(e);
        if (ok !== undefined) return ok;
        if ((ok = !ma(e, 'script,style,template,[hidden]'))) ok = !hid(CS(e)) && (!pe(e) || vis(pe(e)!));
        vc.set(e, ok); return ok;
      };
      let wh = false;
      const sec = (n: string) => {
        const h = isSecret(n.replace(/([a-z0-9])([A-Z])|_/g, '$1 $2').replace(/\b(?:iban|dni|nie|nif)\b|cuenta(?=.*iban)|(?<=iban.*)cuenta/gi, ''));
        return wh ||= h, h;
      };
      const LDT = 'label,dt,th';
      const read = (e: Element): string => {
        if (!vis(e)) return '';
        const p = e.previousElementSibling, t = tn(e);
        if ((p && (ma(p, LDT) || txt(p).trimEnd().endsWith(':')) && sec(key(txt(p)))) || ariaEls(e).map(txt).some(sec) || sec(aL(e))) return '';
        if (t === 'LABEL' && (e as HTMLLabelElement).control) return read((e as HTMLLabelElement).control!);
        if (/^(?:INPUT|TEXTAREA|SELECT)$/.test(t)) {
          const i = e as HTMLInputElement;
          return HF.test(i.type) || [i.type, i.name, i.id, i.autocomplete, ...lbls(i).map(txt)].some(sec) ? ''
            : t === SE ? (e as HTMLSelectElement).selectedOptions[0]?.text ?? '' : i.value;
        }
        return txt(e);
      };
      const ms = mp<string, Map<Node, string>>();
      for (const l of labels) if (l !== null) ms.set(key(l), mp());
      const add = (n: string, nd: Node, v: string) => { const r = ms.get(n), raw = cl(v); if (r && r.size < 2 && raw && !sec(n)) r.set(nd, sl(raw, 1000)); };
      const assoc = st<Element>(), fields = st<string>();
      if (ms.size) {
        const rts: (Document | ShadowRoot)[] = [D];
        for (let i = 0; i < rts.length; i++) for (const e of qa(rts[i]!, '*')) if (sr(e)) rts.push(sr(e)!);
        for (const r of rts) {
          for (const l of qa<HTMLLabelElement>(r, LB)) if (l.control) { assoc.add(l); if (vis(l)) fields.add(key(txt(l))), add(key(txt(l)), l.control, read(l.control)); }
          for (const e of qa(r, '[aria-labelledby]')) {
            const src = ariaEls(e).filter(vis);
            for (const l of src) assoc.add(l);
            const n = key(src.map(txt).join(' '));
            if (ms.has(n)) add(n, e, read(e));
          }
        }
        for (const l of qa(D, 'dt,th')) {
          const n = vis(l) ? key(txt(l)) : '';
          if (!n || !ms.has(n)) continue;
          assoc.add(l);
          const nx = nes(l), dt = tn(l) === 'DT';
          if (nx && ma(nx, dt ? 'dd' : 'td') && (dt || ga(l, 'scope') !== 'col')) add(n, nx, read(nx));
          else if (!dt && ga(l, 'scope') !== 'row') {
            const row = pe(l) as HTMLTableRowElement | null, tbl = co<HTMLTableElement>(l, 'table');
            if (!tbl || !row) continue;
            let col = 0;
            for (let i = 0; i < (l as HTMLTableCellElement).cellIndex; i++) { const c = row.children[i]; if (c && /^T[DH]$/.test(tn(c))) col += (c as HTMLTableCellElement).colSpan; }
            for (let r = row.rowIndex + 1; r < tbl.rows.length; r++) {
              let off = 0;
              const cell = [...tbl.rows[r]!.cells].find(c => (off += c.colSpan) > col);
              if (cell && tn(cell) === 'TD') add(n, cell, read(cell));
            }
          }
        }
        const w = tw(BD(), 4);
        for (let nd = w.nextNode(); nd; nd = w.nextNode()) {
          const p = pe(nd);
          if (!p || assoc.has(p) || assoc.has(co(p, LDT) ?? p) || co(p, 'textarea,select,script,style,template')) continue;
          const raw = nd.nodeValue ?? '', cut = raw.split(/\s[·•|]\s/);
          // "NIF: 1 · Correo: a@b.es" are several fields on one line, but "Horario: mañana · tarde" is one. Two equal labels
          // on one line are two candidates, hence a key for each piece.
          if (cut.length > 1 && cut.slice(1).some(t => /^\s*[^:]{1,40}:\s/.test(t))) {
            for (const t of cut) { const i = t.indexOf(':'), k = key(sl(t, max(i, 0))); if (k && ms.has(k) && vis(p)) add(k, {} as Node, t.slice(i + 1)); }
            continue;
          }
          const c = raw.indexOf(':'), n = key(c < 0 ? raw : sl(raw, c));
          if (!ms.has(n) || !vis(p)) continue;
          // Found by the tester on 2026-12-24: the "Correo" of a menu gave its next link as the value of the field "Correo".
          if (c < 0 && (fields.has(n) || co(p, 'nav,[role=navigation],[role=menu],[role=menubar],[role=tablist]'))) continue;
          const inl = c < 0 ? '' : cl(raw.slice(c + 1));
          if (inl) add(n, p, inl);
          else {
            let nx = nd.nextSibling;
            while (nx && !isE(nx) && !tr(tc(nx))) nx = nx.nextSibling;
            const sib = nx && isE(nx) ? nx as Element : key(txt(p)) === n ? nes(p) : null;
            if (sib && !(ma(p, 'a,button') && ma(sib, 'a,button'))) add(n, sib, read(sib));
          }
        }
        labels.forEach((l, i) => { if (l !== null) { const f = ms.get(key(l)); res[i] = f && f.size > 1 ? false : f?.values().next().value ?? null; } });
      }
      refs.forEach((nd, i) => { const e = nd instanceof Element ? nd : pe(nd); wh = false; if (e && od(e) === D) res[refIndexes[i]!] = sl(cl(read(e)), 1000) || (wh ? 0 : null); });
      return res;
    }
    case 7: {
      const [isSecret, redacted, maxBytes, index, maxRows] = a as [SecretFn, string, number, number | null | undefined, number?];
      const GRID = '[role=grid],[role=treegrid],[role=table]', TBL = GRID + ',table', cap = maxBytes - 128;
      const ref = index === null ? this as Node | undefined : undefined;
      const refTbl = ref && od(ref) === D ? (isE(ref) ? ref as Element : pe(ref))?.closest(TBL) : null;
      if (index === null && !refTbl) return null;
      const tables = [
        ...qa<HTMLTableElement>(D, 'table').filter(t => t.rows.length >= 2 && (!qs(t, 'table') || [...t.rows].some(r => [...r.cells].some(c => tn(c) === 'TH')))),
        ...qa(D, GRID).filter(g => tn(g) !== 'TABLE'),
      ];
      const enc = new TextEncoder(), bytes = (v: unknown) => enc.encode(J(v)).byteLength, sel = tables[index!];
      const shown = (c: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement) => c.type === PW || isSecret(c.name || '') ? redacted
        : tn(c) === SE ? [...(c as HTMLSelectElement).selectedOptions ?? []].map(o => o.text).join(', ') || (c.value ?? '')
        : CHK_T.test(c.type) ? ((c as HTMLInputElement).checked ? '[x]' : '[ ]') : c.value;
      const around = (n: Node): string => {
        if (nt(n) === 3) return n.nodeValue ?? '';
        if (isE(n) && tn(n as Element) === SE) return (n as Element).checkVisibility?.() === false ? ' ' : ` ${shown(n as HTMLSelectElement)} `;
        if (!isE(n) || tn(n as Element) === 'BR') return ' ';
        const { display, visibility } = CS(n as Element);
        if (display === 'none' || visibility === 'hidden') return ' ';
        const text = qs(n as Element, 'select') ? [...n.childNodes].map(around).join('') : it(n as HTMLElement);
        return /^(?:inline|contents)/.test(display) ? text : ` ${text} `;
      };
      let cut = false;
      const cellTxt = (cell: HTMLElement) => { const t = cl([
        qa(cell, 'select').length ? [...cell.childNodes].map(around).join('') : it(cell),
        ...qa<HTMLInputElement | HTMLTextAreaElement>(cell, 'input:not([type=hidden]),textarea').map(shown),
      ].join(' ')); cut ||= t.length > 500; return sl(t, 500); };
      const matrix = (rows: HTMLElement[][], hdrs: number, hRows?: HTMLTableRowElement[]) => {
        const sv = (v: number) => min(max((v || 1) | 0, 1), 100), out: string[][] = [];
        rows.forEach((cells, r) => {
          const row = out[r] ??= [];
          let c = 0;
          for (const cell of cells) {
            while (row[c] !== undefined) c++;
            const t = cellTxt(cell), hc = /^T[DH]$/.test(tn(cell)) ? cell as HTMLTableCellElement : 0, sg = hc && hc.rowSpan === 0;
            const rs = sg ? rows.length - r : sv(hc ? hc.rowSpan : +ag(cell, 'rowspan')), cs = sv(hc ? hc.colSpan : +ag(cell, 'colspan'));
            for (let dr = 0; dr < rs && r + dr < rows.length; dr++) {
              if (sg && hRows?.[r + dr]?.parentElement !== hRows?.[r]?.parentElement) break;
              const d = out[r + dr] ??= [];
              for (let dc = 0; dc < cs; dc++) d[c + dc] = dc && r >= hdrs ? '' : t;
            }
            c += cs;
          }
        });
        return out.map(r => AF(r, v => v ?? ''));
      };
      const read = (tbl: Element, idx: number, lim?: number): FrameTable => {
        let rows: HTMLElement[][], hdrs: number, total: number, hRows: HTMLTableRowElement[] | undefined, virt = false;
        const ht = tbl as HTMLTableElement;
        if (tn(tbl) === 'TABLE') {
          hRows = [...ht.rows]; rows = hRows.map(r => [...r.cells]);
          // When the second row starts with a name of its own, so does the first: they are data, unless it holds nothing but names.
          hdrs = ht.tHead?.rows.length || +!!(rows[0]?.some(c => tn(c) === 'TH') && (rows[1]?.[0] && tn(rows[1][0]) !== 'TH' || rows[0].every(c => tn(c) === 'TH' || !cl(it(c)))));
          total = rows.length - hdrs;
        } else {
          rows = qa(tbl, '[role=row]').filter(r => co(r, TBL) === tbl).map(r => qa<HTMLElement>(r, '[role=cell],[role=gridcell],[role=columnheader],[role=rowheader]'));
          hdrs = rows.findIndex(cs => !cs.some(c => ga(c, 'role') === 'columnheader'));
          if (hdrs < 0) hdrs = rows.length;
          const dec = +ag(tbl, 'rowcount');
          virt = dec > rows.length;
          total = (virt ? dec : rows.length) - hdrs;
        }
        cut = false;
        const cells = matrix(sl(rows, max(hdrs, 1) + (lim ?? 0)), hdrs, hRows), w = max(0, ...cells.map(r => r.length)), hr = sl(cells, hdrs);
        const headers = AF({ length: w }, (_, c) => hdrs ? [...st(hr.map(r => r[c] ?? '').filter(Boolean))].join(' / ') : `col_${c + 1}`);
        const res: FrameTable = { index: idx, caption: sl(cl(ht.caption?.innerText ?? aL(tbl)), 500), headers, rowCount: max(0, total), ...(virt && { virtualized: true }) };
        if (cut) res.truncated = true;
        if (bytes(res) > cap) { res.headers = []; res.truncated = true; }
        if (lim !== undefined) {
          res.rows = [];
          let rem = cap - bytes(res);
          for (const row of cells.slice(hdrs, hdrs + lim)) { if ((rem -= bytes(row) + 1) < 0) { res.truncated = true; break; } res.rows.push(row); }
        }
        return res;
      };
      if (index === null) return read(refTbl!, tables.indexOf(refTbl!), maxRows);
      if (index !== undefined) return { count: tables.length, ...(sel && { selected: read(sel, index, maxRows) }) } as TableScan;
      const summaries: FrameTable[] = [];
      let rem = cap;
      for (const [i, t] of tables.entries()) { const s = read(t, i); if ((rem -= bytes(s) + 1) < 0) break; summaries.push(s); }
      return { count: tables.length, summaries } as TableScan;
    }
    case 8: {
      const [url, origin, controllerKey, timeoutMs, maxBytes, maxChars] = a as [string, string, string, number, number, number];
      return (async (): Promise<FetchResult | { redirect: true } | null> => {
        if (L.origin !== origin) return null;
        const ac = AC();
        G[controllerKey] = ac;
        try {
          const r = await fetch(url, { credentials: 'include', redirect: 'manual', signal: AbortSignal.any([ac.signal, AbortSignal.timeout(timeoutMs)]) });
          if (r.type === 'opaqueredirect' || (r.status >= 300 && r.status < 400)) return { redirect: true };
          if (new URL(r.url).origin !== L.origin) return null;
          const rh = (k: string) => r.headers.get(k), ct = rh('content-type') ?? '', out = { status: r.status, ok: r.ok, contentType: ct, url: cleanUrl(r.url), text: '', truncated: false };
          if (ct && !/^(?:text\/|application\/(?:[\w.+-]*\+)?(?:json|xml|javascript)\b)/i.test(ct)) {
            void r.body?.cancel();
            const l = rh('content-length');
            return { ...out, binary: true, bytes: l !== null && /^\d+$/.test(tr(l)) ? +l : null };
          }
          if (!r.body) return out;
          const rd = r.body.getReader();
          let dec = new TextDecoder();
          try { dec = new TextDecoder(/charset="?([\w-]+)/i.exec(ct)?.[1]); } catch { /* An unknown name reads as UTF-8. */ }
          let text = '', bytes = 0, cut = false;
          for (;;) {
            const { done, value } = await rd.read();
            if (done) break;
            bytes += value.byteLength;
            text += dec.decode(value, { stream: true });
            if (bytes > maxBytes) { cut = true; await rd.cancel(); break; }
          }
          text += dec.decode();
          if (/^text\/html(?:\s*;|\s*$)/i.test(ct)) {
            const b = new DOMParser().parseFromString(text, 'text/html').body;
            if (b) {
              for (const n of qa(b, SKIP)) n.remove();
              // Lines and cells stay apart: what a "Contraseña" label or column holds is hidden only while they are.
              for (const n of qa(b, 'br,p,div,li,section,article,header,footer,h1,h2,h3,h4,h5,h6,tr,dt,dd,table')) { n.before('\x02'); n.after('\x02'); }
              for (const n of qa(b, 'td,th')) if (nes(n)) n.after('\x01');
            }
            const lines = cl(tc(b)).split('\x02').map(l => l.split('\x01').map(tr).join(' | ')).filter(l => l.trim());
            text = lines.join('\n');
          }
          return { ...out, text: sl(text, maxChars), truncated: cut || text.length > maxChars };
        } finally { delete G[controllerKey]; }
      })();
    }
    case 10: {
      const limit = (a[0] as number | undefined) ?? 1200, cutQ = (u: string) => u.replace(/[?#].*$/, ''), vis = (e: HTMLElement) => !e.hidden && !hid(CS(e)) && posR(rc(e));
      const sel = (e: Element) => {
        if (e.id) return '#' + esc(e.id);
        const t = lc(tn(e)), n = ga(e, 'name'), y = ga(e, 'type');
        return n ? `${t}[name="${n.replaceAll('"', '\\"')}"]` : y ? `${t}[type="${y}"]` : t;
      };
      const pick = <T extends HTMLElement>(s: string, m: number) => sl(qa<T>(D, s).filter(vis), m);
      const flds = pick<HTMLInputElement>('input,textarea,select', 40), lForms = st(flds.filter(e => e.type === PW && e.form).map(e => e.form));
      const inputs = flds.map(e => ({ tag: lc(tn(e)), type: ga(e, 'type') || 'text', id: e.id || '', name: ga(e, 'name'), placeholder: ga(e, 'placeholder'), autocomplete: ga(e, 'autocomplete'), selector: sel(e), ...(e.type === PW && { filled: !!e.value || e.matches(':autofill') }) }));
      const buttons = sl(pick<HTMLButtonElement>(BTN_SEL, 1e9).sort((x, y) => +lForms.has(y.form) - +lForms.has(x.form)), 30)
        .map(e => ({ text: sl(tr(tc(e) || (e as HTMLInputElement).value || aL(e)), 80), selector: sel(e) }));
      const links = pick<HTMLAnchorElement>(AHREF, 30).map(e => ({ text: sl(tr(tc(e)), 80), href: cutQ(e.href) }));
      return {
        url: cutQ(L.href), title: D.title, // Lines stay apart: what follows "Contraseña" is hidden only while its label stands alone.
        textSummary: sl((D.body ? it(D.body) : '').split('\n').map(l => tr(l) && l.split('\t').map(cl).join(' | ')).filter(Boolean).join('\n'), limit),
        inputs, buttons, links, hasLoginForm: inputs.some(i => i.type === PW),
        hasTotpField: inputs.some(i => i.autocomplete === 'one-time-code' || /otp|totp|2fa|codigo|code|token/i.test(`${i.name} ${i.id} ${i.placeholder}`)),
        hasCaptcha: !!qs(D, 'iframe[src*=recaptcha],iframe[src*=hcaptcha],iframe[src*=turnstile],.g-recaptcha,.h-captcha,.cf-turnstile'),
        hasPasskey: !!qs(D, '[autocomplete*=webauthn]'),
      } as Snapshot;
    }
    case 11: {
      const { kind, selector, text, value, sensitive, expectedOrigin, dry } = a[0] as TabAction, err = (error: string) => ({ ok: false, error }), NF = 'ELEMENT_NOT_FOUND', hasO = expectedOrigin !== undefined;
      const qSel = <T extends Element = HTMLElement>() => selector ? qs<T>(D, selector) : null;
      const findClick = () => qSel() || (text ? qa<HTMLElement>(D, 'a,' + BTN_SEL).find(n => lc(tr(tc(n) || (n as HTMLInputElement).value)).includes(lc(text))) || null : null);
      if (dry) {
        const e = kind === 'submit' ? (qSel() ?? D.activeElement) : findClick(), c = e && co(e, 'a[href],input[type=image],[role=link],' + BTN_SEL);
        return (c && (aL(c) || tr(tc(c)) || (c as HTMLInputElement).value)) || '';
      }
      if (hasO && L.origin !== expectedOrigin) return err('ORIGIN_CHANGED');
      const cross = err('CROSS_ORIGIN_FORM_ACTION'), sub = (e: Element | null) => {
        const c = e?.closest?.('button,input') as HTMLButtonElement | HTMLInputElement | null;
        return c && (c.type === 'submit' || c.type === 'image') ? c : undefined;
      };
      const okOrg = (f: HTMLFormElement, b?: HTMLButtonElement | HTMLInputElement, org = expectedOrigin) => {
        if (org === undefined) return true;
        try { return [ga(f, 'action'), b ? ga(b, 'formaction') : ''].every(v => { const u = new URL(v || L.href, D.baseURI); return /^https?:$/.test(u.protocol) && u.origin === org; }); }
        catch { return false; }
      };
      if (kind === 'click') {
        const e = findClick();
        if (!e) return err(NF);
        e.scrollIntoView({ block: 'center' });
        const b = sub(e);
        if (b?.form && !okOrg(b.form, b)) return cross;
        e.click();
        return { ok: true, tag: lc(tn(e)), url: L.href };
      }
      if (kind === 'fill') {
        const e = qSel<HTMLInputElement | HTMLTextAreaElement>();
        if (!e) return err(NF);
        const f = e.form;
        if (f && (sensitive || e.type === PW || hasO)) {
          const org = expectedOrigin ?? L.origin;
          if (!okOrg(f, undefined, org) || qa<HTMLButtonElement | HTMLInputElement>(D, 'button[formaction],input[formaction]').some(c => c.form === f && sub(c) && !okOrg(f, c, org))) return cross;
        }
        e.focus();
        const set = Object.getOwnPropertyDescriptor((tn(e) === TA ? HTMLTextAreaElement : HTMLInputElement).prototype, 'value')?.set;
        set ? set.call(e, value) : (e.value = value);
        for (const t of ['input', 'change']) e.dispatchEvent(new Event(t, { bubbles: true }));
        return { ok: true, filled: true, sensitive: sensitive || e.type === PW };
      }
      const e = selector ? qSel() : D.activeElement, b = sub(e), f = b?.form ?? (e?.closest ? co<HTMLFormElement>(e, 'form') : qs<HTMLFormElement>(D, 'form'));
      if (f) { if (!okOrg(f, b)) return cross; f.requestSubmit ? (b ? f.requestSubmit(b) : f.requestSubmit()) : f.submit(); }
      else if (e) e.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      else return err('FORM_NOT_FOUND');
      return { ok: true, submitted: true } as JsonRecord;
    }
    case 13: {
      const [dom, last] = a as [boolean, string?], iw = innerWidth, ih = innerHeight, rows: { key: string; text: string; date?: string | undefined; cells?: [string, string][] | undefined }[] = [], CHROME = 'nav,header,footer';
      let gone = false, x = iw / 2, y = ih / 2;
      // Rows without an id or a link are told apart by their text and by how many equal ones come before: three equal coffees are three.
      const nth = mp<Element, number>(), equal = mp<string, number>();
      const fastText = (el: Element) => el.firstElementChild || el.textContent == null ? tr(it(el)) : tr(el.textContent);
      const keyOf = (e: Element, text?: string) => {
        const id = ga(e, 'data-id');
        if (id) return sl(id, 800);
        const l = qs<HTMLAnchorElement>(e, 'a[href*="/status/"],' + AHREF);
        return sl(l?.pathname.match(/\/status\/(\d+)/)?.[1] || l?.href || sl(text || fastText(e), 780) + (nth.get(e)! > 1 ? ` #${nth.get(e)}` : ''), 800);
      };
      // The cells of a table row under their headings, unless some heading or cell spans several columns.
      const heads = mp<Element, string[]>();
      const cellsOf = (e: Element) => {
        const t = tn(e) === 'TR' && e.closest('table');
        if (!t) return;
        let h = heads.get(t);
        if (!h) {
          const first = [...t.rows].find(r => qs(r, 'th')) ?? t.rows[0];
          const all = [...(first?.cells ?? [])];
          heads.set(t, h = first && all.length > 1 && all.every(c => tn(c) === 'TH' && c.colSpan === 1) ? all.map(c => sl(fastText(c), 100)) : []);
        }
        const cs = [...(e as HTMLTableRowElement).cells];
        if (cs.length > 30 || cs.length !== h.length || cs.some(c => c.colSpan > 1)) return;
        return cs.map((c, i): [string, string] => [h[i] || `col${i + 1}`, sl(fastText(c), 800)]);
      };
      const boxOf = (nd: Element | null) => {
        for (; nd && nd !== D.body; nd = pe(nd)) if (isH(nd) && nd.scrollHeight > nd.clientHeight && /auto|scroll/.test(CS(nd).overflowY)) return nd;
        return null;
      };
      const under = (px: number, py: number) => boxOf(D.elementFromPoint(px, py));
      let box = under(x, y);
      if (dom) {
        const rt = qs(D, 'main,[role=main]') ?? D.body;
        const list = rt ? qa(rt, 'article,[role=article],[role=listitem],li,:is([role=row],tr:has(td)):not(thead *,tfoot *),[data-id]').filter(e => !co(e, CHROME) &&
          // A row that holds a whole list is the frame of an old page, not a row.
          !(tn(e) === 'TR' && qs(e, 'table') && qa(e, 'tr').length > 2)) : [];
        const grp = !list.length && rt ? sl(qa(rt, 'div,section'), 1000).find(e => e.children.length >= 3 && [...e.children].every(c =>
          tn(c) === e.firstElementChild?.tagName && c.className === e.firstElementChild.className && !!qs(c, 'a[href],time,img'))) : 0;
        const bare = (e: Element) => { const as = qa(e, 'a'); return as.length === 1 && !as[0]!.children.length && tr(tc(as[0])) === tr(tc(e)); };
        // Product cards, posts and results carry a picture, a heading or a date; menus, breadcrumbs and categories do not.
        const CARD = 'img,picture,time,h1,h2,h3,h4,h5,h6', space = (es: Element[]) => es.reduce((n, e) => { const b = rc(e); return n + b.width * (b.bottom - b.top); }, 0);
        const rich = list.filter(e => !!qs(e, CARD) && !bare(e));
        let cs = list.length ? list : grp ? [...grp.children] : [];
        if (rich.length > 2 && space(rich) > space(list) / 2) {
          const homes = st(rich.map(pe)), cards = st(rich);
          cs = list.filter(e => cards.has(e) || (!bare(e) && (homes.has(pe(e)) || (tr(tc(e)).length >= 30 && !qs(e, 'li')))));
        } else if (list.length && (!rich.length || list.length < 3) && rt) {
          // Every <li> belongs to a menu, or one <article> wraps the whole page, and the cards are plain blocks.
          let most = space(list) / (list.length < 3 ? 2 : 1);
          for (const e of sl(qa(rt, 'div,section,ul,ol,article'), 2000)) {
            // The children that look the same: a heading or the page numbers may stand among them.
            const alike = mp<string, Element[]>();
            for (const c of qa(e, ':scope>*')) alike.set(c.className, [...(alike.get(c.className) ?? []), c]);
            const kids = [...alike.values()].reduce((p, q) => q.length > p.length ? q : p, []);
            if (kids.length < 3 || co(e, CHROME) || !kids.every(c => qs(c, CARD) && (c.matches(AHREF) || qs(c, AHREF)))) continue;
            const size = space(kids);
            if (size > most) { most = size; cs = kids; }
          }
        }
        const lf = cs.map(bare);
        const full = lf.filter(Boolean).length * 2 < cs.length;
        // What scrolls is the box, or the page, that shows most of the rows: filters, a reading pane or a post may have a box of their own.
        // A thread of three tall messages fills more of the window than the mailbox it belongs to, so how many are in sight counts too.
        const area = mp<HTMLElement | null, number>(), many = mp<HTMLElement | null, number>(), spots: [number, number][] = [];
        for (const e of cs) {
          const b = rc(e);
          if (!b.width || b.bottom < 0 || b.top > ih) continue;
          const own = boxOf(pe(e));
          // The short names of a menu or of a list of channels hardly count.
          many.set(own, (many.get(own) ?? 0) + (tr(tc(e)).length < 30 ? 0.1 : 1));
          const c = own && rc(own), top = max(b.top, 0, c ? c.top : 0), end = min(b.bottom, ih, c ? c.bottom : ih);
          if (end <= top) continue;
          area.set(own, (area.get(own) ?? 0) + (end - top) * b.width);
          if (spots.length < 60) spots.push([b.left + 4, top + 1], [(b.left + b.right) / 2, (top + end) / 2]);
        }
        const most = [...area].sort((p, q) => q[1] * many.get(q[0])! - p[1] * many.get(p[0])!)[0];
        if (most && most[0] !== box) {
          box = most[0];
          const r = box && rc(box);
          if (r) {
            const top = max(r.top, 0), end = min(r.bottom, ih), lt = max(r.left, 0), rt = min(r.right, iw);
            if (end - top > 1 && rt - lt > 1) { x = (lt + rt) / 2; y = (top + end) / 2; }
          }
          if (under(x, y) !== box) [x, y] = spots.find(([px, py]) => px >= 0 && px < iw && under(px, py) === box) ?? [x, y];
        }
        // A box may stick out below the window: its rows are drawn all the same, and the wheel moves them past.
        let kept = null as Element | null;
        for (const e of cs) {
          const t = tr(tc(e)), inside = kept && tr(tc(kept)) === t && kept.contains(e);
          if (!inside) { kept = e; equal.set(t, (equal.get(t) ?? 0) + 1); }
          nth.set(e, equal.get(t)!);
        }
        let shown = null as Element | null;
        const to = max(ih, box ? rc(box).bottom : ih);
        const bulk = !box || (cs.length > 0 && tn(cs[0]!) === 'TR'), limit = bulk ? 10000 : 100, inList = st(list);
        gone = last !== undefined && !cs.some(e => keyOf(e) === last);
        for (let i = 0; i < cs.length; i++) {
          const e = cs[i]!, b = rc(e);
          if (!b.width || b.bottom < 0 || (!bulk && b.top > to) || (full && lf[i]) || (!inList.has(e) && co(e, CHROME))) continue;
          const cells = cellsOf(e), text = cells ? sl(tr(cells.map(([, v]) => v).join('\t')), 800) : sl(fastText(e), 800);
          if (!text || (text === rows.at(-1)?.text && shown?.contains(e))) continue;
          shown = e;
          rows.push({ key: keyOf(e, text), text, date: qs<HTMLTimeElement>(e, 'time')?.dateTime?.slice(0, 200), cells });
          if (rows.length >= limit) break;
        }
      }
      const hit = under(x, y), scroll = scrollY + (box?.scrollTop ?? 0) + (hit !== box ? hit?.scrollTop ?? 0 : 0);
      return { origin: L.origin, path: L.pathname, visible: D.visibilityState, scroll, x, y, by: min(ih, box?.clientHeight ?? ih) * 0.9, rows, gone };
    }
    case 14: {
      const limit = a[0] as number, loc = L.href, done = (e: number, s = 0) => e > 0 ? rnd(e - s) : null;
      const kb = (r: PerformanceResourceTiming) => r.transferSize > 0 ? rnd(r.transferSize / 1024) : r.responseStart > 0 ? 0 : null;
      const tm = (r: PerformanceResourceTiming, nav = false) => ({ waitMs: done(r.responseStart, r.requestStart), downloadMs: nav || r.responseStart > 0 ? done(r.responseEnd, r.responseStart) : null, kb: kb(r) });
      const n = ge('navigation')[0] as PerformanceNavigationTiming | undefined, res = ge('resource') as PerformanceResourceTiming[];
      return {
        url: cleanUrl(loc), ageMs: rnd(PF.now()), complete: D.readyState === 'complete',
        navigation: n ? { type: n.type, durationMs: done(n.loadEventEnd ? n.duration : 0), dnsMs: rnd(n.domainLookupEnd - n.domainLookupStart), connectMs: rnd(n.connectEnd - n.connectStart), domReadyMs: done(n.domContentLoadedEventEnd), loadMs: done(n.loadEventEnd), ...tm(n, true) } : null,
        resources: res.length, ...(res.length >= 250 && { resourcesBufferFull: true }),
        resourcesTotalKb: rnd(res.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024),
        resourcesUnknownSize: res.filter(r => kb(r) === null).length,
        slowest: sl([...res].sort((x, y) => y.duration - x.duration), limit).map(r => ({ url: cleanUrl(r.name, loc), type: r.initiatorType, startMs: rnd(r.startTime), durationMs: rnd(r.duration), ...tm(r) })),
      };
    }
    case 15: {
      const [key, point] = a as [string, { x: number; y: number } | null];
      return (async () => {
        (G[key] as HTMLElement | undefined)?.remove(); delete G[key];
        if (!point) return;
        const abs = `position:absolute;${PN};`, host = cssEl(DV, imp(`${ALL}fixed;${ZI};${PN};display:block;left:${point.x}px;top:${point.y}px;width:0;height:0`));
        sa(host, AH, TR);
        const ring = cssEl(DV, abs + 'box-sizing:border-box;left:-12px;top:-12px;width:24px;height:24px;border:3px solid #42a5f5;border-radius:50%');
        sh(host).append(ring, cssEl(DV, abs + 'width:18px;height:24px;background:#1565c0;clip-path:polygon(0 0,100% 58%,55% 61%,73% 93%,49% 100%,30% 66%,0 86%)'));
        DE.append(host); G[key] = host;
        ring.animate([{ transform: 'scale(.5)', opacity: 1 }, { transform: 'scale(2)', opacity: 0 }], { duration: 450, fill: 'forwards' });
        sT(() => { host.remove(); if (G[key] === host) delete G[key]; }, 1500);
        await pr<void>(r => { const t = sT(r, 80); raf(() => raf(() => { cT(t); r(); })); });
      })();
    }
    case 16: {
      const [origin, arg, scoped] = a as [string, number | null | [string, string][], [string, string][]?], ls = localStorage, ss = sessionStorage;
      if (L.origin !== origin) return null;
      if (Array.isArray(arg)) {
        const kept = Array.from({ length: ls.length }, (_, i) => ls.key(i)).filter(k => !arg.some(([n]) => n === k)).length;
        for (const [k, v] of arg) ls.setItem(k, v);
        for (const [k, v] of scoped ?? []) ss.setItem(k, v);
        return { localStorage: arg.length, sessionStorage: scoped?.length ?? 0, ...(kept && { kept }) };
      }
      const read = (s: Storage) => {
        const entries: [string, string][] = [], n = s.length;
        for (let i = 0; i < min(n, arg ?? n); i++) { const k = s.key(i), v = k !== null ? s.getItem(k) : null; if (k !== null && v !== null) entries.push([k, v]); }
        return { entries, truncated: arg !== null && n > arg };
      };
      return { localStorage: read(ls), sessionStorage: read(ss) };
    }
    case 18: {
      const me = this as HTMLInputElement, txt = (e: Element) => cl(String(aL(e) || tc(lbls(e)[0]) || tc(e))), t = tn(me);
      if (t === SE) return [aL(me), tc(lbls(me)[0]), ...[...(me as unknown as HTMLSelectElement).options].map(o => o.label)];
      if (t === IN && [me, me.form].some(e => e && ['onchange', 'oninput', 'onblur', 'onfocusout'].some(on => /submit|(?:send(?!Beacon|Event)|envia|pagar|pay(?!load)|buy|compra|(?<!b|re)order|pedido|delete|borra|elimina|publish|publica|transferir|checkout|donar)\w*\s*\(/i.test(ga(e, on) ?? '')))) return [`Enviar «${sl(txt(me), 60)}»`];
      if (!a[0]) return [];
      if (t === IN && me.type === 'radio' && me.name) return qa<HTMLInputElement>((me.form ?? rn(me)) as ParentNode, 'input[type=radio]').filter(r => r !== me && r.name === me.name).map(txt);
      const g = co(me, '[role=radiogroup],[role=listbox]');
      return g ? qa(g, '[role=radio],[role=option]').filter(r => r !== me).map(txt) : [];
    }
    case 21: { const me = this as HTMLInputElement; return tn(me) !== IN || me.type !== 'file' ? 'NOT_FILE_INPUT' : (a[0] as number) > 1 && !me.multiple ? 'NOT_MULTIPLE' : dis(me) ? 'NOT_EDITABLE' : ''; }
    case 22: {
      const walk = (r: Document | ShadowRoot): HTMLInputElement[] => qa(r, '*').flatMap(e =>
        sr(e) ? walk(sr(e)!) : (e as HTMLInputElement).type === 'file' && tn(e) === IN && !e.checkVisibility({ visibilityProperty: true }) ? [e as HTMLInputElement] : []);
      const f = sl(walk(D), a[0] as number);
      return f.length ? f : null;
    }
    case 23: {
      const link = a[0] as string, role = a[1];
      // With a role, even an empty one, the first control whose name contains the text, on pages too large to read whole.
      if (isS(role)) {
        if (D.getElementsByTagName('*').length < 3000) return null;
        const controls = BTN_SEL + ',summary', links = 'a[href],[role=link]', fields = 'input,textarea,[role=textbox],[contenteditable]', lists = 'select,[role=combobox]';
        const known: Record<string, string> = { '': [controls, links, fields, lists].join(), button: controls, link: links, row: 'tr,[role=row]', textbox: fields, combobox: lists, checkbox: 'input[type=checkbox],[role=checkbox]', radio: 'input[type=radio],[role=radio]' };
        const plain = (t: string) => cl(t).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
        return !known[role] ? null : qa(D, known[role]).find(e => plain(aL(e) || tc(lbls(e)[0]) || tc(e) || (BTN_T.test(ga(e, 'type')) && (e as HTMLInputElement).value) || ga(e, 'title') || ga(e, 'placeholder')).includes(link) && e.checkVisibility(CV)) ?? null;
      }
      return qa<HTMLAnchorElement>(D, AHREF).find(e => { try { return new URL(e.href, D.baseURI).pathname.includes(link); } catch { return false; } })
        ?.closest('article,[role=article],li,[role=listitem],[role=row],tr,[role=dialog]') ?? null;
    }
    case 24: return (((ge('navigation')[0] as PerformanceNavigationTiming & { responseStatus?: number } | undefined)?.responseStatus ?? 0) / 100 | 0) === 5;
    default: return (this as HTMLInputElement[]).map(e => tr(e.labels?.[0]?.innerText || aL(e) || tr(ag(e, 'labelledby').split(/\s+/).map(id => tc((rn(e) as Document).getElementById?.(id))).join(' ')) || e.title || e.name || e.id || ''));
  }
}
