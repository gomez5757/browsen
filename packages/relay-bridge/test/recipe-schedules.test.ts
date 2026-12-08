import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextDue, RecipeSchedules } from '../src/recipes/schedules.js';
import { RecipeStore } from '../src/recipes/store.js';

const recipe = { id: 'report', url: 'https://example.test', steps: [{ do: 'tree' as const }] };
const local = (day: number, hour: number, minute = 0) => new Date(2026, 11, day, hour, minute);
const add = { action: 'add', recipeId: 'report', every: 'daily', at: '09:00' };
const list = { action: 'list' };

describe('schedule calendar', () => {
  it('finds the next hourly, weekday, weekly and one-off occurrence', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(local(4, 17, 15)); // Friday
      expect(nextDue({ every: 'hourly', at: '09:15', missed: 'skip' }, Date.now())).toBe(+local(4, 18, 15));
      expect(nextDue({ every: 'weekdays', at: '09:00', missed: 'skip' }, Date.now())).toBe(+local(7, 9));
      expect(nextDue({ every: 'weekly', weekday: 5, at: '09:00', missed: 'skip' }, Date.now())).toBe(+local(11, 9));
      expect(nextDue({ every: 'once', date: '2026-12-05', at: '09:00', missed: 'skip' }, Date.now())).toBe(+local(5, 9));
      expect(nextDue({ every: 'once', date: '2026-12-04', at: '09:00', missed: 'skip' }, Date.now())).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps wall-clock appointments across DST and claims the first repeated time only', () => {
    const previous = process.env.TZ;
    process.env.TZ = 'Europe/Madrid';
    vi.useFakeTimers();
    try {
      const daily = { every: 'daily', at: '02:30', missed: 'skip' } as const;
      vi.setSystemTime(new Date('2026-03-28T01:30:00Z'));
      expect(nextDue(daily, Date.now())).toBe(Date.parse('2026-03-29T01:30:00Z'));
      expect(nextDue({ ...daily, every: 'hourly' }, Date.parse('2026-03-29T00:30:00Z')))
        .toBe(Date.parse('2026-03-29T01:30:00Z'));
      vi.setSystemTime(new Date('2026-03-29T01:30:00Z'));
      expect(nextDue(daily, Date.now())).toBe(Date.parse('2026-03-30T00:30:00Z'));
      vi.setSystemTime(new Date('2026-10-24T00:30:00Z'));
      expect(nextDue(daily, Date.now())).toBe(Date.parse('2026-10-25T00:30:00Z'));
      vi.setSystemTime(new Date('2026-10-25T00:30:00Z'));
      expect(nextDue(daily, Date.now())).toBe(Date.parse('2026-10-26T01:30:00Z'));
    } finally {
      if (previous === undefined) delete process.env.TZ;
      else process.env.TZ = previous;
      vi.useRealTimers();
    }
  });
});

