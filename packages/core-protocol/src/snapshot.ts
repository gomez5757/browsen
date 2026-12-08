import { z } from 'zod';
import { IdSchema, ownObject, withOwnFields } from './common.js';

export const STALE_REF = 'STALE_REF';

export const DocumentRefSchema = ownObject(z.strictObject({
  profileId: IdSchema,
  tabId: z.int().nonnegative(),
  frameId: z.int().nonnegative(),
  documentId: IdSchema,
  generation: z.int().nonnegative(),
}));
export type DocumentRef = z.infer<typeof DocumentRefSchema>;

export function sameDocument(left: DocumentRef, right: DocumentRef): boolean {
  return left.profileId === right.profileId && left.tabId === right.tabId &&
    left.frameId === right.frameId && left.documentId === right.documentId && left.generation === right.generation;
}

export const ElementRefSchema = ownObject(z.strictObject({
  ref: z.string().max(32).regex(/^@e[1-9][0-9]*$/),
  document: DocumentRefSchema,
}));
export type ElementRef = z.infer<typeof ElementRefSchema>;

export const SnapshotNodeSchema = ownObject(z.strictObject({
  element: ElementRefSchema.optional(),
  role: IdSchema,
  name: z.string().optional(),
  text: z.string().optional(),
  get children(): z.ZodOptional<z.ZodArray<typeof SnapshotNodeSchema>> {
    return withOwnFields(z.array(SnapshotNodeSchema)).optional();
  },
}));
export type SnapshotNode = z.infer<typeof SnapshotNodeSchema>;

function nodeMatchesDocument(node: SnapshotNode, document: DocumentRef): boolean {
  return (!node.element || sameDocument(node.element.document, document)) &&
    (node.children?.every(child => nodeMatchesDocument(child, document)) ?? true);
}

export const SnapshotDiffSchema = ownObject(z.strictObject({
  document: DocumentRefSchema,
  fromGeneration: z.int().nonnegative(),
  upserted: withOwnFields(z.array(SnapshotNodeSchema)),
  removed: withOwnFields(z.array(ElementRefSchema)),
}).refine(({ document, fromGeneration, upserted, removed }) => {
  const previous = { ...document, generation: fromGeneration };
  return fromGeneration < document.generation &&
    upserted.every(node => nodeMatchesDocument(node, document)) &&
    removed.every(element => sameDocument(element.document, previous));
}, 'Diff references must belong to their respective document generations'));
export type SnapshotDiff = z.infer<typeof SnapshotDiffSchema>;

export const CoverageStateSchema = z.enum(['complete', 'partial', 'unknown']);
export type CoverageState = z.infer<typeof CoverageStateSchema>;

const coverageEvidence = {
  observedCount: z.int().nonnegative(),
  firstKey: IdSchema.optional(),
  lastKey: IdSchema.optional(),
  reachedEnd: z.boolean().optional(),
  stable: z.boolean().optional(),
};
export const CoverageSchema = withOwnFields(z.discriminatedUnion('state', [
  ownObject(z.strictObject({ ...coverageEvidence, state: z.literal('complete'), reachedEnd: z.literal(true), stable: z.literal(true) })),
  ownObject(z.strictObject({ ...coverageEvidence, state: z.literal('partial') })),
  ownObject(z.strictObject({ ...coverageEvidence, state: z.literal('unknown') })),
]), ['state']);
export type Coverage = z.infer<typeof CoverageSchema>;

const ExactIntegerSchema = z.string().regex(/^-?(?:0|[1-9][0-9]*)$/);
const raw = z.string();
export const MoneyValueSchema = ownObject(z.strictObject({
  raw,
  type: z.literal('money'),
  value: ExactIntegerSchema,
  currency: z.string().regex(/^[A-Z]{3}$/),
  scale: z.int().min(0).max(4),
}).refine(({ currency, scale }) =>
  new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits === scale,
'Scale must match the currency'));
export type MoneyValue = z.infer<typeof MoneyValueSchema>;

export const TypedValueSchema = withOwnFields(z.discriminatedUnion('type', [
  ownObject(z.strictObject({ raw, type: z.literal('string'), value: z.string() })),
  ownObject(z.strictObject({ raw, type: z.literal('integer'), value: ExactIntegerSchema })),
  ownObject(z.strictObject({ raw, type: z.literal('decimal'), value: z.string().regex(/^-?[0-9]+(?:\.[0-9]+)?$/) })),
  ownObject(z.strictObject({ raw, type: z.literal('boolean'), value: z.boolean() })),
  ownObject(z.strictObject({ raw, type: z.literal('null'), value: z.null() })),
  MoneyValueSchema,
]), ['type']);
export type TypedValue = z.infer<typeof TypedValueSchema>;

export function pagedResultSchema<Item extends z.ZodType>(item: Item) {
  return ownObject(z.strictObject({
    cursor: IdSchema.nullable(),
    nextCursor: IdSchema.nullable(),
    coverage: CoverageSchema,
    items: withOwnFields(z.array(item)),
  }));
}

export const PagedResultSchema = pagedResultSchema(TypedValueSchema);
export type PagedResult<Item = TypedValue> = z.infer<ReturnType<typeof pagedResultSchema<z.ZodType<Item>>>>;
