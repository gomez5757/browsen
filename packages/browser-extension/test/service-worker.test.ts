import { afterEach, expect, it, vi } from 'vitest';
import { cancelPendingReload, executeLiveAction } from '../src/mv3/live-exec.js';

vi.mock('../src/mv3/live-exec.js', () => ({ executeLiveAction: vi.fn(), cancelPendingReload: vi.fn() }));

const execute = vi.mocked(executeLiveAction);
const negotiated = { ok: true, version: 2, capabilities: { features: [], security: [] } };

function event<T extends unknown[]>() {
  const listeners: Array<(...args: T) => unknown> = [];
  return {
    addListener(listener: (...args: T) => unknown) { listeners.push(listener); },
    emit(...args: T) { for (const listener of listeners) listener(...args); },
  };
}

function nativePort() {
  return {
    onMessage: event<[unknown]>(), onDisconnect: event<[]>(),
    postMessage: vi.fn<(message: Record<string, unknown>) => void>(), disconnect: vi.fn(),
  };
}

afterEach(() => {
  execute.mockReset();
  vi.mocked(cancelPendingReload).mockClear();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('negotiates first, reconnects after disconnection, and drops messages from the previous port', async () => {
  vi.useFakeTimers();
  const first = nativePort();
  const second = nativePort();
  const connectNative = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
  const onMessage = event<[unknown, object, (reply: unknown) => void]>();
  const popupUrl = 'chrome-extension://browsen/popup/popup.html';
  vi.stubGlobal('chrome', {
    runtime: { id: 'browsen', getURL: () => popupUrl, connectNative, onMessage, sendMessage: async () => {} },
    storage: { local: { get: async () => ({}), set: async () => {} }, session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    debugger: { onDetach: event(), onEvent: event() },
    tabs: { onRemoved: event(), onReplaced: event(), onUpdated: event(), onActivated: event() },
    commands: { getAll: async () => [{ name: 'panic-stop', shortcut: 'Alt+Shift+Y' }], onCommand: event() },
    notifications: { onClicked: event() },
    webNavigation: { onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event() },
  });
  await import('../src/mv3/service-worker.js');
  function popup<T>(message: object): Promise<T> {
    return new Promise(resolve => onMessage.emit(message, { id: 'browsen', url: popupUrl }, value => resolve(value as T)));
  }
  await expect(popup({ type: 'browsen:status' })).resolves.toMatchObject({ connected: false, runningCount: 0, spaces: [] });
  expect(connectNative).toHaveBeenCalledWith('com.browsen.native_host');
  expect(first.postMessage).toHaveBeenCalledExactlyOnceWith({
    minVersion: 1, maxVersion: 2, capabilities: { features: [], security: [] },
  });
  first.onMessage.emit(negotiated);
  const [hello] = first.postMessage.mock.lastCall!;
  expect(hello.type).toBe('extension:hello');
  await expect(popup({ type: 'browsen:status' })).resolves.toMatchObject({ connected: true, shortcuts: { 'panic-stop': 'Alt+Shift+Y' } });
  first.onDisconnect.emit();
  expect(cancelPendingReload).toHaveBeenCalledOnce();
  await expect(popup({ type: 'browsen:status' })).resolves.toMatchObject({ connected: false });
  await vi.advanceTimersByTimeAsync(250);
  expect(connectNative).toHaveBeenCalledTimes(2);
  second.onMessage.emit(negotiated);
  first.onMessage.emit({ type: 'host:exec', requestId: 'stale', action: 'tabs.list', connectionId: hello.connectionId, panicId: '' });
  await expect(popup({ type: 'browsen:status' })).resolves.toMatchObject({ connected: true });
  expect(execute).not.toHaveBeenCalled();
  expect(second.postMessage.mock.calls).toHaveLength(2);
});

function storage(initial: Record<string, unknown> = {}) {
  const data = { ...initial };
  return {
    data,
    get: vi.fn(async (key: string | string[] | null) => key === null ? { ...data }
      : Object.fromEntries((Array.isArray(key) ? key : [key]).filter(name => name in data).map(name => [name, data[name]]))),
    set: vi.fn(async (values: Record<string, unknown>) => { Object.assign(data, values); }),
    remove: vi.fn(async (key: string) => { delete data[key]; }),
  };
}

type Navigation = { documentLifecycle: string; documentId: string; frameId: number; tabId: number; url: string };
type TestTab = { id: number; url: string; autoDiscardable: boolean; groupId?: number };
type PopupStatus = Record<string, unknown>;

async function setup(options: Parameters<typeof mockBrowser>[0] = {}) {
  vi.useFakeTimers();
  const browser = mockBrowser(options);
  const { port, chrome, tab } = browser;
  vi.stubGlobal('chrome', chrome);
  await import('../src/mv3/service-worker.js');

  function popup<T = unknown>(message: object): Promise<T> {
    return new Promise(resolve => chrome.runtime.onMessage.emit(message, {
      id: chrome.runtime.id, url: chrome.runtime.getURL(),
    }, value => resolve(value as T)));
  }
  const status = () => popup<PopupStatus>({ type: 'browsen:status' });
  await status();
  port.onMessage.emit(negotiated);

  function messages(type: string) {
    return port.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === type);
  }
  const hello = messages('extension:hello')[0]!;
  function host(message: Record<string, unknown>) {
    port.onMessage.emit({ connectionId: hello.connectionId, panicId: chrome.storage.local.data.panicId ?? '', ...message });
  }

  const { ownership, register } = await import('../src/mv3/ownership.js');
  function registerTab(id: number, owner = 'worker') {
    const owned = { ...tab, id, groupId: 7, windowId: 1, active: false };
    browser.tabs.set(id, owned);
    register(id, owned.windowId, '/' + owner, 'proyecto');
    ownership(id)!.groupId = owned.groupId;
    return owned;
  }

  return { ...browser, popup, status, host, messages, hello, registerTab };
}

function mockBrowser(options: { panicId?: string; journal?: Record<string, unknown>; failPanicRead?: boolean; profileName?: string }) {
  const port = nativePort();
  const local = storage({ ...(options.panicId !== undefined && { panicId: options.panicId }),
    ...(options.profileName !== undefined && { profileName: options.profileName }) });
  const session = storage(options.journal);
  const tab: TestTab = { id: 12, url: 'https://example.test/', autoDiscardable: true };
  const tabs = new Map<number, TestTab>([[tab.id, tab]]);
  const groups = [{ id: 7, title: 'Browsen · proyecto' }, { id: 8, title: 'Browsen · personal' }];
  const notifications: Record<string, boolean> = {};
  const frame = { documentLifecycle: 'active', documentId: 'doc-1', url: tab.url };
  if (options.failPanicRead) local.get.mockRejectedValueOnce(new Error('Storage unavailable'));
  const chrome = {
    runtime: {
      id: 'browsen', getURL: (path = 'popup/popup.html') => `chrome-extension://browsen/${path}`,
      connectNative: vi.fn(() => port),
      onMessage: event<[unknown, object, (reply: unknown) => void]>(), sendMessage: vi.fn(async (_message: object) => {}),
    },
    storage: { local, session },
    alarms: { create: vi.fn(async () => {}), clear: vi.fn(async () => true), onAlarm: event<[{ name: string }]>() },
    debugger: {
      onDetach: event<[{ tabId?: number }, string]>(), onEvent: event<[{ tabId?: number }, string, unknown]>(),
      attach: vi.fn(async (_target: object, _version: string) => {}), detach: vi.fn(async (_target: object) => {}),
      sendCommand: vi.fn(async (_target: object, method: string, _args?: object) => {
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
        if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
        return {};
      }),
    },
    tabs: {
      get: vi.fn(async (id: number) => {
        const found = tabs.get(id);
        if (!found) throw new Error('Tab closed');
        return found;
      }),
      query: vi.fn(async (query: { active?: boolean; groupId?: number }) =>
        query.active ? (tabs.has(tab.id) ? [tab] : []) : [...tabs.values()].filter(item => item.groupId === query.groupId)),
      update: vi.fn(async (id: number, patch: { autoDiscardable: boolean }) => Object.assign(tabs.get(id)!, patch)),
      ungroup: vi.fn(async (ids: number[]) => { for (const id of ids) Object.assign(tabs.get(id) ?? {}, { groupId: -1 }); }),
      remove: vi.fn(async (ids: number[]) => {
        for (const id of ids) {
          tabs.delete(id);
          chrome.tabs.onRemoved.emit(id);
        }
      }),
      onRemoved: event<[number]>(), onReplaced: event<[number, number]>(),
      onUpdated: event<[number, { frozen?: boolean; discarded?: boolean }]>(), onActivated: event<[]>(),
    },
    tabGroups: {
      query: vi.fn(async ({ title }: { title?: string }) => groups.filter(group => !title || group.title === title)),
    },
    action: { setBadgeText: vi.fn(async (_details: object) => {}), setBadgeBackgroundColor: async () => {} },
    commands: { getAll: vi.fn(async () => [] as { name: string; shortcut: string }[]), onCommand: event<[string, TestTab?]>() },
    notifications: {
      onClicked: event<[string]>(),
      getAll: vi.fn(async () => ({ ...notifications })),
      clear: vi.fn(async (id: string) => delete notifications[id]),
    },
    webNavigation: {
      getFrame: vi.fn(async () => frame),
      onBeforeNavigate: event<[Navigation]>(), onCommitted: event<[Navigation]>(), onHistoryStateUpdated: event<[Navigation]>(),
      onReferenceFragmentUpdated: event<[Navigation]>(),
    },
  };
  return { chrome, port, tab, tabs, frame, notifications };
}

function waitForAbort() {
  execute.mockImplementationOnce((_action, _args, { signal }) => new Promise((_resolve, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
}

it('relays activity requests only from the extension log page', async () => {
  const { chrome, host, messages } = await setup();
  const message = { type: 'browsen:log', day: '2026-12-08', offset: 0 };
  const reply = vi.fn();
  const send = (url: string) => chrome.runtime.onMessage.emit(message, { id: 'browsen', tab: { id: 8 }, url }, reply);
  send('https://example.test/');
  send(chrome.runtime.getURL());
  expect(messages('extension:log')).toHaveLength(0);
  send(chrome.runtime.getURL('log/log.html'));
  const [request] = messages('extension:log');
  expect(request).toMatchObject({ day: message.day, offset: 0, requestId: expect.any(String) });
  const result = { rows: [], next: null };
  host({ type: 'host:log', requestId: request!.requestId, ok: true, result, connectionId: 'stale' });
  expect(reply).not.toHaveBeenCalled();
  host({ type: 'host:log', requestId: request!.requestId, ok: true, result });
  expect(reply).toHaveBeenCalledExactlyOnceWith(result);
});

it('lists owned tabs in the popup and closes only those tabs in the selected space', async () => {
  const { chrome, tabs, tab, popup, status, registerTab } = await setup({ journal: { agentSpaces: { groups: [7], tabs: [13, 14] } } });
  await expect(status()).resolves.toMatchObject({ spaces: [] });
  registerTab(13);
  registerTab(14);
  tabs.set(15, { ...tab, id: 15, groupId: 7 });
  tabs.set(16, { ...tab, id: 16, groupId: 8 });

  await expect(status()).resolves.toMatchObject({ runningCount: 0, spaces: [{ space: 'proyecto', count: 2 }] });
  chrome.tabGroups.query.mockRejectedValueOnce(new Error('Groups unavailable'));
  await expect(status()).resolves.toMatchObject({ spaces: [] });
  for (const space of ['', ' \t ', 7, undefined]) {
    await expect(popup({ type: 'browsen:close-space', space })).resolves.toBe(false);
  }
  expect(chrome.tabs.remove).not.toHaveBeenCalled();

  chrome.runtime.sendMessage.mockClear();
  await expect(popup({ type: 'browsen:close-space', space: '  proyecto  ' })).resolves.toBe(true);
  expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith([13, 14]);
  expect([...tabs.keys()]).toEqual([12, 15, 16]);
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'browsen:refresh' });
  await expect(status()).resolves.toMatchObject({ spaces: [] });
});

it('keeps the tab for the agent when the user comes in because it asked, and lets it go when they come in on their own', async () => {
  const { chrome, registerTab } = await setup();
  const { setHandedOver } = await import('../src/mv3/cdp-session.js');
  const { ownership } = await import('../src/mv3/ownership.js');
  registerTab(13);
  registerTab(14);
  const enter = (tabId: number) => (chrome.tabs.onActivated as unknown as { emit(info: object): void }).emit({ tabId, windowId: 1 });
  setHandedOver(13, true);
  enter(13);
  enter(14);
  expect(ownership(13)).toMatchObject({ guest: true });
  expect(ownership(14)).toBeUndefined();
  setHandedOver(13, false);
  expect(ownership(13)).toBeDefined();
  enter(13);
  expect(ownership(13)).toBeUndefined();
});

it('counts pending actions, refreshes on start and completion, and reports cancellation and execution errors', async () => {
  const { chrome, host, messages, status } = await setup();
  const deadlineAt = Date.now() + 10_000;
  const args = { tabId: 12 };
  waitForAbort();
  chrome.runtime.sendMessage.mockClear();
  host({ type: 'host:exec', requestId: 'pending', ownerId: 'worker', action: 'tab.tree', args, deadlineAt });
  await expect(status()).resolves.toMatchObject({ runningCount: 1 });
  expect(execute).toHaveBeenCalledExactlyOnceWith('tab.tree', args, {
    ownerId: '/worker', signal: expect.any(AbortSignal), deadline: deadlineAt,
    auth: expect.any(Function), onlyMine: expect.any(Function), onTab: expect.any(Function),
    okSite: expect.any(Function), noNew: false, sendPdf: expect.any(Function),
  });
  expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({ type: 'browsen:refresh' });

  chrome.runtime.sendMessage.mockClear();
  host({ type: 'host:cancel', requestId: 'pending' });
  await expect(status()).resolves.toMatchObject({ runningCount: 0 });
  expect(execute.mock.calls[0]![2].signal?.aborted).toBe(true);
  expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({ type: 'browsen:refresh' });

  execute.mockResolvedValueOnce({ title: 'Example' }).mockRejectedValueOnce(new Error('TAB_CLOSED')).mockRejectedValueOnce(null);
  host({ type: 'host:exec', requestId: 'invalid', action: 42 });
  host({ type: 'host:exec', requestId: 'success', action: 'tab.tree' });
  host({ type: 'host:exec', requestId: 'failure', action: 'tab.tree' });
  host({ type: 'host:exec', requestId: 'fallback', action: 'tab.tree' });
  await status();
  expect(messages('extension:exec-result')).toMatchObject([
    { requestId: 'pending', ok: false, error: 'aborted' },
    { requestId: 'invalid', ok: false, error: 'INVALID_REQUEST' },
    { requestId: 'success', ok: true, result: { title: 'Example' } },
    { requestId: 'failure', ok: false, error: 'TAB_CLOSED' },
    { requestId: 'fallback', ok: false, error: 'EXEC_FAILED' },
  ]);
});

it.each(['popup', 'host'] as const)('stops work and clears handover notices on panic from the %s', async source => {
  const { chrome, notifications, host, messages, popup, status } = await setup();
  notifications['browsen-handover-pending'] = true;
  notifications.unrelated = true;

  waitForAbort();
  host({ type: 'host:exec', requestId: 'pending', action: 'tab.tree' });
  await expect(status()).resolves.toMatchObject({ runningCount: 1 });
  if (source === 'host') host({ type: 'host:panic' });
  else await expect(popup({ type: 'browsen:panic' })).resolves.toBe(true);
  await expect(status()).resolves.toMatchObject({ panicked: true, runningCount: 0 });
  expect(chrome.notifications.clear).toHaveBeenCalledExactlyOnceWith('browsen-handover-pending');
  expect(notifications).toEqual({ unrelated: true });
  expect(execute.mock.calls[0]![2].signal?.aborted).toBe(true);
  const panicId = chrome.storage.local.data.panicId;
  expect(panicId).toEqual(expect.any(String));
  expect(messages('extension:panic')).toMatchObject([{ panicId }]);

  host({ type: 'host:exec', requestId: 'blocked', action: 'tab.tree' });
  await status();
  expect(messages('extension:exec-result')).toMatchObject([
    { requestId: 'pending', panicId, ok: false, error: 'PANIC_ACTIVE' },
    { requestId: 'blocked', panicId, ok: false, error: 'PANIC_ACTIVE' },
  ]);
  expect(execute).toHaveBeenCalledTimes(1);

  chrome.runtime.sendMessage.mockClear();
  await expect(popup({ type: 'browsen:resume' })).resolves.toBe(true);
  expect(chrome.storage.local.remove).toHaveBeenCalledExactlyOnceWith('panicId');
  expect(chrome.storage.local.data).not.toHaveProperty('panicId');
  expect(messages('extension:resume')).toMatchObject([{ panicId: '' }]);
  expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({ type: 'browsen:refresh' });
  await expect(status()).resolves.toMatchObject({ panicked: false });

  chrome.runtime.sendMessage.mockClear();
  await expect(popup({ type: 'browsen:resume' })).resolves.toBe(true);
  expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({ type: 'browsen:refresh' });
  expect(messages('extension:resume')).toHaveLength(1);
});

it('cleans up after panic even if persisting its state fails', async () => {
  const { chrome, notifications, popup, status } = await setup();
  notifications['browsen-handover-pending'] = true;
  chrome.storage.local.set.mockRejectedValueOnce(new Error('Storage unavailable'));

  await expect(popup({ type: 'browsen:panic' })).resolves.toBe(false);
  expect(chrome.notifications.clear).toHaveBeenCalledWith('browsen-handover-pending');
  await expect(status()).resolves.toMatchObject({ panicked: true });
});

it('fails closed when the stored panic state cannot be read, while status and panic-stop still work', async () => {
  const { chrome, host, messages, status } = await setup({ failPanicRead: true });
  expect(chrome.storage.local.get).toHaveBeenCalledWith(['panicId', 'profileName', 'resumedPanicId', 'installId']);
  host({ type: 'host:exec', action: 'tabs.list', requestId: 'blocked' });
  await expect(status()).resolves.toMatchObject({ connected: true });
  expect(execute).not.toHaveBeenCalled();
  expect(messages('extension:exec-result')).toMatchObject([{ requestId: 'blocked', error: 'STORAGE_UNAVAILABLE' }]);
  chrome.commands.onCommand.emit('panic-stop');
  expect(messages('extension:panic')).toMatchObject([{ panicId: expect.any(String) }]);
  await expect(status()).resolves.toMatchObject({ panicked: true });
});

it.each(['host', 'popup', 'shortcut'])('handles %s panic immediately during a blocked lifecycle operation', async source => {
  const { chrome, host, messages, popup, status } = await setup();
  let unblock!: () => void;
  const wait = new Promise<void>(resolve => { unblock = resolve; });
  const started = vi.fn();
  chrome.commands.getAll.mockImplementationOnce(async () => {
    started();
    await wait;
    return [];
  });
  const blocked = status();
  waitForAbort();
  host({ type: 'host:exec', action: 'tabs.list', requestId: 'pending' });
  await vi.advanceTimersByTimeAsync(0);
  expect(started).toHaveBeenCalled();
  const ctx = execute.mock.calls[0]![2];
  let reply: Promise<unknown> | undefined;
  if (source === 'host') host({ type: 'host:panic' });
  else if (source === 'popup') reply = popup({ type: 'browsen:panic' });
  else chrome.commands.onCommand.emit('panic-stop');
  expect(ctx.signal?.aborted).toBe(true);
  expect(messages('extension:panic')).toHaveLength(1);
  if (reply) await expect(reply).resolves.toBe(true);
  unblock();
  await expect(blocked).resolves.toMatchObject({ panicked: true });
});

it('aborts on disconnect and drops a late response even after a new port is connected', async () => {
  const { chrome, port, host, messages, status } = await setup();
  let complete!: (value: object) => void;
  execute.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  host({ type: 'host:exec', action: 'tabs.list', requestId: 'pending' });
  await expect(status()).resolves.toMatchObject({ runningCount: 1 });
  const second = nativePort();
  chrome.runtime.connectNative.mockReturnValueOnce(second);
  port.onDisconnect.emit();
  expect(execute.mock.calls[0]![2].signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(250);
  second.onMessage.emit(negotiated);
  complete({ late: true });
  await expect(status()).resolves.toMatchObject({ connected: true, runningCount: 0 });
  expect(messages('extension:exec-result')).toHaveLength(0);
  expect(second.postMessage.mock.calls.map(([message]) => message.type)).toEqual([undefined, 'extension:hello']);
});

it.each(['closed', 'discarded', 'panic'])('cancels the work on a tab when it is %s', async reason => {
  const { chrome, tabs, tab, host, status } = await setup();
  execute.mockImplementation((_action, _args, { onTab, signal }) => {
    onTab?.(tab.id);
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true });
    });
  });
  for (const requestId of ['active', 'queued']) host({ type: 'host:exec', action: 'tab.tree', requestId });
  await status();
  if (reason === 'panic') host({ type: 'host:panic' });
  else if (reason === 'closed') {
    tabs.delete(tab.id);
    chrome.tabs.onRemoved.emit(tab.id);
  } else chrome.tabs.onUpdated.emit(tab.id, { discarded: true });
  expect(execute.mock.calls.map(([, , ctx]) => ctx.signal?.aborted)).toEqual([true, true]);
  if (reason === 'panic') expect(cancelPendingReload).toHaveBeenCalledOnce();
  await status();
});

