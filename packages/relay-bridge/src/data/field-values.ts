import { SECRET_NAME_SOURCE, type ExtractFieldsSchema } from '@browsen/core-protocol';
import { z } from 'zod';
import { sanitizeOutput } from '../security/log-sanitizer.js';

type Fields = z.infer<typeof ExtractFieldsSchema>['fields'];
type FieldType = Fields[string]['type'];
type FieldError = 'MISSING' | 'INVALID_FORMAT' | 'INVALID_CHECKSUM' | 'AMBIGUOUS' | 'SENSITIVE_LABEL' | 'CROSS_ORIGIN_FRAME';
type Value = string | number | { amount: number; currency: string };
type Checked = { value: Value } | { error: 'INVALID_FORMAT' | 'INVALID_CHECKSUM' };
const invalid = { error: 'INVALID_FORMAT' } as const;
const checksum = { error: 'INVALID_CHECKSUM' } as const;
const valid = (value: Value): Checked => ({ value });
const letters = 'TRWAGMYFPDXBNJZSQVHLCKE';
const months = 'enero febrero marzo abril mayo junio julio agosto septiembre octubre noviembre diciembre'.split(' ');

function date(raw: string): Checked {
  const numeric = /^(\d{1,2})([/.-])(\d{1,2})\2(\d{2}|\d{4})$/.exec(raw);
  const written = /^(\d{1,2}) de ([a-z]+) de (\d{4})$/i.exec(raw);
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!numeric && !written && !iso) return invalid;
  const day = Number(numeric?.[1] ?? written?.[1] ?? iso?.[3]);
  const month = written ? months.indexOf(written[2]!.toLowerCase()) + 1 : Number(numeric?.[3] ?? iso?.[2]);
  const yearText = numeric?.[4] ?? written?.[3] ?? iso![1]!;
  const year = yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText);
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return invalid;
  const normalized = [String(year).padStart(4, '0'), String(month).padStart(2, '0'), String(day).padStart(2, '0')].join('-');
  const parsed = new Date(normalized);
  return parsed.getUTCDate() === day ? valid(normalized) : invalid;
}

const currencyCodes = new Set(Intl.supportedValuesOf('currency'));
function amount(text: string): Checked {
  const raw = text.replace(/\u2212/g, '-');
  const accounting = /^([€$£]|[A-Z]{3})?\s*\(\s*([^()]+?)\s*\)\s*([€$£]|[A-Z]{3})?$/i.exec(raw);
  if (accounting && accounting[1] && accounting[3]) return invalid;
  const inner = accounting ? accounting[2]! : raw;
  const match = /^([+-]?)\s*([€$£]|[A-Z]{3})?\s*([+-]?)\s*(\d(?:[\d., ]*\d)?)\s*([€$£]|[A-Z]{3})?$/i.exec(inner);
  if (!match) return invalid;
  const prefixCurrency = accounting?.[1] ?? match[2];
  const suffixCurrency = accounting?.[3] ?? match[5];
  if ((accounting?.[1] && match[2]) || (accounting?.[3] && match[5]) || (prefixCurrency && suffixCurrency)) return invalid;
  if (match[1] && match[3]) return invalid;
  const explicitSign = match[1] || match[3];
  if (accounting && explicitSign) return invalid;
  const body = match[4]!;
  const currency = (prefixCurrency ?? suffixCurrency)?.toUpperCase();
  if (currency && !/^[€$£]$/.test(currency) && !currencyCodes.has(currency)) return invalid;
  // "€1.459" with the sign first is a price per litre or a thousand and something.
  if (prefixCurrency === '€' && /^\d{1,3}\.\d{3}$/.test(body)) return invalid;
  // "$3.459" is a price per gallon in one country and thousands in another.
  if (/^(?:[$£]|USD|GBP)$/.test(currency ?? '') && /^\d{1,3}\.\d{3}$/.test(body)) return invalid;
  // "1,459 €" is one and a half in Spain, and "1,234" alone may be either.
  if (/^[1-9]\d{0,2},\d{3}$/.test(body) && (!currency || /^(?:€|EUR)$/i.test(suffixCurrency ?? ''))) return invalid;
  const last = Math.max(body.lastIndexOf('.'), body.lastIndexOf(','));
  const separator = body[last];
  // A single punctuation mark with three trailing digits conventionally groups thousands.
  const grouped = /^[1-9]\d{0,2}([., ])\d{3}(?:\1\d{3})*$/.test(body);
  const decimal = !grouped && separator !== undefined;
  const whole = decimal ? body.slice(0, last) : body;
  const fraction = decimal ? body.slice(last + 1) : '';
  if (!/^\d+$/.test(whole) && !/^[1-9]\d{0,2}([., ])\d{3}(?:\1\d{3})*$/.test(whole)) return invalid;
  if (decimal && (!/^\d+$/.test(fraction) || whole.includes(separator))) return invalid;
  const sign = accounting ? '-' : explicitSign;
  const parsed = Number(sign + whole.replace(/[., ]/g, '') + (decimal ? '.' + fraction : ''));
  if (!Number.isFinite(parsed) || Math.abs(parsed) > Number.MAX_SAFE_INTEGER) return invalid;
  const number = parsed === 0 ? 0 : parsed;
  return valid(currency ? { amount: number, currency: currency === '€' ? 'EUR' : currency === '£' ? 'GBP' : currency } : number);
}

