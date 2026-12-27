import { TOKEN_SOURCE } from '@browsen/core-protocol';

type Match = { start: number; end: number };

function checkLetter(id: string): boolean {
  const digits = id.toUpperCase().replace(/^[XYZ]/, first => String('XYZ'.indexOf(first))).replace(/\D/g, '');
  return 'TRWAGMYFPDXBNJZSQVHLCKE'[Number(digits) % 23] === id.at(-1)!.toUpperCase();
}

/** Page links "1 2 3 4", years, prices in a row, coordinates and versions: many digits, and no phone or card. */
function notPhone(value: string): boolean {
  // Addresses of a home or office network.
  if (/^(?:10|127|192\.168|172\.(?:1[6-9]|2\d|3[01]))(?:\.\d{1,3}){2,3}$/.test(value) && value.split('.').length === 4) return true;
  // "1111 2222 3333 4444" also goes up in equal steps, and is a card.
  const groups = value.split(/[ .-]/).map(Number), step = groups[1]! - groups[0]!;
  return (groups.length > 3 && step > 0 && step % 1111 > 0 && groups.every((group, i) => !i || group === groups[i - 1]! + step))
    || /^(?:(?:19|20)\d{2}(?: (?:19|20)\d{2})+|\d{1,4}\.\d{2}(?: \d{1,4}\.\d{2})+(?: \d{1,4})?|(?:19|20)\d{2}-[01]\d(?: (?:19|20)\d{2}-[01]\d)+|(?:\d{1,2}|1\d{2})\.\d{5,}|\d{1,2}\.\d\.\d+\.\d+)$/.test(value);
}

const UNIX_MS_RE = /^1[5-9]\d{11}$/;
const TIMESTAMP_PREFIX_RE = /(?:^|[^\p{L}\d])(?:changed|ts|timestamp|epoch|created(?:[_-]?at)?|updated(?:[_-]?at)?|modified(?:[_-]?at)?|time|date|at)[-_:= ]+$/iu;
const PHONE_LABEL_BEFORE_RE = /(?:tel[eé]?f?(?:ono)?|tlfn?o?|tfno|m[oó]vil|phone|mobile|fax|whatsapp)\W{0,6}$/iu;

/** Invoices "2026-00001", bar codes and ISBNs (their check digit says so), Amazon orders, Unix ms timestamps and round amounts. */
function notPersonal(value: string, after: string, before = ''): boolean {
  if (/^\d{3}-\d{7}-\d{7}(?!\d)/.test(value + after) || /^(?:19|20)\d{2}-\d{3,8}$/.test(value) || /^\d{1,3}(?:[ .]000){2,}$/.test(value)) return true;
  if (!before.endsWith('+') && !PHONE_LABEL_BEFORE_RE.test(before) &&
      (UNIX_MS_RE.test(value) || (/^[12]\d{12}$/.test(value) && TIMESTAMP_PREFIX_RE.test(before)))) return true;
  if (/^\d{9,14}$|^\d{1,3}(?:[ .]\d{3})+$/.test(value) && /^\s?(?:€|\$|£|(?:eur|euros?|usd|pesetas|pts)(?![\p{L}\d]))/iu.test(after) && !/^[67]\d\d[ .]?\d{3}[ .]?\d{3}$/.test(value)) return true;
  const digits = value.replace(/\D/g, '');
  const sum = (odd: number, even: number) => [...digits].reverse().reduce((total, digit, index) => {
    const part = Number(digit) * (index % 2 ? odd : even);
    return total + (odd === 2 && part > 9 ? part - 9 : part);
  }, 0) % 10 === 0;
  if (value.startsWith('+') || sum(2, 1)) return false;
  return digits.length === 13 && sum(3, 1);
}

const secretColumn = /^(?:contrase[ñn]as?|passwords?|passwd|pin|cvv2?|cvc2?|clave de acceso|clave (?:del? )?wi-?fi|c[oó]digo de seguridad)$/i;
const userColumn = /^(?:usuari[oa]s?|user(?:name)?|login|e-?mail|correo(?: electr[oó]nico)?|cuenta|account)$/i;

/** Which columns of a table hold passwords, by their headers. "Clave" counts only beside a user. */
export function secretColumns(headers: readonly string[]): number[] {
  const names = headers.map(header => header.replace(/\s+/g, ' ').replace(/^[-*\s"]+|["*:\s]+$/g, '')), users = names.some(name => userColumn.test(name));
  return names.flatMap((name, index) => secretColumn.test(name) || (users && /^claves?$/i.test(name)) ? [index] : []);
}

const mod97 = (iban: string) => [...iban.slice(4) + iban.slice(0, 4)].reduce((rest, char) => { const digit = parseInt(char, 36); return (rest * (digit > 9 ? 100 : 10) + digit) % 97; }, 0) === 1;

/** An account number written across the cells of a row: "ES91 | 2100 | 0418". */
function cellAccounts(text: string): Match[] {
  const found: Match[] = [];
  for (const row of text.matchAll(/(?<![\p{L}\d])[A-Z]{2}\d{2}(?:[ \t]*[|\t][ \t]*[A-Z\d]{1,8}(?![\p{L}\d])){2,8}/gu)) {
    const cells = [...row[0].matchAll(/[A-Z\d]+/g)];
    for (let count = cells.length; count > 2; count--) {
      const value = cells.slice(0, count).join('');
      if (value.length < 15 || value.length > 34 || !mod97(value)) continue;
      found.push(...cells.slice(0, count).map(cell => ({ start: row.index + cell.index, end: row.index + cell.index + cell[0].length })));
      break;
    }
  }
  return found;
}