it('requires a live matching owner and accepts only current document targets', async () => {
  const { chrome, host, status, tabs, tab, registerTab } = await setup({ journal: {
    agentSpaces: { groups: [7], tabs: [13, 14, 16] },
  } });
  tabs.set(13, { ...tab, id: 13, groupId: 7 });
  tabs.set(14, { ...tab, id: 14, groupId: 7 });
  registerTab(16, 'other');
  tabs.set(15, { ...tab, id: 15, groupId: 7 });
  execute.mockResolvedValueOnce({});
  host({ type: 'host:exec', ownerId: 'worker', action: 'tabs.list', requestId: 'list' });
  await status();
  const { auth, onlyMine } = execute.mock.calls[0]![2];
  await expect(auth!(13, 'write')).rejects.toThrow('TAB_NOT_AUTHORIZED');
  registerTab(13);
  await expect(auth!(13, 'write')).resolves.toBeUndefined();
  // Starting to use the space restarts its idle clock, not only finishing.
  await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalledWith('browsen-space-idle:7', { delayInMinutes: 10 }));
  const target = { origin: 'https://example.test', frameId: 0, documentId: 'doc-1', generation: 1 };
  await expect(auth!(13, 'read', target)).resolves.toBeUndefined();
  await expect(auth!(13, 'read', { ...target, documentId: 'old' })).rejects.toThrow('STALE_REF');
  await expect(auth!(13, 'read', { ...target, generation: 0 })).rejects.toThrow('STALE_REF');
  for (const id of [tab.id, 14, 15, 16, 99]) await expect(auth!(id, 'read')).rejects.toThrow('TAB_NOT_AUTHORIZED');
  await expect(onlyMine!([...tabs.values()] as chrome.tabs.Tab[])).resolves.toEqual([tabs.get(13)]);
});

