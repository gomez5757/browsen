import { afterEach, expect, it, vi } from 'vitest';
import type { DocumentRef } from '../../core-protocol/src/index.js';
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

it('negotiates first, restores the tab on disconnection, and drops messages from the previous port', async () => {
  vi.useFakeTimers();
  const first = nativePort();
  const second = nativePort();
  const connectNative = vi.fn().mockReturnValueOnce(first).mockReturnValueOnce(second);
  const onMessage = event<[unknown, object, (reply: unknown) => void]>();
  const popupUrl = 'chrome-extension://browsen/popup/popup.html';
  const tab = { id: 12, url: 'https://example.test/', autoDiscardable: true };
  const update = vi.fn(async () => tab);
  const attach = vi.fn(async () => {});
  const detach = vi.fn(async () => {});
  vi.stubGlobal('chrome', {
    runtime: { id: 'browsen', getURL: () => popupUrl, connectNative, onMessage, sendMessage: async () => {} },
    storage: { local: { get: async () => ({}) }, session: { get: async () => ({}), set: async () => {}, remove: async () => {} } },
    debugger: { onDetach: event(), onEvent: event(), attach, detach, async sendCommand(_target: unknown, method: string) {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      return {};
    } },
    tabs: { get: async () => tab, query: async () => [tab], update,
      onRemoved: event(), onReplaced: event(), onUpdated: event(), onActivated: event() },
    action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    commands: { getAll: async () => [{ name: 'panic-stop', shortcut: 'Alt+Shift+Y' }], onCommand: event() },
    webNavigation: {
      getFrame: async () => ({ documentLifecycle: 'active', documentId: 'doc-1', url: tab.url }),
      onCommitted: event(), onHistoryStateUpdated: event(), onReferenceFragmentUpdated: event(),
    },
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
  const grantOffer = { type: 'host:grant-offer', connectionId: hello.connectionId, panicId: hello.panicId, grant: {
    id: 'grant-1', clientId: 'client-1', deviceId: 'device-1', profileId: 'profile-1', tabId: 12,
    origin: 'https://example.test', mode: 'interactive', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revocable: true, policyVersion: 'policy-1',
  } };
  first.onMessage.emit(grantOffer);
  const state = await popup<{ connected: boolean; offer: { token: string }; shortcuts: object }>({ type: 'browsen:status' });
  expect(state).toMatchObject({ connected: true, shortcuts: { 'panic-stop': 'Alt+Shift+Y' } });
  expect(attach).not.toHaveBeenCalled();
  await expect(popup({ type: 'browsen:grant', token: state.offer.token })).resolves.toBe(true);
  expect(attach).toHaveBeenCalledExactlyOnceWith({ tabId: 12 }, '1.3');
  first.onDisconnect.emit();
  expect(cancelPendingReload).toHaveBeenCalledOnce();
  await expect(popup({ type: 'browsen:status' })).resolves.toMatchObject({ connected: false, active: undefined });
  expect(update.mock.calls).toEqual([[12, { autoDiscardable: false }], [12, { autoDiscardable: true }]]);
  expect(detach).toHaveBeenCalledExactlyOnceWith({ tabId: 12 });
  await vi.advanceTimersByTimeAsync(250);
  expect(connectNative).toHaveBeenCalledTimes(2);
  second.onMessage.emit(negotiated);
  first.onMessage.emit(grantOffer);
  second.onMessage.emit(grantOffer);
  await expect(popup({ type: 'browsen:status' })).resolves.toMatchObject({ connected: true, offer: undefined });
  expect(second.postMessage.mock.calls).toHaveLength(2);
});

function storage(initial: Record<string, unknown> = {}) {
  const data = { ...initial };
  return {
    data,
    get: vi.fn(async (key: string | null) => key === null ? { ...data } : { [key]: data[key] }),
    set: vi.fn(async (values: Record<string, unknown>) => { Object.assign(data, values); }),
    remove: vi.fn(async (key: string) => { delete data[key]; }),
  };
}

type Navigation = { documentLifecycle: string; documentId: string; frameId: number; tabId: number; url: string };
type TestTab = { id: number; url: string; autoDiscardable: boolean; groupId?: number };
type PopupStatus = {
  active?: { color: string };
  offer?: { token: string };
  approval?: { token: string; origin: string; action: object };
  handover?: string;
};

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

  const origin = new URL(tab.url).origin;
  const grant = {
    id: 'grant-1', clientId: 'client-1', deviceId: 'device-1', profileId: 'profile-1', tabId: tab.id,
    origin, mode: 'interactive', expiresAt: new Date(Date.now() + 60_000).toISOString(),
    revocable: true, policyVersion: 'policy-1',
  };

  async function acceptGrant() {
    host({ type: 'host:grant-offer', grant });
    const { offer } = await status();
    expect(offer).toMatchObject({ token: expect.any(String) });
    await expect(popup({ type: 'browsen:grant', token: offer!.token })).resolves.toBe(true);
    return messages('extension:grant-started')[0]!.document as DocumentRef;
  }

  function approval(document: DocumentRef, approvalId: string, durationMs = 10_000) {
    host({ type: 'host:approval', approvalId, expiresAt: new Date(Date.now() + durationMs).toISOString(),
      policyVersion: grant.policyVersion, request: {
        document, origin, grantId: grant.id, action: { kind: 'snapshot' },
        principal: { clientId: grant.clientId, deviceId: grant.deviceId },
      } });
  }

  return { ...browser, popup, status, host, messages, hello, grant, acceptGrant, approval };
}

function mockBrowser(options: { panicId?: string; journal?: Record<string, unknown>; failPanicRead?: boolean; failRestore?: boolean }) {
  const port = nativePort();
  const local = storage(options.panicId === undefined ? {} : { panicId: options.panicId });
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
    commands: { getAll: async () => [], onCommand: event<[string, TestTab?]>() },
    notifications: {
      getAll: vi.fn(async () => ({ ...notifications })),
      clear: vi.fn(async (id: string) => delete notifications[id]),
    },
    webNavigation: {
      getFrame: vi.fn(async () => frame),
      onBeforeNavigate: event<[Navigation]>(), onCommitted: event<[Navigation]>(), onHistoryStateUpdated: event<[Navigation]>(),
      onReferenceFragmentUpdated: event<[Navigation]>(),
    },
  };
  if (options.failRestore) {
    for (let attempt = 0; attempt < 3; attempt++) {
      chrome.tabs.update.mockRejectedValueOnce(new Error('Tabs cannot be edited right now'));
    }
  }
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
  const { chrome, tabs, tab, popup, status } = await setup({ journal: { agentSpaces: { groups: [7], tabs: [13, 14] } } });
  tabs.set(13, { ...tab, id: 13, groupId: 7 });
  tabs.set(14, { ...tab, id: 14, groupId: 7 });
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
  await expect(status()).resolves.toMatchObject({ spaces: [{ space: 'proyecto', count: 0 }] });
});

