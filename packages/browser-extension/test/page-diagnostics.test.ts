import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { readPageDiagnostics } from '../src/mv3/page-diagnostics.js';

const root = { tabId: 7 };
const pageUrl = 'https://user:pass@app.test/page?token=private&lang=es#access_token=hidden';
type Listener = (source: TabSession['root'], method: string, params: object) => void;

function setUp(options: {
  resources?: object[];
  signal?: AbortSignal;
  deadline?: number;
  command?: (method: string, emit: (method: string, params: object) => void) => unknown;
} = {}) {
  const listeners = new Set<Listener>();
  const addListener = vi.fn((listener: Listener) => listeners.add(listener));
  const removeListener = vi.fn((listener: Listener) => listeners.delete(listener));
  const emit = (method: string, params: object, source = root as TabSession['root']) => {
    for (const listener of listeners) listener(source, method, params);
  };
  const getEntriesByType = vi.fn(() => options.resources ?? []);
  const sendCommand = vi.fn(async (_target: TabSession['root'], method: string, params?: Record<string, unknown>) => {
    const result = await options.command?.(method, emit);
    if (result !== undefined) return result;
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F0' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
    if (method === 'Runtime.evaluate') {
      return { result: { value: runInNewContext(String(params?.expression), {
        location: { href: pageUrl }, performance: { getEntriesByType },
      }) } };
    }
    return {};
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent: { addListener, removeListener } } });
  const session: TabSession = {
    tabId: root.tabId, root, children: new Map(), target: () => root, inflight: new Map(), networkTracked: false, loading: false,
    ...(options.signal ? { signal: options.signal } : {}),
    check() {
      if (options.signal?.aborted) throw new Error('CANCELLED');
      if (session.remaining() === 0) throw new Error('RUN_DEADLINE');
    },
    remaining: () => Math.max(0, (options.deadline ?? Infinity) - Date.now()),
  };
  const expectCleanup = () => {
    expect(listeners.size).toBe(0);
    expect(addListener).toHaveBeenCalledTimes(1);
    expect(removeListener).toHaveBeenCalledExactlyOnceWith(addListener.mock.calls[0]![0]);
    for (const domain of ['Log', 'Runtime', 'Network']) {
      expect(sendCommand).toHaveBeenCalledWith(root, `${domain}.enable`, undefined);
      expect(sendCommand).toHaveBeenCalledWith(root, `${domain}.disable`, undefined);
    }
  };
  return { session, emit, getEntriesByType, sendCommand, expectCleanup };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const log = (level: string, text: string) => ({ entry: { level, text } });

it.each([undefined, false])('collects replayed Log entries with includeWarnings=%s', async includeWarnings => {
  const { session, emit, expectCleanup } = setUp({ command(method, sendEvent) {
    if (method !== 'Log.enable') return;
    sendEvent('Log.entryAdded', { entry: {
      level: 'error', text: 'Broken script', source: 'javascript', lineNumber: 8, url: pageUrl,
    } });
    queueMicrotask(() => sendEvent('Log.entryAdded', log('warning', 'Deprecated API')));
    sendEvent('Log.entryAdded', log('info', 'Ignored'));
    throw new Error('Domain rejected after replay');
  } });
  const resultPromise = readPageDiagnostics(session, { listenMs: 0, ...(includeWarnings === false ? { includeWarnings } : {}) });
  emit('Log.entryAdded', log('error', 'Other tab'), { tabId: 8 });
  emit('Log.entryAdded', log('error', 'No tab'), { targetId: 'target' });
  if (includeWarnings === false) emit('Runtime.consoleAPICalled', { type: 'warning', args: [{ value: 'Hidden warning' }] });

  expect((await resultPromise).console).toEqual([
    { level: 'error', text: 'Broken script', source: 'javascript', line: 8, url: 'https://app.test/page?token=REDACTED&lang=es' },
    ...(includeWarnings === false ? [] : [{ level: 'warning', text: 'Deprecated API' }]),
  ]);
  expectCleanup();
});

