import { all, ch, checkContext, cTabs, entries, errStr, fail, getTab, isHandedOver, isStr, keys, min, mp, now, quiet, res, setOwnedTabChecker, sleep, st, storageCache, urlOrigin, type LiveExecContext } from './cdp-session.js';
import { redactUrl } from './urls.js';

export const SPACE_PREFIX = 'Browsen · ', DEFAULT_SPACE = 'agente', IDLE_ALARM = 'browsen-space-idle:', SPACE_IDLE_MINUTES = 10;
export const spaceName = (raw: unknown): string => (isStr(raw) ? raw.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd() : '') || DEFAULT_SPACE;

type PopupSpace = { groupId: number; windowId: number };
type OwnedIds = { groups: number[]; tabs: number[] };
type Owned = OwnedIds & { popups?: Record<number, PopupSpace>; privateTabs?: number[] };
const OWNED_KEY = 'agentSpaces', MAX_OWNED = 500;
const cGroups = () => ch()?.tabGroups;
const has = <T>(a: readonly T[] | undefined, v: T) => !!a?.includes(v);
const without = (a: number[], id: number) => a.filter(x => x !== id);
const alarm = (gid: number) => chrome.alarms?.create(IDLE_ALARM + gid, { delayInMinutes: SPACE_IDLE_MINUTES });
const notOwned = (): never => fail('TAB_NOT_IN_AGENT_SPACE');
const isBrowsenGroup = (g: chrome.tabGroups.TabGroup) => g.title?.startsWith(SPACE_PREFIX);

const cloneOwned = (src?: Partial<Owned>): Owned => ({
  groups: src?.groups ? [...src.groups] : [],
  tabs: src?.tabs ? [...src.tabs] : [],
  ...(src?.popups && { popups: { ...src.popups } }),
  ...(src?.privateTabs && { privateTabs: [...src.privateTabs] }),
});
const ownedStore = storageCache<Owned>('session', OWNED_KEY, raw => cloneOwned(raw as Partial<Owned> | undefined));
setOwnedTabChecker(tabId => { const c = ownedStore.peek(); return !c || has(c.tabs, tabId); });
const owned = (st?: chrome.storage.StorageArea) => ownedStore.read(st);

let ownQueue: Promise<unknown> = res();
const spaceLocks = mp<string, Promise<unknown>>(), watched = new WeakSet<object>();
const once = (ev: { addListener?: Function } | undefined, fn: Function) => {
  if (ev?.addListener && !watched.has(ev)) { ev.addListener(fn); watched.add(ev); }
};
function ensureCleanupListeners(): void {
  const c = ch();
  once(c?.tabs?.onRemoved, (id: number) => void quiet(forgetTab(id, true)));
  once(c?.tabGroups?.onRemoved, (g: { id: number }) => void quiet(forgetGroup(g.id)));
}
ensureCleanupListeners();

function updateOwned(update: (cur: Owned) => boolean): Promise<void> {
  const st = ch()?.storage?.session;
  if (!st?.get || !st.set) return res();
  const write = ownQueue.then(async () => {
    const cur = cloneOwned(await owned(st));
    if (!update(cur)) return;
    if (cur.popups) {
      for (const [id, p] of entries(cur.popups)) {
        if (!has(cur.tabs, +id) || !has(cur.groups, p.groupId)) delete cur.popups[+id];
      }
      if (!keys(cur.popups).length) delete cur.popups;
    }
    await st.set({ [OWNED_KEY]: cur });
    ownedStore.set(st, cur);
  });
  ownQueue = quiet(write);
  return write;
}

const own = (kind: keyof OwnedIds, id: number) => updateOwned(c => { c[kind] = [...without(c[kind], id), id].slice(-MAX_OWNED); return true; });
export const forgetGroup = (gid: number) => updateOwned(c => has(c.groups, gid) ? (c.groups = without(c.groups, gid), true) : false);
export const forgetTab = (tabId: number, closed = false) => updateOwned(c => {
  if (!has(c.tabs, tabId) && !(closed && has(c.privateTabs, tabId))) return false;
  c.tabs = without(c.tabs, tabId);
  if (closed && c.privateTabs) c.privateTabs = without(c.privateTabs, tabId);
  return true;
});

export function protectTabLocation(tabId: number): Promise<void> {
  ensureCleanupListeners();
  if (!ch()?.storage?.session) fail('TAB_PRIVACY_UNAVAILABLE');
  return updateOwned(c => {
    const ids = c.privateTabs ??= [];
    if (has(ids, tabId)) return false;
    if (ids.length >= MAX_OWNED) fail('TAB_PRIVACY_LIMIT');
    ids.push(tabId);
    return true;
  });
}

export const privateTabIds = async (): Promise<number[]> => (await owned()).privateTabs ?? [];

