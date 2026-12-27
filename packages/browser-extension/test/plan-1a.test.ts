import { afterEach, expect, it, vi } from 'vitest';

function event() {
  const handlers = new Set<(...args: unknown[]) => void>();
  return {
    addListener: (fn: (...args: unknown[]) => void) => handlers.add(fn),
    removeListener: (fn: (...args: unknown[]) => void) => handlers.delete(fn),
    emit: (...args: unknown[]) => handlers.forEach(fn => fn(...args)),
  };
}

type Data = Record<string, unknown>;
const url = 'https://app.test/', space = 'proyecto';
async function setup() {
  vi.resetModules();
  const saved: Data = { permissionLevel: 'no_ask', agentSpaces: { tabs: [10], groups: [1] } };
  const storage = {
    get: async () => ({ ...saved }),
    set: async (v: Data) => { Object.assign(saved, v); },
    remove: async (k: string | string[]) => { for (const key of Array.isArray(k) ? k : [k]) delete saved[key]; },
  };
  const frame = { documentId: 'doc-1', documentLifecycle: 'active', url, frameId: 0 };
  const personal = { id: 10, windowId: 2, groupId: 1, active: false, url, status: 'complete' };
  const data = new Map([[10, personal]]);
  const groups = [{ id: 1, windowId: 2, title: 'Browsen · ' + space }];
  const tabs = {
    onActivated: event(), onUpdated: event(), onCreated: event(), onRemoved: event(), onReplaced: event(),
    query: async ({ groupId }: { groupId?: number }) => [...data.values()].filter(t => groupId === undefined || t.groupId === groupId),
    get: vi.fn(async (id: number) => ({ ...data.get(id)! })),
    create: vi.fn(async (props: Data) => {
      const t = { ...personal, groupId: -1, id: data.size + 10, ...props };
      data.set(t.id, t);
      return { ...t };
    }),
    group: vi.fn(async ({ tabIds, groupId }: { tabIds: number[]; groupId?: number }) => {
      const id = groupId ?? groups.length + 1;
      if (!groupId) groups.push({ id, windowId: 2, title: '' });
      for (const tid of tabIds) data.get(tid)!.groupId = id;
      return id;
    }),
    update: vi.fn(async (id: number, patch: Data) => {
      if (patch.active) for (const t of data.values()) t.active = false;
      return Object.assign(data.get(id)!, patch);
    }),
    ungroup: vi.fn(async (ids: number | number[]) => { for (const id of Array.isArray(ids) ? ids : [ids]) data.get(id)!.groupId = -1; }),
    remove: vi.fn(async (ids: number[]) => { for (const id of ids) data.delete(id); }),
  };
  const messages: Data[] = [];
  const port = { onMessage: event(), onDisconnect: event(), postMessage: (m: Data) => messages.push(m) };
  const attach = vi.fn(), onCommitted = event();
  const windows = { getLastFocused: vi.fn(async () => ({ type: 'normal', id: 2 })) };
  vi.stubGlobal('chrome', {
    tabs, windows, storage: { local: storage, session: storage },
    tabGroups: { query: async () => groups, update: async (id: number, props: Data) => Object.assign(groups[id - 1]!, props) },
    runtime: { getURL: String, connectNative: () => port, sendMessage: async () => {} },
    commands: { onCommand: event() }, notifications: { onClicked: event() }, action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    debugger: { attach, onDetach: event() }, webNavigation: { onCommitted, getFrame: async () => frame },
  });
  const live = await import('../src/mv3/live-exec.js');
  const execute = vi.spyOn(live, 'executeLiveAction');
  await import('../src/mv3/service-worker.js');
  await vi.waitFor(() => expect(messages.length).toBe(1));
  port.onMessage.emit({ ok: true, version: 2, capabilities: { features: [], security: [] } });
  const { connectionId } = messages[1]!;
  let seq = 0;
  async function call(ownerId: string | undefined, action: string, args: Data = {}) {
    const requestId = 'req-' + ++seq;
    port.onMessage.emit({ type: 'host:exec', action, ...(ownerId !== undefined && { ownerId }), args, requestId, panicId: '', connectionId });
    const answer = () => messages.find(m => m.requestId === requestId);
    await vi.waitFor(() => expect(answer()).toBeDefined(), { interval: 5 });
    return answer()!;
  }
  const open = async (owner = 'a') => {
    const answer = await call(owner, 'tabs.open', { space, url, active: true });
    expect(answer).toMatchObject({ ok: true, result: { active: false } });
    return (answer.result as { id: number }).id;
  };
  return { tabs, data, frame, call, open, onCommitted, execute, attach, windows, port, saved };
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('isolates same-name owners, including reuse, listing, actions and close', async () => {
  const { call, open, attach, data } = await setup();
  const a = await open(), b = await open('b');
  expect(data.get(a)?.groupId).not.toBe(data.get(b)?.groupId);
  for (const [owner, own, other] of [['a', a, b], ['b', b, a]] as const) {
    expect((await call(owner, 'tabs.list')).result).toMatchObject([{ id: own }]);
    expect((await call(owner, 'spaces.list')).result).toMatchObject([{ space, tabs: [{ id: own }] }]);
    for (const action of ['tab.tree', 'tabs.open', 'tab.close']) {
      expect((await call(owner, action, { tabId: other, url })).error).toBe('TAB_NOT_AUTHORIZED');
    }
  }
  expect(attach).not.toHaveBeenCalled();
  expect((await call('a', 'space.close', { space })).result).toEqual({ space, closed: 1 });
  expect([...data.keys()]).toEqual([10, b]);
});

it('denies a personal tab and stale session storage after a restart', async () => {
  const { call, tabs, attach } = await setup();
  expect((await call('a', 'tab.tree', { tabId: 10 })).error).toBe('TAB_NOT_AUTHORIZED');
  expect((await call('a', 'tabs.list')).result).toEqual([]);
  expect(tabs.get).not.toHaveBeenCalled();
  expect(attach).not.toHaveBeenCalled();
});

it('pins the real document and rejects an old document or generation after commit', async () => {
  const { open, execute, frame, onCommitted } = await setup();
  const tabId = await open(), auth = execute.mock.calls[0]![2].auth!;
  const ref = { frameId: 0, generation: 1, documentId: frame.documentId };
  await expect(auth(tabId, 'read', ref)).resolves.toBeUndefined();
  frame.documentId = 'doc-2';
  onCommitted.emit({ ...frame, tabId });
  await expect(auth(tabId, 'read', ref)).rejects.toThrow('STALE_REF');
  const current = { ...ref, documentId: frame.documentId };
  await expect(auth(tabId, 'read', current)).rejects.toThrow('STALE_REF');
  await expect(auth(tabId, 'read', { ...current, generation: 2 })).resolves.toBeUndefined();
});

it.each(['activation', 'move', 'ungroup'])('revokes immediately on %s and never closes the tab', async reason => {
  const { open, call, tabs } = await setup();
  const tabId = await open();
  if (reason === 'activation') tabs.onActivated.emit({ tabId });
  else tabs.onUpdated.emit(tabId, { groupId: reason === 'move' ? 42 : -1 });
  expect((await call('a', 'tab.close', { tabId })).error).toBe('TAB_NOT_AUTHORIZED');
  expect((await call('a', 'space.close', { space })).result).toEqual({ space, closed: 0 });
  expect(tabs.remove).not.toHaveBeenCalled();
});

it('opens inactive before navigation and takes children in without leaving them in front', async () => {
  const { open, tabs, data } = await setup();
  const id = await open();
  expect(tabs.create).toHaveBeenCalledWith({ active: false, url: 'about:blank', windowId: 2 });
  expect(tabs.group).toHaveBeenCalledBefore(tabs.update);
  const { trackOpenedTabs } = await import('../src/mv3/opened-tabs.js');
  const run = trackOpenedTabs(id);
  for (const active of [true, false]) {
    const child = { ...data.get(id)!, id: active ? 12 : 13, active, groupId: -1, openerTabId: id };
    data.set(child.id, child);
    tabs.onCreated.emit(child);
  }
  expect(await run.finish()).toMatchObject([{ id: 12 }, { id: 13 }]);
  expect(tabs.update.mock.calls).toEqual([[id, { url }], [10, { active: true }]]);
});

it('fails closed without a suitable window', async () => {
  const { call, tabs, windows } = await setup();
  windows.getLastFocused.mockResolvedValue({ type: 'popup', id: 2 });
  expect((await call('a', 'tabs.open', { url })).error).toBe('NO_BACKGROUND_TARGET');
  expect(tabs.create).not.toHaveBeenCalled();
});

it('drops all live ownership on native disconnect', async () => {
  const { open, port, tabs } = await setup();
  const id = await open();
  const { owns } = await import('../src/mv3/ownership.js');
  expect(owns(id)).toBe(true);
  port.onDisconnect.emit();
  expect(owns(id)).toBe(false);
  expect(tabs.remove).not.toHaveBeenCalled();
});

it('ignores a repeated opener event after takeover of a child', async () => {
  const { open, tabs, data } = await setup();
  const id = await open();
  const { trackOpenedTabs } = await import('../src/mv3/opened-tabs.js');
  const child = { ...data.get(id)!, id: 12, groupId: -1, openerTabId: id };
  data.set(child.id, child);
  const first = trackOpenedTabs(id);
  tabs.onCreated.emit(child);
  expect(await first.finish()).toMatchObject([{ id: 12 }]);
  tabs.onActivated.emit({ tabId: child.id });
  const second = trackOpenedTabs(id);
  tabs.onCreated.emit(child);
  expect(await second.finish()).toEqual([]);
  expect(tabs.remove).not.toHaveBeenCalled();
});

it('lists daemon-owned tabs and spaces when tabs.list/spaces.list omit ownerId', async () => {
  const { call } = await setup();
  const uuid = '55892046-c72e-4e4f-9785-3ffa5c1cc1af';
  const opened = await call(uuid, 'tabs.open', { space: uuid, spaceLabel: 'agente', url, active: false, reuseUserTabs: false });
  expect(opened).toMatchObject({ ok: true, result: { active: false, space: uuid } });
  const id = (opened.result as { id: number }).id;
  expect((await call(undefined, 'tabs.list')).result).toMatchObject([{ id }]);
  expect((await call(undefined, 'spaces.list')).result).toMatchObject([{ space: uuid, tabs: [{ id }] }]);
});

it('binds shared tabs to their origin and revokes automatically on cross-origin navigation', async () => {
  const { call, onCommitted, data, saved, frame } = await setup();
  const { isSharedTab, shareTab } = await import('../src/mv3/ownership.js');
  shareTab(10, 'https://app.test');
  expect((await call(undefined, 'tabs.list')).result).toMatchObject([{ id: 10, shared: true }]);
  // Same-origin navigation keeps shared access.
  data.get(10)!.url = 'https://app.test/cuentas';
  frame.documentId = 'doc-2';
  onCommitted.emit({ tabId: 10, frameId: 0, documentLifecycle: 'active', documentId: 'doc-2', url: 'https://app.test/cuentas' });
  expect(isSharedTab(10)).toBe(true);
  // Document pinning works on shared tabs and rejects stale generations.
  const { checkDocument } = await import('../src/mv3/ownership.js');
  await expect(checkDocument(10, { frameId: 0, origin: 'https://app.test', documentId: 'doc-1', generation: 1 })).rejects.toThrow('STALE_REF');
  await expect(checkDocument(10, { frameId: 0, origin: 'https://app.test', documentId: 'doc-2', generation: 1 })).resolves.toBeUndefined();
  // Cross-origin navigation revokes shared access immediately.
  data.get(10)!.url = 'https://banco.test/login';
  onCommitted.emit({ tabId: 10, frameId: 0, documentLifecycle: 'active', documentId: 'doc-3', url: 'https://banco.test/login' });
  expect(isSharedTab(10)).toBe(false);
  expect((await call(undefined, 'tabs.list')).result).toEqual([]);
  expect((await call('a', 'tab.tree', { tabId: 10 })).error).toBe('TAB_NOT_AUTHORIZED');
  expect(saved.sharedTabs).toBeUndefined();
});

it('restores valid shared tabs from session storage on worker recovery and prunes stale ones', async () => {
  vi.resetModules();
  const saved: Data = {
    permissionLevel: 'no_ask',
    sharedTabs: { 10: 'https://app.test', 11: 'https://otro.test', 99: 'https://app.test' },
  };
  const storage = {
    get: async () => ({ ...saved }),
    set: async (v: Data) => { Object.assign(saved, v); },
    remove: async (k: string | string[]) => { for (const key of Array.isArray(k) ? k : [k]) delete saved[key]; },
  };
  const data = new Map<number, Data>([
    [10, { id: 10, windowId: 2, groupId: -1, active: true, url: 'https://app.test/panel', status: 'complete' }],
    [11, { id: 11, windowId: 2, groupId: -1, active: false, url: 'https://cambio.test/', status: 'complete' }],
  ]);
  const tabs = {
    onActivated: event(), onUpdated: event(), onCreated: event(), onRemoved: event(), onReplaced: event(),
    query: async () => [...data.values()],
    get: vi.fn(async (id: number) => data.get(id)),
  };
  const messages: Data[] = [];
  const port = { onMessage: event(), onDisconnect: event(), postMessage: (m: Data) => messages.push(m) };
  vi.stubGlobal('chrome', {
    tabs,
    windows: { getLastFocused: vi.fn(async () => ({ type: 'normal', id: 2 })) },
    storage: { local: storage, session: storage },
    tabGroups: { query: async () => [], update: async () => ({}) },
    runtime: { getURL: String, connectNative: () => port, sendMessage: async () => {} },
    commands: { onCommand: event() }, notifications: { onClicked: event() }, action: { setBadgeText: vi.fn(), setBadgeBackgroundColor: vi.fn() },
    debugger: { attach: vi.fn(), onDetach: event() }, webNavigation: { onCommitted: event(), getFrame: async () => ({}) },
  });
  await import('../src/mv3/service-worker.js');
  await vi.waitFor(() => expect(messages.length).toBe(1));
  const { isSharedTab } = await import('../src/mv3/ownership.js');
  expect(isSharedTab(10)).toBe(true);
  expect(isSharedTab(11)).toBe(false);
  expect(isSharedTab(99)).toBe(false);
  await vi.waitFor(() => expect(saved.sharedTabs).toEqual({ 10: 'https://app.test' }));
});

it('drops shared tabs on an emergency stop', async () => {
  const { saved, port } = await setup();
  const { isSharedTab, shareTab } = await import('../src/mv3/ownership.js');
  shareTab(10, 'https://app.test');
  saved.sharedTabs = { 10: 'https://app.test' };
  (chrome.commands.onCommand as unknown as ReturnType<typeof event>).emit('panic-stop');
  await vi.waitFor(() => expect(saved.panicId).toBeTruthy());
  expect(isSharedTab(10)).toBe(false);
  expect(saved.sharedTabs).toBeUndefined();
  port.onDisconnect.emit();
});

it('keeps an activated agent tab inside its group and reuses that same group for the next tab', async () => {
  const { open, call, tabs, data } = await setup();
  const firstId = await open();
  const firstGroupId = data.get(firstId)!.groupId;
  tabs.onActivated.emit({ tabId: firstId, windowId: 2 });
  expect(tabs.ungroup).not.toHaveBeenCalled();
  expect(data.get(firstId)!.groupId).toBe(firstGroupId);
  expect((await call('a', 'tab.close', { tabId: firstId })).error).toBe('TAB_NOT_AUTHORIZED');
  const secondId = ((await call('a', 'tabs.open', { url: 'https://app.test/dos', space: 'otro' })).result as Data).id as number;
  expect(data.get(secondId)!.groupId).toBe(firstGroupId);
});
