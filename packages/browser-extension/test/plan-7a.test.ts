import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { withCssCoverage } from '../src/mv3/coverage.js';
import { readPerformance } from '../src/mv3/page-performance.js';

afterEach(() => vi.unstubAllGlobals());

function setup(reply: (method: string) => unknown) {
  const calls: string[] = [], controller = new AbortController();
  const onDetach = { addListener: vi.fn(), removeListener: vi.fn() };
  const onEvent = { addListener: vi.fn(), removeListener: vi.fn() };
  vi.stubGlobal('chrome', { debugger: { onDetach, onEvent,
    async sendCommand(_: unknown, method: string) {
      calls.push(method);
      return reply(method);
    },
  } });
  const session = { tabId: 7, root: { tabId: 7 }, signal: controller.signal,
    left: () => Infinity, check() { if (controller.signal.aborted) throw Error('CANCELLED'); },
  } as TabSession;
  return { calls, controller, session, onDetach, onEvent };
}

const heap = 'Performance.getMetrics', stop = 'CSS.stopRuleUsageTracking';
const both = { heap: true, cssCoverage: true, listenMs: 0 };

it.each([50, 150])('keeps only numbers from two samples ending at %i bytes', async usedSize => {
  const samples = [100, usedSize];
  const { calls, session } = setup(method => method === heap ? { metrics: [
    { name: 'JSHeapUsedSize', value: samples.shift() }, { name: 'JSHeapTotalSize', value: 200 }, { name: 'Secret', value: 'secret' },
  ] } : {});
  expect(await readPerformance(session, { heap: true, listenMs: 0 })).toEqual({
    heap: { before: { usedSize: 100, totalSize: 200 }, after: { usedSize, totalSize: 200 }, deltaBytes: usedSize - 100 },
  });
  // Runtime.getHeapUsage is refused to extensions, so it must not come back.
  expect(calls).toEqual(['Performance.enable', heap, 'Performance.disable', 'Performance.enable', heap, 'Performance.disable']);
});

it.each(['detach', 'cancel', 'unsupported', 'error'])('stops CSS and removes listeners on %s', async mode => {
  const { session, calls, onDetach, onEvent, controller } = setup(method => {
    if (method !== heap) return;
    if (mode === 'unsupported') throw Error('Method not found');
    if (mode === 'error') throw Error('failed');
    if (mode === 'cancel') controller.abort();
    else onDetach.addListener.mock.calls[0]![0]({ tabId: 7 });
    return new Promise(() => {});
  });
  await expect(readPerformance(session, both)).rejects.toThrow(
    mode === 'detach' ? 'TARGET_LOST' : mode === 'cancel' ? 'CANCELLED' : mode === 'unsupported' ? 'UNSUPPORTED_CAPABILITY' : 'failed');
  expect(calls.slice(-3)).toEqual([stop, 'CSS.disable', 'DOM.disable']);
  for (const event of [onDetach, onEvent]) expect(event.removeListener).toHaveBeenCalledWith(event.addListener.mock.calls[0]![0]);
});

it('preserves the original work error and cleans up tracking', async () => {
  const { session, calls, onEvent } = setup(() => ({}));
  const error = Error('Operation not supported');
  await expect(withCssCoverage(session, async () => { throw error; })).rejects.toBe(error);
  expect(calls.slice(-3)).toEqual([stop, 'CSS.disable', 'DOM.disable']);
  expect(onEvent.removeListener).toHaveBeenCalledWith(onEvent.addListener.mock.calls[0]![0]);
});

it.each([1, 1000])('projects only sheet lengths and rule offsets before serialization for %i sheets', async count => {
  const range = { styleSheetId: 's0', startOffset: 1, endOffset: 2, used: true };
  const { session, onEvent, calls } = setup(method => {
    if (method === 'CSS.enable') {
      for (let i = 0; i < count; i++) onEvent.addListener.mock.calls[0]![0]({ tabId: 7 }, 'CSS.styleSheetAdded',
        { header: { styleSheetId: 's' + i, length: 10, sourceURL: 'https://secret/?token=secret' } });
    }
    if (method === stop) return { ruleUsage: Array(count).fill({ ...range, cssText: 'secret', toJSON() { throw Error('raw'); } }) };
  });
  const { cssCoverage } = await readPerformance(session, { cssCoverage: true, listenMs: 0 });
  expect(cssCoverage!.sheets).toEqual(Array.from({ length: Math.min(count, 64) }, (_, i) => ({ styleSheetId: 's' + i, length: 10 })));
  expect(cssCoverage!.ranges).toEqual(Array(Math.min(count, 512)).fill(range));
  expect(cssCoverage!.truncated).toBe(count > 512);
  expect(JSON.stringify(cssCoverage)).not.toContain('secret');
  expect(calls).toEqual(['DOM.enable', 'CSS.enable', 'CSS.startRuleUsageTracking', stop, 'CSS.disable', 'DOM.disable']);
});