it('guards owned main-frame navigation, cancels in-flight actions, and recovers after an allowed commit', async () => {
  const { chrome, host, status, registerTab, tab, frame, messages } = await setup({
    journal: { agentSpaces: { groups: [7], tabs: [13] } },
  });
  const owned = registerTab(13);
  host({ type: 'host:site-policy', policy: { allow: ['example.test'], block: [] } });
  await status();
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  execute.mockImplementationOnce(async (_action, _args, ctx) => {
    await ctx.auth!(owned.id, 'write');
    return new Promise((_resolve, reject) => {
      ctx.signal!.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true });
      markStarted();
    });
  });
  const action = { type: 'host:exec', ownerId: 'worker', action: 'tab.tree', args: { tabId: owned.id } };
  host({ ...action, requestId: 'running' });
  await started;
  async function checkRead(requestId: string, error?: string) {
    execute.mockImplementationOnce(async (_action, _args, ctx) => {
      await ctx.auth!(owned.id, 'read');
      return {};
    });
    host({ ...action, requestId });
    await vi.waitFor(() => expect(messages('extension:exec-result')).toContainEqual(expect.objectContaining(
      error ? { requestId, ok: false, error } : { requestId, ok: true },
    )));
  }
  const denied = 'https://other.test/secret?token=sample';
  const navigation = { ...frame, frameId: 0, tabId: owned.id, url: denied };
  chrome.webNavigation.onBeforeNavigate.emit({ ...navigation, tabId: tab.id });
  chrome.webNavigation.onCommitted.emit({ ...navigation, frameId: 1 });
  await status();
  expect(chrome.tabs.update).not.toHaveBeenCalled();

  chrome.webNavigation.onBeforeNavigate.emit(navigation);
  await status();
  expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(owned.id, { url: 'about:blank' });
  expect(messages('extension:exec-result')).toContainEqual(expect.objectContaining({
    requestId: 'running', ok: false, error: 'SITE_BLOCKED:https://other.test',
  }));
  chrome.webNavigation.onCommitted.emit({ ...navigation, url: 'about:blank' });
  await status();
  await checkRead('blocked', 'SITE_BLOCKED:https://other.test');

  // A redirect can surface only in the committed event.
  const redirected = 'https://redirect.test/from';
  owned.url = redirected;
  chrome.webNavigation.onCommitted.emit({ ...navigation, url: redirected });
  await status();
  await checkRead('redirected', 'SITE_BLOCKED:https://redirect.test');
  owned.url = tab.url;
  chrome.webNavigation.onCommitted.emit({ ...navigation, url: owned.url });
  await status();
  await checkRead('allowed');
  expect(chrome.storage.session.data['blockedSite:13']).toBeUndefined();
});

