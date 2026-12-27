import { enforcing, matches, ownGroup, ownership, owns, ownsGroup, revoke, revokeAll } from './ownership.js';
import { errMsg, normSp, all, ch, checkContext, cTabs, entries, errStr, fail, getTab, isHandedOver, isStr, keys, min, mp, now, quiet, res, sleep, st, storageCache, urlOrigin, type LiveExecContext } from './cdp-session.js';
import { redactUrl } from './urls.js';
import { asksToStay } from './foreign-frames.js';

export const SPACE_PREFIX = 'B·', DEFAULT_SPACE = 'agente', IDLE_ALARM = 'browsen-space-idle:', SPACE_IDLE_MINUTES = 10;
const LEGACY_PREFIX = 'Browsen · ';
export const spaceName = (raw: unknown): string => (isStr(raw) ? normSp(raw).slice(0, 40).trimEnd() : '') || DEFAULT_SPACE;

type PopupSpace = { groupId: number; windowId: number };
type Owned = { groups: number[]; tabs: number[]; popups?: Record<number, PopupSpace>; privateTabs?: number[]; groupKeys?: Record<number, string>; groupLabels?: Record<number, string> };
const OWNED_KEY = 'agentSpaces', MAX_OWNED = 500;
const cGroups = () => ch()?.tabGroups;
const has = <T>(a: readonly T[] | undefined, v: T) => !!a?.includes(v);
const without = (a: number[], id: number) => a.filter(x => x !== id);
const alarm = (gid: number) => chrome.alarms?.create(IDLE_ALARM + gid, { delayInMinutes: SPACE_IDLE_MINUTES });
const notOwned = (): never => fail('TAB_NOT_IN_AGENT_SPACE');
const pfxLen = (t?: string) => t ? (t.startsWith(LEGACY_PREFIX) ? LEGACY_PREFIX : t.startsWith(SPACE_PREFIX) ? SPACE_PREFIX : '').length : 0;
const isBrowsenGroup = (g: chrome.tabGroups.TabGroup) => pfxLen(g.title) > 0;
const stripPrefix = (t?: string) => t ? t.slice(pfxLen(t)) : '';
const pushCap = (a: number[], id: number) => [...without(a, id), id].slice(-MAX_OWNED);
const mayAsk = (t: chrome.tabs.Tab) => !t.discarded && /^https?:/.test(t.url ?? '');
function shortTag(s: string, used?: ReadonlySet<string>): string {
  const base = s.replace(/^agente(?:\s*(\d+))?$/i, (_, n = '') => 'ag' + n).split(/[\s._/-]+/).find(Boolean)?.slice(0, 6) ?? '';
  if (!used?.has(SPACE_PREFIX + base)) return base;
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  const p = base.slice(0, 4), c = p + (h >>> 0).toString(36).slice(0, 2);
  if (!used.has(SPACE_PREFIX + c)) return c;
  for (let n = 2; ; n++) if (!used.has(SPACE_PREFIX + p + n)) return p + n;
}

const cloneOwned = (s?: Partial<Owned>): Owned => ({
  groups: [...(s?.groups ?? [])], tabs: [...(s?.tabs ?? [])],
  ...(s?.popups && { popups: { ...s.popups } }), ...(s?.privateTabs && { privateTabs: [...s.privateTabs] }),
  ...(s?.groupKeys && { groupKeys: { ...s.groupKeys } }), ...(s?.groupLabels && { groupLabels: { ...s.groupLabels } }),
});
const ownedStore = storageCache<Owned>('session', OWNED_KEY, raw => cloneOwned(raw as Partial<Owned> | undefined));
const owned = (st?: chrome.storage.StorageArea) => ownedStore.read(st);

let ownQueue: Promise<unknown> = res();
const spaceLocks = mp<string, Promise<unknown>>(), watched = new WeakSet<object>();
const once = (ev: { addListener?: Function } | undefined, fn: Function) => {
  if (ev?.addListener && !watched.has(ev)) { ev.addListener(fn); watched.add(ev); }
};
function ensureCleanupListeners(): void {
  const c = ch();
  once(c?.tabs?.onRemoved, (id: number) => { void quiet(forgetTab(id, true)); });
  once(c?.tabGroups?.onRemoved, (g: { id: number }) => { revokeAll(g.id); void quiet(forgetGroup(g.id)); });
}
ensureCleanupListeners();

