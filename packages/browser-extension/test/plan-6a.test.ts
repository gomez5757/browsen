import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession, Target } from '../src/mv3/cdp-session.js';
import { withEmulation } from '../src/mv3/emulation.js';
import { startNetworkCapture } from '../src/mv3/page-network.js';

const cpu = 'Emulation.setCPUThrottlingRate', net = 'Network.emulateNetworkConditions';
const network = { latencyMs: 1.5, downBps: 2000, upBps: 0, offline: true };
const spec = { cpuRate: 4, network }, done = async () => 1;
function fixture() {
  const root = { tabId: 7 }, controller = new AbortController();
  const tab: TabSession = { ...root, root, children: new Map(), target: () => root, reqs: new Map(),
    netOn: false, loading: false, check() {}, left: () => Infinity, signal: controller.signal };
  const sendCommand = vi.fn(async (_: Target, _m: string, _p?: Record<string, unknown>) => ({}));
  function event<T extends unknown[]>() {
    let listener: (...args: T) => void;
    return { addListener(fn: typeof listener) { listener = fn; }, removeListener: vi.fn(), emit: (...args: T) => listener(...args) };
  }
  const onDetach = event<[Target]>(), onEvent = event<[Target, string, object]>();
  vi.stubGlobal('chrome', { debugger: { sendCommand, onDetach, onEvent } });
  return { tab, sendCommand, controller, onDetach, emit: onEvent.emit };
}
afterEach(() => vi.unstubAllGlobals());

it.each([1, 2, 4, 6])('accepts rate %d', async cpuRate => {
  const { tab, sendCommand } = fixture();
  await withEmulation(tab, { cpuRate }, done);
  expect(sendCommand.mock.calls).toEqual([[tab.root, cpu, { rate: cpuRate }], [tab.root, cpu, { rate: 1 }]]);
});

it('rejects invalid parameters before CDP', async () => {
  const { tab, sendCommand } = fixture();
  for (const cpuRate of [3, 0, -1, NaN, 8, Infinity, 1.5, '2'])
    await expect(withEmulation(tab, { cpuRate }, done)).rejects.toThrow('INVALID_EMULATION');
  for (const key of ['downBps', 'upBps', 'latencyMs', 'offline'])
    for (const v of [-1, Infinity, NaN, '0', null])
      await expect(withEmulation(tab, { network: { ...network, [key]: v } }, done)).rejects.toThrow('INVALID_EMULATION');
  expect(sendCommand).not.toHaveBeenCalled();
});

it.each([cpu, net])('negotiates %s', async method => {
  const { tab, sendCommand } = fixture();
  sendCommand.mockImplementation(async (_, m) => { if (m === method) throw Error('-32601'); return {}; });
  await expect(withEmulation(tab, spec, done)).rejects.toThrow('UNSUPPORTED_CAPABILITY');
  if (method === net) expect(sendCommand).toHaveBeenLastCalledWith(tab.root, cpu, { rate: 1 });
});

it.each(['abort', 'detach', 'error'])('restores children and root in reverse on %s', async mode => {
  const { tab, sendCommand, controller, onDetach } = fixture();
  tab.children.set('frame', { targetId: 'frame', url: '', sessionId: 'child' });
  await expect(withEmulation(tab, spec, async () => {
    await expect(withEmulation({ ...tab }, spec, done)).rejects.toThrow('EMULATION_BUSY');
    if (mode === 'error') throw Error('step');
    if (mode === 'abort') controller.abort();
    else onDetach.emit(tab.root);
    return new Promise(() => {});
  })).rejects.toThrow(mode === 'error' ? 'step' : 'CANCELLED');
  expect(sendCommand).toHaveBeenCalledWith(tab.root, net, { latency: 1.5, downloadThroughput: 2000, uploadThroughput: 0, offline: true });
  const clean = { latency: 0, downloadThroughput: -1, uploadThroughput: -1, offline: false };
  expect(sendCommand.mock.calls.slice(-4)).toEqual([{ ...tab.root, sessionId: 'child' }, tab.root].flatMap(t =>
    [[t, net, clean], [t, cpu, { rate: 1 }]]));
  expect(onDetach.removeListener).toHaveBeenCalled();
});