describe('recipe schedules', () => {
  let dir: string;
  let recipes: RecipeStore;
  let schedules: RecipeSchedules;
  const run = vi.fn(async () => ({ ok: true }));

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'browsen-schedules-'));
    recipes = new RecipeStore(dir);
    await recipes.save(recipe);
    // Keep guarded recipe reads in RecipeStore's own tests.
    vi.spyOn(recipes, 'load').mockResolvedValue(recipe);
    schedules = new RecipeSchedules(recipes);
    run.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(local(7, 8));
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it('keeps an approval only for the recipe as it was approved', async () => {
    const approve = vi.fn(async () => true);
    const added = await schedules.manage(add, undefined, approve);
    expect(approve).toHaveBeenCalledWith('report');
    expect(JSON.stringify(added)).not.toContain('approvedRecipe');
    vi.setSystemTime(local(7, 9));
    await schedules.tick(true, run);
    expect(run).toHaveBeenLastCalledWith('report', added.schedule?.scheduleId, {}, true);
    vi.mocked(recipes.load).mockResolvedValue({ ...recipe, steps: [{ do: 'click', find: { name: 'Borrar' } }] } as never);
    vi.setSystemTime(local(8, 9));
    await schedules.tick(true, run);
    expect(run).toHaveBeenLastCalledWith('report', added.schedule?.scheduleId, {}, false);
  });

  it('skips slept occurrences or catches up just once, including after restart', async () => {
    const skipped = await schedules.manage(add);
    await schedules.manage({ ...add, missed: 'run' });
    vi.setSystemTime(local(10, 12));
    await Promise.all([schedules.tick(true, run), schedules.tick(true, run)]);
    schedules = new RecipeSchedules(recipes);
    await schedules.tick(true, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await schedules.manage(list)).toMatchObject({ schedules: [
      { nextDue: local(11, 9).toISOString(), last: { ok: false, error: 'SCHEDULE_MISSED' } },
      { nextDue: local(11, 9).toISOString(), last: { ok: true } },
    ] });
    await expect(schedules.manage({ action: 'remove', scheduleId: skipped.schedule?.scheduleId })).resolves.toEqual({ removed: true });
    expect(await recipes.list()).toMatchObject([{ id: recipe.id }]);
  });

  it('records a disconnected browser once, then applies each missed policy', async () => {
    const once = { ...add, every: 'once', date: '2026-12-07' };
    await schedules.manage(once);
    await schedules.manage({ ...once, missed: 'run' });
    vi.setSystemTime(local(7, 9));
    await schedules.tick(false, run);
    vi.setSystemTime(local(7, 9, 1));
    schedules = new RecipeSchedules(recipes);
    await schedules.tick(false, run);
    expect(run).not.toHaveBeenCalled();
    expect(await schedules.manage(list)).toMatchObject({ schedules: [
      { nextDue: null, last: { error: 'NO_EXTENSION_CONNECTED' } },
      { nextDue: local(7, 9).toISOString(), last: { error: 'NO_EXTENSION_CONNECTED' } },
    ] });
    await schedules.tick(true, run);
    await schedules.tick(true, run);
    expect(run).toHaveBeenCalledTimes(1);
    expect((await readFile(join(dir, '.schedule-runs.jsonl'), 'utf8')).trim().split('\n')).toHaveLength(3);
    expect(await schedules.manage(list)).toMatchObject({ schedules: [
      { nextDue: null }, { nextDue: null, last: { ok: true } },
    ] });
  });

  it('trims the audit log and records a bounded failure without browser output', async () => {
    await schedules.manage(add);
    const path = join(dir, '.schedule-runs.jsonl');
    await writeFile(path, Array.from({ length: 500 }, (_, i) => JSON.stringify({ i })).join('\n') + '\n');
    vi.setSystemTime(local(7, 9));
    await schedules.tick(true, async () => ({ ok: false, error: 'FIND_NO_MATCH: private page data' }));
    const log = await readFile(path, 'utf8');
    const lines = log.trim().split('\n');
    expect(lines).toHaveLength(500);
    expect(lines[0]).toBe('{"i":1}');
    expect(JSON.parse(lines.at(-1)!)).toMatchObject({ recipeId: 'report', ok: false, error: 'FIND_NO_MATCH' });
    expect(log).not.toContain('private page data');
  });

  it('passes only the configured batch and records its job ID', async () => {
    vi.mocked(recipes.load).mockResolvedValue({ ...recipe, params: { field: { type: 'string' } } });
    const items = [{ field: 'a' }, { field: 'b' }];
    await schedules.manage({ ...add, items, onError: 'stop' });
    expect(await schedules.manage(list)).not.toHaveProperty('schedules.0.items');
    await expect(schedules.manage({ ...add, items, values: items[0] })).rejects.toThrow('INVALID_SCHEDULE');
    vi.setSystemTime(local(7, 9));
    const jobId = 'c0d17423-57d9-4df0-b328-205d85bbf08d';
    const play = vi.fn(async () => ({ ok: true, jobId }));
    await schedules.tick(true, play);
    expect(play).toHaveBeenCalledWith(recipe.id, expect.any(String), {}, false, { items, onError: 'stop' });
    expect(await schedules.manage(list)).toMatchObject({ schedules: [{ last: { jobId, ok: true } }] });
  });

  it('encrypts supplied secret values and refuses them when protection is unavailable', async () => {
    vi.mocked(recipes.load).mockResolvedValue({ ...recipe, params: { pin: { type: 'string', secret: true } } });
    const input = { ...add, values: { pin: 'private-value' } };
    await expect(new RecipeSchedules(recipes, () => { throw new Error(); }).manage(input))
      .rejects.toThrow('SECRET_NOT_SCHEDULABLE');
    const key = randomBytes(32);
    const iv = randomBytes(16);
    const codec = () => ({
      protect: (data: Buffer) => {
        const cipher = createCipheriv('aes-256-cbc', key, iv);
        return Buffer.concat([cipher.update(data), cipher.final()]);
      },
      unprotect: (data: Buffer) => {
        const cipher = createDecipheriv('aes-256-cbc', key, iv);
        return Buffer.concat([cipher.update(data), cipher.final()]);
      },
    });
    const added = await new RecipeSchedules(recipes, codec).manage(input);
    expect(await readFile(join(dir, '.schedules.json'), 'utf8')).not.toContain(input.values.pin);
    expect(JSON.stringify(added)).not.toMatch(/protectedValues|private-value/);
    vi.setSystemTime(local(7, 9));
    await new RecipeSchedules(recipes, codec).tick(true, run);
    expect(run).toHaveBeenCalledWith(recipe.id, added.schedule?.scheduleId, input.values, false);
  });
});
