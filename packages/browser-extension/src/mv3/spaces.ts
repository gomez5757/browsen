import { checkContext, isHandedOver, sleep, type LiveExecContext } from './cdp-session.js';
import { redactUrl } from './urls.js';

// Agent spaces: each agent works in its own collapsed tab group, never in the user's tabs.
export const SPACE_PREFIX = 'Browsen · ';
export const DEFAULT_SPACE = 'agente';

export function spaceName(raw: unknown): string {
  const name = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd() : '';
  return name || DEFAULT_SPACE;
}

// The groups and tabs the extension created itself. A user group with the same title, or a user tab dragged
// into an agent group, is never reused or closed. Session storage survives worker restarts, not browser restarts.
type PopupSpace = { groupId: number; windowId: number };
type OwnedIds = { groups: number[]; tabs: number[] };
type Owned = OwnedIds & { popups?: Record<number, PopupSpace> };
const OWNED_KEY = 'agentSpaces';
const MAX_OWNED = 500;

async function owned(storage = globalThis.chrome?.storage?.session): Promise<Owned> {
  const saved = (await storage?.get?.(OWNED_KEY))?.[OWNED_KEY] as Partial<Owned> | undefined;
  return { groups: saved?.groups ?? [], tabs: saved?.tabs ?? [], ...(saved?.popups && { popups: saved.popups }) };
}

let ownQueue: Promise<unknown> = Promise.resolve();
const spaceLocks = new Map<string, Promise<unknown>>();
const tabRemovedEvents = new WeakSet<object>();
const groupRemovedEvents = new WeakSet<object>();

function ensureCleanupListeners(): void {
  const tabRemoved = globalThis.chrome?.tabs?.onRemoved;
  if (tabRemoved?.addListener && !tabRemovedEvents.has(tabRemoved)) {
    tabRemoved.addListener(id => void forgetTab(id).catch(() => undefined));
    tabRemovedEvents.add(tabRemoved);
  }
  const groupRemoved = globalThis.chrome?.tabGroups?.onRemoved;
  if (groupRemoved?.addListener && !groupRemovedEvents.has(groupRemoved)) {
    groupRemoved.addListener(group => void forgetGroup(group.id).catch(() => undefined));
    groupRemovedEvents.add(groupRemoved);
  }
}

// Writes go one after another, so two tabs opened at once cannot overwrite each other's entry.
function updateOwned(update: (current: Owned) => boolean): Promise<void> {
  const storage = globalThis.chrome?.storage?.session;
  if (!storage?.get || !storage?.set) return Promise.resolve();
  const write = ownQueue.then(async () => {
    const current = await owned(storage);
    if (!update(current)) return;
    if (current.popups) {
      for (const [id, popup] of Object.entries(current.popups)) {
        if (!current.tabs.includes(Number(id)) || !current.groups.includes(popup.groupId)) {
          delete current.popups[Number(id)];
        }
      }
      if (!Object.keys(current.popups).length) delete current.popups;
    }
    await storage.set({ [OWNED_KEY]: current });
  });
  ownQueue = write.catch(() => undefined);
  return write;
}

function own(kind: keyof OwnedIds, id: number): Promise<void> {
  return updateOwned(current => {
    current[kind] = [...current[kind].filter(ownedId => ownedId !== id), id].slice(-MAX_OWNED);
    return true;
  });
}

function forget(kind: keyof OwnedIds, id: number): Promise<void> {
  return updateOwned(current => {
    if (!current[kind].includes(id)) return false;
    current[kind] = current[kind].filter(ownedId => ownedId !== id);
    return true;
  });
}

export function forgetTab(tabId: number): Promise<void> {
  return forget('tabs', tabId);
}

export function forgetGroup(groupId: number): Promise<void> {
  return forget('groups', groupId);
}

// Register synchronously when the MV3 worker wakes to handle a removal.
ensureCleanupListeners();

