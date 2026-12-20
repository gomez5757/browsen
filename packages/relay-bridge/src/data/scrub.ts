import { sanitizeOutput } from '../security/log-sanitizer.js';

const sensitiveSegment = /(?:^|[^a-z0-9])(?:tokens?|secret|passw(?:or)?d|passwd|pwd|cookies?|session|auth|authorization|authentication|bearer|jwt|api_?key|private_?key|client_?secret|iban|dni|nie|nif|ssn|card|cvv|cvc|otp|totp|pin|email|phone|credentials?|csrf|xsrf|ct0)(?:$|[^a-z0-9])/i;
export const isSensitive = (segment: string) => sensitiveSegment.test(segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));

// A top-level domain starts with a letter: "@hono/deno@1.0.5" and "pnpm@9.15.0" are package versions, not addresses
// (found in the real phase on 2026-12-19 on GitHub).
export function scrubText(text: string): string {
  return sanitizeOutput(text).replace(/[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)*\.[a-z][\w-]*/gi, '[REDACTED]');
}

export function scrubCollectionText(text: string): string {
  return scrubText(text.replace(/\b(?:proxy-)?authorization["']?\s*[:=][^\r\n]*/gi, '[REDACTED]'))
    .replace(/\bBearer\s+[^\s"'<>;,]+/gi, '[REDACTED]')
    .replace(/\b(?:set-cookie|cookie|x-csrf-token|x-xsrf-token|csrf(?:[_-]?token)?|ct0|auth_token)["']?\s*[:=][^\r\n]*/gi, '[REDACTED]')
    .replace(/\d{19,}/g, '[REDACTED]').replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}
