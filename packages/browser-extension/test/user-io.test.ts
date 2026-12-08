import { afterEach, describe, expect, it, vi } from 'vitest';
import { lookupRef } from '../src/mv3/page-tree.js';
import { showHandoverCard } from '../src/mv3/handover-card.js';
import { handover, HANDOVER_TTL_MS, setFileInput, watchDownload } from '../src/mv3/user-io.js';
import { askApproval } from '../src/mv3/permissions.js';

vi.mock('../src/mv3/page-tree.js', () => ({ lookupRef: vi.fn() }));
const cardClose = vi.fn(async () => {});
let cardAction: (action: 'done' | 'cancel') => void = () => {};
vi.mock('../src/mv3/handover-card.js', () => ({
  showHandoverCard: vi.fn(async (_tabId: number, _text: object, onAction: (action: 'done' | 'cancel') => void) => {
    cardAction = onAction;
    return { close: cardClose };
  }),
}));

function event<Args extends unknown[]>() {
  const listeners = new Set<(...args: Args) => unknown>();
  return {
    listeners,
    addListener: (listener: (...args: Args) => unknown) => listeners.add(listener),
    removeListener: (listener: (...args: Args) => unknown) => listeners.delete(listener),
    emit: (...args: Args) => Promise.all([...listeners].map(listener => listener(...args))),
  };
}

