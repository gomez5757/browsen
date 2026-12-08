import { z } from 'zod';
import { ActionRequestSchema, DocumentTargetSchema } from './authority.js';
import { IdSchema, OriginSchema, TimestampSchema } from './common.js';
import { CoverageSchema, ElementRefSchema, TypedValueSchema, sameDocument } from './snapshot.js';

export const ApprovalRequestSchema = ActionRequestSchema.safeExtend({
  id: IdSchema,
  expiresAt: TimestampSchema,
  policyVersion: IdSchema,
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const OpaquePiiRefSchema = z.strictObject({
  ref: IdSchema,
  sessionId: IdSchema,
  sourceOrigin: OriginSchema,
  targetOrigin: OriginSchema,
  targetField: ElementRefSchema,
  expiresAt: TimestampSchema,
  oneTime: z.literal(true),
});
export type OpaquePiiRef = z.infer<typeof OpaquePiiRefSchema>;

const SelectorSchema = z.string().trim().min(1).max(2048);
const RecipeActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('snapshot') }),
  z.strictObject({ kind: z.literal('click'), selector: SelectorSchema }),
  z.strictObject({ kind: z.literal('fill'), selector: SelectorSchema, text: z.string() }),
  z.strictObject({ kind: z.literal('scroll'), deltaX: z.int(), deltaY: z.int() }),
]);
const RecipePermissionSchema = z.strictObject({
  origin: OriginSchema,
  actions: z.array(z.enum(['snapshot', 'click', 'fill', 'scroll'])).min(1),
});

export const RecipeSchema = z.strictObject({
  id: IdSchema,
  version: z.literal(1),
  permissions: z.array(RecipePermissionSchema).min(1),
  steps: z.array(z.strictObject({
    stepId: IdSchema,
    origin: OriginSchema,
    action: RecipeActionSchema,
  })).min(1),
}).refine(({ steps }) => new Set(steps.map(step => step.stepId)).size === steps.length, 'Duplicate step ID')
  .refine(({ permissions, steps }) => steps.every(step => permissions.some(permission =>
    permission.origin === step.origin && permission.actions.includes(step.action.kind))),
  'Every recipe step must have an explicit permission');
export type Recipe = z.infer<typeof RecipeSchema>;

export const ReconcileConfigSchema = z.strictObject({
  left: DocumentTargetSchema,
  right: DocumentTargetSchema,
  keyFields: z.array(IdSchema).min(1),
  compareFields: z.array(IdSchema).min(1),
});
export type ReconcileConfig = z.infer<typeof ReconcileConfigSchema>;

export const EvidenceLinkSchema = DocumentTargetSchema.extend({
  element: ElementRefSchema.optional(),
}).refine(({ document, element }) => !element || sameDocument(document, element.document),
  'Evidence refers to a different document');
export type EvidenceLink = z.infer<typeof EvidenceLinkSchema>;

const SideSchema = z.enum(['left', 'right']);
const EvidencePairSchema = z.strictObject({ key: IdSchema, left: EvidenceLinkSchema, right: EvidenceLinkSchema });

export const ReconcileResultSchema = z.strictObject({
  status: z.enum(['all_matched', 'differences', 'inconclusive']),
  matches: z.array(EvidencePairSchema),
  missing: z.array(z.strictObject({ key: IdSchema, missingFrom: SideSchema, observedAt: EvidenceLinkSchema })),
  duplicates: z.array(z.strictObject({ key: IdSchema, side: SideSchema, evidence: z.array(EvidenceLinkSchema).min(2) })),
  diffs: z.array(EvidencePairSchema.extend({ fields: z.array(z.strictObject({
    field: IdSchema,
    left: TypedValueSchema,
    right: TypedValueSchema,
  })).min(1) })),
  coverage: z.strictObject({ left: CoverageSchema, right: CoverageSchema }),
}).refine(({ status, matches, missing, duplicates, diffs, coverage }) => {
  const complete = coverage.left.state === 'complete' && coverage.right.state === 'complete';
  const hasDifferences = missing.length + duplicates.length + diffs.length > 0;
  if (matches.length > Math.min(coverage.left.observedCount, coverage.right.observedCount)) return false;
  if (missing.some(gap => coverage[gap.missingFrom].state !== 'complete')) return false;
  if (!complete) return status === 'inconclusive';
  if (status === 'all_matched') {
    return !hasDifferences && matches.length === coverage.left.observedCount && matches.length === coverage.right.observedCount;
  }
  return status === 'inconclusive' || hasDifferences;
}, 'Reconciliation verdict must be supported by coverage and evidence');
export type ReconcileResult = z.infer<typeof ReconcileResultSchema>;
