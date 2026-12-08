import { holdTab, releaseTab, send } from './cdp-session.js';

/** Isolated world that hosts the card, out of reach of the page's own scripts. */
const WORLD = 'browsen-handover';
const MARK = 'data-browsen-handover';

export interface CardText {
  title: string;
  text: string;
  agent?: string;
  origin?: string;
  done: string;
  cancel: string;
}

/**
 * Runs in the card world of every document of the tab. It draws a closed shadow root card in
 * the top-right corner, or beside the marked element with a ring around it, and reports the
 * button the user pressed through the CDP binding.
 */
function cardScript(binding: string, token: string, t: CardText, css: string): void {
  const g = globalThis as unknown as Record<string, ((payload: string) => void) | undefined>;
  const report = g[binding];
  if (typeof report !== 'function') return;
  const mount = () => {
    if (document.querySelector('browsen-handover')) return;
    const host = document.createElement('browsen-handover');
    const root = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = css;
    const card = document.createElement('div');
    card.className = 'card';
    card.setAttribute('role', 'alertdialog');
    card.setAttribute('aria-label', t.title);
    const line = (cls: string, text?: string) => {
      if (!text) return;
      const p = document.createElement('p');
      p.className = cls;
      p.textContent = text;
      card.append(p);
    };
    line('title', t.title);
    line('text', t.text);
    line('agent', t.agent);
    line('origin', t.origin);
    const row = document.createElement('div');
    row.className = 'row';
    for (const [cls, label, action] of [['done', t.done, 'done'], ['cancel', t.cancel, 'cancel']] as const) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = cls;
      button.textContent = label;
      button.addEventListener('pointerdown', event => event.preventDefault());
      button.addEventListener('click', event => {
        if (event.isTrusted) report(JSON.stringify({ token, action }));
      });
      row.append(button);
    }
    card.append(row);
    const ring = document.createElement('div');
    ring.className = 'ring';
    root.append(style, card, ring);
    const place = () => {
      if (!host.isConnected) return;
      const target = document.querySelector(`[${'data-browsen-handover'}="${token}"]`);
      const box = target?.getBoundingClientRect();
      const visible = box && box.width > 0 && box.height > 0 && box.bottom > 0 && box.top < innerHeight;
      ring.style.display = visible ? 'block' : 'none';
      if (visible) {
        Object.assign(ring.style, { top: `${box.top - 5}px`, left: `${box.left - 5}px`, width: `${box.width + 4}px`, height: `${box.height + 4}px` });
        // Beside the field when there is room, so the fields under it (the password) stay visible.
        const side = box.right + 16 + card.offsetWidth < innerWidth;
        const below = box.bottom + 12 + card.offsetHeight < innerHeight;
        const top = side ? Math.min(Math.max(8, box.top - 8), Math.max(8, innerHeight - card.offsetHeight - 8))
          : below ? box.bottom + 12 : Math.max(8, box.top - card.offsetHeight - 12);
        const left = side ? box.right + 16 : Math.min(Math.max(8, box.left), Math.max(8, innerWidth - card.offsetWidth - 8));
        Object.assign(card.style, { top: `${top}px`, left: `${left}px`, right: '' });
      } else {
        Object.assign(card.style, { top: '16px', right: '16px', left: '' });
      }
      requestAnimationFrame(place);
    };
    (document.body ?? document.documentElement).append(host);
    place();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true });
  else mount();
}

export interface CardHandle {
  close(): Promise<void>;
}

/**
 * Shows the card in the tab until `close`. It keeps the debugger attached so the card comes
 * back after every navigation; other Browsen actions on the tab share that attachment.
 * A permission request comes from a run that already holds the tab, so it reuses that attachment.
 */
export async function showHandoverCard(
  tabId: number, text: CardText, onAction: (action: 'done' | 'cancel') => void,
  point?: { backendNodeId: number }, inRun = false,
): Promise<CardHandle> {
  const css = await (await fetch(chrome.runtime.getURL('mv3/handover-card.css'))).text();
  const root = { tabId };
  const token = crypto.randomUUID().replace(/-/g, '');
  const binding = `__browsenHandover${token}`;
  const ownsAttach = !inRun && await holdTab(tabId);
  const onEvent = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (source.tabId !== tabId || source.sessionId || method !== 'Runtime.bindingCalled') return;
    const p = params as { name?: string; payload?: string } | undefined;
    if (p?.name !== binding) return;
    try {
      const { token: sent, action } = JSON.parse(p.payload ?? '') as { token?: string; action?: string };
      if (sent === token && (action === 'done' || action === 'cancel')) onAction(action);
    } catch { /* not ours */ }
  };
  chrome.debugger.onEvent.addListener(onEvent);
  let scriptId: string | undefined;
  try {
    await send(root, 'Runtime.enable');
    await send(root, 'Runtime.addBinding', { name: binding, executionContextName: WORLD });
    if (point) {
      const { object } = await send<{ object: { objectId?: string } }>(root, 'DOM.resolveNode', { backendNodeId: point.backendNodeId })
        .catch(() => ({ object: {} as { objectId?: string } }));
      if (object.objectId) {
        await send(root, 'Runtime.callFunctionOn', {
          objectId: object.objectId, arguments: [{ value: MARK }, { value: token }],
          functionDeclaration: 'function (name, token) { this.setAttribute(name, token); }',
        }).catch(() => undefined);
      }
    }
    const source = `(${cardScript.toString()})(${[binding, token, text, css].map(value => JSON.stringify(value)).join(',')});`;
    ({ identifier: scriptId } = await send<{ identifier: string }>(root, 'Page.addScriptToEvaluateOnNewDocument', {
      source, worldName: WORLD, runImmediately: true,
    }));
  } catch (error) {
    chrome.debugger.onEvent.removeListener(onEvent);
    if (!inRun) await releaseTab(tabId, ownsAttach);
    throw error;
  }
  let closed = false;
  return {
    async close() {
      if (closed) return;
      closed = true;
      chrome.debugger.onEvent.removeListener(onEvent);
      await Promise.all([
        scriptId && send(root, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: scriptId }).catch(() => undefined),
        send(root, 'Runtime.removeBinding', { name: binding }).catch(() => undefined),
        send(root, 'Runtime.evaluate', {
          expression: `document.querySelectorAll('browsen-handover').forEach(e => e.remove());
            document.querySelectorAll('[${MARK}]').forEach(e => e.removeAttribute('${MARK}'));`,
        }).catch(() => undefined),
      ]);
      if (!inRun) await releaseTab(tabId, ownsAttach);
    },
  };
}
