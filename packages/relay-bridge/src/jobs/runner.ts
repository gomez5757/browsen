import { randomUUID } from 'node:crypto';

export interface JobContext {
  ownerId: string;
  signal?: AbortSignal | undefined;
  deadline?: number;
}
export interface Reservation {
  jobId: string;
  ownerId: string;
  deadline: number;
  signal: AbortSignal;
  check(): void;
}
export type Decision =
  | { type: 'command'; execute: (reservation: Reservation) => Promise<unknown> }
  | { type: 'wait'; waitMs?: number }
  | { type: 'done'; result: unknown };
export interface Adapter<S> {
  next(state: S, receipt: unknown): Decision;
}

type Status = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'cancelled';
interface Snapshot {
  jobId: string;
  version: number;
  status: Status;
  result?: unknown;
  error?: string;
}
interface Job {
  owner: string;
  snapshot: Snapshot;
  notify: Set<() => void>;
  finish(status: 'cancelled' | 'failed' | 'done', extras?: Partial<Snapshot>): void;
  run(): void;
  revise(patch: object): void;
}

const terminal = ({ status }: Snapshot) => status === 'done' || status === 'failed' || status === 'cancelled';

export class JobRunner {
  private readonly jobs = new Map<string, Job>();
  private readonly queues = new Map<string, Set<Job>>();
  private readonly busy = new Map<string, number>();
  private active = 0;
  private lastOwner?: string;
  private scheduled = false;
  constructor(private readonly concurrency = 4, private readonly perOwner = 1, private readonly ttlMs = 300_000) {
    if (![concurrency, perOwner, ttlMs].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('INVALID_LIMIT');
  }

  private lookup(ctx: JobContext, id: string) {
    const job = this.jobs.get(id);
    if (!job || job.owner !== ctx.ownerId) throw new Error('JOB_NOT_FOUND');
    return job;
  }

  private schedule() {
    if (this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      while (this.active < this.concurrency) {
        const available = Array.from(this.queues).filter(([owner]) => (this.busy.get(owner) ?? 0) < this.perOwner);
        const eligible = available.find(([owner]) => owner !== this.lastOwner) ?? available[0];
        if (!eligible) return;
        const [owner, queue] = eligible;
        this.lastOwner = owner;
        const job = queue.values().next().value!;
        queue.delete(job);
        this.queues.delete(owner);
        if (queue.size) this.queues.set(owner, queue);
        job.run();
      }
    });
  }

  submit<S extends object>(ctx: JobContext, adapter: Adapter<S>, input: S): Snapshot {
    const { ownerId: owner, signal } = ctx;
    const jobId = randomUUID(), controller = new AbortController();
    const deadline = ctx.deadline ?? Date.now() + 120_000;
    if (!owner || !Number.isSafeInteger(deadline) || deadline - Date.now() > 2147483647) throw new Error('INVALID_CONTEXT');
    let state = structuredClone(input), receipt: unknown;
    let wake: NodeJS.Timeout | undefined;
    const update = (status: Status, extras?: Partial<Snapshot>) => {
      job.snapshot = { ...extras, jobId, status, version: job.snapshot.version + 1 };
      for (const notify of job.notify) notify();
    };
    const enqueue = () => {
      if (terminal(job.snapshot)) return;
      const queue = this.queues.get(owner) ?? new Set<Job>();
      queue.add(job);
      this.queues.set(owner, queue);
      this.schedule();
    };
    const cancel = () => job.finish('cancelled', { error: 'CANCELLED' });
    const check = () => {
      if (Date.now() >= deadline) throw new Error('RUN_DEADLINE');
      if (signal?.aborted || controller.signal.aborted || ctx.ownerId !== owner || terminal(job.snapshot)) throw new Error('CANCELLED');
    };
    const fail = (e: unknown) => job.finish('failed', { error: e instanceof Error ? e.message : 'JOB_FAILED' });
    const job: Job = {
      owner, snapshot: { jobId, version: 1, status: 'queued' }, notify: new Set(),
      finish: (status, extras) => {
        if (terminal(job.snapshot)) return;
        clearTimeout(timeout);
        clearTimeout(wake);
        signal?.removeEventListener('abort', cancel);
        const queue = this.queues.get(owner);
        if (queue?.delete(job) && !queue.size) this.queues.delete(owner);
        update(status, extras);
        if (status !== 'done') controller.abort();
        setTimeout(() => this.jobs.delete(jobId), this.ttlMs).unref();
      },
      revise: patch => {
        if (terminal(job.snapshot) || job.snapshot.status === 'running') throw new Error('CONFLICT');
        state = { ...state, ...structuredClone(patch) };
        clearTimeout(wake);
        update('queued');
        enqueue();
      },
      run: () => {
        try {
          check();
          const step = adapter.next(state, receipt);
          check();
          if (step.type === 'done') return job.finish('done', { result: step.result });
          if (step.type === 'wait') {
            update('waiting');
            if (step.waitMs !== undefined) wake = setTimeout(enqueue, Math.min(step.waitMs, deadline - Date.now()));
            return;
          }
          this.active++;
          this.busy.set(owner, (this.busy.get(owner) ?? 0) + 1);
          update('running');
          // Apply acknowledgements before handing the reservation to another read.
          void (async () => {
            try {
              receipt = await step.execute({ ownerId: owner, jobId, deadline, signal: controller.signal, check });
              check();
              update('queued');
              enqueue();
            } catch (e) { fail(e); }
            finally {
              this.active--;
              const left = this.busy.get(owner)! - 1;
              if (left) this.busy.set(owner, left); else this.busy.delete(owner);
              this.schedule();
            }
          })();
        } catch (e) { fail(e); }
      },
    };
    const timeout = setTimeout(() => fail(new Error('RUN_DEADLINE')), Math.max(0, deadline - Date.now()));
    timeout.unref();
    this.jobs.set(jobId, job);
    if (signal?.aborted) cancel();
    else {
      signal?.addEventListener('abort', cancel, { once: true });
      enqueue();
    }
    return structuredClone(job.snapshot);
  }

  async wait(ctx: JobContext, id: string, { afterVersion = -1, waitMs = 30_000 } = {}): Promise<Snapshot> {
    const job = this.lookup(ctx, id);
    if (!terminal(job.snapshot) && job.snapshot.version <= afterVersion && waitMs > 0) {
      await new Promise<void>(resolve => {
        const notify = () => {
          if (!terminal(job.snapshot) && job.snapshot.version <= afterVersion) return;
          finish();
        };
        const finish = () => {
          clearTimeout(timer);
          job.notify.delete(notify);
          resolve();
        };
        const timer = setTimeout(finish, waitMs);
        job.notify.add(notify);
      });
    }
    return structuredClone(job.snapshot);
  }

  cancel(ctx: JobContext, id: string) {
    const job = this.lookup(ctx, id);
    job.finish('cancelled', { error: 'CANCELLED' });
    return structuredClone(job.snapshot);
  }

  revise(ctx: JobContext, id: string, expectedVersion: number, patch: object) {
    const job = this.lookup(ctx, id);
    if (job.snapshot.version !== expectedVersion) throw new Error('CONFLICT');
    job.revise(patch);
    return structuredClone(job.snapshot);
  }
}
