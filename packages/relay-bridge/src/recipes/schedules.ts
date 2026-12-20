import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { createDpapiCodec, type SecretCodec } from '../security/dpapi.js';
import type { RecipeStore } from './store.js';
import { validateScheduledTrigger } from './webhooks.js';
import { itemErrorPolicy, recipeItems, recipeValues as values } from './jobs.js';
import { atomicWrite, readStateFile } from './storage.js';

const minute = 60_000;
const timing = z.strictObject({
  every: z.enum(['once', 'hourly', 'daily', 'weekdays', 'weekly', 'monthly', 'cron']),
  at: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/).optional(),
  weekday: z.int().min(1).max(7).optional(),
  date: z.iso.date().optional(),
  // Day of the month; a shorter month runs on its last day.
  day: z.int().min(1).max(31).optional(),
  // Five fields in local time: minute hour day-of-month month day-of-week.
  cron: z.string().max(100).optional(),
  missed: z.enum(['skip', 'run']).default('skip'),
  // Browser notification when a run ends.
  notify: z.enum(['always', 'errors', 'never']).default('errors'),
});
const add = timing.extend({
  action: z.literal('add'), recipeId: z.string(), values: values.optional(),
  items: recipeItems.optional(), onError: itemErrorPolicy.optional(),
});
const command = z.discriminatedUnion('action', [
  add, z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('remove'), scheduleId: z.uuid() }),
]);
const outcome = z.strictObject({
  time: z.iso.datetime(), recipeId: z.string(), ok: z.boolean(),
  error: z.string().optional(), summary: z.string(), jobId: z.uuid().optional(),
});
const entry = timing.extend({
  scheduleId: z.uuid(), recipeId: z.string(), dueAt: z.int().nullable(),
  approved: z.boolean().default(false), approvedRecipe: z.string().optional(),
  values: values.optional(), protectedValues: z.string().optional(), last: outcome.optional(),
  items: recipeItems.optional(), protectedItems: z.string().optional(), onError: itemErrorPolicy.optional(),
});
const state = z.array(entry);
type Timing = z.output<typeof timing>;
type Entry = z.output<typeof entry>;
type Outcome = z.output<typeof outcome>;
type Values = z.output<typeof values>;
type RunResult = { ok: boolean; error?: string | undefined; jobId?: string };
export type Batch = { items: z.infer<typeof recipeItems>; onError?: z.infer<typeof itemErrorPolicy> | undefined };
type Run = (recipeId: string, scheduleId: string, values: Values, approved: boolean, batch?: Batch) => Promise<RunResult>;
type Notify = (recipeId: string, result: RunResult) => void;

function cronField(text: string, min: number, max: number): number[] | null {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(?:(\*)|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) return null;
    const [, all, start, end, every] = match;
    const step = every === undefined ? 1 : Number(every);
    const from = all ? min : Number(start);
    const to = all || (every !== undefined && end === undefined) ? max : end === undefined ? from : Number(end);
    if (step < 1 || from < min || to > max || from > to) return null;
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return [...values].sort((a, b) => a - b);
}

export function parseCron(expression: string) {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [minute, hour, day, month, weekday] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]]
    .map(([min, max], index) => cronField(fields[index]!, min!, max!));
  if (!minute || !hour || !day || !month || !weekday) return null;
  // 7 is Sunday too. With both day fields restricted, either one matches, as in cron.
  return { minute, hour, day, month, weekday: weekday.map(value => value % 7), anyDay: fields[2] === '*', anyWeekday: fields[4] === '*' };
}

function nextCron(expression: string, after: number): number | null {
  const cron = parseCron(expression);
  if (!cron) return null;
  const start = new Date(after);
  // Four years and a day reach every 29 February.
  for (let offset = 0; offset <= 1462; offset++) {
    const date = new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset, 12);
    const y = date.getFullYear(), m = date.getMonth(), d = date.getDate();
    if (!cron.month.includes(m + 1)) continue;
    const byDay = cron.day.includes(d), byWeekday = cron.weekday.includes(date.getDay());
    if (!(cron.anyDay ? byWeekday : cron.anyWeekday ? byDay : byDay || byWeekday)) continue;
    for (const hour of cron.hour) {
      for (const minute of cron.minute) {
        const due = new Date(y, m, d, hour, minute);
        // Skip a time that the spring DST change leaves out.
        if (due.getHours() === hour && due.getTime() > after) return due.getTime();
      }
    }
  }
  return null;
}

