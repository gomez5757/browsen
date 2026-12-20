import type { Action, ActionRequest, AuthorityMode, Grant, Principal } from './authority.js';
import type { CapabilitySet, HandshakeResponse } from './handshake.js';
import type { DocumentRef, ElementRef, MoneyValue } from './snapshot.js';
import { inheritedField } from './own-fields.js';
import { normalizeSitePattern, type SitePolicy } from './site-policy.js';
export { blockedSiteOrigin } from './site-policy.js';

export type { Action, ActionRequest, AuthorityMode, Grant, Principal } from './authority.js';
export type { BridgeRole, ClientMaxMode } from './authority.js';
export { LIVE_ACTIONS } from './live-actions.js';
export type { LiveActionName } from './live-actions.js';
export type { CapabilitySet, HandshakeResponse } from './handshake.js';
export type { DocumentRef } from './snapshot.js';
export type { ViewerAccess, ViewerDialog, ViewerInputEvent, ViewerMouseButton, ViewerTab } from './viewer.js';

export const PROTOCOL_VERSION = 2;
export const MIN_PROTOCOL_VERSION = PROTOCOL_VERSION - 1;
export const STALE_REF = 'STALE_REF';

export interface ValidationIssue {
  path: readonly (string | number)[];
  message: string;
}

export type SafeParseResult<T> =
  | { success: true; data: T; error?: never }
  | { success: false; data?: never; error: { issues: ValidationIssue[] } };

export interface ExtensionSchema<T> {
  safeParse(input: unknown): SafeParseResult<T>;
}

const FAIL = Symbol();
type ParseOutcome<T> = T | typeof FAIL;
type Path = ValidationIssue['path'];
type Parser<T> = (input: unknown, issues: ValidationIssue[], path: Path) => ParseOutcome<T>;
type Spec<T> = { [K in keyof T]: Parser<T[K]> };

const ISO_DATE = '(?:(?:\\d\\d[2468][048]|\\d\\d[13579][26]|\\d\\d0[48]|[02468][048]00|[13579][26]00)-02-29|'
  + '\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|(?:02)-(?:0[1-9]|1\\d|2[0-8])))';
const TIMESTAMP_RE = new RegExp(`^${ISO_DATE}T(?:[01]\\d|2[0-3]):[0-5]\\d:[0-5]\\d(?:\\.\\d{3})?Z$`);
const CAPABILITY_NAME_RE = /^[a-z][a-z0-9-]*$/;
const ELEMENT_REF_RE = /^@e[1-9][0-9]*$/;
const EXACT_INT_RE = /^-?(?:0|[1-9][0-9]*)$/;
const CURRENCY_RE = /^[A-Z]{3}$/;

const HANDSHAKE_ERROR_CODES = new Set<Extract<HandshakeResponse, { ok: false }>['code']>([
  'INVALID_HANDSHAKE', 'VERSION_INCOMPATIBLE', 'SECURITY_DOWNGRADE', 'CAPABILITY_INCOMPATIBLE',
]);
const AUTHORITY_MODES = new Set<AuthorityMode>(['strict_read', 'interactive', 'advanced_diagnostic']);