async function findGroup(space: string): Promise<chrome.tabGroups.TabGroup | undefined> {
  ensureCleanupListeners();
  const tabGroups = globalThis.chrome?.tabGroups;
  if (!tabGroups?.query) return undefined;
  const { groups } = await owned();
  return (await tabGroups.query({ title: SPACE_PREFIX + space })).find(group => groups.includes(group.id));
}

type EditContext = Pick<LiveExecContext, 'signal' | 'deadline'>;

export async function retryTabEdit<T>(fn: () => Promise<T>, ctx?: EditContext): Promise<T> {
  const { signal, deadline = Infinity } = ctx ?? {};
  for (let attempt = 0; ; attempt++) {
    checkContext(ctx);
    try {
      return await fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (attempt >= 4 || !/Tabs cannot be edited right now/i.test(message)) throw error;
      checkContext(ctx);
      await sleep(Math.min(120 * (attempt + 1), deadline - Date.now()), signal);
    }
  }
}

export async function spaceWindowId(space: string): Promise<number | undefined> {
  return (await findGroup(space))?.windowId;
}

/** The agent's own tabs in that space. */
export async function spaceTabs(space: string): Promise<chrome.tabs.Tab[]> {
  const group = await findGroup(space);
  if (!group) return [];
  const { tabs } = await owned();
  return (await chrome.tabs.query({ groupId: group.id })).filter(tab => tab.id !== undefined && tabs.includes(tab.id));
}

function ownedGroup(tab: chrome.tabs.Tab | undefined, mine: Owned): number | undefined {
  if (tab?.id === undefined || !mine.tabs.includes(tab.id)) return;
  const popup = mine.popups?.[tab.id];
  const groupId = popup && popup.windowId === tab.windowId && tab.groupId === -1 ? popup.groupId : tab.groupId;
  return mine.groups.includes(groupId) ? groupId : undefined;
}

export async function ownedTabGroup(tabId: number): Promise<number | undefined> {
  if (!globalThis.chrome?.tabGroups) return;
  const mine = await owned();
  if (!mine.tabs.includes(tabId)) return;
  return ownedGroup(await chrome.tabs.get(tabId).catch(() => undefined), mine);
}

export async function isOwnedAgentTab(tabId: number): Promise<boolean> {
  return (await ownedTabGroup(tabId)) !== undefined;
}

async function spaceMembers(groupId: number, mine: Owned): Promise<chrome.tabs.Tab[]> {
  const popupIds = Object.entries(mine.popups ?? {}).flatMap(([id, popup]) => popup.groupId === groupId ? [Number(id)] : []);
  const [grouped, ...popups] = await Promise.all([
    chrome.tabs.query({ groupId }),
    ...popupIds.map(id => chrome.tabs.get(id).catch(() => undefined)),
  ]);
  return [...grouped, ...popups.flatMap(tab => tab ?? [])].filter(tab => ownedGroup(tab, mine) === groupId);
}

export async function listOwnedTabIds(): Promise<number[]> {
  if (!globalThis.chrome?.tabGroups) return [];
  const mine = await owned();
  if (!mine.groups.length || !mine.tabs.length) return [];
  const grouped = await Promise.all(mine.groups.map(groupId => spaceMembers(groupId, mine)));
  return grouped.flat().flatMap(tab => tab.id ?? []);
}

export async function addOpenedTab(tab: chrome.tabs.Tab, groupId: number, popup: boolean): Promise<boolean> {
  const id = tab.id;
  if (id === undefined) return false;
  let added = false;
  await updateOwned(mine => {
    if (ownedGroup(tab, mine) !== undefined || !mine.groups.includes(groupId)) return false;
    mine.tabs = [...mine.tabs.filter(tabId => tabId !== id), id].slice(-MAX_OWNED);
    if (popup) (mine.popups ??= {})[id] = { groupId, windowId: tab.windowId };
    added = true;
    return true;
  });
  if (!added) return false;
  try {
    // Keep an existing group's collapsed state, which may have been set by the user.
    if (!popup && tab.groupId !== groupId) await retryTabEdit(() => chrome.tabs.group({ tabIds: [id], groupId }));
    if (await ownedTabGroup(id) !== groupId) {
      await forgetTab(id);
      return false;
    }
  } catch (error) {
    await forgetTab(id);
    throw error;
  }
  await touchSpaces([id]).catch(() => undefined);
  return true;
}

