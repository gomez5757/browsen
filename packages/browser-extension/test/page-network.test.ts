import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { MAX_CAPTURED, redactJson, shapeBody, startNetworkCapture, startRateLimitCapture } from '../src/mv3/page-network.js';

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

it('observes only same-origin numeric limits for batches without reading bodies or retaining headers', async () => {
  const { session, emit, sendCommand, listeners } = setUp();
  const capture = await startRateLimitCapture(session, 'https://app.test');
  emit('Network.responseReceived', { response: { url: 'https://other.test/data', status: 429, headers: { 'Retry-After': '60' } } });
  expect(capture.current()).toBeUndefined();
  emit('Network.responseReceived', { response: { url: 'https://app.test/data', status: 200, headers: {
    'X-Rate-Limit-Remaining': '0', 'X-Rate-Limit-Reset': '2000000000', 'Retry-After': '60',
    'Set-Cookie': 'secret', Authorization: 'secret', 'x-rate-limit-other': 'secret',
  } } });
  expect(capture.current()).toEqual({ status: 200, remaining: 0, reset: 2_000_000_000, retryAfter: 60 });
  emit('Network.responseReceived', { response: { url: 'https://app.test/data', status: 429, headers: { 'Retry-After': 'not numeric' } } });
  expect(capture.current()).toEqual({ status: 429 });
  capture.stop();
  expect(listeners.size).toBe(0);
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Network.getResponseBody')).toBe(false);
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

it('matches fully redacted JSON at every truncation boundary, including escaped and nested secrets', () => {
  const samples = [
    { public: 'catalog item', apiToken: 'opaque', items: [{ user: 'ana@example.es', id: 1 }] },
    { title: 'quoted "catalog" \\ item', password: { nested: ['opaque', { value: 'opaque' }] },
      values: ['eyJabc.def.ghi', '12345678-Z', '12.345.678-Z', '4111 1111 1111 1111', 'ES76 2077 0024 0031 0257 5766'] },
    { values: ['sk-proj-Abc123def456ghi789', 'ghp_1234567890abcdef1234567890abcdef1234',
      'bEaReR opaque', 'https://u:p@app.test/?state=opaque', 'tok\u034Fen=opaque'], tail: 'public' },
  ];
  for (const sample of samples) {
    const raw = JSON.stringify(sample), clean = redactJson(sample), text = JSON.stringify(clean);
    for (let budget = 1; budget <= raw.length + 1; budget++) {
      expect(shapeBody(raw, budget), `${raw} at ${budget}`).toEqual(text.length <= budget
        ? { body: clean } : { body: text.slice(0, budget), truncated: true });
    }
  }
});

it('decodes escaped key names and string contents before truncating compact JSON', () => {
  const raw = '{"pass\\u0077ord":[{"nested":"opaque"}],"public":"ana\\u0040example.es","tail":"catalog item"}';
  const clean = redactJson(JSON.parse(raw)), text = JSON.stringify(clean);
  for (const budget of [20, 35, 50, 70, 1000]) {
    expect(shapeBody(raw, budget)).toEqual(text.length <= budget
      ? { body: clean } : { body: text.slice(0, budget), truncated: true });
  }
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

it('streams more than 20 JSON bodies with rate headers and excludes other sites', async () => {
  const body = JSON.stringify({ text: 'x'.repeat(9000) });
  const { session, emit, request, sendCommand } = setUp(Object.fromEntries(
    Array.from({ length: 25 }, (_, i) => [String(i), { body }]),
  ));
  const stream = vi.fn();
  const capture = await startNetworkCapture(session, { stream, allowUrl: url => url.startsWith('https://app.test/') });
  for (let i = 0; i < 25; i++) request(String(i), 'https://app.test/api');
  request('evil', 'https://app.test.evil.test/api');
  emit('Network.requestWillBeSent', { requestId: 'rate', type: 'XHR', request: { url: 'https://app.test/api', method: 'GET' } });
  emit('Network.responseReceived', { requestId: 'rate', response: { status: 429, headers: {
    'Retry-After': '60', 'X-Rate-Limit-Remaining': '0', 'X-Rate-Limit-Reset': '1797072000', 'Set-Cookie': 'fake',
  } } });
  expect(await capture.stop()).toEqual({ calls: [] });
  expect(stream).toHaveBeenCalledTimes(26);
  expect(stream).toHaveBeenCalledWith({ url: 'https://app.test/api', status: 429,
    retryAfter: 60, remaining: 0, reset: 1797072000 });
  expect(stream).toHaveBeenCalledWith({ url: 'https://app.test/api', status: 200, body });
  expect(sendCommand).not.toHaveBeenCalledWith(root, 'Network.getResponseBody', { requestId: 'evil' });
});

it('lets already-started requests finish after stop is called', async () => {
  vi.useFakeTimers();
  try {
    const { session, emit } = setUp({ slow: { body: '{"ready":true}' } });
    const capture = await startNetworkCapture(session);
    emit('Network.requestWillBeSent', { requestId: 'slow', type: 'Fetch', request: { url: 'https://app.test/api', method: 'GET' } });
    const result = capture.stop();
    setTimeout(() => {
      emit('Network.responseReceived', { requestId: 'slow', response: { status: 200, mimeType: 'application/json' } });
      emit('Network.loadingFinished', { requestId: 'slow' });
    }, 2900);
    await vi.advanceTimersByTimeAsync(3000);
    expect(await result).toEqual({ calls: [{ url: 'https://app.test/api', method: 'GET', status: 200, body: { ready: true } }] });
  } finally { vi.useRealTimers(); }
});

it('bounds the number of simultaneous collect body reads', async () => {
  const { session, request, sendCommand } = setUp();
  const capture = await startNetworkCapture(session, { stream: vi.fn(), allowUrl: () => true });
  for (let i = 0; i < 100; i++) request(String(i), 'https://app.test/data');
  const reads = sendCommand.mock.calls.filter(([, method]) => method === 'Network.getResponseBody');
  await capture.stop();
  expect(reads.length).toBeLessThan(100);
});

it('keeps every request of a full capture with response headers and bodies, but never cookies or request headers', async () => {
  const { session, emit, sendCommand } = setUp({
    a: { body: '{"token":"abc"}' }, img: { body: 'AAAA', base64Encoded: true }, css: { body: 'body{}' },
  });
  const capture = await startNetworkCapture(session, { full: true });
  const load = (id: string, url: string, type: string, mime: string, extra: object = {}) => {
    emit('Network.requestWillBeSent', { requestId: id, type, wallTime: 1000, timestamp: 5,
      request: { url, method: 'GET', headers: { Authorization: 'Bearer secret' } } });
    emit('Network.responseReceived', { requestId: id, response: { status: 200, mimeType: mime,
      headers: { 'Content-Type': mime, 'Set-Cookie': 'sid=1', 'X-Trace': 'z' } } });
    emit('Network.loadingFinished', { requestId: id, timestamp: 5.25, encodedDataLength: 321, ...extra });
  };
  load('a', 'https://app.test/api?token=t1', 'Fetch', 'application/json');
  load('img', 'https://app.test/logo.png', 'Image', 'image/png');
  load('css', 'https://app.test/site.css', 'Stylesheet', 'text/css');
  const result = await capture.stop();
  expect(result.calls).toEqual([]);
  expect(result.log).toEqual([
    { method: 'GET', url: expect.not.stringContaining('t1'), type: 'Fetch', status: 200, mime: 'application/json', startedAt: 1_000_000,
      durationMs: 250, bytes: 321, headers: { 'Content-Type': 'application/json', 'X-Trace': 'z' }, body: '{"token":"abc"}' },
    { method: 'GET', url: 'https://app.test/logo.png', type: 'Image', status: 200, mime: 'image/png', startedAt: 1_000_000,
      durationMs: 250, bytes: 321, headers: { 'Content-Type': 'image/png', 'X-Trace': 'z' }, base64: true },
    { method: 'GET', url: 'https://app.test/site.css', type: 'Stylesheet', status: 200, mime: 'text/css', startedAt: 1_000_000,
      durationMs: 250, bytes: 321, headers: { 'Content-Type': 'text/css', 'X-Trace': 'z' }, body: 'body{}' },
  ]);
  expect(JSON.stringify(result)).not.toMatch(/Bearer|sid=1/);
  expect(sendCommand).toHaveBeenCalledWith(root, 'Network.getResponseBody', { requestId: 'img' });
});