it('creates a reconnect alarm, handles its wakeup, and keeps it running while connected', async () => {
  const { chrome, port, status } = await setup();
  const second = nativePort();
  chrome.runtime.connectNative.mockReturnValueOnce(second);
  chrome.alarms.create.mockClear();
  port.onDisconnect.emit();
  expect(chrome.alarms.create).toHaveBeenCalledExactlyOnceWith('browsen-reconnect', { delayInMinutes: 0.5 });
  chrome.alarms.onAlarm.emit({ name: 'unrelated' });
  await status();
  expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(1);
  chrome.alarms.onAlarm.emit({ name: 'browsen-reconnect' });
  await status();
  expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
  expect(chrome.alarms.create).toHaveBeenLastCalledWith('browsen-reconnect', { periodInMinutes: 0.5 });
  second.onMessage.emit(negotiated);
  await vi.advanceTimersByTimeAsync(250);
  expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
});

it.each(['removed', 'replaced'] as const)('forgets a %s tab in its space', async reason => {
  const { chrome, tabs, status, tab } = await setup({
    journal: { agentSpaces: { groups: [7], tabs: [12, 13] } },
  });
  chrome.runtime.sendMessage.mockClear();
  tabs.delete(tab.id);
  if (reason === 'removed') chrome.tabs.onRemoved.emit(tab.id);
  else chrome.tabs.onReplaced.emit(99, tab.id);
  await status();
  expect(chrome.storage.session.data).toEqual({ agentSpaces: { groups: [7], tabs: [13] } });
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'browsen:refresh' });
});

