import { z } from 'zod';

const offset = z.int().nonnegative();
const rule = z.object({
  styleSheetId: z.string().regex(/^[\w.-]{1,128}$/),
  startOffset: offset, endOffset: offset, used: z.boolean().optional(),
}).refine(r => r.endOffset >= r.startOffset);
const rules = z.array(rule);
const capture = z.object({
  ranges: rules, totalBytes: z.unknown().optional(), truncated: z.boolean().optional(),
  sheets: z.array(z.object({ styleSheetId: rule.shape.styleSheetId, length: offset.optional() })).optional(),
});

export function aggregateCoverage(input: unknown, total?: unknown) {
  const parsed = capture.safeParse(Array.isArray(input) ? { ranges: input, totalBytes: total } : input);
  if (!parsed.success) return null;
  const { ranges: raw, sheets, truncated } = parsed.data;
  let { totalBytes } = parsed.data;
  if (sheets && !truncated) {
    const sizes = new Map(sheets.map(s => [s.styleSheetId, s.length]));
    if (sizes.size === sheets.length && sheets.every(s => s.length !== undefined) &&
        raw.every(r => r.endOffset <= (sizes.get(r.styleSheetId) ?? -1))) {
      totalBytes = sheets.reduce((sum, s) => sum + s.length!, 0);
    }
  }
  raw.sort((a, b) => a.styleSheetId < b.styleSheetId ? -1 : a.styleSheetId > b.styleSheetId ? 1 :
    a.startOffset - b.startOffset || a.endOffset - b.endOffset);
  const ranges: Omit<z.infer<typeof rule>, 'used'>[] = [];
  for (const { styleSheetId, startOffset, endOffset, used } of raw) {
    if (used === false || startOffset === endOffset) continue;
    const prev = ranges.at(-1);
    if (prev && prev.styleSheetId === styleSheetId && prev.endOffset >= startOffset)
      prev.endOffset = Math.max(prev.endOffset, endOffset);
    else ranges.push({ styleSheetId, startOffset, endOffset });
  }
  const usedBytes = ranges.reduce((sum, r) => sum + r.endOffset - r.startOffset, 0);
  if (truncated || typeof totalBytes !== 'number' || !Number.isSafeInteger(totalBytes) || totalBytes <= 0 ||
      totalBytes < usedBytes || raw.some(r => r.endOffset > totalBytes))
    return { ranges, usedRatio: null, ...(truncated !== undefined && { truncated }) };
  return { ranges, totalBytes, usedBytes, unusedBytes: totalBytes - usedBytes, usedRatio: usedBytes / totalBytes,
    ...(truncated !== undefined && { truncated }) };
}
