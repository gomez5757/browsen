import { all, bindWorld, domObject, holdTab, jParse, offDebugger, onDebugger, pageCall, quiet, releaseTab, RT_CALL, RT_EVAL, sendQ, unbindWorld, uuid } from './cdp-session.js';
import { pageScript } from './page-scripts.js';

const WORLD = 'browsen-handover', MARK = 'data-browsen-handover';
let cssCache: Promise<string> | undefined;
const loadCss = () => cssCache ??= fetch(chrome.runtime.getURL('mv3/handover-card.css')).then(r => r.text()).catch(e => { cssCache = undefined; throw e; });

export interface CardText {
  title: string; text: string; agent?: string; origin?: string; done: string; cancel: string;
  site24h?: string; siteAlways?: string; blocked?: string;
}
export interface CardHandle { close(): Promise<void> }
export type SiteChoice = 'site24h' | 'siteAlways';

export async function showHandoverCard(
  tabId: number, text: CardText, onAction: (action: 'done' | 'cancel' | SiteChoice) => void,
  point?: { backendNodeId: number }, inRun = false,
): Promise<CardHandle> {
  const [css, script, owns] = await all([loadCss(), pageScript('cardScript'), !inRun && holdTab(tabId)]);
  const root = { tabId }, token = uuid().replace(/-/g, ''), binding = `__browsenHandover${token}`;
  const onEvent = (src: chrome.debugger.DebuggerSession, m: string, params?: object) => {
    if (src.tabId !== tabId || src.sessionId || m !== 'Runtime.bindingCalled') return;
    const p = params as { name?: string; payload?: string } | undefined;
    if (p?.name !== binding) return;
    try {
      const { token: sent, action } = jParse(p.payload ?? '') as { token?: string; action?: string };
      if (sent === token && (action === 'done' || action === 'cancel' || (action === 'site24h' && text.site24h) || (action === 'siteAlways' && text.siteAlways))) onAction(action);
    } catch { /* ignore */ }
  };
  onDebugger(onEvent);
  let scriptId: string | undefined;
  try {
    scriptId = await bindWorld(root, WORLD, binding, pageCall(script, binding, token, text, css, 500) + ';', point ? async () => {
      const oid = await quiet(domObject(root, point.backendNodeId));
      if (oid) await sendQ(root, RT_CALL, { objectId: oid, arguments: [{ value: MARK }, { value: token }], functionDeclaration: 'function(n,t){this.setAttribute(n,t)}' });
    } : undefined);
  } catch (e) { offDebugger(onEvent); if (!inRun) await releaseTab(tabId, !!owns); throw e; }
  let closed = false;
  return {
    async close() {
      if (closed) return;
      closed = true; offDebugger(onEvent);
      await all([
        unbindWorld(root, binding, scriptId),
        sendQ(root, RT_EVAL, { expression: `document.querySelectorAll('browsen-handover').forEach(e=>e.remove());document.querySelectorAll('[${MARK}]').forEach(e=>e.removeAttribute('${MARK}'))` }),
      ]);
      if (!inRun) await releaseTab(tabId, !!owns);
    },
  };
}
