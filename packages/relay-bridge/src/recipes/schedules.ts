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
  every: z.enum(['once', 'hourly', 'daily', 'weekdays', 'weekly']),
  at: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  weekday: z.int().min(1).max(7).optional(),
  date: z.iso.date().optional(),
  missed: z.enum(['skip', 'run']).default('skip'),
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

/** Search in local calendar units so DST cannot shift a recurring wall-clock time. */
export function nextDue({ every, at, weekday, date }: Timing, after: number): number | null {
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

  async manage(args: unknown, signal?: AbortSignal, approve?: (recipeId: string) => Promise<boolean>) {
    const parsed = command.safeParse(args);
    if (!parsed.success) throw new Error('INVALID_SCHEDULE');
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
    if ((items && supplied) || (!items && onError)) throw new Error('INVALID_SCHEDULE');
    if ((when.every === 'once') !== (when.date !== undefined) ||
        (when.every === 'weekly') !== (when.weekday !== undefined)) throw new Error('INVALID_SCHEDULE');
    const recipe = await this.recipes.load(recipeId);
    if (signal?.aborted) throw new Error('CANCELLED');
    const params = Object.entries(recipe.params ?? {});
    const rows = (items ?? [supplied ?? {}]).map(row => Object.fromEntries(params.filter(([name]) => Object.hasOwn(row, name))
      .map(([name]) => [name, row[name]!])));
    for (const row of rows) this.recipes.materialize(recipe, row);
    const dueAt = nextDue(when, Date.now());
    if (dueAt === null) throw new Error('SCHEDULE_IN_PAST');
    const schedule: Entry = { ...when, recipeId, scheduleId: randomUUID(), dueAt, approved: false, ...(onError && { onError }) };
    if (params.some(([name, param]) => (param.secret || /password|passwd|contrase|secret|token|api[_-]?key/i.test(name)) &&
        rows.some(row => Object.hasOwn(row, name)))) {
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
    schedule.approved = await approve?.(recipeId) ?? false;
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

  async tick(available: boolean, run: Run): Promise<void> {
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
      }, () => {});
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
      } finally {
        this.#running.delete(scheduleId);
      }
    }));
  }
}
