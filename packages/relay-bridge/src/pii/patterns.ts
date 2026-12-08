type Match = { start: number; end: number };

export function redactSensitive(text: string, replace: (value: string) => string,
  knownSecrets: readonly string[] = []): string {
  const matches: Match[] = [];
  const record = (start: number, value: string) => matches.push({ start, end: start + value.length });
  for (const secret of knownSecrets) {
    if (!secret) continue;
    for (let index = text.indexOf(secret); index !== -1; index = text.indexOf(secret, index + 1)) {
      record(index, secret);
    }
  }
  const rules = [
    /\b(?:password|passwd|pwd|contrase(?:ñ|n)a|secret|(?:api|access|refresh)[_-]?(?:key|token)|token|session[_-]?id|jsessionid|phpsessid|aspsessionid|(?:id|auth|private|client)[_-]?(?:key|token|secret|code)|authorization|credential|totp)["']?\s*[:=]\s*("[^"\r\n]*"|\x27[^\x27\r\n]*\x27|[^\s,;}]+)/giu,
    /\bBearer[ \t]+([^\s"'<>;,]+)/gi,
    /\bhttps?:\/\/([^:/\s<>"'?#]+:[^/\s<>"'?#]*)(?=@)/gi,
    /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_=-]*/g,
    /\bsk-[A-Za-z0-9_-]{8,}/g,
    /\b(?:[0-9]{8}|[XYZ][0-9]{7})[ -]?[A-Z]\b/gi,
    /\b(?:ES[0-9]{2}(?:[ -]?[0-9]{4}){5}|(?!ES)[A-Z]{2}[0-9]{2}(?:[ -]?[A-Z0-9]{4}){3,7}(?:[ -]?[A-Z0-9]{1,2})?)\b/gi,
    // Even incomplete or mistyped card data is sensitive. Record the whole span before merging.
    /(?<!\w)\d(?:[\p{Zs}-]*\d){12,18}(?!\d)/gu,
    /(?<!\w)(?:\+\d{1,3}[-. ]?)?(?:\(\d{2,3}\)[-. ]?)?\d(?:[-. ]?\d){8,13}(?!\w)/g,
  ];
  for (const rule of rules) {
    for (const match of text.matchAll(rule)) {
      const value = match[1] ?? match[0];
      const start = match.index + match[0].length - value.length;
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