it('collects runtime exceptions and console calls during the default 350 ms window', async () => {
  vi.useFakeTimers();
  const { session, emit, expectCleanup } = setUp();
  const resultPromise = readPageDiagnostics(session);
  await vi.advanceTimersByTimeAsync(349);
  emit('Runtime.exceptionThrown', { exceptionDetails: {
    exception: { description: 'Error: password=example' }, text: 'Uncaught', url: pageUrl, lineNumber: 0,
  } });
  emit('Runtime.exceptionThrown', { exceptionDetails: { text: 'Uncaught', lineNumber: 5 } });
  emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'Count:' }, { value: 0 }, { value: false }, { value: null },
    { description: 'Details' }, { unserializableValue: 'NaN' }, { value: { secret: 'example' } }] });
  emit('Runtime.consoleAPICalled', { type: 'warning', args: [{ value: 'Warning' }] });
  emit('Runtime.consoleAPICalled', { type: 'info', args: [{ value: 'Ignored' }] });
  await vi.advanceTimersByTimeAsync(1);
  emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'Too late' }] });

  expect((await resultPromise).console).toEqual([
    { level: 'error', text: 'Error: password=[REDACTED]', url: 'https://app.test/page?token=REDACTED&lang=es', line: 1 },
    { level: 'error', text: 'Uncaught', line: 6 },
    { level: 'error', text: 'Count: 0 false null Details NaN {"secret":[REDACTED]}' },
    { level: 'warning', text: 'Warning' },
  ]);
  expectCleanup();
});

it('correlates HTTP and loading failures with their requests and debugger targets', async () => {
  const { session, emit } = setUp();
  const resultPromise = readPageDiagnostics(session, { listenMs: 0 });
  const child = { ...root, sessionId: 'child' };
  emit('Network.requestWillBeSent', { requestId: '1', request: { url: pageUrl, method: 'POST' }, type: 'Fetch' });
  emit('Network.requestWillBeSent', { requestId: '1', request: { url: 'https://app.test/asset?secret=hidden', method: 'GET' } }, child);
  emit('Network.responseReceived', { requestId: '1', response: { url: pageUrl, status: 399 } });
  emit('Network.responseReceived', { requestId: '1', response: { url: pageUrl, status: 400 } });
  emit('Network.loadingFailed', { requestId: '1', canceled: true, errorText: 'ERR_ABORTED (Bearer opaque)', type: 'Script' }, child);
  emit('Network.loadingFailed', { requestId: '2', canceled: true });
  emit('Network.loadingFailed', { requestId: '3', errorText: 'ERR_RESET' });

  expect((await resultPromise).failedRequests).toEqual([
    { url: 'https://app.test/page?token=REDACTED&lang=es', method: 'POST', status: 400, resourceType: 'Fetch' },
    { url: 'https://app.test/asset?secret=REDACTED', method: 'GET', errorText: 'ERR_ABORTED ([REDACTED])', resourceType: 'Script' },
    { url: '', errorText: 'ERR_RESET' },
  ]);
});

it('reads historical resources in isolation and orders slow entries by duration', async () => {
  class Resource {
    constructor(readonly name: string, readonly duration: number, readonly bytes?: number, readonly status?: number) {}
    get initiatorType() { return 'fetch'; }
    get transferSize() { return this.bytes; }
    get responseStatus() { return this.status; }
  }
  const { session, getEntriesByType, sendCommand } = setUp({ resources: [
    new Resource('https://app.test/slowest', 2000, 0), new Resource(pageUrl, 1000, 123, 404),
    new Resource('data:text/plain,private', 1500), new Resource('https://app.test/fast-fail', 999, 300, 503),
    new Resource('https://app.test/cached', 100, 0, 304),
  ] });
  expect(await readPageDiagnostics(session, { listenMs: 0 })).toEqual({
    url: 'https://app.test/page?token=REDACTED&lang=es', console: [], truncated: false,
    slowRequests: [
      { url: 'https://app.test/slowest', durationMs: 2000, resourceType: 'fetch', transferSize: 0 },
      { url: 'data:', durationMs: 1500, resourceType: 'fetch', transferSize: null },
      { url: 'https://app.test/page?token=REDACTED&lang=es', durationMs: 1000, resourceType: 'fetch', transferSize: 123 },
    ],
    failedRequests: [
      { url: 'https://app.test/page?token=REDACTED&lang=es', resourceType: 'fetch', status: 404 },
      { url: 'https://app.test/fast-fail', resourceType: 'fetch', status: 503 },
    ],
  });
  expect(getEntriesByType).toHaveBeenCalledExactlyOnceWith('resource');
  expect(sendCommand).toHaveBeenCalledWith(root, 'Page.createIsolatedWorld', { frameId: 'F0', worldName: 'browsen-read' });
});

