import { isolatedWorld, listTabFrames, send, type TabSession } from './cdp-session.js';

// Shared by the isolated-world expression and the fallback for a frame that could not be read.
function clean(raw: string, base?: string): string {
  try {
    const url = new URL(raw, base);
    if (url.origin === 'null') return url.protocol;
    if (url.protocol === 'blob:') return 'blob:' + url.origin;
    return url.origin + url.pathname.replace(/;[^/]*/g, '');
  } catch { return ''; }
}

// Runs in an isolated world: reads the page's performance timeline without touching page scripts.
// URLs lose query, hash and ;jsessionid-style parameters so session tokens never leave the page.
function readTimings(cleanUrl: typeof clean, limit: number) {
  const ms = Math.round;
  // 0 means "not happened yet" (still loading), not "took no time".
  const done = (end: number, start = 0) => end > 0 ? ms(end - start) : null;
  // Other sites hide sizes unless they send Timing-Allow-Origin: then the size is unknown, not 0.
  // A cache hit has no transfer but does have a response time.
  const kb = (r: PerformanceResourceTiming) => r.transferSize > 0 ? ms(r.transferSize / 1024) : r.responseStart > 0 ? 0 : null;
  const nav = performance.getEntriesByType?.('navigation')?.[0] as PerformanceNavigationTiming | undefined;
  const resources = (performance.getEntriesByType?.('resource') ?? []) as PerformanceResourceTiming[];
  const slow = [...resources].sort((a, b) => b.duration - a.duration).slice(0, limit).map(r => ({
    url: cleanUrl(r.name, location.href), type: r.initiatorType, startMs: ms(r.startTime), durationMs: ms(r.duration),
    waitMs: r.responseStart > 0 ? ms(r.responseStart - r.requestStart) : null,
    downloadMs: r.responseEnd > 0 && r.responseStart > 0 ? ms(r.responseEnd - r.responseStart) : null,
    kb: kb(r),
  }));
  return {
    url: cleanUrl(location.href),
    ageMs: ms(performance.now()),
    complete: document.readyState === 'complete',
    navigation: nav ? {
      type: nav.type, durationMs: done(nav.loadEventEnd ? nav.duration : 0),
      dnsMs: ms(nav.domainLookupEnd - nav.domainLookupStart), connectMs: ms(nav.connectEnd - nav.connectStart),
      waitMs: done(nav.responseStart, nav.requestStart), downloadMs: done(nav.responseEnd, nav.responseStart),
      domReadyMs: done(nav.domContentLoadedEventEnd), loadMs: done(nav.loadEventEnd), kb: kb(nav),
    } : null,
    resources: resources.length,
    // The browser keeps 250 entries by default; past that, later resources are missing.
    ...(resources.length >= 250 ? { resourcesBufferFull: true } : {}),
    resourcesTotalKb: Math.round(resources.reduce((sum, r) => sum + (r.transferSize || 0), 0) / 1024),
    resourcesUnknownSize: resources.filter(r => kb(r) === null).length,
    slowest: slow,
  };
}

const TIMINGS_EXPR = `(${readTimings.toString()})(${clean.toString()},`;

async function frameTimings(target: chrome.debugger.DebuggerSession, frameId: string, limit: number): Promise<unknown> {
  const contextId = await isolatedWorld(target, frameId, 'browsen-timings');
  const response = await send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string } }>(target, 'Runtime.evaluate', {
    expression: `${TIMINGS_EXPR}${limit})`, contextId, returnByValue: true,
  });
  if (response?.exceptionDetails) throw new Error(response.exceptionDetails.text ?? 'EVALUATE_FAILED');
  return response?.result?.value;
}

/** Load timings of every frame of the tab, read only. */
export async function readPageTimings(session: TabSession, limit = 10): Promise<{ frames: unknown[] }> {
  const frames = await listTabFrames(session, undefined, { order: 'timings' });
  return { frames: await Promise.all(frames.map(({ frame, target }) => frameTimings(target, frame.id, limit)
    .catch(error => ({ url: clean(frame.url), error: error instanceof Error ? error.message : String(error) })))) };
}
