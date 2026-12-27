import { SECRET_NAME_SOURCE, TOKEN_SOURCE } from '@browsen/core-protocol/secret-names';
import { redactUrl, SECRET_KEYS } from './urls.js';
export { SECRET_NAME_SOURCE };
export { extractUrlSecrets } from './urls.js';

export const REDACTED = '[REDACTED]';
export const INVISIBLE_TEXT = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u0000-\u001F\u007F-\u009F]/g;
const IGNORABLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const NON_PLAIN_CHAR = /[^\x20-\x7e\xa1-\xac\xae-\u02ff]/;
const CTRL_OR_SPACE = /[\x00-\x1f\x7f-\x9f\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]/g;

export const SECRET_NAME = new RegExp(SECRET_NAME_SOURCE, 'i');

function nameMatcher(pattern: RegExp): (name: string) => boolean {
  return name => pattern.test(name) || (/[a-z0-9][A-Z]|[A-Z]{2}[a-z]|_/.test(name) && pattern.test(
    name.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])|_/g, '$1 $2'),
  ));
}

const rawIsSecretName = nameMatcher(SECRET_NAME);
const secretNameCache = new Map<string, boolean>();
export function isSecretName(name: string): boolean {
  const hit = secretNameCache.get(name);
  if (hit !== undefined) return hit;
  const result = rawIsSecretName(name);
  if (secretNameCache.size >= 512) secretNameCache.clear();
  secretNameCache.set(name, result);
  return result;
}

export function secretNameSource(): string {
  return '(' + nameMatcher.toString() + ')(' + SECRET_NAME + ')';
}

export function luhnValid(s: string, sep = false): boolean {
  let sum = 0, n = 0;
  for (let i = s.length - 1; i >= 0; i--) {
    const c = s.charCodeAt(i);
    if (sep && (c === 32 || c === 45)) continue;
    const d = c - 48;
    if (d < 0 || d > 9) return false;
    const v = (n++ & 1) ? d * 2 : d;
    sum += v > 9 ? v - 9 : v;
  }
  return n >= 13 && n <= 19 && sum % 10 === 0;
}

const COMPACT_ID = /^(?:[A-Z]{2}\d{2}[A-Z0-9]{11,30}|\d{8}[A-Z]|[XYZ]\d{7}[A-Z])$/i;
// File names join words with "_", which is no part of a number: "DNI_12345678Z.pdf".
// The words after an account are not part of it: "ES91... pass Tr0mb0n!" lost its label and showed the password.
const IBAN_SRC = '(?<![A-Za-z\\d])(?:[Ee][Ss]\\d\\d(?:[ -]?\\d{4}){5}|[A-Za-z]{2}\\d\\d[ -]?(?:[A-Za-z\\d]{11,30}|(?:[A-Za-z\\d]{4}[ -]){2}(?:[A-Z\\d]{4}[ -]?){0,5}[A-Z\\d]{0,3}))(?![A-Za-z\\d])';
// A DNI ends at its letter: "20251218-d" in a news slug ("20251218-día-...", France 24) is a date and a word.
const ID_SRC = '(?<![A-Za-z\\d])(?:\\d{8}|\\d{2}\\.\\d{3}\\.\\d{3}|[XYZxyz][ -]?\\d{7})[ -]?[A-Za-z](?![A-Za-z\\d%\\xC0-\\u024F])';
/**
 * Tells an account or an identity number from what only looks like one: a stretch of a UUID or a hash, "EU27 pide mano
 * dura", "12.345.678 y gastos". Its digits or its check code say it, not what stands around it.
 */
