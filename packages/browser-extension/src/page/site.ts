type Guard = { acting: boolean; stopped: boolean | 'draft'; link?: string | undefined; kept?: unknown; draft?: boolean | undefined; pressed: number; user: number; timer?: ReturnType<typeof setTimeout>; remove(): void };

/**
 * Runs in the page's own world while the agent acts on a tab the user shared. It stops the moves to another site that no
 * request shows: history steps, about:blank, or an address answered by the site's service worker. navigation.entries()
 * only lists this site's stretch of the history. A page may also move a moment after the action, so it stays five
 * seconds more. The user's own links and buttons always pass: 'press' says the agent is about to click or type, so what follows within
 * a second is its doing and whether something written would be lost (see leavePage, which sees every frame), and what follows a press of the user within five seconds is the user's. Returns whether it stopped a move since the last call,
 * or 'draft' when a link or a button the agent pressed would have dropped what is written on the page: many pages give no warning.
 */
export function siteGuard(acting: boolean | 'press', draft?: boolean): boolean | 'draft' {
  // New documents get it in every frame, and only the page itself is kept.
  if (window.top !== window) return false;
  const key = Symbol.for('browsen'), h = history as unknown as Record<string | symbol, unknown>;
  const nav = (window as unknown as { navigation: EventTarget & { entries(): unknown[]; currentEntry: { index: number } } }).navigation;
  let guard = h[key] as Guard | undefined;
  if (!guard) {
    const steps: [string, number?][] = [['go'], ['back', -1], ['forward', 1]];
    // What the page keeps in the browser. When it cannot be read, nothing equals it.
    const store = () => { try { return JSON.stringify([localStorage, sessionStorage]) + document.cookie; } catch { return NaN; } };
    // The capture phase comes first, so what the page does with the click is still to be seen.
    const onClick = (e: Event) => {
      guard!.kept = undefined;
      if (e.type === 'submit') return;
      // A link drawn inside an SVG keeps its address in an object, as the page wrote it.
      const href = (e.composedPath() as (HTMLAnchorElement | SVGAElement)[]).find(n => /^(?:a|area)$/.test(n.localName))?.href;
      guard!.link = typeof href === 'object' ? new URL(href.baseVal, location.href).href : href;
      // A button whose own handler leaves at once, sending no form and keeping nothing, has saved nothing.
      if (performance.now() - guard!.pressed < 1000) { guard!.kept = store(); setTimeout(() => { guard!.kept = undefined; }); }
    };
    const onMove = (event: Event) => {
      const e = event as Event & { downloadRequest?: string | null; formData?: FormData | null; userInitiated: boolean; destination: { url: string; sameDocument?: boolean } };
      if (!e.cancelable || typeof e.downloadRequest === 'string' || /^(?:mailto|tel|sms):/.test(e.destination.url) || ((e.userInitiated || (guard!.user > guard!.pressed && performance.now() - guard!.user < 5000)) && !(guard!.acting && performance.now() - guard!.pressed < 1000))) return;
      const same = new URL(e.destination.url).origin === location.origin;
      if (same && (e.destination.sameDocument || e.formData || performance.now() - guard!.pressed > 1000 || (e.destination.url !== guard!.link && guard!.kept !== store()) || !guard!.draft)) return;
      e.preventDefault();
      guard!.stopped = same ? 'draft' : true;
    };
    for (const [name, fixed] of steps) h[name] = (delta?: number) => {
      const by = fixed ?? (Math.trunc(Number(delta)) || 0);
      if (by && history.length > 1 && !nav.entries()[nav.currentEntry.index + by]) guard!.stopped = true;
      else History.prototype.go.call(history, by);
    };
    // A real press that the agent did not announce is the user's.
    // A button may ask its server before it leaves: Chrome too gives a press five seconds. Typing is not asking to leave.
    const onPress = (e: Event) => { if (e.isTrusted && ([undefined, 'Enter'].includes((e as KeyboardEvent).key) || ((e as KeyboardEvent).key === ' ' && !(e.composedPath()[0] as HTMLElement).matches('input:not([type=checkbox],[type=radio],[type=submit],[type=button]),textarea,[contenteditable],[contenteditable] *'))) && performance.now() - guard!.pressed >= 1000) guard!.user = performance.now(); };
    const inputs = ['pointerdown', 'pointerup', 'keydown'];
    for (const name of inputs) window.addEventListener(name, onPress, true);
    // A list or a field may leave as soon as it changes.
    const acts = ['click', 'submit', 'input', 'change'];
    for (const name of acts) window.addEventListener(name, onClick, true);
    nav.addEventListener('navigate', onMove);
    // The user may have pressed just before the agent started.
    const before = navigator.userActivation?.isActive ? performance.now() : -Infinity;
    guard = h[key] = { acting: !!acting, stopped: false, pressed: -Infinity, user: before, remove() {
      for (const [name] of steps) delete h[name];
      delete h[key];
      for (const name of inputs) window.removeEventListener(name, onPress, true);
      for (const name of acts) window.removeEventListener(name, onClick, true);
      nav.removeEventListener('navigate', onMove);
    } };
  }
  if (acting === 'press') { guard.pressed = performance.now(); guard.draft = draft ?? guard.draft; return false; }
  const { stopped } = guard;
  guard.stopped = false;
  guard.acting = acting;
  clearTimeout(guard.timer);
  // The long limit only matters if the call never came to say it ended.
  guard.timer = setTimeout(guard.remove, acting ? 180_000 : 5000);
  return stopped;
}