it('redacts private console text before truncation and strips invisible characters', async () => {
  const { session, emit } = setUp();
  const resultPromise = readPageDiagnostics(session, { listenMs: 0 });
  const cases = [
    ['Contact alice+tag@exa\u200Bmple.test', 'Contact [REDACTED]'],
    ['JWT eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature', 'JWT [REDACTED]'],
    ['Header bearer private-value==', 'Header [REDACTED]'],
    ['token=opaque; secret=`other value`; password="two words"; apikey=123; Authorization: Bearer abc',
      'token=[REDACTED]; secret=[REDACTED]; password=[REDACTED]; apikey=[REDACTED]; Authorization: [REDACTED]'],
    ['IBAN ES76 2077 0024 0031 0257 5766', 'IBAN [REDACTED]'],
    ['Compact IBAN MT84MALT011000012345MTLCAST001S', 'Compact IBAN [REDACTED]'],
    ['Card 4111111111111111; grouped 1234-5678-9012-3456', 'Card [REDACTED]; grouped [REDACTED]'],
    ['DNI 12345678-Z; NIE X1234567L', 'DNI [REDACTED]; NIE [REDACTED]'],
    ['Go to https://name:private@app.test/?token=hidden&lang=es', 'Go to https://app.test/?token=[REDACTED]&lang=es'],
    ['a\0b\u202Ec\u034Fd\nsecond', 'abcd second'],
    ['x'.repeat(280) + ' a@secret.test ' + 'y'.repeat(50), 'x'.repeat(280) + ' [REDACTED] ' + 'y'.repeat(8)],
  ];
  for (const [input] of cases) emit('Log.entryAdded', log('error', input!));
  expect((await resultPromise).console.map(entry => entry.text)).toEqual(cases.map(([, expected]) => expected));
});

it.each([false, true])('deduplicates across sources and enforces the lower limit clamp (overflow=%s)', async overflow => {
  const resource = { name: pageUrl, duration: 100, initiatorType: 'fetch', responseStatus: 404 };
  const { session, emit } = setUp({ resources: [resource, resource, ...(overflow ? [{
    ...resource, name: 'https://app.test/slower', duration: 200, responseStatus: 503,
  }] : [])] });
  const resultPromise = readPageDiagnostics(session, { listenMs: -1, slowMs: 0, limit: 0 });
  emit('Log.entryAdded', log('error', 'One'));
  emit('Runtime.consoleAPICalled', { type: 'error', args: [{ value: 'One' }] });
  if (overflow) emit('Log.entryAdded', log('error', 'Two'));
  emit('Network.responseReceived', { requestId: 'http', type: 'fetch', response: { url: pageUrl, status: 404 } });
  const result = await resultPromise;
  expect(result.console).toEqual([{ level: 'error', text: 'One' }]);
  expect(result.failedRequests).toEqual([{ url: 'https://app.test/page?token=REDACTED&lang=es', status: 404, resourceType: 'fetch' }]);
  expect(result.slowRequests.map(r => r.durationMs)).toEqual([overflow ? 200 : 100]);
  expect(result.truncated).toBe(overflow);
});

it('caps a live window to the remaining deadline', async () => {
  vi.useFakeTimers();
  const { session, emit, expectCleanup } = setUp({ deadline: Date.now() + 40 });
  const resultPromise = readPageDiagnostics(session, { listenMs: 5000 });
  await vi.advanceTimersByTimeAsync(39);
  emit('Log.entryAdded', log('error', 'In time'));
  await vi.advanceTimersByTimeAsync(1);
  emit('Log.entryAdded', log('error', 'Too late'));
  expect((await resultPromise).console).toEqual([{ level: 'error', text: 'In time' }]);
  expectCleanup();
});

it('closes the live window before reading historical resources', async () => {
  vi.useFakeTimers();
  const events: string[] = [];
  const { session, emit, getEntriesByType, expectCleanup } = setUp({ command(method) {
    if (method === 'Runtime.evaluate') {
      events.push(`eval:${getEntriesByType.mock.calls.length}`);
      return new Promise(resolve => setTimeout(resolve, 50));
    }
  } });
  const resultPromise = readPageDiagnostics(session, { listenMs: 10 });
  await vi.advanceTimersByTimeAsync(9);
  emit('Log.entryAdded', log('error', 'In time'));
  expect(getEntriesByType).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  emit('Log.entryAdded', log('error', 'Too late'));
  await vi.advanceTimersByTimeAsync(50);
  expect((await resultPromise).console).toEqual([{ level: 'error', text: 'In time' }]);
  expect(getEntriesByType).toHaveBeenCalledTimes(1);
  expectCleanup();
});

