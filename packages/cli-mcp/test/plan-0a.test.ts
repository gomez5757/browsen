import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const bench = new URL('../../../scripts/bench/', import.meta.url);
const runtime = new URL('runtime-matrix.mjs', bench);
const catalog = new URL('catalog-budget.mjs', bench);
const { percentileUpperRank, summarizeSamples, minOf2Legacy, measureStatus } = await import(runtime.href);
const { measureCatalog } = await import(catalog.href);

function run(script: URL, args: string[], cwd?: string) {
  return JSON.parse(execFileSync(process.execPath, [fileURLToPath(script), '--json', ...args], {
    encoding: 'utf8', windowsHide: true, cwd, timeout: 20000,
  }));
}

it('uses upper ranks and separates the historical minimum from the distribution', () => {
  const values = Array.from({ length: 50 }, (_, i) => 50 - i);
  const samples = values.map(latencyMs => ({ latencyMs, exitCode: 0 }));
  expect(percentileUpperRank(values, .5)).toBe(25);
  expect(percentileUpperRank(values, .95)).toBe(48);
  expect(minOf2Legacy(samples)).toBe(49);
  expect(summarizeSamples(samples)).toMatchObject({ p50: 25, p95: 48, min: 1, max: 50, iqr: 25 });
});

it('retains the first failed process including warmup and reproduction data', () => {
  const missing = fileURLToPath(new URL('missing-bin.mjs', bench));
  const first = { ...measureStatus(missing), warmup: true };
  expect(first.exitCode).toBe(1);
  expect(first.error).toContain('missing-bin.mjs');
  expect(first.command).toEqual([process.execPath, missing, 'status']);
  const rows = [first, { exitCode: 2, error: 'second' }, { exitCode: 0, latencyMs: 7 }];
  expect(summarizeSamples(rows)).toMatchObject({ failures: 2, firstFailure: first, count: 1, p95: 7 });
  expect(minOf2Legacy(rows)).toBeNull();
});

it('rejects broken schemas and duplicate names and measures UTF-8 bytes', () => {
  const tool = { name: 'test', description: 'á', inputSchema: { type: 'object' } };
  const result = { tools: [tool] };
  expect(measureCatalog(result, 'interactive').utf8Bytes).toBe(Buffer.byteLength(JSON.stringify(result)));
  expect(() => measureCatalog({ tools: [tool, tool] }, 'interactive')).toThrow(/Duplicate/);
  expect(() => measureCatalog({ tools: [{}] }, 'interactive')).toThrow(/schema/);
  tool.description = 'test '.repeat(12000);
  expect(measureCatalog(result, 'interactive').withinBaseline).toBe(false);
});

it('measures both real compiled tools/list profiles', () => {
  const report = run(catalog, []);
  expect(report.mode).toBe('baseline');
  const { interactive, strict_read } = report.profiles;
  for (const key of ['toolCount', 'utf8Bytes', 'tokens']) {
    expect(strict_read[key]).toBeGreaterThan(0);
    expect(interactive[key]).toBeGreaterThan(strict_read[key]);
  }
  for (const profile of [interactive, strict_read]) {
    expect(profile).toMatchObject({ duplicateCount: 0, withinBaseline: true });
  }
});

it('runs real offline MCP processes from an empty directory', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'browsen-0a-'));
  try {
    const report = run(runtime, ['--offline', '--samples', '2', '--warmup', '1'], cwd);
    expect(report.state).toBe('offline');
    expect(report.samples).toHaveLength(3);
    expect(report.summary).toMatchObject({ count: 2, failures: 0, firstFailure: null });
    for (const sample of report.samples) {
      expect(sample.exitCode).toBe(0);
      expect(sample.importRssBytes).toBeGreaterThan(0);
      expect(sample.rssBytes).toBeGreaterThan(0);
      for (const phase of ['spawn', 'imports', 'connection', 'execution', 'close']) {
        expect(sample.phasesMs[phase]).toBeGreaterThanOrEqual(0);
      }
    }
  } finally {
    rmdirSync(cwd);
  }
}, 25000);