function fail(issues: ValidationIssue[], path: Path): typeof FAIL {
  issues.push({ path, message: 'Invalid' });
  return FAIL;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function strictObj<T extends object>(
  input: unknown, spec: Spec<T>, issues: ValidationIssue[], path: Path,
): ParseOutcome<T> {
  if (!isRecord(input)) return fail(issues, path);
  for (const key in input) {
    if (!Object.hasOwn(input, key) || !Object.hasOwn(spec, key)) return fail(issues, [...path, key]);
  }

  const output = {} as T;
  for (const key of Object.keys(spec) as (keyof T & string)[]) {
    const field = [...path, key];
    if (!Object.hasOwn(input, key)) return fail(issues, field);
    const value = spec[key](input[key], issues, field);
    if (value === FAIL) return FAIL;
    output[key] = value;
  }
  return output;
}

function object<T extends object>(spec: Spec<T>): Parser<T> {
  return (input, issues, path) => strictObj(input, spec, issues, path);
}

function guard<T>(test: (input: unknown) => input is T): Parser<T> {
  return (input, issues, path) => test(input) ? input : fail(issues, path);
}

function refine<T>(parse: Parser<T>, test: (value: T) => boolean): Parser<T> {
  return (input, issues, path) => {
    const value = parse(input, issues, path);
    if (value === FAIL) return FAIL;
    return test(value) ? value : fail(issues, path);
  };
}

function literal<T extends string | boolean>(value: T): Parser<T> {
  return guard((input): input is T => input === value);
}

function member<T extends string>(values: ReadonlySet<T>): Parser<T> {
  return guard((input): input is T => typeof input === 'string' && values.has(input as T));
}

const parseString = guard(input => typeof input === 'string');
const parseId = refine(parseString, value => value.length > 0 && value.length <= 256 && value.trim() === value);
const parseInt = guard((input): input is number => Number.isSafeInteger(input));
const parseNonnegInt = refine(parseInt, value => value >= 0);
const parsePositiveInt = refine(parseInt, value => value > 0);

function matching(pattern: RegExp, max = Infinity): Parser<string> {
  return refine(parseString, value => value.length <= max && pattern.test(value));
}

function httpUrl(value: string): URL | undefined {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' || url.protocol === 'http:') return url;
  } catch {
    return undefined;
  }
}

const parseOrigin = refine(parseString, value =>
  value.length <= 2048 && !value.includes('*') && httpUrl(value)?.origin === value,
);

