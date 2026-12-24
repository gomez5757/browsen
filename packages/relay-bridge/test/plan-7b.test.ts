import { expect, it, vi } from 'vitest';
import { createAgentToolContext, runAgentTool, type CallExtension } from '../src/agent-tools.js';
import { aggregateMemory } from '../src/diagnostics/memory.js';
import { aggregateCoverage } from '../src/diagnostics/coverage.js';
import { buildAudit } from '../src/diagnostics/audit.js';

const before = { usedSize: 80, totalSize: 120, objects: ['secret'] };
const after = { usedSize: 40, totalSize: 100 };
const range = (styleSheetId: string, startOffset: number, endOffset: number) => ({ styleSheetId, startOffset, endOffset });
const ranges = [range('b', 0, 5), range('a', 8, 15), range('a', 1, 10), range('a', 15, 20),
  { ...range('a', 0, 30), used: false }];
const merged = [range('a', 1, 20), range('b', 0, 5)];
const ctx = createAgentToolContext(undefined, 'alice');

it('preserves a negative heap delta consistent with GC and only returns counters', () => {
  expect(aggregateMemory(before, after)).toEqual({ usedBefore: 80, usedAfter: 40, totalBefore: 120,
    totalAfter: 100, deltaBytes: -40, gcObserved: true });
});

it('merges overlap and adjacency within each sheet only', () => {
  expect(aggregateCoverage(ranges, 40)).toEqual({ ranges: merged, usedBytes: 24, totalBytes: 40, unusedBytes: 16, usedRatio: 0.6 });
});

it('never estimates a ratio from missing or inconsistent totals', () => {
  for (const total of [undefined, 0, 12]) expect(aggregateCoverage(ranges, total)).toEqual({ ranges: merged, usedRatio: null });
});

it('keeps absent LCP distinct from measured zero and reports evidence without a synthetic score', () => {
  const audit = buildAudit({ performance: { vitals: { cls: { value: 0 } }, trace: { longTasks: [{ durationMs: 65 }] } },
    transferBytes: 500, missingCacheHeaders: 2, accessibility: { rules: [{ count: 1 }] } });
  expect(audit).toMatchObject({ schemaVersion: 1, confidence: 'low', evidence: {
    lcp: null, cls: 0, longTasks: 1, transfer: 500, cache: 2, accessibility: 1 } });
  expect(Number.isFinite(Date.parse(audit.generatedAt))).toBe(true);
  expect(audit.findings).toContainEqual(expect.objectContaining({ metric: 'lcp', status: 'unavailable', value: null }));
  expect(JSON.stringify(audit)).not.toMatch(/score|lighthouse/i);
});

it('rejects mismatched authenticated owners and strict profiling before dispatch', async () => {
  const call = vi.fn<CallExtension>();
  const scope = { ownerId: 'bob', sessionId: 'bob', jobId: 'job', actionId: 'read', revision: 1, mode: 'interactive' as const };
  for (const name of ['browsen_timings', 'browsen_diagnostics', 'browsen_run']) {
    const args = { tabId: 1, profile: { coverage: true } };
    expect(await runAgentTool(ctx, name, args, call, undefined, 'interactive', undefined, scope)).toEqual({ ok: false, error: 'ACTION_NOT_ALLOWED' });
    expect(await runAgentTool(ctx, name, args, call, undefined, 'strict_read')).toEqual({ ok: false, error: 'ACTION_NOT_ALLOWED' });
  }
  expect(call).not.toHaveBeenCalled();
});

it('projects only passive counters and evidence from timings', async () => {
  const call = vi.fn<CallExtension>(async action => action === 'tab.accessibility'
    ? { ok: true, result: { rules: [{ count: 2, examples: ['secret'] }] } }
    : { ok: true, result: { performance: { heap: { before, after }, vitals: { lcp: { value: 3000 } } } } });
  const result = await runAgentTool(ctx, 'browsen_timings', { tabId: 1, memory: true, audit: true },
    call, undefined, 'strict_read');
  expect(call.mock.calls.map(([action, args]) => [action, args])).toEqual([
    ['tab.timings', { tabId: 1, heap: true, vitals: true }], ['tab.accessibility', { tabId: 1 }],
  ]);
  expect(result).toMatchObject({ ok: true, result: { memory: { deltaBytes: -40 }, audit: { evidence: { lcp: 3000, accessibility: 2 } } } });
  expect(JSON.stringify(result)).not.toMatch(/secret|"heap"/);
});

