import { z } from 'zod';
import { ActionRequestSchema, DocumentTargetSchema } from './authority.js';
import { IdSchema, OriginSchema, TimestampSchema, ownObject, withOwnFields } from './common.js';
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

const diagnostic = <T extends z.ZodRawShape>(shape: T) => ownObject(z.strictObject(shape));
const duration = z.number().finite().nonnegative();
export const EmulateSchema = diagnostic({ width: z.int().min(200).max(4000).optional(), height: z.int().min(200).max(4000).optional(),
  mobile: z.boolean().optional(), colorScheme: z.enum(['dark', 'light']).optional(), reducedMotion: z.boolean().optional(),
  cpuRate: z.literal([1, 2, 4, 6]).optional(),
  network: z.union([z.enum(['offline', 'slow3g', 'fast3g']), diagnostic({
    latencyMs: duration, downBps: duration, upBps: duration,
  })]).optional(),
  geolocation: diagnostic({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracy: z.number().positive().optional() }).optional(),
});
export type Emulate = z.infer<typeof EmulateSchema>;

const phase = duration.nullable();
export const WaterfallSchema = diagnostic({
  queueMs: phase, dnsMs: phase, connectMs: phase, tlsMs: phase, sendMs: phase,
  ttfbMs: phase, downloadMs: phase, estimated: z.boolean(), incomplete: z.boolean(),
});
export type Waterfall = z.infer<typeof WaterfallSchema>;

const captureId = z.string().regex(/^n_[0-9a-f-]{36}$/);
export const WaterfallViewSchema = diagnostic({
  view: z.literal('waterfall'), networkId: captureId.optional(), captureId: captureId.optional(),
  cursor: z.string().regex(/^n_[0-9a-f-]{36}:\d{1,4}$/).optional(),
}).refine(v => !!v.networkId !== !!v.captureId);

export type DiagnosticOptions = { memory?: boolean; audit?: boolean; coverage?: boolean };
export type Profile = Pick<DiagnosticOptions, 'coverage'>;

const bytes = z.int().nonnegative();
export const MemorySchema = diagnostic({
  beforeBytes: bytes, afterBytes: bytes, deltaBytes: z.int(),
}).refine(m => m.afterBytes - m.beforeBytes === m.deltaBytes, 'Invalid heap delta');
export type Memory = z.infer<typeof MemorySchema>;

const range = diagnostic({ start: bytes, end: bytes }).refine(r => r.start < r.end);
const sheet = diagnostic({
  styleSheetId: IdSchema,
  ranges: withOwnFields(z.array(range).refine(rs => rs.every((r, i) =>
    i === 0 || rs[i - 1]!.end < r.start), 'Expected sorted, merged ranges')),
});
export const CssCoverageSchema = diagnostic({
  sheets: withOwnFields(z.array(sheet).refine(sheets =>
    new Set(sheets.map(s => s.styleSheetId)).size === sheets.length, 'Duplicate stylesheet')),
});
export type CssCoverage = z.infer<typeof CssCoverageSchema>;

export const AuditSchema = diagnostic({
  version: z.int().positive(), evidence: withOwnFields(z.array(IdSchema)),
  confidence: z.number().min(0).max(1),
});
export type Audit = z.infer<typeof AuditSchema>;
