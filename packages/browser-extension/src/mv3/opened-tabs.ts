import { all, mp, nop, now, res, tabUrl, timer } from './cdp-session.js';
import { addOpenedTab, ownedTabGroup } from './spaces.js';
import { matches, ownership, register, revoke, sharedOrigin, showPrevious } from './ownership.js';
import { redactUrl } from './urls.js';

type OpenedTab = { id: number; url: string };
type Opening = { id: number; s: number; d: Promise<boolean> };
const runs = mp<number, Map<number, Opening>>();
// Links with target=_blank report the user's tab as opener; the navigation event names the real one.
const fresh = mp<number, chrome.tabs.Tab>();
const kids: Record<number, number> = {};
export const pressedAt: Record<number, number> = {};
export const clickedAt: Record<number, number> = {};
// window.open with the name of a tab it already opened creates nothing: it only puts that tab in front.
// One click of the agent explains one such jump. The next one is the user picking the tab.
export function reopened(id: number): boolean {
  const from = kids[id]!, hit = now() - clickedAt[from]! < 2000;
  if (hit) delete clickedAt[from];
  return hit;
}

export function trackOpenedTabs(tabId: number) {
  const opened = mp<number, Opening>();
  runs.set(tabId, opened);
  // A page may open its window a few seconds after the action that asked for it.
  // In a tab the user shared, a later one may be theirs.
  const stop = () => { timer(() => { if (runs.get(tabId) === opened) { runs.delete(tabId); if (!runs.size) fresh.clear(); } }, sharedOrigin(tabId) ? 500 : 10_000); };
  return {
    stop,
    async finish(): Promise<OpenedTab[]> {
      return (await all([...opened.values()].map(async t => await t.d && ownership(t.id) && t.s === tabId ? { id: t.id, url: redactUrl(tabUrl(await chrome.tabs.get(t.id))) } : undefined))).flatMap(t => t ?? []);
    },
  };
}

// The page put its new tab in front of the user: give them back the one they had, unless they moved on.
async function sendBack(id: number, windowId: number) {
  const tab = await chrome.tabs.get(id);
  if (tab.windowId !== windowId) {
    await chrome.tabs.move(id, { windowId, index: -1 });
    // Chrome stops drawing a moved window, and a page that is not drawn loses every click, until its tab has been in front once.
    const [front] = await chrome.tabs.query({ windowId, active: true });
    await chrome.tabs.update(id, { active: true });
    if (front) await chrome.tabs.update(front.id!, { active: true });
  } else if (tab.active) await showPrevious(id, windowId);
}

// Only a fresh creation during a live action, or in the ten seconds after it, is evidence. A late navigation
// or a saved opener must never bring a released tab back into the space.
export function watchOpenedTabs(): void {
  chrome.webNavigation?.onCreatedNavigationTarget?.addListener(({ sourceTabId, tabId }) => {
    const tab = fresh.get(tabId);
    fresh.delete(tabId);
    if (tab) adopt(tab, sourceTabId);
  });
  chrome.tabs.onCreated?.addListener(tab => {
    if (runs.has(tab.openerTabId!)) adopt(tab, tab.openerTabId!);
    else if (runs.size && tab.id !== undefined) fresh.set(tab.id, tab);
  });
  chrome.tabs.onRemoved?.addListener(id => { delete kids[id]; delete pressedAt[id]; delete clickedAt[id]; });
}

function adopt(tab: chrome.tabs.Tab, src: number) {
  const { id, windowId } = tab;
  if (id === undefined || src === id) return;
  const run = runs.get(src), parent = ownership(src);
  if (run) kids[id] = src;
  // What a shared tab opens stays the user's, but behind the tab they were looking at.
  if (run && sharedOrigin(src)) void chrome.tabs.get(src).then(t => sendBack(id, t.windowId)).catch(nop);
  if (!run || !parent || parent.groupId === undefined ||
      (tab.groupId >= 0 && tab.groupId !== parent.groupId)) return;
  const front = tab.active || parent.windowId !== windowId, claim = () => register(id, parent.windowId, parent.ownerId, parent.space);
  if (!front) try { claim(); } catch { return; }
  const e: Opening = { id, s: src, d: res(false) };
  run.set(id, e);
  e.d = (async () => {
    const gid = await ownedTabGroup(src);
    if (front) { await sendBack(id, parent.windowId); claim(); tab = await chrome.tabs.get(id); }
    if (gid === undefined || !ownership(id) || ownership(src) !== parent) return false;
    return await addOpenedTab(tab, gid, false) && matches(await chrome.tabs.get(id), parent.ownerId);
  })().catch(() => false).then(ok => { if (!ok) revoke(id); return ok; });
}