function parseHttpUrl(input: unknown, issues: ValidationIssue[], path: Path): ParseOutcome<string> {
  if (typeof input !== 'string') return fail(issues, path);
  const url = input.trim();
  if (!/^https?:\/\//i.test(url) || !httpUrl(url)) return fail(issues, path);
  return url.replace(/[\t\n\r]/g, '');
}

const parseCapabilityName = matching(CAPABILITY_NAME_RE, 64);

function parseCapabilityList(input: unknown, issues: ValidationIssue[], path: Path): ParseOutcome<string[]> {
  if (!Array.isArray(input) || input.length > 128) return fail(issues, path);
  const inherited = inheritedField(input, []);
  if (inherited !== undefined) return fail(issues, [...path, inherited]);
  const seen = new Set<string>();
  for (let i = 0; i < input.length; i++) {
    const name = parseCapabilityName(input[i], issues, [...path, i]);
    if (name === FAIL) return FAIL;
    if (seen.has(name)) return fail(issues, [...path, i]);
    seen.add(name);
  }
  return [...seen];
}

const parseCapabilitySet = refine(
  object<CapabilitySet>({ features: parseCapabilityList, security: parseCapabilityList }),
  ({ features, security }) => !security.some(name => features.includes(name)),
);

const parseHandshakeSuccess = object<Extract<HandshakeResponse, { ok: true }>>({
  ok: literal(true),
  version: parsePositiveInt,
  capabilities: parseCapabilitySet,
});
const parseHandshakeError = object<Extract<HandshakeResponse, { ok: false }>>({
  ok: literal(false),
  code: member(HANDSHAKE_ERROR_CODES),
});

function parseHandshakeResponse(input: unknown, issues: ValidationIssue[], path: Path): ParseOutcome<HandshakeResponse> {
  if (!isRecord(input)) return fail(issues, path);
  if (!Object.hasOwn(input, 'ok')) return fail(issues, [...path, 'ok']);
  const { ok } = input;
  if (ok === true) return parseHandshakeSuccess(input, issues, path);
  if (ok === false) return parseHandshakeError(input, issues, path);
  return fail(issues, [...path, 'ok']);
}

const parseDocument = object<DocumentRef>({
  profileId: parseId,
  tabId: parseNonnegInt,
  frameId: parseNonnegInt,
  documentId: parseId,
  generation: parseNonnegInt,
});

const parseElement = object<ElementRef>({
  ref: matching(ELEMENT_REF_RE, 32),
  document: parseDocument,
});

const parseMoney = refine(
  object<MoneyValue>({
    raw: parseString,
    type: literal('money'),
    value: matching(EXACT_INT_RE),
    currency: matching(CURRENCY_RE),
    scale: refine(parseNonnegInt, value => value <= 4),
  }),
  ({ currency, scale }) => {
    try {
      return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits === scale;
    } catch {
      return false;
    }
  },
);

const principalSpec: Spec<Principal> = { clientId: parseId, deviceId: parseId };
const parseGrant = object<Grant>({
  ...principalSpec,
  id: parseId,
  profileId: parseId,
  tabId: parseNonnegInt,
  origin: parseOrigin,
  mode: member(AUTHORITY_MODES),
  expiresAt: matching(TIMESTAMP_RE),
  revocable: literal(true),
  policyVersion: parseId,
});

const actionParsers = {
  snapshot: object({ kind: literal('snapshot') }),
  click: object({ kind: literal('click'), element: parseElement }),
  fill: object({ kind: literal('fill'), element: parseElement, text: parseString }),
  fill_pii: object({ kind: literal('fill_pii'), element: parseElement, piiRef: parseId }),
  scroll: object({ kind: literal('scroll'), deltaX: parseInt, deltaY: parseInt }),
  navigate: object({ kind: literal('navigate'), url: parseHttpUrl }),
  payment: object({ kind: literal('payment'), element: parseElement, amount: parseMoney, recipient: parseId }),
  send: object({ kind: literal('send'), element: parseElement, recipient: parseId }),
  oauth: object({ kind: literal('oauth'), element: parseElement, recipient: parseId }),
  sensitive_change: object({ kind: literal('sensitive_change'), element: parseElement, change: parseId }),
  permanent_delete: object({ kind: literal('permanent_delete'), element: parseElement }),
} satisfies { [Kind in Action['kind']]: Parser<Extract<Action, { kind: Kind }>> };

function parseAction(input: unknown, issues: ValidationIssue[], path: Path): ParseOutcome<Action> {
  if (!isRecord(input)) return fail(issues, path);
  if (!Object.hasOwn(input, 'kind')) return fail(issues, [...path, 'kind']);
  const { kind } = input;
  if (typeof kind !== 'string' || !Object.hasOwn(actionParsers, kind)) return fail(issues, [...path, 'kind']);
  return actionParsers[kind as Action['kind']](input, issues, path);
}

export function sameDocument(left: DocumentRef, right: DocumentRef): boolean {
  return left.profileId === right.profileId && left.tabId === right.tabId &&
    left.frameId === right.frameId && left.documentId === right.documentId && left.generation === right.generation;
}

function actionMatchesDocument(action: Action, document: DocumentRef): boolean {
  return !('element' in action) || sameDocument(action.element.document, document);
}

const parseActionRequest = refine(
  object<ActionRequest>({
    document: parseDocument,
    origin: parseOrigin,
    principal: object(principalSpec),
    grantId: parseId,
    action: parseAction,
  }),
  ({ action, document }) => actionMatchesDocument(action, document),
);

function createSchema<T>(parse: Parser<T>): ExtensionSchema<T> {
  return {
    safeParse(input: unknown): SafeParseResult<T> {
      const issues: ValidationIssue[] = [];
      const data = parse(input, issues, []);
      return data === FAIL ? { success: false, error: { issues } } : { success: true, data };
    },
  };
}

export const HandshakeResponseSchema: ExtensionSchema<HandshakeResponse> = createSchema(parseHandshakeResponse);
export const DocumentRefSchema: ExtensionSchema<DocumentRef> = createSchema(parseDocument);
export const GrantSchema: ExtensionSchema<Grant> = createSchema(parseGrant);
export const ActionRequestSchema: ExtensionSchema<ActionRequest> = createSchema(parseActionRequest);

const parseSitePatterns: Parser<string[]> = (input, issues, path) => {
  if (!Array.isArray(input) || input.length > 256) return fail(issues, path);
  const patterns = new Set<string>();
  for (const value of input) {
    const normalized = typeof value === 'string' && normalizeSitePattern(value);
    if (!normalized) return fail(issues, path);
    patterns.add(normalized);
  }
  return [...patterns];
};
const parseSitePolicy = object<SitePolicy>({ allow: parseSitePatterns, block: parseSitePatterns });
export const SitePolicySchema: ExtensionSchema<SitePolicy> = createSchema(parseSitePolicy);
export const HostSitePolicySchema = createSchema(object({
  type: literal('host:site-policy'), connectionId: parseId,
  panicId: refine(parseString, value => value.length <= 256),
  policy: (input, issues, path) => input === null ? null : parseSitePolicy(input, issues, path),
}));
export * from './download-path.js';
