import { i18n } from './i18n.js';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';

function event() {
  return { addListener: vi.fn() };
}

function setUpWorker() {
  const port = { onMessage: event(), onDisconnect: event(), postMessage: vi.fn(), disconnect: vi.fn() };
  const connectNative = vi.fn(() => port);
  const savePanic = vi.fn(async () => {});
  const tabs = { query: vi.fn(), onRemoved: event(), onReplaced: event(), onUpdated: event(), onActivated: event() };
  const attach = vi.fn();
  vi.stubGlobal('chrome', {
    runtime: { getURL: () => '', connectNative, onMessage: event(), sendMessage: async () => {} },
    storage: { local: { get: async () => ({}), set: savePanic, remove: vi.fn(async () => {}) },
      session: { get: async () => ({ agentSpaces: { groups: [1], tabs: [7] } }) } },
    debugger: { onDetach: event(), onEvent: event(), attach },
    tabs,
    tabGroups: { query: async () => [{ id: 1, title: 'Browsen · agente' }] },
    commands: { onCommand: event() },
    notifications: { onClicked: event() },
    webNavigation: { onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event() },
  });
  return { port, connectNative, savePanic, tabs, attach };
}

// These tests check the cleanup after each action, so the debugger is let go right away.
beforeEach(async () => { (await import('../src/mv3/cdp-session.js')).setDebuggerLinger(0); });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('backs off up to every thirty seconds while the native host is missing', async () => {
  vi.useFakeTimers();
  const { connectNative, port } = setUpWorker();
  connectNative.mockImplementation(() => { throw new Error('Native host unavailable'); });
  await import('../src/mv3/service-worker.js');
  await vi.advanceTimersByTimeAsync(7750);
  expect(connectNative).toHaveBeenCalledTimes(7);
  await vi.advanceTimersByTimeAsync(26_000);
  expect(connectNative).toHaveBeenCalledTimes(10);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(connectNative).toHaveBeenCalledTimes(10);

  connectNative.mockReturnValue(port);
  await vi.advanceTimersByTimeAsync(1);
  const receive = port.onMessage.addListener.mock.lastCall![0];
  receive({ ok: true, version: 2, capabilities: { features: [], security: [] } });
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'extension:hello' }));
  await vi.advanceTimersByTimeAsync(5000);
  expect(connectNative).toHaveBeenCalledTimes(11);
});

it('persists a panic from the current host and rejects live commands without accessing tabs', async () => {
  vi.useFakeTimers();
  const { port, savePanic, tabs, attach } = setUpWorker();
  await import('../src/mv3/service-worker.js');
  const revoked = vi.spyOn(await import('../src/mv3/permissions.js'), 'clearBatchApprovals');
  await vi.advanceTimersByTimeAsync(0);
  const receive = port.onMessage.addListener.mock.lastCall![0];
  receive({ ok: true, version: 2, capabilities: { features: [], security: [] } });
  const [{ connectionId, panicId }] = port.postMessage.mock.lastCall!;

  receive({ type: 'host:panic', connectionId: 'previous-connection', panicId });
  receive({ type: 'host:exec', connectionId, panicId, action: 'tabs.list' });
  receive({ type: 'host:exec', connectionId, panicId, requestId: 'bad', action: 7 });
  await vi.advanceTimersByTimeAsync(0);
  expect(savePanic).not.toHaveBeenCalledWith(expect.objectContaining({ panicId: expect.anything() }));
  // Without a request id there is nobody to answer; a bad action is answered as invalid.
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'extension:exec-result', requestId: 'bad', ok: false, error: 'INVALID_REQUEST',
  }));

  tabs.query.mockResolvedValue([{ id: 7, groupId: 1, windowId: 1, active: true, title: 'Portal', url: 'https://portal.test/' }]);
  receive({ type: 'host:exec', connectionId, panicId, requestId: 'request-0', action: 'tabs.list' });
  await vi.advanceTimersByTimeAsync(0);
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'extension:exec-result', requestId: 'request-0', ok: true,
    result: [], // A stored group and tab ID cannot restore ownership on startup.
  }));

  receive({ type: 'host:panic', connectionId, panicId });
  await vi.advanceTimersByTimeAsync(0);
  expect(revoked).toHaveBeenCalledOnce();
  const [stopped] = port.postMessage.mock.lastCall!;
  expect(stopped).toMatchObject({ type: 'extension:panic', panicId: expect.any(String) });
  expect(stopped.panicId).not.toBe(panicId);
  expect(savePanic).toHaveBeenCalledWith({ panicId: stopped.panicId });

  receive({ type: 'host:exec', connectionId, panicId: stopped.panicId, requestId: 'request-1', action: 'tab.act' });
  await vi.advanceTimersByTimeAsync(0);
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'extension:exec-result', requestId: 'request-1', ok: false, error: 'PANIC_ACTIVE',
  }));
  expect(attach).not.toHaveBeenCalled();

  // The popup's Resume button lifts the stop and tells the host.
  const ui = vi.mocked(chrome.runtime.onMessage.addListener).mock.lastCall![0];
  const reply = vi.fn();
  ui({ type: 'browsen:resume' }, { id: chrome.runtime.id, url: '' }, reply);
  await vi.advanceTimersByTimeAsync(0);
  expect(reply).toHaveBeenCalledWith(true);
  expect(chrome.storage.local.remove).toHaveBeenCalledWith('panicId');
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ type: 'extension:resume', panicId: '' }));
  receive({ type: 'host:exec', connectionId, panicId: '', requestId: 'request-2', action: 'tabs.list' });
  await vi.advanceTimersByTimeAsync(0);
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'request-2', ok: true }));
});

it('aborts a running request when the host cancels it', async () => {
  vi.useFakeTimers();
  const { port, tabs } = setUpWorker();
  await import('../src/mv3/service-worker.js');
  await vi.advanceTimersByTimeAsync(0);
  const receive = port.onMessage.addListener.mock.lastCall![0];
  receive({ ok: true, version: 2, capabilities: { features: [], security: [] } });
  const [{ connectionId, panicId }] = port.postMessage.mock.lastCall!;
  Object.assign(chrome.tabs, { get: vi.fn(async () => ({ id: 7, status: 'loading' })), update: vi.fn(async () => ({ id: 7 })),
    onRemoved: { addListener: vi.fn(), removeListener: vi.fn() }, onUpdated: { addListener: vi.fn(), removeListener: vi.fn() } });
  const listeners = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
  Object.assign(chrome, { downloads: { search: vi.fn(async () => []), onCreated: listeners(), onChanged: listeners() } });
  tabs.query.mockResolvedValue([]);
  receive({ type: 'host:exec', connectionId, panicId, requestId: 'slow', action: 'download.watch', args: { urlContains: 'x' } });
  receive({ type: 'host:cancel', connectionId, panicId, requestId: 'slow' });
  await vi.advanceTimersByTimeAsync(0);
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: 'slow', ok: false, error: 'CANCELLED' }));
});

it('keeps the browser window in the background on tabs.open (default active=false and never focuses window)', async () => {
  const query = vi.fn(async () => [{ id: 12, windowId: 3, active: false, status: 'complete', title: 'App', url: 'https://app.test/home' }]);
  const update = vi.fn(async (id: number, props: Record<string, unknown>) => ({ id, windowId: 3, status: 'complete', title: 'App', url: 'https://app.test/home', ...props }));
  const create = vi.fn(async (props: Record<string, unknown>) => ({ id: 13, windowId: 3, status: 'complete', title: 'New', url: String(props.url), active: Boolean(props.active) }));
  const get = vi.fn(async (id: number) => ({ id, windowId: 3, status: 'complete', title: id === 12 ? 'App' : 'New', url: id === 12 ? 'https://app.test/home' : 'https://other.test/' }));
  const reload = vi.fn(async () => undefined);
  const windowsUpdate = vi.fn();
  vi.stubGlobal('chrome', {
    tabs: { query, update, create, get, reload, onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
      onRemoved: { addListener: vi.fn(), removeListener: vi.fn() } },
    windows: { update: windowsUpdate },
  });

  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  const ctx = { attachedTabs: new Set<number>() };

  // Reuses an existing tab of the same site, takes it to the requested page, never activating it.
  const reused = await executeLiveAction('tabs.open', { url: 'https://app.test/login', reuseUserTabs: true }, ctx);
  expect(reused).toEqual({ id: 12, url: 'https://app.test/home', title: 'App', active: false, reused: true });
  expect(update).toHaveBeenCalledExactlyOnceWith(12, { url: 'https://app.test/login' });
  expect(windowsUpdate).not.toHaveBeenCalled();

  // Already on that exact page: asks for it again. A reload would repeat the form that brought it there.
  update.mockClear();
  await executeLiveAction('tabs.open', { url: 'https://app.test/home', reuseUserTabs: true }, ctx);
  expect(update).toHaveBeenCalledExactlyOnceWith(12, { url: 'https://app.test/home' });
  expect(reload).not.toHaveBeenCalled();

  // Opens new tab in background by default.
  const created = await executeLiveAction('tabs.open', { url: 'https://other.test/', reuseUserTabs: true }, ctx);
  expect(created).toEqual({ id: 13, url: 'https://other.test/', title: 'New', active: false });
  expect(create).toHaveBeenCalledWith({ url: 'https://other.test/', active: false });
  expect(windowsUpdate).not.toHaveBeenCalled();

  // An explicit activation request must leave both the selected tab and window alone.
  update.mockClear();
  const background = await executeLiveAction('tabs.open', { url: 'https://app.test/login', active: true, reuseUserTabs: true }, ctx);
  expect(background).toEqual({ id: 12, url: 'https://app.test/home', title: 'App', active: false, reused: true });
  expect(update).toHaveBeenCalledExactlyOnceWith(12, { url: 'https://app.test/login' });
  expect(windowsUpdate).not.toHaveBeenCalled();
});

