export function withinLink(link: string) {
  return [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].find(a => {
    try { return new URL(a.href, document.baseURI).pathname.includes(link); } catch { return false; }
  })?.closest('article,[role=article],li,[role=listitem],[role=row],tr,[role=dialog]') ?? null;
}

export function hiddenFileInputs(limit: number) {
  const walk = (r: Document | ShadowRoot): HTMLInputElement[] => [...r.querySelectorAll('*')].flatMap(e =>
    e.shadowRoot ? walk(e.shadowRoot)
      : (e as HTMLInputElement).type === 'file' && e.tagName === 'INPUT' && !e.checkVisibility({ visibilityProperty: true }) ? [e as HTMLInputElement] : []);
  const f = walk(document).slice(0, limit);
  return f.length ? f : null;
}

export function hiddenFileLabels(this: HTMLInputElement[]) {
  return this.map(e => (e.labels?.[0]?.innerText || e.getAttribute('aria-label') ||
    (e.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => (e.getRootNode() as Document | ShadowRoot).getElementById?.(id)?.textContent || '').join(' ').trim() ||
    e.title || e.name || e.id || '').trim());
}