function realId(v: string): boolean {
  if (!/^[a-z]{2}/i.test(v)) {
    const n = v.toLowerCase().replace(/[ .-]/g, '');
    return !/ .$/.test(v) || 'trwagmyfpdxbnjzsqvhlcke'[+n.slice(0, -1).replace(/^[xyz]/, c => '' + 'xyz'.indexOf(c)) % 23] === n.at(-1);
  }
  if (/^..\d\d(?:[ -]?[a-z]{4})?(?:[ -]?\d{4}){3}/i.test(v)) return true;
  // The words after an account may have come along.
  for (let s = v; s.length > 14; s = s.slice(0, Math.max(0, s.lastIndexOf(' ')))) {
    const n = s.replace(/[ -]/g, '');
    let r = 0;
    for (const c of n.slice(4) + n.slice(0, 4)) { const d = parseInt(c, 36); r = (r * (d > 9 ? 100 : 10) + d) % 97; }
    if (r === 1) return true;
  }
  return false;
}
const CARD_GROUPS = /\b(?!20..[ -]20|19..[ -]19)\d{4}(?:[ -]\d{4}){3}\b/g;
// A card first, or its expiry date would count as more digits of it.
const CARD_RUN = /(?<![A-Za-z\d])(?:[3-6]\d{14,15}|3\d{3}[ -]\d{6}[ -]\d{5})(?![A-Za-z\d])|\b\d(?:[ -]?\d){12,18}\b/g;
const SECRET_PAIR = '\\b(?:' + SECRET_KEYS.source + ')["\']?\\s*[:=]\\s*(?!\\s|m[ií]nimo|\\d\\d? )';
const SECRET_ASSIGNMENT = new RegExp(
  '(' + SECRET_PAIR + ')' + /(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?|(?:(?:Bearer|Basic)\s+)?(?:\[REDACTED\]|[^\s"'`,;}&\]<>])+)/.source, 'gi',
);
const URL_RE = /\b(?:[a-z][a-z\d+.-]*:\/\/|data:|blob:|file:|mailto:|javascript:|about:)[^\s<>"'`]+/gi;
const AUTH_RE = /\b(?:[Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])(?:[ \t]+|(?:%(?:25){0,3}20|\+)+)[^\s"'`,;}&\]()<>]+/;
const ENCODED_AUTH_SPAN_RE = /[^\s"'`,;}&\]()<>]*%[0-9a-f]{2}[^\s"'`,;}&\]()<>]*/gi;
const UNIX_MS_RE = /^1[5-9]\d{11}$/;
const DIRECT = `\\beyJ[\\w-]*\\.[\\w-]*(?:\\.[\\w-]*){1,3}|${TOKEN_SOURCE}`;
// Without "/", "?", "=" and "&", or it would eat the address it stands in.
const EMAIL_RE = /(?<![\p{L}\p{N}\p{M}.!#$%'*+^_`{|}~-])[\p{L}\p{N}\p{M}.!#$%'*+^_`{|}~-]{1,64}@(?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]+/gu;
const valueRe = (email: string, flags: string) => new RegExp(`(${AUTH_RE.source})|${DIRECT}${email}|(${CARD_RUN.source})|(${IBAN_SRC}|${ID_SRC})`, flags);
const VALUE_RE = valueRe('|' + EMAIL_RE.source, 'gu'), VALUE_NO_EMAIL_RE = valueRe('', 'g');
// Every redactor needs one of these markers, including characters normalised before redaction.
const SENSITIVE_HINT = /[@:=_]|[^\x20-\x7e\xa1-\xac\xae-\u02ff]|\b(?:eyJ|sk-|xox|A[KSI]|(?:[Bb][Aa][Ss][Ii][Cc]|[Bb][Ee][Aa][Rr][Ee][Rr])[ \t+]|[A-Za-z]{2}\d{2})|%[0-9a-fA-F]{2}|\d{2}\.\d{3}|\d(?:[ -]?\d){6}/;

function decodePercentPasses(value: string, maxPasses = 4): string {
  let current = value;
  for (let pass = 0; pass < maxPasses && current.includes('%'); pass++) {
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      next = current.replace(/(?:%[0-9a-f]{2})+/gi, chunk => {
        try { return decodeURIComponent(chunk); } catch { return chunk; }
      });
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

export const opaqueVisual = /^(canvas|video|iframe|frame)$/i;

/** The matcher itself is a page script: it only runs in the page. */
export function screenshotValueSource(matcher: string): string {
  const credentials = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}|\beyJ[\w-]*\.[\w-]*\.[\w-]*|\b(?:Bearer|Basic)\s+\S+/;
  const pattern = new RegExp([credentials.source, TOKEN_SOURCE, SECRET_PAIR + '\\S', CARD_GROUPS.source].join('|'), 'i');
  return '(' + matcher + ')('
    + [luhnValid.toString(), realId.toString(), COMPACT_ID, CARD_RUN, new RegExp(IBAN_SRC + '|' + ID_SRC, 'g'), pattern, IGNORABLE].join(',') + ')';
}

export function isSensitiveValue(raw: string, { bullets = true }: { bullets?: boolean } = {}): boolean {
  const value = (NON_PLAIN_CHAR.test(raw) ? raw.replace(INVISIBLE_TEXT, '') : raw).trim();
  if (!value) return false;
  if ((bullets && /^[•*●]+$/.test(value))
      || (value.includes('@') && /[^\s@<>]+@[^\s@<>]+\.[^\d\s@<>][^\s@<>]+/.test(value))
      || (value.includes('eyJ') && /\beyJ[\w-]+\.[\w-]+\.[\w-]*/.test(value))) return true;
  if (value.length < 9) return false;
  if (!value.replace(CARD_GROUPS, '')) return true;
  const compact = value.replace(/[\s-]/g, '');
  return (COMPACT_ID.test(compact) && realId(value)) || luhnValid(compact);
}

export function mayBeSensitive(s: string, from = 0, to = s.length): boolean {
  return SENSITIVE_HINT.test(from === 0 && to === s.length ? s : s.slice(from, to));
}

const PURE_URL = /^https?:\/\/[^\s<>"'`]+$/i;
export function redactSensitiveText(
  value: string,
  { preserveNewlines = false }: { preserveNewlines?: boolean } = {},
): string {
  if (!mayBeSensitive(value)) return value;
  let clean = value;
  if (NON_PLAIN_CHAR.test(clean)) {
    clean = clean.replace(IGNORABLE, '');
    if (preserveNewlines) clean = clean.replace(/\r\n?/g, '\n');
    clean = clean.replace(CTRL_OR_SPACE, char => preserveNewlines && char === '\n' ? char : /\s/.test(char) ? ' ' : '');
  }
  const hasColon = clean.includes(':'), hasSpace = clean.includes(' ');
  let skipAssign = false;
  if (hasColon) {
    if (!hasSpace && PURE_URL.test(clean)) {
      clean = redactUrl(clean, REDACTED);
      const eq = clean.indexOf('='), qi = clean.indexOf('?');
      skipAssign = eq < 0 || (qi >= 0 && eq > qi);
    } else clean = clean.replace(URL_RE, u => redactUrl(u));
  }
  if (!skipAssign && (hasColon || clean.includes('='))) clean = clean.replace(SECRET_ASSIGNMENT, `$1${REDACTED}`);
  const redacted = clean.replace(clean.includes('@') ? VALUE_RE : VALUE_NO_EMAIL_RE, (_value, auth?: string, card?: string, id?: string) => auth
    ? /^[Bb]asic\s+[A-Z]?[a-z]+$/.test(decodePercentPasses(auth).replaceAll('+', ' ')) ? auth : REDACTED
    : card ? !UNIX_MS_RE.test(card) && luhnValid(card, true) ? REDACTED : card.replace(CARD_GROUPS, REDACTED)
      // What only looked like an account may hold something else further on.
      : id && !realId(id) ? id.slice(0, 4) + redactSensitiveText(id.slice(4)) : REDACTED);
  if (!redacted.includes('%')) return redacted;
  return redacted.replace(ENCODED_AUTH_SPAN_RE, span => {
    if (span.length > 4096) return span;
    const decoded = decodePercentPasses(span).replaceAll('+', ' ');
    return decoded !== span && /\b(?:[Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])[ \t]+\S+/.test(decoded) &&
      !/\b[Bb]asic[ \t]+[A-Z]?[a-z]+$/.test(decoded) ? REDACTED : span;
  });
}
