import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ReceiptJournal } from '../jobs/receipts.js';
import { z } from 'zod';
import { recipeOrigin, recordCodec, type RecipeCodec } from './store.js';
import { RecipeStore } from './store.js';
import { validateScheduledTrigger } from './webhooks.js';
import { itemErrorPolicy, recipeItems, recipeValues as values } from './jobs.js';
import { RELATIVE_DATE_HELP, relativeDates } from './relative-dates.js';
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
  // A skipped run the user has not been told about, because there was no browser to show it.
  untold: z.boolean().optional(),
  // Set while a run is under way. Still there when the daemon starts, the run was cut off.
  startedAt: z.int().optional(),
});
type Timing = z.output<typeof timing>;
type Entry = z.output<typeof entry>;
type Outcome = z.output<typeof outcome>;
type Values = z.output<typeof values>;
type RunResult = { ok: boolean; error?: string | undefined; jobId?: string; files?: string[] };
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

const WEEKDAYS = ['lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado', 'domingo'];

/** When it runs, in the words the user reads in the approval prompt. */
export function spokenTiming({ every, at, weekday, date, day, cron }: Omit<Timing, 'notify' | 'missed'>): string {
  if (every === 'cron') {
    // Found by the tester on 2026-12-24: «* * * * *» says nothing to a person. The next times do.
    const next: string[] = [];
    for (let after: number | null = Date.now(); next.length < 2;) {
      after = nextDue({ every, cron, missed: 'skip' }, after);
      if (after === null) break;
      next.push(new Date(after).toLocaleString('es-ES', { day: 'numeric', month: 'numeric', hour: '2-digit', minute: '2-digit' }));
    }
    return `próximas veces: ${next.join(' y ')}`;
  }
  if (every === 'hourly') return `cada hora, en el minuto ${at?.slice(3) ?? '00'}`;
  const days: Record<string, string> = { once: `una vez, el ${date?.split('-').reverse().join('/')}`, daily: 'cada día', weekdays: 'de lunes a viernes',
    weekly: `cada ${WEEKDAYS[(weekday ?? 1) - 1]}`, monthly: `el día ${day} de cada mes` };
  return `${days[every]} a las ${at}`;
}

const REASONS: Record<string, string> = {
  SCHEDULE_INTERRUPTED: 'se cortó a mitad; mira en la web si llegó a hacerse',
  SCHEDULE_MISSED: 'no se hizo: Browsen no estaba en marcha a su hora', NO_EXTENSION_CONNECTED: 'no se hizo: el navegador estaba cerrado',
  EXTENSION_DISCONNECTED: 'el navegador se cerró a mitad', PANIC_ACTIVE: 'Browsen está parado', APPROVAL_DENIED: 'no diste permiso a un paso',
  APPROVAL_TIMEOUT: 'nadie respondió al permiso', ACTION_NOT_ALLOWED: 'tu nivel de permisos no lo deja', FIND_NO_MATCH: 'la página ha cambiado',
  WAIT_TIMEOUT: 'la página no terminó de cargar o ha cambiado', RECIPE_NOT_FOUND: 'la tarea ya no existe',
};
const spokenError = (error = '') => REASONS[/^[A-Z][A-Z\d_]*/.exec(error)?.[0] ?? ''] ?? 'algo falló; pídele a tu agente que lo mire';

const storageError = 'SCHEDULE_STORAGE_FAILED';
const read = (path: string) => readStateFile(path, storageError);

// An approval covers the recipe as it was approved: any later edit, including a saved repair, withdraws it.
const fingerprint = (recipe: unknown) => createHash('sha256').update(JSON.stringify(recipe)).digest('hex');

function publicEntry({ values: _values, protectedValues: _protected, items: _items, protectedItems: _protectedItems, approvedRecipe: _recipe, untold: _untold, startedAt: _startedAt, dueAt, ...rest }: Entry) {
  return { ...rest, nextDue: dueAt === null ? null : new Date(dueAt).toISOString() };
}

export class RecipeSchedules {
  readonly #path: string;
  readonly #log: string;
  readonly #claims: ReceiptJournal;
  readonly #running = new Set<string>();
  /** Tasks that cannot be read. They stay in the file as they are. */
  #damaged: unknown[] = [];
  #cachedStat: string | undefined;
  #cachedEntries: Entry[] | undefined;
  readonly #since = Date.now();

