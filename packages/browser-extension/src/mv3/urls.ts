import { isWeb } from './protocol.js';
export const SECRET_KEYS = /token|secret|passw(?:or)?d|authorization|(?:j|asp)?session[_-]?id|phpsessid|(?:api|access|refresh|id|auth|private|client)[_-]?(?:key|token|secret|code)|pwd|contrase[ñn]a|credential|totp/;
const SENSITIVE_PARAM = new RegExp('(?:^|[._-])(?:' + SECRET_KEYS.source
  + '|code|session|sid|auth|key|sig|signature|pass|jwt|bearer|ticket|otp|nonce|state|assertion|saml[._-]?response)(?=$|[._-])', 'i');
const JWT = /^eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]*$/;
const SECRET_PATH = /^(?:reset|verify|invite|token|auth|magic|oauth|callback|session|secret|key)$/i;
const LEGACY_PATH = /^(?:confirm|activate|unsubscribe|share|download)$/i;
const PUBLIC_PATH = /^(?:commit|commits|tree|blob|pull|issues)$/i;
const REDIRECT = /^(?:return_?url|redirect(?:_?uri|_?url)?|next|continue|url|target|goto)$/i;

const dec = (v: string) => { if (!v.includes('%')) return v; try { return decodeURIComponent(v); } catch { return v; } };
const decQ = (v: string) => dec(v.replace(/\+/g, ' ')), encU = encodeURIComponent;
const isSensParam = (k: string) => SENSITIVE_PARAM.test(k) || SENSITIVE_PARAM.test(k.replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
const sens = (k: string, v: string) => isSensParam(k) || JWT.test(v);

function secretPath(v: string, prev: string): boolean {
  const n = v.length;
  if (JWT.test(v)) return true;
  if (SECRET_PATH.test(prev) && /^[a-z\d_.~+=/-]+$/i.test(v)) return true;
  if (n < 16 || (PUBLIC_PATH.test(prev) && /^[a-f\d]{7,64}$/i.test(v)) || !/^[a-z\d_-]{16,}$/i.test(v)) return false;
  if (LEGACY_PATH.test(prev) && !/^[a-z]+(?:-[a-z]+){2,}$/.test(v)) return true;
  if (n < 32 || /[a-z]{3}-[a-z]{2,}-[a-z]{2}/i.test(v)) return false;
  const counts: Record<string, number> = {};
  for (const c of v) counts[c] = (counts[c] ?? 0) + 1;
  let h = 0;
  for (const k in counts) { const p = counts[k]! / n; h -= p * Math.log2(p); }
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
  return query.replace(/[^&]+/g, m => {
    const eq = m.indexOf('='), rk = eq < 0 ? m : m.slice(0, eq), rv = eq < 0 ? '' : m.slice(eq + 1);
    const k = decQ(rk), v = decQ(rv);
    const safe = sens(k, v) ? red : depth < 3 ? redactNested(k, v, depth + 1, red) : REDIRECT.test(k) || /[?=#]/.test(v) ? red : v;
    return safe === v ? m : `${rk}=${safe === red ? red : encU(safe)}`;
  });
}

const redactFrag = (f: string) => /=|%3d/i.test(f) || /eyJ[\w-]*\.[\w-]*/.test(f) || f.length > 60 ? '' : f;

function redactNested(key: string, val: string, depth: number, red: string): string {
  if (!/[#?=%:]|eyJ/.test(val)) return val;
  let d = val;
  for (let l = 0; l <= 10; l++) {
    const head = d.split('#', 1)[0]!, hash = d.slice(head.length), frag = redactFrag(hash), qi = head.indexOf('?'), q = head.slice(qi + 1);
    const abs = isWeb(d) && redactAbs(d, depth, red);
    let safe: string;
    if (JWT.test(d)) safe = red;
    else if (abs) safe = abs;
    else if (q.includes('=') && (qi >= 0 || REDIRECT.test(key))) safe = head.slice(0, qi + 1) + redactQuery(q, depth, red) + frag;
    else if (frag !== hash) safe = head;
    else {
      if (l === 10 && d.includes('%')) return /%25|%(?:3[ad]|2[f36])/i.test(d) ? red : val;
      const next = dec(d);
      if (next === d) break;
      d = next;
      continue;
    }
    if (safe === d) break;
    for (let i = 0; i < l; i++) safe = encU(safe);
    return safe;
  }
  return val;
}

export const redactUrl = (raw: string, red = 'REDACTED') => redactAbs(raw, 0, red);

function redactPath(path: string, red: string): string {
  let prev = '';
  return path.split('/').map(raw => {
    const seg = dec(raw), p = prev;
    prev = seg;
    return secretPath(seg, p) ? red : raw;
  }).join('/');
}

function redactAbs(raw: string, depth: number, red: string): string {
  const u = URL.parse(raw);
  if (!u) return '';
  if (u.protocol === 'data:') return 'data:';
  if (u.protocol === 'blob:') {
    const auth = /^https?:\/\/[^/?#\\]+/i.exec(u.pathname)?.[0];
    return !auth || u.origin === 'null' ? 'blob:' : 'blob:' + auth.replace(/^(https?:\/\/).*@/i, '$1');
  }
  const orig = depth ? u.href : '';
  u.username = u.password = '';
  u.pathname = redactPath(u.pathname.replace(/;(?:jsessionid|sid|sessionid)(?:=[^/;]*)?(?=[/;]|$)/gi, ''), red);
  if (u.search) { const p = u.search.slice(1), n = redactQuery(p, depth, red); if (n !== p) u.search = n; }
  if (u.hash) u.hash = redactFrag(u.hash);
  return depth && u.href === orig ? raw : u.href;
}
