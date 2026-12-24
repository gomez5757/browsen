// Observe removals too: a surface may disappear between encoding and delivery.
export function checkRecording(pattern: string, stop: boolean) {
  const state = globalThis as typeof globalThis & { recordingGuard?: MutationObserver };
  const old = state.recordingGuard;
  old?.disconnect();
  delete state.recordingGuard;
  if (stop) return false;
  const opaque = new RegExp(pattern, 'i');
  const observer = new MutationObserver(records => {
    for (const r of records) for (const n of r.removedNodes) {
      if (n instanceof Element && (opaque.test(n.localName) || n.querySelector('canvas,video,iframe,frame') || n.shadowRoot)) {
        observer.disconnect();
        delete state.recordingGuard;
        return;
      }
    }
  });
  const clean = (root: Document | ShadowRoot): boolean => {
    observer.observe(root, { subtree: true, childList: true });
    for (const e of root.querySelectorAll('*')) {
      const shadow = e.shadowRoot ?? (/svg|Math/.test(e.namespaceURI ?? '') ? null : globalThis.chrome?.dom?.openOrClosedShadowRoot?.(e as HTMLElement));
      if (opaque.test(e.localName) || (shadow && !clean(shadow))) return false;
    }
    return true;
  };
  if (!clean(document)) { observer.disconnect(); return false; }
  state.recordingGuard = observer;
  return !!old;
}
