const placeholder = /(?<!\{)\{\{\s*(today|month_end)\s*(?:([+-])\s*(\d{1,4})\s*([dmy]))?\s*(?::([^{}]{1,40}))?\}\}(?!\})/gi;
// Year, month and day marks, the Spanish «de» and anything that is not a letter.
const knownFormat = /^(?:yyyy|yy|MM|dd|(?<!\p{L})de(?!\p{L})|[^\p{L}])+$/iu;

export const RELATIVE_DATE_HELP = 'write a date that moves as {{today}}, {{today-1d}}, {{today-1m:yyyy-MM}} (last month), {{today-1m:yyyy-MM-01}} (its first day) or {{month_end-1m:dd/MM/yyyy}} (its last day)';

/** "{{today-1m:yyyy-MM}}" in a value becomes a date in local time at each run. Anything else stays as it is, and unknownDate tells it. */
export function relativeDates(text: string, now = new Date()): string {
  return text.replace(placeholder, (match, base: string, sign: string | undefined, count: string | undefined, unit: string | undefined, format: string = 'yyyy-MM-dd') => {
    if (!knownFormat.test(format)) return match;
    base = base.toLowerCase(); unit = unit?.toLowerCase();
    const move = sign ? Number(`${sign}${count}`) : 0;
    let year = now.getFullYear(), month = now.getMonth(), day = now.getDate();
    if (unit === 'y') year += move;
    if (unit === 'm') month += move;
    // The 31st less one month is the last day of the month before, never the 1st or the 3rd of this one.
    const last = new Date(year, month + 1, 0).getDate();
    day = base === 'month_end' ? last : Math.min(day, last);
    if (unit === 'd') day += move;
    const date = new Date(year, month, day, 12);
    const pad = (value: number) => String(value).padStart(2, '0');
    return format.trim().replace(/yyyy|yy|MM|dd/gi, part => part.length === 4 ? String(date.getFullYear()) : /y/i.test(part) ? pad(date.getFullYear() % 100) : /m/i.test(part) ? pad(date.getMonth() + 1) : pad(date.getDate()));
  });
}

/** Found by the tester on 2026-12-24: "{{ayer}}" and "{{today-1m" reached the site as they were written, and the run counted as good.
 * Text for a template, such as "Hola {{nombre}}", is not a date and goes through. */
export function unknownDate(resolved: string): boolean {
  return /\{\{\s*(?:today|month_end)|^\s*\{\{[^{}]*\}*\s*$/i.test(resolved);
}
