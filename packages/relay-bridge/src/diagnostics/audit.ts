import { z } from 'zod';

const quantity = z.number().nonnegative();
const vital = z.union([quantity, z.object({ value: quantity }).transform(v => v.value)]).nullable().catch(null);
const count = z.int().nonnegative();
const longTasks = z.array(z.object({ durationMs: quantity })).transform(tasks => tasks.filter(t => t.durationMs > 50).length);
const access = z.object({ rules: z.array(z.object({ count })), truncated: z.boolean().optional() });
const frame = z.object({ resourcesTotalKb: quantity, resourcesUnknownSize: count.optional(), resourcesBufferFull: z.boolean().optional() });

export function buildAudit(data: Record<string, unknown>) {
  const performance = z.object({ vitals: z.object({ lcp: vital, cls: vital }).nullish().catch(null),
    trace: z.object({ longTasks, truncated: z.boolean().optional() }).nullish().catch(null) }).safeParse(data.performance).data;
  const main = frame.safeParse(Array.isArray(data.frames) ? data.frames[0] : undefined).data;
  const accessibility = access.safeParse(data.accessibility).data;
  const transfer = count.safeParse(data.transferBytes).data;
  const evidence = {
    lcp: performance?.vitals?.lcp ?? null,
    cls: performance?.vitals?.cls ?? null,
    longTasks: performance?.trace?.longTasks ?? null,
    transfer: transfer ?? main?.resourcesTotalKb ?? null,
    cache: count.safeParse(data.missingCacheHeaders).data ?? null,
    accessibility: accessibility?.rules.reduce((sum, rule) => sum + rule.count, 0) ?? null,
  };
  function evaluate(metric: keyof typeof evidence, unit: string, threshold: number, partial = false) {
    const value = evidence[metric];
    return { metric, value, unit, threshold,
      status: value === null ? 'unavailable' : value > threshold ? 'warning' : 'ok',
      confidence: value === null || partial ? 'low' : 'high' };
  }
  const findings = [
    evaluate('lcp', 'ms', 2500), evaluate('cls', 'ratio', 0.1),
    evaluate('longTasks', 'observed tasks', 0, performance?.trace?.truncated),
    // A local 2 MiB advisory budget. ResourceTiming only reports rounded main-frame resource totals.
    transfer === undefined ? evaluate('transfer', 'KiB', 2048, true) : evaluate('transfer', 'bytes', 2097152),
    evaluate('cache', 'missing cache headers', 0), evaluate('accessibility', 'issues', 0, accessibility?.truncated),
  ];
  return { schemaVersion: 1, generatedAt: new Date().toISOString(), findings, evidence,
    confidence: findings.some(f => f.confidence === 'low') ? 'low' : 'high' };
}