it('counts pending actions, refreshes on start and completion, and reports cancellation and execution errors', async () => {
  const { chrome, host, messages, status } = await setup();
  const deadlineAt = Date.now() + 10_000;
  const args = { tabId: 12 };
  waitForAbort();
  chrome.runtime.sendMessage.mockClear();
  host({ type: 'host:exec', requestId: 'pending', action: 'tab.tree', args, deadlineAt });
  await expect(status()).resolves.toMatchObject({ runningCount: 1 });
  expect(execute).toHaveBeenCalledExactlyOnceWith('tab.tree', args, {
    attachedTabs: new Set(), signal: expect.any(AbortSignal), deadline: deadlineAt,
    authorizeTab: expect.any(Function), filterAllowedTabs: expect.any(Function), trackTab: expect.any(Function),
    checkSite: expect.any(Function), guardNewTabs: false, sendPdf: expect.any(Function),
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

it.each(['popup', 'host'] as const)('stops work and clears handovers on panic from the %s', async source => {
  const { chrome, notifications, host, messages, grant, acceptGrant, popup, status, tab } = await setup();
  await acceptGrant();
  host({ type: 'host:handover', requestId: 'human', tabId: tab.id, grantId: grant.id });
  await expect(status()).resolves.toMatchObject({ handover: expect.any(String) });
  notifications['browsen-handover-pending'] = true;
  notifications.unrelated = true;

  waitForAbort();
  host({ type: 'host:exec', requestId: 'pending', action: 'tab.tree' });
  await expect(status()).resolves.toMatchObject({ runningCount: 1 });
  if (source === 'host') host({ type: 'host:panic' });
  else await expect(popup({ type: 'browsen:panic' })).resolves.toBe(true);
  await expect(status()).resolves.toMatchObject({ panicked: true, runningCount: 0, handover: undefined, active: undefined });
  expect(chrome.notifications.clear).toHaveBeenCalledExactlyOnceWith('browsen-handover-pending');
  expect(notifications).toEqual({ unrelated: true });
  expect(execute.mock.calls[0]![2].signal?.aborted).toBe(true);
  expect(chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: tab.id });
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
  const { chrome, notifications, acceptGrant, popup, status, tab } = await setup();
  await acceptGrant();
  notifications['browsen-handover-pending'] = true;
  chrome.storage.local.set.mockRejectedValueOnce(new Error('Storage unavailable'));

  await expect(popup({ type: 'browsen:panic' })).resolves.toBe(false);
  expect(chrome.debugger.detach).toHaveBeenCalledWith({ tabId: tab.id });
  expect(chrome.notifications.clear).toHaveBeenCalledWith('browsen-handover-pending');
  await expect(status()).resolves.toMatchObject({ panicked: true, active: undefined });
});

it('fails closed when the stored panic state cannot be read, while status and panic-stop still work', async () => {
  const { chrome, host, messages, status } = await setup({ failPanicRead: true });
  expect(chrome.storage.local.get).toHaveBeenCalledWith('panicId');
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
  const query = chrome.tabs.query.getMockImplementation()!;
  const started = vi.fn();
  chrome.tabs.query.mockImplementationOnce(async options => {
    started();
    await wait;
    return query(options);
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

it('preserves failed discard restoration while removing journal entries for vanished tabs', async () => {
  const { chrome, tab, acceptGrant } = await setup({
    failRestore: true, journal: { 'originalDiscard:12': true, 'originalDiscard:99': false },
  });
  expect(chrome.tabs.update.mock.calls).toEqual(Array.from({ length: 3 }, () => [12, { autoDiscardable: true }]));
  expect(chrome.storage.session.data).toEqual({ 'originalDiscard:12': true });
  tab.autoDiscardable = false;
  await acceptGrant();
  expect(chrome.tabs.update.mock.calls.slice(3)).toEqual([[12, { autoDiscardable: true }], [12, { autoDiscardable: false }]]);
  expect(chrome.storage.session.set).toHaveBeenCalledExactlyOnceWith({ 'originalDiscard:12': true });
});

it.each(['release', 'panic'])('cancels work and detaches on %s while discard restoration is blocked', async reason => {
  const { chrome, tab, host, grant, acceptGrant, status } = await setup();
  await acceptGrant();
  let restore!: (value: TestTab) => void;
  chrome.tabs.update.mockImplementationOnce(() => new Promise(resolve => { restore = resolve; }));
  execute.mockImplementation((_action, _args, { trackTab, signal }) => {
    trackTab?.(tab.id);
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true });
    });
  });
  for (const requestId of ['active', 'queued']) host({ type: 'host:exec', action: 'tab.tree', requestId });
  await status();
  host(reason === 'panic' ? { type: 'host:panic' } : { type: 'host:release', grantId: grant.id, tabId: tab.id });
  expect(chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: tab.id });
  expect(execute.mock.calls.map(([, , ctx]) => ctx.signal?.aborted)).toEqual([true, true]);
  if (reason === 'panic') expect(cancelPendingReload).toHaveBeenCalledOnce();
  restore(tab);
  await status();
});

it.each(['reference', 'decision'])('drops a pending %s reply after the originating port disconnects', async operation => {
  const { chrome, tab, port, frame, host, approval: approve, acceptGrant, status, popup } = await setup();
  const document = await acceptGrant();
  approve(document, 'approval-1');
  const { approval } = await status();
  let unblock!: (value: typeof frame) => void;
  chrome.webNavigation.getFrame.mockImplementationOnce(() => new Promise(resolve => { unblock = resolve; }));
  const decision = operation === 'decision'
    ? popup({ type: 'browsen:decision', token: approval!.token, approved: true })
    : undefined;
  if (!decision) host({ type: 'host:check-reference', requestId: 'ref', document, origin: new URL(tab.url).origin });
  await vi.advanceTimersByTimeAsync(0);
  expect(unblock).toBeTypeOf('function');
  const replacement = nativePort();
  chrome.runtime.connectNative.mockReturnValueOnce(replacement);
  port.onDisconnect.emit();
  await vi.advanceTimersByTimeAsync(250);
  replacement.onMessage.emit(negotiated);
  unblock(frame);
  if (decision) await expect(decision).resolves.toBe(false);
  await status();
  expect(replacement.postMessage.mock.calls.map(([message]) => message.type)).toEqual([undefined, 'extension:hello']);
});

it('cancels work on a granted document as soon as navigation commits', async () => {
  const { chrome, frame, tab, host, acceptGrant, status } = await setup();
  await acceptGrant();
  execute.mockImplementationOnce(async (_action, _args, { trackTab, signal }) => {
    trackTab?.(tab.id);
    await new Promise<void>(resolve => signal?.addEventListener('abort', () => resolve(), { once: true }));
  });
  host({ type: 'host:exec', action: 'tab.tree', requestId: 'navigating' });
  await status();
  frame.documentId = 'next-document';
  chrome.webNavigation.onCommitted.emit({ ...frame, frameId: 0, tabId: tab.id });
  expect(execute.mock.calls[0]![2].signal?.aborted).toBe(true);
  await expect(status()).resolves.toMatchObject({ active: expect.any(Object), runningCount: 0 });
});

it('authorizes and lists owned or consented tabs, excluding foreign tabs and stale documents', async () => {
  const { chrome, host, status, tabs, tab, acceptGrant } = await setup({ journal: {
    agentSpaces: { groups: [7], tabs: [13, 14] },
  } });
  const document = await acceptGrant();
  tabs.set(13, { ...tab, id: 13, groupId: 7 });
  tabs.set(14, { ...tab, id: 14, groupId: -1 });
  tabs.set(15, { ...tab, id: 15, groupId: 7 });
  execute.mockResolvedValueOnce({});
  host({ type: 'host:exec', action: 'tabs.list', requestId: 'list' });
  await status();
  const { authorizeTab, filterAllowedTabs } = execute.mock.calls[0]![2];
  await expect(authorizeTab!(13, 'write')).resolves.toBeUndefined();
  // Starting to use the space restarts its idle clock, not only finishing.
  await vi.waitFor(() => expect(chrome.alarms.create).toHaveBeenCalledWith('browsen-space-idle:7', { delayInMinutes: 10 }));
  await expect(authorizeTab!(13, 'read', { ...document, generation: document.generation - 1 })).rejects.toThrow('STALE_REF');
  await expect(authorizeTab!(tab.id, 'write', document)).resolves.toBeUndefined();
  await expect(authorizeTab!(tab.id, 'read')).resolves.toBeUndefined();
  await expect(authorizeTab!(tab.id, 'read', { generation: document.generation - 1 })).rejects.toThrow('STALE_REF');
  for (const id of [14, 15, 99]) await expect(authorizeTab!(id, 'read')).rejects.toThrow('TAB_NOT_AUTHORIZED');
  const list = [...tabs.values()] as chrome.tabs.Tab[];
  await expect(filterAllowedTabs!(list)).resolves.toEqual([tab, tabs.get(13)]);
  tab.url = 'https://other.example.test/';
  await expect(filterAllowedTabs!(list)).resolves.toEqual([tabs.get(13)]);
});

it('guards owned main-frame navigation, cancels in-flight actions, and recovers after an allowed commit', async () => {
  const { chrome, host, status, tabs, tab, frame, messages } = await setup({
    journal: { agentSpaces: { groups: [7], tabs: [13] } },
  });
  const owned = { ...tab, id: 13, groupId: 7 };
  tabs.set(owned.id, owned);
  host({ type: 'host:site-policy', policy: { allow: ['example.test'], block: [] } });
  await status();
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  execute.mockImplementationOnce(async (_action, _args, ctx) => {
    await ctx.authorizeTab!(owned.id, 'write');
    return new Promise((_resolve, reject) => {
      ctx.signal!.addEventListener('abort', () => reject(new Error('CANCELLED')), { once: true });
      markStarted();
    });
  });
  const action = { type: 'host:exec', action: 'tab.tree', args: { tabId: owned.id } };
  host({ ...action, requestId: 'running' });
  await started;
  async function checkRead(requestId: string, error?: string) {
    execute.mockImplementationOnce(async (_action, _args, ctx) => {
      await ctx.authorizeTab!(owned.id, 'read');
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

it('creates a reconnect alarm, handles its wakeup, and clears it on connection', async () => {
  const { chrome, port, status } = await setup();
  const second = nativePort();
  chrome.runtime.connectNative.mockReturnValueOnce(second);
  chrome.alarms.clear.mockClear();
  port.onDisconnect.emit();
  expect(chrome.alarms.create).toHaveBeenCalledExactlyOnceWith('browsen-reconnect', { delayInMinutes: 0.5 });
  chrome.alarms.onAlarm.emit({ name: 'unrelated' });
  await status();
  expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(1);
  chrome.alarms.onAlarm.emit({ name: 'browsen-reconnect' });
  await status();
  expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
  expect(chrome.alarms.clear).toHaveBeenCalledExactlyOnceWith('browsen-reconnect');
  second.onMessage.emit(negotiated);
  await vi.advanceTimersByTimeAsync(250);
  expect(chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
});

it('cancels the approval timer when a navigation clears the pending approval', async () => {
  const { chrome, tab, frame, acceptGrant, approval, status } = await setup();
  const document = await acceptGrant();
  const baseline = vi.getTimerCount();
  approval(document, 'before-navigation');
  await expect(status()).resolves.toMatchObject({ approval: { token: expect.any(String) } });
  expect(vi.getTimerCount()).toBe(baseline + 1);
  chrome.webNavigation.onHistoryStateUpdated.emit({ ...frame, frameId: 0, tabId: tab.id });
  await expect(status()).resolves.toMatchObject({ approval: undefined });
  expect(vi.getTimerCount()).toBe(baseline);
});

it('continues a handover only with a grant, a matching token and a live host port', async () => {
  const { port, host, messages, grant, acceptGrant, popup, status, tab } = await setup();
  const handover = { type: 'host:handover', requestId: 'human', tabId: tab.id, grantId: grant.id };
  host(handover);
  await expect(status()).resolves.toMatchObject({ handover: undefined });
  await expect(popup({ type: 'browsen:continue', token: 'missing-grant' })).resolves.toBe(false);

  await acceptGrant();
  host(handover);
  const { handover: token } = await status();
  expect(token).toEqual(expect.any(String));
  await expect(popup({ type: 'browsen:continue', token: 'wrong-token' })).resolves.toBe(false);
  await expect(popup({ type: 'browsen:continue', token })).resolves.toBe(true);
  expect(messages('extension:handover-continued')).toMatchObject([{ requestId: 'human', grantId: grant.id }]);
  await expect(status()).resolves.toMatchObject({ handover: undefined });

  host({ ...handover, requestId: 'disconnected-handover' });
  const pending = await status();
  expect(pending.handover).toEqual(expect.any(String));
  const decision = popup({ type: 'browsen:continue', token: pending.handover });
  port.onDisconnect.emit();
  await expect(decision).resolves.toBe(false);
  await expect(status()).resolves.toMatchObject({ connected: false, handover: undefined });
  expect(messages('extension:handover-continued')).toHaveLength(1);
});

it('reports approval and denial, rejects a mismatched token, and expires pending approvals', async () => {
  const { chrome, grant, acceptGrant, approval, messages, popup, status } = await setup();
  const document = await acceptGrant();
  const decide = (token: string | undefined, approved: boolean) => popup({ type: 'browsen:decision', token, approved });
  approval(document, 'already-expired', -1);
  await expect(status()).resolves.toMatchObject({ approval: undefined });

  approval(document, 'approved');
  const allowed = await status();
  expect(allowed.approval).toMatchObject({ token: expect.any(String), origin: grant.origin, action: { kind: 'snapshot' } });
  await expect(decide('wrong-token', true)).resolves.toBe(false);
  expect(messages('extension:approval-decision')).toHaveLength(0);
  await expect(decide(allowed.approval!.token, true)).resolves.toBe(true);

  approval(document, 'denied');
  const denied = await status();
  await expect(decide(denied.approval!.token, false)).resolves.toBe(true);

  approval(document, 'too-late', 100);
  const late = await status();
  vi.setSystemTime(Date.now() + 100);
  await expect(decide(late.approval!.token, true)).resolves.toBe(false);

  approval(document, 'timeout', 100);
  const timeout = await status();
  chrome.runtime.sendMessage.mockClear();
  await vi.advanceTimersByTimeAsync(100);
  expect(chrome.runtime.sendMessage).toHaveBeenCalledExactlyOnceWith({ type: 'browsen:refresh' });
  await expect(status()).resolves.toMatchObject({ approval: undefined });
  await expect(decide(timeout.approval!.token, true)).resolves.toBe(false);
  expect(messages('extension:approval-decision')).toMatchObject([
    { approvalId: 'approved', approved: true, grantId: grant.id, document },
    { approvalId: 'denied', approved: false, grantId: grant.id, document },
  ]);
});

it('checks document references against the live frame and releases only the requested grant', async () => {
  const { chrome, frame, host, messages, grant, acceptGrant, status, tab } = await setup();
  const document = await acceptGrant();
  const check = { type: 'host:check-reference', origin: grant.origin, document };
  host({ ...check, requestId: 'valid' });
  host({ ...check, requestId: 'stale-generation', document: { ...document, generation: document.generation - 1 } });
  await status();
  frame.documentId = 'different-frame';
  host({ ...check, requestId: 'stale-live-frame' });
  await status();
  expect(messages('extension:reference-status')).toMatchObject([
    { requestId: 'valid', ok: true },
    { requestId: 'stale-generation', ok: false, code: 'STALE_REF' },
    { requestId: 'stale-live-frame', ok: false, code: 'STALE_REF' },
  ]);

  host({ type: 'host:release', tabId: tab.id, grantId: 'different-grant' });
  await expect(status()).resolves.toMatchObject({ active: { color: expect.any(String) } });
  host({ type: 'host:release', tabId: tab.id, grantId: grant.id });
  await expect(status()).resolves.toMatchObject({ active: undefined });
  expect(messages('extension:grant-ended')).toMatchObject([{ grantId: grant.id, reason: 'release' }]);
  expect(chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: tab.id });
  expect(chrome.storage.session.data).not.toHaveProperty(`originalDiscard:${tab.id}`);
});

it('updates document identity on navigation and persisted pageshow, and releases on a new origin', async () => {
  const { chrome, messages, grant, acceptGrant, approval, status, tab, frame } = await setup();
  const previous = await acceptGrant();
  const navigation = { ...frame, frameId: 0, tabId: tab.id, documentId: 'doc-2' };
  const { webNavigation, debugger: cdp } = chrome;
  webNavigation.onCommitted.emit({ ...navigation, documentLifecycle: 'prerender' });
  await status();
  expect(messages('extension:document-changed')).toHaveLength(0);

  frame.documentId = navigation.documentId;
  webNavigation.onCommitted.emit(navigation);
  webNavigation.onHistoryStateUpdated.emit({ ...navigation, url: `${tab.url}history` });
  webNavigation.onReferenceFragmentUpdated.emit({ ...navigation, url: `${tab.url}history#section` });
  await expect(status()).resolves.toMatchObject({ active: { color: expect.any(String) } });
  const documents = () => messages('extension:document-changed').map(message => message.document as DocumentRef);
  expect(documents().map(document => document.documentId)).toEqual(['doc-2', 'doc-2', 'doc-2']);
  const current = documents()[2]!;
  expect(documents().map(document => document.generation)).toEqual([
    previous.generation + 1, previous.generation + 2, previous.generation + 3,
  ]);

  approval(current, 'before-restore');
  await expect(status()).resolves.toMatchObject({ approval: { token: expect.any(String) } });
  const bindingArgs = cdp.sendCommand.mock.calls.find(([, method]) => method === 'Runtime.addBinding')?.[2];
  const { name } = bindingArgs as { name: string };
  const payload = { name, payload: 'persisted', executionContextId: 1 };
  cdp.onEvent.emit({ tabId: tab.id }, 'Runtime.bindingCalled', { ...payload, executionContextId: 2 });
  await status();
  expect(documents()).toHaveLength(3);

  cdp.onEvent.emit({ tabId: tab.id }, 'Runtime.bindingCalled', payload);
  await expect(status()).resolves.toMatchObject({ approval: undefined });
  expect(documents()[3]).toEqual({ ...current, generation: current.generation + 1 });

  webNavigation.onCommitted.emit({ ...navigation, url: 'https://other.example.test/', documentId: 'cross-origin' });
  await expect(status()).resolves.toMatchObject({ active: undefined });
  expect(documents()).toHaveLength(4);
  expect(messages('extension:grant-ended')).toMatchObject([{ grantId: grant.id, reason: 'release' }]);
  expect(cdp.detach).toHaveBeenCalledExactlyOnceWith({ tabId: tab.id });
});

it('revokes authority when the user detaches the debugger and restores the original discard flag', async () => {
  const { chrome, messages, grant, acceptGrant, status, tab } = await setup();
  await acceptGrant();
  chrome.debugger.onDetach.emit({ tabId: tab.id }, 'canceled_by_user');
  await expect(status()).resolves.toMatchObject({ active: undefined, revoked: true });
  expect(chrome.tabs.update.mock.calls).toEqual([[tab.id, { autoDiscardable: false }], [tab.id, { autoDiscardable: true }]]);
  expect(chrome.debugger.detach).not.toHaveBeenCalled();
  expect(messages('extension:grant-ended')).toMatchObject([{ grantId: grant.id, reason: 'canceled_by_user' }]);
});

it.each(['removed', 'replaced'] as const)('forgets a %s tab in its space and ends the grant', async reason => {
  const { chrome, tabs, messages, grant, acceptGrant, status, tab } = await setup({
    journal: { agentSpaces: { groups: [7], tabs: [12, 13] } },
  });
  await acceptGrant();
  chrome.runtime.sendMessage.mockClear();
  tabs.delete(tab.id);
  if (reason === 'removed') chrome.tabs.onRemoved.emit(tab.id);
  else chrome.tabs.onReplaced.emit(99, tab.id);
  await expect(status()).resolves.toMatchObject({ active: undefined });
  expect(chrome.storage.session.data).toEqual({ agentSpaces: { groups: [7], tabs: [13] } });
  expect(chrome.tabs.update.mock.calls).toEqual([[tab.id, { autoDiscardable: false }]]);
  expect(messages('extension:grant-ended')).toMatchObject([{ grantId: grant.id, reason: 'target_closed' }]);
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: 'browsen:refresh' });
});

it.each(['frozen', 'discarded'] as const)('releases the grant when an update marks the tab as %s', async state => {
  const { chrome, messages, grant, acceptGrant, status, tab } = await setup();
  await acceptGrant();
  chrome.tabs.onUpdated.emit(tab.id, {});
  await expect(status()).resolves.toMatchObject({ active: { color: expect.any(String) } });
  chrome.tabs.onUpdated.emit(tab.id, { [state]: true });
  await expect(status()).resolves.toMatchObject({ active: undefined });
  expect(messages('extension:grant-ended')).toMatchObject([{ grantId: grant.id, reason: 'release' }]);
  expect(chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: tab.id });
});

it('pins the active grant to the prompt and panics via the keyboard shortcut', async () => {
  const { chrome, grant, messages, acceptGrant, status, tab } = await setup();
  chrome.commands.onCommand.emit('pin-to-prompt', tab);
  await status();
  expect(messages('extension:pin-to-prompt')).toHaveLength(0);

  await acceptGrant();
  chrome.commands.onCommand.emit('pin-to-prompt');
  chrome.commands.onCommand.emit('pin-to-prompt', tab);
  await status();
  expect(messages('extension:pin-to-prompt')).toMatchObject([{ grantId: grant.id }]);

  chrome.commands.onCommand.emit('panic-stop');
  await expect(status()).resolves.toMatchObject({ panicked: true, active: undefined });
  expect(messages('extension:panic')).toHaveLength(1);
});

it('recovers persisted panic and restores the discard journal before connecting', async () => {
  const { chrome, hello, host, messages, popup, status, tab } = await setup({ panicId: 'previous-panic', journal: {
    'originalDiscard:12': false,
    'originalDiscard:404': true,
    'originalDiscard:99': 'invalid',
    unrelated: true,
  } });
  expect(hello).toMatchObject({ panicId: 'previous-panic' });
  expect(chrome.debugger.detach).toHaveBeenCalledExactlyOnceWith({ tabId: tab.id });
  expect(chrome.tabs.update).toHaveBeenCalledExactlyOnceWith(tab.id, { autoDiscardable: false });
  expect(chrome.action.setBadgeText).toHaveBeenCalledExactlyOnceWith({ tabId: tab.id, text: '' });
  expect(chrome.storage.session.remove.mock.calls).toEqual([['originalDiscard:12'], ['originalDiscard:404']]);
  expect(chrome.storage.session.data).toEqual({ 'originalDiscard:99': 'invalid', unrelated: true });
  expect(chrome.tabs.update.mock.invocationCallOrder[0]).toBeLessThan(chrome.runtime.connectNative.mock.invocationCallOrder[0]!);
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
