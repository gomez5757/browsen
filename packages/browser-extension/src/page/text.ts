/** Whether that step of the history stays in the document on screen. */
export function staysHere(offset: number): boolean {
  const { navigation } = window as unknown as { navigation: { entries(): { sameDocument: boolean }[]; currentEntry: { index: number } } };
  return !!navigation.entries()[navigation.currentEntry.index + offset]?.sameDocument;
}

export function pageHeading(typed: string[] = []): (string | null)[] {
  // A heading that repeats what was typed changes with it, so it proves nothing about another run.
  const plain = (s: string, gap = '') => s.normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, gap);
  const values = typed.map(v => plain(v)).filter(Boolean);
  return [document.querySelector<HTMLElement>('h1,[role=heading][aria-level="1"]')?.innerText, document.title].map(s => s?.trim().slice(0, 500) || '')
    .map(s => values.some(v => v.length > 3 ? plain(s).includes(v) : ` ${plain(s, ' ')} `.includes(` ${v} `)) ? null : s);
}

/** The text on screen of one document. innerText leaves out what open shadow roots draw, so it is read apart. */
export function frameText(title: boolean): string {
  // A frame that is not drawn has no size.
  if (window.top !== window && (!innerWidth || !innerHeight || window.frameElement?.checkVisibility({ visibilityProperty: true }) === false)) return '';
  const out: string[] = title ? [document.title] : [];
  const shown = (e: Element | null): boolean => {
    if (!e || getComputedStyle(e).display !== 'contents') return !e || e.checkVisibility();
    return shown(e.parentElement ?? (e.getRootNode() as ShadowRoot).host ?? null);
  };
  const read = (root: ParentNode & Node) => {
    const drawn = getComputedStyle((root as ShadowRoot).host ?? root).visibility !== 'hidden';
    for (const n of root.childNodes) {
      if (n.nodeType === 3 && drawn) out.push(n.nodeValue ?? '');
      if (n.nodeType !== 1 || /^(?:STYLE|SCRIPT|TEMPLATE)$/.test((n as Element).tagName)) continue;
      const e = n as HTMLElement;
      // Hidden elements answer innerText with all their text.
      if (e.checkVisibility()) out.push(e.innerText ?? '');
      else if (getComputedStyle(e).display === 'contents' && !(e as HTMLSlotElement).assignedNodes?.().length) read(e);
    }
  };
  const hosts = (root: ParentNode) => {
    for (const { shadowRoot: s } of root.querySelectorAll('*')) if (s) { if (shown(s.host)) read(s); hosts(s); }
  };
  if (document.body) { out.push(document.body.innerText); hosts(document); }
  return out.join('\n');
}

/** Tells whether a text of the page is a secret by its value. The worker passes its own rules. */
export function screenshotMatcher(luhn: (digits: string) => boolean, real: (id: string) => boolean, compactId: RegExp, cardRun: RegExp, ids: RegExp, pattern: RegExp, ignorable: RegExp) {
  return (raw: string): boolean => {
    const value = raw.replace(ignorable, '').trim();
    return pattern.test(value) || (compactId.test(value.replace(/[\s-]/g, '')) && real(value)) || (value.match(ids) ?? []).some(real)
      || (value.match(cardRun) ?? []).some(card => luhn(card.replace(/[ -]/g, '')));
  };
}
