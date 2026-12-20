import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { withEmulation } from '../src/mv3/emulation.js';

function setUp() {
  const root = { tabId: 3 };
  const sendCommand = vi.fn(async (_target: unknown, method: string, _params?: unknown) =>
    method === 'Runtime.evaluate' ? { result: { value: [1280, 720] } } : {});
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent: { addListener: vi.fn(), removeListener: vi.fn() } } });
  const session: TabSession = {
    tabId: 3, root, children: new Map(), target: () => root, inflight: new Map(), networkTracked: false, loading: false,
    check() {}, remaining: () => Infinity,
  };
  const methods = () => sendCommand.mock.calls.map(([, method, params]) => [method, params]);
  return { session, methods };
}

afterEach(() => vi.unstubAllGlobals());

it('emulates a phone, dark mode, reduced motion, slow network and a position, and undoes all of it even when the work fails', async () => {
  const { session, methods } = setUp();
  await expect(withEmulation(session, { mobile: true, colorScheme: 'dark', reducedMotion: true, network: 'slow3g',
    geolocation: { latitude: 40.4, longitude: -3.7 } }, async () => { throw new Error('STEP_FAILED'); })).rejects.toThrow('STEP_FAILED');
  const calls = methods().filter(([method]) => method !== 'Runtime.evaluate' && method !== 'Network.enable');
  expect(calls).toEqual([
    ['Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }],
    ['Emulation.setTouchEmulationEnabled', { enabled: true }],
    ['Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }, { name: 'prefers-reduced-motion', value: 'reduce' }] }],
    ['Network.emulateNetworkConditions', { offline: false, latency: 400, downloadThroughput: 50_000, uploadThroughput: 50_000 }],
    ['Emulation.setGeolocationOverride', { latitude: 40.4, longitude: -3.7, accuracy: 50 }],
    ['Emulation.clearDeviceMetricsOverride', undefined],
    ['Emulation.setTouchEmulationEnabled', { enabled: false }],
    ['Emulation.setEmulatedMedia', { features: [] }],
    ['Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }],
    ['Emulation.clearGeolocationOverride', undefined],
  ]);
});

it('keeps the current size for a missing side, runs without emulation when none is asked and refuses bad values before changing anything', async () => {
  const { session, methods } = setUp();
  await expect(withEmulation(session, { width: 800 }, async () => 'done')).resolves.toBe('done');
  expect(methods()).toContainEqual(['Emulation.setDeviceMetricsOverride', { width: 800, height: 720, deviceScaleFactor: 0, mobile: false }]);
  const before = methods().length;
  await expect(withEmulation(session, undefined, async () => 1)).resolves.toBe(1);
  for (const spec of [{ width: 50 }, { colorScheme: 'blue' }, { network: '5g' }, { geolocation: { latitude: 100, longitude: 0 } }]) {
    await expect(withEmulation(session, spec, async () => 1)).rejects.toThrow('INVALID_EMULATION');
  }
  expect(methods()).toHaveLength(before);
});