export function tabLocation(tab: chrome.tabs.Tab, privateTabs: number[]) {
  const { id, title, url = '' } = tab;
  return id !== undefined && has(privateTabs, id)
    ? { title: '', url: urlOrigin(url) ?? '' }
    : { title: title ?? '', url: redactUrl(url) };
}

async function findGroup(space: string): Promise<chrome.tabGroups.TabGroup | undefined> {
  ensureCleanupListeners();
  const tg = cGroups();
  if (!tg?.query) return;
  const { groups } = await owned();
  return (await tg.query({ title: SPACE_PREFIX + space })).find(g => has(groups, g.id));
}

type EditContext = Pick<LiveExecContext, 'signal' | 'deadline'>;

export async function retryTabEdit<T>(fn: () => Promise<T>, ctx?: EditContext): Promise<T> {
  const { signal, deadline = Infinity } = ctx ?? {};
  for (let i = 0; ; i++) {
    checkContext(ctx);
    try { return await fn(); } catch (e) {
      if (i >= 4 || !/Tabs cannot be edited right now/i.test(errStr(e))) throw e;
      checkContext(ctx);
      await sleep(min(120 * (i + 1), deadline - now()), signal);
    }
  }
}

export const spaceWindowId = async (space: string) => (await findGroup(space))?.windowId;

export async function spaceTabs(space: string): Promise<chrome.tabs.Tab[]> {
  const g = await findGroup(space);
  if (!g) return [];
  const { tabs } = await owned();
  return (await cTabs().query({ groupId: g.id })).filter(t => t.id !== undefined && has(tabs, t.id));
}

function ownedGroup(tab: chrome.tabs.Tab | undefined, mine: Owned): number | undefined {
  if (tab?.id === undefined || !has(mine.tabs, tab.id)) return;
  const p = mine.popups?.[tab.id];
  const gid = p && p.windowId === tab.windowId && tab.groupId === -1 ? p.groupId : tab.groupId;
  return has(mine.groups, gid) ? gid : undefined;
}

export async function ownedTabGroup(tabId: number): Promise<number | undefined> {
  if (!cGroups()) return;
  const mine = await owned();
  return has(mine.tabs, tabId) ? ownedGroup(await getTab(tabId), mine) : undefined;
}

export const isOwnedAgentTab = async (tabId: number) => (await ownedTabGroup(tabId)) !== undefined;

const groupAndPopups = (groupId: number, mine: Owned) =>
  all([cTabs().query({ groupId }), all(entries(mine.popups ?? {}).flatMap(([id, p]) => p.groupId === groupId ? [getTab(+id)] : []))]);

async function spaceMembers(groupId: number, mine: Owned): Promise<chrome.tabs.Tab[]> {
  const [grouped, popups] = await groupAndPopups(groupId, mine);
  return [...grouped, ...popups.flatMap(t => t ?? [])].filter(t => ownedGroup(t, mine) === groupId);
}

export async function listOwnedTabIds(): Promise<number[]> {
  if (!cGroups()) return [];
  const mine = await owned();
  return mine.groups.length && mine.tabs.length ? (await all(mine.groups.map(g => spaceMembers(g, mine)))).flat().flatMap(t => t.id ?? []) : [];
}

export async function addOpenedTab(tab: chrome.tabs.Tab, groupId: number, popup: boolean): Promise<boolean> {
  const id = tab.id;
  if (id === undefined) return false;
  let added = false;
  await updateOwned(mine => {
    if (ownedGroup(tab, mine) !== undefined || !has(mine.groups, groupId)) return false;
    mine.tabs = [...without(mine.tabs, id), id].slice(-MAX_OWNED);
    if (popup) (mine.popups ??= {})[id] = { groupId, windowId: tab.windowId };
    return added = true;
  });
  if (!added) return false;
  try {
    if (!popup && tab.groupId !== groupId) await retryTabEdit(() => cTabs().group({ tabIds: [id], groupId }));
    if (await ownedTabGroup(id) !== groupId) { await forgetTab(id); return false; }
  } catch (e) { await forgetTab(id); throw e; }
  await quiet(touchSpaces([id]));
  return true;
}

export async function addToSpace(tabId: number, space: string, windowId?: number): Promise<void> {
  ensureCleanupListeners();
  const { tabs, tabGroups, storage } = ch() ?? {};
  if (!tabs?.group || !tabGroups?.query || !tabGroups.update || !storage?.session?.get || !storage.session.set) return;
  const tabOwned = own('tabs', tabId);
  const lock = quiet(spaceLocks.get(space) ?? res()).then(async () => {
    await tabOwned;
    const g = await findGroup(space);
    if (g) {
      await retryTabEdit(() => tabs.group({ tabIds: [tabId], groupId: g.id }));
      if (!g.collapsed) await retryTabEdit(() => tabGroups.update(g.id, { collapsed: true }));
      return;
    }
    const win = windowId ?? (await quiet(tabs.get?.(tabId)))?.windowId;
    const gid = await retryTabEdit(() => tabs.group(win !== undefined ? { tabIds: [tabId], createProperties: { windowId: win } } : { tabIds: [tabId] }));
    await own('groups', gid);
    await retryTabEdit(() => tabGroups.update(gid, { title: SPACE_PREFIX + space, collapsed: true, color: 'purple' }));
  });
  spaceLocks.set(space, lock);
  try { await lock; } finally { if (spaceLocks.get(space) === lock) spaceLocks.delete(space); }
  await quiet(touchSpaces([tabId]));
}