it('extracts and deduplicates historical network failures from replayed Log entries', async () => {
  const failedUrl = 'https://app.test/missing?token=abc123';
  const netErrUrl = 'https://app.test/down?secret=xyz';
  const { session, emit } = setUp({
    resources: [{ name: failedUrl, duration: 20, initiatorType: 'fetch', responseStatus: 404 }],
    command(method, sendEvent) {
      if (method !== 'Log.enable') return;
      sendEvent('Log.entryAdded', { entry: {
        level: 'error', source: 'network', url: failedUrl,
        text: 'Failed to load resource: the server responded with a status of 404 (Not Found)',
      } });
      sendEvent('Log.entryAdded', { entry: {
        level: 'error', source: 'network', url: netErrUrl,
        text: 'Failed to load resource: net::ERR_NAME_NOT_RESOLVED',
      } });
    },
  });
  const resultPromise = readPageDiagnostics(session, { listenMs: 0 });
  emit('Log.entryAdded', { entry: {
    level: 'warning', source: 'network', url: 'https://app.test/warn', text: 'Preload unused',
  } });
  const result = await resultPromise;
  expect(result.failedRequests).toEqual([
    { url: 'https://app.test/missing?token=REDACTED', status: 404, resourceType: 'fetch' },
    { url: 'https://app.test/down?secret=REDACTED', errorText: 'Failed to load resource: net::ERR_NAME_NOT_RESOLVED' },
  ]);
});

it('clamps the live window, slow threshold and list limit at their upper bounds', async () => {
  vi.useFakeTimers();
  const { session, emit } = setUp({ resources: [
    { name: 'https://app.test/below', duration: 59999 }, { name: 'https://app.test/at-limit', duration: 60000 },
  ] });
  const resultPromise = readPageDiagnostics(session, { listenMs: 6000, slowMs: 70000, limit: 110 });
  await vi.advanceTimersByTimeAsync(4999);
  for (let i = 0; i < 101; i++) emit('Log.entryAdded', log('error', `Message ${i}`));
  await vi.advanceTimersByTimeAsync(1);
  const result = await resultPromise;
  expect(result.console).toHaveLength(100);
  expect(result.slowRequests.map(resource => resource.durationMs)).toEqual([60000]);
  expect(result.truncated).toBe(true);
});

it('cleans up if the deadline expires during CDP setup', async () => {
  vi.useFakeTimers();
  const { session, expectCleanup } = setUp({ deadline: Date.now() + 40, command(method) {
    if (method === 'Network.enable') return new Promise(() => {});
  } });
  const outcome = expect(readPageDiagnostics(session)).rejects.toThrow('RUN_DEADLINE');
  await vi.advanceTimersByTimeAsync(40);
  await outcome;
  expectCleanup();
});

it.each([
  { attachedExternally: true, networkTracked: false },
  { attachedExternally: false, networkTracked: true },
])('preserves domains in use with attachedExternally=$attachedExternally and networkTracked=$networkTracked', async flags => {
  const { session, sendCommand } = setUp();
  Object.assign(session, flags);
  await readPageDiagnostics(session, { listenMs: 0 });
  expect(sendCommand.mock.calls.map(([, method]) => method).filter(method => method.endsWith('.disable')))
    .toEqual(['Log.disable', flags.attachedExternally ? 'Network.disable' : 'Runtime.disable']);
});

it.each(['listen', 'enable'])('stops collecting immediately when cancelled during %s', async stage => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let enabled!: () => void;
  const pendingEnable = new Promise<void>(resolve => { enabled = resolve; });
  const { session, sendCommand, expectCleanup } = setUp({ signal: controller.signal, deadline: Date.now() + 1000, command(method) {
    if (stage === 'enable' && method === 'Network.enable') return pendingEnable;
    if (method === 'Log.disable') throw new Error('Already disabled');
  } });
  const setTimer = vi.spyOn(globalThis, 'setTimeout');
  const removeAbort = vi.spyOn(controller.signal, 'removeEventListener');
  const outcome = expect(readPageDiagnostics(session)).rejects.toThrow('CANCELLED');
  await vi.advanceTimersByTimeAsync(0);
  expect(setTimer.mock.calls.map(([, delay]) => delay)).toEqual(stage === 'listen' ? [1000, 350] : [1000]);
  controller.abort();
  await outcome;
  expect(removeAbort).toHaveBeenCalledWith('abort', expect.any(Function));
  expect(vi.getTimerCount()).toBe(0);
  const timersBefore = setTimer.mock.calls.length;
  enabled();
  await vi.advanceTimersByTimeAsync(1000);
  expect(setTimer).toHaveBeenCalledTimes(timersBefore);
  expect(vi.getTimerCount()).toBe(0);
  expect(sendCommand.mock.calls.map(([, method]) => method)).not.toContain('Page.getFrameTree');
  expectCleanup();
});

