import { z } from 'zod';
import { scrubText } from '../data/scrub.js';

const phase = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER).nullish();
export const timingSchema = z.object({
  queueMs: phase, dnsMs: phase, connectMs: phase, tlsMs: phase,
  sendMs: phase, ttfbMs: phase, downloadMs: phase, totalMs: phase,
  estimated: z.boolean().optional(), incomplete: z.boolean().optional(),
  fromCache: z.boolean().optional(), connectionReused: z.boolean().optional(),
  protocol: z.string().max(32).optional(), redirectHop: z.int().nonnegative().optional(),
});
export type NetworkTiming = z.infer<typeof timingSchema>;

export function waterfall(t: NetworkTiming) {
  const setup = !t.fromCache && !t.connectionReused;
  const queueMs = t.queueMs ?? null;
  const dnsMs = setup ? t.dnsMs ?? null : null;
  const connectMs = setup ? t.connectMs ?? null : null;
  const tlsMs = connectMs !== null && t.tlsMs != null && t.tlsMs <= connectMs ? t.tlsMs : null;
  const sendMs = t.fromCache ? null : t.sendMs ?? null;
  const ttfbMs = t.fromCache ? null : t.ttfbMs ?? null;
  const downloadMs = t.downloadMs ?? null;
  // TLS is a subinterval of connect. Never infer wait from the elapsed time.
  const sum = (queueMs ?? 0) + (dnsMs ?? 0) + (connectMs ?? 0)
    + (sendMs ?? 0) + (ttfbMs ?? 0) + (downloadMs ?? 0);
  const complete = sendMs !== null && ttfbMs !== null && downloadMs !== null;
  return {
    queueMs, dnsMs, connectMs, tlsMs, sendMs, ttfbMs, downloadMs,
    totalMs: t.totalMs ?? (complete ? sum : null),
    estimated: t.estimated ?? false, incomplete: t.incomplete ?? false,
    fromCache: t.fromCache ?? null, connectionReused: t.connectionReused ?? null,
    protocol: t.protocol ? scrubText(t.protocol) : null, redirectHop: t.redirectHop ?? null,
  };
}

export function exportUrl(value: string) {
  const url = URL.parse(value);
  if (!url || !['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol)) return '[REDACTED]';
  url.username = url.password = url.search = url.hash = '';
  return scrubText(url.href);
}

type Request = {
  summary: { id: string; url: string; method: string; status?: number };
  startedAt: number;
  timing: NetworkTiming;
};

export function buildWaterfall(entries: readonly Request[], offset = 0) {
  const start = Number.isSafeInteger(offset) ? Math.min(entries.length, Math.max(0, offset)) : 0;
  const requests = [];
  let bytes = 0;
  for (const { summary, startedAt, timing } of entries.slice(start, start + 500)) {
    const row = {
      id: summary.id, method: scrubText(summary.method), url: exportUrl(summary.url).slice(0, 512),
      status: summary.status ?? null, startedAt, ...waterfall(timing),
    };
    bytes += Buffer.byteLength(JSON.stringify(row)) + 1;
    if (bytes > 240 * 1024) break;
    requests.push(row);
  }
  const slowest = requests.filter(r => r.totalMs !== null)
    .sort((a, b) => b.totalMs! - a.totalMs!).slice(0, 20).map(r => r.id);
  const next = start + requests.length;
  return { total: entries.length, requests, slowest, ...(next < entries.length && { next }) };
}
