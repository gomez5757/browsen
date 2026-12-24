import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { RecipeJobs } from '../src/recipes/jobs.js';
import { RecipeSchedules } from '../src/recipes/schedules.js';
import { RecipeStore } from '../src/recipes/store.js';

const recipe = { id: 'report', url: 'https://example.test', steps: [{ do: 'tree' as const }] };
const options = { space: 'test', snapshot: false, onError: 'stop' } as const;
const dirs: string[] = [];
function store() {
  const dir = mkdtempSync(join(tmpdir(), 'recipe-2g-'));
  dirs.push(dir);
  return new RecipeStore(dir);
}
afterEach(() => {
  vi.useRealTimers();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.each([1, 500])('executes all %i rows', async total => {
  const jobs = new RecipeJobs(store());
  const run = vi.fn(async () => ({ ok: true, attempts: 1 }));
  const id = jobs.start(recipe, Array.from({ length: total }, () => ({})), options, run);
  expect(await jobs.wait(id)).toMatchObject({ status: 'done', ok: total, done: total });
  expect(run).toHaveBeenCalledTimes(total);
}, 30000);

it.each([0, 501])('rejects %i rows before dispatch', total => {
  const jobs = new RecipeJobs(store());
  expect(() => jobs.start(recipe, Array.from({ length: total }, () => ({})), options,
    async () => ({ ok: true, attempts: 1 }))).toThrow('INVALID_RECIPE_ITEMS');
});

it.each(['stop', 'skip'] as const)('preserves %s after a failed row', async onError => {
  const jobs = new RecipeJobs(store());
  const id = jobs.start(recipe, [{}, {}], { ...options, onError }, async job =>
    ({ ok: job.done > 0, attempts: 1, error: 'ROW_FAILED' }));
  expect(await jobs.wait(id)).toMatchObject({ status: onError === 'stop' ? 'stopped' : 'done',
    done: onError === 'stop' ? 1 : 2, failed: [{ item: 0, error: 'ROW_FAILED' }] });
});

it('recovers a dispatched row without replay and decrypts only the remaining row on explicit resume', async () => {
  const source = store(), recovered = store();
  const key = randomBytes(32), iv = randomBytes(16);
  const codec = () => ({
    protect: (data: Buffer) => createCipheriv('aes-256-ctr', key, iv).update(data),
    unprotect: (data: Buffer) => createDecipheriv('aes-256-ctr', key, iv).update(data),
  });
  const jobs = new RecipeJobs(source, codec);
  const id = jobs.start({ ...recipe, params: { token: { type: 'string', secret: true } } },
    [{ token: 'private-one' }, { token: 'private-two' }], options, async (job, _, __, dispatch) => {
      dispatch();
      if (!job.done) cpSync(source.dir, recovered.dir, { recursive: true });
      return { ok: true, attempts: 1 };
    });
  await jobs.wait(id);
  const raw = readFileSync(join(recovered.dir, `.job-${id}.json`), 'utf8');
  expect(raw).toContain('protectedItems');
  expect(raw).not.toContain('private-');
  const restarted = new RecipeJobs(recovered, codec);
  expect(restarted.status(id)).toMatchObject({ status: 'stopped', reason: 'EFFECT_UNKNOWN', done: 1 });
  const journal = join(recovered.dir, '.receipts');
  const entries = readdirSync(journal).map(name => readFileSync(join(journal, name), 'utf8')).join('');
  expect(entries).toContain('effect_unknown');
  expect(entries).not.toContain('private-');
  const seen: unknown[] = [];
  restarted.resume(id, () => ({ run: async (_, row) => {
    seen.push(row.token);
    return { ok: true, attempts: 1 };
  } }));
  expect(await restarted.wait(id)).toMatchObject({ status: 'done', ok: 1 });
  expect(seen).toEqual(['private-two']);
});

it('claims each due window once across concurrent ticks and restart with stale state', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 4, 8));
  const recipes = store();
  await recipes.save(recipe);
  const schedules = new RecipeSchedules(recipes);
  await schedules.manage({ action: 'add', recipeId: recipe.id, every: 'daily', at: '09:00' });
  const path = join(recipes.dir, '.schedules.json');
  const stale = readFileSync(path);
  const run = vi.fn(async () => ({ ok: true }));
  vi.setSystemTime(new Date(2026, 11, 4, 9));
  await Promise.all([schedules.tick(true, run), schedules.tick(true, run), new RecipeSchedules(recipes).tick(true, run)]);
  writeFileSync(path, stale);
  await new RecipeSchedules(recipes).tick(true, run);
  expect(run).toHaveBeenCalledTimes(1);
  vi.setSystemTime(new Date(2026, 11, 5, 9));
  await schedules.tick(true, run);
  expect(run).toHaveBeenCalledTimes(2);
});
