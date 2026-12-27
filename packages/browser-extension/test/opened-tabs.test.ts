import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';

function event<T>() {
  const listeners: ((value: T) => void)[] = [];
  return {
    addListener: (listener: (value: T) => void) => listeners.push(listener),
    emit: (value: T) => listeners.forEach(listener => listener(value)),
  };
}

async function setUp(savedActive?: number) {
  vi.resetModules();
  type Tab = { id: number; windowId: number; groupId: number; active?: boolean; openerTabId?: number; pendingUrl?: string; lastAccessed?: number };
  const tabById = new Map<number, Tab>([
    [1, { id: 1, windowId: 10, groupId: 30 }],
    [2, { id: 2, windowId: 10, groupId: -1, active: true, lastAccessed: 2 }],
    [3, { id: 3, windowId: 11, groupId: -1, active: true }],
  ]);
  const state: Record<string, unknown> = {
    agentSpaces: { groups: [30], tabs: [1] },
    ...(savedActive === undefined ? {} : { browsenActiveTabs: { 10: savedActive } }),
  };
  const onActivated = event<{ tabId: number; windowId: number }>();
  const onCreated = event<Tab>();
  const navigation = event<{ tabId: number; sourceTabId: number; url: string }>();
  function activate(id: number) {
    const selected = tabById.get(id)!;
    for (const tab of tabById.values()) if (tab.windowId === selected.windowId) tab.active = tab.id === id;
    onActivated.emit({ tabId: id, windowId: selected.windowId });
  }
  const tabs = {
    onActivated, onCreated,
    get: vi.fn(async (id: number) => ({ ...tabById.get(id) })),
    query: vi.fn(async ({ windowId, groupId, active }: { windowId?: number; groupId?: number; active?: boolean }) =>
      [...tabById.values()].filter(tab => (windowId === undefined || tab.windowId === windowId)
        && (groupId === undefined || tab.groupId === groupId) && (active === undefined || Boolean(tab.active) === active))),
    group: vi.fn(async ({ tabIds, groupId }: { tabIds: number[]; groupId: number }) => {
      for (const id of tabIds) tabById.get(id)!.groupId = groupId;
      return groupId;
    }),
    move: vi.fn(async (id: number, { windowId }: { windowId: number }) => { Object.assign(tabById.get(id)!, { windowId, active: false }); }),
    update: vi.fn(async (id: number, patch: { active: boolean }) => { if (patch.active) activate(id); }),
    ungroup: vi.fn(async (ids: number[]) => { for (const id of ids) tabById.get(id)!.groupId = -1; }),
    remove: vi.fn(async (ids: number | number[]) => { for (const id of Array.isArray(ids) ? ids : [ids]) tabById.delete(id); }),
  };
  const windows = { get: vi.fn(async (id: number) => ({ type: id === 12 ? 'popup' : 'normal' })), update: vi.fn() };
  const session = {
    get: vi.fn(async (key: string) => ({ [key]: structuredClone(state[key]) })),
    set: vi.fn(async (items: Record<string, unknown>) => { Object.assign(state, structuredClone(items)); }),
  };
  vi.stubGlobal('chrome', {
    tabs, windows, webNavigation: { onCreatedNavigationTarget: navigation },
    tabGroups: { query: vi.fn(async () => [{ id: 30, title: 'Browsen · informe', windowId: 10 }]) },
    storage: { session },
  });
  const { enforceOwnership, ownership, register } = await import('../src/mv3/ownership.js');
  const { clickedAt, reopened, trackOpenedTabs, watchOpenedTabs } = await import('../src/mv3/opened-tabs.js');
  const { isOwnedAgentTab, listOwnedTabIds, listSpaces, releaseSpaces } = await import('../src/mv3/spaces.js');
  enforceOwnership(vi.fn());
  function registerParent() {
    register(1, 10, 'owner', 'informe');
    ownership(1)!.groupId = 30;
  }
  watchOpenedTabs();
  return { tabById, activate, tabs, windows, navigation, registerParent, trackOpenedTabs, clickedAt, reopened,
    isOwnedAgentTab, listOwnedTabIds, listSpaces, releaseSpaces };
}

afterEach(() => vi.unstubAllGlobals());

it('does not adopt a navigation target or restore a saved selection after worker wake', async () => {
  const { tabById, activate, tabs, windows, navigation, trackOpenedTabs, isOwnedAgentTab } = await setUp(2);
  const run = trackOpenedTabs(1);
  tabById.set(4, { id: 4, windowId: 10, groupId: -1 });
  activate(4);
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://app.test/new' });

  expect(await run.finish()).toEqual([]);
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabs.group).not.toHaveBeenCalled();
  expect(tabById.get(4)?.active).toBe(true);
  expect(windows.update).not.toHaveBeenCalled();
  expect(tabById.get(3)?.active).toBe(true);
  expect(await isOwnedAgentTab(4)).toBe(false);
});

