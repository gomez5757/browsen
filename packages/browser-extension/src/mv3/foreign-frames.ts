/**
 * Chrome will not let one extension debug a page that holds another extension's frame, such as
 * a password manager's "save login" bar: it drops the debugger as soon as the frame loads. In the
 * agent's own tabs those frames are removed, now and whenever they appear later.
 */

/** Runs in the page: removes other extensions' frames, closed shadow roots included, and keeps watching. */
function guardFrames(own: string): number {
  const scope = globalThis as typeof globalThis & { __browsenFrameGuard?: boolean };
  let removed = 0;
  const foreign = (el: Element) => /^(IFRAME|FRAME|EMBED|OBJECT)$/.test(el.tagName)
    && /^chrome-extension:\/\//.test(el.getAttribute('src') ?? el.getAttribute('data') ?? '')
    && !(el.getAttribute('src') ?? el.getAttribute('data') ?? '').startsWith(own);
  const watched = new WeakSet<Node>();
  const sweep = (root: Document | ShadowRoot | Element) => {
    if (root instanceof Element) {
      if (foreign(root)) { root.remove(); removed++; return; }
      // An added element may itself be the host of a (closed) shadow root.
      const own = chrome.dom?.openOrClosedShadowRoot?.(root as HTMLElement) ?? root.shadowRoot;
      if (own) { sweep(own); watch(own); }
    }
    for (const el of root.querySelectorAll('*')) {
      if (foreign(el)) { el.remove(); removed++; continue; }
      const shadow = chrome.dom?.openOrClosedShadowRoot?.(el as HTMLElement) ?? el.shadowRoot;
      if (shadow) { sweep(shadow); watch(shadow); }
    }
  };
  const observer = new MutationObserver(records => {
    for (const record of records) {
      for (const node of record.addedNodes) if (node instanceof Element) sweep(node);
      // A frame's address can be set after it is added.
      if (record.type === 'attributes' && record.target instanceof Element && foreign(record.target)) record.target.remove();
    }
  });
  const watch = (root: Node) => {
    if (watched.has(root)) return;
    watched.add(root);
    observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data'] });
  };
  sweep(document);
  if (!scope.__browsenFrameGuard) {
    scope.__browsenFrameGuard = true;
    watch(document);
  }
  return removed;
}

/** Removes and keeps removing other extensions' frames in a tab; returns how many were removed now. */
export async function guardForeignFrames(tabId: number, frameId?: number): Promise<number> {
  const results = await chrome.scripting.executeScript({
    target: frameId === undefined ? { tabId, allFrames: true } : { tabId, frameIds: [frameId] },
    injectImmediately: true,
    args: [chrome.runtime.getURL('')],
    func: guardFrames,
  }).catch(() => []);
  return results.reduce((sum, frame) => sum + (Number(frame.result) || 0), 0);
}