/** Moves a tab into the agent's space, creating the collapsed group if needed, without activating anything. */
export async function addToSpace(tabId: number, space: string, windowId?: number): Promise<void> {
  ensureCleanupListeners();
  const { tabs, tabGroups, storage } = globalThis.chrome ?? {};
  if (!tabs?.group || !tabGroups?.query || !tabGroups?.update || !storage?.session?.get || !storage.session.set) return;

  // Queue ownership before waiting on the group, so a tab removal can prune it while we wait.
  const tabOwned = own('tabs', tabId);
  const lock = (spaceLocks.get(space) ?? Promise.resolve()).catch(() => undefined).then(async () => {
    await tabOwned;
    const group = await findGroup(space);
    if (group) {
      await retryTabEdit(() => tabs.group({ tabIds: [tabId], groupId: group.id }));
      if (!group.collapsed) await retryTabEdit(() => tabGroups.update(group.id, { collapsed: true }));
      return;
    }
    // Pin the group to a normal window so a focused popup window cannot hijack tabs.group.
    const targetWindow = windowId ?? (await tabs.get?.(tabId).catch(() => undefined))?.windowId;
    const groupId = await retryTabEdit(() => tabs.group(
      targetWindow !== undefined
        ? { tabIds: [tabId], createProperties: { windowId: targetWindow } }
        : { tabIds: [tabId] },
    ));
    await own('groups', groupId);
    await retryTabEdit(() => tabGroups.update(groupId, { title: SPACE_PREFIX + space, collapsed: true, color: 'purple' }));
  });
  spaceLocks.set(space, lock);
  try {
    await lock;
  } finally {
    if (spaceLocks.get(space) === lock) spaceLocks.delete(space);
  }
  // Opening a tab is activity too: the space's idle countdown starts here.
  await touchSpaces([tabId]).catch(() => undefined);
}

export async function listSpaces(): Promise<{ space: string; tabs: { id: number | null; title: string; url: string }[] }[]> {
  ensureCleanupListeners();
  const tabGroups = globalThis.chrome?.tabGroups;
  if (!tabGroups?.query) return [];
  const mine = await owned();
  const groups = (await tabGroups.query({})).filter(g => g.title?.startsWith(SPACE_PREFIX) && mine.groups.includes(g.id));
  return Promise.all(groups.map(async group => ({
    space: group.title!.slice(SPACE_PREFIX.length),
    tabs: (await spaceMembers(group.id, mine))
      .map(t => ({ id: t.id ?? null, title: t.title ?? '', url: redactUrl(t.url ?? '') })),
  })));
}

export interface CloseSpaceOptions {
  protectActive?: boolean;
  ctx?: EditContext;
}