/** An account number in pieces, one for each line: list items, stacked blocks or form fields. */
function lineAccounts(text: string): Match[] {
  const found: Match[] = [];
  let run: { value: string; start: number; end: number }[] = [], start = 0;
  const close = () => {
    for (let from = 0; from < run.length - 1; from++) {
      if (!/^[A-Z]{2}\d{2}/.test(run[from]!.value)) continue;
      for (let to = Math.min(run.length, from + 10); to > from + 1; to--) {
        const value = run.slice(from, to).map(piece => piece.value).join('');
        if (value.length < 15 || value.length > 34 || !mod97(value)) continue;
        found.push(...run.slice(from, to));
        from = to - 1;
        break;
      }
    }
    run = [];
  };
  for (const line of text.split('\n')) {
    const piece = /^((?:[-+•*] )*(?:\[e\d+\] [^\n]{0,120}? = )?"?)([A-Z\d](?:[A-Z\d ]{0,38}[A-Z\d])?)"?\s*$/.exec(line);
    if (piece) run.push({ value: piece[2]!.replaceAll(' ', ''), start: start + piece[1]!.length, end: start + piece[1]!.length + piece[2]!.length });
    else if (line.trim()) close();
    start += line.length + 1;
  }
  close();
  return found;
}

const phoneCell = /^\+?\d[\d .()-]{7,}$/;
const phoneColumns = (headers: readonly string[]) => headers.flatMap((header, index) => /^\W*(?:tel[eé]?f|tel\b|tlf|tfno|m[oó]vil|(?:tele)?phone|mobile|fax|whatsapp)/i.test(header) ? [index] : []);

/** The cells under a "Contraseña" header, in a table written with "|" or tabs. */
function secretCells(text: string, hint = /contrase|passw|\bpin\b|\bcv[vc]|clave/i, pick = secretColumns, only = /./): Match[] {
  if (!hint.test(text)) return [];
  const found: Match[] = [];
  let columns: number[] = [], width = 0, start = 0, broken = false;
  for (const line of text.split('\n')) {
    let at = start;
    const cells = line.split(/[|\t]/).map(raw => { const cell = { value: raw.trim(), start: at + raw.length - raw.trimStart().length }; at += raw.length + 1; return cell; });
    start += line.length + 1;
    if (!line.trim()) continue;
    if (cells.length < 2) { broken = true; continue; }
    const own = pick(cells.map(cell => cell.value)).filter(index => index || cells.length > 2);
    if (own.length) { columns = own; width = cells.length; broken = false; continue; }
    // A table inside a cell breaks its row in two: the rest of the row starts with an empty cell.
    if (cells.length !== width) { broken = true; continue; }
    if (broken && (cells[0]!.value || (line.includes('|') && !cells.at(-1)!.value))) columns = [];
    broken = false;
    for (const index of columns) {
      const { value, start: from } = cells[index]!;
      if (value && only.test(value) && !/^(?:[-:•*]+|\[REDACTED\]|\[e\d+\])$/.test(value)) found.push({ start: from, end: from + value.length });
    }
  }
  return found;
}

/** Every value kept in a list or an object under a secret name: {"passwords":["one","two"],"auth":{"p":"three"}}. */
function nestedSecrets(text: string): Match[] {
  const found: Match[] = [];
  for (const open of text.matchAll(/"((?:[\w-]*[_-])?(?:passwords?|passwd|contrase[ñn]as?|claves?|secret(?:o?s)?|credentials?|credencial(?:es)?|authorization|totp|(?:api|access|refresh|private|client|auth|session)[_-]?(?:keys?|codes?|ids?)|(?:recovery|backup)[ _-]?(?:keys?|codes?)|c[oó]digos?[ _-]?(?:de[ _-]?)?(?:recuperaci[oó]n|respaldo)|(tokens?|(?:api|access|refresh|id)tokens?|auth)))"\s*:\s*[[{]/gi)) {
    let depth = 0;
    const from = open.index + open[0].length - 1;
    for (const part of text.slice(from, from + 100_000).matchAll(/"((?:[^"\\]|\\.)*)"(\s*:)?|[[\]{}]/g)) {
      if (part[1] === undefined) { depth += '[{'.includes(part[0]) ? 1 : -1; if (!depth) break; continue; }
      // Under "tokens" and "auth" there are also words, such as a state or a name.
      if (part[2] || !part[1] || part[1] === '[REDACTED]' || open[2] && !(part[1].length > 7 && /\d/.test(part[1]) && /\p{L}/u.test(part[1]))) continue;
      const start = from + part.index + 1;
      found.push({ start, end: start + part[1].length });
    }
  }
  return found;
}

/** The source of a page as it reads: one line for each block and a tab between cells, with every character in its place. */
function readableHtml(text: string): string {
  return text.replace(/\\[nrt]|[\r\n\t]/g, space => ' '.repeat(space.length))
    .replace(/<\/?([a-z][a-z\d]*)\b(?:(?:"[^"]{0,500}"|'[^']{0,500}'|[^<>"'])*|[^<>]*)>/gi, (tag, name: string) => (/^(?:td|th)$/i.test(name) ? tag[1] === '/' ? '\t' : ' '
      : /^(?:b|i|a|em|strong|span|code|small|label|u|mark|font)$/i.test(name) ? ' ' : '\n') + ' '.repeat(tag.length - 1));
}

/** A number or an address cut in lines, as the tree writes "<b>1234</b><i>5678Z</i>". Only what its check digits or its label prove. */
function splitValues(text: string): Match[] {
  if (!text.includes('\n')) return [];
  const found: Match[] = [];
  /** The longest stretch of whole lines that passes the check. */
  const stretch = (rule: RegExp, valid: (value: string, lines: string[]) => boolean) => {
    for (const match of text.matchAll(rule)) {
      const lines = match[0].split('\n').slice(0, 40);
      let start = match.index;
      for (let from = 0; from < lines.length - 1; start += lines[from]!.length + 1, from++) {
        const to = [8, 7, 6, 5, 4, 3, 2].find(size => from + size <= lines.length && valid(lines.slice(from, from + size).join('').replace(/[ .-]/g, ''), lines.slice(from, from + size)));
        if (!to) continue;
        found.push({ start, end: start + lines.slice(from, from + to).join('\n').length });
        break;
      }
    }
  };
  stretch(/(?<![\p{L}\d])[\dXYZ][\d .-]{0,12}(?:\n[\d .-]{1,12}){0,10}\n?[A-Z](?![\p{L}\d])/gu, value => /^(?:\d{8}|[XYZ]\d{7})[A-Z]$/.test(value) && checkLetter(value));
  stretch(/(?<![\p{L}\d])[A-Z]{2}\d{2}[A-Z\d -]{0,40}(?:\n[A-Z\d -]{1,40}){1,12}(?![\p{L}\d])/gu, value => /^[A-Z]{2}\d{2}[A-Z\d]{11,30}$/.test(value) && mod97(value));
  stretch(/(?<![\p{L}\d.,-])\d[\d -]*(?:\n(?:-\n)?\d[\d -]*)+(?![\p{L}\d.,-])/gu, (value, lines) => /^[3-6]\d{14,15}$/.test(value) && lines.every(line => line === '-' || line.length > 2) && luhn(value));
  for (const rule of [
    /(?<!\p{L})(?:tel(?:[eé]fono|[eé]f|f)?|tlfn?o?|m[oó]vil|phone|whatsapp)\.?:?\s{1,3}(\+?\d{2,}(?:[ \n]\d{2,}){1,5})(?![\p{L}\d])/giu,
    /(?<![\p{L}\d.+-])([\p{L}\d._+-]{1,64}\n?@\n?[\p{L}\d-]+(?:\n?\.\n?[\p{L}\d-]+)*?\n?\.\p{L}{2,})(?![\p{L}\d])/gu,
    // The second half of a password whose first half is already hidden.
    /(?:contrase[ñn]a|password|clave)[^\n]{0,20}\n?[ "]*(?:\[REDACTED\]|[^\s"]{2,40})"?\n((?=\S*\d)(?=\S*[#$!&*+=?@%^~])[^\s[]\S{2,40})(?=\n|$)/giu,
  ]) for (const match of text.matchAll(rule)) {
    const value = match[1]!, digits = value.replace(/\D/g, '').length;
    if (rule.source.includes('whatsapp') && (!value.includes('\n') || digits < 9 || digits > 13)) continue;
    const start = match.index + match[0].length - value.length;
    found.push({ start, end: start + value.length });
  }
  return found;
}

