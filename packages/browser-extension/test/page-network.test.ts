import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { MAX_CAPTURED, redactJson, shapeBody, startNetworkCapture } from '../src/mv3/page-network.js';

const root = { tabId: 7 };
type Listener = (source: TabSession['root'], method: string, params: object) => void;

function setUp(bodies: Record<string, { body: string; base64Encoded?: boolean }> = {}) {
  const listeners = new Set<Listener>();
  const emit = (method: string, params: object, source: TabSession['root'] = root) => {
    for (const listener of listeners) listener(source, method, params);
  };
  const sendCommand = vi.fn(async (_target: TabSession['root'], method: string, params?: Record<string, unknown>) => {
    if (method === 'Network.getResponseBody') {
      const found = bodies[String(params?.requestId)];
      if (!found) throw new Error('No resource with given identifier found');
      return { base64Encoded: false, ...found };
    }
    return {};
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent: {
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener),
  } } });
  const session: TabSession = {
    tabId: root.tabId, root, children: new Map(), target: () => root, inflight: new Map(), networkTracked: false, loading: false,
    check() {}, remaining: () => Infinity,
  };
  const request = (id: string, url: string, type = 'Fetch', method = 'GET', source: TabSession['root'] = root) => {
    emit('Network.requestWillBeSent', { requestId: id, type, request: { url, method } }, source);
    emit('Network.responseReceived', { requestId: id, response: { status: 200, mimeType: 'application/json' } }, source);
    emit('Network.loadingFinished', { requestId: id }, source);
  };
  return { session, emit, request, sendCommand, listeners };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('redacts secret keys and sensitive values inside JSON', () => {
  expect(redactJson({ apiToken: 'x', items: [{ email: 'ana@example.com', n: 1 }], password: 'p' }))
    .toEqual({ apiToken: '[REDACTED]', items: [{ email: '[REDACTED]', n: 1 }], password: '[REDACTED]' });
});

it('keeps JSON parsed when it fits and cuts it as text when it does not', () => {
  expect(shapeBody('{"a":[1,2]}', 100)).toEqual({ body: { a: [1, 2] } });
  expect(shapeBody('{"a":"0123456789"}', 8)).toEqual({ body: '{"a":"01', truncated: true });
  expect(shapeBody('hola   mundo', 100)).toEqual({ body: 'hola mundo' });
  expect(shapeBody('x', 0)).toEqual({ truncated: true });
});

it('captures fetch and XHR calls with redacted bodies, in every frame, and ignores other resources', async () => {
  const { session, request, emit, sendCommand, listeners } = setUp({
    r1: { body: '{"items":[{"email":"ana@example.com"}]}' },
    r3: { body: 'ok' },
  });
  const capture = await startNetworkCapture(session);
  expect(sendCommand).toHaveBeenCalledWith(root, 'Network.enable', undefined);
  request('r1', 'https://app.test/api/list?token=secret', 'XHR', 'POST');
  request('r2', 'https://app.test/logo.png', 'Image');
  const frame = { tabId: 7, sessionId: 'S1' };
  emit('Network.requestWillBeSent', { requestId: 'r3', type: 'Fetch', request: { url: 'https://other.test/ping', method: 'GET' } }, frame);
  emit('Network.responseReceived', { requestId: 'r3', response: { status: 204, mimeType: 'text/plain' } }, frame);
  emit('Network.loadingFinished', { requestId: 'r3' }, frame);
  emit('Network.requestWillBeSent', { requestId: 'r4', type: 'Fetch', request: { url: 'https://app.test/slow', method: 'GET' } });
  const result = await capture.stop();
  expect(listeners.size).toBe(0);
  expect(result).toEqual({
    calls: [
      { method: 'POST', url: expect.not.stringContaining('secret'), status: 200, body: { items: [{ email: '[REDACTED]' }] } },
      { method: 'GET', url: 'https://other.test/ping', status: 204, mime: 'text/plain', body: 'ok' },
    ],
    unfinished: 1,
  });
  expect(sendCommand).toHaveBeenCalledWith(frame, 'Network.getResponseBody', { requestId: 'r3' });
});

it('filters by URL, caps the number of calls and shares the size budget', async () => {
  const bodies = Object.fromEntries(Array.from({ length: MAX_CAPTURED + 2 }, (_, i) => [`r${i}`, { body: `"${'x'.repeat(400)}"` }]));
  const { session, request } = setUp(bodies);
  const capture = await startNetworkCapture(session, { urlContains: 'API', maxChars: 1000 });
  request('skip', 'https://app.test/other');
  for (let i = 0; i < MAX_CAPTURED + 2; i++) request(`r${i}`, `https://app.test/api/${i}`);
  const result = await capture.stop();
  expect(result.calls).toHaveLength(MAX_CAPTURED);
  expect(result.dropped).toBe(2);
  expect(result.calls.every(call => !call.url.endsWith('/other'))).toBe(true);
  expect(result.calls.filter(call => call.body !== undefined).map(call => String(call.body).length)).toEqual([402, 402, 196]);
  expect(result.calls[3]).toMatchObject({ truncated: true });
});

it('skips binary bodies and reports failed loads', async () => {
  const { session, emit, request } = setUp({ bin: { body: 'AAAA', base64Encoded: true } });
  const capture = await startNetworkCapture(session);
  request('bin', 'https://app.test/file');
  emit('Network.requestWillBeSent', { requestId: 'f', type: 'XHR', request: { url: 'https://app.test/fail', method: 'GET' } });
  emit('Network.loadingFailed', { requestId: 'f', errorText: 'net::ERR_FAILED' });
  expect((await capture.stop()).calls).toEqual([
    { method: 'GET', url: 'https://app.test/file', status: 200, mime: 'application/json' },
    { method: 'GET', url: 'https://app.test/fail', error: 'net::ERR_FAILED' },
  ]);
});