function personalId(type: 'nif' | 'nie', raw: string): Checked {
  const value = raw.toUpperCase().replace(type === 'nif' ? /[ .-]/g : /[ -]/g, '');
  if (!(type === 'nif' ? /^\d{8}[A-Z]$/ : /^[XYZ]\d{7}[A-Z]$/).test(value)) return invalid;
  const digits = value.slice(0, -1).replace(/^[XYZ]/, first => String('XYZ'.indexOf(first)));
  return letters[Number(digits) % 23] === value.at(-1) ? valid(value) : checksum;
}

function companyId(raw: string): Checked {
  const value = raw.toUpperCase().replace(/[ -]/g, '');
  if (!/^[ABCDEFGHJNPQRSUVW]\d{7}[0-9A-J]$/.test(value)) return invalid;
  const sum = Array.from(value.slice(1, -1), Number).reduce((total, digit, index) => {
    const weighted = index % 2 === 0 ? digit * 2 : digit;
    return total + (weighted > 9 ? weighted - 9 : weighted);
  }, 0);
  const control = (10 - sum % 10) % 10;
  const prefix = value[0]!;
  const digitMatch = !'NPQRSW'.includes(prefix) && value.at(-1) === String(control);
  const letterMatch = !'ABEH'.includes(prefix) && value.at(-1) === 'JABCDEFGHI'[control];
  return digitMatch || letterMatch ? valid(value) : checksum;
}

function iban(raw: string): Checked {
  const value = raw.toUpperCase().replace(/[ -]/g, '');
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{11,30}$/.test(value) || (value.startsWith('ES') && !/^ES\d{22}$/.test(value))) return invalid;
  const digits = (value.slice(4) + value.slice(0, 4)).replace(/[A-Z]/g, letter => String(letter.charCodeAt(0) - 55));
  const remainder = Array.from(digits, Number).reduce((rest, digit) => (10 * rest + digit) % 97, 0);
  const checkDigits = Number(value.slice(2, 4));
  return remainder === 1 && checkDigits >= 2 && checkDigits <= 98 ? valid(value) : checksum;
}