it('keeps running work when Chrome only freezes the background tab', async () => {
  const { chrome, host, status, tab } = await setup();
  execute.mockImplementationOnce((_action, _args, { onTab }) => {
    onTab?.(tab.id);
    return new Promise(() => {});
  });
  host({ type: 'host:exec', action: 'tab.tree', requestId: 'frozen' });
  await status();
  chrome.tabs.onUpdated.emit(tab.id, { frozen: true });
  chrome.tabs.onUpdated.emit(tab.id, { frozen: false });
  await expect(status()).resolves.toMatchObject({ runningCount: 1 });
  expect(execute.mock.calls[0]![2].signal?.aborted).toBe(false);
});

it('panics via the keyboard shortcut', async () => {
  const { chrome, messages, status } = await setup();
  chrome.commands.onCommand.emit('panic-stop');
  await expect(status()).resolves.toMatchObject({ panicked: true });
  expect(messages('extension:panic')).toHaveLength(1);
});

it('recovers persisted panic before connecting', async () => {
  const { hello, host, messages, popup, status, chrome } = await setup({ panicId: 'previous-panic' });
  expect(hello).toMatchObject({ panicId: 'previous-panic' });
  await expect(status()).resolves.toMatchObject({ panicked: true });

  host({ type: 'host:exec', requestId: 'after-restart', action: 'tab.tree' });
  await status();
  expect(messages('extension:exec-result')).toMatchObject([
    { requestId: 'after-restart', panicId: 'previous-panic', ok: false, error: 'PANIC_ACTIVE' },
  ]);
  expect(execute).not.toHaveBeenCalled();

  chrome.storage.local.remove.mockRejectedValueOnce(new Error('Storage unavailable'));
  await expect(popup({ type: 'browsen:resume' })).resolves.toBe(false);
  await expect(status()).resolves.toMatchObject({ panicked: true });
  expect(messages('extension:resume')).toHaveLength(0);
});

