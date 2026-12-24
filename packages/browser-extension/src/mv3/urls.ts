import { isWeb } from './protocol.js';
export const SECRET_KEYS = /token|secret|passw(?:or)?d|authorization|(?:j|asp)?session[_-]?id|phpsessid|(?:api|access|refresh|id|auth|private|client)[_-]?(?:key|token|secret|code)|pwd|contrase[ñn]a|credential|totp/;
const SENSITIVE_PARAM = new RegExp('(?:^|[._-])(?:' + SECRET_KEYS.source
  + '|code|session|sid|auth|key|sig|signature|pass|jwt|bearer|ticket|otp|nonce|state|assertion|saml[._-]?response)(?=$|[._-])', 'i');
const JWT = /^eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]*$/;
const SECRET_PATH = /^(?:reset|verify|invite|token|auth|magic|oauth|callback|session|secret|key)$/i;
const LEGACY_PATH = /^(?:confirm|activate|unsubscribe|share|download)$/i;
const PUBLIC_PATH = /^(?:commit|commits|tree|blob|pull|issues)$/i;
const REDIRECT = /^(?:return_?url|redirect(?:_?uri|_?url)?|next|continue|url|target|goto)$/i;
const SIMPLE = /^https?:\/\/[a-z0-9.-]+(?::\d+)?\/[^\\?#\s;@%]*$/;
const RED = 'REDACTED';

const dec = (v: string) => { if (!v.includes('%')) return v; try { return decodeURIComponent(v); } catch { return v; } };
const decQ = (v: string) => dec(v.includes('+') ? v.replace(/\+/g, ' ') : v), encU = encodeURIComponent;
const paramCache = new Map<string, boolean>();
function isSensParam(k: string): boolean {
  const hit = paramCache.get(k);
  if (hit !== undefined) return hit;
  const r = SENSITIVE_PARAM.test(k) || (/[A-Z]/.test(k) && SENSITIVE_PARAM.test(k.replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2')));
  if (paramCache.size >= 512) paramCache.clear();
  paramCache.set(k, r);
  return r;
}
const sens = (k: string, v: string) => isSensParam(k) || (v.length >= 20 && v.charCodeAt(0) === 101 && JWT.test(v));

function secretPath(v: string, prev: string): boolean {
  const n = v.length;
  if (!n) return false;
  if (n >= 20 && v.charCodeAt(0) === 101 && JWT.test(v)) return true;
  if (prev.length >= 3 && prev.length <= 11 && SECRET_PATH.test(prev) && /^[a-z\d_.~+=/-]+$/i.test(v)) return true;
  if (n < 16 || (PUBLIC_PATH.test(prev) && /^[a-f\d]{7,64}$/i.test(v)) || !/^[a-z\d_-]{16,}$/i.test(v)) return false;
  if (LEGACY_PATH.test(prev) && !/^[a-z]+(?:-[a-z]+){2,}$/.test(v)) return true;
  if (n < 32 || /[a-z]{3}-[a-z]{2,}-[a-z]{2}/i.test(v)) return false;
  const counts = new Map<string, number>();
  for (const c of v) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) { const p = c / n; h -= p * Math.log2(p); }
  return (/^[\da-f]+$/i.test(v) && h >= 3.2) || (/[a-z]/i.test(v) && (/[A-Z]/.test(v) || /\d/.test(v)) && h >= 4);
}

export function extractUrlSecrets(raw: string): string[] {
  const u = URL.parse(raw);
  if (!u) return [];
  const s = new Set([dec(u.username), dec(u.password)]), segs = u.pathname.split('/').map(dec);
  segs.forEach((v, i) => { if (secretPath(v, segs[i - 1] ?? '')) s.add(v); });
  let hash = u.hash.slice(1);
  if (!hash.includes('=') && /%3d/i.test(hash)) hash = dec(hash);
  if (JWT.test(hash)) s.add(hash);
  for (const q of [u.search, hash.slice(hash.indexOf('?') + 1)]) {
    for (const [k, v] of new URLSearchParams(q)) if (sens(k, v)) s.add(v);
  }
  return [...s].filter(v => v.length >= 4).sort((a, b) => b.length - a.length);
}

function redactQuery(query: string, depth: number, red: string): string {
  const n = query.length;
  let out = '', from = 0, i = 0;
  while (i < n) {
    let amp = query.indexOf('&', i);
    if (amp < 0) amp = n;
    if (amp > i) {
      const eq = query.indexOf('=', i), hasEq = eq >= 0 && eq < amp;
      const rk = query.slice(i, hasEq ? eq : amp), rv = hasEq ? query.slice(eq + 1, amp) : '';
      const k = decQ(rk), v = decQ(rv);
      const safe = sens(k, v) ? red : depth < 3 ? redactNested(k, v, depth + 1, red) : REDIRECT.test(k) || /[?=#]/.test(v) ? red : v;
      if (safe !== v) { out += query.slice(from, i) + rk + '=' + (safe === red ? red : encU(safe)); from = amp; }
    }
    i = amp + 1;
  }
  return from ? out + query.slice(from) : query;
}

const redactFrag = (f: string) => /=|%3d/i.test(f) || /eyJ[\w-]*\.[\w-]*/.test(f) || f.length > 60 ? '' : f;

function redactNested(key: string, val: string, depth: number, red: string): string {
  if (!/[#?=%:]|eyJ/.test(val)) return val;
  let d = val;
  for (let l = 0; l <= 2; l++) {
    const head = d.split('#', 1)[0]!, hash = d.slice(head.length), frag = redactFrag(hash), qi = head.indexOf('?'), q = head.slice(qi + 1);
    const abs = isWeb(d) && redactAbs(d, depth, red);
    let safe: string;
    if (JWT.test(d)) safe = red;
    else if (abs) safe = abs;
    else if (q.includes('=') && (qi >= 0 || REDIRECT.test(key))) safe = head.slice(0, qi + 1) + redactQuery(q, depth, red) + frag;
    else if (frag !== hash) safe = head;
    else { if (!d.includes('%')) break; try { d = decodeURIComponent(d); } catch { break; } continue; }
    if (safe === d) break;
    for (let i = 0; i < l; i++) safe = encU(safe);
    return safe;
  }
  return val;
}

export const redactUrl = (raw: string, red = RED) => redactAbs(raw, 0, red);

function redactPath(path: string, decode: boolean, red: string): string {
  const n = path.length;
  let out = '', from = 0, prev = '', i = path.charCodeAt(0) === 47 ? 1 : 0;
  while (i <= n) {
    let ns = path.indexOf('/', i);
    if (ns < 0) ns = n;
    const raw = path.slice(i, ns), seg = decode ? dec(raw) : raw;
    if (seg && secretPath(seg, prev)) { out += path.slice(from, i) + red; from = ns; }
    prev = seg;
    i = ns + 1;
  }
  return from ? out + path.slice(from) : path;
}

function redactAbs(raw: string, depth: number, red: string): string {
  const qi = raw.indexOf('?'), hi = raw.indexOf('#'), hasQ = qi >= 0 && (hi < 0 || qi < hi);
  const baseEnd = hasQ ? qi : hi >= 0 ? hi : raw.length, base = raw.slice(0, baseEnd);
  if (SIMPLE.test(base) && !base.includes('/.') && !base.includes(':80/') && !base.includes(':443/')) {
    const sl = base.indexOf('/', base.indexOf('//') + 2), p = base.slice(sl), sp = redactPath(p, false, red);
    const rq = hasQ ? raw.slice(qi + 1, hi >= 0 ? hi : raw.length) : '', sq = rq ? redactQuery(rq, depth, red) : '';
    const rh = hi >= 0 ? raw.slice(hi) : '', sh = rh ? redactFrag(rh) : '';
    if (sp === p && sq === rq && sh === rh) return raw;
    return (sp === p ? base : base.slice(0, sl) + sp) + (hasQ && sq ? '?' + sq : '') + sh;
  }
  const u = URL.parse(raw);
  if (!u) return '';
  if (u.protocol === 'data:') return 'data:';
  if (u.protocol === 'blob:') {
    const auth = /^https?:\/\/[^/?#\\]+/i.exec(u.pathname)?.[0];
    return !auth || u.origin === 'null' ? 'blob:' : 'blob:' + auth.replace(/^(https?:\/\/).*@/i, '$1');
  }
  const orig = depth ? u.href : '';
  if (u.username || u.password) u.username = u.password = '';
  const pn = u.pathname.includes(';') ? u.pathname.replace(/;(?:jsessionid|sid|sessionid)(?:=[^/;]*)?(?=[/;]|$)/gi, '') : u.pathname;
  const sp = redactPath(pn, true, red);
  if (sp !== u.pathname) u.pathname = sp;
  if (u.search) { const p = u.search.slice(1), n = redactQuery(p, depth, red); if (n !== p) u.search = n; }
  if (u.hash) { const n = redactFrag(u.hash); if (n !== u.hash) u.hash = n; }
  return depth && u.href === orig ? raw : u.href;
}
