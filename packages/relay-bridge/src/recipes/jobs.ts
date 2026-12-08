import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { createDpapiCodec, type SecretCodec } from '../security/dpapi.js';
import { atomicWrite, readStateFile } from './storage.js';
import type { Playback } from './playback.js';
import type { Recipe, RecipeStore } from './store.js';

export const recipeValues = z.record(z.string(), z.union([z.string(), z.number()]));
export const recipeItems = z.array(recipeValues).min(1).max(500);
export const itemErrorPolicy = z.enum(['stop', 'skip']);
type Items = z.infer<typeof recipeItems>;
const failedItem = z.object({
  item: z.int().nonnegative(), error: z.string(), step: z.int().nullable(), attempts: z.int().nonnegative(),
});
const jobSchema = z.strictObject({
  recipeId: z.string(), space: z.string(), browser: z.string().optional(),
  snapshot: z.union([z.boolean(), z.literal('diff'), z.literal('full')]),
  onError: itemErrorPolicy,
  status: z.enum(['running', 'done', 'stopped']),
  done: z.int().nonnegative(), total: z.int().min(1).max(500), ok: z.int().nonnegative(),
  failed: z.array(failedItem).max(50), attempts: z.int().nonnegative(),
  items: recipeItems.optional(), protectedItems: z.string().optional(),
  inFlight: z.boolean().optional(),
});
type Job = z.infer<typeof jobSchema>;
type JobOptions = Pick<Job, 'space' | 'browser' | 'snapshot' | 'onError'>;
type Run = (job: Job, values: Items[number], tabId: number | undefined, beforeDispatch: () => void) => Promise<Playback>;

const publicStatus = ({ status, done, total, ok, failed, attempts }: Job) => ({ status, done, total, ok, failed, attempts });
const errorCode = (error?: string) => /^(?:[A-Z][A-Z0-9_]{1,63}|net::ERR_[A-Z_]{1,48})(?::|$)/.exec(error ?? '')?.[0]
  .replace(/:$/, '') ?? 'RECIPE_RUN_FAILED';

export class RecipeJobs {
  readonly #active = new Map<string, { job: Job; settled: Promise<void> }>();

  constructor(private readonly recipes: RecipeStore, private readonly codec = (): SecretCodec => createDpapiCodec()) {}

  #path(id: string) { return join(this.recipes.dir, `.job-${id}.json`); }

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
    if (job.status === 'running') {
      // After a restart a dispatched write has an unknown outcome. Never replay it automatically.
      if (job.inFlight) this.#failure(job, 'RECIPE_ITEM_UNCERTAIN', null, 0);
      job.status = 'stopped';
      this.#save(id, job);
    }
    return job;
  }

  status(id: string) { return publicStatus(this.#load(id)); }

  start(recipe: Recipe, items: Items, options: JobOptions, run: Run, signal?: AbortSignal) {
    const id = randomUUID();
    const params = Object.entries(recipe.params ?? {});
    const selected = items.map(item => Object.fromEntries(params.filter(([name]) => Object.hasOwn(item, name))
      .map(([name]) => [name, item[name]!])));
    const job: Job = { ...options, recipeId: recipe.id, total: items.length, status: 'running', done: 0, ok: 0, failed: [], attempts: 0 };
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
      return;
    }
    let items = job.items;
    if (job.protectedItems) {
      try {
        const plaintext = this.codec().unprotect(Buffer.from(job.protectedItems, 'base64'));
        try { items = recipeItems.parse(JSON.parse(plaintext.toString('utf8'))); }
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

  async settle() {
    await Promise.allSettled([...this.#active.values()].map(({ settled }) => settled));
  }

  #failure(job: Job, error: string, step: number | null, attempts: number) {
    if (job.failed.length < 50) job.failed.push({ item: job.done, error: errorCode(error), step, attempts });
    job.done++;
    delete job.inFlight;
  }

  #launch(id: string, job: Job, items: Items, run: Run, signal?: AbortSignal) {
    this.#save(id, job);
    const settled = Promise.resolve().then(async () => {
      let tabId: number | undefined;
      while (job.done < job.total && !signal?.aborted) {
        const result = await run(job, items[job.done]!, tabId, () => {
          if (!job.inFlight) {
            job.inFlight = true;
            this.#save(id, job);
          }
        });
        tabId = result.tabId;
        job.attempts += result.attempts;
        if (result.ok) {
          job.done++;
          job.ok++;
        } else if (result.stop || signal?.aborted) {
          if (result.uncertain) this.#failure(job, 'RECIPE_ITEM_UNCERTAIN', result.step ?? null, result.attempts);
          job.status = 'stopped';
        } else {
          this.#failure(job, result.error ?? 'RECIPE_RUN_FAILED', result.step ?? null, result.attempts);
          if (job.onError === 'stop' || result.error === 'HANDOVER_REQUIRED') job.status = 'stopped';
        }
        delete job.inFlight;
        this.#save(id, job);
        if (job.status === 'stopped') return;
      }
      job.status = job.done === job.total ? 'done' : 'stopped';
      if (job.status === 'done') {
        delete job.items;
        delete job.protectedItems;
      }
      this.#save(id, job);
    }).catch(() => {
      if (job.inFlight) this.#failure(job, 'RECIPE_ITEM_UNCERTAIN', null, 0);
      job.status = 'stopped';
      this.#save(id, job);
    }).finally(() => {
      if (this.#active.get(id)?.settled === settled) this.#active.delete(id);
    });
    // Callers of detached jobs have already received their ID.
    void settled.catch(() => undefined);
    this.#active.set(id, { job, settled });
  }
}
