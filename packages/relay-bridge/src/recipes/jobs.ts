import { randomUUID } from 'node:crypto';
import { readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { createDpapiCodec, type SecretCodec } from '../security/dpapi.js';
import { atomicWrite, readStateFile } from './storage.js';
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
  inFlight: z.boolean().optional(),
  recipe: persistedRecipeSchema.optional(), batch: batchOptions.optional(),
  outcomes: z.array(outcomeSchema).max(5000).optional(),
  resumeAt: z.int().optional(), limits: z.int().optional(), reason: z.string().optional(),
});
type Job = z.infer<typeof jobSchema>;
type JobOptions = Pick<Job, 'space' | 'browser' | 'snapshot' | 'onError' | 'recipe' | 'batch'>;
type Run = ((job: Job, values: Items[number], tabId: number | undefined, beforeDispatch: () => void) => Promise<Playback>)
  // Closes the tabs a finished batch showed private rows in, so their addresses never reach the agent.
  & { closeTabs?: (tabIds: number[]) => Promise<void> };
const jobFile = /^\.job-([0-9a-f-]{36})\.json$/i;
const maxRetainedJobs = 64;
const jobRetentionMs = 7 * 86400_000;

const publicStatus = ({ status, done, total, ok, failed, attempts, batch, resumeAt, reason }: Job) => ({
  status, done, total, ok, failed, attempts, ...(batch && { etaMin: Math.ceil((total - done) * batch.paceMs / 60_000) }),
  ...(resumeAt && { resumeAt: new Date(resumeAt).toISOString() }), ...(reason && { reason }),
  ...(batch && status === 'stopped' && { next: 'Resolve the interruption and call browsen_recipe_run with jobId and resume: true.' }),
  ...(reason === 'WAITING_FOR_USER_APPROVAL' && { next: 'The user must approve the batch in the browser notification or tab card; call again with jobId and wait.' }),
});
const errorCode = (error?: string) => /^(?:[A-Z][A-Z0-9_]{1,63}|net::ERR_[A-Z_]{1,48})(?::|$)/.exec(error ?? '')?.[0]
  .replace(/:$/, '') ?? 'RECIPE_RUN_FAILED';

export class RecipeJobs {
  readonly #active = new Map<string, { job: Job; settled: Promise<void>; notify: Set<() => void> }>();

  constructor(private readonly recipes: RecipeStore, private readonly codec = (): SecretCodec => createDpapiCodec()) {
    this.#prune();
  }

  #path(id: string) { return join(this.recipes.dir, `.job-${id}.json`); }

  #prune() {
    const cutoff = Date.now() - jobRetentionMs;
    const state: { path: string; updated: number }[] = [];
    try {
      for (const entry of readdirSync(this.recipes.dir, { withFileTypes: true })) {
        const id = jobFile.exec(entry.name)?.[1];
        if (!entry.isFile() || !id || !z.uuid().safeParse(id).success || this.#active.has(id)) continue;
        const path = join(this.recipes.dir, entry.name);
        const updated = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
        if (updated !== undefined) state.push({ path, updated });
      }
    } catch { return; }
    state.sort((a, b) => b.updated - a.updated);
    for (const [index, file] of state.entries()) {
      if (index >= maxRetainedJobs || file.updated < cutoff) {
        try { unlinkSync(file.path); } catch { /* Retry cleanup on the next launch or completion. */ }
      }
    }
  }

  #save(id: string, job: Job) {
    atomicWrite(this.recipes.dir, this.#path(id), JSON.stringify(job), 'RECIPE_JOB_STORAGE_FAILED');
  }

  #load(id: string): Job {
    if (!z.uuid().safeParse(id).success) throw new Error('INVALID_RECIPE_JOB');
    const active = this.#active.get(id);
    if (active) return active.job;
    const raw = readStateFile(this.#path(id), 'RECIPE_JOB_STORAGE_FAILED');
    if (!raw) throw new Error('RECIPE_JOB_NOT_FOUND');
    let job: Job;
    try { job = jobSchema.parse(JSON.parse(raw)); } catch { throw new Error('RECIPE_JOB_STORAGE_FAILED'); }
    if (job.status === 'running' || job.status === 'waiting') {
      // After a restart a dispatched write has an unknown outcome. Never replay it automatically.
      if (job.inFlight && !job.batch?.idempotent) this.#failure(job, 'RECIPE_ITEM_UNCERTAIN', null, 0);
      delete job.inFlight;
      job.status = 'stopped';
      this.#save(id, job);
    }
    return job;
  }

  status(id: string) { return publicStatus(this.#load(id)); }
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
    const id = randomUUID();
    const params = Object.entries(recipe.params ?? {});
    const selected = items.map(item => Object.fromEntries(params.filter(([name]) => Object.hasOwn(item, name))
      .map(([name]) => [name, item[name]!])));
    const job: Job = { ...options, recipeId: recipe.id, total: items.length, status: 'running', done: 0, ok: 0, failed: [], attempts: 0, outcomes: [] };
    if (params.some(([name, param]) => (param.secret || /password|passwd|contrase|secret|token|api[_-]?key/i.test(name)) &&
        selected.some(item => Object.hasOwn(item, name)))) {
      const plaintext = Buffer.from(JSON.stringify(selected));
      try { job.protectedItems = this.codec().protect(plaintext).toString('base64'); }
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
        const plaintext = this.codec().unprotect(Buffer.from(job.protectedItems, 'base64'));
        try { items = jobItems.parse(JSON.parse(plaintext.toString('utf8'))); }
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
    const wait = (ms: number) => delay(ms, undefined, { signal }).catch(() => undefined);
    const settled = Promise.resolve().then(async () => {
      let tabId: number | undefined;
      const used = new Set<number>();
      while (job.done < job.total && !signal?.aborted) {
        while (job.resumeAt && job.resumeAt > Date.now() && !signal?.aborted) {
          job.status = 'waiting';
          this.#save(id, job);
          for (const wake of notify) wake();
          await wait(Math.min(job.resumeAt - Date.now(), 900_000));
        }
        if (signal?.aborted) break;
        delete job.resumeAt;
        delete job.reason;
        job.status = 'running';
        const result = await run(job, items[job.done]!, tabId, () => {
          if (!job.inFlight) {
            job.inFlight = true;
            this.#save(id, job);
          }
        });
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
        this.#save(id, job);
        if (job.status === 'stopped') return;
        if (job.batch && job.done < job.total && !job.resumeAt && job.batch.paceMs)
          await wait(Math.round(job.batch.paceMs * (0.9 + Math.random() * 0.2)));
      }
      job.status = job.done === job.total ? 'done' : 'stopped';
      if (job.status === 'done') {
        delete job.items;
        delete job.protectedItems;
      }
      this.#save(id, job);
      // A stopped job keeps its tab: it stays hidden and locked until the job is resumed or the tab is closed.
      // Closing does not hold up the finished job.
      if (job.status === 'done' && used.size) void run.closeTabs?.([...used]).catch(() => undefined);
    }).catch(() => {
      if (job.inFlight && !job.batch?.idempotent) this.#failure(job, 'RECIPE_ITEM_UNCERTAIN', null, 0);
      delete job.inFlight;
      job.status = 'stopped';
      this.#save(id, job);
    }).finally(() => {
      if (this.#active.get(id)?.settled === settled) this.#active.delete(id);
      this.#prune();
    });
    // Callers of detached jobs have already received their ID.
    void settled.catch(() => undefined);
    this.#active.set(id, { job, settled, notify });
    this.#prune();
  }
}