// Encargo 2026-12-17: agents pick a Chrome profile by the name the user gives it in the popup.
it('lists and revokes an exact site grant only from the popup', async () => {
  const { chrome, popup } = await setup();
  await chrome.storage.local.set({ 'permissionSite:example.test:8443': null, 'permissionSite:expired.test': Date.now() });
  const message = { type: 'browsen:site-permission-remove', host: 'example.test:8443' };
  const reply = vi.fn();
  const id = chrome.runtime.id;
  chrome.runtime.onMessage.emit(message, { id, url: 'https://example.test', tab: { id: 12 } }, reply);
  chrome.runtime.onMessage.emit(message, { id, url: chrome.runtime.getURL(), tab: { id: 12 } }, reply);
  expect(reply).not.toHaveBeenCalled();
  await expect(popup({ type: 'browsen:site-permissions' })).resolves.toEqual([{ host: 'example.test:8443', expiresAt: null }]);
  await expect(popup(message)).resolves.toBe(true);
  await expect(popup({ type: 'browsen:site-permissions' })).resolves.toEqual([]);
});

it('greets the daemon with the profile name and greets again when the user renames it', async () => {
  const { hello, popup, messages, chrome } = await setup({ profileName: 'Browser 2' });
  expect(hello).toMatchObject({ type: 'extension:hello', profile: 'Browser 2' });
  await expect(popup({ type: 'browsen:profile', name: ' Expertis\u200B ' })).resolves.toBe(true);
  expect(messages('extension:hello').at(-1)).toMatchObject({ profile: 'Expertis', connectionId: hello.connectionId });
  expect(chrome.storage.local.data.profileName).toBe('Expertis');
  await popup({ type: 'browsen:profile', name: '' });
  expect(messages('extension:hello').at(-1)).not.toHaveProperty('profile');
  expect(chrome.storage.local.data).not.toHaveProperty('profileName');
});