/** Search in local calendar units so DST cannot shift a recurring wall-clock time. */
export function nextDue({ every, at = '00:00', weekday, date, day: monthDay, cron }: Omit<Timing, 'notify'>, after: number): number | null {
  if (every === 'cron') return cron ? nextCron(cron, after) : null;
  const [hour = 0, minutes = 0] = at.split(':').map(Number);
  if (every === 'once') {
    if (!date) return null;
    const due = new Date(`${date}T${at}:00`).getTime();
    return due > after ? due : null;
  }
  const local = new Date(after);
  const y = local.getFullYear(), m = local.getMonth(), d = local.getDate();
  if (every === 'hourly') {
    for (let offset = 0; offset <= 48; offset++) {
      const nominal = new Date(Date.UTC(y, m, d, local.getHours() + offset, minutes));
      const due = new Date(y, m, d, local.getHours() + offset, minutes);
      // Skip a missing spring hour. The Date constructor chooses the first repeated hour.
      if (due.getHours() === nominal.getUTCHours() && due.getTime() > after) return due.getTime();
    }
    return null;
  }
  if (every === 'monthly') {
    for (let offset = 0; offset <= 12; offset++) {
      const last = new Date(y, m + offset + 1, 0).getDate();
      const due = new Date(y, m + offset, Math.min(monthDay ?? 1, last), hour, minutes).getTime();
      if (due > after) return due;
    }
    return null;
  }
  for (let offset = 0; offset <= 7; offset++) {
    const day = new Date(y, m, d + offset, 12).getDay() || 7;
    if ((every === 'weekdays' && day > 5) || (every === 'weekly' && day !== weekday)) continue;
    const due = new Date(y, m, d + offset, hour, minutes).getTime();
    if (due > after) return due;
  }
  return null;
}

const storageError = 'SCHEDULE_STORAGE_FAILED';
const read = (path: string) => readStateFile(path, storageError);

// An approval covers the recipe as it was approved: any later edit, including a saved repair, withdraws it.
const fingerprint = (recipe: unknown) => createHash('sha256').update(JSON.stringify(recipe)).digest('hex');

function publicEntry({ values: _values, protectedValues: _protected, items: _items, protectedItems: _protectedItems, approvedRecipe: _recipe, dueAt, ...rest }: Entry) {
  return { ...rest, nextDue: dueAt === null ? null : new Date(dueAt).toISOString() };
}

export class RecipeSchedules {
  readonly #path: string;
  readonly #log: string;
  #entries?: Entry[];
  readonly #running = new Set<string>();

  constructor(private readonly recipes: RecipeStore, private readonly codec = (): SecretCodec => createDpapiCodec()) {
    this.#path = join(recipes.dir, '.schedules.json');
    this.#log = join(recipes.dir, '.schedule-runs.jsonl');
  }

