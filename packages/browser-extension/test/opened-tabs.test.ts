import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { trackOpenedTabs, watchOpenedTabs } from '../src/mv3/opened-tabs.js';
import { runSteps } from '../src/mv3/run-steps.js';
import { isOwnedAgentTab, listOwnedTabIds, listSpaces, releaseSpaces } from '../src/mv3/spaces.js';

function event<T>() {
  const listeners: ((value: T) => void)[] = [];
  return {
    addListener: (listener: (value: T) => void) => listeners.push(listener),
    emit: (value: T) => listeners.forEach(listener => listener(value)),
  };
}

function setUp(savedActive?: number) {
  type Tab = { id: number; windowId: number; groupId: number; active?: boolean; openerTabId?: number; pendingUrl?: string };
  const tabById = new Map<number, Tab>([
    [1, { id: 1, windowId: 10, groupId: 30 }],
    [2, { id: 2, windowId: 10, groupId: -1, active: true }],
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
    update: vi.fn(async (id: number, patch: { active: boolean }) => { if (patch.active) activate(id); }),
    ungroup: vi.fn(async (ids: number[]) => { for (const id of ids) tabById.get(id)!.groupId = -1; }),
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
  watchOpenedTabs();
  return { tabById, activate, tabs, windows, state, navigation };
}

afterEach(() => vi.unstubAllGlobals());

it('adopts a navigation target with no opener and restores its own window selection after worker wake', async () => {
  const { tabById, activate, tabs, windows, navigation } = setUp(2);
  const run = trackOpenedTabs(1);
  tabById.set(4, { id: 4, windowId: 10, groupId: -1 });
  activate(4);
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://app.test/new' });

  expect(await run.finish()).toEqual([{ id: 4, url: 'https://app.test/new' }]);
  expect(tabs.update).toHaveBeenCalledExactlyOnceWith(2, { active: true });
  expect(tabs.group).toHaveBeenCalledExactlyOnceWith({ tabIds: [4], groupId: 30 });
  expect(windows.update).not.toHaveBeenCalled();
  expect(tabById.get(3)?.active).toBe(true);
  expect(await isOwnedAgentTab(4)).toBe(true);
});

it('uses the opener fallback, leaves background tabs inactive and ignores an unowned opener', async () => {
  const { tabById, tabs } = setUp();
  const ownRun = trackOpenedTabs(1);
  const userRun = trackOpenedTabs(2);
  const child = { id: 4, windowId: 10, groupId: -1, openerTabId: 1, pendingUrl: 'https://app.test/fallback' };
  const unrelated = { id: 5, windowId: 10, groupId: 30, openerTabId: 2 };
  for (const tab of [child, unrelated]) {
    tabById.set(tab.id, tab);
    tabs.onCreated.emit(tab);
  }

  expect(await ownRun.finish()).toEqual([{ id: 4, url: child.pendingUrl }]);
  expect(await userRun.finish()).toEqual([]);
  expect(await isOwnedAgentTab(5)).toBe(false);
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabs.group).toHaveBeenCalledTimes(1);
});

it('does not restore an older selection when the user has since selected another tab', async () => {
  const { tabById, activate, tabs, navigation } = setUp(2);
  const run = trackOpenedTabs(1);
  tabById.set(4, { id: 4, windowId: 10, groupId: -1 });
  activate(4);
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://app.test/new' });
  activate(1);

  expect(await run.finish()).toHaveLength(1);
  expect(tabs.update).not.toHaveBeenCalled();
});

it('keeps a popup owned in the space without grouping or activating it and releases it with the space', async () => {
  const { tabById, tabs, windows, navigation } = setUp();
  const run = trackOpenedTabs(1);
  tabById.set(4, { id: 4, windowId: 12, groupId: -1, active: true });
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://app.test/popup' });

  expect(await run.finish()).toHaveLength(1);
  expect(await isOwnedAgentTab(4)).toBe(true);
  expect(await listOwnedTabIds()).toEqual([1, 4]);
  expect(await listSpaces()).toMatchObject([{ space: 'informe', tabs: [{ id: 1 }, { id: 4 }] }]);
  expect(tabs.group).not.toHaveBeenCalled();
  expect(tabs.update).not.toHaveBeenCalled();
  expect(windows.update).not.toHaveBeenCalled();

  await releaseSpaces(30);
  expect(await isOwnedAgentTab(4)).toBe(false);
  expect(tabById.has(4)).toBe(true);
  expect(tabs.ungroup).toHaveBeenCalledExactlyOnceWith([1]);
});

it('includes each adopted tab once in the current run result with credentials and sensitive URL parameters redacted', async () => {
  const { tabById, tabs, navigation } = setUp();
  const tab: TabSession = {
    tabId: 1, root: { tabId: 1 }, target: () => ({ tabId: 1 }), children: new Map(),
    check() {}, remaining: () => Infinity, inflight: new Map(), networkTracked: false, loading: false,
  };
  const args = { steps: [{ do: 'wait', ms: 1 }], snapshot: false };
  const child = { id: 4, windowId: 10, groupId: -1, openerTabId: 2, pendingUrl: 'about:blank' };
  tabById.set(4, child);
  const result = runSteps(tab, args);
  tabs.onCreated.emit(child);
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://user:password@app.test/new?token=secret&page=2' });

  expect(await result).toMatchObject({
    ok: true, newTabs: [{ id: 4, url: 'https://app.test/new?token=REDACTED&page=2' }],
  });
  expect(tabs.group).toHaveBeenCalledTimes(1);
  expect(await runSteps(tab, args)).not.toHaveProperty('newTabs');
});

it('leaves a tab the user opens from an agent tab alone: no adoption, no focus change', async () => {
  // Earlier tests ran steps on tab 1: move past their grace.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.now() + 60_000);
  const { tabById, activate, tabs, navigation } = setUp(1);
  tabById.set(4, { id: 4, windowId: 10, groupId: -1 });
  activate(4);
  navigation.emit({ tabId: 4, sourceTabId: 1, url: 'https://app.test/user' });
  await new Promise(resolve => setTimeout(resolve, 20));
  vi.useRealTimers();
  expect(tabs.get).not.toHaveBeenCalledWith(4);
  expect(await isOwnedAgentTab(4)).toBe(false);
  expect(tabs.update).not.toHaveBeenCalled();
  expect(tabById.get(4)?.active).toBe(true);
});

it('adopts a tab the page opens shortly after the run, but not once the grace has passed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const { tabById, tabs } = setUp();
    trackOpenedTabs(1).stop();
    vi.advanceTimersByTime(9000);
    const late = { id: 4, windowId: 10, groupId: -1, openerTabId: 1, pendingUrl: 'https://app.test/late' };
    tabById.set(4, late);
    tabs.onCreated.emit(late);
    await vi.waitFor(async () => expect(await isOwnedAgentTab(4)).toBe(true));
    vi.advanceTimersByTime(2000);
    const after = { id: 5, windowId: 10, groupId: -1, openerTabId: 1, pendingUrl: 'https://app.test/after' };
    tabById.set(5, after);
    tabs.onCreated.emit(after);
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(await isOwnedAgentTab(5)).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});
