import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const genesis = '0'.repeat(64);
const eventKind = z.enum(['policy_applied', 'policy_denied', 'member_added', 'member_revoked', 'recipe_run']);
const outcome = z.enum(['success', 'denied', 'failure']);
const checkpointSchema = z.strictObject({ chain: z.string().uuid(), sequence: z.number().int().nonnegative(), hash });
const recordSchema = z.strictObject({
  chain: z.string().uuid(), sequence: z.number().int().positive(), previous: hash, hash,
  kind: eventKind, outcome, hour: z.number().int().nonnegative(),
});
type Record = z.infer<typeof recordSchema>;
export type AuditCheckpoint = z.infer<typeof checkpointSchema>;

function digest({ chain, sequence, previous, kind, outcome: result, hour }: Omit<Record, 'hash'>) {
  return createHash('sha256').update(JSON.stringify(['browsen-audit-v1', chain, sequence,
    previous, kind, result, hour])).digest('hex');
}

export interface SiemSink {
  // Append idempotently by (chain, sequence), with the checkpoint retained independently.
  append(records: readonly Readonly<Record>[], checkpoint: Readonly<AuditCheckpoint>): Promise<void>;
}

export class SiemAuditExporter {
  #pending: Readonly<Record>[] = [];
  #head: Readonly<AuditCheckpoint>;
  #exporting = false;

  constructor(checkpoint: AuditCheckpoint = { chain: randomUUID(), sequence: 0, hash: genesis }) {
    this.#head = Object.freeze(checkpointSchema.parse(checkpoint));
  }

  append(kind: z.infer<typeof eventKind>, result: z.infer<typeof outcome>, now = Date.now()) {
    const fields = {
      chain: this.#head.chain,
      sequence: this.#head.sequence + 1,
      previous: this.#head.hash,
      kind: eventKind.parse(kind),
      outcome: outcome.parse(result),
      hour: Math.floor(now / 3_600_000),
    };
    const record = Object.freeze(recordSchema.parse({ ...fields, hash: digest(fields) }));
    this.#head = Object.freeze({ chain: record.chain, sequence: record.sequence, hash: record.hash });
    this.#pending.push(record);
    return record;
  }

  async flush(sink: SiemSink): Promise<void> {
    if (this.#exporting) throw new Error('Audit export already running');
    if (!this.#pending.length) return;
    this.#exporting = true;
    const batch = Object.freeze(this.#pending.slice());
    const head = this.#head;
    try {
      await sink.append(batch, head);
      this.#pending.splice(0, batch.length);
    } finally {
      this.#exporting = false;
    }
  }
}

export function verifyAudit(records: readonly unknown[], before: AuditCheckpoint, after: AuditCheckpoint): boolean {
  const start = checkpointSchema.safeParse(before);
  const end = checkpointSchema.safeParse(after);
  if (!start.success || !end.success) return false;
  const { chain } = start.data;
  let { sequence, hash: head } = start.data;
  for (const input of records) {
    const parsed = recordSchema.safeParse(input);
    if (!parsed.success) return false;
    const record = parsed.data;
    if (record.chain !== chain || record.sequence !== ++sequence ||
        record.previous !== head || record.hash !== digest(record)) return false;
    head = record.hash;
  }
  return chain === end.data.chain && sequence === end.data.sequence && head === end.data.hash;
}

export class LocalRoiMetrics {
  #milliseconds = 0;
  #tokens = 0;

  record(baselineMs: number, actualMs: number, baselineTokens: number, actualTokens: number) {
    if (![baselineMs, actualMs, baselineTokens, actualTokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
      throw new Error('Invalid ROI measurement');
    }
    const milliseconds = this.#milliseconds + (baselineMs - actualMs);
    const tokens = this.#tokens + (baselineTokens - actualTokens);
    if (!Number.isSafeInteger(milliseconds) || !Number.isSafeInteger(tokens)) throw new Error('ROI counter overflow');
    this.#milliseconds = milliseconds;
    this.#tokens = tokens;
  }

  totals() {
    return { hoursSaved: this.#milliseconds / 3_600_000, tokensSaved: this.#tokens };
  }
}