it.each([['active', { active: true }], ['pending', { pendingUrl: 'https://other.test/x' }]])('refuses an owned tab that is %s', async (kind, patch) => {
  const { host, status, registerTab, messages } = await setup({ journal: { agentSpaces: { groups: [7], tabs: [13] } } });
  const owned = registerTab(13);
  host({ type: 'host:site-policy', policy: { allow: [], block: ['other.test'] } });
  await status();
  Object.assign(owned, patch);
  execute.mockImplementationOnce(async (_a, _b, ctx) => { await ctx.auth!(13, 'write'); return {}; });
  host({ type: 'host:exec', ownerId: 'worker', action: 'tab.tree', args: { tabId: 13 }, requestId: 'r2' });
  await vi.waitFor(() => expect(messages('extension:exec-result')).toContainEqual(expect.objectContaining({
    requestId: 'r2', ok: false, error: kind === 'active' ? 'TAB_NOT_AUTHORIZED' : 'SITE_BLOCKED:https://other.test' })));
});

it('keeps denying after a worker restart when the saved policy is null', async () => {
  const { host, status, registerTab, messages } = await setup({ journal: { agentSpaces: { groups: [7], tabs: [13] }, sitePolicy: null } });
  registerTab(13);
  await status();
  execute.mockImplementationOnce(async (_a, _b, ctx) => { await ctx.auth!(13, 'read'); return {}; });
  host({ type: 'host:exec', ownerId: 'worker', action: 'tab.tree', args: { tabId: 13 }, requestId: 'r2' });
  await vi.waitFor(() => expect(messages('extension:exec-result')).toContainEqual(expect.objectContaining({
    requestId: 'r2', ok: false, error: 'SITE_BLOCKED:https://example.test' })));
});

// Seen in Brave on 2026-12-23: after an update the popup stayed blank, with no share button, until the browser restarted.
it('answers the popup and accepts later changes while an earlier job never ends', async () => {
  const { chrome, popup, status } = await setup();
  vi.useFakeTimers();
  try {
    chrome.storage.local.set = vi.fn(() => new Promise<never>(() => {}));
    void popup({ type: 'browsen:profile', name: 'Trabajo' });
    await vi.advanceTimersByTimeAsync(10);
    const seen = vi.fn(), changed = vi.fn();
    void status().then(seen);
    void popup({ type: 'browsen:share-tab', tabId: 99, share: false }).then(changed);
    await vi.advanceTimersByTimeAsync(10);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(9000);
    expect(changed).toHaveBeenCalledTimes(1);
  } finally { vi.useRealTimers(); }
});