it('rejects opener-only claims from a persisted tab and a personal tab', async () => {
  const { tabById, tabs, trackOpenedTabs, isOwnedAgentTab } = await setUp();
  const ownRun = trackOpenedTabs(1);
  const userRun = trackOpenedTabs(2);
  const child = { id: 4, windowId: 10, groupId: -1, openerTabId: 1, pendingUrl: 'https://app.test/fallback' };
  const unrelated = { id: 5, windowId: 10, groupId: 30, openerTabId: 2 };
  for (const tab of [child, unrelated]) {
    tabById.set(tab.id, tab);
    tabs.onCreated.emit(tab);
  }

  expect(await ownRun.finish()).toEqual([]);
  expect(await isOwnedAgentTab(4)).toBe(false);
  expect(await userRun.finish()).toEqual([]);
  expect(await isOwnedAgentTab(5)).toBe(false);
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabs.group).not.toHaveBeenCalled();
});

it('does not restore an older selection when the user has since selected another tab', async () => {
  const { tabById, activate, tabs, navigation, registerParent, trackOpenedTabs } = await setUp(2);
  registerParent();
  const run = trackOpenedTabs(1);
  tabById.set(4, { id: 4, windowId: 10, groupId: -1 });
  activate(4);
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://app.test/new' });
  activate(1);

  expect(await run.finish()).toEqual([]);
  expect(tabById.get(1)?.active).toBe(true);
  expect(tabs.update).not.toHaveBeenCalled();
});

it('brings a popup opened by a live action into the space, behind the tab the user has', async () => {
  const { tabById, tabs, windows, navigation, registerParent, trackOpenedTabs,
    isOwnedAgentTab, listOwnedTabIds, listSpaces, releaseSpaces } = await setUp();
  registerParent();
  const run = trackOpenedTabs(1);
  const popup = { id: 4, windowId: 12, groupId: -1, active: true, openerTabId: 1 };
  tabById.set(4, popup);
  tabs.onCreated.emit(popup);
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://app.test/popup' });

  expect(await run.finish()).toMatchObject([{ id: 4 }]);
  expect(await isOwnedAgentTab(4)).toBe(true);
  expect(await listOwnedTabIds()).toEqual([1, 4]);
  expect(await listSpaces()).toMatchObject([{ space: 'informe', tabs: [{ id: 1 }, { id: 4 }] }]);
  expect(tabs.move).toHaveBeenCalledExactlyOnceWith(4, { windowId: 10, index: -1 });
  // Moved windows are only drawn again after being in front once; the user's tab returns at once.
  expect(tabs.update.mock.calls).toEqual([[4, { active: true }], [2, { active: true }]]);
  expect(tabById.get(2)?.active).toBe(true);
  expect(windows.update).not.toHaveBeenCalled();

  await releaseSpaces(30, true);
  expect(await isOwnedAgentTab(4)).toBe(false);
  expect(tabById.has(4)).toBe(false);
  expect(tabs.ungroup).not.toHaveBeenCalled();
  expect(tabs.remove).toHaveBeenCalledExactlyOnceWith([1, 4]);
});

it('gives the user their tab back when a live action opens one in front', async () => {
  const { tabById, activate, tabs, registerParent, trackOpenedTabs, isOwnedAgentTab } = await setUp();
  registerParent();
  const run = trackOpenedTabs(1);
  const opened = { id: 4, windowId: 10, groupId: -1, active: true, openerTabId: 1 };
  tabById.set(4, opened);
  activate(4);
  tabs.onCreated.emit({ ...opened, active: true });

  expect(await run.finish()).toMatchObject([{ id: 4 }]);
  expect(tabById.get(2)?.active).toBe(true);
  expect(tabById.get(4)?.groupId).toBe(30);
  expect(await isOwnedAgentTab(4)).toBe(true);
});

it('takes in a target=_blank link, whose opener Chrome reports as the tab of the user', async () => {
  const { tabById, activate, tabs, navigation, registerParent, trackOpenedTabs, isOwnedAgentTab } = await setUp();
  registerParent();
  const run = trackOpenedTabs(1);
  // Chrome counts the agent's own tab as the last one used.
  Object.assign(tabById.get(1)!, { lastAccessed: 9 });
  const opened = { id: 4, windowId: 10, groupId: 30, active: true, openerTabId: 2 };
  tabById.set(4, opened);
  activate(4);
  tabs.onCreated.emit({ ...opened, active: true });
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://app.test/new' });

  expect(await run.finish()).toMatchObject([{ id: 4 }]);
  expect(tabById.get(2)?.active).toBe(true);
  expect(await isOwnedAgentTab(4)).toBe(true);
});

