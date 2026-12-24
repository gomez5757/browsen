/** Searches run here, on the text the agent may see. In the page they confirmed a hidden PIN to whoever tried its digits. */
const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().normalize('NFC').replace(/\s+/g, ' ');

function excerpt(line: string, folded: string, needles: string[]): string {
  if (line.length <= 300) return line;
  const spans: [number, number][] = [];
  // Folding drops marks and spaces, so a place in the folded line is further on in the real one.
  const real = (at: number) => {
    let low = 0, high = line.length;
    if (folded.length === high) return at;
    while (low < high) { const middle = (low + high) >> 1; if (fold(line.slice(0, middle)).length < at) low = middle + 1; else high = middle; }
    return low;
  };
  for (const needle of needles) {
    for (let at = folded.indexOf(needle); at !== -1 && spans.length < 20; at = folded.indexOf(needle, at + needle.length)) {
      spans.push([Math.max(0, real(at) - 120), Math.min(line.length, real(at + needle.length) + 120)]);
    }
  }
  if (!spans.length) return line.slice(0, 300) + '…';
  spans.sort((a, b) => a[0] - b[0]);
  const merged: [number, number][] = [];
  for (const span of spans) {
    const last = merged.at(-1);
    if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]); else merged.push(span);
  }
  return merged.map(([from, to]) => (from > 0 ? '…' : '') + line.slice(from, to) + (to < line.length ? '…' : '')).join(' ');
}

/** The matching lines with one line of context. Without the exact phrase, lines holding all its words match. */
export function searchLines(text: string, query: string): { text: string; matches: number } {
  const lines = text.split('\n').filter(line => line.trim()), folded = lines.map(fold), phrase = fold(query).trim();
  const words = phrase.split(' ').filter(Boolean);
  let needles = [phrase], hits = folded.flatMap((line, index) => line.includes(phrase) ? [index] : []);
  if (!hits.length && words.length > 1) { needles = words; hits = folded.flatMap((line, index) => words.every(word => line.includes(word)) ? [index] : []); }
  const found = new Set(hits), keep = new Set(hits.flatMap(index => [index - 1, index, index + 1]).filter(index => index >= 0 && index < lines.length));
  const out: string[] = [];
  let last = -1;
  for (const index of [...keep].sort((a, b) => a - b)) {
    if (out.length && index > last + 1) out.push('…');
    out.push(excerpt(lines[index]!, folded[index]!, found.has(index) ? needles : []));
    last = index;
  }
  return { text: out.join('\n'), matches: hits.length };
}

/** A filter such as "€" finds prices alone: what names each one goes with it. */
export function nameBareLines(text: string, whole: string): string {
  const all = whole.split('\n').filter(line => line.trim());
  const bare = (line: string) => !/\p{L}{3}/u.test(line.replace(/\b(?:eur|usd|gbp|iva|vat)\b/gi, ''));
  // Found by the tester on 2026-12-24: the numbers of the lines the filter left out belong to no control, or to another one.
  const name = (line: string) => line.replace(/^(\s*)\[e\d+\] /, '$1');
  const times = new Map<string, number>();
  for (const line of all) times.set(name(line), (times.get(name(line)) ?? 0) + 1);
  // A link on every card, as "Download" is, names nothing.
  const title = (line = '') => !bare(name(line)) && (/^\s*#{1,6} /.test(line) || /^\s*link "/.test(name(line)) && times.get(name(line))! < 4);
  // The button or the repeated link that closes the card before.
  const ends = (line: string) => /^\s*(?:button "|\(\+|link ")/.test(name(line)) && !title(line);
  let at = 0;
  const lines = text.split('\n').map(line => {
    const found = line.trim() ? all.indexOf(line, at) : -1, before = found < 0 ? [] : all.slice(Math.max(at, found - 4), found);
    if (found >= 0) at = found + 1;
    return { line, before, alone: found >= 0 && bare(line), near: before.map(title).lastIndexOf(true), next: found < 0 ? undefined : all[found + 1] };
  });
  // Some shops write every price before its title.
  const alone = lines.filter(item => item.alone), first = alone.filter(item => title(item.next)).length > alone.filter(item => item.near >= 0).length;
  return lines.flatMap(({ line, before, alone, near, next }) => {
    if (!alone) return [line];
    if (first && title(next)) return [line, name(next!)];
    const names = before.slice(near >= 0 ? near : Math.max(before.map(ends).lastIndexOf(true) + 1, before.length - 3));
    return [...names.some(item => !bare(item)) ? names.map(name) : [], line];
  }).join('\n');
}

/** A line of the tree that matched only by what is now hidden is not a match. */
export function keepVisibleMatches(text: string, filter: string): string {
  const needle = fold(filter).trim();
  return text.split('\n').filter(line => !line.includes('[REDACTED]') || fold(line).includes(needle)).join('\n');
}
