import { afterEach, expect, it, vi } from 'vitest';

type Group = { id: number; title?: string; collapsed?: boolean; color?: string };
type Tab = { id: number; groupId?: number; title?: string; url?: string; active?: boolean; windowId?: number };
type Owned = { groups: number[]; tabs: number[]; popups?: Record<number, { groupId: number; windowId: number }> };

function removedEvent<T>() {
  const listeners = new Set<(value: T) => void>();
  return {
    addListener: vi.fn((listener: (value: T) => void) => { listeners.add(listener); }),
    emit: (value: T) => { for (const listener of listeners) listener(value); },
  };
}

function setUp(owned: Owned = { groups: [], tabs: [] }) {
  const groups = new Map<number, Group>();
  const tabsById = new Map<number, Tab>();
  const stored = { agentSpaces: structuredClone(owned) };
  let nextGroup = 70;
  const tabs = {
    get: vi.fn(async (id: number) => tabsById.get(id)),
    group: vi.fn(async ({ tabIds, groupId }: { tabIds: number[]; groupId?: number }) => {
      const id = groupId ?? nextGroup++;
      if (groupId === undefined) groups.set(id, { id });
      for (const tabId of tabIds) tabsById.set(tabId, { ...tabsById.get(tabId), id: tabId, groupId: id });
      return id;
    }),
    query: vi.fn(async ({ groupId, active }: { groupId: number; active?: boolean }) => [...tabsById.values()].filter(tab => tab.groupId === groupId && (!active || tab.active))),
    ungroup: vi.fn(async (ids: number | number[]) => {
      for (const id of Array.isArray(ids) ? ids : [ids]) tabsById.set(id, { ...tabsById.get(id), id, groupId: -1 });
    }),
    remove: vi.fn(async (ids: number | number[]) => {
      for (const id of Array.isArray(ids) ? ids : [ids]) {
        tabsById.delete(id);
        tabs.onRemoved.emit(id);
      }
    }),
    onRemoved: removedEvent<number>(),
  };
  const tabGroups = {
    query: vi.fn(async ({ title }: { title?: string }) => [...groups.values()].filter(group => !title || group.title === title)),
    update: vi.fn(async (id: number, patch: Omit<Group, 'id'>) => { groups.set(id, { ...groups.get(id), ...patch, id }); }),
    onRemoved: removedEvent<Group>(),
  };
  const session = {
    get: vi.fn(async () => structuredClone(stored)),
    set: vi.fn(async (items: typeof stored) => { Object.assign(stored, structuredClone(items)); }),
  };
  vi.stubGlobal('chrome', { tabs, tabGroups, storage: { session } });
  return { groups, tabsById, stored, tabs, tabGroups, session };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('creates one collapsed group for five concurrent tabs in a new space', async () => {
  const { groups, tabs, stored, tabGroups } = setUp();
  const { addToSpace, spaceTabs } = await import('../src/mv3/spaces.js');
  const tabIds = [1, 2, 3, 4, 5];

  await Promise.all(tabIds.map(id => addToSpace(id, 'informe')));

  expect([...groups.values()]).toEqual([{ id: 70, title: 'B·inform', collapsed: true, color: 'purple' }]);
  expect(tabGroups.update).toHaveBeenCalledTimes(1);
  expect(tabs.group.mock.calls.map(([args]) => args)).toEqual([
    { tabIds: [1] }, ...tabIds.slice(1).map(id => ({ tabIds: [id], groupId: 70 })),
  ]);
  expect(stored.agentSpaces).toEqual({ groups: [70], tabs: tabIds, groupKeys: { 70: 'informe' } });
  expect((await spaceTabs('informe')).map(tab => tab.id)).toEqual(tabIds);
});

it('lets the next caller create the group after a failed attempt', async () => {
  const { tabs, groups } = setUp();
  const { addToSpace } = await import('../src/mv3/spaces.js');
  tabs.group.mockRejectedValueOnce(new Error('Tab gone'));

  const [failed, succeeded] = await Promise.allSettled([addToSpace(1, 'informe'), addToSpace(2, 'informe')]);

  expect(failed).toEqual({ status: 'rejected', reason: new Error('Tab gone') });
  expect(succeeded.status).toBe('fulfilled');
  expect(groups.size).toBe(1);
  expect(tabs.group).toHaveBeenLastCalledWith({ tabIds: [2] });
});

it('prunes a tab removed while it is waiting for its space lock', async () => {
  const { stored, tabs, tabGroups } = setUp();
  const { addToSpace } = await import('../src/mv3/spaces.js');
  let releaseUpdate!: () => void;
  let announceUpdate!: () => void;
  const updatePaused = new Promise<void>(resolve => { releaseUpdate = resolve; });
  const updateStarted = new Promise<void>(resolve => { announceUpdate = resolve; });
  const update = tabGroups.update.getMockImplementation()!;
  tabGroups.update.mockImplementationOnce(async (id, patch) => {
    announceUpdate();
    await updatePaused;
    await update(id, patch);
  });

  const first = addToSpace(1, 'informe');
  await updateStarted;
  const second = addToSpace(2, 'informe');
  const closed = expect(second).rejects.toThrow('Tab closed');
  tabs.onRemoved.emit(2);
  tabs.group.mockRejectedValueOnce(new Error('Tab closed'));
  releaseUpdate();
  await first;
  await closed;

  expect(stored.agentSpaces).toEqual({ groups: [70], tabs: [1], groupKeys: { 70: 'informe' } });
});

it('serializes explicit pruning and skips writes for IDs it does not own', async () => {
  const { stored, session } = setUp({ groups: [10, 11], tabs: [20, 21] });
  const { forgetTab, forgetGroup } = await import('../src/mv3/spaces.js');

  await Promise.all([forgetTab(20), forgetGroup(10), forgetTab(99), forgetGroup(99)]);

  expect(stored.agentSpaces).toEqual({ groups: [11], tabs: [21] });
  expect(session.set).toHaveBeenCalledTimes(2);
});

it('registers cleanup once per event and prunes tab and group removals', async () => {
  const first = setUp({ groups: [10, 11], tabs: [20, 21] });
  const { listSpaces, spaceTabs, forgetTab } = await import('../src/mv3/spaces.js');
  const removedCalls = first.tabs.onRemoved.addListener.mock.calls.length;
  expect(removedCalls).toBeGreaterThanOrEqual(1);
  expect(first.tabGroups.onRemoved.addListener).toHaveBeenCalledTimes(1);

  await listSpaces();
  await spaceTabs('informe');
  first.tabs.onRemoved.emit(20);
  first.tabGroups.onRemoved.emit({ id: 10 });
  await forgetTab(-1);
  expect(first.stored.agentSpaces).toEqual({ groups: [11], tabs: [21] });
  expect(first.tabs.onRemoved.addListener).toHaveBeenCalledTimes(removedCalls);
  expect(first.tabGroups.onRemoved.addListener).toHaveBeenCalledTimes(1);

  const second = setUp({ groups: [12], tabs: [22] });
  await listSpaces();
  second.tabs.onRemoved.emit(22);
  second.tabGroups.onRemoved.emit({ id: 12 });
  await forgetTab(-1);
  expect(second.stored.agentSpaces).toEqual({ groups: [], tabs: [] });
  expect(second.tabs.onRemoved.addListener).toHaveBeenCalledTimes(1);
  expect(second.tabGroups.onRemoved.addListener).toHaveBeenCalledTimes(1);
});

it('only reuses, lists and closes owned tabs in an owned group', async () => {
  const { groups, tabsById, tabs, tabGroups, stored } = setUp({ groups: [71], tabs: [2, 3] });
  for (const id of [70, 71]) groups.set(id, { id, title: 'Browsen · informe', collapsed: false });
  tabsById.set(1, { id: 1, groupId: 71, title: 'User tab in agent group' });
  tabsById.set(2, { id: 2, groupId: 71, title: 'Agent tab', url: 'https://app.test/path?token=example#token=example' });
  tabsById.set(3, { id: 3, groupId: 70, title: 'Agent tab in user group' });
  const { addToSpace, listSpaces, spaceTabs, closeSpace, forgetTab } = await import('../src/mv3/spaces.js');

  await addToSpace(4, 'informe');
  expect(tabs.group).toHaveBeenCalledExactlyOnceWith({ tabIds: [4], groupId: 71 });
  expect(tabGroups.update).toHaveBeenCalledExactlyOnceWith(71, { collapsed: true });
  expect((await spaceTabs('informe')).map(tab => tab.id)).toEqual([2, 4]);
  expect(await listSpaces()).toEqual([{ space: 'informe', tabs: [
    { id: 2, title: 'Agent tab', url: 'https://app.test/path?token=REDACTED' },
    { id: 4, title: '', url: '' },
  ] }]);
  expect(await closeSpace('informe')).toEqual({ space: 'informe', closed: 2 });
  expect(tabs.remove).toHaveBeenCalledExactlyOnceWith([2, 4]);
  await forgetTab(-1);
  expect([...tabsById.keys()]).toEqual([1, 3]);
  expect(stored.agentSpaces.tabs).toEqual([3]);
});

it('handles Chrome mocks without tab groups, removal listeners or session storage', async () => {
  const { listSpaces, spaceTabs, addToSpace, forgetTab, forgetGroup, closeSpace,
    isOwnedAgentTab, listOwnedTabIds } = await import('../src/mv3/spaces.js');
  vi.stubGlobal('chrome', { tabs: {} });

  await expect(listSpaces()).resolves.toEqual([]);
  await expect(spaceTabs('informe')).resolves.toEqual([]);
  await expect(closeSpace('informe')).resolves.toEqual({ space: 'informe', closed: 0 });
  await expect(addToSpace(1, 'informe')).resolves.toBeUndefined();
  await expect(forgetTab(1)).resolves.toBeUndefined();
  await expect(forgetGroup(1)).resolves.toBeUndefined();
  await expect(isOwnedAgentTab(1)).resolves.toBe(false);
  await expect(listOwnedTabIds()).resolves.toEqual([]);
});

it('recognizes only tracked tabs currently in owned groups', async () => {
  const { tabsById } = setUp({ groups: [71], tabs: [2, 3, 5] });
  tabsById.set(2, { id: 2, groupId: 71, url: 'https://a.test/' });
  tabsById.set(3, { id: 3, groupId: 70 });
  tabsById.set(4, { id: 4, groupId: 71 });
  const { isOwnedAgentTab, listOwnedTabIds } = await import('../src/mv3/spaces.js');
  await expect(Promise.all([2, 3, 4, 5].map(isOwnedAgentTab))).resolves.toEqual([true, false, false, false]);
  await expect(listOwnedTabIds()).resolves.toEqual([2]);
  tabsById.set(2, { id: 2, groupId: -1 });
  await expect(isOwnedAgentTab(2)).resolves.toBe(false);
  await expect(listOwnedTabIds()).resolves.toEqual([]);
});

it('re-reads space tabs on retry, still closes the tabs it ungrouped and protects whichever tab is now active', async () => {
  vi.useFakeTimers();
  const { groups, tabs, tabsById } = setUp({ groups: [71], tabs: [2, 3, 4] });
  groups.set(71, { id: 71, title: 'Browsen · informe' });
  for (const id of [2, 3, 4]) tabsById.set(id, { id, groupId: 71 });
  tabs.remove.mockImplementationOnce(async () => {
    tabsById.set(3, { id: 3, groupId: -1, active: true });
    throw new Error('Tabs cannot be edited right now');
  });
  const { closeSpace } = await import('../src/mv3/spaces.js');
  const pending = closeSpace('informe', { protectActive: true });
  await vi.advanceTimersByTimeAsync(120);
  await expect(pending).resolves.toEqual({ space: 'informe', closed: 2, skippedActive: 1 });
  expect(tabs.ungroup.mock.calls).toEqual([[[2, 3, 4]], [[2, 4]]]);
  expect(tabs.remove.mock.calls).toEqual([[[2, 3, 4]], [[2, 4]]]);
  expect([...tabsById.keys()]).toEqual([3]);
});

it('closes one owned tab and forgets it while preserving other tabs in the group', async () => {
  const { tabsById, tabs, stored } = setUp({ groups: [71], tabs: [2, 3] });
  tabsById.set(2, { id: 2, groupId: 71, url: 'https://a.test/' });
  tabsById.set(3, { id: 3, groupId: 71 });
  const { closeOwnedTab } = await import('../src/mv3/spaces.js');

  await expect(closeOwnedTab(2)).resolves.toEqual({ tabId: 2, closed: true });
  expect(tabs.remove).toHaveBeenCalledExactlyOnceWith(2);
  expect([...tabsById.keys()]).toEqual([3]);
  expect(stored.agentSpaces).toEqual({ groups: [71], tabs: [3] });
});

it.each([false, true])('forgets a missing tab (tabs.get rejects: %s)', async rejects => {
  const { tabs, stored } = setUp({ groups: [71], tabs: [2] });
  if (rejects) tabs.get.mockRejectedValueOnce(new Error('No tab with id: 2.'));
  const { closeOwnedTab } = await import('../src/mv3/spaces.js');
  await expect(closeOwnedTab(2)).resolves.toEqual({ tabId: 2, closed: false });
  expect(tabs.remove).not.toHaveBeenCalled();
  expect(stored.agentSpaces.tabs).toEqual([]);
});

it.each([[1, 71], [2, 70], [2, -1], [2, undefined]])('protects tab %s in group %s', async (id, groupId) => {
  const { tabs, tabsById, stored } = setUp({ groups: [71], tabs: [2] });
  tabsById.set(id, { id, ...(groupId === undefined ? {} : { groupId }) });
  const { closeOwnedTab } = await import('../src/mv3/spaces.js');
  await expect(closeOwnedTab(id)).rejects.toThrow(/^TAB_NOT_IN_AGENT_SPACE$/);
  expect(tabs.get).toHaveBeenCalledTimes(id === 2 ? 1 : 0);
  expect(tabs.remove).not.toHaveBeenCalled();
  expect(stored.agentSpaces.tabs).toEqual([2]);
});

it('rejects closing an active tab in its own group', async () => {
  const { tabs, tabsById, stored } = setUp({ groups: [71], tabs: [2] });
  tabsById.set(2, { id: 2, groupId: 71, active: true });
  const { closeOwnedTab } = await import('../src/mv3/spaces.js');
  await expect(closeOwnedTab(2)).rejects.toThrow(/^TAB_ACTIVE$/);
  expect(tabs.remove).not.toHaveBeenCalled();
  expect(stored.agentSpaces.tabs).toEqual([2]);
});

// Chrome focuses the popup window it opens, so an agent popup stays protected only while handed over.
it.each([[false, true], [true, false]])('closes a focused agent popup unless it is handed over (handover: %s)', async (handover, closes) => {
  const { tabs, tabsById, groups } = setUp({ groups: [71], tabs: [2, 9], popups: { 9: { groupId: 71, windowId: 5 } } });
  vi.stubGlobal('chrome', { ...globalThis.chrome, windows: { get: vi.fn(async () => ({ id: 5, focused: true })) } });
  groups.set(71, { id: 71, title: 'Browsen · informe' });
  tabsById.set(2, { id: 2, groupId: 71, url: 'https://a.test/' });
  tabsById.set(9, { id: 9, groupId: -1, windowId: 5, active: true });
  const { setHandedOver } = await import('../src/mv3/cdp-session.js');
  setHandedOver(9, handover);
  const { closeOwnedTab, closeSpace } = await import('../src/mv3/spaces.js');
  try {
    if (closes) await expect(closeOwnedTab(9)).resolves.toEqual({ tabId: 9, closed: true });
    else await expect(closeOwnedTab(9)).rejects.toThrow(/^TAB_ACTIVE$/);
    await expect(closeSpace('informe', { protectActive: true })).resolves.toEqual(
      closes ? { space: 'informe', closed: 1 } : { space: 'informe', closed: 1, skippedActive: 1 });
  } finally {
    setHandedOver(9, false);
  }
  expect(tabs.remove).toHaveBeenCalledTimes(closes ? 2 : 1);
});

it('says which agent tab it left open because the user is looking at it', async () => {
  const { tabs, tabsById, groups } = setUp({ groups: [71], tabs: [2, 3] });
  groups.set(71, { id: 71, title: 'Browsen · informe' });
  tabsById.set(2, { id: 2, groupId: 71, windowId: 5 });
  tabsById.set(3, { id: 3, groupId: 71, windowId: 5, active: true });
  const { enforceOwnership, ownership, register } = await import('../src/mv3/ownership.js');
  const { closeSpace } = await import('../src/mv3/spaces.js');
  enforceOwnership(vi.fn());
  for (const id of [2, 3]) { register(id, 5, 'owner', 'informe'); ownership(id)!.groupId = 71; }
  ownership(3)!.guest = true;
  await expect(closeSpace('informe', { protectActive: true })).resolves.toEqual({ space: 'informe', closed: 1, skippedActive: 1 });
  expect(tabs.remove).toHaveBeenCalledExactlyOnceWith([2]);
});

it('reads the current group after checking ownership in storage', async () => {
  const { tabs, tabsById, session, stored } = setUp({ groups: [71], tabs: [2] });
  tabsById.set(2, { id: 2, groupId: 71, url: 'https://a.test/' });
  session.get.mockImplementationOnce(async () => {
    tabsById.set(2, { id: 2, groupId: -1 });
    return structuredClone(stored);
  });
  const { closeOwnedTab } = await import('../src/mv3/spaces.js');
  await expect(closeOwnedTab(2)).rejects.toThrow(/^TAB_NOT_IN_AGENT_SPACE$/);
  expect(tabs.remove).not.toHaveBeenCalled();
});

it.each(['CANCELLED', 'RUN_DEADLINE'])('checks %s again after reading the tab', async code => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { tabs } = setUp({ groups: [71], tabs: [2] });
  const controller = new AbortController();
  tabs.get.mockImplementationOnce(async () => {
    if (code === 'CANCELLED') controller.abort();
    else vi.setSystemTime(30);
    return { id: 2, groupId: 71 };
  });
  const { closeOwnedTab } = await import('../src/mv3/spaces.js');
  await expect(closeOwnedTab(2, { signal: controller.signal, deadline: 30 })).rejects.toThrow(code);
  expect(tabs.remove).not.toHaveBeenCalled();
});