function updateOwned(update: (cur: Owned) => boolean): Promise<void> {
  const st = ch()?.storage?.session;
  if (!st?.get || !st.set) return res();
  const write = ownQueue.then(async () => {
    const cur = cloneOwned(await owned(st));
    if (!update(cur)) return;
    const prune = (k: 'popups' | 'groupKeys' | 'groupLabels', keep: (id: number) => boolean) => {
      const m: Record<number, unknown> | undefined = cur[k];
      if (!m) return;
      for (const id of keys(m)) if (!keep(+id)) delete m[+id];
      if (!keys(m).length) delete cur[k];
    };
    const keepG = (id: number) => has(cur.groups, id);
    prune('popups', id => has(cur.tabs, id) && keepG(cur.popups![id]!.groupId));
    prune('groupKeys', keepG);
    prune('groupLabels', keepG);
    await st.set({ [OWNED_KEY]: cur });
    ownedStore.set(st, cur);
  });
  ownQueue = quiet(write);
  return write;
}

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

const groupKey = (g: chrome.tabGroups.TabGroup, mine: Owned) => mine.groupKeys?.[g.id] ?? (stripPrefix(g.title) || DEFAULT_SPACE);
const groupLabel = (g: chrome.tabGroups.TabGroup, mine: Owned) => mine.groupLabels?.[g.id] ?? groupKey(g, mine);

async function myGroups(ownerId?: string, space?: string) {
  ensureCleanupListeners();
  const tg = cGroups();
  if (!tg?.query) return;
  const mine = await owned();
  return { mine, groups: (await tg.query({})).filter(g => isBrowsenGroup(g) && has(mine.groups, g.id) && ((!enforcing() && ownerId === undefined) || ownsGroup(g.id, ownerId, ownerId !== undefined ? undefined : space))) };
}

async function findGroup(space: string, ownerId?: string, groupId?: number): Promise<chrome.tabGroups.TabGroup | undefined> {
  const res = await myGroups(ownerId, groupId !== undefined || ownerId !== undefined ? undefined : space);
  return res?.groups.find(g => groupId !== undefined ? g.id === groupId : (ownerId !== undefined || groupKey(g, res.mine) === space || groupLabel(g, res.mine) === space));
}

type EditContext = Pick<LiveExecContext, 'signal' | 'deadline' | 'ownerId'>;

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

export const spaceWindowId = async (space: string, ownerId?: string) => (await findGroup(space, ownerId))?.windowId;

export async function spaceTabs(space: string, ownerId?: string): Promise<chrome.tabs.Tab[]> {
  const g = await findGroup(space, ownerId);
  if (!g) return [];
  const { tabs } = await owned();
  return (await cTabs().query({ groupId: g.id })).filter(t => t.id !== undefined && has(tabs, t.id) && matches(t, ownerId));
}

function ownedGroup(tab: chrome.tabs.Tab | undefined, mine: Owned): number | undefined {
  if (tab?.id === undefined || !has(mine.tabs, tab.id) || !matches(tab)) return;
  const p = mine.popups?.[tab.id];
  const gid = p && p.windowId === tab.windowId && tab.groupId === -1 ? p.groupId : tab.groupId;
  return has(mine.groups, gid) ? gid : undefined;
}

