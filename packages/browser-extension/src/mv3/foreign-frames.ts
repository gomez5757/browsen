function guardFrames(own: string): number {
  const g = globalThis as typeof globalThis & { __browsenFrameGuard?: boolean }, watched = new WeakSet<Node>();
  let removed = 0;
  const foreign = (e: Element) => {
    const u = e.getAttribute('src') ?? e.getAttribute('data') ?? '';
    return /^(?:I?FRAME|EMBED|OBJECT)$/.test(e.tagName) && u.startsWith('chrome-extension://') && !u.startsWith(own);
  };
  const check = (e: Element) => {
    if (foreign(e)) { e.remove(); removed++; return true; }
    const s = chrome.dom?.openOrClosedShadowRoot?.(e as HTMLElement) ?? e.shadowRoot;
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

export async function guardForeignFrames(tabId: number, frameId?: number): Promise<number> {
  return (await chrome.scripting.executeScript({
    target: frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] },
    injectImmediately: true, args: [chrome.runtime.getURL('')], func: guardFrames,
  }).catch(() => [])).reduce((s, f) => s + (Number(f.result) || 0), 0);
}
