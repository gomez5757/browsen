import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const bench = new URL('../../../scripts/bench/', import.meta.url);

it('defines 30 unique tasks with independent expectations for each page', async () => {
  const { corpus, matchesExpected } = await import(new URL('task-corpus.mjs', bench).href);
  expect(corpus).toHaveLength(30);
  const ids = new Set();
  for (const task of corpus) {
    ids.add(task.id);
    expect([1, 2, 4, 10]).toContain(task.pages);
    expect(task.items).toHaveLength(task.pages);
    const results: Record<string, unknown> = {};
    for (const item of task.items) {
      expect(item.key).toBeTruthy();
      expect(Object.keys(item.expected).length).toBeGreaterThan(0);
      results[item.key] = item.expected;
    }
    expect(Object.keys(results)).toHaveLength(task.pages);
    expect(matchesExpected(task, results)).toBe(true);
    results[task.items[0].key] = {};
    expect(matchesExpected(task, results)).toBe(false);
  }
  expect(ids.size).toBe(30);
});

it('passes Gate G over loopback including measured base recovery', () => {
  const output = execFileSync(process.execPath, [
    fileURLToPath(new URL('parallel-read.mjs', bench)), '--json',
  ], { encoding: 'utf8', timeout: 45000 });
  const { results, passed } = JSON.parse(output);
  expect(passed).toBe(true);
  expect(results.map((row: { pages: number }) => row.pages)).toEqual([1, 2, 4, 10]);
  for (const row of results) {
    expect(row.fieldsEqual).toBe(true);
    for (const name of ['sequential', 'concurrent', 'batch']) {
      const metrics = row[name];
      expect(metrics.firstMs).toBeGreaterThan(0);
      expect(metrics.totalMs).toBeGreaterThanOrEqual(metrics.firstMs);
      expect(metrics.rebuildCount).toBe(row.pages);
      expect(metrics.rebuildMs).toBeGreaterThan(0);
      expect(Number.isFinite(metrics.savingsPct)).toBe(true);
    }
    if (row.pages >= 4) expect(row.batch.totalMs).toBeLessThan(row.sequential.totalMs);
  }
}, 50000);