function setUp() {
  const notifications = {
    create: vi.fn(async (id: string, _options: chrome.notifications.NotificationOptions) => id),
    clear: vi.fn(async () => true),
    onClicked: event<[string]>(),
    onButtonClicked: event<[string, number]>(),
    onClosed: event<[string, boolean]>(),
  };
  const action = { setBadgeText: vi.fn(async () => {}) };
  const items = new Map<number, chrome.downloads.DownloadItem>();
  const downloads = {
    search: vi.fn(async ({ id }: chrome.downloads.DownloadQuery) =>
      id === undefined ? [...items.values()] : [...items.values()].filter(item => item.id === id)),
    onCreated: event<[chrome.downloads.DownloadItem]>(),
    onChanged: event<[chrome.downloads.DownloadDelta]>(),
  };
  const tabs = {
    update: vi.fn(async () => ({ windowId: 9 })),
    get: vi.fn(async (id: number) => {
      if (id !== 7) throw new Error('No tab');
      return { id, url: 'https://example.test/login?next=1' };
    }),
    remove: vi.fn(async () => {}),
    onRemoved: event<[number]>(),
  };
  const windows = { update: vi.fn(async () => {}) };
  type Nav = [{ tabId: number; frameId: number; url: string }];
  const webNavigation = { onBeforeNavigate: event<Nav>(), onCommitted: event<Nav>(), onHistoryStateUpdated: event<Nav>() };
  const sendCommand = vi.fn();
  vi.stubGlobal('chrome', { notifications, action, downloads, tabs, windows, webNavigation, debugger: { sendCommand } });
  return { notifications, action, downloads, items, tabs, windows, webNavigation, sendCommand };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('handover', () => {
  it.each(['APPROVAL_TIMEOUT', 'APPROVAL_DENIED'] as const)('closes the confirmation on %s', async code => {
    vi.useFakeTimers();
    const { notifications, tabs } = setUp();
    const result = expect(askApproval({ tabId: 7, message: 'El agente quiere pulsar «Enviar».', timeoutMs: 2000 })).rejects.toThrow(code);
    await vi.advanceTimersByTimeAsync(0);
    const [id, options] = notifications.create.mock.calls[0]!;
    expect(options.buttons).toEqual([{ title: 'Permitir' }, { title: 'Cancelar' }]);
    if (code === 'APPROVAL_DENIED') await notifications.onButtonClicked.emit(id, 1);
    else await vi.advanceTimersByTimeAsync(2000);
    await result;
    expect(notifications.clear).toHaveBeenCalledWith(id);
    expect(cardClose).toHaveBeenCalledOnce();
    expect(tabs.update).not.toHaveBeenCalled();
  });

  it.each(['done', 'cancelled by button', 'cancelled by close', 'cancelled in the card', 'done in the card'] as const)(
    'cleans up after %s without activating tabs',
    async outcome => {
      vi.useFakeTimers();
      const { notifications, action, tabs, windows, webNavigation } = setUp();
      const result = handover({ tabId: 7, reason: 'sign_in', message: 'x'.repeat(250) });
      await vi.advanceTimersByTimeAsync(0);
      const [id, options] = notifications.create.mock.calls[0]!;
      expect(options).toMatchObject({
        title: 'Browsen needs your help',
        contextMessage: 'https://example.test',
        iconUrl: '/icons/icon-128.png',
        requireInteraction: true,
        buttons: [{ title: 'Done' }, { title: 'Cancel' }],
      });
      expect(options.message).toMatch(/^Sign in, then click Done\. Agent: x+$/);
      expect(options.message).toHaveLength(200);
      expect(action.setBadgeText).toHaveBeenLastCalledWith({ text: '!' });
      expect(showHandoverCard).toHaveBeenCalledExactlyOnceWith(7, {
        title: 'Browsen needs your help', text: 'Sign in, then click Done.', agent: expect.stringMatching(/^Agent: x+$/),
        origin: 'https://example.test', done: 'Done', cancel: 'Cancel',
      }, expect.any(Function), undefined, undefined);
      await notifications.onClosed.emit(id, false);
      await notifications.onButtonClicked.emit('unrelated', 0);

      if (outcome === 'cancelled by close') await notifications.onClosed.emit(id, true);
      else if (outcome.endsWith('in the card')) cardAction(outcome.startsWith('done') ? 'done' : 'cancel');
      else await notifications.onButtonClicked.emit(id, outcome === 'done' ? 0 : 1);

      await expect(result).resolves.toEqual({ status: outcome.startsWith('cancelled') ? 'cancelled' : 'done', tabId: 7 });
      expect(notifications.clear).toHaveBeenCalledWith(id);
      expect(cardClose).toHaveBeenCalledOnce();
      expect(action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
      expect(notifications.onClicked.listeners.size).toBe(0);
      expect(notifications.onButtonClicked.listeners.size).toBe(0);
      expect(notifications.onClosed.listeners.size).toBe(0);
      expect(tabs.onRemoved.listeners.size).toBe(0);
      expect(webNavigation.onBeforeNavigate.listeners.size).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
      expect(tabs.update).not.toHaveBeenCalled();
      expect(windows.update).not.toHaveBeenCalled();
    },
  );

  it('returns waiting with a link, keeps waiting on the next call and ends at the time limit', async () => {
    vi.useFakeTimers();
    const { notifications, action } = setUp();
    const first = handover({ tabId: 7, reason: 'sign_in', timeoutMs: 0, point: { backendNodeId: 5 } });
    await vi.advanceTimersByTimeAsync(0);
    const waiting = await first;
    expect(waiting).toEqual({
      status: 'waiting', tabId: 7, handoverId: expect.stringMatching(/^[a-z]{16}$/), link: expect.stringMatching(/^https:\/\/example\.test\/login#browsen-handover=[a-z]{24}$/),
    });
    expect(showHandoverCard).toHaveBeenCalledWith(7, expect.any(Object), expect.any(Function), { backendNodeId: 5 }, undefined);
    expect(notifications.clear).not.toHaveBeenCalled();
    await expect(handover({ tabId: 7, reason: 'sign_in' })).rejects.toThrow('HANDOVER_ACTIVE');
    await expect(handover({ handoverId: 'nope' })).rejects.toThrow('HANDOVER_UNKNOWN');

    const second = handover({ handoverId: waiting.handoverId!, timeoutMs: 110_000 });
    await vi.advanceTimersByTimeAsync(110_000);
    await expect(second).resolves.toMatchObject({ status: 'waiting', handoverId: waiting.handoverId });
    // Each call waits at most 110 s; the handover itself ends 15 minutes after it opened.
    let last;
    for (let elapsed = 110_000; elapsed < HANDOVER_TTL_MS; elapsed += 110_000) {
      const next = handover({ handoverId: waiting.handoverId! });
      await vi.advanceTimersByTimeAsync(110_000);
      last = await next;
    }
    expect(last).toEqual({ status: 'timeout', tabId: 7 });
    expect(notifications.clear).toHaveBeenCalledOnce();
    expect(cardClose).toHaveBeenCalledOnce();
    expect(action.setBadgeText).toHaveBeenLastCalledWith({ text: '' });
    expect(vi.getTimerCount()).toBe(0);
    await expect(handover({ handoverId: waiting.handoverId! })).rejects.toThrow('HANDOVER_UNKNOWN');
  });

  it('opening the link closes the new tab and shows the waiting one', async () => {
    const { tabs, windows, webNavigation, notifications } = setUp();
    const waiting = await handover({ tabId: 7, reason: 'sign_in', timeoutMs: 0 });
    await webNavigation.onBeforeNavigate.emit({ tabId: 12, frameId: 0, url: 'https://example.test/login#browsen-handover=0000' });
    await webNavigation.onBeforeNavigate.emit({ tabId: 12, frameId: 1, url: waiting.link! });
    expect(tabs.remove).not.toHaveBeenCalled();
    await webNavigation.onBeforeNavigate.emit({ tabId: 12, frameId: 0, url: waiting.link! });
    expect(tabs.remove).toHaveBeenCalledExactlyOnceWith(12);
    await vi.waitFor(() => expect(tabs.update).toHaveBeenCalledExactlyOnceWith(7, { active: true }));
    expect(windows.update).not.toHaveBeenCalled();
    const [id] = notifications.create.mock.calls[0]!;
    await notifications.onButtonClicked.emit(id, 0);
    // The user answered while no call was waiting: the next call gets the answer, once.
    await expect(handover({ handoverId: waiting.handoverId! })).resolves.toEqual({ status: 'done', tabId: 7 });
    await expect(handover({ handoverId: waiting.handoverId! })).rejects.toThrow('HANDOVER_UNKNOWN');
  });

  it('only activates the requested tab when the user clicks its notification body', async () => {
    const { notifications, tabs, windows } = setUp();
    const result = handover({ tabId: 7, reason: 'manual_step' });
    await vi.waitFor(() => expect(notifications.create).toHaveBeenCalled());
    const [id] = notifications.create.mock.calls[0]!;
    await notifications.onClicked.emit('unrelated');
    expect(tabs.update).not.toHaveBeenCalled();
    expect(windows.update).not.toHaveBeenCalled();
    await notifications.onClicked.emit(id);
    await vi.waitFor(() => expect(tabs.update).toHaveBeenCalledExactlyOnceWith(7, { active: true }));
    expect(windows.update).not.toHaveBeenCalled();
    expect(notifications.clear).not.toHaveBeenCalled();
    await notifications.onButtonClicked.emit(id, 0);
    await expect(result).resolves.toEqual({ status: 'done', tabId: 7 });
  });

  it('ends a sign-in by itself once the tab leaves the sign-in pages', async () => {
    const { webNavigation, notifications } = setUp();
    const waiting = await handover({ tabId: 7, reason: 'sign_in', timeoutMs: 0 });
    await webNavigation.onCommitted.emit({ tabId: 8, frameId: 0, url: 'https://example.test/home' });
    await webNavigation.onCommitted.emit({ tabId: 7, frameId: 1, url: 'https://example.test/frame' });
    await webNavigation.onCommitted.emit({ tabId: 7, frameId: 0, url: 'https://example.test/login/2fa' });
    expect(notifications.clear).not.toHaveBeenCalled();
    await webNavigation.onHistoryStateUpdated.emit({ tabId: 7, frameId: 0, url: 'https://example.test/dashboard' });
    await expect(handover({ handoverId: waiting.handoverId! })).resolves.toEqual({ status: 'done', tabId: 7, auto: true });
    expect(notifications.clear).toHaveBeenCalledOnce();
    expect(webNavigation.onCommitted.listeners.size).toBe(0);
    expect(webNavigation.onHistoryStateUpdated.listeners.size).toBe(0);
  });

  it('waits for a sign-in page before ending by itself, and only for sign-in', async () => {
    const { webNavigation, tabs } = setUp();
    tabs.get.mockResolvedValue({ id: 7, url: 'https://example.test/' });
    const signIn = await handover({ tabId: 7, reason: 'sign_in', timeoutMs: 0 });
    await webNavigation.onCommitted.emit({ tabId: 7, frameId: 0, url: 'https://example.test/about' });
    await expect(handover({ handoverId: signIn.handoverId!, timeoutMs: 0 })).resolves.toMatchObject({ status: 'waiting' });
    await webNavigation.onCommitted.emit({ tabId: 7, frameId: 0, url: 'https://auth.example.test/authorize?client=x' });
    await webNavigation.onCommitted.emit({ tabId: 7, frameId: 0, url: 'https://example.test/account' });
    await expect(handover({ handoverId: signIn.handoverId! })).resolves.toEqual({ status: 'done', tabId: 7, auto: true });

    tabs.get.mockResolvedValue({ id: 7, url: 'https://example.test/login' });
    const manual = await handover({ tabId: 7, reason: 'manual_step', timeoutMs: 0 });
    expect(webNavigation.onCommitted.listeners.size).toBe(0);
    await handover({ handoverId: manual.handoverId!, end: true });
  });

  it('lets the agent end its own handover but never a permission prompt', async () => {
    const { notifications } = setUp();
    const waiting = await handover({ tabId: 7, reason: 'sign_in', timeoutMs: 0 });
    await expect(handover({ handoverId: waiting.handoverId!, end: true })).resolves.toEqual({ status: 'ended', tabId: 7 });
    expect(notifications.clear).toHaveBeenCalledOnce();
    expect(cardClose).toHaveBeenCalledOnce();
    await expect(handover({ handoverId: waiting.handoverId!, end: true })).rejects.toThrow('HANDOVER_UNKNOWN');

    const prompt = askApproval({ tabId: 7, message: 'Enviar formulario', timeoutMs: 2000 });
    await vi.waitFor(() => expect(notifications.create).toHaveBeenCalledTimes(2));
    const [promptId] = notifications.create.mock.calls[1]!;
    const id = String(promptId).replace('browsen-handover-', '');
    await expect(handover({ handoverId: id, end: true })).rejects.toThrow('HANDOVER_UNKNOWN');
    await notifications.onButtonClicked.emit(promptId, 1);
    await prompt.catch(() => undefined);
  });

  it('resolves cancelled when the tab is closed or the request is aborted', async () => {
    const { notifications, tabs } = setUp();
    const closed = handover({ tabId: 7, reason: 'sign_in' });
    await vi.waitFor(() => expect(notifications.create).toHaveBeenCalledTimes(1));
    await tabs.onRemoved.emit(7);
    await expect(closed).resolves.toEqual({ status: 'cancelled', tabId: 7 });

    const controller = new AbortController();
    const aborted = handover({ tabId: 7, reason: 'sign_in', signal: controller.signal });
    await vi.waitFor(() => expect(notifications.create).toHaveBeenCalledTimes(2));
    controller.abort();
    await expect(aborted).resolves.toEqual({ status: 'cancelled', tabId: 7 });
    await vi.waitFor(() => expect(notifications.clear).toHaveBeenCalledTimes(2));
  });

  it('fails early when notifications are blocked or the tab does not exist', async () => {
    const { notifications } = setUp();
    await expect(handover({ tabId: 99, reason: 'sign_in' })).rejects.toThrow('TAB_CLOSED');
    await expect(handover({ tabId: 7 })).rejects.toThrow('INVALID_REASON');
    Object.assign(notifications, { getPermissionLevel: vi.fn(async () => 'denied') });
    await expect(handover({ tabId: 7, reason: 'sign_in' })).rejects.toThrow('NOTIFICATIONS_BLOCKED');
    expect(notifications.create).not.toHaveBeenCalled();
  });

  it('keeps working with the notification alone when the card cannot be shown', async () => {
    const { notifications } = setUp();
    vi.mocked(showHandoverCard).mockRejectedValueOnce(new Error('Another debugger is attached'));
    const result = handover({ tabId: 7, reason: 'sign_in' });
    await vi.waitFor(() => expect(notifications.create).toHaveBeenCalled());
    await notifications.onButtonClicked.emit(notifications.create.mock.calls[0]![0], 0);
    await expect(result).resolves.toEqual({ status: 'done', tabId: 7 });
  });

  it.each([
    ['Co\u202En\u200Bfir\u0000m\u007F\u2066\uFEFF.', 'Finish the manual step, then click Done. Agent: Confirm.'],
    ['\u0000\n\u200F\u202A\u206F\uFEFF', 'Finish the manual step, then click Done.'],
  ])('removes controls and bidi characters from the notification message', async (message, expected) => {
    vi.useFakeTimers();
    const { notifications } = setUp();
    const result = handover({ reason: 'manual_step', message });
    await vi.advanceTimersByTimeAsync(0);
    const [id, options] = notifications.create.mock.calls[0]!;
    expect(options.message).toBe(expected);
    expect(showHandoverCard).not.toHaveBeenCalled();
    await notifications.onButtonClicked.emit(id, 0);
    await expect(result).resolves.toEqual({ status: 'done' });
  });

  it('clears the badge, timer and listeners when creating the notification fails', async () => {
    vi.useFakeTimers();
    const { notifications, action, tabs } = setUp();
    const error = new Error('Notification unavailable');
    notifications.create.mockRejectedValueOnce(error);

    await expect(handover({ tabId: 7, reason: 'sign_in' })).rejects.toBe(error);
    expect(notifications.clear).toHaveBeenCalledWith(notifications.create.mock.calls[0]![0]);
    expect(action.setBadgeText.mock.calls).toEqual([[{ text: '!' }], [{ text: '' }]]);
    expect(notifications.onClicked.listeners.size).toBe(0);
    expect(notifications.onButtonClicked.listeners.size).toBe(0);
    expect(notifications.onClosed.listeners.size).toBe(0);
    expect(tabs.onRemoved.listeners.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

function download(overrides: Partial<chrome.downloads.DownloadItem> = {}): chrome.downloads.DownloadItem {
  return {
    id: 8, state: 'in_progress', url: 'https://example.test/download',
    finalUrl: 'https://cdn.example.test/report;jsessionid=secret/file.pdf?key=secret#preview',
    filename: 'report.pdf', mime: 'application/pdf', bytesReceived: 15, totalBytes: 30,
    fileSize: -1, danger: 'safe', exists: true, incognito: false, paused: false, canResume: false,
    referrer: '', byExtensionId: '', byExtensionName: '', startTime: new Date().toISOString(),
    ...overrides,
  };
}

describe('watchDownload', () => {
  it('matches one concurrent observer per download and enforces the requested origin', async () => {
    const { downloads } = setUp();
    const origin = 'https://example.test';
    const first = watchDownload({ origin, since: 'new' });
    const second = watchDownload({ origin, since: 'new' });
    await downloads.onCreated.emit(download({ id: 20, url: 'https://other.test/report', state: 'complete' }));
    await downloads.onCreated.emit(download({ id: 21, state: 'complete' }));
    await downloads.onCreated.emit(download({ id: 22, state: 'complete' }));
    await expect(first).resolves.toMatchObject({ id: 21 });
    await expect(second).resolves.toMatchObject({ id: 22 });
  });
  it('waits for the requested ID and returns the completed download with its URL cleaned', async () => {
    const { downloads, items } = setUp();
    items.set(8, download());
    const result = watchDownload({ downloadId: 8 });
    items.set(8, download({ state: 'complete', bytesReceived: 30, filename: 'C:/Users/example/Downloads/report.pdf' }));
    await downloads.onChanged.emit({ id: 8, state: { current: 'complete' } });
    await expect(result).resolves.toEqual({
      id: 8, state: 'complete', filename: 'report.pdf', bytes: 30, mime: 'application/pdf',
      url: 'https://cdn.example.test/report/file.pdf', danger: 'safe',
    });
    expect(downloads.onCreated.listeners.size).toBe(0);
    expect(downloads.onChanged.listeners.size).toBe(0);
  });

  it('follows a new matching download through interruption, using its redirected URL', async () => {
    const { downloads, items } = setUp();
    const result = watchDownload({ urlContains: 'report', since: 'new' });
    await downloads.onCreated.emit(download({ id: 9, finalUrl: 'https://example.test/other', filename: 'other.pdf' }));
    await downloads.onCreated.emit(download({ finalUrl: 'https://example.test/download' }));
    items.set(8, download({ state: 'interrupted', error: 'NETWORK_FAILED' }));
    await downloads.onChanged.emit({
      id: 8, finalUrl: { current: items.get(8)!.finalUrl }, state: { current: 'interrupted' },
    });
    await expect(result).resolves.toMatchObject({ id: 8, state: 'interrupted', error: 'NETWORK_FAILED' });
  });

  it('returns the latest progress at timeout for a recent matching download', async () => {
    vi.useFakeTimers();
    const { downloads, items } = setUp();
    const recent = download({ id: 37 });
    const capture = watchDownload({ since: 'new', timeoutMs: 1000 });
    items.set(37, recent);
    await downloads.onCreated.emit(recent);
    await vi.advanceTimersByTimeAsync(30_000);
    await capture;
    const result = watchDownload({ urlContains: 'report', timeoutMs: 1000 });
    await vi.advanceTimersByTimeAsync(0);
    items.set(37, { ...recent, bytesReceived: 24 });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(result).resolves.toMatchObject({ id: 37, state: 'in_progress', bytes: 24 });
  });

  it('only exposes authorized IDs to guarded queries and recent discovery', async () => {
    vi.useFakeTimers();
    const { downloads, items } = setUp();
    const unrelated = download({ id: 59, state: 'complete' });
    items.set(59, unrelated);
    await expect(watchDownload({ downloadId: 59, onlyAuthorized: true })).rejects.toThrow('DOWNLOAD_NOT_AUTHORIZED');
    const recent = watchDownload({ onlyAuthorized: true, timeoutMs: 1000 });
    const none = expect(recent).rejects.toThrow('DOWNLOAD_NOT_FOUND');
    await downloads.onCreated.emit(unrelated);
    await vi.advanceTimersByTimeAsync(1000);
    await none;
    items.delete(59);
    const allowed = download({ id: 58, state: 'complete' });
    const capture = watchDownload({ since: 'new', onlyAuthorized: true });
    items.set(58, allowed);
    await downloads.onCreated.emit(allowed);
    await expect(capture).resolves.toMatchObject({ id: 58 });
    items.set(59, unrelated);
    await expect(watchDownload({ downloadId: 58, onlyAuthorized: true })).resolves.toMatchObject({ id: 58 });
    await expect(watchDownload({ onlyAuthorized: true })).resolves.toMatchObject({ id: 58 });
  });

  it('rejects with DOWNLOAD_NOT_FOUND when no eligible download appears by the deadline', async () => {
    vi.useFakeTimers();
    const { downloads, items } = setUp();
    items.set(8, download({ startTime: new Date(Date.now() - 60_001).toISOString() }));
    const check = expect(watchDownload({ urlContains: 'report', timeoutMs: 1 })).rejects.toThrow('DOWNLOAD_NOT_FOUND');
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(downloads.onCreated.listeners.size).toBe(0);
    expect(downloads.onChanged.listeners.size).toBe(0);
  });

  it.each(['initial scan', 'change event', 'deadline scan'] as const)(
    'cleans up when downloads.search fails during the %s',
    async phase => {
      vi.useFakeTimers();
      const { downloads } = setUp();
      const { signal } = new AbortController();
      const removeAbort = vi.spyOn(signal, 'removeEventListener');
      const error = new Error('Download search failed');
      if (phase === 'initial scan') downloads.search.mockRejectedValueOnce(error);

      const check = expect(watchDownload({ downloadId: 8, timeoutMs: 1_000, signal })).rejects.toBe(error);
      if (phase !== 'initial scan') {
        downloads.search.mockRejectedValueOnce(error);
        if (phase === 'change event') await downloads.onChanged.emit({ id: 8, state: { current: 'complete' } });
        else await vi.advanceTimersByTimeAsync(1_000);
      }

      await check;
      expect(downloads.onCreated.listeners.size).toBe(0);
      expect(downloads.onChanged.listeners.size).toBe(0);
      expect(removeAbort).toHaveBeenCalledWith('abort', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    },
  );
});

describe('watchDownload since new, blob names, danger and cancel', () => {
  it('ignores a recent download that started before the call when since is new', async () => {
    vi.useFakeTimers();
    const { items } = setUp();
    items.set(8, download({ state: 'complete', startTime: new Date(Date.now() - 5_000).toISOString() }));
    const check = expect(watchDownload({ urlContains: 'report', since: 'new', timeoutMs: 1000 })).rejects.toThrow('DOWNLOAD_NOT_FOUND');
    await vi.advanceTimersByTimeAsync(1000);
    await check;
  });

  it('matches a blob download by its file name once Chrome knows it', async () => {
    const { downloads, items } = setUp();
    const result = watchDownload({ urlContains: 'invoice', since: 'new' });
    const blob = download({ id: 10, url: 'blob:https://web.example.test/1234-5678', finalUrl: 'blob:https://web.example.test/1234-5678', filename: '' });
    await downloads.onCreated.emit(blob);
    items.set(10, { ...blob, filename: 'C:\Downloads\invoice.pdf', state: 'complete' });
    await downloads.onChanged.emit({ id: 10, filename: { current: 'C:\Downloads\invoice.pdf' } });
    await expect(result).resolves.toMatchObject({ id: 10, state: 'complete', url: 'blob:https://web.example.test' });
  });

  it('reports a download held for the user instead of waiting for it', async () => {
    const { downloads, items } = setUp();
    const result = watchDownload({ downloadId: 8 });
    items.set(8, download({ danger: 'file' }));
    await downloads.onChanged.emit({ id: 8, danger: { current: 'file' } });
    await expect(result).rejects.toMatchObject({ message: 'DOWNLOAD_NEEDS_USER', detail: { id: 8, danger: 'file' } });
  });

  it('stops with CANCELLED when the request is aborted', async () => {
    const { downloads } = setUp();
    const controller = new AbortController();
    const result = watchDownload({ urlContains: 'report', signal: controller.signal });
    controller.abort();
    await expect(result).rejects.toThrow('CANCELLED');
    expect(downloads.onCreated.listeners.size).toBe(0);
  });

  it('cleans up after a late abort even if the change search subsequently rejects', async () => {
    vi.useFakeTimers();
    const { downloads } = setUp();
    const controller = new AbortController();
    const removeAbort = vi.spyOn(controller.signal, 'removeEventListener');
    const check = expect(watchDownload({ downloadId: 8, signal: controller.signal })).rejects.toThrow('CANCELLED');
    await vi.advanceTimersByTimeAsync(0);

    let rejectSearch!: (error: Error) => void;
    downloads.search.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectSearch = reject; }));
    const change = downloads.onChanged.emit({ id: 8, state: { current: 'complete' } });
    controller.abort();
    await check;
    expect(downloads.onCreated.listeners.size).toBe(0);
    expect(downloads.onChanged.listeners.size).toBe(0);
    expect(removeAbort).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);

    rejectSearch(new Error('Download search ended after cancellation'));
    await expect(change).resolves.toEqual([undefined]);
  });
});

describe('setFileInput', () => {
  function fileInput(nodeName: string, attributes: string[]) {
    const { sendCommand, tabs, windows } = setUp();
    sendCommand.mockResolvedValue({ node: { nodeName, attributes } });
    vi.mocked(lookupRef).mockReturnValue({ frameKey: 'iframe', backendNodeId: 12 });
    const target = { tabId: 7, sessionId: 'S1' };
    const session = { tabId: 7, root: { tabId: 7 }, children: new Map(), target: vi.fn(() => target), check: () => {}, remaining: () => Infinity, inflight: new Map(), networkTracked: false, loading: false };
    return { session, target, sendCommand, tabs, windows };
  }

  it('passes validated paths unchanged to the referenced frame', async () => {
    const { session, target, sendCommand, tabs, windows } = fileInput('INPUT', ['type', 'FILE', 'multiple', '']);
    const files = ['C:/tmp/file one.pdf', 'C:/tmp/file two.pdf'];
    await expect(setFileInput(session, 'e1', files)).resolves.toEqual({ files: 2 });
    expect(lookupRef).toHaveBeenCalledWith(7, 'e1');
    expect(session.target).toHaveBeenCalledWith('iframe');
    expect(sendCommand).toHaveBeenNthCalledWith(1, target, 'DOM.describeNode', { backendNodeId: 12 });
    expect(sendCommand).toHaveBeenNthCalledWith(2, target, 'DOM.setFileInputFiles', { files, backendNodeId: 12 });
    expect(tabs.update).not.toHaveBeenCalled();
    expect(windows.update).not.toHaveBeenCalled();
  });

  it('reports REF_STALE when the input node can no longer be described', async () => {
    const { session, sendCommand } = fileInput('INPUT', ['type', 'file']);
    sendCommand.mockRejectedValueOnce(new Error('No node with given id found'));
    await expect(setFileInput(session, 'e1', ['one.pdf'])).rejects.toThrow(/^REF_STALE$/);
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });

  it('checks cancellation after describing the node and before attaching files', async () => {
    const { session, sendCommand } = fileInput('INPUT', ['type', 'file']);
    session.check = () => { throw new Error('CANCELLED'); };
    await expect(setFileInput(session, 'e1', ['one.pdf'])).rejects.toThrow('CANCELLED');
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['DIV', ['type', 'file'], 'NOT_FILE_INPUT'],
    ['INPUT', ['type', 'text'], 'NOT_FILE_INPUT'],
    ['INPUT', ['type', 'file', 'title', 'multiple'], 'NOT_MULTIPLE'],
  ] as const)('rejects %s with attributes %j (%s)', async (nodeName, attributes, error) => {
    const { session, sendCommand } = fileInput(nodeName, [...attributes]);
    await expect(setFileInput(session, 'e1', ['one.pdf', 'two.pdf'])).rejects.toThrow(error);
    expect(sendCommand).toHaveBeenCalledTimes(1);
  });
});
