import { all, entries, fromEntries, getTab, mp, nop, now, res, tabUrl } from './cdp-session.js';
import { addOpenedTab, ownedTabGroup } from './spaces.js';
import { redactUrl } from './urls.js';

type OpenedTab = { id: number; url: string };
type Opening = OpenedTab & { s: number; d: Promise<boolean> };
const runs = mp<number, Map<number, Opening>>(), runEnded = mp<number, number>();
const openedByAgent = (src: number) => runs.has(src) || now() - (runEnded.get(src) ?? -Infinity) < 10_000;

export function trackOpenedTabs(tabId: number) {
  const opened = mp<number, Opening>();
  runs.set(tabId, opened);
  const stop = () => { if (runs.get(tabId) === opened) { runs.delete(tabId); runEnded.set(tabId, now()); } };
  return {
    stop,
    async finish(): Promise<OpenedTab[]> {
      stop();
      return (await all([...opened.values()].map(async t => await t.d && t.s === tabId ? { id: t.id, url: t.url } : undefined))).flatMap(t => t ?? []);
    },
  };
}

const ACTIVE_KEY = 'browsenActiveTabs';

export function watchOpenedTabs(): void {
  const { tabs, webNavigation, windows, storage } = chrome;
  if (!tabs.onCreated && !webNavigation?.onCreatedNavigationTarget) return;
  const active = mp<number, [number, number | undefined]>(), opening = mp<number, Opening>();
  const save = () => storage.session?.set({ [ACTIVE_KEY]: fromEntries([...active].map(([w, [id]]) => [w, id])) });
  const ready = (async () => {
    const saved = (await storage.session?.get(ACTIVE_KEY))?.[ACTIVE_KEY] as Record<number, number> | undefined;
    for (const [k, id] of entries(saved ?? {})) {
      const w = +k, cur = active.get(w);
      if (!cur) active.set(w, [id, undefined]); else if (cur[0] !== id) cur[1] ??= id;
    }
    for (const { id, windowId } of await tabs.query({ active: true })) {
      if (id !== undefined && !active.has(windowId)) active.set(windowId, [id, undefined]);
    }
    await save();
  })().catch(nop);
  const remember = () => void ready.then(save).catch(nop);

  tabs.onActivated.addListener(({ tabId, windowId }) => {
    const cur = active.get(windowId);
    if (cur?.[0] !== tabId) { active.set(windowId, [tabId, cur?.[0]]); remember(); }
  });
  windows?.onRemoved?.addListener(w => { active.delete(w); remember(); });

  const restore = async (tab: chrome.tabs.Tab) => {
    const cur = active.get(tab.windowId), prev = cur?.[0] === tab.id ? cur?.[1] : cur?.[0];
    if (prev === undefined || (await getTab(prev))?.windowId !== tab.windowId) return;
    if ((await tabs.query({ windowId: tab.windowId, active: true }))[0]?.id === tab.id) await tabs.update(prev, { active: true });
  };

  const adopt = async (e: Opening): Promise<boolean> => {
    const tab = await tabs.get(e.id);
    if (await ownedTabGroup(e.id) !== undefined) return false;
    await opening.get(e.s)?.d;
    const gid = await ownedTabGroup(e.s);
    if (gid === undefined) return false;
    const [win] = await all([windows.get(tab.windowId), ready]), popup = win.type === 'popup';
    if (!popup) await restore(tab).catch(nop);
    e.url ||= redactUrl(tabUrl(tab));
    return addOpenedTab(tab, gid, popup);
  };

  const observe = (id: number, src: number, rawUrl: string, nav: boolean) => {
    if (id === src || src < 0) return;
    const run = runs.get(src), ex = opening.get(id) ?? run?.get(id);
    if (ex) { if (nav) { ex.s = src; ex.url = redactUrl(rawUrl) || ex.url; run?.set(id, ex); } return; }
    if (!openedByAgent(src)) return;
    const e: Opening = { id, s: src, url: redactUrl(rawUrl), d: res(false) };
    opening.set(id, e);
    e.d = adopt(e).catch(() => false).finally(() => opening.delete(id));
    run?.set(id, e);
  };

  tabs.onCreated?.addListener(t => { if (t.id !== undefined && t.openerTabId !== undefined) observe(t.id, t.openerTabId, tabUrl(t), false); });
  webNavigation?.onCreatedNavigationTarget?.addListener(({ tabId, sourceTabId, url }) => observe(tabId, sourceTabId, url, true));
}