  constructor(private readonly recipes: RecipeStore, private readonly codec: RecipeCodec = recipes.codec) {
    this.#claims = new ReceiptJournal(join(recipes.dir, '.schedule-claims'));
    this.#path = join(recipes.dir, '.schedules.json');
    this.#log = join(recipes.dir, '.schedule-runs.jsonl');
  }

  #read(): Entry[] {
    const stat = lstatSync(this.#path, { throwIfNoEntry: false });
    const statKey = stat ? `${stat.mtimeMs}:${stat.size}:${stat.ino}` : 'missing';
    if (this.#cachedEntries !== undefined && this.#cachedStat === statKey) return this.#cachedEntries;
    if (!stat) {
      this.#damaged = [];
      this.#cachedEntries = [];
      this.#cachedStat = statKey;
      return [];
    }
    try {
      const text = read(this.#path);
      // An empty file is damage, not a list without tasks: the next one added would erase them.
      if (!text && !existsSync(this.#path)) {
        this.#damaged = [];
        this.#cachedEntries = [];
        this.#cachedStat = statKey;
        return [];
      }
      // Found by the tester on 2026-12-25: one task with a wrong value stopped all the others.
      const all = z.array(z.unknown()).parse(JSON.parse(text)).map(raw => ({ raw, parsed: entry.safeParse(raw) }));
      this.#damaged = all.filter(({ parsed }) => !parsed.success).map(({ raw }) => raw);
      const entries = all.flatMap(({ parsed }) => parsed.success ? [parsed.data] : []);
      this.#cachedEntries = entries;
      this.#cachedStat = statKey;
      return entries;
    } catch {
      this.#cachedEntries = undefined;
      this.#cachedStat = undefined;
      throw new Error('SCHEDULE_STORAGE_FAILED');
    }
  }

  #save(entries: Entry[]): void {
    atomicWrite(this.recipes.dir, this.#path, JSON.stringify([...entries, ...this.#damaged]), storageError);
    this.#cachedEntries = undefined;
    this.#cachedStat = undefined;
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
    this.#update(entry, { last, startedAt: undefined });
  }

  /** `approve` gets a short summary of when and with what the recipe would run, and throws when the user refuses. */
  async manage(args: unknown, signal?: AbortSignal, approve?: (recipeId: string, summary: string) => Promise<boolean>) {
    const parsed = command.safeParse(args);
    if (!parsed.success) {
      if (Object(args).action === 'add' && !Object(args).recipeId) throw new Error('INVALID_SCHEDULE: recipeId: only a recorded recipe can be scheduled, not one written in the call. List them with {}, or ask the user to record one with record:"start"');
      const issue = parsed.error.issues[0];
      throw new Error(`INVALID_SCHEDULE: ${issue?.path.join('.') || 'arguments'}: ${issue?.message ?? 'invalid'}`.slice(0, 200));
    }
    const input = parsed.data;
    if (input.action === 'list') { const schedules = this.#read().map(publicEntry); return { schedules, ...(this.#damaged.length && { damaged: this.#damaged.length }) }; }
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
    // Found by the tester on 2026-12-24: "{{mes_anterior}}" reached the site as it was written, and the run counted as good.
    const given = rows.flatMap(row => params.filter(([name, param]) => !param.secret && typeof row[name] === 'string').map(([name]) => [name, row[name] as string] as const));
    const odd = given.find(([, value]) => relativeDates(value).includes('{{'));
    if (odd) throw new Error(`INVALID_SCHEDULE: values.${odd[0]}: unknown placeholder; ${RELATIVE_DATE_HELP}`);
    for (const row of rows) this.recipes.materialize(recipe, row);
    const fixedDate = when.every !== 'once' && given.some(([, value]) => /^(?:\d{4}-\d{2}(?:-\d{2})?|\d{1,2}[/.-]\d{1,2}[/.-]\d{4})$/.test(value));
    const dueAt = nextDue(when, Date.now());
    if (dueAt === null) throw new Error(when.every === 'cron' ? 'SCHEDULE_NEVER_DUE' : 'SCHEDULE_IN_PAST');
    const schedule: Entry = { ...when, recipeId, scheduleId: randomUUID(), dueAt, approved: false, ...(onError && { onError }) };
    const secret = new Set(params.filter(([name, param]) => param.secret || /password|passwd|contrase|secret|token|api[_-]?key/i.test(name))
      .map(([name]) => name));
    if ([...secret].some(name => rows.some(row => Object.hasOwn(row, name)))) {
      const plaintext = Buffer.from(JSON.stringify(items ? rows : rows[0]));
      try {
        const protectedData = recordCodec(this.codec).seal(plaintext, `schedule:${schedule.scheduleId}`).toString('base64');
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
    // which schedule they approved. On 2026-12-24: it said "recording-113a…" and not the task or its site. Secret values never reach the prompt.
    const summary = spokenTiming(when);
    const shown = items ? [`items=${rows.length}`] : Object.entries(rows[0] ?? {})
      .map(([name, value]) => {
        const today = relativeDates(String(value));
        return `${name}=${secret.has(name) ? '***' : today === String(value) ? today.slice(0, 40) : `${today.slice(0, 40)} (cambia con la fecha)`}`;
      });
    // A recording saved without a name has only a long code for an id, which tells the person nothing.
    const origin = recipeOrigin(recipe), name = recipe.description?.slice(0, 80) || (/^recording-[\da-f-]{36}$/.test(recipeId) ? `grabada en ${new URL(origin).host}` : recipeId);
    // The notification shows four lines: who gets it and what it says go first, and the menu shows it whole.
    const values = shown.join(' · ');
    schedule.approved = await approve?.(name, [values.length > 120 ? `${values.slice(0, 119)}…` : values, summary, origin.replace(/^https?:\/\//, '')].filter(Boolean).join(' · ').slice(0, 200)) ?? false;
    if (schedule.approved) schedule.approvedRecipe = fingerprint(recipe);
    if (signal?.aborted) throw new Error('CANCELLED');
    this.#save([...this.#read(), schedule]);
    return { schedule: { ...publicEntry(schedule), ...(!schedule.approved && {
      note: 'Saved, but the user did not approve it: it will run at its time and ask before each delicate step. Use action "remove" to drop it.' }),
      ...(fixedDate && { dates: `The same date goes in every run. If it should move, remove this schedule and ${RELATIVE_DATE_HELP}.` }) } };
  }

  #values(entry: Entry): Values {
    if (!entry.protectedValues) return entry.values ?? {};
    return this.#unprotect(entry.scheduleId, entry.protectedValues, values);
  }

  #unprotect<T>(id: string, data: string, schema: z.ZodType<T>): T {
    try {
      const plaintext = recordCodec(this.codec).unseal(Buffer.from(data, 'base64'), `schedule:${id}`);
      try {
        return schema.parse(JSON.parse(plaintext.toString('utf8')));
      } finally {
        plaintext.fill(0);
      }
    } catch {
      throw new Error('SCHEDULE_SECRET_UNAVAILABLE');
    }
  }

  /** The task as the person knows it. The code of a recording without a name says nothing. */
  async name(recipeId: string): Promise<string | undefined> {
    const description = await this.recipes.load(recipeId).then(recipe => recipe.description, () => undefined);
    return description?.slice(0, 80) || (recipeId.startsWith('recording-') ? undefined : recipeId);
  }

  /** What the browser notification says: the task by its name, what it left in Downloads and, in plain words, why it did not finish. */
  async told(recipeId: string, { ok, error, files, jobId }: RunResult): Promise<{ recipeId: string; ok: boolean }> {
    const name = await this.name(recipeId) ?? recipeId;
    const left = ok && files?.length ? ` · En Descargas: ${files.slice(0, 2).join(', ')}${files.length > 2 ? ` y ${files.length - 2} más` : ''}` : '';
    return { recipeId: `${name}${left}${ok ? '' : ` (${error === 'SCHEDULE_INTERRUPTED' && jobId ? 'se cortó a mitad; pide a tu agente que siga donde quedó' : spokenError(error)})`}`.slice(0, 200), ok };
  }

  /** The batch an interrupted run had started, so that it can go on where it was. */
  #jobOf({ recipeId, startedAt = 0, items, protectedItems }: Entry): string | undefined {
    if (!items && !protectedItems) return;
    try {
      return readdirSync(this.recipes.dir).flatMap(name => {
        const id = /^\.job-([0-9a-f-]{36})\.json$/i.exec(name)?.[1], path = join(this.recipes.dir, name);
        const born = id ? statSync(path).birthtimeMs || statSync(path).mtimeMs : 0;
        if (!id || born < startedAt - 1000) return [];
        const job = JSON.parse(read(path)) as { recipeId?: unknown; space?: unknown };
        return job.recipeId === recipeId && String(job.space).startsWith('programada ') ? [{ id, born }] : [];
      }).sort((a, b) => a.born - b.born)[0]?.id;
    } catch { return undefined; }
  }

  async tick(available: boolean, run: Run, notify?: Notify, skipped?: Notify): Promise<void> {
    const entries = this.#read();
    if (!entries.length) return;
    const now = Date.now();
    await Promise.all(entries.map(async entry => {
      const { scheduleId, dueAt } = entry;
      // Found by the tester on 2026-12-24: a run cut off after its payment left no trace, and the last one looked fine.
      if (entry.startedAt !== undefined && !this.#running.has(scheduleId)) {
        const jobId = this.#jobOf(entry), cut = { ok: false, error: 'SCHEDULE_INTERRUPTED', ...(jobId && { jobId }) };
        this.#record(entry, cut, 'Interrupted: unknown outcome.');
        skipped?.(entry.recipeId, cut);
        entry.last = { time: new Date().toISOString(), recipeId: entry.recipeId, ...cut, summary: '' };
        if (entry.notify !== 'never') { this.#update(entry, { untold: true }); entry.untold = true; }
      }
      if (available && entry.untold) {
        this.#update(entry, { untold: false });
        notify?.(entry.recipeId, { ok: false, error: entry.last?.error === 'SCHEDULE_INTERRUPTED' ? entry.last.error : 'SCHEDULE_MISSED', ...(entry.last?.jobId && { jobId: entry.last.jobId }) });
      }
      if (dueAt === null || dueAt > now || this.#running.has(scheduleId)) return;
      const offline = !available;
      if (offline && entry.missed === 'run') {
        if (entry.last?.error !== 'NO_EXTENSION_CONNECTED') {
          this.#record(entry, { ok: false, error: 'NO_EXTENSION_CONNECTED' }, 'Waiting for browser.');
        }
        return;
      }
      // The browser may be starting, or its worker reconnecting.
      if (offline && now - dueAt < 2 * minute) return;
      const missed = offline || now - dueAt >= 2 * minute;
      const decision = validateScheduledTrigger({
        id: scheduleId, dueAt, missedWhileSleeping: missed,
        missedPolicy: entry.missed === 'run' ? 'reschedule' : 'skip',
      }, now, {
        claim: key => {
          // Persist the claim before dispatch. Restarting cannot replay this occurrence.
          if (!this.#read().some(item => item.scheduleId === scheduleId && item.dueAt === dueAt)) return false;
          // The exclusive journal slot also fences another daemon racing the same window.
          let fresh: boolean;
          try {
            ({ fresh } = this.#claims.prepare({ sessionId: 'schedule', jobId: scheduleId, actionId: key }, { dueAt }));
          } catch (error) {
            if (error instanceof Error && 'code' in error && error.code === 'EEXIST') return false;
            throw new Error(storageError);
          }
          this.#update(entry, { dueAt: nextDue(entry, now) });
          return fresh;
        },
      });
      if (decision === 'skip') {
        // Due before this process started: Browsen itself was off, whatever the browser does now.
        const error = offline && dueAt >= this.#since ? 'NO_EXTENSION_CONNECTED' : 'SCHEDULE_MISSED';
        this.#record(entry, { ok: false, error }, 'Skipped occurrence.');
        skipped?.(entry.recipeId, { ok: false, error });
        // Nobody would know it did not happen. Without a browser, it is told when one comes back.
        if (entry.notify !== 'never') {
          if (offline) this.#update(entry, { untold: true });
          else notify?.(entry.recipeId, { ok: false, error });
        }
      }
      if (decision !== 'run' && decision !== 'reschedule') return;
      this.#running.add(scheduleId);
      this.#update(entry, { startedAt: now });
      try {
        let result: RunResult;
        try {
          const items = entry.protectedItems ? this.#unprotect(entry.scheduleId, entry.protectedItems, recipeItems) : entry.items;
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

/** What is wrong with the file of scheduled tasks: nothing, some tasks that will not run, or the whole file. */
export async function scheduleDamage(recipes = new RecipeStore()): Promise<{ path: string; tasks: number | 'all' }> {
  const path = join(recipes.dir, '.schedules.json');
  return new RecipeSchedules(recipes).manage({ action: 'list' }).then(result => ({ path, tasks: 'damaged' in result && result.damaged || 0 }), () => ({ path, tasks: 'all' as const }));
}
