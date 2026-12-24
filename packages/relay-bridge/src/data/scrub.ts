import { redactSensitive } from '../pii/patterns.js';
import { sanitizeOutput } from '../security/log-sanitizer.js';

const sensitiveSegment = /(?:^|[^a-z0-9])(?:tokens?|secret|passw(?:or)?d|passwd|contrase(?:ñ|n)as?|pwd|pw|cookies?|session|auth|authorization|authentication|bearer|jwt|api_?key|private_?key|client_?secret|iban|dni|nie|nif|ssn|card|cvv|cvc|otp|totp|pin|email|phone|credentials?|csrf|xsrf|ct0)(?:$|[^a-z0-9])/i;
// "Clave" is a password unless its words say otherwise: "Clave de producto", "claveSat", "datos clave", "hitos clave".
const spanishKey = /(?:^|[^a-z0-9])claves?(?:$|[^a-z0-9])/i;
const otherKey = /claves?[^a-z0-9]+(?:(?:del?|la|el|los|las)[^a-z0-9]+)*(?:prod|serv|art[ií]c|sat(?:$|[^a-z])|unidad|p[uú]blica|primaria|for[aá]nea|catastral|material|referencia)|(?:^|[^a-z0-9])(?:dato|punto|palabra|indicador|elemento|tema|idea|concepto|aspecto|factor|mensaje|fecha|persona|cliente|[a-zñáéíóú]{3,}s)[^a-z0-9]+clave[^a-z0-9]*$/i;
export const isSensitive = (segment: string) => {
  const words = segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  return sensitiveSegment.test(words) || (spanishKey.test(words) && !otherKey.test(words));
};

/** The label of a password, PIN or card code: whatever stands in the next cell of its row is hidden. */
const secretLabel = /^(?:(?:tu|mi|nueva|your|new) )?(?:contrase[ñn]a|clave(?: de acceso| personal)?|password|passwd|pin|cvv2?|cvc2?|c[oó]digo (?:de seguridad|sms)|security code)\s*:?$/i;
export const hideLabelled = (cells: string[]): string[] =>
  cells.map((cell, index) => index && cell.trim() && secretLabel.test(cells[index - 1]!.trim()) ? '[REDACTED]' : cell);

/** A page's own source holds what its password fields are filled with. */
const hideInputs = (text: string) => text.includes('<input') ? text.replace(/<input\b[^>]*>/gi, tag =>
  /password|one-time-code|cc-/i.test(tag) || [...tag.matchAll(/\b(?:name|id)\s*=\s*["']?([^\s"'>]+)/gi)].some(match => isSensitive(match[1]!))
    ? tag.replace(/\bvalue\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, 'value="[REDACTED]"') : tag) : text;

// A top-level domain starts with a letter: "@hono/deno@1.0.5" and "pnpm@9.15.0" are package versions, not addresses
// (found in the real phase on 2026-12-19 on GitHub).
// An address in a URL writes its "@" as "%40". Without "/", "?", "=" and "&", or it would eat the address it stands in. It starts only where a name starts: trying every letter of a picture written as text took seconds.
export function scrubText(text: string): string {
  return sanitizeOutput(hideInputs(text)).replace(/(?<![\p{L}\p{N}\p{M}_.!#$%'*+^`{|}~-])[\p{L}\p{N}\p{M}_.!#$%'*+^`{|}~-]+(?:@|%40)[\p{L}\p{N}\p{M}_-]+(?:\.[\p{L}\p{N}\p{M}_-]+)*\.\p{L}[\p{L}\p{N}\p{M}_-]*/gu, '[REDACTED]');
}

/** Some lines of a page, such as a filter or its changes. Without the label beside them only the whole page tells what to hide. */
export function scrubPart(text: string, whole: string): string {
  const found = new Set<string>();
  redactSensitive(whole, value => {
    for (const line of value.split('\n')) if (line.trim().length > 2 && text.includes(line.trim())) found.add(line.trim());
    return '';
  });
  found.delete('[REDACTED]');
  if (!found.size) return scrubText(text);
  const values = [...found].sort((a, b) => b.length - a.length).map(value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return scrubText(text.replace(new RegExp(`(?<![\\p{L}\\d])(?:${values.join('|')})(?![\\p{L}\\d])`, 'gu'), '[REDACTED]'));
}

export function scrubCollectionText(text: string): string {
  return scrubText(text.replace(/\b(?:proxy-)?authorization["']?\s*[:=][^\r\n]*/gi, '[REDACTED]'))
    .replace(/\bBearer\s+[^\s"'<>;,]+/gi, '[REDACTED]')
    .replace(/\b(?:set-cookie|cookie|x-csrf-token|x-xsrf-token|csrf(?:[_-]?token)?|ct0|auth_token)["']?\s*[:=][^\r\n]*/gi, '[REDACTED]')
    .replace(/\d{19,}/g, '[REDACTED]');
}