export async function ownedTabGroup(tabId: number): Promise<number | undefined> {
  if (!cGroups() || (enforcing() && !owns(tabId))) return;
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

export async function listOwnedTabIds(ownerId?: string): Promise<number[]> {
  if (!cGroups()) return [];
  const mine = await owned();
  return mine.groups.length && mine.tabs.length ? (await all(mine.groups.map(g => spaceMembers(g, mine)))).flat().flatMap(t => matches(t, ownerId) ? t.id! : []) : [];
}

export async function addOpenedTab(tab: chrome.tabs.Tab, groupId: number, popup: boolean): Promise<boolean> {
  const id = tab.id;
  if (id === undefined) return false;
  let added = false;
  await updateOwned(mine => {
    if (ownedGroup(tab, mine) !== undefined || !has(mine.groups, groupId)) return false;
    mine.tabs = pushCap(mine.tabs, id);
    if (popup) (mine.popups ??= {})[id] = { groupId, windowId: tab.windowId };
    return added = true;
  });
  if (!added) return false;
  try {
    const r = ownership(id);
    if (enforcing() && !r) return false;
    if (r) r.groupId = groupId;
    if (!popup && tab.groupId !== groupId) await retryTabEdit(() => {
      if (r && ownership(id) !== r) notOwned();
      return cTabs().group({ tabIds: [id], groupId });
    });
    if (await ownedTabGroup(id) !== groupId) { await forgetTab(id); return false; }
  } catch (e) { await forgetTab(id); throw e; }
  await quiet(touchSpaces([id]));
  return true;
}

export async function addToSpace(tabId: number, space: string, windowId?: number, ownerId?: string, label?: string): Promise<void> {
  ensureCleanupListeners();
  const { tabs, tabGroups, storage } = ch() ?? {};
  if (!tabs?.group || !tabGroups?.query || !tabGroups.update || !storage?.session?.get || !storage.session.set) return;
  const group = (opts: chrome.tabs.GroupOptions) => retryTabEdit(() => {
    if (ownerId !== undefined && !owns(tabId, ownerId)) notOwned();
    return tabs.group(opts);
  });
  const bind = (gid: number) => {
    const r = ownership(tabId);
    if (ownerId !== undefined && !r) notOwned();
    if (r) { r.groupId = gid; ownGroup(gid, r.ownerId); }
  };
  const lockKey = ownerId ?? space;
  const tabOwned = updateOwned(c => { c.tabs = pushCap(c.tabs, tabId); return true; });
  const lock = quiet(spaceLocks.get(lockKey) ?? res()).then(async () => {
    await tabOwned;
    const g = await findGroup(space, ownerId);
    if (g) {
      bind(g.id);
      await group({ tabIds: [tabId], groupId: g.id });
      // Folding the group would hide the tab the user is looking at.
      if (!g.collapsed && !(await tabs.query({ groupId: g.id, active: true }))[0]) await retryTabEdit(() => tabGroups.update(g.id, { collapsed: true }));
      return;
    }
    const win = windowId ?? (await quiet(tabs.get?.(tabId)))?.windowId;
    const gid = await group(win !== undefined ? { tabIds: [tabId], createProperties: { windowId: win } } : { tabIds: [tabId] });
    bind(gid);
    const display = label ? spaceName(label) : space;
    await updateOwned(c => {
      c.groups = pushCap(c.groups, gid);
      (c.groupKeys ??= {})[gid] = space;
      if (display !== space) (c.groupLabels ??= {})[gid] = display;
      return true;
    });
    const existingTitles = new Set((await tabGroups.query({})).flatMap(group => group.title ? [group.title] : []));
    await retryTabEdit(() => tabGroups.update(gid, { title: SPACE_PREFIX + shortTag(display, existingTitles), collapsed: true, color: 'purple' }));
  });
  spaceLocks.set(lockKey, lock);
  try { await lock; } finally { if (spaceLocks.get(lockKey) === lock) spaceLocks.delete(lockKey); }
  await quiet(touchSpaces([tabId]));
}

const mapMyGroups = <T>(fn: (g: chrome.tabGroups.TabGroup, mine: Owned) => Promise<T>, ownerId?: string): Promise<T[]> =>
  myGroups(ownerId).then(r => r ? all(r.groups.map(g => fn(g, r.mine))) : []);

export const listSpaces = (ownerId?: string, byKey = false): Promise<{ space: string; tabs: { id: number | null; title: string; url: string }[] }[]> =>
  mapMyGroups(async (g, mine) => ({
    space: byKey || ownerId !== undefined ? groupKey(g, mine) : groupLabel(g, mine),
    tabs: (await spaceMembers(g.id, mine)).filter(t => matches(t, ownerId)).map(t => ({ id: t.id ?? null, ...tabLocation(t, mine.privateTabs ?? []) })),
  }), ownerId);

export const listPopupSpaces = (): Promise<{ key: string; space: string; count: number }[]> =>
  mapMyGroups(async (g, mine) => ({
    key: String(g.id),
    space: groupLabel(g, mine),
    count: (await spaceMembers(g.id, mine)).filter(t => matches(t)).length,
  }));

const inView = (tab: chrome.tabs.Tab, mine: Owned) => mine.popups?.[tab.id!] ? isHandedOver(tab.id!) : tab.active === true;

export interface CloseSpaceOptions { protectActive?: boolean; ctx?: EditContext; groupId?: number }

export async function closeSpace(space: string, options?: CloseSpaceOptions): Promise<{ space: string; closed: number; skippedActive?: number }> {
  const pending = mp<number, boolean>();
  return retryTabEdit(async () => {
    const [loose, g, mine] = await all([all([...pending.keys()].map(getTab)), findGroup(space, options?.ctx?.ownerId, options?.groupId), owned()]);
    const members = g ? await spaceMembers(g.id, mine) : [], byId = mp<number | undefined, chrome.tabs.Tab>();
    for (const t of [...members, ...loose.flatMap(t => t ?? [])]) byId.set(t.id, t);
    const tabs = [...byId.values()], removable = tabs.filter(t => t.id !== undefined && (!options?.protectActive || !inView(t, mine)));
    const ids = removable.map(t => t.id!), skippedActive = tabs.length - ids.length;
    checkContext(options?.ctx);
    if (enforcing() || options?.ctx?.ownerId !== undefined) {
      const mineNow = removable.filter(t => matches(t, options?.ctx?.ownerId)).map(t => t.id!);
      await all(mineNow.map(id => asksToStay(id, true)));
      // The user may have come to look at one meanwhile, which makes it theirs.
      const safe = mineNow.filter(id => ownership(id));
      if (safe.length) await cTabs().remove(safe);
      safe.forEach(revoke);
      const left = tabs.filter(t => ownership(t.id!)).length;
      return { space, closed: safe.length, ...(left && { skippedActive: left }) };
    }
    if (ids.length) {
      const gTabs = removable.filter(t => t.groupId >= 0 || pending.get(t.id!)).map(t => t.id!);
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
    if (!has(mine.tabs, tabId) || (ctx?.ownerId !== undefined && !owns(tabId, ctx.ownerId))) notOwned();
    const tab = await cTabs().get(tabId).catch((e: unknown) => {
      if (/No tab with id/i.test(errMsg(e))) return;
      throw e;
    });
    if (!tab) return false;
    if (ownedGroup(tab, mine) === undefined) notOwned();
    if (inView(tab, mine)) fail('TAB_ACTIVE');
    checkContext(ctx);
    if (!ownership(tabId) && tab.groupId >= 0) await cTabs().ungroup(tabId);
    if (mayAsk(tab)) await asksToStay(tabId, true);
    const now = await getTab(tabId);
    if (now && inView(now, mine)) fail('TAB_ACTIVE');
    await cTabs().remove(tabId);
    return true;
  }, ctx);
  revoke(tabId);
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

export async function releaseSpaces(groupId?: number, force = false): Promise<void> {
  const tg = cGroups();
  if (!tg?.query) return;
  const mine = await owned();
  const canRelease = (g: chrome.tabGroups.TabGroup) =>
    has(mine.groups, g.id) ? (force || g.id === groupId)
    // Never touch unowned manual groups that happen to use the short B· prefix unless targeted by Browsen's own alarm.
    : !!g.title?.startsWith(LEGACY_PREFIX) || (g.id === groupId && isBrowsenGroup(g));
  for (const g of (await tg.query({})).filter(canRelease)) {
    const [grouped, popups] = await groupAndPopups(g.id, mine);
    const candidates = grouped.filter(t => t.id !== undefined && (force || !ownership(t.id) || matches(t)));
    const ids = candidates.map(t => t.id!);
    if (!force && [...ids, ...popups.flatMap(t => t?.id ?? [])].some(isHandedOver)) { await alarm(g.id); continue; }
    const closable = candidates.filter(t => !inView(t, mine) && !isHandedOver(t.id!));
    await all(closable.map(t => mayAsk(t) && quiet(asksToStay(t.id!, true))));
    const safe: number[] = [];
    for (const t of closable) {
      const cur = await getTab(t.id!);
      if (cur && !inView(cur, mine) && !isHandedOver(t.id!)) safe.push(t.id!);
    }
    if (safe.length) await quiet(retryTabEdit(() => cTabs().remove(safe)));
    revokeAll(g.id);
    await forgetGroup(g.id);
    for (const id of ids) await forgetTab(id, has(safe, id));
  }
}
