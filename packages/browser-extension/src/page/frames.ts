// Packaged as page/frames.js and injected with chrome.scripting into the extension's own world, in every frame.

/** Removes the frames other extensions put in the page, which keep the debugger out, and those added later. */
export function guardFrames(own: string): number {
  const g = globalThis as typeof globalThis & { __browsenFrameGuard?: boolean }, watched = new WeakSet<Node>();
  let removed = 0;
  const foreign = (e: Element) => {
    const u = e.getAttribute('src') ?? e.getAttribute('data') ?? '';
    return /^(?:I?FRAME|EMBED|OBJECT)$/.test(e.tagName) && u.startsWith('chrome-extension://') && !u.startsWith(own);
  };
  const check = (e: Element) => {
    if (foreign(e)) { e.remove(); removed++; return true; }
    // Chrome throws for a drawing, and the sweep ended there.
    const s = (e instanceof HTMLElement ? chrome.dom?.openOrClosedShadowRoot?.(e) : null) ?? e.shadowRoot;
    if (s) { sweep(s); watch(s); }
  };
  const sweep = (r: Document | ShadowRoot | Element) => {
    if (r instanceof Element && check(r)) return;
    for (const e of r.querySelectorAll('*')) check(e);
  };
  const obs = new MutationObserver(recs => {
    for (const r of recs) {
      for (const n of r.addedNodes) if (n instanceof Element) sweep(n);
      if (r.type === 'attributes' && r.target instanceof Element && foreign(r.target)) r.target.remove();
    }
  });
  const watch = (r: Node) => { if (!watched.has(r)) { watched.add(r); obs.observe(r, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data'] }); } };
  sweep(document);
  if (!g.__browsenFrameGuard) { g.__browsenFrameGuard = true; watch(document); }
  return removed;
}

/** Whether the page would ask before leaving, or holds something the user wrote in a tab they shared. With force null, only the second. */
export function leavePage(force: boolean | null, shared: boolean): boolean {
  // Chrome never asks for a page nobody touched.
  if (navigator.userActivation?.hasBeenActive === false) return false;
  // Many pages drop what the user wrote without a word: long texts and forms begun, not a search or a filter.
  const draft = () => {
    // Components keep their fields in a tree of their own, and an editor often lives in a frame.
    const roots: (Document | ShadowRoot)[] = [document];
    for (const root of roots) for (const e of root.querySelectorAll<HTMLElement>('*')) {
      if (!e.namespaceURI?.endsWith('xhtml')) continue;
      const inside = chrome.dom?.openOrClosedShadowRoot?.(e) ?? e.shadowRoot ?? (e.localName === 'iframe' ? (e as HTMLIFrameElement).contentDocument : null);
      if (inside) roots.push(inside);
    }
    const all = <T extends Element>(what: string) => roots.flatMap(root => [...root.querySelectorAll<T>(what)]);
    const search = (e: Element) => !!e.closest('search,[role=search]');
    const fields = all<HTMLInputElement>('textarea,input:not([type=search],[role])').filter(e => /^(?:textarea|text|email|tel|url|password)$/.test(e.type) && e.value.trim()
      && (e.matches(':user-valid,:user-invalid') || (e === (e.getRootNode() as Document).activeElement && e.value !== e.defaultValue)) && !search(e)
      // A search box that says so only in its name or its label.
      && (e.type === 'textarea' || ![e.name, e.id].some(n => /^[qs]$/i.test(n))
        && !/(?<!re)search|query|busc|b[uú]squeda|filt[er]r?|recherch|\bsuch\B/i.test([e.name, e.id, e.placeholder, e.ariaLabel, ...[...e.labels ?? []].map(l => l.textContent)].join(' '))));
    return fields.some(e => e.type === 'textarea' || e.value.length > 20 || (/\p{L}/u.test(e.value) && fields.some(o => o !== e && o.form && o.form === e.form)))
      // A rich editor does not tell who wrote its text.
      || [...all<HTMLElement>('[contenteditable]').filter(e => e.isContentEditable && !e.matches('[role=combobox],[role=searchbox]') && !search(e)),
        ...roots.flatMap(root => (root as Document).designMode === 'on' ? (root as Document).body ?? [] : [])].some(e => e.innerText.trim().length > 20);
  };
  if (shared && draft()) return true;
  if (force === null) return false;
  const e = document.createEvent('BeforeUnloadEvent');
  e.initEvent('beforeunload', false, true);
  window.dispatchEvent(e);
  if (!e.defaultPrevented && !e.returnValue) return false;
  // Reopening the document drops the listeners of every world; nothing else silences the page's own.
  if (force) document.open();
  return !force;
}