export async function listSpaces(): Promise<{ space: string; tabs: { id: number | null; title: string; url: string }[] }[]> {
  ensureCleanupListeners();
  const tg = cGroups();
  if (!tg?.query) return [];
  const mine = await owned();
  return all((await tg.query({})).filter(g => isBrowsenGroup(g) && has(mine.groups, g.id)).map(async g => ({
    space: g.title!.slice(10),
    tabs: (await spaceMembers(g.id, mine)).map(t => ({ id: t.id ?? null, ...tabLocation(t, mine.privateTabs ?? []) })),
  })));
}

const inView = (tab: chrome.tabs.Tab, mine: Owned) => mine.popups?.[tab.id!] ? isHandedOver(tab.id!) : tab.active === true;

export interface CloseSpaceOptions { protectActive?: boolean; ctx?: EditContext }

export async function closeSpace(space: string, options?: CloseSpaceOptions): Promise<{ space: string; closed: number; skippedActive?: number }> {
  const pending = mp<number, boolean>();
  return retryTabEdit(async () => {
    const [loose, g, mine] = await all([all([...pending.keys()].map(getTab)), findGroup(space), owned()]);
    const members = g ? await spaceMembers(g.id, mine) : [], byId = mp<number | undefined, chrome.tabs.Tab>();
    for (const t of [...members, ...loose.flatMap(t => t ?? [])]) byId.set(t.id, t);
    const tabs = [...byId.values()], removable = tabs.filter(t => t.id !== undefined && (!options?.protectActive || !inView(t, mine)));
    const ids = removable.flatMap(t => t.id ?? []), skippedActive = tabs.length - ids.length;
    checkContext(options?.ctx);
    if (ids.length) {
      const gTabs = removable.flatMap(t => t.id !== undefined && (t.groupId >= 0 || pending.get(t.id)) ? [t.id] : []);
      if (gTabs.length) await cTabs().ungroup(gTabs as [number, ...number[]]);
      for (const id of ids) pending.set(id, has(gTabs, id));
      await cTabs().remove(ids);
    }
    return { space, closed: ids.length, ...(skippedActive && { skippedActive }) };
  }, options?.ctx);
}

export async function closeOwnedTab(tabId: number, ctx?: EditContext): Promise<{ tabId: number; closed: boolean }> {
  const closed = await retryTabEdit(async () => {
    const mine = await owned();
    if (!has(mine.tabs, tabId)) notOwned();
    const tab = await cTabs().get(tabId).catch((e: unknown) => {
      if (e instanceof Error && /No tab with id/i.test(e.message)) return;
      throw e;
    });
    if (!tab) return false;
    if (ownedGroup(tab, mine) === undefined) notOwned();
    if (inView(tab, mine)) fail('TAB_ACTIVE');
    checkContext(ctx);
    if (tab.groupId >= 0) await cTabs().ungroup(tabId);
    await cTabs().remove(tabId);
    return true;
  }, ctx);
  await forgetTab(tabId);
  return { tabId, closed };
}

async function groupsOf(tabIds: Iterable<number>): Promise<Set<number>> {
  const mine = await owned(), groups = st<number>();
  for (const id of tabIds) { const gid = ownedGroup(await getTab(id), mine); if (gid !== undefined) groups.add(gid); }
  return groups;
}

export async function touchSpaces(tabIds: Iterable<number>): Promise<void> {
  for (const gid of await groupsOf(tabIds)) await alarm(gid);
}

export async function colorSpaces(tabIds: Iterable<number>, working: boolean): Promise<void> {
  const tg = cGroups();
  if (!tg?.update) return;
  for (const gid of await groupsOf(tabIds)) await quiet(retryTabEdit(() => tg.update(gid, { color: working ? 'green' : 'purple' })));
}

export async function releaseSpaces(groupId?: number): Promise<void> {
  const mine = await owned();
  for (const g of (await chrome.tabGroups.query({})).filter(g => isBrowsenGroup(g) && (g.id === groupId || !has(mine.groups, g.id)))) {
    const [grouped, popups] = await groupAndPopups(g.id, mine);
    const ids = grouped.flatMap(t => t.id ?? []);
    if ([...ids, ...popups.flatMap(t => t?.id ?? [])].some(isHandedOver)) { await alarm(g.id); continue; }
    if (ids.length) await retryTabEdit(() => cTabs().ungroup(ids as [number, ...number[]]));
    await forgetGroup(g.id);
    for (const id of ids) await forgetTab(id);
  }
}