it('requires confirmed reset after reconnect', async () => {
  const { tab, sendCommand } = fixture();
  sendCommand.mockImplementation(async (_, m, p) => { if (m === net && !p?.offline) throw Error('gone'); return {}; });
  await expect(withEmulation(tab, spec, done)).rejects.toThrow('EMULATION_QUARANTINED');
  expect(sendCommand).toHaveBeenLastCalledWith(tab.root, cpu, { rate: 1 });
  await expect(withEmulation(tab, { reset: true }, done)).rejects.toThrow('EMULATION_QUARANTINED');
  await expect(withEmulation(tab, undefined, done)).rejects.toThrow('EMULATION_QUARANTINED');
  sendCommand.mockResolvedValue({});
  await expect(withEmulation({ ...tab }, { reset: true }, done)).resolves.toBe(1);
});

it('does not lock the tab over a frame that left, and emulates it again when it comes back', async () => {
  const { tab, emit, sendCommand } = fixture();
  const child = { targetId: 'frame', url: '', sessionId: 'old' };
  await expect(withEmulation(tab, { cpuRate: 2 }, async () => {
    tab.children.set('frame', child);
    emit(tab.root, 'Target.attachedToTarget', { targetInfo: { targetId: 'frame', type: 'iframe' } });
    await Promise.resolve();
    tab.children.clear();
  })).resolves.toBeUndefined();
  expect(sendCommand).toHaveBeenCalledWith({ tabId: 7, sessionId: 'old' }, cpu, { rate: 2 });
  tab.children.set('frame', { ...child, sessionId: 'new' });
  await withEmulation(tab, { cpuRate: 2 }, done);
  expect(sendCommand).toHaveBeenCalledWith({ tabId: 7, sessionId: 'new' }, cpu, { rate: 2 });
  expect(sendCommand).toHaveBeenCalledWith({ tabId: 7, sessionId: 'new' }, cpu, { rate: 1 });
});

it('isolates same-ID hops, uses monotonic offsets and drops private data before body capture', async () => {
  const { tab, emit, sendCommand } = fixture();
  const cap = await startNetworkCapture(tab, { diagnostic: true });
  const child = { ...tab.root, sessionId: 'secret-child' };
  const req = { requestId: 'secret-id', request: { url: 'https://site.test/secret?token=secret', method: 'GET' }, timestamp: 100, wallTime: 12345 };
  const response = { status: 301, protocol: 'h2', headers: { Cookie: 'secret' }, timing: { requestTime: 100.002,
    dnsStart: 0, dnsEnd: 2, connectStart: 2, connectEnd: 12, sslStart: 4, sslEnd: 10,
    sendStart: 12, sendEnd: 13, receiveHeadersStart: 20, receiveHeadersEnd: 22 } };
  const start = 'Network.requestWillBeSent';
  for (const target of [tab.root, child]) emit(target, start, req);
  emit(tab.root, start, { ...req, timestamp: 100.03, redirectResponse: response });
  emit(tab.root, 'Network.responseReceived', { requestId: req.requestId, response: {
    status: 200, connectionReused: true, fromDiskCache: true, fromServiceWorker: false, protocol: 'http/1.1' } });
  emit(tab.root, 'Network.loadingFinished', { requestId: req.requestId, timestamp: 100.05 });
  emit(child, 'Network.loadingFailed', { requestId: req.requestId, errorText: 'secret' });
  emit(child, start, { ...req, requestId: 'unfinished' });
  const result = await cap.stop();
  expect(result.unfinished).toBe(1);
  expect(result.log).toMatchObject([
    { targetSessionId: 0, requestId: 0, hop: 0, redirect: true, protocol: 'h2', queueMs: 2, dnsMs: 2, connectMs: 10,
      tlsMs: 6, sendMs: 1, ttfbMs: 7, downloadMs: 6, totalMs: 30 },
    { targetSessionId: 1, failed: true, totalMs: null },
    { targetSessionId: 0, requestId: 0, hop: 1, connectionReused: true, fromDiskCache: true, fromServiceWorker: false,
      protocol: 'http/1.1', downloadMs: null, ttfbMs: null, totalMs: 20 },
    { incomplete: true, dnsMs: null },
  ]);
  expect(JSON.stringify(result)).not.toContain('secret');
  expect(sendCommand.mock.calls.map(c => c[1])).toEqual(['Network.enable']);
});
