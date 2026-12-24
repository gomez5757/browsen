import { randomUUID } from 'node:crypto';
import { BatchTreeInputSchema, type BatchTreeItem, type BatchTreeResponse, type RejectionCode } from '@browsen/core-protocol';
import type { CallExtension } from '../agent-tools.js';
import { JobRunner, type Reservation } from './runner.js';

type Row = BatchTreeResponse['items'][number];
export const unsupportedBatch: RejectionCode = 'UNSUPPORTED_CAPABILITY';
type Batch = {
  ownerId: string;
  result: BatchTreeResponse;
  jobs: string[];
  listeners: Set<() => void>;
  /** The version in which each page was read. */
  read: Map<string, number>;
};

function snapshot({ result, read }: Batch, after = -1) {
  const copy = structuredClone(result);
  // The caller already has the pages read up to the version it names.
  for (const row of copy.items) if (read.get(row.key)! <= after) delete row.extract;
  let excess = Buffer.byteLength(JSON.stringify(copy)) - 65536;
  for (const row of [...copy.items].reverse()) {
    if (excess <= 0) break;
    if (row.extract === undefined) continue;
    const before = Buffer.byteLength(JSON.stringify(row));
    row.truncated = true;
    const text = typeof row.extract === 'string' ? row.extract : JSON.stringify(row.extract);
    let low = 0, high = text.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      row.extract = text.slice(0, mid);
      if (Buffer.byteLength(JSON.stringify(row)) <= before - excess) low = mid;
      else high = mid - 1;
    }
    row.extract = text.slice(0, low);
    excess -= before - Buffer.byteLength(JSON.stringify(row));
  }
  return copy;
}

async function read(item: BatchTreeItem, row: Row, call: CallExtension, reservation: Reservation, changed: () => void) {
  let created: number | undefined;
  try {
    const { key: _, ...options } = item;
    if ('open' in options) {
      const open = typeof options.open === 'string' ? { url: options.open } : options.open;
      const reply = await call('tabs.open', { url: open.url, ...(open.space && { space: open.space }), reuseExisting: false, reuseExactUrl: false });
      if (!reply.ok) throw new Error(reply.error);
      const tab = reply.result;
      if (!tab || typeof tab !== 'object' || Array.isArray(tab) || typeof tab.id !== 'number' || tab.reused === true)
        throw new Error('TAB_NOT_AUTHORIZED');
      created = tab.id;
      reservation.check();
      row.tabId = created;
      changed();
    }
    reservation.check();
    const tree: Record<string, string | number | boolean> = { tabId: row.tabId! };
    for (const [name, value] of Object.entries(options)) {
      if (name !== 'open' && value !== undefined && typeof value !== 'object') tree[name] = value;
    }
    const reply = await call('tab.tree', tree, reservation.deadline - Date.now(), {
      signal: reservation.signal, onChunk: () => undefined,
    });
    reservation.check();
    if (!reply.ok) throw new Error(reply.error);
    const value = reply.result;
    const data = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const extract = data.extract ?? data.text ?? value;
    return {
      observationId: typeof data.observationId === 'string' && data.observationId.length <= 256 && data.observationId.trim()
        ? data.observationId : randomUUID(),
      extract: typeof extract === 'string' ? extract.slice(0, 65536) : extract,
      truncated: data.truncated === true || (typeof extract === 'string' && extract.length > 65536),
    };
  } finally {
    if (created !== undefined) {
      const closed = await call('tab.close', { tabId: created });
      if (!closed.ok) throw new Error(closed.error);
      delete row.tabId;
    }
  }
}

export class BatchReads {
  private readonly batches = new Map<string, Batch>();
  private readonly runner: JobRunner;

  constructor(perSession = 2, private readonly ttlMs = 300_000) {
    this.runner = new JobRunner(4, perSession, ttlMs);
  }

  async run(ownerId: string, args: Record<string, unknown>, call: CallExtension, interactive: boolean, signal?: AbortSignal) {
    const { waitMs = 1000, ...input } = args;
    const parsed = BatchTreeInputSchema.safeParse(input);
    if (!parsed.success || typeof waitMs !== 'number' || !Number.isSafeInteger(waitMs) || waitMs < 0)
      throw new Error('INVALID_BATCH');
    const request = parsed.data;
    const context = { ownerId, signal };
    let batch: Batch;
    let after = Infinity;
    if ('items' in request) {
      if (!interactive && request.items.some(item => 'open' in item)) throw new Error('ACTION_NOT_ALLOWED');
      const jobId = randomUUID();
      const items: Row[] = request.items.map(item => ({
        key: item.key, status: 'pending', confirmed: false, truncated: false,
        ...('tabId' in item && { tabId: item.tabId }),
      }));
      batch = { ownerId, result: { jobId, items, version: 1, done: false }, jobs: [], listeners: new Set(), read: new Map() };
      this.batches.set(jobId, batch);
      const changed = () => {
        batch.result.version++;
        if (items.every(row => row.status !== 'pending' && row.status !== 'running')) {
          batch.result.done = true;
          setTimeout(() => this.batches.delete(jobId), this.ttlMs).unref();
        }
        for (const notify of batch.listeners) notify();
      };
      request.items.forEach((item, index) => {
        const row = items[index]!;
        const job = this.runner.submit(context, {
          next: (_, receipt) => receipt ? { type: 'done', result: true } : {
            type: 'command', async execute(reservation) {
              row.status = 'running';
              changed();
              const data = await read(item, row, call, reservation, changed);
              reservation.check();
              Object.assign(row, data, { status: 'ok', confirmed: true });
              changed();
              batch.read.set(item.key, batch.result.version);
              return true;
            },
          },
        }, {});
        batch.jobs.push(job.jobId);
        // Terminal notifications also cover jobs cancelled before receiving a slot.
        void this.runner.wait(context, job.jobId, { afterVersion: Infinity, waitMs: 125000 }).then(status => {
          if (row.confirmed) return;
          row.status = status.status === 'cancelled' ? 'cancelled' : 'failed';
          row.reason = status.error?.slice(0, 256) || 'READ_FAILED';
          changed();
        });
      });
    } else {
      const found = this.batches.get(request.jobId);
      if (!found || found.ownerId !== ownerId) throw new Error('JOB_NOT_FOUND');
      batch = found;
      after = request.afterVersion ?? -1;
      if (request.cancel && !batch.result.done) {
        batch.jobs.forEach((id, i) => {
          if (['pending', 'running'].includes(batch.result.items[i]!.status)) this.runner.cancel(context, id);
        });
        // Let terminal notifications settle even for a nonblocking cancel.
        await Promise.resolve();
        after = Infinity;
      }
    }
    if (!batch.result.done && batch.result.version <= after && waitMs) {
      await new Promise<void>(resolve => {
        const finish = () => {
          clearTimeout(timer);
          batch.listeners.delete(notify);
          resolve();
        };
        const notify = () => { if (batch.result.done || batch.result.version > after) finish(); };
        const timer = setTimeout(finish, Math.min(waitMs, 118000));
        batch.listeners.add(notify);
      });
    }
    return snapshot(batch, 'items' in request || request.cancel ? undefined : request.afterVersion);
  }
}
