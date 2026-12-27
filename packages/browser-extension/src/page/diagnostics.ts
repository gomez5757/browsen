export function resourceSnapshot(since?: number, slowMs?: number, limit?: number, wantReq?: boolean) {
  const entries = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).map(
    ({ name, startTime, duration, initiatorType, responseStatus, transferSize }) => ({ name, duration, initiatorType, responseStatus, transferSize, ...(startTime && { at: performance.timeOrigin + startTime + duration }) }),
  );
  if (since === undefined) return { url: location.href, resources: entries };
  const slow: { url: string; durationMs: number; resourceType?: string; transferSize: number | null }[] = [];
  const failed: { url: string; status: number; resourceType?: string }[] = [];
  let newest = since;
  for (const { name, at = 0, duration, initiatorType, responseStatus, transferSize } of entries) {
    if (since && at && at <= since) continue;
    if (at > newest) newest = at;
    const type = initiatorType ? { resourceType: initiatorType } : {};
    if (duration >= slowMs!) slow.push({ url: name, durationMs: duration, ...type, transferSize: transferSize ?? null });
    if (responseStatus !== undefined && responseStatus >= 400) failed.push({ url: name, status: responseStatus, ...type });
  }
  const reqList = wantReq ? entries.filter(({ initiatorType: t }) => t === 'fetch' || t === 'xmlhttprequest')
    .map(({ name, duration, responseStatus: s, transferSize: z }) => ({ url: name, durationMs: Math.round(duration), ...(s && { status: s }), ...(z && { transferSize: z }) }))
    .slice(-limit!) : undefined;
  return { url: location.href, newest, slow, failed, ...(reqList && { reqList }) };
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