it('preserves diagnostic options and projects real CSS coverage without sources or URLs', async () => {
  const coverage = { ranges, sheets: [{ styleSheetId: 'a', length: 30, source: 'secret' },
    { styleSheetId: 'b', length: 10 }], truncated: false, url: 'https://example.org/?token=secret' };
  const call = vi.fn<CallExtension>(async () => ({ ok: true, result: { summary: 'diagnostics', performance: { cssCoverage: coverage } } }));
  const profile = { coverage: true };
  const steps = [{ do: 'reload' }];
  const run = await runAgentTool(ctx, 'browsen_run', { tabId: 1, profile, steps }, call, undefined, 'interactive');
  const read = await runAgentTool(ctx, 'browsen_diagnostics', { tabId: 1, coverage: true, limit: 3, listenMs: 500, requests: true },
    call, undefined, 'interactive');
  expect(call.mock.calls.map(([action, args]) => [action, args])).toEqual([
    ['tab.run', { tabId: 1, profile, steps }],
    ['tab.diagnostics', { tabId: 1, cssCoverage: true, limit: 3, listenMs: 500, requests: true }],
  ]);
  expect(run).toMatchObject({ ok: true, result: { profile: { coverage: { usedBytes: 24 } } } });
  expect(read).toMatchObject({ ok: true, result: { summary: 'diagnostics', coverage: {
    usedBytes: 24, totalBytes: 40, usedRatio: 0.6, truncated: false } } });
  expect(JSON.stringify([run, read])).not.toMatch(/secret|cssCoverage|"sheets"/);
});

it('keeps coverage ratios unknown when capture is incomplete', () => {
  const sheets = [{ styleSheetId: 'a', length: 30 }, { styleSheetId: 'b', length: 10 }];
  expect(aggregateCoverage({ sheets, ranges, truncated: true })).toEqual({ ranges: merged, usedRatio: null, truncated: true });
  expect(aggregateCoverage({ sheets: sheets.slice(0, 1), ranges })).toEqual({ ranges: merged, usedRatio: null });
});

it('returns action results when CSS coverage fails after execution', async () => {
  const call: CallExtension = async () => ({ ok: true, result: { results: [{ do: 'reload', ok: true }],
    performance: { cssCoverageError: 'TARGET_LOST' } } });
  const result = await runAgentTool(ctx, 'browsen_run', { tabId: 1, profile: { coverage: true }, steps: [{ do: 'reload' }] },
    call, undefined, 'interactive');
  expect(result).toMatchObject({ ok: true, result: { results: [{ do: 'reload', ok: true }], profile: { coverageError: 'TARGET_LOST' } } });
});

it('preserves profile coverage on each dispatched flow step', async () => {
  const profile = { coverage: true };
  const call = vi.fn<CallExtension>(async () => ({ ok: true, result: { results: [{ ok: true }],
    performance: { cssCoverage: { ranges, totalBytes: 40 } } } }));
  const result = await runAgentTool(ctx, 'browsen_run', { tabId: 1, profile, flow: [{ do: 'tree' }, { do: 'tree' }] },
    call, undefined, 'interactive');
  expect(call).toHaveBeenCalledTimes(2);
  for (const [action, args] of call.mock.calls) {
    expect(action).toBe('tab.run');
    expect(args).toMatchObject({ tabId: 1, profile, steps: [{ do: 'tree' }] });
  }
  const step = { ok: true, profile: { coverage: { usedBytes: 24 } } };
  expect(result).toMatchObject({ ok: true, result: { results: [step, step] } });
});
