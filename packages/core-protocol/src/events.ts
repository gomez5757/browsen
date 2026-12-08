import { z } from 'zod';
import { IdSchema, TimestampSchema } from './common.js';
import { DocumentRefSchema, STALE_REF } from './snapshot.js';

export const BrowsenErrorCodeSchema = z.enum([
  STALE_REF, 'POLICY_DENIED', 'HANDOVER_REQUIRED', 'TAB_FROZEN', 'TAB_DISCARDED', 'TAB_CLOSED',
  'VERSION_INCOMPATIBLE', 'SECURITY_DOWNGRADE', 'CAPABILITY_INCOMPATIBLE', 'INVALID_HANDSHAKE',
  'UNKNOWN_RESULT', 'RATE_LIMITED', 'TIMEOUT', 'INVALID_REQUEST', 'GRANT_EXPIRED', 'GRANT_REVOKED',
  'APPROVAL_REQUIRED', 'ATTACHMENT_EXPIRED', 'ATTACHMENT_TOO_LARGE', 'DISCONNECTED', 'INTERNAL_ERROR',
]);
export type BrowsenErrorCode = z.infer<typeof BrowsenErrorCodeSchema>;

export const BrowsenErrorSchema = z.strictObject({
  code: BrowsenErrorCodeSchema,
  message: z.string().min(1).max(1024),
  requestId: IdSchema.optional(),
  retryable: z.boolean().optional(),
  retryAfterMs: z.int().nonnegative().optional(),
}).refine(({ code, retryable, retryAfterMs }) =>
  (code !== 'UNKNOWN_RESULT' || retryable !== true) &&
  (retryAfterMs === undefined || (code === 'RATE_LIMITED' && retryable !== false)),
'Invalid retry guidance for error code');
export type BrowsenError = z.infer<typeof BrowsenErrorSchema>;

export const MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024;
export const MAX_ATTACHMENT_TTL_MS = 15 * 60 * 1000;

export const AttachmentHandleSchema = z.strictObject({
  id: IdSchema,
  mediaType: z.string().max(127).regex(/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/i),
  sizeBytes: z.int().nonnegative().max(MAX_ATTACHMENT_BYTES),
  createdAt: TimestampSchema,
  expiresAt: TimestampSchema,
}).refine(({ createdAt, expiresAt }) => {
  const ttl = Date.parse(expiresAt) - Date.parse(createdAt);
  return ttl > 0 && ttl <= MAX_ATTACHMENT_TTL_MS;
}, 'Invalid attachment TTL');
export type AttachmentHandle = z.infer<typeof AttachmentHandleSchema>;

const EventEnvelopeSchema = z.strictObject({
  streamId: IdSchema,
  sequence: z.int().nonnegative(),
  timestamp: TimestampSchema,
});
export const SequencedEventSchema = z.discriminatedUnion('type', [
  EventEnvelopeSchema.extend({ type: z.literal('error'), error: BrowsenErrorSchema }),
  EventEnvelopeSchema.extend({ type: z.literal('attachment'), attachment: AttachmentHandleSchema }),
  EventEnvelopeSchema.extend({ type: z.literal('grant_revoked'), grantId: IdSchema }),
  EventEnvelopeSchema.extend({ type: z.literal('document_changed'), document: DocumentRefSchema }),
  EventEnvelopeSchema.extend({
    type: z.literal('tab_state'),
    document: DocumentRefSchema,
    state: z.enum(['active', 'frozen', 'discarded', 'closed']),
  }),
]);
export type SequencedEvent = z.infer<typeof SequencedEventSchema>;
