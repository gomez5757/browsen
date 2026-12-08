import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { readPageTimings } from '../src/mv3/page-timings.js';

afterEach(() => vi.unstubAllGlobals());

const resource = (name: string, transferSize: number, responseStart: number) =>
  ({ name, initiatorType: 'script', startTime: 10, duration: 50, requestStart: 20, responseStart, responseEnd: responseStart ? 60 : 0, transferSize });

function setUp(evaluate: (expression: string, contextId: number) => unknown, childUrl = 'https://other.test/') {
  const evaluated: string[] = [];
  const sendCommand = vi.fn(async (target: { sessionId?: string }, method: string, params: Record<string, unknown> = {}) => {
    if (method === 'Page.getFrameTree') {
      // The cross-site frame X appears in both trees but must be read through its own target.
      const child = { frame: { id: 'X', url: childUrl } };
      return { frameTree: target.sessionId ? child : {
        frame: { id: 'F0', url: 'https://app.test/page' }, childFrames: [child],
      } };
    }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: params.frameId === 'X' ? 2 : 1 };
    evaluated.push(`${target.sessionId ?? 'root'}:${params.contextId}`);
    return evaluate(String(params.expression), Number(params.contextId));
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand } });
  const root = { tabId: 7 };
  const session: TabSession = {
    tabId: 7, root, children: new Map([['X', { targetId: 'X', sessionId: 'S1', url: childUrl }]]),
    target: key => (key ? { tabId: 7, sessionId: 'S1' } : root),
    check: () => {}, remaining: () => Infinity, inflight: new Map(), networkTracked: false, loading: false,
  };
  return { session, evaluated };
}

it('reports unknown sizes as null, unfinished loads as null and reads each frame once', async () => {
  const resources = [
    resource('https://user:pass@app.test/assets;jsessionid=secret/a.js?token=1#preview', 2048, 30),
    resource('https://cdn.other.test/b.js', 0, 0),
    resource('https://app.test/cached.js', 0, 25),
  ];
  const globals = {
    URL, location: new URL('https://app.test/page'), document: { readyState: 'interactive' },
    performance: {
      now: () => 1234,
      getEntriesByType: (type: string) => type === 'navigation'
        ? [{ type: 'navigate', duration: 900, domainLookupStart: 1, domainLookupEnd: 3, connectStart: 3, connectEnd: 8,
          requestStart: 10, responseStart: 40, responseEnd: 70, domContentLoadedEventEnd: 0, loadEventEnd: 0, transferSize: 4096 }]
        : resources,
    },
  };
  const { session, evaluated } = setUp(expression => ({ result: { value: runInNewContext(expression, globals) } }));

  const { frames } = await readPageTimings(session, 5);
  expect(evaluated).toEqual(['root:1', 'S1:2']);
  expect(frames[0]).toMatchObject({
    url: 'https://app.test/page', complete: false,
    navigation: { durationMs: null, waitMs: 30, downloadMs: 30, domReadyMs: null, loadMs: null, kb: 4 },
    resources: 3, resourcesTotalKb: 2, resourcesUnknownSize: 1,
  });
  expect((frames[0] as { slowest: { url: string; kb: number | null }[] }).slowest.map(r => [r.url, r.kb])).toEqual([
    ['https://app.test/assets/a.js', 2], ['https://cdn.other.test/b.js', null], ['https://app.test/cached.js', 0],
  ]);
});

it.each([249, 250, 251])('reports the resource buffer status with %i entries and no navigation entry', async count => {
  const resources = Array.from({ length: count }, (_, index) => resource(`https://app.test/${index}.js`, 1024, 30));
  const globals = {
    URL, location: new URL('https://app.test/page'), document: { readyState: 'complete' },
    performance: {
      now: () => 100,
      getEntriesByType: (type: string) => type === 'resource' ? resources : [],
    },
  };
  const { session } = setUp(expression => ({ result: { value: runInNewContext(expression, globals) } }));
  const { frames: [frame] } = await readPageTimings(session, 3);

  expect(frame).toMatchObject({ navigation: null, resources: count, resourcesTotalKb: count });
  expect((frame as { slowest: unknown[] }).slowest).toHaveLength(3);
  if (count >= 250) expect(frame).toHaveProperty('resourcesBufferFull', true);
  else expect(frame).not.toHaveProperty('resourcesBufferFull');
});

it('returns empty timings when getEntriesByType is missing and a clean URL for a failed child frame', async () => {
  const globals = {
    URL, location: new URL('https://user:pass@app.test/page;jsessionid=secret?private=1#preview'),
    document: { readyState: 'complete' }, performance: { now: () => 100 },
  };
  const { session } = setUp((expression, contextId) => contextId === 2
    ? { exceptionDetails: { text: 'Child frame became unavailable' } }
    : { result: { value: runInNewContext(expression, globals) } },
  'https://user:pass@other.test/frame;jsessionid=secret?private=1#preview');

  const { frames } = await readPageTimings(session);
  expect(frames).toEqual([
    {
      url: 'https://app.test/page', ageMs: 100, complete: true, navigation: null,
      resources: 0, resourcesTotalKb: 0, resourcesUnknownSize: 0, slowest: [],
    },
    { url: 'https://other.test/frame', error: 'Child frame became unavailable' },
  ]);
});
