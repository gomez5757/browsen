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
const IBAN_SRC = '\\b[A-Za-z]{2}\\d{2}(?:[ -]?[A-Za-z0-9]{4}){3,7}(?:[ -]?[A-Za-z0-9]{1,3})?\\b';
// A DNI ends at its letter: "20251218-d" in a news slug ("20251218-día-...", France 24) is a date and a word.
const ID_SRC = '\\b(?:\\d{8}|\\d{2}\\.\\d{3}\\.\\d{3}|[XYZxyz][ -]?\\d{7})[ -]?[A-Za-z](?![\\w%\\xC0-\\u024F])';
const CARD_GROUPS = /\b\d{4}(?:[ -]\d{4}){3}\b/g;
const CARD_RUN = /\b\d(?:[ -]?\d){12,18}\b/g;
const SECRET_PAIR = '\\b(?:' + SECRET_KEYS.source + ')["\']?\\s*[:=]\\s*';
const SECRET_ASSIGNMENT = new RegExp(
  '(' + SECRET_PAIR + ')' + /(?:"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|`(?:\\.|[^`\\])*`?|(?:(?:Bearer|Basic)\s+)?(?:\[REDACTED\]|[^\s"'`,;}&\]<>])+)/.source, 'gi',
);
const URL_RE = /\b(?:[a-z][a-z\d+.-]*:\/\/|data:|blob:|file:|mailto:|javascript:|about:)[^\s<>"'`]+/gi;
const AUTH_RE = /\b(?:[Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])\s+[^\s"'`,;}&\]()<>]+/;
const DIRECT_SECRET_RE = new RegExp(`\\beyJ[\\w-]*\\.[\\w-]*(?:\\.[\\w-]*){1,3}|${TOKEN_SOURCE}|${IBAN_SRC}|${ID_SRC}`, 'g');
const EMAIL_RE = /(?<![\p{L}\p{N}\p{M}.!#$%&'*+/=?^_`{|}~-])[\p{L}\p{N}\p{M}.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[\p{L}\p{N}-]+\.)+\p{L}[\p{L}\p{N}-]+/gu;
const VALUE_RE = new RegExp('(' + AUTH_RE.source + ')|' + DIRECT_SECRET_RE.source + '|' + EMAIL_RE.source + '|(' + CARD_RUN.source + ')', 'gu');
const VALUE_NO_EMAIL_RE = new RegExp('(' + AUTH_RE.source + ')|' + DIRECT_SECRET_RE.source + '|(' + CARD_RUN.source + ')', 'g');
// Every redactor needs one of these markers, including characters normalised before redaction.
const SENSITIVE_HINT = /[@:=_]|[^\x20-\x7e\xa1-\xac\xae-\u02ff]|\b(?:eyJ|sk-|xox|A[KSI]|[Bb][Aa][Ss][Ii][Cc] |[Bb][Ee][Aa][Rr][Ee][Rr] |[A-Za-z]{2}\d{2})|\d{2}\.\d{3}|\d(?:[ -]?\d){6}/;

function screenshotMatcher(luhn: typeof luhnValid, compactId: RegExp, cardRun: RegExp, pattern: RegExp, ignorable: RegExp) {
  return (raw: string): boolean => {
    const value = raw.replace(ignorable, '').trim();
    return pattern.test(value) || compactId.test(value.replace(/[\s-]/g, ''))
      || (value.match(cardRun) ?? []).some(card => luhn(card.replace(/[ -]/g, '')));
  };
}

export function screenshotValueSource(): string {
  const credentials = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}|\beyJ[\w-]*\.[\w-]*\.[\w-]*|\b(?:Bearer|Basic)\s+\S+/;
  const pattern = new RegExp([credentials.source, TOKEN_SOURCE, SECRET_PAIR + '\\S', IBAN_SRC, ID_SRC, CARD_GROUPS.source].join('|'), 'i');
  return '(' + screenshotMatcher.toString() + ')('
    + [luhnValid.toString(), COMPACT_ID, CARD_RUN, pattern, IGNORABLE].join(',') + ')';
}

export function isSensitiveValue(raw: string, { bullets = true }: { bullets?: boolean } = {}): boolean {
  const value = (NON_PLAIN_CHAR.test(raw) ? raw.replace(INVISIBLE_TEXT, '') : raw).trim();
  if (!value) return false;
  if ((bullets && /^[•*●]+$/.test(value))
      || (value.includes('@') && /[^\s@<>]+@[^\s@<>]+\.[^\d\s@<>][^\s@<>]+/.test(value))
      || (value.includes('eyJ') && /\beyJ[\w-]+\.[\w-]+\.[\w-]*/.test(value))) return true;
  if (value.length < 9) return false;
  if (/^\d{4}(?:[ -]\d{4}){3}$/.test(value)) return true;
  const compact = value.replace(/[\s-]/g, '');
  return COMPACT_ID.test(compact) || luhnValid(compact);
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
  return clean.replace(clean.includes('@') ? VALUE_RE : VALUE_NO_EMAIL_RE, (_value, auth: string | undefined, card: string | undefined) => auth
    ? /^[Bb]asic\s+[A-Z]?[a-z]+$/.test(auth) ? auth : REDACTED
    : card ? luhnValid(card, true) ? REDACTED : card.replace(CARD_GROUPS, REDACTED) : REDACTED);
}