/** An AWS secret key with no name beside it: forty characters that jump between capitals, small letters and digits, as no path or word does. */
function looseKeys(text: string): Match[] {
  return [...text.matchAll(/(?<![\w/+=])(?=[a-z\d/+]*[A-Z])(?=[A-Z\d/+]*[a-z])(?=[A-Za-z/+]*\d)[A-Za-z\d/+]{40}(?![\w/+=])/g)]
    .filter(match => match[0].match(/[a-z]+|[A-Z]+|\d+|[/+]+/g)!.length > 14)
    .map(match => ({ start: match.index, end: match.index + 40 }));
}

const luhn = (digits: string) => [...digits].reverse().reduce((total, digit, index) => { const part = Number(digit) * (index % 2 + 1); return total + (part > 9 ? part - 9 : part); }, 0) % 10 === 0;

const RULES: readonly RegExp[] = [
  /(?:\b|_)(?:password|passwd|pwd|pw|contrase(?:ñ|n)a|secret|(?:api|access|refresh)[_-]?(?:key|token)|token|session[_-]?id|jsessionid|phpsessid|aspsessionid|(?:id|auth|private|client)[_-]?(?:key|token|secret|code)|authorization|credential|totp|user_?pass)["']?\s*[:=]\s*(?!(?<=":\s*)[[{]\s*["[{\]}]|(?:m[ií]nimo|m[aá]ximo|al menos|at least|minimum|maximum)(?!\p{L})|\d{1,2} \p{L})("[^"\r\n]*"|\x27[^\x27\r\n]*\x27|[^\s,;}]+)/giu,
  /\bBearer(?:[ \t]+|(?:%(?:25){0,3}20|\+)+)([^\s"'<>;,&]+)/gi,
  // Found by the tester on 2026-12-23: a password, PIN or CVV written beside its label, as a JSON key or in the next cell.
  /["'](?:clave|otp|cvv2?|cvc2?|pin)\\?["']\s*:\s*("[^"\r\n]*"|\\"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]"']+)/gi,
  // Found by the tester on 2026-12-24: JSON keys that only hold such a word, as "userPass", "clave_wifi" or "codigo_sms".
  /["'](?:[\w-]*(?:passw|contrase[ñn]a|passphrase|secreto)[\w-]*|(?:[a-z\d]+[_-])*pass|(?:user|my)_?pass|pasw|passcode|(?:recovery|backup)[ _-]?(?:key|code)|clave[_-]?(?:wi-?fi|acceso|secreta|privada|personal|web)|c[oó]digo[_-]?(?:sms|verificaci[oó]n|seguridad|acceso)|(?:sms|otp|verification|security)[_-]?code)\\?["']\s*:\s*(?!\d{1,2}\b|true|false|null|[[{])("[^"\r\n]*"|\\"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;}\]"']+)/gi,
  /(?<![\p{L}\p{N}_])(?:cvv2?|cvc2?|pin)(?: (?:del?|de la|de tu) \p{L}+)?(?: es| is)?[\s:=|"]{1,6}(\d{3,8})(?![\d.,/-]*\d)/giu,
  /(?:^|[\n|\t"])[ \t]*(?:[-*#>][ \t]*)?(?:(?:tu|mi|nueva|your|new) )?(?:contrase[ñn]a|clave(?: de acceso| personal| (?:del? )?wi-?fi)?|password)["*]{0,2}[ \t]*(?:[:|\t]|(?<![|\t][^|\t\n]{0,40})\r?\n)[\s"|]*((?!\[e\d+\])(?=[^\s|"]*\d)[^\s|"]{4,})/gi,
  // Found by the tester on 2026-12-24: longer labels, which need their separator, and a password told with no colon.
  /(?<![\p{L}\d])pin(?: [\p{L}-]+){1,4}[ \t]*[:=|→\t][ \t"|]{0,3}(\d{4,8})(?![\d.,/-]*\d)/giu,
  /(?<![\p{L}\d]|palabras? )(?:contrase[ñn]a(?: [\p{L}-]+){0,3}|clave (?:permanente|online|digital|din[aá]mica|de un solo uso|de acceso(?: [\p{L}-]+){1,2})|n[uú]mero secreto|passcode|kennwort|passwort|credentials?|credencial(?:es)?|(?:secret|access) code)["*]{0,2}[ \t]*(?:[:=|→\t]|[–-](?= ))[ \t"|]{0,3}(?!\[e\d+\])(\d{4,12}(?![\d.,/-]*\d)|(?=[^\s|"]*\d)(?=[^\s|"]*\p{L})[^\s|"]{6,})/giu,
  /(?<![\p{L}\d])(?:contrase[ñn]a (?:del? )?(?:wi-?fi|r[oó]uter|red)\r?\n|(?:pwd|passwd|pw) |token (?=\S{12}))[ \t"]*(?!\[e\d+\])((?=[^\s|"]*\d)(?=[^\s|"]*\p{L})[^\s|"]{6,})/giu,
  // Digits alone, in the middle of a line.
  /(?<!\p{L})(?:clave (?:de (?:acceso|firma)|personal|secreta)|contrase[ñn]a)["*]{0,2}(?: es)?\s{0,2}[:=|]\s*["|]?\s*(\d{4,12})(?![\d.,/-]*\d)/giu,
  // Found by the tester on 2026-12-24: the same secrets told in a sentence, or under a longer label.
  /(?<![\p{L}\d]|palabras? )(?:contrase[ñn]a|clave|password|pass)(?: (?:temporal|provisional|inicial|nueva|actual|personal|secreta|de acceso|de firma))?(?: (?:del?|de la|para(?: el| la)?|for|of)(?: [\p{L}-]+){1,2}?)?(?: es| is)?[ \t]*[:=|→]?[ \t]*(?:(?<=[ \t:=|→])|(?<![|\t][^|\t\n]{0,40})(?:\r?\n){1,2})(?!\[e\d+\])((?=[^\s|"]*\d)(?=[^\s|"]*[^\d\s.,;:|"])[^\s|"]{6,})/giu,
  // A password without a digit is told apart from "tu contraseña es segura" by what it is not.
  /(?<![\p{L}\d])(?:contrase[ñn]a|password)(?: (?:del?|de la|para(?: el| la)?|for|of)(?: [\p{L}-]+){1,2}?)?(?: es| is)[ \t:]+(?!(?:obligatori|necesari|requerid|(?:in)?correct|(?:in)?v[aá]lid|(?:in)?segur|d[eé]bil|fuerte|robusta|distint|diferent|demasiado|personal|privad|confidencial|secret|caducad|temporal|opcional|cifrad|protegid|required|wrong|expired|secure|strong|missing|optional|hidden|visible|encrypted|protected|different)\p{L}*)([^\s|"]{6,}?)(?=\.?\s*(?:["|\n]|$))/giu,
  // "493817 es tu código", "G-493817 is your Google verification code", "Usa 493817 para iniciar sesión".
  /(?<![\d.,/]|\d-|[\p{L}\d]{2}-)(\d{4,8})(?= (?:es|is) (?:tu|su|el|your|the)(?: \p{L}+){0,2} (?:c[oó]digo|code))/giu,
  /(?<!\p{L})(?:usa|use|introduce|escribe|teclea|enter)(?: el c[oó]digo| (?:the )?code)? (\d{4,8})(?= (?:para|to) (?:iniciar|verificar|entrar|acceder|confirmar|sign|log|verify|confirm))/giu,
  /(?<![\p{L}\d])(?:tu c[oó]digo|your code|c[oó]digo (?:sms|(?:de )?(?:verificaci[oó]n|seguridad|acceso|confirmaci[oó]n))|(?:verification|security|login|confirmation|one-time) code|otp)(?: es| is)?[\s:|"]{1,6}(\d{3}[ -]?\d{3}|\d{4,8})(?![\d.,/-]*\d)/giu,
  /(?:secret[_ ]access[_ ]key|secreto aws|aws secret)["*]{0,2}[\s:=|"]{1,6}([\w/+=]{20,})/gi,
  // The secret key beside its AWS id, which the extension may have hidden already.
  /(?:\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\[REDACTED\]|\b(?:[Ss]ecret[oa]?|SECRET|AWS|aws)\b)[^\n]{0,60}?(?<![\w/+=])((?=[a-z\d/+]*[A-Z])(?=[A-Z\d/+]*[a-z])(?=[A-Za-z/+]*\d)[\w/+]{40})(?![\w/+=])/g,
  // Found by the tester on 2026-12-24: setItem('password', '...') in the source of a page, and the first groups of an account whose end is already hidden.
  /(?:(?:setItem|append|set)\(|\[)\s*\\?["'`](?:[\w-]*(?:passw|contrase[ñn]a|clave|secret|token|pwd|cvv)[\w-]*|(?:[\w-]*[_-])?pin|(?:[\w-]*[_-])?pass)\\?["'`]\s*(?:,|\]\s*=)\s*\\?["'`]([^"'`\\\r\n]{3,})/gi,
  // Each group in its own element, on its own line or among the tags of the source.
  /\b(ES\d{2}(?:[\s"]{0,40}\d{4}){0,5})(?=[\s"]{0,40}\[REDACTED\])/g,
  /\b([A-Z]{2}\d{2}(?: ?\d{4}){1,5})(?=[\s"]{0,3}\[REDACTED\])/g,
  // Found by the tester on 2026-12-24, in the source of a page: "sessionToken", and a field whose label says what it holds.
  /["'](?!next|prev|page|cursor|continuation|sync)[\w-]*(?:token|secret|(?:api|access|private|secret)[_-]?key)\\?["']\s*:\s*\\?["']((?=[^"'\\\s]*\d)[^"'\\\s]{8,})/gi,
  /(?<!palabras? )(?:contrase[ñn]a|clave|password|passcode|pin|cvv)(?: [\p{L}-]+){0,4}\s*:?\s*(?:<\/label>\s*)?<input\b[^<>]*?\bvalue=\\?["']?((?=[^\s"'<>\\]*\d)[^\s"'<>\\]{3,})/giu,
  /(?<!\p{L})(?:secreto|secret key|clave secreta|clave (?:de )?api)["*]{0,2}\s*[:=|]\s*["|]?\s*((?=[^\s"]*\d)[\w/+=.-]{12,})/giu,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /(?:[Ff]rase semilla|[Ff]rase de recuperaci[oó]n|(?:[Ss]eed|[Rr]ecovery) [Pp]hrase|[Mm]nemonic)[\s:|"*]{1,6}((?:[a-z]{3,8}[\s,]+){11,23}[a-z]{3,8})(?![\p{L}\d])/gu,
  /(?:(?:recovery|backup) (?:codes?|key)|c[oó]digos? de (?:recuperaci[oó]n|respaldo))[\s:|"*-]{1,6}((?=[\w-]*\d)[a-z0-9]{4,}(?:-[a-z0-9]{4,})*(?:[\s,;|*-]+(?=[\w-]*\d)[a-z0-9]{4,}(?:-[a-z0-9]{4,})*)*)/gi,
  /(?:pasaporte|passport)[^\n\d]{0,20}?\b([A-Z]{2,3}\d{6,7})\b/gi,
  // Social security number.
  /(?<![\w/])(\d{2}[/ -]\d{7,8}[/ -]\d{2})(?![\w/])/g,
  // Query parameters the extension also treats as secret (urls.ts), wherever a URL shows up as text (titles...).
  // Also after a space or at the start: titles show bare "state=..." without the ? of a URL.
  /(?:^|[\s?&#;])(?:[\w.-]*[._-])?(?:code|state|nonce|sig|signature|ticket|otp|jwt|sid|session|sesi[oó]n|auth|assertion|saml[._-]?response|key)=([^&#\s"'<>]+)/gi,
  /\bhttps?:\/\/([^:/\s<>"'?#]+:[^/\s<>"'?#]*)(?=@)/gi,
  /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_=-]*/g,
  new RegExp(TOKEN_SOURCE, 'g'),
  // A DNI ends at its letter: "20251218-d" inside a news slug ("20251218-día-...", France 24) is a date and a word.
  /(?<![\p{L}\p{N}])(?:[0-9]{8}|[0-9]{2}([. ])[0-9]{3}\1[0-9]{3}|[XYZ][ -]?[0-9]{7})[ -]?[A-Z](?![\p{L}\p{N}%])/giu,
  /\b(?:ES[0-9]{2}(?:[ -]?[0-9]{4}){5}|NO[0-9]{2}(?:[ -]?[0-9]{4}){2}[ -]?[0-9]{3}|(?!ES)[A-Z]{2}[0-9]{2}(?:[A-Z0-9]{11,30}|(?:[ -]?[A-Z0-9]{4}){3,7}(?:[ -]?[A-Z0-9]{1,2})?))\b/gi,
  // Even incomplete or mistyped card data is sensitive. Record the whole span before merging.
  /(?<!\w)\d(?:[\p{Zs}-]*\d){12,18}(?!\d)/gu,
  /(?<!\w)(?:\+\d{1,3}[-. ]?)?(?:\(\d{2,3}\)[-. ]?\d(?:[-. ]?\d){5,13}|\d(?:[-. ]?\d){8,13})(?!\w)/g,
];
const BEARER_RULE = RULES[1]!;
const PHONE_RULE = RULES.at(-1)!;
const CARD_RULE = RULES.at(-2)!;
const IBAN_RULE = RULES.at(-3)!;
const DNI_RULE = RULES.at(-4)!;
const RULES_LEN = RULES.length;
const MAX_DECODE_PASSES = 4;
const PERCENT_SPAN_RE = /[^\s"'<>;,&]*%[0-9a-f]{2}[^\s"'<>;,&]*/gi;
const PERCENT_BYTE_RE = /^%[0-9a-f]{2}/i;

function decodeOnceWithOffsets(input: string, starts: number[], ends: number[]): { text: string; starts: number[]; ends: number[] } | undefined {
  let changed = false;
  let text = '';
  const nextStarts: number[] = [];
  const nextEnds: number[] = [];
  for (let i = 0; i < input.length; ) {
    if (input[i] === '%' && PERCENT_BYTE_RE.test(input.slice(i, i + 3))) {
      let end = i;
      while (PERCENT_BYTE_RE.test(input.slice(end, end + 3))) end += 3;
      const slice = input.slice(i, end);
      try {
        const decoded = decodeURIComponent(slice);
        if (decoded !== slice) {
          changed = true;
          const origStart = starts[i]!;
          const origEnd = ends[end - 1]!;
          for (let j = 0; j < decoded.length; j++) {
            nextStarts.push(origStart);
            nextEnds.push(origEnd);
          }
          text += decoded;
          i = end;
          continue;
        }
      } catch {
        const code = parseInt(input.slice(i + 1, i + 3), 16);
        if (code < 0x80) {
          changed = true;
          text += String.fromCharCode(code);
          nextStarts.push(starts[i]!);
          nextEnds.push(ends[i + 2]!);
          i += 3;
          continue;
        }
      }
    }
    text += input[i];
    nextStarts.push(starts[i]!);
    nextEnds.push(ends[i]!);
    i++;
  }
  return changed ? { text, starts: nextStarts, ends: nextEnds } : undefined;
}

function matchDecodedPercentSpans(
  text: string,
  knownSecrets: readonly string[],
  scopedSecrets: readonly string[],
  includePatterns: boolean,
  matches: Match[],
): void {
  if (!text.includes('%')) return;
  const secrets = [...knownSecrets, ...scopedSecrets].filter(secret => secret.length >= 4);
  for (const span of text.matchAll(PERCENT_SPAN_RE)) {
    const raw = span[0];
    if (raw.length > 4096) continue;
    const base = span.index;
    let layer = {
      text: raw,
      starts: Array.from({ length: raw.length }, (_, i) => i),
      ends: Array.from({ length: raw.length }, (_, i) => i + 1),
    };
    for (let pass = 0; pass < MAX_DECODE_PASSES; pass++) {
      const next = decodeOnceWithOffsets(layer.text, layer.starts, layer.ends);
      if (!next) break;
      layer = next;
      const plusDecoded = layer.text.includes('+') ? layer.text.replaceAll('+', ' ') : layer.text;
      for (const secret of secrets) {
        for (const candidate of plusDecoded === layer.text ? [layer.text] : [layer.text, plusDecoded]) {
          for (let index = candidate.indexOf(secret); index !== -1; index = candidate.indexOf(secret, index + 1)) {
            matches.push({ start: base + layer.starts[index]!, end: base + layer.ends[index + secret.length - 1]! });
          }
        }
      }
      if (includePatterns && /bearer/i.test(layer.text)) {
        for (const match of layer.text.matchAll(BEARER_RULE)) {
          const value = match[1]!;
          const start = match.index + match[0].length - value.length;
          matches.push({ start: base + layer.starts[start]!, end: base + layer.ends[start + value.length - 1]! });
        }
      }
    }
  }
}

const UNDATED_RE = /(?<!\d)(?:19|20)\d{2}([-/.])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?!\d)|(?<!\d)(?:0[1-9]|[12]\d|3[01])([./-])(?:0[1-9]|1[0-2])\2(?:19|20)\d{2}(?!\d)|(?<!\d)20\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])[-_T]?(?:[01]\d|2[0-3])[0-5]\d(?:[0-5]\d)?(?!\d)/g;
const UUID_RE = /(?<![0-9a-f])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![0-9a-f])/gi;
// Only the final filename segment of an image address is exempt from phone/card matching (listing photos use long numeric ids);
// subdomains and earlier path segments can still hold real phone or card numbers.
const IMAGE_PATH_RE = /https?:\/\/[^\s"'<>?#\\]*\/([^\s"'<>?#\\/]+\.(?:jpe?g|png|webp|avif|gif))(?![\w./-])/gi;
const HASH32_RE = /\b[0-9a-f]{32}\b/g;
const HTML_TAG_RE = /<\/(?:p|div|t[dh]|d[dt]|li|span|label)>/i;
const PHONE_CELL_HINT = /tel|tlf|tfno|m[oó]vil|phone|mobile|fax|whatsapp/i;
const FAST_STRUCT_RE = /[\n|\t=:<[]/;
const FAST_TOKEN_RE = /[A-Za-z0-9_/+=-]{16,}/;
const FAST_KEYWORDS_RE = /(?:pass|pw|contrase|secret|token|key|auth|cred|totp|bearer|clave|otp|cv[vc]|pin|c[oó]dig|code|aws|akia|asia|frase|seed|recov|mnem|backup|pasap|passport|tel|tlf|tfno|m[oó]vil|phone|mobile|fax|whatsapp|jwt|sid|sess|saml|nonce|sig|ticket|state|usa|use|introduc|escrib|teclea|enter|kennwort|passwort|sk_|pk_|gh[pousr]_|xox|aiza)/i;
const FAST_SEVEN_DIGITS_RE = /(?:\D*\d){7}/;
const FAST_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function redactSensitive(text: string, replace: (value: string) => string,
  knownSecrets: readonly string[] = [], scopedSecrets: readonly string[] = [], includePatterns = true): string {
  if (!text) return text;
  if (knownSecrets.length === 0 && scopedSecrets.length === 0) {
    if (!includePatterns) return text;
    if (text.length < 160 && !FAST_STRUCT_RE.test(text) && !FAST_TOKEN_RE.test(text) && !FAST_KEYWORDS_RE.test(text)
      && (FAST_ISO_DATE_RE.test(text) || !FAST_SEVEN_DIGITS_RE.test(text))) {
      return text;
    }
  }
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
  if (knownSecrets.length > 0 || scopedSecrets.length > 0) {
    if (text.includes('+')) {
      const plusDecoded = text.replaceAll('+', ' ');
      for (const secret of [...knownSecrets, ...scopedSecrets]) {
        if (secret.length < 4 || !secret.includes(' ')) continue;
        for (let index = plusDecoded.indexOf(secret); index !== -1; index = plusDecoded.indexOf(secret, index + 1)) record(index, secret);
      }
    }
  }
  if (text.includes('%') && (includePatterns || knownSecrets.length > 0 || scopedSecrets.length > 0)) {
    matchDecodedPercentSpans(text, knownSecrets, scopedSecrets, includePatterns, matches);
  }
  // Pages write numbers with no-break spaces and hyphens. One character for another keeps every position.
  const plain = text.replace(/\p{Zs}/gu, ' ').replace(/[\u2010-\u2015\u2212]/g, '-');
  // Found by a tester on 2026-12-23: "Factura 4 2026-01-05" lost its number and its date. The number rules read the text
  // without its dates, so a phone or card beside one is still found whole.
  const undated = plain.replace(UNDATED_RE, date => '\0'.repeat(date.length));
  // A digit run inside a UUID (plan and recipe ids) is not a phone or card number; a whole UUID after token= still is.
  const uuids = [...text.matchAll(UUID_RE)];
  // One UUID in eighteen starts like an IBAN, two letters and two digits: the windows of that agent went missing.
  const unidentified = plain.replace(UUID_RE, id => '\0'.repeat(id.length))
    // So does a file hash, and no account number is 32 long with only these letters.
    .replace(HASH32_RE, hash => '\0'.repeat(32));
  const images = [...plain.matchAll(IMAGE_PATH_RE)].map(match => {
    const filename = match[1]!;
    const start = match.index + match[0].length - filename.length;
    return { start, end: start + filename.length };
  });
  const html = includePatterns && HTML_TAG_RE.test(text) ? readableHtml(text) : undefined;
  const rows = html?.replace(/\p{Zs}/gu, ' ');
  for (let ruleIndex = 0; includePatterns && ruleIndex < RULES_LEN; ruleIndex++) {
    const rule = RULES[ruleIndex]!;
    const source = rule === IBAN_RULE ? unidentified : ruleIndex >= RULES_LEN - 2 ? undated : plain;
    // Numbers read the same in the source. What stands beside a label does not.
    for (const match of [...source.matchAll(rule), ...(rows && (rule === CARD_RULE || ruleIndex < RULES_LEN - 4) ? rows.matchAll(rule) : [])]) {
      const value = (rule === DNI_RULE ? undefined : match[1]) ?? match[0];
      const start = match.index + match[0].length - value.length;
      // Cells and tags apart, only its check digit makes one card of them.
      if (rule === CARD_RULE && match.input === rows && !luhn(value.replace(/\D/g, ''))) continue;
      if (uuids.some(id => start >= id.index && start + value.length <= id.index + id[0].length && value.length < id[0].length)) continue;
      // "12.345.678 y gastos": after a space, a small letter is a word unless it is the check letter of the number.
      if (rule === DNI_RULE && / (?:[a-z]$|\d)/.test(value) && !checkLetter(value)) continue;
      // "FY26 plan will grow fast": every account number is mostly digits.
      if (rule === IBAN_RULE && value.slice(4).replace(/\D/g, '').length < 6) continue;
      if ((rule === PHONE_RULE || rule === CARD_RULE) && match.input !== rows
        && images.some(span => start >= span.start && start + value.length <= span.end)) continue;
      if ((rule === PHONE_RULE || rule === CARD_RULE) && (notPhone(value) || notPersonal(value, plain.slice(start + value.length, start + value.length + 9), plain.slice(Math.max(0, start - 24), start)))) continue;
      // "F-2026000123", "Referencia ABC-998877665": the letters before the hyphen say it is a reference.
      if (rule === PHONE_RULE && /(?<![\p{L}\d])(?!(?:tel|telf|tlf|tfno|tlfno|m[oó]v|m[oó]vil|fax|phone|mobile|n?u?ss|dni|t|m)-)\p{L}{1,5}-$/iu.test(plain.slice(Math.max(0, start - 7), start))) continue;
      // "Pedido 123456789", unless it reads as a phone.
      if (rule === PHONE_RULE && /^\d{9,12}$/.test(value) && !/^[6-9]\d{8}$/.test(value) && /(?<!\p{L})(?:pedido|referencia|ref|factura|expediente|albar[aá]n|order(?:[ _-]?id)?|invoice|reference|env[ií]o|seguimiento|localizador|tracking|seur|correos|mrw|gls|dhl|ups|fedex)\.?(?: (?:n[ºo.°]*|number|num\.?))?[ :#"]{1,4}$/iu.test(plain.slice(Math.max(0, start - 24), start))) continue;
      // Found by the tester on 2026-12-24: "100234567" under "Pedido" or "700000000" under "Unidades". No phone of nine digits
      // starts with 1 to 5 here, or ends in so many zeros, unless its label or its column says so.
      if (rule === PHONE_RULE && /^(?:[1-5]\d{8}|\d{3}0{6})$/.test(value) && !/(?:tel[eé]?f?(?:ono)?|tlfn?o?|tfno|m[oó]vil|phone|mobile|fax|whatsapp)\W{0,6}$/iu.test(plain.slice(Math.max(0, start - 20), start))) continue;
      // A file number, "612345678/2026" or "2026-000123456".
      if (rule === PHONE_RULE && /^\/(?:19|20)\d{2}(?!\d)/.test(plain.slice(start + value.length, start + value.length + 6))) continue;
      if ((rule === PHONE_RULE || rule === CARD_RULE) && /^(?:19|20)\d{2}-0\d+$/.test(value)) continue;
      // And "2026/000045678".
      if (rule === PHONE_RULE && /(?<!\d)(?:19|20)\d{2}\/$/.test(plain.slice(Math.max(0, start - 6), start)) && /^0\d+$/.test(value)) continue;
      // "25.000–30.000", "25000-30000" and "2019–2020 2021" are ranges of amounts and years.
      if (rule === PHONE_RULE && /^(?:\d{1,3}(?:\.\d{3})+-\d{1,3}(?:\.\d{3})+|[1-9]\d{2,4}00-[1-9]\d{2,4}00|(?:19|20)\d{2}(?:[- ](?:19|20)\d{2})+)$/.test(value)) continue;
      // Found in the real phase on 2026-12-19: Packagist download counts ("308 726 432") looked like phones. Thousands
      // groups of three that start with 1-5 are counts; Spanish phones start with 6-9 and stay hidden.
      if (rule === PHONE_RULE && !/^34 [6-9]/.test(value) && /^[1-5]\d{0,2}([ .,])\d{3}(?:\1\d{3})+$/.test(value)) continue;
      if (value !== match[0] && (value.startsWith('"') || value.startsWith("'")) && value.endsWith(value[0]!)) {
        if (value.length > 2) record(start + 1, value.slice(1, -1));
      } else {
        record(start, value);
      }
    }
  }
  if (includePatterns) matches.push(...nestedSecrets(text), ...splitValues(text), ...looseKeys(text), ...cellAccounts(text), ...lineAccounts(text), ...secretCells(text), ...secretCells(text, PHONE_CELL_HINT, phoneColumns, phoneCell), ...(html ? secretCells(html) : []));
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
    const value = text.slice(match.start, match.end), hidden = replace(value);
    // A bare number in JSON ("pin":4821) needs quotes once it is a word, or the JSON no longer parses.
    const bare = /^\d+$/.test(value) && /"\s*:\s*$/.test(text.slice(Math.max(0, match.start - 8), match.start)) && /^\s*[,}]/.test(text.slice(match.end, match.end + 8));
    output += text.slice(cursor, match.start) + (bare && hidden !== value ? JSON.stringify(hidden) : hidden);
    cursor = match.end;
  }
  return output + text.slice(cursor);
}