it('includes each fresh inactive child of a live action once in the current run result with credentials and sensitive URL parameters redacted', async () => {
  const { tabById, tabs, navigation, registerParent, listOwnedTabIds } = await setUp();
  registerParent();
  const { runSteps } = await import('../src/mv3/run-steps.js');
  const tab: TabSession = {
    tabId: 1, root: { tabId: 1 }, target: () => ({ tabId: 1 }), children: new Map(),
    check() {}, left: () => Infinity, reqs: new Map(), netOn: false, loading: false,
  };
  const args = { steps: [{ do: 'wait', ms: 1 }], snapshot: false };
  const child = { id: 4, windowId: 10, groupId: -1, openerTabId: 1, active: false, pendingUrl: 'https://user:password@app.test/new?token=secret&page=2' };
  tabById.set(4, child);
  const result = runSteps(tab, args);
  tabs.onCreated.emit(child);
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://user:password@app.test/new?token=secret&page=2' });

  expect(await result).toMatchObject({
    ok: true, newTabs: [{ id: 4, url: 'https://app.test/new?token=REDACTED&page=2' }],
  });
  expect(tabs.group).toHaveBeenCalledTimes(1);
  expect(await listOwnedTabIds('owner')).toEqual([1, 4]);
  expect(await listOwnedTabIds('another')).toEqual([]);
  expect(tabs.update).not.toHaveBeenCalled();
  expect(await runSteps(tab, args)).not.toHaveProperty('newTabs');
});

it('leaves a tab the user opens from an agent tab alone: no adoption, no focus change', async () => {
  const { tabById, activate, tabs, navigation, registerParent, isOwnedAgentTab } = await setUp(1);
  registerParent();
  tabById.set(4, { id: 4, windowId: 10, groupId: -1 });
  activate(4);
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://app.test/user' });
  tabs.onCreated.emit({ ...tabById.get(4)!, openerTabId: 1 });
  expect(tabs.get).not.toHaveBeenCalledWith(4);
  expect(await isOwnedAgentTab(4)).toBe(false);
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabById.get(4)?.active).toBe(true);
});

// The page may open its window seconds after the click. Left alone it stays in front of the user and nobody can close it (tester, 2026-12-23).
// A tab the user opens is never taken: looking at the agent's tab already makes it theirs.
it('takes a window the page opens up to ten seconds after the action, and none later', async () => {
  vi.useFakeTimers();
  const { tabById, tabs, registerParent, trackOpenedTabs, isOwnedAgentTab } = await setUp();
  registerParent();
  trackOpenedTabs(1).stop();
  const soon = { id: 5, windowId: 10, groupId: -1, openerTabId: 1, pendingUrl: 'https://app.test/soon' };
  tabById.set(5, soon);
  await vi.advanceTimersByTimeAsync(9000);
  tabs.onCreated.emit(soon);
  await vi.advanceTimersByTimeAsync(0);
  expect(await isOwnedAgentTab(5)).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  for (const mock of [tabs.get, tabs.group, tabs.update]) mock.mockClear();
  const late = { id: 4, windowId: 10, groupId: -1, openerTabId: 1, pendingUrl: 'https://app.test/late' };
  tabById.set(4, late);
  tabs.onCreated.emit(late);
  expect(await isOwnedAgentTab(4)).toBe(false);
  expect(tabs.group).not.toHaveBeenCalled();
  expect(tabs.update).not.toHaveBeenCalled();
});

it('puts what a shared tab opens behind the tab of the user, without taking it', async () => {
  const { tabById, tabs, trackOpenedTabs, isOwnedAgentTab } = await setUp();
  const { shareTab, unshareTab } = await import('../src/mv3/ownership.js');
  shareTab(2, 'https://app.test');
  const run = trackOpenedTabs(2);
  const opened = { id: 4, windowId: 10, groupId: -1, active: true, openerTabId: 2 };
  for (const tab of tabById.values()) if (tab.windowId === 10) tab.active = false;
  tabById.set(4, opened);
  tabs.onCreated.emit(opened);
  await vi.waitFor(() => expect(tabById.get(2)?.active).toBe(true));
  expect(await run.finish()).toEqual([]);
  expect(await isOwnedAgentTab(4)).toBe(false);
  unshareTab(2);
});

it('tells a page putting back its window in front from the user picking that tab', async () => {
  const { tabById, tabs, registerParent, trackOpenedTabs, clickedAt, reopened } = await setUp();
  registerParent();
  const run = trackOpenedTabs(1), child = { id: 4, windowId: 10, groupId: -1, openerTabId: 1 };
  tabById.set(4, child);
  tabs.onCreated.emit(child);
  await run.finish();
  expect(reopened(4)).toBe(false);
  clickedAt[1] = Date.now();
  // One click explains one jump: a second one is the user insisting.
  expect([reopened(2), reopened(4), reopened(4)]).toEqual([false, true, false]);
  clickedAt[1] = Date.now() - 2001;
  expect(reopened(4)).toBe(false);
});