it('cleans up after isolated evaluation fails and sanitizes the error', async () => {
  const { session, expectCleanup } = setUp({ command(method) {
    if (method === 'Runtime.evaluate') return { exceptionDetails: { text: 'Error: password=private' } };
  } });
  await expect(readPageDiagnostics(session, { listenMs: 0 })).rejects.toThrow('Error: password=[REDACTED]');
  expectCleanup();
});

it('lists data calls already made only when requests is true', async () => {
  const resources = [
    { name: 'https://app.test/api/list?token=private', duration: 12.6, initiatorType: 'fetch', responseStatus: 200, transferSize: 300 },
    { name: 'https://app.test/api/old', duration: 5, initiatorType: 'xmlhttprequest', responseStatus: 0, transferSize: 0 },
    { name: 'https://app.test/app.js', duration: 3, initiatorType: 'script', responseStatus: 200 },
  ];
  const plain = await readPageDiagnostics(setUp({ resources }).session, { listenMs: 0 });
  expect(plain).not.toHaveProperty('requests');
  const result = await readPageDiagnostics(setUp({ resources }).session, { listenMs: 0, requests: true });
  expect(result.requests).toEqual([
    { url: expect.not.stringContaining('private'), durationMs: 13, status: 200, transferSize: 300 },
    { url: 'https://app.test/api/old', durationMs: 5 },
  ]);
});

it('reads the console history Chrome replays, filters it by text and level, and returns only new messages with sinceLastCall', async () => {
  let history: object[] = [];
  const { session } = setUp({ command(method, sendEvent) {
    // Chrome keeps the page's console messages and sends them again when Runtime is enabled.
    if (method === 'Runtime.enable') for (const event of history) sendEvent('Runtime.consoleAPICalled', event);
  } });
  const call = (type: string, value: string, timestamp: number) => ({ type, args: [{ value }], timestamp });
  history = [call('error', 'Pedido 1 falló', 100), call('log', 'cargado token=abc123', 110), call('info', 'pedido listo', 120)];
  const read = (options: object) => readPageDiagnostics(session, { listenMs: 0, ...options }).then(result => result.console);

  await expect(read({})).resolves.toEqual([{ level: 'error', text: 'Pedido 1 falló' }]);
  await expect(read({ allLevels: true, search: 'PEDIDO' })).resolves.toEqual([
    { level: 'error', text: 'Pedido 1 falló' }, { level: 'info', text: 'pedido listo' },
  ]);
  await expect(read({ allLevels: true, search: 'abc123' })).resolves.toEqual([]);
  // Searches leave the mark alone, and the last plain call showed only the error.
  await expect(read({ sinceLastCall: true, allLevels: true })).resolves.toEqual([
    { level: 'log', text: 'cargado token=[REDACTED]' }, { level: 'info', text: 'pedido listo' },
  ]);
  history = [...history, call('error', 'Pedido 2 falló', 130), call('warning', 'lento', 140)];
  await expect(read({ sinceLastCall: true })).resolves.toEqual([
    { level: 'error', text: 'Pedido 2 falló' }, { level: 'warning', text: 'lento' },
  ]);
  history = [...history, call('error', 'A', 150), call('error', 'B', 160)];
  // A cut list continues after the last message shown.
  await expect(read({ sinceLastCall: true, limit: 1 })).resolves.toEqual([{ level: 'error', text: 'A' }]);
  await expect(read({ sinceLastCall: true })).resolves.toEqual([{ level: 'error', text: 'B' }]);
  // A search that matches nothing must not swallow the messages a later sinceLastCall should show.
  history = [...history, call('error', 'C', 170)];
  await expect(read({ sinceLastCall: true, search: 'no-such-text' })).resolves.toEqual([]);
  await expect(read({ sinceLastCall: true })).resolves.toEqual([{ level: 'error', text: 'C' }]);
});
