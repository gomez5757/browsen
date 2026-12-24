import { z } from 'zod';
import { IdSchema, OriginSchema, TimestampSchema, ownObject, withOwnFields } from './common.js';
import { DocumentRefSchema, ElementRefSchema, MoneyValueSchema, sameDocument } from './snapshot.js';
import type { DocumentRef } from './snapshot.js';
import { BrowserSchema } from './live-actions.js';

export { OriginSchema } from './common.js';

export { LIVE_ACTIONS } from './live-actions.js';
export type { LiveActionName } from './live-actions.js';

export const BridgeRoleSchema = z.enum(['extension', 'cli', 'viewer']);
export type BridgeRole = z.infer<typeof BridgeRoleSchema>;

export const ClientMaxModeSchema = z.enum(['strict_read', 'interactive']);
export type ClientMaxMode = z.infer<typeof ClientMaxModeSchema>;

export const AuthorityModeSchema = z.enum([...ClientMaxModeSchema.options, 'advanced_diagnostic']);
export type AuthorityMode = z.infer<typeof AuthorityModeSchema>;

export const ModeEpochSchema = z.int().nonnegative();
export const OwnerContextSchema = ownObject(z.strictObject({
  ownerId: IdSchema, connectionId: IdSchema, modeEpoch: ModeEpochSchema,
  browser: BrowserSchema, profileId: IdSchema, spaceId: IdSchema,
}));
export type OwnerContext = z.infer<typeof OwnerContextSchema>;
export const DocumentIdentitySchema = DocumentRefSchema;
export type DocumentIdentity = DocumentRef;

export const RejectionCodeSchema = z.enum([
  'EVAL_REQUIRES_NO_ASK', 'NO_BACKGROUND_TARGET', 'USER_ACTION_REQUIRED', 'EFFECT_UNKNOWN',
  'UNSUPPORTED_CAPABILITY', 'VERSION_INCOMPATIBLE', 'CAPABILITY_INCOMPATIBLE',
]);
export type RejectionCode = z.infer<typeof RejectionCodeSchema>;
export const PermissionModeSchema = z.enum(['read_only', 'ask_all', 'ask_sensitive', 'no_ask']);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export function checkEvalMode(mode: PermissionMode) {
  return mode === 'no_ask' ? { ok: true } as const : { ok: false, code: 'EVAL_REQUIRES_NO_ASK' } as const;
}

export const PrincipalSchema = ownObject(z.strictObject({ clientId: IdSchema, deviceId: IdSchema }));
export type Principal = z.infer<typeof PrincipalSchema>;

export const GrantSchema = ownObject(PrincipalSchema.extend({
  id: IdSchema,
  profileId: IdSchema,
  tabId: z.int().nonnegative(),
  origin: OriginSchema,
  mode: AuthorityModeSchema,
  expiresAt: TimestampSchema,
  revocable: z.literal(true),
  policyVersion: IdSchema,
}));
export type Grant = z.infer<typeof GrantSchema>;

const ActionVariants = [
  ownObject(z.strictObject({ kind: z.literal('snapshot') })),
  ownObject(z.strictObject({ kind: z.literal('click'), element: ElementRefSchema })),
  ownObject(z.strictObject({ kind: z.literal('fill'), element: ElementRefSchema, text: z.string() })),
  ownObject(z.strictObject({ kind: z.literal('fill_pii'), element: ElementRefSchema, piiRef: IdSchema })),
  ownObject(z.strictObject({ kind: z.literal('scroll'), deltaX: z.int(), deltaY: z.int() })),
  ownObject(z.strictObject({ kind: z.literal('navigate'), url: z.url({ protocol: /^https?$/ }) })),
  ownObject(z.strictObject({ kind: z.literal('payment'), element: ElementRefSchema, amount: MoneyValueSchema, recipient: IdSchema })),
  ownObject(z.strictObject({ kind: z.literal('send'), element: ElementRefSchema, recipient: IdSchema })),
  ownObject(z.strictObject({ kind: z.literal('oauth'), element: ElementRefSchema, recipient: IdSchema })),
  ownObject(z.strictObject({ kind: z.literal('sensitive_change'), element: ElementRefSchema, change: IdSchema })),
  ownObject(z.strictObject({ kind: z.literal('permanent_delete'), element: ElementRefSchema })),
] as const;
export const ActionSchema = withOwnFields(z.discriminatedUnion('kind', ActionVariants), ['kind']);
export type Action = z.infer<typeof ActionSchema>;
export const ActionKindSchema = z.enum([
  'snapshot', 'click', 'fill', 'fill_pii', 'scroll', 'navigate', 'payment', 'send', 'oauth',
  'sensitive_change', 'permanent_delete',
] as const satisfies readonly Action['kind'][]);
export type ActionKind = z.infer<typeof ActionKindSchema>;

export const DocumentTargetSchema = ownObject(z.strictObject({
  document: DocumentRefSchema,
  origin: OriginSchema,
}));
export type DocumentTarget = z.infer<typeof DocumentTargetSchema>;

export function actionMatchesDocument(action: Action, document: DocumentRef): boolean {
  return !('element' in action) || sameDocument(action.element.document, document);
}

export const ActionRequestSchema = ownObject(DocumentTargetSchema.extend({
  principal: PrincipalSchema,
  grantId: IdSchema,
  action: ActionSchema,
}).refine(({ action, document }) => actionMatchesDocument(action, document), 'Action refers to a different document'));
export type ActionRequest = z.infer<typeof ActionRequestSchema>;

