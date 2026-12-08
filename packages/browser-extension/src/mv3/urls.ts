export const SECRET_KEYS = /token|secret|passw(?:or)?d|authorization|(?:j|asp)?session[_-]?id|phpsessid|(?:api|access|refresh|id|auth|private|client)[_-]?(?:key|token|secret|code)|pwd|contrase[ñn]a|credential|totp/;
const SENSITIVE_PARAM = new RegExp('(?:^|[._-])(?:' + SECRET_KEYS.source
  + '|code|session|sid|auth|key|sig|signature|pass|jwt|bearer|ticket|otp|nonce|state|assertion|saml[._-]?response)(?=$|[._-])', 'i');
const JWT_VALUE = /^eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]*$/;
const SECRET_PATH = /^(?:reset|verify|invite|token|auth|magic|oauth|callback|session|secret|key)$/i;
const LEGACY_SECRET_PATH = /^(?:confirm|activate|unsubscribe|share|download)$/i;
const PUBLIC_ID_PATH = /^(?:commit|commits|tree|blob|pull|issues)$/i;

function decodeSegment(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function secretPath(value: string, previous: string): boolean {
  if (JWT_VALUE.test(value)) return true;
  if (SECRET_PATH.test(previous) && /^[a-z\d_.~+=/-]+$/i.test(value)) return true;
  if (PUBLIC_ID_PATH.test(previous) && /^[a-f\d]{7,64}$/i.test(value)) return false;
  if (!/^[a-z\d_-]{16,}$/i.test(value)) return false;
  if (LEGACY_SECRET_PATH.test(previous) && !/^[a-z]+(?:-[a-z]+){2,}$/.test(value)) return true;
  if (value.length < 32) return false;
  const counts = new Map<string, number>();
  for (const char of value) counts.set(char, (counts.get(char) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const frequency = count / value.length;
    entropy -= frequency * Math.log2(frequency);
  }
  return (/^[\da-f]+$/i.test(value) && entropy >= 3.2) ||
    (/[a-z]/i.test(value) && (/[A-Z]/.test(value) || /\d/.test(value)) && entropy >= 4);
}
const REDIRECT_PARAM = /^(?:return_?url|redirect(?:_?uri|_?url)?|next|continue|url|target|goto)$/i;

function parseUrl(raw: string): URL | undefined {
  try { return new URL(raw); } catch { return undefined; }
}

function sensitiveParam(key: string, value: string): boolean {
  return SENSITIVE_PARAM.test(key) || JWT_VALUE.test(value)
    || SENSITIVE_PARAM.test(key.replace(/([A-Z])([A-Z][a-z])/g, '$1_$2').replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
}

export function extractUrlSecrets(raw: string): string[] {
  const url = parseUrl(raw);
  if (!url) return [];
  const decode = (value: string) => {
    try { return decodeURIComponent(value); } catch { return value; }
  };
  const secrets = new Set([decode(url.username), decode(url.password)]);
  const segments = url.pathname.split('/').map(decodeSegment);
  segments.forEach((value, i) => { if (secretPath(value, segments[i - 1] ?? '')) secrets.add(value); });
  let hash = url.hash.slice(1);
  if (!hash.includes('=') && /%3d/i.test(hash)) hash = decode(hash);
  if (JWT_VALUE.test(hash)) secrets.add(hash);
  for (const params of [url.search, hash.slice(hash.indexOf('?') + 1)]) {
    for (const [key, value] of new URLSearchParams(params)) if (sensitiveParam(key, value)) secrets.add(value);
  }
  return [...secrets].filter(value => value.length >= 4).sort((a, b) => b.length - a.length);
}

function redactQuery(query: string, depth: number): string {
  return query.split('&').map(part => {
    if (!part) return part;
    const [key, value] = new URLSearchParams('?' + part).entries().next().value!;
    const safe = sensitiveParam(key, value) ? 'REDACTED'
      : depth < 3 ? redactNested(key, value, depth + 1)
      : REDIRECT_PARAM.test(key) || /[?=#]/.test(value) ? 'REDACTED' : value;
    return safe === value ? part : part.split('=', 1)[0] + '=' + encodeURIComponent(safe);
  }).join('&');
}

function redactNested(key: string, value: string, depth: number): string {
  let decoded = value;
  for (let layers = 0; layers <= 2; layers++) {
    let safe: string;
    const head = decoded.split('#', 1)[0]!;
    const hash = decoded.slice(head.length);
    const fragment = redactFragment(hash);
    const question = head.indexOf('?');
    const query = head.slice(question + 1);
    const absolute = /^https?:\/\//i.test(decoded) && redactAbsolute(decoded, depth);
    if (JWT_VALUE.test(decoded)) safe = 'REDACTED';
    else if (absolute) safe = absolute;
    else if (query.includes('=') && (question >= 0 || REDIRECT_PARAM.test(key))) {
      safe = head.slice(0, question + 1) + redactQuery(query, depth) + fragment;
    } else if (fragment !== hash) {
      safe = head;
    } else {
      if (!decoded.includes('%')) break;
      try { decoded = decodeURIComponent(decoded); } catch { break; }
      continue;
    }
    if (safe === decoded) break;
    for (let i = 0; i < layers; i++) safe = encodeURIComponent(safe);
    return safe;
  }
  return value;
}

/** Keeps a URL useful to the agent while hiding values that grant access (tokens, codes, session ids). */
export function redactUrl(raw: string): string {
  return redactAbsolute(raw, 0);
}

// OAuth implicit flows put access tokens in the fragment.
function redactFragment(fragment: string): string {
  return /=|%3d/i.test(fragment) || /eyJ[\w-]*\.[\w-]*/.test(fragment) || fragment.length > 60 ? '' : fragment;
}

function redactAbsolute(raw: string, depth: number): string {
  const url = parseUrl(raw);
  if (!url) return '';
  if (url.protocol === 'data:') return 'data:';
  if (url.protocol === 'blob:') {
    const authority = /^https?:\/\/[^/?#\\]+/i.exec(url.pathname)?.[0];
    if (!authority || url.origin === 'null') return 'blob:';
    return 'blob:' + authority.replace(/^(https?:\/\/).*@/i, '$1');
  }
  const original = url.href;
  url.username = url.password = '';
  url.pathname = url.pathname.replace(/;(?:jsessionid|sid|sessionid)(?:=[^/;]*)?(?=[/;]|$)/gi, '');
  const segments = url.pathname.split('/');
  url.pathname = segments.map((value, i) =>
    secretPath(decodeSegment(value), decodeSegment(segments[i - 1] ?? '')) ? 'REDACTED' : value).join('/');
  if (url.search) url.search = redactQuery(url.search.slice(1), depth);
  if (url.hash) url.hash = redactFragment(url.hash);
  return depth && url.href === original ? raw : url.href;
}
