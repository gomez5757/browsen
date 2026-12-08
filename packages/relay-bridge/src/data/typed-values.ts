import type { TypedValue as ProtocolValue } from '@browsen/core-protocol';

export type TypedValue = ProtocolValue |
  { raw: string; type: 'id' | 'date'; value: string } |
  { raw: string; type: 'date' | 'string'; value: string; ambiguous: true };

const currencies = new Set(Intl.supportedValuesOf('currency'));
const symbols = new Map([['€', 'EUR'], ['$', 'USD'], ['US$', 'USD'], ['¥', 'JPY'], ['￥', 'JPY'], ['£', 'GBP'], ['₩', 'KRW']]);
const numberFormats = {
  en: /^(\d+|[1-9]\d{0,2}(?:,\d{3})+|[1-9]\d{0,2}(?:[ \u00a0\u202f]\d{3})+)(?:\.(\d+))?$/,
  es: /^(\d+|[1-9]\d{0,2}(?:\.\d{3})+|[1-9]\d{0,2}(?:[ \u00a0\u202f]\d{3})+)(?:,(\d+))?$/,
};

function numberParts(amount: string, locale?: string, scale = Infinity): [string, string] | undefined {
  const language = locale?.toLowerCase().split('-')[0];
  const formats = language === 'es' ? [numberFormats.es, numberFormats.en] : [numberFormats.en, numberFormats.es];
  for (const format of formats) {
    const parts = format.exec(amount);
    if (!parts?.[1]) continue;
    const fraction = parts[2] ?? '';
    if (fraction.length <= scale) return [parts[1].replace(/\D/g, ''), fraction];
  }
}

function parseMoney(raw: string, text: string, locale?: string): TypedValue | undefined {
  const accounting = text.startsWith('(') && text.endsWith(')');
  const signed = accounting ? text.slice(1, -1).trim() : text;
  const match = /^([+-])?\s*(?:(US\$|[€$¥￥£₩]|[A-Z]{3})\s*)?([+-])?([0-9][0-9., \u00a0\u202f]*?)(?:\s*(US\$|[€$¥￥£₩]|[A-Z]{3}))?$/.exec(signed);
  if (!match) return;
  const [, outerSign, prefix, innerSign, amount, suffix] = match;
  const marker = prefix ?? suffix;
  if (!amount || !marker || (prefix && suffix) || (outerSign && innerSign) ||
    (accounting && (outerSign || innerSign))) return;
  const currency = symbols.get(marker) ?? marker;
  if (!currencies.has(currency)) return;
  const scale = new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits!;
  const parts = numberParts(amount, locale, scale);
  if (!parts) return { raw, type: 'string', value: raw };
  const [whole, fraction] = parts;
  const sign = accounting || (outerSign ?? innerSign) === '-' ? -1n : 1n;
  const value = (BigInt(whole + fraction.padEnd(scale, '0')) * sign).toString();
  return { raw, type: 'money', value, currency, scale };
}

function isoDate(year: number, month: number, day: number): string | undefined {
  if (year < 1 || month < 1 || month > 12 || day < 1) return;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  if (day <= days) return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseTypedValue(raw: string, options: { locale?: string } = {}): TypedValue {
  const text = raw.trim();
  if (!text) return { raw, type: 'null', value: null };

  const date = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  if (date) {
    const [, a, b, year] = date.map(Number);
    const dmy = isoDate(year!, b!, a!);
    const mdy = isoDate(year!, a!, b!);
    const locale = options.locale?.toLowerCase();
    const order = locale === 'en' || locale === 'en-us' ? 'mdy' : /^(es(?:-|$)|en-gb$)/.test(locale ?? '') ? 'dmy' : undefined;
    if (!order && dmy && mdy && dmy !== mdy) return { raw, type: 'date', value: text, ambiguous: true };
    const value = order === 'mdy' ? mdy : order === 'dmy' ? dmy : dmy ?? mdy;
    if (value) return { raw, type: 'date', value };
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (iso && isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))) return { raw, type: 'date', value: text };
  if (/^0\d+(?:-[a-z0-9]+)*$/i.test(text)) return { raw, type: 'id', value: text };

  const numeric = text.replace(/\u2212/g, '-');
  const sign = numeric.startsWith('-') ? '-' : '';
  const parts = numberParts(numeric.replace(/^[+-]/, ''), options.locale);
  if (parts) {
    const [whole, fraction] = parts;
    if (fraction) return { raw, type: 'decimal', value: `${sign}${whole}.${fraction}` };
    return { raw, type: 'integer', value: BigInt(sign + whole).toString() };
  }
  if (/^(?:true|false)$/i.test(text)) return { raw, type: 'boolean', value: text.toLowerCase() === 'true' };
  return parseMoney(raw, numeric, options.locale) ?? { raw, type: 'string', value: raw };
}
