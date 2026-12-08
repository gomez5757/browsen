import { redactUrl, SECRET_KEYS } from './urls.js';
export { extractUrlSecrets } from './urls.js';

export const REDACTED = '[REDACTED]';
export const INVISIBLE_TEXT = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u0000-\u001F\u007F-\u009F]/g;
const IGNORABLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

export const SECRET_NAME_SOURCE =
  'contrase|password|passwd|clave|token|secret|tarjeta|cuenta|passport|pasaporte|routing|swift'
  + '|\\b(?:pwd|pin\\d*|cvv\\d*|cvc\\d*|t?otp|(?:credit|debit)?card(?:number|holder)?|iban|dni|nie|nif|ssn|card|bic|api[ _-]?key|authorization|cc-[\\w-]+|one-time-code)\\b';

export const SECRET_NAME = new RegExp(SECRET_NAME_SOURCE, 'i');

function nameMatcher(pattern: RegExp): (name: string) => boolean {
  return name => pattern.test(name) || (/[a-z0-9][A-Z]|[A-Z]{2}[a-z]|_/.test(name) && pattern.test(
    name.replace(/([A-Z])([A-Z][a-z])/g, '$1 $2').replace(/([a-z0-9])([A-Z])|_/g, '$1 $2'),
  ));
}

export const isSecretName = nameMatcher(SECRET_NAME);

export function secretNameSource(): string {
  return '(' + nameMatcher.toString() + ')(' + SECRET_NAME + ')';
}

export function luhnValid(digits: string): boolean {
  if (!/^\d{13,19}$/.test(digits)) return false;
  let sum = 0;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = digits.charCodeAt(i) - 48;
    if ((digits.length - 1 - i) % 2 === 1) digit *= 2;
    sum += digit > 9 ? digit - 9 : digit;
  }
  return sum % 10 === 0;
}

const COMPACT_ID = /^(?:[A-Z]{2}\d{2}[A-Z0-9]{11,30}|\d{8}[A-Z]|[XYZ]\d{7}[A-Z])$/i;
const IBAN_TEXT = /\b[A-Z]{2}\d{2}(?:[ -]?[A-Z0-9]{4}){3,7}(?:[ -]?[A-Z0-9]{1,3})?\b/gi;
const ID_TEXT = /\b(?:\d{8}|\d{2}\.\d{3}\.\d{3}|[XYZ][ -]?\d{7})[ -]?[A-Z]\b/gi;
const CARD_GROUPS = /\b\d{4}(?:[ -]\d{4}){3}\b/g;
const CARD_RUN = /(?<!\w)\d(?:[ -]?\d){12,18}(?!\w)/g;
const SECRET_PAIR = '\\b(?:' + SECRET_KEYS.source + ')["\']?\\s*[:=]\\s*';
const SECRET_ASSIGNMENT = new RegExp(
  '(' + SECRET_PAIR + ')' + /(?:(?<quote>["'`])(?:\\.|(?!\k<quote>)[^\\])*\k<quote>?|(?:(?:Bearer|Basic)\s+)?(?:\[REDACTED\]|[^\s"'`,;}&\]<>])+)/.source, 'gi',
);

function screenshotMatcher(luhn: typeof luhnValid, compactId: RegExp, cardRun: RegExp, pattern: RegExp, ignorable: RegExp) {
  return (raw: string): boolean => {
    const value = raw.replace(ignorable, '').trim();
    return pattern.test(value) || compactId.test(value.replace(/[\s-]/g, ''))
      || (value.match(cardRun) ?? []).some(card => luhn(card.replace(/[ -]/g, '')));
  };
}

export function screenshotValueSource(): string {
  const credentials = /[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}|\beyJ[\w-]*\.[\w-]*\.[\w-]*|\b(?:Bearer|Basic)\s+\S+/;
  const pattern = new RegExp([credentials.source, SECRET_PAIR + '\\S', IBAN_TEXT.source, ID_TEXT.source, CARD_GROUPS.source].join('|'), 'i');
  return '(' + screenshotMatcher.toString() + ')('
    + [luhnValid.toString(), COMPACT_ID, CARD_RUN, pattern, IGNORABLE].join(',') + ')';
}

export function isSensitiveValue(raw: string, { bullets = true }: { bullets?: boolean } = {}): boolean {
  const value = raw.replace(INVISIBLE_TEXT, '').trim();
  if (!value) return false;
  if (bullets && /^[•*●]+$/.test(value)) return true;
  if (/[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}/.test(value) || /\beyJ[\w-]+\.[\w-]+\.[\w-]*/.test(value)) return true;
  if (/^\d{4}(?:[ -]\d{4}){3}$/.test(value)) return true;
  const compact = value.replace(/[\s-]/g, '');
  return COMPACT_ID.test(compact) || luhnValid(compact);
}

export function redactSensitiveText(
  value: string,
  { preserveNewlines = false }: { preserveNewlines?: boolean } = {},
): string {
  if (!/[@:=.]|\d[ -]?\d|[a-z]{2}\d|eyJ|bearer|basic|[^\S ]|[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/iu.test(value)) return value;
  let clean = value.replace(IGNORABLE, '');
  if (preserveNewlines) clean = clean.replace(/\r\n?/g, '\n');
  return clean
    .replace(/[\p{Cc}\p{Z}]/gu, char => preserveNewlines && char === '\n' ? char : /\s/.test(char) ? ' ' : '')
    .replace(/\b(?:[a-z][a-z\d+.-]*:\/\/|data:|blob:|file:|mailto:|javascript:|about:)[^\s<>"'`]+/gi, redactUrl)
    .replace(
      SECRET_ASSIGNMENT,
      `$1${REDACTED}`,
    )
    .replace(/\b(?:Bearer|Basic)\s+[^\s"'`,;}&\]()<>]+/gi, REDACTED)
    .replace(/\beyJ[\w-]*\.[\w-]*(?:\.[\w-]*){1,3}/g, REDACTED)
    .replace(/[\p{L}\p{N}\p{M}.!#$%&'*+/=?^_`{|}~-]{1,64}@(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,}/gu, REDACTED)
    .replace(IBAN_TEXT, REDACTED)
    .replace(ID_TEXT, REDACTED)
    .replace(CARD_RUN, card => {
      const digits = card.replace(/[ -]/g, '');
      return luhnValid(digits) ? REDACTED : card.replace(CARD_GROUPS, REDACTED);
    });
}
