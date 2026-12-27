import { randomUUID } from 'node:crypto';
import { readdirSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { JobRunner, type Reservation } from '../jobs/runner.js';
import { ReceiptJournal } from '../jobs/receipts.js';
import { z } from 'zod';
import { recordCodec, type RecipeCodec, privateDefaults } from './store.js';
import { atomicWrite, durableAppend, readStateFile } from './storage.js';
import { originFailure, type Playback } from './playback.js';
import { persistedRecipeSchema, type Recipe, type RecipeStore } from './store.js';

export const recipeValues = z.record(z.string(), z.union([z.string(), z.number()]));
export const recipeItems = z.array(recipeValues).min(1).max(500);
const jobItems = z.array(recipeValues).min(1).max(5000);
export const itemErrorPolicy = z.enum(['stop', 'skip']);
type Items = z.infer<typeof recipeItems>;
const failedItem = z.object({
  item: z.int().nonnegative(), error: z.string(), step: z.int().nullable(), attempts: z.int().nonnegative(),
});
const batchOptions = z.object({
  planId: z.string(), origin: z.string(), rows: z.array(z.int()), summary: z.string(),
  paceMs: z.int().nonnegative(), idempotent: z.boolean(),
});
const outcomeSchema = z.object({ status: z.enum(['ok', 'failed']), error: z.string().nullable(), attempts: z.int() });
const jobSchema = z.strictObject({
  recipeId: z.string(), space: z.string(), browser: z.string().optional(),
  snapshot: z.union([z.boolean(), z.literal('diff'), z.literal('full')]),
  onError: itemErrorPolicy,
  status: z.enum(['running', 'done', 'stopped', 'waiting']),
  done: z.int().nonnegative(), total: z.int().min(1).max(5000), ok: z.int().nonnegative(),
  failed: z.array(failedItem).max(50), attempts: z.int().nonnegative(),
  items: jobItems.optional(), protectedItems: z.string().optional(),
  inFlight: z.boolean().optional(), dispatchId: z.uuid().optional(),
  recipe: persistedRecipeSchema.optional(), batch: batchOptions.optional(),
  outcomes: z.array(outcomeSchema).max(5000).optional(),
  // What each element takes, measured as it goes.
  eachMs: z.number().nonnegative().optional(),
  resumeAt: z.int().optional(), limits: z.int().optional(), reason: z.string().optional(),
  // Grows with every save, so lines older than the whole file are never applied over it.
  seq: z.int().optional(),
});
type Job = z.infer<typeof jobSchema>;
type JobOptions = Pick<Job, 'space' | 'browser' | 'snapshot' | 'onError' | 'recipe' | 'batch'>;
type Run = ((job: Job, values: Items[number], tabId: number | undefined, beforeDispatch: () => void) => Promise<Playback>)
  // Closes the tabs a finished batch showed private rows in, so their addresses never reach the agent.
  & { asking?: () => boolean; closeTabs?: (tabIds: number[]) => Promise<void> };
const jobFile = /^\.job-([0-9a-f-]{36})\.json$/i;
const maxRetainedJobs = 64;
const jobRetentionMs = 7 * 86400_000;

export const usualElementMs = 600;
const publicStatus = ({ status, done, total, ok, failed, attempts, batch, resumeAt, eachMs = usualElementMs, reason: noted }: Job, asking = false) => {
  // Found by the tester on 2026-12-25: a batch cut while it waited for the user still asked for an approval nobody could give.
  const reason = noted === 'WAITING_FOR_USER_APPROVAL' && status !== 'running' ? undefined : noted;
  return {
  status, done, total, ok, failed, attempts, ...(batch && { etaMin: Math.ceil((total - done) * (batch.paceMs + eachMs) / 60_000) }),
  ...((asking || reason === 'WAITING_FOR_USER_APPROVAL') && { waitingFor: 'approval' }),
  ...(resumeAt && { resumeAt: new Date(resumeAt).toISOString() }), ...(reason && { reason }),
  ...(batch && status === 'stopped' && { next: reason === 'APPROVAL_DENIED'
    ? 'The user refused this batch in the browser. Do not repeat it unless they ask for it.'
    : 'Resolve the interruption and call browsen_recipe_run with jobId and resume: true.' }),
  ...(reason === 'WAITING_FOR_USER_APPROVAL' && { next: 'The user must approve the batch in the browser notification or tab card; call again with jobId and wait.' }),
  };
};
const errorCode = (error?: string) => /^(?:[A-Z][A-Z0-9_]{1,63}|net::ERR_[A-Z_]{1,48})(?::|$)/.exec(error ?? '')?.[0]
  .replace(/:$/, '') ?? 'RECIPE_RUN_FAILED';

export class RecipeJobs {
  readonly #active = new Map<string, { job: Job; asking?: (() => boolean) | undefined; settled: Promise<void>; notify: Set<() => void> }>();

  readonly #journal: ReceiptJournal;

  constructor(private readonly recipes: RecipeStore, private readonly codec: RecipeCodec = recipes.codec,
    private readonly runner = new JobRunner()) {
    this.#journal = new ReceiptJournal(join(recipes.dir, '.receipts'));
    this.#prune();
    void this.#journal.prune().catch(() => undefined);
  }

  #path(id: string) { return join(this.recipes.dir, `.job-${id}.json`); }
  #steps(id: string) { return join(this.recipes.dir, `.job-${id}.steps`); }

  #prune() {
    const cutoff = Date.now() - jobRetentionMs;
    let capacity = maxRetainedJobs;
    const state: { path: string; updated: number }[] = [];
    try {
      for (const entry of readdirSync(this.recipes.dir, { withFileTypes: true })) {
        if (entry.name === '.receipts') capacity--;
        const left = /^\.job-([0-9a-f-]{36})\.steps$/i.exec(entry.name)?.[1];
        if (entry.isFile() && left && !this.#active.has(left) && !statSync(this.#path(left), { throwIfNoEntry: false })) rmSync(join(this.recipes.dir, entry.name), { force: true });
        const id = jobFile.exec(entry.name)?.[1];
        if (!entry.isFile() || !id || !z.uuid().safeParse(id).success || this.#active.has(id)) continue;
        const path = join(this.recipes.dir, entry.name);
        const updated = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
        if (updated !== undefined) state.push({ path, updated });
      }
    } catch { return; }
    state.sort((a, b) => b.updated - a.updated);
    for (const [index, file] of state.entries()) {
      if (index >= capacity || file.updated < cutoff) {
        try { unlinkSync(file.path); } catch { /* Retry cleanup on the next launch or completion. */ }
      }
    }
  }

  /** Notes one element. Found by the tester on 2026-12-24: rewriting the whole job twice for each of 2,000 elements wrote 789 MB. */
  #note(id: string, job: Job) {
    job.seq = (job.seq ?? 0) + 1;
    const { items: _items, protectedItems: _protected, recipe: _recipe, batch: _batch, outcomes, failed, ...state } = job;
    durableAppend(this.#steps(id), JSON.stringify({ state, outcomes: outcomes?.length, outcome: outcomes?.at(-1), failures: failed.length, failure: failed.at(-1) }) + '\n', 'RECIPE_JOB_STORAGE_FAILED');
  }

  #replay(id: string, job: Job): Job {
    for (const line of readStateFile(this.#steps(id), 'RECIPE_JOB_STORAGE_FAILED').split('\n')) {
      if (!line) continue;
      let step: { state: Partial<Job>; outcomes?: number; outcome?: NonNullable<Job['outcomes']>[number]; failures: number; failure?: Job['failed'][number] };
      // A power cut can leave the last line half written: what it said had not begun yet.
      try { step = JSON.parse(line); } catch { break; }
      if ((step.state.seq ?? 0) <= (job.seq ?? 0)) continue;
      const { items, protectedItems, recipe, batch, outcomes, failed } = job;
      if (outcomes && step.outcomes && step.outcome) outcomes[step.outcomes - 1] = step.outcome;
      if (step.failure && step.failures > failed.length) failed.push(step.failure);
      job = { ...(items && { items }), ...(protectedItems && { protectedItems }), ...(recipe && { recipe }), ...(batch && { batch }), ...(outcomes && { outcomes }), failed, ...step.state } as Job;
    }
    return jobSchema.parse(job);
  }

  #save(id: string, job: Job) {
    job.seq = (job.seq ?? 0) + 1;
    const state = job.recipe && privateDefaults(job.recipe) ? { ...job, recipe: undefined } : job;
    atomicWrite(this.recipes.dir, this.#path(id), JSON.stringify(state), 'RECIPE_JOB_STORAGE_FAILED');
    rmSync(this.#steps(id), { force: true });
  }

  #receipt(id: string, job: Job, dispatchId: string) {
    return this.#journal.prepare({ sessionId: job.space, jobId: id, actionId: dispatchId },
      { recipeId: job.recipeId, item: job.done });
  }

  #interrupt(id: string, job: Job) {
    if (job.inFlight) {
      if (job.dispatchId) this.#receipt(id, job, job.dispatchId);
      job.reason = 'EFFECT_UNKNOWN';
      if (!job.batch?.idempotent) this.#failure(job, job.batch ? 'RECIPE_ITEM_UNCERTAIN' : 'EFFECT_UNKNOWN', null, 0);
    }
    delete job.dispatchId;
    delete job.inFlight;
    job.status = 'stopped';
    this.#save(id, job);
  }

  #load(id: string): Job {
    if (!z.uuid().safeParse(id).success) throw new Error('INVALID_RECIPE_JOB');
    const active = this.#active.get(id);
    if (active) return active.job;
    const raw = readStateFile(this.#path(id), 'RECIPE_JOB_STORAGE_FAILED');
    if (!raw) throw new Error('RECIPE_JOB_NOT_FOUND');
    let job: Job;
    try { job = this.#replay(id, jobSchema.parse(JSON.parse(raw))); } catch { throw new Error('RECIPE_JOB_STORAGE_FAILED'); }
    if (job.status === 'running' || job.status === 'waiting') {
      this.#interrupt(id, job);
    }
    return job;
  }

  status(id: string) { return publicStatus(this.#load(id), this.#active.get(id)?.asking?.()); }
  details(id: string) {
    const { batch, browser } = this.#load(id);
    return { planned: batch !== undefined, browser };
  }

  report(id: string) {
    const job = this.#load(id);
    return {
      origin: job.batch?.origin ?? '',
      rows: Array.from({ length: job.total }, (_, item) => {
        const outcome = job.outcomes?.[item];
        return { _row: job.batch?.rows[item] ?? item + 1, item, status: outcome?.status ?? (item < job.done ? 'unknown' : 'pending'),
          error: outcome?.error ?? null, attempts: outcome?.attempts ?? 0 };
      }),
    };
  }

  start(recipe: Recipe, items: Items, options: JobOptions, run: Run, signal?: AbortSignal) {
    if (!items.length || items.length > (options.batch ? 5000 : 500)) throw new Error('INVALID_RECIPE_ITEMS');
    const id = randomUUID();
    const params = Object.entries(recipe.params ?? {});
    const selected = items.map(item => Object.fromEntries(params.filter(([name]) => Object.hasOwn(item, name))
      .map(([name]) => [name, item[name]!])));
    const job: Job = { ...options, recipeId: recipe.id, total: items.length, status: 'running', done: 0, ok: 0, failed: [], attempts: 0, outcomes: [] };
    const includeRecipe = job.recipe && privateDefaults(job.recipe);
    if (includeRecipe || params.some(([name, param]) =>
        (param.secret || /password|passwd|contrase|secret|token|api[_-]?key/i.test(name)) &&
        selected.some(row => Object.hasOwn(row, name)))) {
      const plaintext = Buffer.from(JSON.stringify(includeRecipe ? { items: selected, recipe: job.recipe } : selected));
      try { job.protectedItems = recordCodec(this.codec).seal(plaintext, `job:${id}`).toString('base64'); }
      catch { throw new Error('SECRET_NOT_PERSISTABLE'); }
      finally { plaintext.fill(0); }
    } else {
      job.items = selected;
    }
    this.#launch(id, job, selected, run, signal);
    return id;
  }

  resume(id: string, runner: (browser?: string) => { run: Run; signal?: AbortSignal | undefined }) {
    const job = this.#load(id);
    if (job.status !== 'stopped') return;
    if (job.done === job.total) {
      job.status = 'done';
      delete job.items;
      delete job.protectedItems;
      this.#save(id, job);
      this.#prune();
      return;
    }
    let items = job.items;
    if (job.protectedItems) {
      try {
        const plaintext = recordCodec(this.codec).unseal(Buffer.from(job.protectedItems, 'base64'), `job:${id}`);
        try {
          const data: unknown = JSON.parse(plaintext.toString('utf8'));
          if (Array.isArray(data)) items = jobItems.parse(data);
          else {
            const decoded = z.strictObject({ items: jobItems, recipe: persistedRecipeSchema }).parse(data);
            items = decoded.items;
            job.recipe = decoded.recipe;
          }
        }
        finally { plaintext.fill(0); }
      } catch {
        throw new Error('RECIPE_JOB_SECRET_UNAVAILABLE');
      }
    }
    if (!items || items.length !== job.total) throw new Error('RECIPE_JOB_STORAGE_FAILED');
    const { run, signal } = runner(job.browser);
    job.status = 'running';
    this.#launch(id, job, items, run, signal);
  }

  async wait(id: string) {
    await this.#active.get(id)?.settled;
    return this.status(id);
  }

  async waitForStatus(id: string, seconds: number, signal?: AbortSignal) {
    const active = this.#active.get(id);
    if (seconds > 0 && active?.job.status === 'running') {
      const timer = new AbortController();
      const lifetime = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
      let wake!: () => void;
      const paused = new Promise<void>(resolve => { wake = resolve; active.notify.add(resolve); });
      try {
        await Promise.race([active.settled, paused, delay(seconds * 1000, undefined, { signal: lifetime })]);
      } catch (error) {
        if (!lifetime.aborted) throw error;
      } finally { timer.abort(); active.notify.delete(wake); }
    }
    return this.status(id);
  }

  async settle() {
    await Promise.allSettled([...this.#active.values()].map(({ settled }) => settled));
  }

  #failure(job: Job, error: string, step: number | null, attempts: number) {
    if (job.outcomes) job.outcomes[job.done] = { status: 'failed', error: errorCode(error), attempts };
    if (job.failed.length < 50) job.failed.push({ item: job.done, error: errorCode(error), step, attempts });
    job.done++;
    delete job.inFlight;
  }

  #launch(id: string, job: Job, items: Items, run: Run, signal?: AbortSignal) {
    if (job.batch && [...this.#active.values()].filter(active => active.job.batch).length >= 3)
      throw new Error('RECIPE_JOB_LIMIT');
    this.#save(id, job);
    const notify = new Set<() => void>();
    let tabId: number | undefined, playing: Promise<Playback> | undefined;
    const used = new Set<number>();
    let paceUntil = 0;
    const execute = async ({ check }: Reservation) => {
      delete job.resumeAt;
      delete job.reason;
      job.status = 'running';
      let action: ReturnType<ReceiptJournal['prepare']> | undefined, sentAt = 0;
      const result = await (playing = run(job, items[job.done]!, tabId, () => {
        check();
        if (job.inFlight) return;
        const dispatchId = randomUUID();
        action = this.#receipt(id, job, dispatchId);
        if (!action.fresh) throw new Error('CONFLICT');
        action.append('approved');
        action.append('ready');
        job.dispatchId = dispatchId;
        job.inFlight = true;
        this.#note(id, job);
        action.append('dispatched');
        sentAt = Date.now();
      }));
      check();
      // The wait for the user's approval does not count.
      if (sentAt) job.eachMs = Math.round(((job.eachMs ?? Date.now() - sentAt) * 4 + Date.now() - sentAt) / 5);
      if (action?.fresh) {
        if (result.uncertain) action.append('effect_unknown');
        else if (result.ok) action.append('dispatched', true);
        else action.append('failed');
      }
      tabId = result.tabId;
      if (tabId !== undefined) used.add(tabId);
      job.attempts += result.attempts;
      if (result.ok) {
        if (job.outcomes) job.outcomes[job.done] = { status: 'ok', error: null, attempts: result.attempts };
        job.done++;
        job.ok++;
      } else if (job.batch && result.rateLimit && !signal?.aborted) {
        if (result.uncertain && !job.batch.idempotent)
          this.#failure(job, 'RECIPE_ITEM_UNCERTAIN', result.step ?? null, result.attempts);
      } else if (result.stop || signal?.aborted) {
        const originError = originFailure.test(result.error ?? '') ? errorCode(result.error) : undefined;
        if (originError) job.reason = originError;
        else if (/^(?:APPROVAL_(?:DENIED|TIMEOUT)|MODE_REVOKED|MODE_EPOCH_STALE)$/.test(result.error ?? '')) job.reason = result.error;
        if (result.uncertain && !job.batch?.idempotent) this.#failure(job, originError ?? 'RECIPE_ITEM_UNCERTAIN', result.step ?? null, result.attempts);
        job.status = 'stopped';
      } else {
        this.#failure(job, result.error ?? 'RECIPE_RUN_FAILED', result.step ?? null, result.attempts);
        if (job.onError === 'stop' || result.error === 'HANDOVER_REQUIRED') job.status = 'stopped';
      }
      if (job.batch && result.rateLimit && !signal?.aborted) {
        const limits = result.rateLimit.status === 429 || !result.ok ? (job.limits ?? 0) + 1 : 0;
        job.limits = limits;
        job.reason = 'RATE_LIMIT';
        if (job.done < job.total) {
          const now = Date.now();
          job.resumeAt = Math.max(now + result.rateLimit.retryAfter * 1000, result.rateLimit.reset * 1000);
          if (job.resumeAt <= now) job.resumeAt = now + Math.min(900, 60 * 2 ** Math.max(0, limits - 1)) * 1000;
          if (limits >= 3) job.status = 'stopped';
        }
      } else delete job.limits;
      delete job.inFlight;
      delete job.dispatchId;
      this.#note(id, job);
      if (job.batch && job.done < job.total && !job.resumeAt && job.batch.paceMs)
        paceUntil = Date.now() + Math.round(job.batch.paceMs * (0.9 + Math.random() * 0.2));
    };
    // A paced batch can outlive the runner's default two-minute deadline.
    const ctx = { ownerId: job.space, signal, deadline: Date.now() + 2_147_483_647 };
    const submitted = this.runner.submit(ctx, {
      next: () => {
        if (job.status === 'stopped' || job.done === job.total) return { type: 'done', result: job.done };
        const remaining = (job.resumeAt ?? paceUntil) - Date.now();
        if (remaining > 0) {
          if (job.resumeAt && job.status !== 'waiting') {
            job.status = 'waiting';
            this.#save(id, job);
            for (const wake of notify) wake();
          }
          return { type: 'wait', waitMs: remaining };
        }
        return { type: 'command', execute };
      },
    }, {});
    const settled = this.runner.wait(ctx, submitted.jobId, {
      afterVersion: Number.MAX_SAFE_INTEGER, waitMs: 2_147_483_647,
    }).then(async snapshot => {
      // Stopped with the approval still open: the browser says in a moment whether the step ran. If it did not, the element is still to do.
      if (snapshot.status !== 'done' && job.inFlight && (await playing?.catch(() => undefined))?.untouched) delete job.inFlight;
      if (snapshot.status !== 'done') return this.#interrupt(id, job);
      if (job.status === 'stopped') return;
      job.status = job.done === job.total ? 'done' : 'stopped';
      if (job.status === 'done') {
        delete job.items;
        delete job.protectedItems;
      }
      this.#save(id, job);
      // A stopped job keeps its tab: it stays hidden and locked until the job is resumed or the tab is closed.
      // Closing does not hold up the finished job.
      if (job.status === 'done' && used.size) void run.closeTabs?.([...used]).catch(() => undefined);
    }).finally(() => {
      if (this.#active.get(id)?.settled === settled) this.#active.delete(id);
      this.#prune();
    });
    // Callers of detached jobs have already received their ID.
    void settled.catch(() => undefined);
    this.#active.set(id, { job, settled, notify, asking: run.asking });
    this.#prune();
  }
}
