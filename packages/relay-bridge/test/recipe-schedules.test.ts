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

  // Encargo 2026-12-17: monthly and cron schedules.
  it('finds monthly occurrences on the last day of short months and cron occurrences', () => {
    const after = +local(4, 17, 15); // Friday 4 December 2026
    const monthly = { every: 'monthly', day: 31, at: '08:00', missed: 'skip' } as const;
    expect(nextDue(monthly, after)).toBe(+local(31, 8));
    expect(nextDue(monthly, +local(31, 9))).toBe(+new Date(2027, 0, 31, 8));
    expect(nextDue(monthly, +new Date(2027, 1, 1))).toBe(+new Date(2027, 1, 28, 8));
    expect(nextDue({ ...monthly, day: 4 }, after)).toBe(+new Date(2027, 0, 4, 8));
    const cron = (expression: string) => nextDue({ every: 'cron', cron: expression, missed: 'skip' }, after);
    expect(cron('*/20 18 * * *')).toBe(+local(4, 18));
    expect(cron('0 9 * * 1-5')).toBe(+local(7, 9));
    expect(cron('30 7 1 * *')).toBe(+new Date(2027, 0, 1, 7, 30));
    // Both day fields restricted: either matches (Sunday 6 December comes before the 15th).
    expect(cron('0 8 15 * 7')).toBe(+local(6, 8));
    expect(cron('0 0 29 2 *')).toBe(+new Date(2028, 1, 29));
    for (const wrong of ['* * * *', '60 * * * *', '0 24 * * *', '0 0 0 * *', '0 0 * 13 *', '5-1 * * * *', '*/0 * * * *', 'a * * * *']) {
      expect(cron(wrong), wrong).toBeNull();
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
    expect(approve).toHaveBeenCalledWith('report', 'daily 09:00');
    expect(JSON.stringify(added)).not.toContain('approvedRecipe');
    vi.setSystemTime(local(7, 9));
    await schedules.tick(true, run);
    expect(run).toHaveBeenLastCalledWith('report', added.schedule?.scheduleId, {}, true);
    vi.mocked(recipes.load).mockResolvedValue({ ...recipe, steps: [{ do: 'click', find: { name: 'Borrar' } }] } as never);
    vi.setSystemTime(local(8, 9));
    await schedules.tick(true, run);
    expect(run).toHaveBeenLastCalledWith('report', added.schedule?.scheduleId, {}, false);
  });

  it('validates monthly and cron schedules and notifies by the chosen policy', async () => {
    // Found by the tester on 2026-12-17: each refusal names what to fix.
    for (const [wrong, reason] of [
      [{ every: 'monthly' }, 'every:"monthly" needs day'], [{ every: 'cron', cron: '0 9 * * *' }, 'takes the time inside cron'],
      [{ every: 'cron', at: undefined }, 'every:"cron" needs cron'], [{ every: 'cron', at: undefined, cron: '0 25 * * *' }, 'cron needs five fields'],
      [{ day: 5 }, 'day only goes with every:"monthly"'], [{ every: 'monthly', day: 5, at: undefined }, 'needs at (HH:MM)'],
      [{ at: '25:00' }, 'INVALID_SCHEDULE: at:'],
    ] as const) {
      await expect(schedules.manage({ ...add, ...wrong }), JSON.stringify(wrong)).rejects.toThrow(reason);
    }
    const { at: _unused, ...cronBase } = add;
    await expect(schedules.manage({ ...cronBase, every: 'cron', cron: '0 9 31 2 *' })).rejects.toThrow('SCHEDULE_NEVER_DUE');
    const { at: _at, ...noTime } = add;
    await schedules.manage({ ...noTime, every: 'cron', cron: '0 9 * * *' });
    await schedules.manage({ ...add, every: 'monthly', day: 7, notify: 'always' });
    await schedules.manage({ ...add, notify: 'never' });
    const notify = vi.fn();
    run.mockResolvedValue({ ok: false, error: 'RECIPE_STEP_FAILED' } as never);
    vi.setSystemTime(local(7, 9));
    await schedules.tick(true, run, notify);
    expect(run).toHaveBeenCalledTimes(3);
    // Default "errors" and "always" notify a failure; "never" stays quiet.
    expect(notify.mock.calls).toEqual([
      ['report', { ok: false, error: 'RECIPE_STEP_FAILED' }], ['report', { ok: false, error: 'RECIPE_STEP_FAILED' }],
    ]);
    run.mockResolvedValue({ ok: true });
    notify.mockClear();
    vi.setSystemTime(local(8, 9));
    await schedules.tick(true, run, notify);
    expect(notify).not.toHaveBeenCalled();
    expect(await schedules.manage(list)).toMatchObject({ schedules: [
      { every: 'cron', nextDue: local(9, 9).toISOString() },
      { every: 'monthly', nextDue: new Date(2027, 0, 7, 9).toISOString() },
      { notify: 'never', nextDue: local(9, 9).toISOString() },
    ] });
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
    const approve = vi.fn(async () => false);
    const added = await new RecipeSchedules(recipes, codec).manage(input, undefined, approve);
    // The prompt names each value so the user knows what runs alone, but never shows a secret one.
    expect(approve).toHaveBeenCalledWith('report', 'daily 09:00 · pin=***');
    expect(await readFile(join(dir, '.schedules.json'), 'utf8')).not.toContain(input.values.pin);
    expect(JSON.stringify(added)).not.toMatch(/protectedValues|private-value/);
    vi.setSystemTime(local(7, 9));
    await new RecipeSchedules(recipes, codec).tick(true, run);
    expect(run).toHaveBeenCalledWith(recipe.id, added.schedule?.scheduleId, input.values, false);
  });

  it('drops a schedule the user refuses instead of keeping it unapproved', async () => {
    const approve = vi.fn(async () => { throw new Error('APPROVAL_DENIED'); });
    await expect(schedules.manage({ ...add, every: 'cron', at: undefined, cron: '15 9 * * 1-5' }, undefined, approve))
      .rejects.toThrow('APPROVAL_DENIED');
    expect(approve).toHaveBeenCalledWith('report', 'cron 15 9 * * 1-5');
    await expect(schedules.manage(list)).resolves.toEqual({ schedules: [] });
  });
});
