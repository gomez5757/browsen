import { z } from 'zod';

const bytes = z.int().nonnegative();
const sample = z.object({ usedSize: bytes, totalSize: bytes });
const pair = z.union([
  z.object({ before: sample, after: sample }),
  z.tuple([sample, sample]).transform(([before, after]) => ({ before, after })),
  z.object({ usedBefore: bytes, totalBefore: bytes, usedAfter: bytes, totalAfter: bytes }).transform(m => ({
    before: { usedSize: m.usedBefore, totalSize: m.totalBefore },
    after: { usedSize: m.usedAfter, totalSize: m.totalAfter },
  })),
]);

export function aggregateMemory(input: unknown, second?: unknown) {
  const parsed = pair.safeParse(second === undefined ? input : [input, second]);
  if (!parsed.success) return null;
  const { before, after } = parsed.data;
  const deltaBytes = after.usedSize - before.usedSize;
  // A drop is consistent with GC between samples, not proof of a specific collection.
  return { usedBefore: before.usedSize, totalBefore: before.totalSize,
    usedAfter: after.usedSize, totalAfter: after.totalSize, deltaBytes, gcObserved: deltaBytes < 0 };
}