export function checkField(type: FieldType, input: string): Checked {
  const raw = input.replace(/\s+/g, ' ').trim();
  switch (type) {
    case 'text': return valid(raw);
    case 'date': return date(raw);
    case 'amount': return amount(raw);
    case 'integer': {
      // "1.000" and "1 000" are a thousand.
      const whole = /^[+-]?\d{1,3}(?:([. ])\d{3})(?:\1\d{3})*$/.test(raw) ? raw.replace(/[. ]/g, '') : raw;
      return /^[+-]?\d+$/.test(whole) && Number.isSafeInteger(Number(whole)) ? valid(Number(whole)) : invalid;
    }
    case 'nif':
    case 'nie': return personalId(type, raw);
    case 'cif': return companyId(raw);
    case 'iban': return iban(raw);
    case 'email': {
      const email = /^([\w!#$%&'*+/=?^`{|}~-]+(?:\.[\w!#$%&'*+/=?^`{|}~-]+)*)@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/i.exec(raw);
      return email && email[1]!.length <= 64 && raw.length <= 254 ? valid(email[1] + '@' + email[2]!.toLowerCase()) : invalid;
    }
    case 'phone': {
      const national = raw.replace(/[ .-]/g, '').replace(/^(?:\+34|0034)/, '');
      return /^[6-9]\d{8}$/.test(national) ? valid('+34' + national) : invalid;
    }
    case 'postal_code': return /^\d{5}$/.test(raw) ? valid(raw) : invalid;
  }
}

export const fieldCandidates = z.array(z.union([z.string().max(1000), z.null(), z.literal(false), z.literal(0), z.literal(1)])).max(30);

const secretName = new RegExp(SECRET_NAME_SOURCE, 'i');
/** The page never returns values under these labels (as in page-fields.ts); document ID words are allowed. */
function withheldLabel(label: string | undefined): boolean {
  return label !== undefined && secretName.test(label.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()
    .replace(/\b(?:iban|dni|nie|nif)\b/g, ''));
}

const CROSS_ORIGIN_HINT = 'Fields in frames from another origin are not read, so a page cannot make you copy data from a site it embeds. ' +
  'If the field is in such a frame (browsen_tree shows it under "--- frame <address>"), open that address with browsen_open and extract it there.';

export function formatFields(fields: Fields, candidates: z.infer<typeof fieldCandidates>) {
  const values: [string, Value][] = [];
  const errors: [string, FieldError][] = [];
  const raw: [string, string][] = [];
  const notFound: string[] = [];
  let unread = false;
  Object.entries(fields).forEach(([name, { type, required, label }], index) => {
    const candidate = candidates[index];
    if (candidate === false) { errors.push([name, 'AMBIGUOUS']); return; }
    // 1: a ref into a frame from another origin, or a label found only where such frames could hold it. An optional
    // label gets no error, since many pages carry frames from other origins such as ads, but the hint still says why.
    // A secret label is withheld wherever it is, so it keeps saying so (found by the final tester on 2026-12-18).
    if (candidate === 1 && !withheldLabel(label)) {
      if (required || label === undefined) errors.push([name, 'CROSS_ORIGIN_FRAME']);
      unread = true;
      return;
    }
    if (candidate === 0 || candidate === 1 || !candidate?.trim()) {
      // Say why nothing came back instead of dropping the field without a word. 0: the page withheld a ref's value.
      if (candidate === 0 || withheldLabel(label)) errors.push([name, 'SENSITIVE_LABEL']);
      else if (required) errors.push([name, 'MISSING']);
      else notFound.push(name);
      return;
    }
    const check = checkField(type, candidate);
    // Agents receive identifiers that pass their format check, so they
    // can copy them between forms. A value that fails the check may be anything, so it stays masked.
    const sensitive = /^(?:nif|nie|cif|iban|email|phone)$/.test(type);
    if ('error' in check) {
      errors.push([name, check.error]);
      raw.push([name, sensitive ? '[REDACTED]' : candidate]);
    } else {
      // Check the source text before a number conversion can hide it from the string scrubber.
      const convertedSecret = typeof check.value !== 'string' && sanitizeOutput(candidate) !== candidate;
      values.push([name, !sensitive && convertedSecret ? '[REDACTED]' : check.value]);
    }
  });
  return { values: Object.fromEntries(values), errors: Object.fromEntries(errors), ...(raw.length ? { raw: Object.fromEntries(raw) } : {}),
    ...(notFound.length ? { notFound } : {}), ...(unread ? { hint: CROSS_ORIGIN_HINT } : {}) };
}