/** Closes the agent's tabs. Only tabs the agent opened inside the space's group are touched. */
export async function closeSpace(
  space: string,
  options?: CloseSpaceOptions,
): Promise<{ space: string; closed: number; skippedActive?: number }> {
  // Tabs ungrouped by an attempt whose removal failed are no longer in the group: keep closing them.
  const pendingRemoval = new Map<number, boolean>();
  return retryTabEdit(async () => {
    const loose = await Promise.all([...pendingRemoval.keys()].map(id => chrome.tabs.get(id).catch(() => undefined)));
    const group = await findGroup(space);
    const members = group ? await spaceMembers(group.id, await owned()) : [];
    const tabs = [...new Map([...members, ...loose.flatMap(tab => tab ?? [])].map(tab => [tab.id, tab])).values()];
    const removable = tabs.filter(tab => tab.id !== undefined && !(options?.protectActive === true && tab.active === true));
    const ids = removable.flatMap(tab => tab.id ?? []);
    const skippedActive = tabs.length - ids.length;
    checkContext(options?.ctx);
    // Ungrouping first deletes the group: closing its last tab would keep it saved in the bookmarks bar.
    if (ids.length) {
      const groupTabs = removable.flatMap(tab =>
        tab.id !== undefined && (tab.groupId >= 0 || pendingRemoval.get(tab.id)) ? [tab.id] : []);
      const [first, ...rest] = groupTabs;
      if (first !== undefined) await chrome.tabs.ungroup([first, ...rest]);
      for (const id of ids) pendingRemoval.set(id, groupTabs.includes(id));
      await chrome.tabs.remove(ids);
    }
    return { space, closed: ids.length, ...(skippedActive ? { skippedActive } : {}) };
  }, options?.ctx);
}

export async function closeOwnedTab(tabId: number, ctx?: EditContext): Promise<{ tabId: number; closed: boolean }> {
  const closed = await retryTabEdit(async () => {
    const mine = await owned();
    if (!mine.tabs.includes(tabId)) throw new Error('TAB_NOT_IN_AGENT_SPACE');
    const tab = await chrome.tabs.get(tabId).catch((error: unknown) => {
      if (error instanceof Error && /No tab with id/i.test(error.message)) return undefined;
      throw error;
    });
    if (!tab) return false;
    if (ownedGroup(tab, mine) === undefined) {
      throw new Error('TAB_NOT_IN_AGENT_SPACE');
    }
    if (tab.active === true) throw new Error('TAB_ACTIVE');
    checkContext(ctx);
    if (tab.groupId >= 0) await chrome.tabs.ungroup(tabId);
    await chrome.tabs.remove(tabId);
    return true;
  }, ctx);
  await forgetTab(tabId);
  return { tabId, closed };
}

export const IDLE_ALARM = 'browsen-space-idle:';
export const SPACE_IDLE_MINUTES = 10;

/** Restarts the idle countdown of the agent spaces holding these tabs. */
export async function touchSpaces(tabIds: Iterable<number>): Promise<void> {
  const mine = await owned();
  for (const id of tabIds) {
    const groupId = ownedGroup(await chrome.tabs.get(id).catch(() => undefined), mine);
    if (groupId !== undefined) {
      await chrome.alarms?.create(IDLE_ALARM + groupId, { delayInMinutes: SPACE_IDLE_MINUTES });
    }
  }
}

/**
 * Ends an idle space, and any agent group left by an earlier browser session: the group is deleted
 * (also from the saved groups) and its tabs stay open for the user, no longer owned by the agent.
 */
export async function releaseSpaces(groupId?: number): Promise<void> {
  const mine = await owned();
  const groups = (await chrome.tabGroups.query({})).filter(group =>
    group.title?.startsWith(SPACE_PREFIX) && (group.id === groupId || !mine.groups.includes(group.id)));
  for (const group of groups) {
    const [grouped, ...popups] = await Promise.all([
      chrome.tabs.query({ groupId: group.id }),
      ...Object.entries(mine.popups ?? {}).filter(([, popup]) => popup.groupId === group.id)
        .map(([id]) => chrome.tabs.get(Number(id)).catch(() => undefined)),
    ]);
    const ids = grouped.flatMap(tab => tab.id ?? []);
    // The user still has one of its tabs: try again later.
    if ([...ids, ...popups.flatMap(tab => tab?.id ?? [])].some(isHandedOver)) {
      await chrome.alarms?.create(IDLE_ALARM + group.id, { delayInMinutes: SPACE_IDLE_MINUTES });
      continue;
    }
    if (ids.length) await retryTabEdit(() => chrome.tabs.ungroup(ids as [number, ...number[]]));
    await forgetGroup(group.id);
    for (const id of ids) await forgetTab(id);
  }
}
