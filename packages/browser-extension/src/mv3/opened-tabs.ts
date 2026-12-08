import { addOpenedTab, ownedTabGroup } from './spaces.js';
import { redactUrl } from './urls.js';

type OpenedTab = { id: number; url: string };
type Opening = OpenedTab & { sourceId: number; done: Promise<boolean> };
const runs = new Map<number, Map<number, Opening>>();

export function trackOpenedTabs(tabId: number) {
  const opened = new Map<number, Opening>();
  runs.set(tabId, opened);
  const stop = () => { if (runs.get(tabId) === opened) runs.delete(tabId); };
  return {
    stop,
    async finish(): Promise<OpenedTab[]> {
      stop();
      const tabs = await Promise.all([...opened.values()].map(async tab =>
        await tab.done && tab.sourceId === tabId ? { id: tab.id, url: tab.url } : undefined));
      return tabs.flatMap(tab => tab ?? []);
    },
  };
}

type Activation = { id: number; previous: number | undefined };
const ACTIVE_KEY = 'browsenActiveTabs';
const ignore = () => undefined;

export function watchOpenedTabs(): void {
  const { tabs, webNavigation, windows, storage } = chrome;
  if (!tabs.onCreated && !webNavigation?.onCreatedNavigationTarget) return;
  const active = new Map<number, Activation>();
  const opening = new Map<number, Opening>();

  async function save(): Promise<void> {
    await storage.session?.set({
      [ACTIVE_KEY]: Object.fromEntries([...active].map(([windowId, { id }]) => [windowId, id])),
    });
  }

  // An activation can wake the worker after Chrome has already changed the selected tab.
  const ready = (async () => {
    const saved = (await storage.session?.get(ACTIVE_KEY))?.[ACTIVE_KEY] as Record<number, number> | undefined;
    for (const [key, id] of Object.entries(saved ?? {})) {
      const windowId = Number(key);
      const current = active.get(windowId);
      if (!current) active.set(windowId, { id, previous: undefined });
      else if (current.id !== id) current.previous ??= id;
    }
    for (const { id, windowId } of await tabs.query({ active: true })) {
      if (id !== undefined && !active.has(windowId)) active.set(windowId, { id, previous: undefined });
    }
    await save();
  })().catch(ignore);

  async function remember(): Promise<void> {
    await ready;
    await save();
  }

  tabs.onActivated.addListener(({ tabId, windowId }) => {
    const current = active.get(windowId);
    if (current?.id === tabId) return;
    active.set(windowId, { id: tabId, previous: current?.id });
    void remember().catch(ignore);
  });
  windows?.onRemoved?.addListener(windowId => {
    active.delete(windowId);
    void remember().catch(ignore);
  });

  async function restore(tab: chrome.tabs.Tab): Promise<void> {
    const current = active.get(tab.windowId);
    const previous = current?.id === tab.id ? current?.previous : current?.id;
    if (previous === undefined) return;
    const prior = await tabs.get(previous).catch(ignore);
    if (prior?.windowId !== tab.windowId) return;
    const [selected] = await tabs.query({ windowId: tab.windowId, active: true });
    if (selected?.id === tab.id) await tabs.update(previous, { active: true });
  }

  async function adopt(entry: Opening): Promise<boolean> {
    const tab = await tabs.get(entry.id);
    if (await ownedTabGroup(entry.id) !== undefined) return false;
    // A child can open another tab before its own adoption has finished.
    const parent = opening.get(entry.sourceId);
    if (parent) await parent.done;
    const groupId = await ownedTabGroup(entry.sourceId);
    if (groupId === undefined) return false;
    const window = await windows.get(tab.windowId);
    await ready;
    const popup = window.type === 'popup';
    if (!popup) await restore(tab).catch(ignore);
    entry.url ||= redactUrl(tab.pendingUrl || tab.url || '');
    return addOpenedTab(tab, groupId, popup);
  }

  function observe(id: number, sourceId: number, rawUrl: string, navigation: boolean): void {
    if (id === sourceId || sourceId < 0) return;
    const existing = opening.get(id) ?? runs.get(sourceId)?.get(id);
    if (existing) {
      if (navigation) {
        existing.sourceId = sourceId;
        existing.url = redactUrl(rawUrl) || existing.url;
        runs.get(sourceId)?.set(id, existing);
      }
      return;
    }
    const entry: Opening = { id, sourceId, url: redactUrl(rawUrl), done: Promise.resolve(false) };
    opening.set(id, entry);
    entry.done = adopt(entry).catch(() => false).finally(() => opening.delete(id));
    runs.get(sourceId)?.set(id, entry);
  }

  tabs.onCreated?.addListener(tab => {
    if (tab.id !== undefined && tab.openerTabId !== undefined) {
      observe(tab.id, tab.openerTabId, tab.pendingUrl || tab.url || '', false);
    }
  });
  webNavigation?.onCreatedNavigationTarget?.addListener(({ tabId, sourceTabId, url }) => {
    observe(tabId, sourceTabId, url, true);
  });
}
