import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { relativeDates, unknownDate } from '../src/recipes/relative-dates.js';
import { nextDue, RecipeSchedules, spokenTiming } from '../src/recipes/schedules.js';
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
    run.mockClear();
    vi.useFakeTimers();
    vi.setSystemTime(local(7, 8));
    schedules = new RecipeSchedules(recipes);
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  // Found by the tester on 2026-12-25: one damaged task stopped all the others.
  it('runs the good tasks next to a damaged one and keeps it in the file', async () => {
    await schedules.manage(add, undefined, async () => true);
    const path = join(dir, '.schedules.json'), broken = { scheduleId: 'rota', every: 'nunca' };
    await writeFile(path, JSON.stringify([broken, ...JSON.parse(await readFile(path, 'utf8'))]));
    expect(await schedules.manage({ action: 'list' })).toMatchObject({ damaged: 1, schedules: [{ recipeId: 'report' }] });
    vi.setSystemTime(local(7, 9));
    await schedules.tick(true, run);
    expect(run).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(path, 'utf8'))).toContainEqual(broken);
  });

  it('names the task in the permission, never the code of a recording', async () => {
    const approve = vi.fn(async () => false), id = 'recording-113a327f-f005-4fd7-a7fa-00eb32f46732';
    vi.mocked(recipes.load).mockResolvedValue({ ...recipe, id });
    await schedules.manage({ ...add, recipeId: id }, undefined, approve);
    expect(approve).toHaveBeenLastCalledWith('grabada en example.test', 'cada día a las 09:00 · example.test');
    vi.mocked(recipes.load).mockResolvedValue({ ...recipe, id, description: 'Mirar precios' });
    await schedules.manage({ ...add, recipeId: id }, undefined, approve);
    expect(approve).toHaveBeenLastCalledWith('Mirar precios', 'cada día a las 09:00 · example.test');
  });

  it('keeps an approval only for the recipe as it was approved', async () => {
    const approve = vi.fn(async () => true);
    const added = await schedules.manage(add, undefined, approve);
    expect(approve).toHaveBeenCalledWith('report', 'cada día a las 09:00 · example.test');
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
      [{ at: '25:00' }, 'INVALID_SCHEDULE: at:'], [{ recipeId: undefined, recipe: {} }, 'only a recorded recipe can be scheduled'],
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

  it('moves the dates of its values, refuses unknown ones and warns about a fixed one', async () => {
    vi.mocked(recipes.load).mockResolvedValue({ ...recipe, params: { mes: { type: 'string', required: true } } } as never);
    await expect(schedules.manage({ ...add, values: { mes: '{{mes_anterior}}' } })).rejects.toThrow('{{today-1m:yyyy-MM}}');
    const approve = vi.fn(async () => true);
    expect(await schedules.manage({ ...add, values: { mes: '{{today-1m:yyyy-MM}}' } }, undefined, approve)).not.toHaveProperty('schedule.dates');
    expect(approve).toHaveBeenLastCalledWith('report', expect.stringContaining('mes=2026-11 (cambia con la fecha)'));
    expect(await schedules.manage({ ...add, values: { mes: '2026-11' } })).toHaveProperty('schedule.dates');
  });

  it('tells a skipped run, at once or when the browser comes back', async () => {
    await schedules.manage(add);
    const notify = vi.fn();
    vi.setSystemTime(local(7, 9, 3));
    await schedules.tick(false, run, notify);
    expect(notify).not.toHaveBeenCalled();
    await schedules.tick(true, run, notify);
    await schedules.tick(true, run, notify);
    expect(notify.mock.calls).toEqual([['report', { ok: false, error: 'SCHEDULE_MISSED' }]]);
    vi.setSystemTime(local(8, 9, 3));
    const skipped = vi.fn();
    await schedules.tick(true, run, notify, skipped);
    expect(skipped.mock.calls).toEqual([['report', { ok: false, error: 'SCHEDULE_MISSED' }]]);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
    expect(await schedules.told('report', { ok: true, files: ['a.pdf', 'b.pdf', 'c.pdf'] })).toEqual({ recipeId: expect.stringContaining('En Descargas: a.pdf, b.pdf y 1 más'), ok: true });
    expect(await schedules.told('report', { ok: false, error: 'FIND_NO_MATCH: private page data' })).toEqual({ recipeId: expect.stringMatching(/ \(la página ha cambiado\)$/), ok: false });
  });

  it('records a disconnected browser once, then applies each missed policy', async () => {
    const once = { ...add, every: 'once', date: '2026-12-07' };
    await schedules.manage(once);
    await schedules.manage({ ...once, missed: 'run' });
    vi.setSystemTime(local(7, 9));
    await schedules.tick(false, run);
    // The browser gets two minutes to come back.
    expect(await schedules.manage(list)).toMatchObject({ schedules: [{ nextDue: local(7, 9).toISOString() }, {}] });
    vi.setSystemTime(local(7, 9, 2));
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

  it('says that a run was missed when Browsen itself was off at its time', async () => {
    await schedules.manage(add);
    vi.setSystemTime(local(7, 9, 30));
    schedules = new RecipeSchedules(recipes);
    await schedules.tick(false, run);
    expect(await schedules.manage(list)).toMatchObject({ schedules: [{ last: { ok: false, error: 'SCHEDULE_MISSED' } }] });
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
    expect(approve).toHaveBeenCalledWith('report', 'pin=*** · cada día a las 09:00 · example.test');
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
    expect(approve).toHaveBeenCalledWith('report', expect.stringMatching(/^próximas veces: .*9:15 y .*9:15 · example\.test$/));
    await expect(schedules.manage(list)).resolves.toEqual({ schedules: [] });
  });

  it('avoids reading .schedules.json on idle ticks when missing or unchanged', async () => {
    const storage = await import('../src/recipes/storage.js');
    const readSpy = vi.spyOn(storage, 'readStateFile');
    try {
      await schedules.tick(true, run);
      await schedules.tick(true, run);
      expect(readSpy).not.toHaveBeenCalled();

      await schedules.manage(add);
      readSpy.mockClear();
      await schedules.tick(true, run);
      expect(readSpy).toHaveBeenCalledTimes(1);
      await schedules.tick(true, run);
      await schedules.tick(true, run);
      expect(readSpy).toHaveBeenCalledTimes(1);
    } finally {
      readSpy.mockRestore();
    }
  });
});

// Found by the tester on 2026-12-24: the approval prompt said "daily 09:00" in English.
it('says when a recipe runs in plain words', () => {
  expect(spokenTiming({ every: 'hourly', at: '00:05' })).toBe('cada hora, en el minuto 05');
  expect(spokenTiming({ every: 'weekdays', at: '08:00' })).toBe('de lunes a viernes a las 08:00');
  expect(spokenTiming({ every: 'weekly', weekday: 7, at: '10:00' })).toBe('cada domingo a las 10:00');
  expect(spokenTiming({ every: 'monthly', day: 31, at: '10:00' })).toBe('el día 31 de cada mes a las 10:00');
  expect(spokenTiming({ every: 'once', date: '2026-12-07', at: '09:00' })).toBe('una vez, el 07/12/2026 a las 09:00');
});

it.each([
  ['{{today}}', '2026-03-31'], ['{{today-1m:yyyy-MM}}', '2026-02'], ['{{today-1m}}', '2026-02-28'], ['{{month_end-1m:dd/MM/yyyy}}', '28/02/2026'],
  ['{{today-1m:yyyy-MM-01}}', '2026-02-01'], ['{{today+1d:dd de MM}}', '01 de 04'], ['{{ today - 1y : yy }}', '25'], ['Hola {{nombre}}', 'Hola {{nombre}}'],
  ['{{today-1m:YYYY-MM}}', '2026-02'], ['{{TODAY-1m:mm/yyyy}}', '02/2026'], ['{{today:dd de MM de yyyy}}', '31 de 03 de 2026'],
])('reads %s as %s on 31 March', (text, date) => { expect(relativeDates(text, new Date(2026, 2, 31, 10))).toBe(date); });

it.each(['{{today-1m', '{{today}}}', '{{{today}}}', '{{today:d MMM}}', '{{today-1x}}', '{{ayer}}', ' {{ ayer }} '])('does not take %s for a date', text => {
  expect(unknownDate(relativeDates(text))).toBe(true);
});
it.each(['Hola {{nombre}}', '{{today}}', 'a {{today-1m:yyyy-MM}} b', '{"a":1}'])('lets %s through', text => {
  expect(unknownDate(relativeDates(text))).toBe(false);
});
