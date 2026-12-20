import { TOKEN_SOURCE } from '@browsen/core-protocol';

type Match = { start: number; end: number };

export function redactSensitive(text: string, replace: (value: string) => string,
  knownSecrets: readonly string[] = [], scopedSecrets: readonly string[] = [], includePatterns = true): string {
  const matches: Match[] = [];
  const record = (start: number, value: string) => matches.push({ start, end: start + value.length });
  for (const secret of knownSecrets) {
    if (!secret) continue;
    for (let index = text.indexOf(secret); index !== -1; index = text.indexOf(secret, index + 1)) {
      record(index, secret);
    }
  }
  for (const secret of scopedSecrets) {
    if (secret.length < 4) continue;
    for (let index = text.indexOf(secret); index !== -1; index = text.indexOf(secret, index + 1)) record(index, secret);
  }
  const rules = [
    /\b(?:password|passwd|pwd|contrase(?:ñ|n)a|secret|(?:api|access|refresh)[_-]?(?:key|token)|token|session[_-]?id|jsessionid|phpsessid|aspsessionid|(?:id|auth|private|client)[_-]?(?:key|token|secret|code)|authorization|credential|totp)["']?\s*[:=]\s*("[^"\r\n]*"|\x27[^\x27\r\n]*\x27|[^\s,;}]+)/giu,
    /\bBearer[ \t]+([^\s"'<>;,]+)/gi,
    // Query parameters the extension also treats as secret (urls.ts), wherever a URL shows up as text (titles...).
    // Also after a space or at the start: titles show bare "state=..." without the ? of a URL.
    /(?:^|[\s?&#;])(?:[\w.-]*[._-])?(?:code|state|nonce|sig|signature|ticket|otp|jwt|sid|session|auth|assertion|saml[._-]?response|key)=([^&#\s"'<>]+)/gi,
    /\bhttps?:\/\/([^:/\s<>"'?#]+:[^/\s<>"'?#]*)(?=@)/gi,
    /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_=-]*/g,
    new RegExp(TOKEN_SOURCE, 'g'),
    // A DNI ends at its letter: "20251218-d" inside a news slug ("20251218-día-...", France 24) is a date and a word.
    /\b(?:[0-9]{8}|[XYZ][0-9]{7})[ -]?[A-Z](?![\p{L}\p{N}%])/giu,
    /\b(?:ES[0-9]{2}(?:[ -]?[0-9]{4}){5}|(?!ES)[A-Z]{2}[0-9]{2}(?:[ -]?[A-Z0-9]{4}){3,7}(?:[ -]?[A-Z0-9]{1,2})?)\b/gi,
    // Even incomplete or mistyped card data is sensitive. Record the whole span before merging.
    /(?<!\w)\d(?:[\p{Zs}-]*\d){12,18}(?!\d)/gu,
    /(?<!\w)(?:\+\d{1,3}[-. ]?)?(?:\(\d{2,3}\)[-. ]?)?\d(?:[-. ]?\d){8,13}(?!\w)/g,
  ];
  const phone = rules.at(-1);
  // A digit run inside a UUID (plan and recipe ids) is not a phone or card number; a whole UUID after token= still is.
  const uuids = [...text.matchAll(/(?<![0-9a-f])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-f])/gi)];
  for (const rule of includePatterns ? rules : []) {
    for (const match of text.matchAll(rule)) {
      const value = match[1] ?? match[0];
      const start = match.index + match[0].length - value.length;
      if (uuids.some(id => start >= id.index && start + value.length <= id.index + id[0].length && value.length < id[0].length)) continue;
      // Found in the real phase on 2026-12-19: Packagist download counts ("308 726 432") looked like phones. Thousands
      // groups of three that start with 1-5 are counts; Spanish phones start with 6-9 and stay hidden.
      if (rule === phone && /^[1-5]\d{0,2}([ .,])\d{3}(?:\1\d{3})+$/.test(value)) continue;
      if (match[1] && (value.startsWith('"') || value.startsWith("'")) && value.endsWith(value[0]!)) {
        if (value.length > 2) record(start + 1, value.slice(1, -1));
      } else {
        record(start, value);
      }
    }
  }
  matches.sort((left, right) => left.start - right.start || right.end - left.end);
  const merged: Match[] = [];
  for (const match of matches) {
    const last = merged.at(-1);
    if (last && match.start < last.end) last.end = Math.max(last.end, match.end);
    else merged.push(match);
  }
  let output = '';
  let cursor = 0;
  for (const match of merged) {
    output += text.slice(cursor, match.start) + replace(text.slice(match.start, match.end));
    cursor = match.end;
  }
  return output + text.slice(cursor);
}