it.each(['CANCELLED', 'RUN_DEADLINE'])('ends retry backoff early on %s', async code => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { tabs, tabsById } = setUp({ groups: [71], tabs: [2] });
  tabsById.set(2, { id: 2, groupId: 71, url: 'https://a.test/' });
  tabs.remove.mockRejectedValueOnce(new Error('Tabs cannot be edited right now'));
  const { closeOwnedTab } = await import('../src/mv3/spaces.js');
  const controller = new AbortController();
  const pending = expect(closeOwnedTab(2, { signal: controller.signal, deadline: 30 })).rejects.toThrow(code);
  await vi.advanceTimersByTimeAsync(0);
  if (code === 'CANCELLED') controller.abort();
  else await vi.advanceTimersByTimeAsync(30);
  await pending;
  expect(vi.getTimerCount()).toBe(0);
  expect(tabs.remove).toHaveBeenCalledExactlyOnceWith(2);
});

it('refuses to retry removal when the owned tab left the group during a tab-strip lock', async () => {
  vi.useFakeTimers();
  try {
    const { tabs, tabsById } = setUp({ groups: [71], tabs: [2] });
    tabsById.set(2, { id: 2, groupId: 71, url: 'https://a.test/' });
    tabs.remove.mockImplementationOnce(async () => {
      tabsById.set(2, { id: 2, groupId: -1 });
      throw new Error('Tabs cannot be edited right now');
    });
    const { closeOwnedTab } = await import('../src/mv3/spaces.js');
    const pending = expect(closeOwnedTab(2)).rejects.toThrow(/^TAB_NOT_IN_AGENT_SPACE$/);
    await vi.advanceTimersByTimeAsync(120);
    await pending;
    expect(tabs.remove).toHaveBeenCalledExactlyOnceWith(2);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [undefined, 'agente'],
  [42, 'agente'],
  [' \t\n ', 'agente'],
  ['\t revisión\r\n mensual  ', 'revisión mensual'],
  ['á'.repeat(41), 'á'.repeat(40)],
])('normalizes spaceName(%j) to %j', async (raw, expected) => {
  const { spaceName } = await import('../src/mv3/spaces.js');
  expect(spaceName(raw)).toBe(expected);
});

it('pins new groups to an explicit or tab windowId and exposes spaceWindowId', async () => {
  const { groups, tabs } = setUp();
  tabs.get.mockImplementation(async id => ({ id, windowId: 42 }));
  (globalThis.chrome.tabGroups.update as ReturnType<typeof vi.fn>).mockImplementation(async (id: number, patch: Record<string, unknown>) => {
    groups.set(id, { ...groups.get(id), ...patch, id, windowId: 42 } as Group);
  });
  const { addToSpace, spaceWindowId } = await import('../src/mv3/spaces.js');

  await addToSpace(1, 'informe', 42);
  await addToSpace(2, 'informe2');

  expect(tabs.group.mock.calls.map(([args]) => args)).toEqual([
    { tabIds: [1], createProperties: { windowId: 42 } },
    { tabIds: [2], createProperties: { windowId: 42 } },
  ]);
  await expect(spaceWindowId('informe')).resolves.toBe(42);
  await expect(spaceWindowId('missing')).resolves.toBeUndefined();
});

it('retries transient tab-strip lock errors when creating a space group', async () => {
  vi.useFakeTimers();
  try {
    const { tabs, groups } = setUp();
    tabs.group.mockRejectedValueOnce(new Error('Tabs cannot be edited right now (user may be dragging a tab).'));
    const { addToSpace } = await import('../src/mv3/spaces.js');

    const pending = addToSpace(1, 'informe');
    await vi.advanceTimersByTimeAsync(120);
    await pending;

    expect(tabs.group).toHaveBeenCalledTimes(2);
    expect(groups.size).toBe(1);
  } finally {
    vi.useRealTimers();
  }
});

it('starts the idle countdown when a tab joins a space', async () => {
  setUp();
  const create = vi.fn(async () => {});
  vi.stubGlobal('chrome', { ...globalThis.chrome, alarms: { create } });
  const { addToSpace } = await import('../src/mv3/spaces.js');
  await addToSpace(1, 'informe');
  expect(create).toHaveBeenCalledExactlyOnceWith('browsen-space-idle:70', { delayInMinutes: 10 });
});

it('restarts the idle countdown only for owned agent groups', async () => {
  const { tabsById } = setUp({ groups: [71], tabs: [2, 3] });
  tabsById.set(2, { id: 2, groupId: 71, url: 'https://a.test/' });
  tabsById.set(3, { id: 3, groupId: 99 });
  const create = vi.fn(async () => {});
  vi.stubGlobal('chrome', { ...globalThis.chrome, alarms: { create } });
  const { touchSpaces, SPACE_IDLE_MINUTES } = await import('../src/mv3/spaces.js');
  await touchSpaces([2, 3, 404]);
  expect(create).toHaveBeenCalledExactlyOnceWith('browsen-space-idle:71', { delayInMinutes: SPACE_IDLE_MINUTES });
  expect(SPACE_IDLE_MINUTES).toBe(10);
});

it('closes untouched tabs in idle and orphan agent groups, preserves active ones, and waits while handed over', async () => {
  const { groups, tabsById, tabs, stored } = setUp({ groups: [71, 72, 74], tabs: [2, 3, 6, 7] });
  groups.set(71, { id: 71, title: 'Browsen · informe' });
  groups.set(72, { id: 72, title: 'Browsen · otro' });
  groups.set(73, { id: 73, title: 'Browsen · agente' });
  groups.set(74, { id: 74, title: 'Browsen · login' });
  groups.set(75, { id: 75, title: 'Facturas' });
  for (const [id, groupId] of [[2, 71], [3, 72], [4, 73], [5, 75], [6, 74]] as const) tabsById.set(id, { id, groupId });
  tabsById.set(7, { id: 7, groupId: 71, active: true });
  const create = vi.fn(async () => {});
  vi.stubGlobal('chrome', { ...globalThis.chrome, alarms: { create } });
  const { setHandedOver } = await import('../src/mv3/cdp-session.js');
  setHandedOver(6, true);
  const { releaseSpaces } = await import('../src/mv3/spaces.js');
  try {
    await releaseSpaces(71);
    await releaseSpaces(74);
  } finally {
    setHandedOver(6, false);
  }
  // 71 was idle (tab 2 closed, active tab 7 kept), 73 was left by an earlier session; 72 is live and 75 a user group.
  expect(tabs.ungroup).not.toHaveBeenCalled();
  expect(tabs.remove.mock.calls).toEqual([[[2]], [[4]]]);
  expect([...tabsById.values()].map(tab => [tab.id, tab.groupId])).toEqual([[3, 72], [5, 75], [6, 74], [7, 71]]);
  expect(stored.agentSpaces).toEqual({ groups: [72, 74], tabs: [3, 6] });
  expect(create).toHaveBeenCalledExactlyOnceWith('browsen-space-idle:74', { delayInMinutes: 10 });
});

it('clears private location when idle release closes the tab, and silences beforeunload while respecting newly active tabs', async () => {
  const { groups, tabs, tabsById } = setUp({ groups: [71], tabs: [2, 3] });
  tabsById.set(2, { id: 2, groupId: 71, url: 'https://app.test/private-row' });
  tabsById.set(3, { id: 3, groupId: 71, url: 'https://app.test/draft' });
  groups.set(71, { id: 71, title: 'Browsen · informe' });
  const executeScript = vi.fn(async ({ target }: { target: { tabId: number } }) => {
    if (target.tabId === 3) tabsById.set(3, { id: 3, groupId: 71, url: 'https://app.test/draft', active: true });
    return [{ result: false }];
  });
  vi.stubGlobal('chrome', { ...globalThis.chrome, scripting: { executeScript } });
  const { releaseSpaces, protectTabLocation, privateTabIds } = await import('../src/mv3/spaces.js');
  await protectTabLocation(2);
  await releaseSpaces(71);
  expect(executeScript).toHaveBeenCalledTimes(2);
  expect(tabs.ungroup).not.toHaveBeenCalled();
  expect(tabs.remove).toHaveBeenCalledExactlyOnceWith([2]);
  expect(tabsById.has(2)).toBe(false);
  expect(tabsById.has(3)).toBe(true);
  await vi.waitFor(async () => expect(await privateTabIds()).toEqual([]));
});

it('displays a friendly group label while preserving the opaque space key for the owner', async () => {
  const { groups, tabsById } = setUp();
  tabsById.set(10, { id: 10, windowId: 1, groupId: -1, active: false, url: 'https://example.test/' });
  const { register } = await import('../src/mv3/ownership.js');
  const { addToSpace, closeSpace, listSpaces } = await import('../src/mv3/spaces.js');
  const key = 'f3556c06-9a1b-4c2d-8e3f-111111111111';
  const ownerId = '/' + key;
  register(10, 1, ownerId, key);
  await addToSpace(10, key, 1, ownerId, 'agente');
  expect([...groups.values()]).toEqual([{ id: 70, title: 'B·ag', collapsed: true, color: 'purple' }]);
  expect(await listSpaces(ownerId)).toEqual([{ space: key, tabs: [{ id: 10, title: '', url: 'https://example.test/' }] }]);
  expect(await listSpaces(undefined, true)).toEqual([{ space: key, tabs: [{ id: 10, title: '', url: 'https://example.test/' }] }]);
  expect(await listSpaces()).toEqual([{ space: 'agente', tabs: [{ id: 10, title: '', url: 'https://example.test/' }] }]);
  expect(await closeSpace('agente')).toEqual({ space: 'agente', closed: 1 });
});

it('closes a group left without owner when the extension process restarted', async () => {
  const { groups, tabsById, tabs } = setUp({ groups: [71, 72], tabs: [2, 3] });
  groups.set(71, { id: 71, title: 'Browsen · informe' });
  groups.set(72, { id: 72, title: 'Browsen · vivo' });
  tabsById.set(2, { id: 2, groupId: 71, windowId: 1 });
  tabsById.set(3, { id: 3, groupId: 72, windowId: 1 });
  const { register } = await import('../src/mv3/ownership.js');
  register(3, 1, 'agent', 'vivo');
  const { releaseSpaces } = await import('../src/mv3/spaces.js');
  await releaseSpaces(71);
  expect(tabs.ungroup).not.toHaveBeenCalled();
  expect(tabs.remove.mock.calls).toEqual([[[2]]]);
  expect(tabsById.has(2)).toBe(false);
  expect(tabsById.get(3)?.groupId).toBe(72);
});

it('keeps a tab the user came to look at while the page was being asked about leaving', async () => {
  const { tabsById, tabs } = setUp({ groups: [71], tabs: [2] });
  tabsById.set(2, { id: 2, groupId: 71, url: 'https://a.test/' });
  vi.stubGlobal('chrome', { ...globalThis.chrome, scripting: { executeScript: async () => {
    tabsById.set(2, { id: 2, groupId: 71, active: true });
    return [{ result: false }];
  } } });
  const { closeOwnedTab } = await import('../src/mv3/spaces.js');
  await expect(closeOwnedTab(2)).rejects.toThrow('TAB_ACTIVE');
  expect(tabs.remove).not.toHaveBeenCalled();
});

it('reuses a single group per ownerId across different space names', async () => {
  const { groups, tabsById } = setUp();
  tabsById.set(10, { id: 10, windowId: 1, groupId: -1, active: false, url: 'https://yt.test/a' });
  tabsById.set(11, { id: 11, windowId: 1, groupId: -1, active: false, url: 'https://yt.test/b' });
  const { register } = await import('../src/mv3/ownership.js');
  const { addToSpace, spaceTabs } = await import('../src/mv3/spaces.js');
  register(10, 1, 'agenteA', 'yt-openmac');
  register(11, 1, 'agenteA', 'yt-upload-v1');
  await Promise.all([
    addToSpace(10, 'yt-openmac', 1, 'agenteA'),
    addToSpace(11, 'yt-upload-v1', 1, 'agenteA'),
  ]);
  expect(groups.size).toBe(1);
  expect((await spaceTabs('yt-upload-v1', 'agenteA')).map(t => t.id)).toEqual([10, 11]);
});

it('keeps groups strictly isolated between different ownerIds', async () => {
  const { groups, tabsById } = setUp();
  tabsById.set(10, { id: 10, windowId: 1, groupId: -1, active: false, url: 'https://a.test/' });
  tabsById.set(20, { id: 20, windowId: 1, groupId: -1, active: false, url: 'https://b.test/' });
  const { register } = await import('../src/mv3/ownership.js');
  const { addToSpace, spaceTabs, closeSpace } = await import('../src/mv3/spaces.js');
  register(10, 1, 'agenteA', 'agente');
  register(20, 1, 'agenteB', 'agente');
  await addToSpace(10, 'agente', 1, 'agenteA');
  await addToSpace(20, 'agente', 1, 'agenteB');
  expect(groups.size).toBe(2);
  expect((await spaceTabs('agente', 'agenteA')).map(t => t.id)).toEqual([10]);
  expect((await spaceTabs('agente', 'agenteB')).map(t => t.id)).toEqual([20]);
  await closeSpace('agente', { ctx: { ownerId: 'agenteA' } });
  expect(tabsById.has(10)).toBe(false);
  expect(tabsById.has(20)).toBe(true);
});

it('disambiguates colliding B· prefixes and never releases manual B· user groups', async () => {
  const { groups, tabsById, tabs } = setUp();
  groups.set(99, { id: 99, title: 'B·notas', color: 'blue' });
  tabsById.set(99, { id: 99, groupId: 99, url: 'https://user.test/' });
  tabsById.set(1, { id: 1, windowId: 1, groupId: -1, url: 'https://a.test/' });
  tabsById.set(2, { id: 2, windowId: 1, groupId: -1, url: 'https://b.test/' });
  const { addToSpace, releaseSpaces } = await import('../src/mv3/spaces.js');

  await addToSpace(1, 'proyecto-alpha');
  await addToSpace(2, 'proyecto-beta');
  expect(groups.get(70)?.title).toBe('B·proyec');
  expect(groups.get(71)?.title).not.toBe('B·proyec');
  expect(groups.get(71)?.title?.startsWith('B·proy')).toBe(true);

  await releaseSpaces(undefined, true);
  expect(tabsById.has(99)).toBe(true);
  expect(tabs.remove).not.toHaveBeenCalledWith([99]);
});