type TabState = { id?: number; status?: string; title?: string; url?: string; pendingUrl?: string };
const home = 'https://app.test/home';
const login = 'https://app.test/login';

function trackedEvent<Args extends unknown[]>() {
  const listeners = new Set<(...args: Args) => void>();
  return {
    addListener: vi.fn((listener: (...args: Args) => void) => { listeners.add(listener); }),
    removeListener: vi.fn((listener: (...args: Args) => void) => { listeners.delete(listener); }),
    emit: (...args: Args) => { for (const listener of listeners) listener(...args); },
  };
}

function setUpTabs() {
  const tab = { id: 7, status: 'complete', url: home };
  const tabs = {
    get: vi.fn(async (_id: number): Promise<TabState | undefined> => tab),
    query: vi.fn(async (_query: Record<string, unknown>): Promise<TabState[]> => [tab]),
    create: vi.fn(async (_options: { url: string; active: boolean }): Promise<TabState | undefined> => tab),
    update: vi.fn(async (_id: number, _options: { url?: string; active?: boolean }): Promise<TabState | undefined> => tab),
    onUpdated: trackedEvent<[number, { status?: string; url?: string }, TabState]>(),
    onRemoved: trackedEvent<[number]>(),
  };
  vi.stubGlobal('chrome', { tabs });
  return { tab, tabs };
}

const createContext = () => ({ attachedTabs: new Set<number>() });

// Encargo 2026-12-17: a scheduled recipe tells the user how it ended.
it('shows a plain notification with the recipe and its error code', async () => {
  const create = vi.fn(async () => 'id');
  vi.stubGlobal('chrome', { notifications: { create }, i18n: { getMessage: (key: string) => ({ recipeFailed: 'Sin terminar', recipeDone: 'Terminada' })[key] ?? '' } });
  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  await expect(executeLiveAction('notify.recipe', { recipeId: 'informe (la página ha cambiado)', ok: false }, createContext()))
    .resolves.toEqual({ shown: true });
  expect(create).toHaveBeenCalledWith(expect.stringMatching(/^browsen-recipe-/), expect.objectContaining({
    type: 'basic', title: 'Sin terminar', message: 'informe (la página ha cambiado)', contextMessage: 'Browsen',
  }));
  await executeLiveAction('notify.recipe', { recipeId: 'informe', ok: true }, createContext());
  expect(create).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ title: 'Terminada', message: 'informe' }));
});