  #read(): Entry[] {
    try {
      return this.#entries ??= state.parse(JSON.parse(read(this.#path) || '[]'));
    } catch {
      throw new Error('SCHEDULE_STORAGE_FAILED');
    }
  }

  #save(entries: Entry[]): void {
    atomicWrite(this.recipes.dir, this.#path, JSON.stringify(entries), storageError);
    this.#entries = entries;
  }

  #update(entry: Entry, fields: Partial<Entry>): void {
    const entries = this.#read();
    if (entries.some(item => item.scheduleId === entry.scheduleId)) {
      this.#save(entries.map(item => item.scheduleId === entry.scheduleId ? { ...item, ...fields } : item));
    }
  }

  #record(entry: Entry, result: RunResult, summary: string): void {
    // Keep only codes and fixed summaries. Browser content and recipe values never enter the log.
    const code = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)(?::|$)/.exec(result.error ?? '')?.[1];
    const error = result.ok ? undefined : code && code.length <= 64 ? code : 'RECIPE_RUN_FAILED';
    const last = { time: new Date().toISOString(), recipeId: entry.recipeId, ok: result.ok,
      ...(error && { error }), ...(result.jobId && { jobId: result.jobId }), summary };
    const lines = read(this.#log).trimEnd().split('\n').filter(Boolean).slice(-499);
    atomicWrite(this.recipes.dir, this.#log, [...lines, JSON.stringify(last)].join('\n') + '\n', storageError);
    this.#update(entry, { last });
  }

  /** `approve` gets a short summary of when and with what the recipe would run, and throws when the user refuses. */
  async manage(args: unknown, signal?: AbortSignal, approve?: (recipeId: string, summary: string) => Promise<boolean>) {
    const parsed = command.safeParse(args);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new Error(`INVALID_SCHEDULE: ${issue?.path.join('.') || 'arguments'}: ${issue?.message ?? 'invalid'}`.slice(0, 200));
    }
    const input = parsed.data;
    if (input.action === 'list') return { schedules: this.#read().map(publicEntry) };
    if (input.action === 'remove') {
      const entries = this.#read();
      const remaining = entries.filter(entry => entry.scheduleId !== input.scheduleId);
      if (remaining.length === entries.length) throw new Error('SCHEDULE_NOT_FOUND');
      this.#save(remaining);
      return { removed: true };
    }
    const { action: _action, recipeId, values: supplied, items, onError, ...when } = input;
    // Found by the tester on 2026-12-17: a bare INVALID_SCHEDULE did not say which field was wrong.
    const pair = (every: string, field: string, given: boolean) => when.every === every ? !given && `every:"${every}" needs ${field}`
      : given && `${field} only goes with every:"${every}"`;
    const problem = items && supplied ? 'values and items cannot go together' : !items && onError ? 'onError only goes with items'
      : pair('once', 'date', when.date !== undefined) || pair('weekly', 'weekday', when.weekday !== undefined)
      || pair('monthly', 'day', when.day !== undefined) || pair('cron', 'cron', when.cron !== undefined)
      || (when.every === 'cron' ? when.at !== undefined && 'every:"cron" takes the time inside cron, not at'
        : when.at === undefined && `every:"${when.every}" needs at (HH:MM)`)
      || (when.cron !== undefined && !parseCron(when.cron)
        && 'cron needs five fields (minute 0-59, hour 0-23, day 1-31, month 1-12, weekday 0-7) with *, lists, ranges or steps');
    if (problem) throw new Error(`INVALID_SCHEDULE: ${problem}`);
    const recipe = await this.recipes.load(recipeId);
    if (signal?.aborted) throw new Error('CANCELLED');
    const params = Object.entries(recipe.params ?? {});
    const rows = (items ?? [supplied ?? {}]).map(row => Object.fromEntries(params.filter(([name]) => Object.hasOwn(row, name))
      .map(([name]) => [name, row[name]!])));
    for (const row of rows) this.recipes.materialize(recipe, row);
    const dueAt = nextDue(when, Date.now());
    if (dueAt === null) throw new Error(when.every === 'cron' ? 'SCHEDULE_NEVER_DUE' : 'SCHEDULE_IN_PAST');
    const schedule: Entry = { ...when, recipeId, scheduleId: randomUUID(), dueAt, approved: false, ...(onError && { onError }) };
    const secret = new Set(params.filter(([name, param]) => param.secret || /password|passwd|contrase|secret|token|api[_-]?key/i.test(name))
      .map(([name]) => name));
    if ([...secret].some(name => rows.some(row => Object.hasOwn(row, name)))) {
      const plaintext = Buffer.from(JSON.stringify(items ? rows : rows[0]));
      try {
        const protectedData = this.codec().protect(plaintext).toString('base64');
        if (items) schedule.protectedItems = protectedData;
        else schedule.protectedValues = protectedData;
      } catch {
        throw new Error('SECRET_NOT_SCHEDULABLE');
      } finally {
        plaintext.fill(0);
      }
    } else if (items) schedule.items = rows;
    else schedule.values = rows[0];
    // Found by the final tester on 2026-12-18: two prompts for the same recipe looked the same, so the user could not tell
    // which schedule they approved. Secret values never reach the prompt.
    const summary = [when.every, when.date, when.weekday, when.day, when.at, when.cron].filter(part => part !== undefined).join(' ');
    const given = items ? [`items=${rows.length}`] : Object.entries(rows[0] ?? {})
      .map(([name, value]) => `${name}=${secret.has(name) ? '***' : String(value).slice(0, 40)}`);
    schedule.approved = await approve?.(recipeId, [summary, ...given].join(' · ').slice(0, 200)) ?? false;
    if (schedule.approved) schedule.approvedRecipe = fingerprint(recipe);
    if (signal?.aborted) throw new Error('CANCELLED');
    this.#save([...this.#read(), schedule]);
    return { schedule: publicEntry(schedule) };
  }

  #values(entry: Entry): Values {
    if (!entry.protectedValues) return entry.values ?? {};
    return this.#unprotect(entry.protectedValues, values);
  }

  #unprotect<T>(data: string, schema: z.ZodType<T>): T {
    try {
      const plaintext = this.codec().unprotect(Buffer.from(data, 'base64'));
      try {
        return schema.parse(JSON.parse(plaintext.toString('utf8')));
      } finally {
        plaintext.fill(0);
      }
    } catch {
      throw new Error('SCHEDULE_SECRET_UNAVAILABLE');
    }
  }

  async tick(available: boolean, run: Run, notify?: Notify): Promise<void> {
    const now = Date.now();
    await Promise.all(this.#read().map(async entry => {
      const { scheduleId, dueAt } = entry;
      if (dueAt === null || dueAt > now || this.#running.has(scheduleId)) return;
      const offline = !available;
      if (offline && entry.missed === 'run') {
        if (entry.last?.error !== 'NO_EXTENSION_CONNECTED') {
          this.#record(entry, { ok: false, error: 'NO_EXTENSION_CONNECTED' }, 'Waiting for browser.');
        }
        return;
      }
      const missed = offline || now - dueAt >= minute;
      const decision = validateScheduledTrigger({
        id: scheduleId, dueAt, missedWhileSleeping: missed,
        missedPolicy: entry.missed === 'run' ? 'reschedule' : 'skip',
      }, now, {
        claim: () => {
          // Persist the claim before dispatch. Restarting cannot replay this occurrence.
          if (!this.#read().some(item => item.scheduleId === scheduleId && item.dueAt === dueAt)) return false;
          this.#update(entry, { dueAt: nextDue(entry, now) });
          return true;
        },
      });
      if (decision === 'skip') {
        const error = offline ? 'NO_EXTENSION_CONNECTED' : 'SCHEDULE_MISSED';
        this.#record(entry, { ok: false, error }, 'Skipped occurrence.');
      }
      if (decision !== 'run' && decision !== 'reschedule') return;
      this.#running.add(scheduleId);
      try {
        let result: RunResult;
        try {
          const items = entry.protectedItems ? this.#unprotect(entry.protectedItems, recipeItems) : entry.items;
          const approved = entry.approved && entry.approvedRecipe === fingerprint(await this.recipes.load(entry.recipeId));
          result = items ? await run(entry.recipeId, scheduleId, {}, approved, { items, onError: entry.onError })
            : await run(entry.recipeId, scheduleId, this.#values(entry), approved);
        } catch (error) {
          result = { ok: false, error: error instanceof Error ? error.message : undefined };
        }
        this.#record(entry, result, result.ok ? 'Recipe completed.'
          : result.error === 'HANDOVER_REQUIRED' ? 'User action requested.' : 'Recipe did not complete.');
        // A run that needs the user already showed its own notification.
        if (entry.notify === 'always' || (entry.notify === 'errors' && !result.ok && result.error !== 'HANDOVER_REQUIRED')) {
          notify?.(entry.recipeId, result);
        }
      } finally {
        this.#running.delete(scheduleId);
      }
    }));
  }
}
