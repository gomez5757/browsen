export function resourceSnapshot() {
  return {
    url: location.href,
    resources: (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).map(
      ({ name, startTime, duration, initiatorType, responseStatus, transferSize }) => ({ name, duration, initiatorType, responseStatus, transferSize, ...(startTime && { at: performance.timeOrigin + startTime + duration }) }),
    ),
  };
}

export function readTimings(limit: number) {
  const pf = performance, loc = location.href, ms = Math.round;
  const cu = (raw: string, base?: string) => {
    try { const u = new URL(raw, base); return u.origin === 'null' ? u.protocol : u.protocol === 'blob:' ? 'blob:' + u.origin : u.origin + u.pathname.replace(/;[^/]*/g, ''); }
    catch { return ''; }
  };
  const done = (e: number, s = 0) => e > 0 ? ms(e - s) : null;
  const kb = (r: PerformanceResourceTiming) => r.transferSize > 0 ? ms(r.transferSize / 1024) : r.responseStart > 0 ? 0 : null;
  const ge = (t: string) => pf.getEntriesByType?.(t) ?? [];
  const nav = ge('navigation')[0] as PerformanceNavigationTiming | undefined, res = ge('resource') as PerformanceResourceTiming[];
  return {
    url: cu(loc), ageMs: ms(pf.now()), complete: document.readyState === 'complete',
    navigation: nav ? {
      type: nav.type, durationMs: done(nav.loadEventEnd ? nav.duration : 0),
      dnsMs: ms(nav.domainLookupEnd - nav.domainLookupStart), connectMs: ms(nav.connectEnd - nav.connectStart),
      waitMs: done(nav.responseStart, nav.requestStart), downloadMs: done(nav.responseEnd, nav.responseStart),
      domReadyMs: done(nav.domContentLoadedEventEnd), loadMs: done(nav.loadEventEnd), kb: kb(nav),
    } : null,
    resources: res.length, ...(res.length >= 250 && { resourcesBufferFull: true }),
    resourcesTotalKb: ms(res.reduce((s, r) => s + (r.transferSize || 0), 0) / 1024),
    resourcesUnknownSize: res.filter(r => kb(r) === null).length,
    slowest: [...res].sort((a, b) => b.duration - a.duration).slice(0, limit).map(r => ({
      url: cu(r.name, loc), type: r.initiatorType, startMs: ms(r.startTime), durationMs: ms(r.duration),
      waitMs: done(r.responseStart, r.requestStart), downloadMs: r.responseStart > 0 ? done(r.responseEnd, r.responseStart) : null, kb: kb(r),
    })),
  };
}