describe('tab navigation', () => {
  it('lists tab metadata and redacts sensitive URL parts', async () => {
    const { tabs } = setUpTabs();
    const fullTab = { id: 7, windowId: 3, active: true, title: 'App', url: home + '?token=sample&view=1#token=sample' };
    tabs.query.mockResolvedValue([fullTab, {}]);
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');

    await expect(executeLiveAction('tabs.list', null, createContext())).resolves.toEqual([
      { id: 7, windowId: 3, active: true, title: 'App', url: home + '?token=REDACTED&view=1' },
      { id: null, windowId: null, active: false, title: '', url: '' },
    ]);
    expect(tabs.query).toHaveBeenCalledExactlyOnceWith({});
  });

  it('waits for the explicit tab to start and finish loading after a stale complete status', async () => {
    vi.useFakeTimers();
    const { tab, tabs } = setUpTabs();
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const done = vi.fn();
    const result = executeLiveAction('tabs.open', { tabId: 7, url: login }, createContext()).then(value => {
      done();
      return value;
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(tabs.update).toHaveBeenCalledExactlyOnceWith(7, { url: login, active: false });
    expect(tabs.query).not.toHaveBeenCalled();
    expect(tabs.create).not.toHaveBeenCalled();
    tabs.onUpdated.emit(8, { status: 'complete', url: login }, { ...tab, id: 8, url: login });
    tabs.onUpdated.emit(7, { status: 'complete' }, tab);
    tabs.onUpdated.emit(7, { status: 'loading' }, { ...tab, status: 'loading' });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();

    tabs.onUpdated.emit(7, { status: 'complete' }, { ...tab, url: login, title: 'Sign in' });
    await expect(result).resolves.toEqual({ id: 7, url: login, title: 'Sign in', active: false });
    expect(tabs.onUpdated.removeListener).toHaveBeenCalledExactlyOnceWith(tabs.onUpdated.addListener.mock.calls[0]![0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('takes an already-complete URL change on reuse without waiting for events', async () => {
    vi.useFakeTimers();
    const { tab, tabs } = setUpTabs();
    tabs.update.mockResolvedValue(undefined);
    tabs.get.mockResolvedValue({ ...tab, url: login });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');

    await expect(executeLiveAction('tabs.open', { url: login, reuseUserTabs: true }, createContext())).resolves.toEqual({
      id: 7, url: login, title: '', active: false, reused: true,
    });
    expect(tabs.update).toHaveBeenCalledExactlyOnceWith(7, { url: login });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rereads the URL after a short grace period when no update event arrives', async () => {
    vi.useFakeTimers();
    const { tab, tabs } = setUpTabs();
    tabs.get.mockResolvedValueOnce(tab).mockResolvedValue({ ...tab, url: login });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const done = vi.fn();
    const result = executeLiveAction('tabs.open', { url: login, reuseUserTabs: true }, createContext()).then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();

    await vi.advanceTimersToNextTimerAsync();
    await result;
    expect(done).toHaveBeenCalledExactlyOnceWith({ id: 7, url: login, title: '', active: false, reused: true });
    expect(tabs.get).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('opens again a reused tab already on the same address and waits for the fresh load', async () => {
    vi.useFakeTimers();
    const { tab, tabs } = setUpTabs();
    const reload = vi.fn(async () => undefined);
    Object.assign(tabs, { reload });
    // The reload is already under way when the tab is first read.
    tabs.get.mockResolvedValue({ ...tab, status: 'loading' });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const done = vi.fn();
    const result = executeLiveAction('tabs.open', { url: home, reuseUserTabs: true }, createContext()).then(done);
    await vi.advanceTimersByTimeAsync(0);
    expect(tabs.update).toHaveBeenCalledExactlyOnceWith(7, { url: home });
    expect(reload).not.toHaveBeenCalled();
    expect(done).not.toHaveBeenCalled();

    tabs.onUpdated.emit(7, { status: 'complete' }, tab);
    await result;
    expect(done).toHaveBeenCalledExactlyOnceWith({ id: 7, url: home, title: '', active: false, reused: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  // Found by the tester on 2026-12-24: opening another page of the site took away the tab where the person was asked to act.
  it('leaves alone a tab that waits for the person', async () => {
    const { tab, tabs } = setUpTabs();
    const create = vi.fn(async () => ({ ...tab, id: 8 }));
    Object.assign(tabs, { create });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const { setHandedOver } = await import('../src/mv3/cdp-session.js');
    setHandedOver(tab.id, true);
    try {
      await expect(executeLiveAction('tabs.open', { url: home, tabId: tab.id }, createContext())).rejects.toThrow('HANDOVER_IN_PROGRESS');
      void executeLiveAction('tabs.open', { url: home, reuseUserTabs: true }, createContext()).catch(() => undefined);
      await vi.waitFor(() => expect(create).toHaveBeenCalled());
      expect(tabs.update).not.toHaveBeenCalled();
    } finally { setHandedOver(tab.id, false); }
  });

  it('keeps an exact-URL reuse as it is, without reloading', async () => {
    const { tab, tabs } = setUpTabs();
    const reload = vi.fn(async () => undefined);
    Object.assign(tabs, { reload });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tabs.open', { url: home, reuseUserTabs: true, reuseExactUrl: true }, createContext()))
      .resolves.toMatchObject({ id: tab.id, reused: true });
    expect(reload).not.toHaveBeenCalled();
  });

  it('keeps waiting through a pending URL and accepts a URL-only completion event', async () => {
    vi.useFakeTimers();
    const { tab, tabs } = setUpTabs();
    tabs.get.mockResolvedValue({ ...tab, pendingUrl: login });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const done = vi.fn();
    const result = executeLiveAction('tabs.open', { url: login, reuseUserTabs: true }, createContext()).then(done);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersToNextTimerAsync();
    expect(done).not.toHaveBeenCalled();

    tabs.onUpdated.emit(7, { url: login }, { ...tab, url: login });
    await result;
    expect(done).toHaveBeenCalledExactlyOnceWith({ id: 7, url: login, title: '', active: false, reused: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reuses only the exact URL when requested and skips malformed or unidentified tabs', async () => {
    const { tab, tabs } = setUpTabs();
    const exact = { ...tab, id: 8, url: login };
    tabs.query.mockResolvedValue([{ url: login }, { id: 3 }, { id: 4, url: 'bad URL' }, tab, exact]);
    tabs.get.mockResolvedValue(exact);
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const args = { url: login, reuseUserTabs: true, reuseExactUrl: true };

    await expect(executeLiveAction('tabs.open', args, createContext())).resolves.toMatchObject({ id: 8, reused: true });
    expect(tabs.create).not.toHaveBeenCalled();
    expect(tabs.update).not.toHaveBeenCalled();

    tabs.query.mockResolvedValue([tab]);
    tabs.create.mockResolvedValue(exact);
    await expect(executeLiveAction('tabs.open', args, createContext())).resolves.toEqual({
      id: 8, url: login, title: '', active: false,
    });
    expect(tabs.create).toHaveBeenCalledExactlyOnceWith({ url: login, active: false });
    expect(tabs.update).not.toHaveBeenCalled();
  });

  it.each([undefined, 'file:///C:/test', 'https://'])('rejects invalid URLs (%s) before updating or creating a tab', async url => {
    const { tabs } = setUpTabs();
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tabs.open', { tabId: 7, url }, createContext())).rejects.toThrow(/^INVALID_URL$/);
    expect(tabs.update).not.toHaveBeenCalled();
    expect(tabs.create).not.toHaveBeenCalled();
  });

  it.each([undefined, { status: 'complete' }])('reports TAB_CREATE_FAILED for a result without an ID (%j)', async created => {
    const { tabs } = setUpTabs();
    tabs.create.mockResolvedValue(created);
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tabs.open', {
      url: login, reuseExisting: false,
    }, createContext())).rejects.toThrow(/^TAB_CREATE_FAILED$/);
    expect(tabs.create).toHaveBeenCalledExactlyOnceWith({ url: login, active: false });
    expect(tabs.query).not.toHaveBeenCalled();
    expect(tabs.get).not.toHaveBeenCalled();
  });

  it('aborts immediately even while tabs.get is pending and removes both browser and abort listeners', async () => {
    vi.useFakeTimers();
    const { tab, tabs } = setUpTabs();
    let finishGet!: (value: TabState) => void;
    tabs.get.mockImplementation(() => new Promise(resolve => { finishGet = resolve; }));
    const controller = new AbortController();
    const addAbort = vi.spyOn(controller.signal, 'addEventListener');
    const removeAbort = vi.spyOn(controller.signal, 'removeEventListener');
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const result = executeLiveAction('tabs.open', {
      url: login, reuseExisting: false, reuseUserTabs: true,
    }, { ...createContext(), signal: controller.signal });
    const check = expect(result).rejects.toThrow(/^CANCELLED$/);
    await vi.advanceTimersByTimeAsync(0);
    expect(tabs.get).toHaveBeenCalledTimes(1);
    expect(addAbort).toHaveBeenCalledWith('abort', expect.any(Function), { once: true });

    controller.abort();
    await check;
    expect(removeAbort).toHaveBeenCalledExactlyOnceWith('abort', addAbort.mock.calls[0]![1]);
    expect(tabs.onUpdated.removeListener).toHaveBeenCalledTimes(1);
    expect(tabs.onRemoved.removeListener).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    finishGet(tab);
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects an already-aborted or expired request before creating a tab', async () => {
    const { tabs } = setUpTabs();
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const args = { url: login, reuseExisting: false };
    const controller = new AbortController();
    controller.abort();
    await expect(executeLiveAction('tabs.open', args, { ...createContext(), signal: controller.signal }))
      .rejects.toThrow(/^CANCELLED$/);
    await expect(executeLiveAction('tabs.open', args, { ...createContext(), deadline: Date.now() }))
      .rejects.toThrow(/^RUN_DEADLINE$/);
    expect(tabs.create).not.toHaveBeenCalled();
  });

  it('checks the context again after tab creation and before installing listeners to wait', async () => {
    const { tab, tabs } = setUpTabs();
    const controller = new AbortController();
    tabs.create.mockImplementation(async () => {
      controller.abort();
      return tab;
    });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tabs.open', {
      url: login, reuseExisting: false, reuseUserTabs: true,
    }, { ...createContext(), signal: controller.signal })).rejects.toThrow(/^CANCELLED$/);
    expect(tabs.onUpdated.addListener).not.toHaveBeenCalled();
    expect(tabs.get).not.toHaveBeenCalled();
  });

  it.each([
    [35, 35, /^RUN_DEADLINE$/],
    [20_000, 15_000, /^TAB_LOAD_TIMEOUT$/],
  ])('stops waiting at the earliest deadline (%i ms)', async (deadline, delay, error) => {
    vi.useFakeTimers();
    const { tab, tabs } = setUpTabs();
    // The new page has not arrived yet: still on the way to the requested address.
    tabs.get.mockResolvedValue({ ...tab, status: 'loading', pendingUrl: login });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const outcome = vi.fn();
    const result = executeLiveAction('tabs.open', {
      url: login, reuseExisting: false, reuseUserTabs: true,
    }, { ...createContext(), deadline: Date.now() + deadline });
    void result.then(outcome, outcome);
    const check = expect(result).rejects.toThrow(error);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await check;
    expect(tabs.onUpdated.removeListener).toHaveBeenCalledTimes(1);
    expect(tabs.onRemoved.removeListener).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('opens a new tab instead of reusing one with unsaved changes', async () => {
    const { tab, tabs } = setUpTabs();
    const scripting = { executeScript: vi.fn(async (_: { target: { tabId: number } }) => [{ result: true }]) };
    vi.stubGlobal('chrome', { tabs, scripting });
    tabs.query.mockResolvedValue([{ ...tab, id: 3, url: home, status: 'complete' }]);
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tabs.open', { url: login, reuseUserTabs: true }, createContext())).resolves.toMatchObject({ id: 7 });
    expect(scripting.executeScript.mock.calls[0]![0].target.tabId).toBe(3);
    expect(tabs.update).not.toHaveBeenCalled();
    expect(tabs.create).toHaveBeenCalledTimes(1);
  });

  it('says the page did not load when Chrome shows its own error page', async () => {
    const { tabs } = setUpTabs();
    vi.stubGlobal('chrome', { tabs, webNavigation: { getFrame: async () => ({ errorOccurred: true }) } });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tabs.open', { url: login, reuseExisting: false, reuseUserTabs: true }, createContext()))
      .rejects.toThrow('NAVIGATION_FAILED');
  });

  it('hands over a page that arrived but never finishes loading, marked stillLoading', async () => {
    vi.useFakeTimers();
    const { tab, tabs } = setUpTabs();
    tabs.get.mockResolvedValue({ ...tab, status: 'loading', url: login });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const result = executeLiveAction('tabs.open', { url: login, reuseExisting: false, reuseUserTabs: true }, createContext());
    await vi.advanceTimersByTimeAsync(15_000);
    await expect(result).resolves.toEqual({ id: 7, url: login, title: '', active: false, stillLoading: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects only when the tab it is waiting for closes', async () => {
    vi.useFakeTimers();
    const { tabs } = setUpTabs();
    tabs.get.mockRejectedValue(new Error('Tab read failed'));
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const outcome = vi.fn();
    const result = executeLiveAction('tabs.open', {
      url: login, reuseExisting: false, reuseUserTabs: true,
    }, createContext());
    void result.then(outcome, outcome);
    const check = expect(result).rejects.toThrow(/^TAB_CLOSED$/);
    await vi.advanceTimersByTimeAsync(0);
    tabs.onRemoved.emit(8);
    await vi.advanceTimersByTimeAsync(0);
    expect(outcome).not.toHaveBeenCalled();

    tabs.onRemoved.emit(7);
    await check;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('can open a completed tab without either browser event API', async () => {
    vi.stubGlobal('chrome', { tabs: {
      create: async () => ({ id: 7 }),
      get: async () => ({ status: 'complete' }),
    } });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tabs.open', { url: login, reuseExisting: false }, createContext())).resolves.toEqual({
      id: 7, url: login, title: '', active: false, space: 'agente',
    });
  });
});

function setUpDebugger(evaluate = (_expression: string): unknown => undefined) {
  const sendCommand = vi.fn(async (_target: unknown, method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 123 };
    if (method === 'Runtime.evaluate') return { result: { value: evaluate(String(params.expression)) } };
    return {};
  });
  const attach = vi.fn(async () => {});
  const detach = vi.fn(async () => {});
  const onEvent = Object.assign(event(), { removeListener: vi.fn() });
  vi.stubGlobal('chrome', { debugger: { sendCommand, attach, detach, onEvent, onDetach: event() } });
  return { sendCommand, attach, detach, onEvent };
}

describe('live action dispatch', () => {
  it.each(['ask_sensitive', 'no_ask'])('asks before a legacy selector click that changes access, except in no_ask (%s)', async level => {
    const click = vi.fn();
    const button = {
      tagName: 'BUTTON', textContent: 'Grant access', click, scrollIntoView: vi.fn(),
      closest: () => button, getAttribute: () => null,
    };
    const document = { querySelector: () => button };
    const { sendCommand } = setUpDebugger(expression => runInNewContext(expression, { document, location: new URL(home) }));
    const dispatch = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation(async (target, method, params) => method === 'Page.getFrameTree'
      ? { frameTree: { frame: { id: 'main', url: home, securityOrigin: new URL(home).origin } } }
      : dispatch(target, method, params));
    const getPermissionLevel = vi.fn(async () => 'denied');
    Object.assign(chrome, {
      notifications: { getPermissionLevel },
      i18n,
      storage: { local: { get: async () => ({ permissionLevel: level }) } },
    });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const run = executeLiveAction('tab.act', { tabId: 7, kind: 'click', selector: '#settings' },
      { ...createContext(), auth: async () => {} });
    if (level === 'no_ask') await run;
    else await expect(run).rejects.toThrow('NOTIFICATIONS_BLOCKED');
    expect(getPermissionLevel).toHaveBeenCalledTimes(level === 'no_ask' ? 0 : 1);
    expect(click).toHaveBeenCalledTimes(level === 'no_ask' ? 1 : 0);
  });

  it('filters listings and authorizes tab access before attaching or updating', async () => {
    const { attach } = setUpDebugger();
    const tabs = [{ id: 7, url: home }, { id: 8, url: home }];
    const update = vi.fn();
    Object.assign(chrome, { tabs: { query: vi.fn(async () => tabs), update } });
    const onlyMine = vi.fn(async (list: chrome.tabs.Tab[]) => list.slice(0, 1));
    const auth = vi.fn(async () => { throw new Error('TAB_NOT_AUTHORIZED'); });
    const ctx = { ...createContext(), onlyMine, auth };
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tabs.list', {}, ctx)).resolves.toEqual([expect.objectContaining({ id: 7 })]);
    expect(onlyMine).toHaveBeenCalledWith(tabs);
    await expect(executeLiveAction('tabs.open', { url: home, tabId: 8 }, ctx)).rejects.toThrow('TAB_NOT_AUTHORIZED');
    await expect(executeLiveAction('tabs.open', { url: home, reuseUserTabs: true }, ctx)).rejects.toThrow('TAB_NOT_AUTHORIZED');
    await expect(executeLiveAction('tab.read', { tabId: 8 }, ctx)).rejects.toThrow('TAB_NOT_AUTHORIZED');
    await expect(executeLiveAction('tab.fields', { tabId: 8, selectors: [{ label: 'Total' }] }, ctx))
      .rejects.toThrow('TAB_NOT_AUTHORIZED');
    await expect(executeLiveAction('tab.act', { tabId: 8, kind: 'click' }, ctx)).rejects.toThrow('TAB_NOT_AUTHORIZED');
    expect(auth.mock.calls).toEqual([[8, 'write'], [7, 'write'], [8, 'read'], [8, 'read'], [8, 'write']]);
    expect(attach).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('validates the target document on both sides of a bounded snapshot', async () => {
    const url = new URL(home).href;
    const snapshot = { url, textSummary: 'x'.repeat(1200), inputs: [{ selector: 'y'.repeat(400) }], buttons: [],
      links: [{ text: 'z'.repeat(400), href: url }] };
    const { sendCommand, attach } = setUpDebugger(() => structuredClone(snapshot));
    const dispatch = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation((t, method, params) => method === 'Page.getFrameTree'
      ? Promise.resolve({ frameTree: { frame: { id: 'main', url, loaderId: 'loader' } } })
      : dispatch(t, method, params));
    const frame = { url, documentId: 'doc-1', documentLifecycle: 'active' };
    const getFrame = vi.fn(async () => frame);
    Object.assign(chrome, { webNavigation: { getFrame } });
    const auth = vi.fn(async () => {});
    const ctx = { ...createContext(), auth };
    const target = { origin: new URL(url).origin, document: {
      tabId: 7, frameId: 0, documentId: 'doc-1', generation: 3, profileId: 'profile-1',
    } };
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tab.snapshot', { tabId: 99, target }, ctx)).rejects.toThrow('INVALID_TARGET');
    expect(attach).not.toHaveBeenCalled();
    const bounded = await executeLiveAction('tab.snapshot', { target, tokenBudget: 25 }, ctx);
    expect(bounded).toMatchObject({ textSummary: expect.stringMatching(/^x+$/) });
    expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(100);
    expect(auth.mock.calls).toEqual(Array.from({ length: 2 }, () => [
      7, 'read', { origin: target.origin, frameId: 0, documentId: 'doc-1', generation: 3 },
    ]));
    expect(getFrame).toHaveBeenCalledTimes(2);
    getFrame.mockResolvedValueOnce(frame).mockResolvedValueOnce({ ...frame, documentId: 'doc-2' });
    await expect(executeLiveAction('tab.snapshot', { target }, ctx)).rejects.toThrow('STALE_REF');
    await expect(executeLiveAction('tab.snapshot', { target, scope: 'e999' }, ctx)).rejects.toThrow('REF_STALE');
    const pageTree = await import('../src/mv3/page-tree.js');
    const lookup = vi.spyOn(pageTree, 'lookupRef').mockReturnValue({
      backendNodeId: 42, fk: '', frameId: 'main', loaderId: 'old-loader',
    });
    const tree = vi.spyOn(pageTree, 'readPageTree').mockResolvedValue({
      url, title: '', text: 'Scoped control', frames: 1, truncated: false,
    });
    await expect(executeLiveAction('tab.snapshot', { target, scope: 'e1' }, ctx)).rejects.toThrow('REF_STALE');
    expect(tree).not.toHaveBeenCalled();
    lookup.mockReturnValue({ backendNodeId: 42, fk: '', frameId: 'main', loaderId: 'loader' });
    await expect(executeLiveAction('tab.snapshot', { target, scope: 'e1' }, ctx))
      .resolves.toMatchObject({ textSummary: 'Scoped control' });
    expect(tree).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tabId: 7 }), { scope: 'e1', maxChars: 1200 });
  });

  it('blocks submit buttons and explicit submissions with unsafe form actions', async () => {
    const click = vi.fn();
    const requestSubmit = vi.fn();
    const form = { requestSubmit, getAttribute: vi.fn(() => '/same-origin') };
    const button = { type: 'submit', form, click, scrollIntoView: vi.fn(),
      closest: () => button, getAttribute: () => '//other.test/submit' };
    const location = new URL(home);
    const document = { baseURI: location.href, querySelector: () => button, activeElement: button };
    setUpDebugger(expression => runInNewContext(expression, { document, location, URL }));
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const args = { tabId: 7, selector: '#submit', expectedOrigin: location.origin };
    const error = { ok: false, error: 'CROSS_ORIGIN_FORM_ACTION' };
    await expect(executeLiveAction('tab.act', { ...args, kind: 'click' }, createContext())).resolves.toEqual(error);
    form.getAttribute.mockReturnValue('javascript:void(0)');
    await expect(executeLiveAction('tab.act', { ...args, kind: 'submit' }, createContext())).resolves.toEqual(error);
    expect(click).not.toHaveBeenCalled();
    expect(requestSubmit).not.toHaveBeenCalled();
  });

  it('checks form action and associated submit overrides before focusing sensitive fields', async () => {
    const location = new URL(home);
    const form = { getAttribute: vi.fn(() => 'https://other.test/submit') };
    const focus = vi.fn();
    const field = { form, type: 'password', value: '', focus };
    const control = { form, type: 'submit', closest: () => control, getAttribute: () => '//other.test/submit' };
    const document = { baseURI: location.href, querySelector: () => field, querySelectorAll: () => [control] };
    setUpDebugger(expression => runInNewContext(expression, { document, location, URL }));
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const args = { tabId: 7, selector: '#field', kind: 'fill', value: 'sample', sensitive: true };
    const error = { ok: false, error: 'CROSS_ORIGIN_FORM_ACTION' };
    await expect(executeLiveAction('tab.act', args, createContext())).resolves.toEqual(error);
    form.getAttribute.mockReturnValue('/same-origin');
    await expect(executeLiveAction('tab.act', args, createContext())).resolves.toEqual(error);
    expect(focus).not.toHaveBeenCalled();
    expect(field.value).toBe('');
  });

  it('requires write authority before taking an unmasked screenshot', async () => {
    const { attach } = setUpDebugger();
    const auth = vi.fn(async () => { throw new Error('ACTION_NOT_ALLOWED'); });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tab.screenshot', { tabId: 7, maskSensitive: false }, { ...createContext(), auth }))
      .rejects.toThrow('ACTION_NOT_ALLOWED');
    expect(auth).toHaveBeenCalledExactlyOnceWith(7, 'write');
    expect(attach).not.toHaveBeenCalled();
  });

  it('passes bounded arguments to tab.timings and tab.tree without emulating focus', async () => {
    const { sendCommand } = setUpDebugger();
    const timingData = { frames: [{ url: home }] };
    const treeData = { url: home, title: 'Home', frames: 1, text: '[e1] button Open', truncated: false };
    const timings = vi.spyOn(await import('../src/mv3/page-timings.js'), 'readPageTimings').mockResolvedValue(timingData);
    const tree = vi.spyOn(await import('../src/mv3/page-tree.js'), 'readPageTree').mockResolvedValue(treeData);
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    const session = expect.objectContaining({ tabId: 7 });

    await expect(executeLiveAction('tab.timings', { tabId: 7, limit: 500 }, ctx)).resolves.toEqual({ tabId: 7, ...timingData });
    await executeLiveAction('tab.timings', { tabId: 7, limit: 'not a number' }, ctx);
    await executeLiveAction('tab.timings', { tabId: 7, limit: -1 }, ctx);
    expect(timings.mock.calls).toEqual([[session, 50], [session, 10], [session, 1]]);

    await expect(executeLiveAction('tab.tree', {
      tabId: 7, maxChars: 20, debug: true, diff: true, interactiveOnly: true, filter: 'Open', scope: 'e1',
    }, ctx))
      .resolves.toEqual({ tabId: 7, ...treeData });
    await executeLiveAction('tab.tree', { tabId: 7, interactiveOnly: 'yes', filter: 1, scope: false }, ctx);
    await executeLiveAction('tab.tree', { tabId: 7, maxChars: 200_000 }, ctx);
    expect(tree.mock.calls).toEqual([
      [session, { maxChars: 500, debug: true, diff: true, interactiveOnly: true, filter: 'Open', scope: 'e1' }],
      [session, { maxChars: 15_000, debug: false, diff: false }],
      [session, { maxChars: 100_000, debug: false, diff: false }],
    ]);
    expect(sendCommand.mock.calls.some(([, method]) => method === 'Emulation.setFocusEmulationEnabled')).toBe(false);
  });

  it('reads an article in the background with the requested options and explicit tab ID', async () => {
    const { attach, sendCommand } = setUpDebugger();
    const article = { url: home, title: 'Help', text: 'Article content', truncated: false, wordCount: 2 };
    const read = vi.spyOn(await import('../src/mv3/page-read.js'), 'readPageArticle').mockResolvedValue(article);
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    await expect(executeLiveAction('tab.read', {}, ctx)).rejects.toThrow(/^MISSING_TAB_ID$/);
    expect(attach).not.toHaveBeenCalled();

    const options = { maxChars: 800, scope: 'e3', includeLinks: false };
    await expect(executeLiveAction('tab.read', { tabId: 7, ...options }, ctx)).resolves.toEqual({ tabId: 7, ...article });
    await executeLiveAction('tab.read', { tabId: 7, maxChars: '800', scope: 3, includeLinks: 'no' }, ctx);
    expect(read.mock.calls).toEqual([[expect.objectContaining({ tabId: 7 }), options], [expect.objectContaining({ tabId: 7 }), {}]]);
    expect(sendCommand.mock.calls.some(([, method]) => method === 'Emulation.setFocusEmulationEnabled')).toBe(false);
  });

  it('dispatches tab.close with an explicit tab ID without attaching a debugger', async () => {
    const { attach } = setUpDebugger();
    const close = vi.spyOn(await import('../src/mv3/spaces.js'), 'closeOwnedTab')
      .mockResolvedValueOnce({ tabId: 7, closed: true }).mockRejectedValueOnce(new Error('TAB_NOT_IN_AGENT_SPACE'));
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    await expect(executeLiveAction('tab.close', {}, ctx)).rejects.toThrow(/^MISSING_TAB_ID$/);
    await expect(executeLiveAction('tab.close', { tabId: 7 }, ctx)).resolves.toEqual({ tabId: 7, closed: true });
    await expect(executeLiveAction('tab.close', { tabId: 8 }, ctx)).rejects.toThrow(/^TAB_NOT_IN_AGENT_SPACE$/);
    expect(close.mock.calls).toEqual([[7, ctx], [8, ctx]]);
    expect(attach).not.toHaveBeenCalled();
  });

  // Found by the tester on 2026-12-17: a background tab that was not painting queued the wheel, the step said ok
  // without moving, and the wheel later moved the page under the next click. On 2026-12-24: each click waited up to 0.7 s too.
  it('keeps the page painting while the steps of tab.run act', async () => {
    const { sendCommand } = setUpDebugger(e => e.startsWith('[inner') ? [800, 600] : undefined);
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await executeLiveAction('tab.run', { tabId: 7, snapshot: false, steps: [{ do: 'scroll', dy: 60 }] }, createContext());
    const order = sendCommand.mock.calls.map(([, method, params]) => params?.type === 'mouseWheel' ? 'wheel' : method)
      .filter(name => /^(?:wheel|Page\.(?:start|stop)Screencast)$/.test(name));
    expect(order).toEqual(['Page.startScreencast', 'wheel', 'Page.stopScreencast']);
  });

  // Found by the tester on 2026-12-24: Chrome freezes a tab of a collapsed group two seconds after the call starts.
  it('keeps waking the tab while a call without focus waits, and stops when it ends', async () => {
    vi.useFakeTimers();
    const { sendCommand } = setUpDebugger();
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const pending = executeLiveAction('tab.wait', { tabId: 7, snapshot: false, steps: [{ do: 'wait', ms: 4000 }] }, createContext());
    const wakes = () => sendCommand.mock.calls.filter(([, method]) => method === 'Page.setWebLifecycleState').length;
    await vi.advanceTimersByTimeAsync(5000);
    await pending;
    const count = wakes();
    expect(count).toBeGreaterThanOrEqual(5);
    await vi.advanceTimersByTimeAsync(5000);
    expect(wakes()).toBe(count);
  });

  it('runs tab.wait without focus or dialog handling', async () => {
    vi.useFakeTimers();
    const { sendCommand, onEvent } = setUpDebugger(expression =>
      expression === 'location.href' ? `${home}#private-fragment` : 'complete');
    const original = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Page.enable') {
        onEvent.addListener.mock.calls[0]![0](target, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
      }
      return original(target, method, params);
    });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = { attachedTabs: new Set([7]) };
    const pending = executeLiveAction('tab.wait', { tabId: 7, snapshot: false, steps: [
      { do: 'wait', load: true }, { do: 'wait', urlContains: 'https://' },
    ] }, ctx);
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toMatchObject({ tabId: 7, ok: true, results: [
      { loaded: true }, { matched: true, url: home },
    ] });
    const methods = sendCommand.mock.calls.map(([, method]) => method);
    expect(methods.filter(method => method === 'Page.enable' || method === 'Page.disable')).toEqual(['Page.enable', 'Page.disable']);
    expect(methods).not.toContain('Emulation.setFocusEmulationEnabled');
    expect(methods).not.toContain('Page.handleJavaScriptDialog');
  });

  it.each([{ do: 'click', ref: 'e1' }, { do: 'wait', ms: 1, dialog: 'dismiss' }])(
    'rejects %j in tab.wait before tracking page or dialog events', async step => {
      const { sendCommand } = setUpDebugger();
      const { executeLiveAction } = await import('../src/mv3/live-exec.js');
      await expect(executeLiveAction('tab.wait', { tabId: 7, steps: [{ do: 'wait', load: true }, step] }, createContext()))
        .rejects.toThrow(/^ACTION_NOT_ALLOWED$/);
      expect(sendCommand.mock.calls.map(([, method]) => method)).toEqual(['Page.setWebLifecycleState', 'Target.setAutoAttach']);
    },
  );

  // Found by the final tester on 2026-12-17: find.within in tab.wait hung for 115 s because queryAXTree never
  // answers in a background tab without focus emulation. Plain waits still do not pretend focus (test above).
  it('emulates focus in tab.wait only when a step searches within a link', async () => {
    const { sendCommand } = setUpDebugger();
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await executeLiveAction('tab.wait', { tabId: 7, snapshot: false, steps: [
      { do: 'wait', find: { role: 'button', name: 'Sumar', within: { link: '/panel-beta' } }, timeoutMs: 1 },
    ] }, createContext()).catch(() => undefined);
    expect(sendCommand).toHaveBeenCalledWith(expect.anything(), 'Emulation.setFocusEmulationEnabled', { enabled: true });
  });

  it('finishes a history step on a same-document navigation event', async () => {
    vi.useFakeTimers();
    const { sendCommand, onEvent } = setUpDebugger(expression => expression === 'location.href' ? `${home}#history` : 'complete');
    const original = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ id: 5, url: home }] };
      if (method === 'Page.navigateToHistoryEntry') {
        const emit = onEvent.addListener.mock.calls[0]![0];
        emit(target, 'Page.frameStartedLoading', { frameId: 'main' });
        emit(target, 'Page.navigatedWithinDocument', { frameId: 'main' });
      }
      return original(target, method, params);
    });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const pending = executeLiveAction('tab.run', { tabId: 7, snapshot: false, steps: [{ do: 'back' }] }, createContext());
    await vi.advanceTimersByTimeAsync(150);
    await expect(pending).resolves.toMatchObject({ ok: true, results: [{ url: `${home}#history` }] });
  });

  it.each([false, true])('profiles an emulated reload and keeps its result on CSS read failure (%s)', async failStop => {
    const { sendCommand, onEvent } = setUpDebugger(expression => expression === 'location.href' ? home : 'complete');
    Object.assign(chrome.debugger.onDetach, { removeListener: vi.fn() });
    Object.assign(onEvent, { removeListener: vi.fn() });
    const original = sendCommand.getMockImplementation()!;
    const range = { styleSheetId: 'after-reload', startOffset: 0, endOffset: 24, used: true };
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Page.reload') {
        for (const [emit] of onEvent.addListener.mock.calls) {
          emit(target, 'Page.frameStartedLoading', { frameId: 'main' });
          emit(target, 'CSS.styleSheetAdded', { header: { styleSheetId: range.styleSheetId, length: 60 } });
          emit(target, 'Page.loadEventFired', {});
        }
      }
      if (method === 'CSS.stopRuleUsageTracking') {
        if (failStop) throw Error('method not found');
        return { ruleUsage: [range] };
      }
      return original(target, method, params);
    });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tab.run', {
      tabId: 7, profile: { coverage: true }, emulate: { colorScheme: 'dark' }, steps: [{ do: 'reload' }], snapshot: 'none',
    }, createContext())).resolves.toMatchObject({
      tabId: 7, ok: true, results: [{ ok: true, reloaded: true, url: home }],
      performance: failStop ? { cssCoverageError: 'UNSUPPORTED_CAPABILITY' } : {
        cssCoverage: { sheets: [{ styleSheetId: range.styleSheetId, length: 60 }], ranges: [range], truncated: false },
      },
    });
    expect(sendCommand.mock.calls.map(([, method]) => method).filter(method =>
      /^(?:CSS\.|DOM\.disable$|Emulation\.setEmulatedMedia$|Page\.reload$)/.test(method))).toEqual([
      'CSS.enable', 'CSS.startRuleUsageTracking', 'Emulation.setEmulatedMedia', 'Page.reload',
      'Emulation.setEmulatedMedia', 'CSS.stopRuleUsageTracking', ...(failStop ? ['CSS.stopRuleUsageTracking'] : []),
      'CSS.disable', 'DOM.disable',
    ]);
  });

  it('returns tab.tables, tab.state_blocks and tab.fetch results with their expected shapes', async () => {
    setUpDebugger();
    const pageData = await import('../src/mv3/page-data.js');
    const tables = vi.spyOn(pageData, 'extractTables').mockResolvedValue({ tables: [] });
    const blocks = vi.spyOn(pageData, 'collectStateBlocks').mockResolvedValue([{ source: 'next', text: '{"ready":true}' }]);
    const response = { status: 200, ok: true, contentType: 'text/plain', url: home, text: 'Ready', truncated: false };
    const fetch = vi.spyOn(pageData, 'fetchInSession').mockResolvedValue(response);
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    const session = expect.objectContaining({ tabId: 7 });

    await expect(executeLiveAction('tab.tables', { tabId: 7, ref: 'e1', index: 0, maxRows: 2 }, ctx))
      .resolves.toEqual({ tabId: 7, tables: [] });
    await executeLiveAction('tab.tables', { tabId: 7, ref: 1, index: '0', maxRows: '2' }, ctx);
    expect(tables.mock.calls).toEqual([[session, { ref: 'e1', index: 0, maxRows: 2 }], [session, {}]]);

    await expect(executeLiveAction('tab.state_blocks', { tabId: 7 }, ctx))
      .resolves.toEqual([{ source: 'next', text: '{"ready":true}' }]);
    expect(blocks).toHaveBeenCalledExactlyOnceWith(session);

    await expect(executeLiveAction('tab.fetch', { tabId: 7, url: home, maxChars: 500 }, ctx))
      .resolves.toEqual({ tabId: 7, ...response });
    await executeLiveAction('tab.fetch', { tabId: 7, url: home }, ctx);
    await expect(executeLiveAction('tab.fetch', { tabId: 7, url: 123 }, ctx)).rejects.toThrow(/^INVALID_URL$/);
    expect(fetch.mock.calls).toEqual([[session, home, { maxChars: 500 }], [session, home, {}]]);
  });

  it('validates handover reasons and forwards only valid options to handover and download watch', async () => {
    const io = await import('../src/mv3/user-io.js');
    const handover = vi.spyOn(io, 'handover').mockResolvedValue({ status: 'done' });
    const download = { id: 8, state: 'complete' as const, filename: 'report.pdf', bytes: 42, mime: 'application/pdf', url: home };
    const watch = vi.spyOn(io, 'watchDownload').mockResolvedValue(download);
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    const signal = new AbortController().signal;
    const handoverArgs = { reason: 'confirmation', tabId: 7, message: 'Confirm the change', timeoutMs: 2000 };
    const origin = new URL(home).origin;
    const downloadArgs = { downloadId: 8, urlContains: 'report.pdf', timeoutMs: 2000, origin };

    await expect(executeLiveAction('user.handover', handoverArgs, { ...ctx, signal })).resolves.toEqual({ status: 'done' });
    await executeLiveAction('user.handover', { reason: 'manual_step', tabId: 0.5, message: 1, timeoutMs: '1' }, ctx);
    await expect(executeLiveAction('user.handover', { reason: 'unknown' }, ctx)).rejects.toThrow(/^INVALID_REASON$/);
    expect(handover.mock.calls).toEqual([[{ ...handoverArgs, signal }], [{ reason: 'manual_step' }]]);

    await expect(executeLiveAction('download.watch', downloadArgs, { ...ctx, signal })).resolves.toEqual(download);
    await executeLiveAction('download.watch', ['invalid args'], ctx);
    vi.stubGlobal('chrome', { tabs: { get: async () => ({ url: home }) } });
    const auth = vi.fn(async () => {});
    await expect(executeLiveAction('download.watch', { tabId: 7 }, { ...ctx, auth })).resolves.toEqual(download);
    expect(auth).toHaveBeenCalledExactlyOnceWith(7, 'read');
    auth.mockRejectedValueOnce(new Error('TAB_NOT_AUTHORIZED'));
    await expect(executeLiveAction('download.watch', { tabId: 8 }, { ...ctx, auth })).rejects.toThrow('TAB_NOT_AUTHORIZED');
    expect(watch.mock.calls).toEqual([
      [{ ...downloadArgs, signal, onlyAuthorized: true }], [{ onlyAuthorized: true }], [{ origin, onlyAuthorized: true }],
    ]);
  });

  it('rejects a download ID without authorization before querying Chrome downloads', async () => {
    const search = vi.fn();
    vi.stubGlobal('chrome', { downloads: { search } });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('download.watch', { downloadId: 42 }, createContext()))
      .rejects.toThrow('DOWNLOAD_NOT_AUTHORIZED');
    expect(search).not.toHaveBeenCalled();
  });

  it('rejects invalid file paths and forwards valid file input paths and tab.run arguments', async () => {
    const { attach } = setUpDebugger();
    const files = vi.spyOn(await import('../src/mv3/user-io.js'), 'setFileInput').mockResolvedValue({ files: 2 });
    vi.spyOn(await import('../src/mv3/page-tree.js'), 'lookupRef').mockReturnValue({ backendNodeId: 1, fk: '', frameId: 'F0' });
    const approve = vi.spyOn(await import('../src/mv3/permissions.js'), 'approveAction').mockResolvedValue('user');
    const run = vi.spyOn(await import('../src/mv3/run-steps.js'), 'runSteps').mockResolvedValue({ ok: true, results: [] });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();

    for (const paths of [undefined, [], ['file.pdf'], ['C:/tmp/../file.pdf'], ['/tmp/../file.pdf']]) {
      await expect(executeLiveAction('tab.set_files', { tabId: 7, ref: 'e1', paths }, ctx)).rejects.toThrow(/^INVALID_PATHS$/);
    }
    expect(attach).not.toHaveBeenCalled();
    const paths = ['C:/tmp/report.pdf', '/tmp/report.pdf'];
    await expect(executeLiveAction('tab.set_files', { tabId: 7, ref: 'e1', paths }, ctx))
      .resolves.toMatchObject({ tabId: 7, files: 2, delicate: true, approvedBy: 'user' });
    expect(files).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tabId: 7 }), 'e1', paths, false);
    // The person reads every name with its ending, however long, and how many more there are.
    const long = `C:/tmp/${'a'.repeat(80)}.exe`;
    await executeLiveAction('tab.set_files', { tabId: 7, ref: 'e1', paths: [long, ...paths, ...paths, ...paths] }, ctx);
    expect(approve).toHaveBeenLastCalledWith(expect.anything(), 'uploads', expect.objectContaining({
      label: `${'a'.repeat(28)}…${'a'.repeat(8)}.exe», «report.pdf», «report.pdf», «report.pdf», «report.pdf +2` }), expect.anything());

    const args = { tabId: 7, steps: [{ do: 'snapshot' }] };
    await expect(executeLiveAction('tab.run', args, ctx)).resolves.toEqual({ tabId: 7, ok: true, results: [] });
    expect(run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ tabId: 7 }), args, undefined);
  });

  it('drops files on a zone without a ref, by its visible text or by a viewport point', async () => {
    setUpDebugger();
    const userIo = await import('../src/mv3/user-io.js');
    const files = vi.spyOn(userIo, 'setFileInput').mockResolvedValue({ files: 1, dropped: true });
    const dropAt = vi.spyOn(userIo, 'dropFilesAt').mockResolvedValue({ files: 1, dropped: true });
    const tree = await import('../src/mv3/page-tree.js');
    vi.spyOn(tree, 'findElement').mockResolvedValue('e9');
    vi.spyOn(tree, 'lookupRef').mockReturnValue({ backendNodeId: 9, fk: '', frameId: 'F0' });
    vi.spyOn(tree, 'readFrameOrigin').mockResolvedValue('https://app.test');
    vi.spyOn(await import('../src/mv3/cdp-session.js'), 'frameTree').mockResolvedValue({ frame: { id: 'F0', url: 'https://app.test/upload' } } as never);
    const approve = vi.spyOn(await import('../src/mv3/permissions.js'), 'approveAction').mockResolvedValue('user');
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    const paths = ['C:/tmp/report.pdf'];

    await expect(executeLiveAction('tab.set_files', { tabId: 7, find: { name: 'Suelta aquí' }, paths, drop: true }, ctx))
      .resolves.toMatchObject({ files: 1, dropped: true, approvedBy: 'user' });
    expect(files).toHaveBeenCalledWith(expect.objectContaining({ tabId: 7 }), 'e9', paths, true);
    await expect(executeLiveAction('tab.set_files', { tabId: 7, at: { x: 120, y: 80 }, paths, drop: true }, ctx))
      .resolves.toMatchObject({ files: 1, dropped: true });
    expect(dropAt).toHaveBeenCalledWith(expect.objectContaining({ tabId: 7 }), { x: 120, y: 80 }, paths);
    expect(approve).toHaveBeenLastCalledWith(expect.anything(), 'upload', expect.objectContaining({ url: 'https://app.test/upload', delicate: true }), expect.anything());
    // A point only aims a drop: a file input needs ref or find.
    await expect(executeLiveAction('tab.set_files', { tabId: 7, at: { x: 120, y: 80 }, paths }, ctx)).rejects.toThrow('INVALID_DROP_TARGET');
  });

  // Found by the final tester on 2026-12-18, over several rounds: find could not reach a display:none file input, then it
  // took the visible label instead of the input, ignored nth, and hid a visible input that shared the name.
  it('finds a hidden file input by the label browsen_tree lists it with', async () => {
    setUpDebugger();
    const userIo = await import('../src/mv3/user-io.js');
    const files = vi.spyOn(userIo, 'setFileInput').mockResolvedValue({ files: 1 });
    // e2 is a visible label, e7 a visible file input.
    vi.spyOn(userIo, 'fileInputError').mockImplementation(async (_tab, ref, count) => count === 2 ? 'NOT_MULTIPLE' : ref === 'e7' || count ? '' : 'NOT_FILE_INPUT');
    const tree = await import('../src/mv3/page-tree.js');
    const find = vi.spyOn(tree, 'findElement').mockResolvedValue('e2');
    const page = (text: string) => ({ url: '', title: '', frames: 1, truncated: false, text });
    const read = vi.spyOn(tree, 'readPageTree');
    vi.spyOn(tree, 'lookupRef').mockReturnValue({ backendNodeId: 4, fk: '', frameId: 'F0' });
    vi.spyOn(tree, 'readFrameOrigin').mockResolvedValue('https://app.test');
    const ask = vi.spyOn(await import('../src/mv3/permissions.js'), 'approveAction').mockResolvedValue('user');
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    const paths = ['C:/tmp/albaran.pdf'];
    // Found by the tester on 2026-12-24: it asked for permission first and failed afterwards.
    await expect(executeLiveAction('tab.set_files', { tabId: 7, ref: 'e4', paths: [...paths, 'C:/tmp/otro.pdf'] }, ctx)).rejects.toThrow('NOT_MULTIPLE');
    expect(ask).not.toHaveBeenCalled();
    const upload = async (query: object, ref?: string) => {
      await executeLiveAction('tab.set_files', { tabId: 7, find: query, paths }, ctx);
      if (ref) expect(files).toHaveBeenLastCalledWith(expect.objectContaining({ tabId: 7 }), ref, paths, false);
    };
    const labelled = page('[e2] LabelText "Adjuntar albarán"\n[e4] file input (hidden) "Adjuntar albarán"');

    // The visible label matches find too, but only the input takes files, whole name or part of it.
    read.mockResolvedValue(labelled);
    await upload({ name: 'adjuntar albaran' }, 'e4');
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ tabId: 7 }), { filter: 'adjuntar albaran' });
    await upload({ name: 'albarán' }, 'e4');

    read.mockResolvedValue(page('[e4] file input (hidden) "Duplicado"\n--- frame https://b.test/\n[e9] file input (hidden) "Duplicado"'));
    await expect(upload({ name: 'Duplicado' })).rejects.toThrow('FIND_AMBIGUOUS');
    await upload({ name: 'Duplicado', nth: 1 }, 'e9');
    await expect(upload({ name: 'Duplicado', nth: 2 })).rejects.toThrow('FIND_NO_MATCH');

    // A partial name that fits several says so; exact skips partial names and leaves the choice to find.
    read.mockResolvedValue(page('[e4] file input (hidden) "Anexo 1"\n[e9] file input (hidden) "Anexo 2"'));
    await expect(upload({ name: 'Anexo' })).rejects.toThrow('FIND_AMBIGUOUS');
    await upload({ name: 'Anexo', nth: 1 }, 'e9');
    await upload({ name: 'Anexo', exact: true }, 'e2');
    // Words that only match "file input (hidden)" are not a name.
    await upload({ name: 'input' }, 'e2');

    // A visible file input with the same name is a candidate too, before the hidden one.
    find.mockResolvedValue('e7');
    read.mockResolvedValue(page('[e4] file input (hidden) "Comprobante"'));
    await expect(upload({ name: 'Comprobante' })).rejects.toThrow('FIND_AMBIGUOUS');
    await upload({ name: 'Comprobante', nth: 0 }, 'e7');
    await upload({ name: 'Comprobante', nth: 1 }, 'e4');

    find.mockRejectedValue(new Error('FIND_NO_MATCH'));
    read.mockResolvedValue(page(''));
    await expect(upload({ name: 'Factura' })).rejects.toThrow('FIND_NO_MATCH');
  });

  it('uses the debugger isolated world for tab.snapshot and adds the origin-guard flag', async () => {
    const link = { href: home + '/reports?page=2&code=sample', textContent: 'Reports', getBoundingClientRect: () => ({ width: 10, height: 10 }) };
    const document = {
      title: 'Home', body: { innerText: '  Hello\n world ' },
      querySelectorAll: (selector: string) => selector === 'a[href]' ? [link] : [], querySelector: () => null,
    };
    const location = new URL(home + '?token=sample');
    const { sendCommand, attach } = setUpDebugger(expression => runInNewContext(expression, { document, location, getComputedStyle: () => ({}) }));
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');

    await expect(executeLiveAction('tab.snapshot', { tabId: 7 }, createContext())).resolves.toEqual({
      url: home, title: 'Home', textSummary: 'Hello\nworld', inputs: [], buttons: [],
      links: [{ text: 'Reports', href: home + '/reports' }],
      hasLoginForm: false, hasTotpField: false, hasCaptcha: false, hasPasskey: false, supportsOriginGuard: true,
    });
    expect(attach).toHaveBeenCalledExactlyOnceWith({ tabId: 7 }, '1.3');
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 7 }, 'Page.createIsolatedWorld', { frameId: 'main', worldName: 'browsen-read' });
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 7 }, 'Runtime.evaluate', expect.objectContaining({ contextId: 123 }));
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.getFrameTree')).toHaveLength(1);
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.createIsolatedWorld')).toHaveLength(1);
  });

  it('combines snapshots from a frameset, including nested frames on a child session, and skips unavailable frames', async () => {
    const { sendCommand } = setUpDebugger();
    const dispatch = sendCommand.getMockImplementation()!;
    const main = { tabId: 7 };
    const child = { ...main, sessionId: 'child-session' };
    const frame = (id: string) => ({ frame: { id } });
    const contextIds: Record<string, number> = { main: 1, same: 2, cross: 3, nested: 4 };
    const defaults = {
      url: home, title: '', textSummary: '', inputs: [], buttons: [], links: [],
      hasLoginForm: false, hasTotpField: false, hasCaptcha: false, hasPasskey: false,
    };
    const snapshots = [
      {
        url: home + '?state=sample', hasCaptcha: true,
        inputs: [{ type: 'text', selector: '#search' }], buttons: [{ text: 'Buscar', selector: '#search-button' }],
      },
      { title: 'Portal', textSummary: 'Menú', buttons: [{ text: 'Abrir', selector: '#open' }] },
      { textSummary: 'Bandeja', inputs: [{ type: 'password' }], hasLoginForm: true, hasTotpField: true },
      { textSummary: 'Ayuda', links: [{ text: 'Ayuda', href: home + '/help?code=sample' }], hasPasskey: true },
    ];
    sendCommand.mockImplementation(async (target, method, params) => {
      const source = target as typeof child;
      if (method === 'Target.setAutoAttach' && !source.sessionId && params?.autoAttach) {
        vi.mocked(chrome.debugger.onEvent.addListener).mock.lastCall![0](main, 'Target.attachedToTarget', {
          sessionId: child.sessionId, targetInfo: { targetId: 'cross', type: 'iframe' },
        });
      }
      if (method === 'Page.getFrameTree') {
        return { frameTree: source.sessionId ? { ...frame('cross'), childFrames: [frame('nested')] }
          : { ...frame('main'), childFrames: [frame('same'), frame('gone'), frame('cross')] } };
      }
      if (method === 'Page.createIsolatedWorld') {
        const executionContextId = contextIds[String(params?.frameId)];
        if (!executionContextId) throw new Error('FRAME_GONE');
        return { executionContextId };
      }
      if (method === 'Runtime.evaluate') {
        return { result: { value: { ...structuredClone(defaults), ...snapshots[Number(params?.contextId) - 1] } } };
      }
      return dispatch(target, method, params);
    });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tab.snapshot', { tabId: 7 }, createContext())).resolves.toEqual({
      url: home + '?state=REDACTED', title: 'Portal', textSummary: 'Menú Bandeja Ayuda',
      inputs: [{ type: 'text', selector: '#search' }, { type: 'password', inSubframe: true }],
      buttons: [{ text: 'Buscar', selector: '#search-button' }, { text: 'Abrir', selector: '#open', inSubframe: true }],
      links: [{ text: 'Ayuda', href: home + '/help?code=REDACTED' }],
      hasLoginForm: true, hasTotpField: true, hasCaptcha: true, hasPasskey: true, supportsOriginGuard: true,
    });
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.createIsolatedWorld')
      .map(([target, , params]) => [target, params?.frameId])).toEqual([
      [main, 'main'], [main, 'same'], [main, 'gone'], [child, 'cross'], [child, 'nested'],
    ]);
    expect(sendCommand.mock.calls.some(([, method]) => method === 'Emulation.setFocusEmulationEnabled')).toBe(false);
  });

  it('limits child worlds and the combined snapshot when the main frame has text but no controls', async () => {
    const { sendCommand } = setUpDebugger();
    const mainSnapshot = {
      url: home, title: 'Main', textSummary: 'Inicio', inputs: [], buttons: [], links: [],
      hasLoginForm: false, hasTotpField: false, hasCaptcha: false, hasPasskey: false,
    };
    sendCommand.mockImplementation(async (_target, method, params) => {
      if (method === 'Page.getFrameTree') return {
        frameTree: { frame: { id: 'main' }, childFrames: Array.from({ length: 15 }, (_, i) => ({ frame: { id: String(i) } })) },
      };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: params?.frameId === 'main' ? 100 : Number(params?.frameId) + 1 };
      if (method === 'Runtime.evaluate') return { result: { value: params?.contextId === 100 ? mainSnapshot : {
        ...mainSnapshot, title: 'Child', textSummary: 'a'.repeat(800),
        inputs: Array.from({ length: 25 }, () => ({ type: 'text' })),
        buttons: Array.from({ length: 20 }, () => ({ text: 'Go' })),
        links: Array.from({ length: 20 }, () => ({ href: home })),
      } } };
      return {};
    });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const result = await executeLiveAction('tab.snapshot', { tabId: 7 }, createContext());
    expect(result).toMatchObject({
      title: 'Main', textSummary: 'Inicio ' + 'a'.repeat(800) + ' ' + 'a'.repeat(392),
      inputs: { length: 40 }, buttons: { length: 30 }, links: { length: 30 },
    });
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.createIsolatedWorld')).toHaveLength(13);
  });

  it('executes click, fill and submit, redacts the click URL and rejects a click after the origin changes', async () => {
    const click = vi.fn();
    const requestSubmit = vi.fn();
    const button = { tagName: 'BUTTON', textContent: 'Continue', click, scrollIntoView: vi.fn() };
    const input = {
      tagName: 'INPUT', type: 'text', value: '', focus: vi.fn(), dispatchEvent: vi.fn((_event: Event) => {}),
      closest: () => ({ requestSubmit }),
    };
    const document = {
      querySelector: (selector: string) => selector === '#field' ? input : null,
      querySelectorAll: () => [button],
      activeElement: input,
    };
    const { sendCommand } = setUpDebugger(expression => runInNewContext(expression, {
      document, location: new URL(home + '?token=sample&page=2#access_token=sample'), Event, HTMLInputElement: class {},
    }));
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    const clickArgs = { tabId: 7, kind: 'click', text: 'continue' };

    await expect(executeLiveAction('tab.act', { ...clickArgs, expectedOrigin: 'https://other.test' }, ctx))
      .resolves.toEqual({ ok: false, error: 'ORIGIN_CHANGED' });
    expect(click).not.toHaveBeenCalled();
    await expect(executeLiveAction('tab.act', clickArgs, ctx)).resolves.toEqual({
      ok: true, tag: 'button', url: home + '?token=REDACTED&page=2',
    });
    expect(click).toHaveBeenCalledTimes(1);
    await expect(executeLiveAction('tab.act', { tabId: 7, kind: 'fill', selector: '#field', value: 'sample' }, ctx))
      .resolves.toEqual({ ok: true, filled: true, sensitive: false });
    expect(input.value).toBe('sample');
    expect(input.dispatchEvent.mock.calls.map(([event]) => event.type)).toEqual(['input', 'change']);
    await expect(executeLiveAction('tab.act', { tabId: 7, kind: 'submit' }, ctx))
      .resolves.toEqual({ ok: true, submitted: true });
    expect(requestSubmit).toHaveBeenCalledTimes(1);
    const evaluations = sendCommand.mock.calls.filter(([, method]) => method === 'Runtime.evaluate');
    // Isolated world: page scripts cannot replace querySelector or click to fake the result.
    expect(evaluations.length).toBeGreaterThan(0);
    expect(evaluations.every(([, , params]) => 'contextId' in params!)).toBe(true);
  });

  it('reports safe errors for failed sensitive fills, unsupported actions and missing tab IDs', async () => {
    const { attach } = setUpDebugger(() => { throw new Error('Evaluation rejected'); });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    await expect(executeLiveAction('tab.act', { tabId: 7, kind: 'hover' }, ctx)).rejects.toThrow(/^UNSUPPORTED_ACT_KIND$/);
    await expect(executeLiveAction('tab.act', { tabId: 7 }, ctx)).rejects.toThrow(/^UNSUPPORTED_ACT_KIND$/);
    await expect(executeLiveAction('unknown.action', {}, ctx)).rejects.toThrow(/^UNSUPPORTED_ACTION$/);
    for (const tabId of [undefined, -1, 0.5, '7']) {
      await expect(executeLiveAction('tab.snapshot', { tabId }, ctx)).rejects.toThrow(/^MISSING_TAB_ID$/);
    }
    expect(attach).not.toHaveBeenCalled();
    await expect(executeLiveAction('tab.act', { tabId: 7, kind: 'fill', sensitive: true }, ctx))
      .rejects.toThrow(/^SENSITIVE_FILL_FAILED$/);
    expect(attach).toHaveBeenCalledTimes(1);
  });

  it('authorizes collection on the requested tab before attaching a debugger', async () => {
    const { attach } = setUpDebugger(() => ({}));
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const auth = vi.fn().mockRejectedValue(new Error('TAB_NOT_AUTHORIZED'));
    const ctx = { ...createContext(), auth };
    const args = { tabId: 7, expectedOrigin: 'https://list.test' };
    await expect(executeLiveAction('tab.collect', args, ctx)).rejects.toThrow('TAB_NOT_AUTHORIZED');
    expect(auth).toHaveBeenLastCalledWith(7, 'read');
    await expect(executeLiveAction('tab.collect', { ...args, fresh: true }, ctx)).rejects.toThrow('TAB_NOT_AUTHORIZED');
    expect(auth).toHaveBeenLastCalledWith(7, 'write');
    expect(attach).not.toHaveBeenCalled();
  });

  it('reports missing elements and forms from the page action scripts', async () => {
    const document = { querySelector: () => null, querySelectorAll: () => [], activeElement: null };
    setUpDebugger(expression => runInNewContext(expression, { document }));
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();

    await expect(executeLiveAction('tab.act', { tabId: 7, kind: 'click', text: 'missing' }, ctx))
      .resolves.toEqual({ ok: false, error: 'ELEMENT_NOT_FOUND' });
    await expect(executeLiveAction('tab.act', { tabId: 7, kind: 'fill', selector: '#missing' }, ctx))
      .resolves.toEqual({ ok: false, error: 'ELEMENT_NOT_FOUND' });
    await expect(executeLiveAction('tab.act', { tabId: 7, kind: 'submit' }, ctx))
      .resolves.toEqual({ ok: false, error: 'FORM_NOT_FOUND' });
  });

  it('lists and closes spaces with the default normalized name and supports deferred extension reload', async () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    vi.stubGlobal('chrome', { runtime: { reload } });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();
    await expect(executeLiveAction('spaces.list', {}, ctx)).resolves.toEqual([]);
    await expect(executeLiveAction('space.close', { space: ' ' }, ctx)).resolves.toEqual({ space: 'agente', closed: 0 });
    await expect(executeLiveAction('extension.reload', {}, ctx)).resolves.toEqual({ reloading: true });
    expect(reload).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(300);
    expect(reload).toHaveBeenCalledTimes(1);
    const { cancelPendingReload } = await import('../src/mv3/live-exec.js');
    await executeLiveAction('extension.reload', {}, ctx);
    cancelPendingReload();
    await vi.advanceTimersByTimeAsync(300);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('forwards valid screenshot and diagnostics options without focusing the tab and rejects invalid tabIds', async () => {
    const { attach, sendCommand } = setUpDebugger();
    const screenshot = vi.spyOn(await import('../src/mv3/page-screenshot.js'), 'captureTabScreenshot')
      .mockResolvedValue({ url: home, mimeType: 'image/webp', data: 'UklGRg==', bytes: 4, maskedCount: 1, annotatedCount: 2 });
    const diagnostics = vi.spyOn(await import('../src/mv3/page-diagnostics.js'), 'readPageDiagnostics')
      .mockResolvedValue({ url: home, console: [], failedRequests: [], slowRequests: [], truncated: false });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const ctx = createContext();

    await expect(executeLiveAction('tab.screenshot', { tabId: -1 }, ctx)).rejects.toThrow(/^MISSING_TAB_ID$/);
    await expect(executeLiveAction('tab.diagnostics', {}, ctx)).rejects.toThrow(/^MISSING_TAB_ID$/);
    expect(attach).not.toHaveBeenCalled();

    const shot = await executeLiveAction('tab.screenshot', {
      tabId: 7, format: 'png', quality: 90, fullPage: true, ref: 'e3',
      find: { role: 'button', name: 'Save', exact: true, nth: 1 }, maskSensitive: false, annotate: true,
    }, ctx);
    expect(shot).toEqual({ tabId: 7, url: home, mimeType: 'image/webp', data: 'UklGRg==', bytes: 4, maskedCount: 1, annotatedCount: 2 });
    await executeLiveAction('tab.screenshot', { tabId: 7, format: 'gif', find: { name: '' }, maskSensitive: 'no', annotate: 'yes' }, ctx);
    expect(screenshot.mock.calls.map(([, opts]) => opts)).toEqual([
      { format: 'png', quality: 90, fullPage: true, ref: 'e3', find: { role: 'button', name: 'Save', exact: true, nth: 1 }, maskSensitive: false, annotate: true },
      {},
    ]);

    const diag = await executeLiveAction('tab.diagnostics', {
      tabId: 7, listenMs: 250, slowMs: 500, limit: 10, includeWarnings: false,
    }, ctx);
    expect(diag).toEqual({ tabId: 7, url: home, console: [], failedRequests: [], slowRequests: [], truncated: false });
    await executeLiveAction('tab.diagnostics', { tabId: 7, listenMs: 'bad', includeWarnings: 'yes' }, ctx);
    expect(diagnostics.mock.calls.map(([, opts]) => opts)).toEqual([
      { listenMs: 250, slowMs: 500, limit: 10, includeWarnings: false },
      {},
    ]);
    expect(sendCommand.mock.calls.some(([, method]) => method === 'Emulation.setFocusEmulationEnabled')).toBe(false);
  });

  it('collects CSS coverage while listening to page diagnostics', async () => {
    const { sendCommand, onEvent } = setUpDebugger(() => ({ url: home, resources: [] }));
    Object.assign(chrome.debugger.onDetach, { removeListener: vi.fn() });
    Object.assign(onEvent, { removeListener: vi.fn() });
    const original = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Log.enable') {
        for (const [emit] of onEvent.addListener.mock.calls) {
          emit(target, 'Log.entryAdded', { entry: { level: 'warning', text: 'Example warning' } });
        }
      }
      if (method === 'CSS.stopRuleUsageTracking') return { ruleUsage: [] };
      return original(target, method, params);
    });
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tab.diagnostics', { tabId: 7, listenMs: 0, cssCoverage: true }, createContext()))
      .resolves.toMatchObject({ tabId: 7, url: home, console: [{ level: 'warning', text: 'Example warning' }],
        performance: { cssCoverage: { sheets: [], ranges: [], truncated: false } } });
    const methods = sendCommand.mock.calls.map(([, method]) => method);
    expect(methods.indexOf('CSS.startRuleUsageTracking')).toBeLessThan(methods.indexOf('Log.enable'));
    expect(methods.indexOf('Log.disable')).toBeLessThan(methods.indexOf('CSS.stopRuleUsageTracking'));
  });

  it('targets a normal window on tabs.open without focusing windows and removes the tab if addToSpace fails', async () => {
    const create = vi.fn(async (props: Record<string, unknown>) => ({
      id: 21, windowId: props.windowId, status: 'complete', title: 'OK', url: String(props.url), active: false,
    }));
    const remove = vi.fn(async () => {});
    const windowsUpdate = vi.fn();
    const getLastFocused = vi.fn(async () => ({ id: 9, type: 'normal' }));
    const group = vi.fn(async () => { throw new Error('GROUP_FAIL'); });
    const session = { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) };
    vi.stubGlobal('chrome', {
      tabs: {
        create,
        get: vi.fn(async (id: number) => ({ id, windowId: 9, status: 'complete', title: 'OK', url: login })),
        group,
        query: vi.fn(async () => []),
        remove,
        onUpdated: { addListener: vi.fn(), removeListener: vi.fn() },
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      tabGroups: {
        query: vi.fn(async () => []),
        update: vi.fn(async () => {}),
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      windows: { getLastFocused, getAll: vi.fn(async () => []), update: windowsUpdate },
      storage: { session },
    });

    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    await expect(executeLiveAction('tabs.open', { url: login, space: 'bg' }, createContext())).rejects.toThrow(/^GROUP_FAIL$/);
    expect(getLastFocused).toHaveBeenCalledWith({ windowTypes: ['normal'] });
    expect(create).toHaveBeenCalledWith({ url: login, active: false, windowId: 9 });
    expect(remove).toHaveBeenCalledWith(21);
    expect(windowsUpdate).not.toHaveBeenCalled();
  });
});
