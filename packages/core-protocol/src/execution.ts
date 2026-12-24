import { z } from 'zod';
import { ActionSchema, DocumentTargetSchema, ModeEpochSchema, actionMatchesDocument } from './authority.js';
import type { ActionRequest } from './authority.js';
import { IdSchema, TimestampSchema, ownObject } from './common.js';
import { BrowsenErrorSchema } from './events.js';
import type { SequencedEvent } from './events.js';
import type { CapabilitySet } from './handshake.js';
import { SnapshotNodeSchema } from './snapshot.js';

export const ReceiptStateSchema = z.enum([
  'prepared', 'approved', 'ready', 'dispatched', 'verified', 'effect_unknown', 'cancelled', 'failed',
]);
export type ReceiptState = z.infer<typeof ReceiptStateSchema>;
export const ActionReceiptSchema = ownObject(z.strictObject({
  sessionId: IdSchema, jobId: IdSchema, branchKey: IdSchema.optional(), actionId: IdSchema,
  payloadHash: IdSchema, modeEpoch: ModeEpochSchema, state: ReceiptStateSchema,
  verified: z.boolean(), reason: z.string().min(1).max(1024).optional(),
  createdAt: TimestampSchema, updatedAt: TimestampSchema,
}).refine(r => r.verified === (r.state === 'verified'), 'Inconsistent verification state')
  .refine(r => Date.parse(r.updatedAt) >= Date.parse(r.createdAt), 'Receipt predates creation'));
export type ActionReceipt = z.infer<typeof ActionReceiptSchema>;
export const JobReceiptSchema = ActionReceiptSchema;
export type JobReceipt = z.infer<typeof JobReceiptSchema>;

export const CommandEnvelopeSchema = z.strictObject({
  requestId: IdSchema,
  idempotencyKey: IdSchema,
  timeoutMs: z.int().positive().max(2_147_483_647),
  grantId: IdSchema,
});
export type CommandEnvelope = z.infer<typeof CommandEnvelopeSchema>;

export const StepOutcomeSchema = z.enum(['pending', 'applied', 'failed', 'unknown_result']);
export type StepOutcome = z.infer<typeof StepOutcomeSchema>;

export const BatchActionStepSchema = DocumentTargetSchema.extend({
  stepId: IdSchema,
  action: ActionSchema,
  approvalId: IdSchema.optional(),
}).refine(({ action, document }) => actionMatchesDocument(action, document), 'Step refers to a different document');
export type BatchActionStep = z.infer<typeof BatchActionStepSchema>;

const uniqueStepIds = (steps: readonly { stepId: string }[]) =>
  new Set(steps.map(step => step.stepId)).size === steps.length;

export const BatchActionRequestSchema = CommandEnvelopeSchema.extend({
  steps: z.array(BatchActionStepSchema).min(1).refine(uniqueStepIds, 'Duplicate step ID'),
}).refine(({ steps: [first, ...rest] }) => first !== undefined && rest.every(step =>
  step.origin === first.origin && step.document.profileId === first.document.profileId &&
  step.document.tabId === first.document.tabId), 'A batch must stay within one origin, profile and tab');
export type BatchActionRequest = z.infer<typeof BatchActionRequestSchema>;

export const StepResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({ stepId: IdSchema, outcome: z.literal('pending') }),
  z.strictObject({ stepId: IdSchema, outcome: z.literal('applied'), snapshot: SnapshotNodeSchema.optional() }),
  z.strictObject({ stepId: IdSchema, outcome: z.literal('failed'), error: BrowsenErrorSchema })
    .refine(({ error }) => error.code !== 'UNKNOWN_RESULT'),
  z.strictObject({ stepId: IdSchema, outcome: z.literal('unknown_result'), error: BrowsenErrorSchema })
    .refine(({ error }) => error.code === 'UNKNOWN_RESULT'),
]);
export type StepResult = z.infer<typeof StepResultSchema>;

export const BatchActionResultSchema = z.strictObject({
  requestId: IdSchema,
  steps: z.array(StepResultSchema).min(1).refine(uniqueStepIds, 'Duplicate step ID'),
});
export type BatchActionResult = z.infer<typeof BatchActionResultSchema>;

export const BrowserDriverKindSchema = z.enum(['cdp', 'bidi', 'webextension']);
export type BrowserDriverKind = z.infer<typeof BrowserDriverKindSchema>;

export interface BrowserDriver {
  readonly kind: BrowserDriverKind;
  readonly capabilities: CapabilitySet;
  /** Implementations revalidate authority and the live target immediately before dispatch. */
  execute(
    command: CommandEnvelope,
    request: Omit<ActionRequest, 'grantId'> & { stepId: string; approvalId?: string },
    signal: AbortSignal,
  ): Promise<StepResult>;
  subscribe(listener: (event: SequencedEvent) => void): () => void;
}
