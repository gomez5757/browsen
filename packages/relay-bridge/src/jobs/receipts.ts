import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

export interface ActionKey {
  sessionId: string;
  jobId: string;
  branchKey?: string;
  actionId: string;
}

const digest = (data: string) => createHash('sha256').update(data).digest('hex');
export function payloadHash(payload: unknown): string {
  return digest(JSON.stringify(payload, (_, v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  }));
}

const states = ['prepared', 'approved', 'ready', 'dispatched', 'verified', 'effect_unknown', 'cancelled', 'failed'] as const;
type State = typeof states[number];
const transitions: Record<State, readonly State[]> = {
  prepared: ['approved', 'cancelled', 'failed'],
  approved: ['ready', 'cancelled', 'failed'],
  ready: ['dispatched', 'cancelled', 'failed'],
  dispatched: ['verified', 'effect_unknown', 'failed'],
  verified: [], effect_unknown: [], cancelled: [], failed: [],
};
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const entry = z.object({
  key: hash, payloadHash: hash, state: z.enum(states), acknowledged: z.boolean(),
  evidenceHash: hash.optional(), previous: hash, at: z.number(),
}).strict();
type Entry = z.infer<typeof entry>;
export type Receipt = Readonly<Entry & { verified: boolean; error?: 'EFFECT_UNKNOWN' }>;

function view(row: Entry): Receipt {
  return Object.freeze({ ...row, verified: row.state === 'verified',
    ...(row.state === 'effect_unknown' && { error: 'EFFECT_UNKNOWN' as const }) });
}

function validate(last: Entry | undefined, row: Entry) {
  const valid = last ? last.payloadHash === row.payloadHash && !last.acknowledged &&
    (transitions[last.state].includes(row.state) ||
      (last.state === 'dispatched' && row.state === 'dispatched' && row.acknowledged))
    : row.state === 'prepared';
  if (!valid || row.previous !== payloadHash(last ?? null) ||
    (row.state === 'verified') !== !!row.evidenceHash ||
    (row.acknowledged && row.state !== 'dispatched')) throw new Error('RECEIPT_INTEGRITY');
}

/** One daemon owns a journal. Each immutable slot is exclusively created and flushed
 * before the next transition. A torn slot fails closed on recovery. */
const receiptTtl = 7 * 86_400_000;
const pruned = new Map<string, number>();

export class ReceiptJournal {
  private readonly active = new Set<string>();
  constructor(private readonly dir: string) {}

  /** Deletes closed receipts after a week, at most once a day. Uncertain ones stay: they stop an action from repeating. */
  async prune(now = Date.now()): Promise<void> {
    if (now - (pruned.get(this.dir) ?? -Infinity) < 86_400_000) return;
    pruned.set(this.dir, now);
    const slots = new Map<string, number>();
    for (const name of await readdir(this.dir).catch(() => [])) {
      const [, key, index] = /^([a-f0-9]{64})\.(\d+)$/.exec(name) ?? [];
      if (key) slots.set(key, Math.max(slots.get(key) ?? 0, Number(index)));
    }
    for (const [key, top] of slots) {
      const last = join(this.dir, `${key}.${top}`);
      try {
        if (this.active.has(key) || now - (await stat(last)).mtimeMs < receiptTtl) continue;
        const { state, acknowledged } = entry.parse(JSON.parse(await readFile(last, 'utf8')));
        if (!['verified', 'cancelled', 'failed'].includes(state) && !acknowledged) continue;
        // Newest first: a cut halfway leaves an open receipt, never a missing start that would look new.
        for (let index = top; index >= 0; index--) await unlink(join(this.dir, `${key}.${index}`));
      } catch { /* A damaged or busy receipt stays. */ }
    }
  }

  prepare(id: ActionKey, payload: unknown) {
    const key = payloadHash([id.sessionId, id.jobId, id.branchKey ?? null, id.actionId]);
    const fingerprint = payloadHash(payload);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    let last: Entry | undefined, index = 0;
    const path = () => join(this.dir, key + '.' + index);
    for (;;) {
      let raw: string;
      try { raw = readFileSync(path(), 'utf8'); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw e;
      }
      const row = entry.parse(JSON.parse(raw));
      if (row.key !== key) throw new Error('RECEIPT_INTEGRITY');
      validate(last, row);
      if (row.payloadHash !== fingerprint) throw new Error('CONFLICT');
      last = row;
      index++;
    }
    const append = (state: State, acknowledged = false, evidenceHash?: string) => {
      const row: Entry = { key, payloadHash: fingerprint, state, acknowledged,
        previous: payloadHash(last ?? null), at: Date.now(), ...(evidenceHash && { evidenceHash }) };
      validate(last, row);
      const fd = openSync(path(), 'wx', 0o600);
      try { writeFileSync(fd, JSON.stringify(row)); fsyncSync(fd); }
      finally { closeSync(fd); }
      last = row;
      index++;
      return view(row);
    };
    if (last) {
      const receipt = last.state === 'dispatched' && !last.acknowledged && !this.active.has(key)
        ? append('effect_unknown') : view(last);
      return { fresh: false as const, receipt };
    }
    const receipt = append('prepared');
    return { fresh: true as const, receipt, append };
  }

  async execute<T>(id: ActionKey, payload: unknown, hooks: {
    approve: () => Promise<boolean>;
    check: () => void;
    dispatch: () => Promise<T>;
    outcome: (reply: T) => 'unknown' | 'failed' | 'ack' | { evidence: string };
    signal?: AbortSignal | undefined;
  }): Promise<{ receipt: Receipt; result?: T }> {
    const action = this.prepare(id, payload);
    if (!action.fresh) return { receipt: action.receipt };
    const { append, receipt } = action;
    const check = () => {
      hooks.signal?.throwIfAborted();
      hooks.check();
      if (payloadHash(payload) !== receipt.payloadHash) throw new Error('CONFLICT');
    };
    let dispatched = false;
    const { signal } = hooks;
    let revoke!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      revoke = () => reject(new Error('CANCELLED'));
    });
    this.active.add(receipt.key);
    try {
      check();
      signal?.addEventListener('abort', revoke, { once: true });
      if (!await Promise.race([hooks.approve(), cancelled])) return { receipt: append('cancelled') };
      append('approved');
      check();
      append('ready');
      check();
      append('dispatched');
      dispatched = true;
      const result = await Promise.race([hooks.dispatch(), cancelled]);
      signal?.throwIfAborted();
      const outcome = hooks.outcome(result);
      if (outcome === 'unknown') return { receipt: append('effect_unknown') };
      if (outcome === 'failed') return { receipt: append('failed'), result };
      const verified = typeof outcome === 'object' && outcome.evidence.trim();
      return { receipt: verified ? append('verified', false, digest(verified)) : append('dispatched', true), result };
    } catch (e) {
      if (dispatched) return { receipt: append('effect_unknown') };
      if (signal?.aborted || (e instanceof Error && e.message === 'CANCELLED')) return { receipt: append('cancelled') };
      append('failed');
      throw e;
    } finally {
      signal?.removeEventListener('abort', revoke);
      this.active.delete(receipt.key);
    }
  }
}
