import * as protocol from '../src/index.js';
import * as extension from '../src/extension.js';
import { describe, expect, expectTypeOf, it } from 'vitest';

type ParseResult = { success: true; data: unknown } | { success: false; error: { issues: readonly unknown[] } };
type Schema = { safeParse(input: unknown): ParseResult };
type Case = [name: string, input: unknown, success: boolean];

function checkParity(classic: Schema, mini: Schema, cases: Case[]): void {
  it.each(cases)('%s', (_name, input, success) => {
    const original = classic.safeParse(input);
    const result = mini.safeParse(input);
    expect(original.success).toBe(success);
    expect(result.success).toBe(success);
    if (original.success && result.success) expect(result.data).toStrictEqual(original.data);
    if (!original.success && !result.success) expect(result.error.issues.length).toBeGreaterThan(0);
  });
}

function withInheritedField<T extends object, Key extends keyof T>(input: T, key: Key): unknown {
  const { [key]: value, ...ownFields } = input;
  const prototype = Object.defineProperty({}, key, { value });
  return Object.assign(Object.create(prototype), ownFields);
}

const document = { profileId: 'default', tabId: 7, frameId: 0, documentId: 'document-1', generation: 1 };
const principal = { clientId: 'client', deviceId: 'device' };
const origin = 'https://example.com';
const element = { ref: '@e1', document };
const grant = {
  ...principal,
  id: 'grant-1',
  profileId: document.profileId,
  tabId: document.tabId,
  origin,
  expiresAt: '2026-12-06T12:00:00Z',
  mode: 'interactive',
  policyVersion: 'policy-1',
  revocable: true,
};

it('exposes the same protocol constants and types', () => {
  expect(extension.PROTOCOL_VERSION).toBe(protocol.PROTOCOL_VERSION);
  expect(extension.MIN_PROTOCOL_VERSION).toBe(protocol.MIN_PROTOCOL_VERSION);
  expect(extension.STALE_REF).toBe(protocol.STALE_REF);
  expect(extension.LIVE_ACTIONS).toBe(protocol.LIVE_ACTIONS);
  expectTypeOf<extension.Action>().toEqualTypeOf<protocol.Action>();
  expectTypeOf<extension.ActionRequest>().toEqualTypeOf<protocol.ActionRequest>();
  expectTypeOf<extension.DocumentRef>().toEqualTypeOf<protocol.DocumentRef>();
  expectTypeOf<extension.Grant>().toEqualTypeOf<protocol.Grant>();
  expectTypeOf<extension.LiveActionName>().toEqualTypeOf<protocol.LiveActionName>();
  expect(protocol.BridgeRoleSchema.options).toEqual(['extension', 'cli', 'viewer']);
  expect(protocol.ClientMaxModeSchema.options).toEqual(['strict_read', 'interactive']);
});

describe('HandshakeResponseSchema', () => {
  const capabilities = { features: ['capture-1'], security: ['local-only'] };
  const response = { ok: true, version: 2, capabilities };
  const features = Array.from({ length: 128 }, (_, index) => `feature-${index}`);
  const errorCodes = ['INVALID_HANDSHAKE', 'VERSION_INCOMPATIBLE', 'SECURITY_DOWNGRADE', 'CAPABILITY_INCOMPATIBLE'];
  const inheritedFeature = Array<string>(1);
  Object.setPrototypeOf(inheritedFeature, Object.create(Array.prototype, { 0: { value: 'capture-1' } }));

  checkParity(protocol.HandshakeResponseSchema, extension.HandshakeResponseSchema, [
    ['accepts a successful response', response, true],
    ['rejects an inherited discriminator', withInheritedField(response, 'ok'), false],
    ['rejects an inherited capability group', { ...response, capabilities: withInheritedField(capabilities, 'security') }, false],
    ['rejects an inherited capability list entry', { ...response, capabilities: { ...capabilities, features: inheritedFeature } }, false],
    ['accepts empty capability lists', { ...response, capabilities: { features: [], security: [] } }, true],
    ['accepts 128 capabilities', { ...response, capabilities: { ...capabilities, features } }, true],
    ['accepts a 64-character capability', { ...response, capabilities: { ...capabilities, features: ['a'.repeat(64)] } }, true],
    ...errorCodes.map((code): Case => [`accepts failure code ${code}`, { ok: false, code }, true]),
    ['rejects an unknown failure code', { ok: false, code: 'OTHER' }, false],
    ['rejects extra fields in the failure response', { ...response, ok: false, code: errorCodes[0] }, false],
    ['rejects extra fields in the successful response', { ...response, code: errorCodes[0] }, false],
    ['rejects a non-boolean discriminator', { ...response, ok: 'true' }, false],
    ['rejects version zero', { ...response, version: 0 }, false],
    ['rejects a fractional version', { ...response, version: 1.5 }, false],
    ['rejects duplicate features', { ...response, capabilities: { ...capabilities, features: ['x', 'x'] } }, false],
    ['rejects duplicate security capabilities', { ...response, capabilities: { ...capabilities, security: ['x', 'x'] } }, false],
    ['rejects overlap between lists', { ...response, capabilities: { ...capabilities, security: ['capture-1'] } }, false],
    ['rejects 129 capabilities', { ...response, capabilities: { ...capabilities, features: [...features, 'extra'] } }, false],
    ['rejects malformed or oversized capability names', {
      ...response, capabilities: { ...capabilities, features: ['Upper', '1start', 'has_space', '', 'a'.repeat(65)] },
    }, false],
    ['rejects extra capability groups', { ...response, capabilities: { ...capabilities, optional: [] } }, false],
  ]);
});

describe('GrantSchema', () => {
  const invalidOrigins = [
    'example.com', 'https://', 'https://*.example.com', 'ftp://example.com', 'https://example.com/',
    'https://example.com/path', 'https://example.com?query=1', 'https://example.com#fragment',
    'https://user:pass@example.com', 'https://EXAMPLE.com', 'https://example.com:443', ' https://example.com',
  ];
  const invalidTimestamps = [
    '2026-12-06T12:00Z', '2026-12-06T12:00:00.1Z', '2026-12-06T12:00:00.12Z',
    '2026-12-06T12:00:00.1234Z', '2026-12-06T12:00:00+00:00', '2026-12-06T12:00:00', '2026-02-30T12:00:00Z',
  ];

  checkParity(protocol.GrantSchema, extension.GrantSchema, [
    ['accepts an interactive grant with a canonical HTTPS origin', grant, true],
    ['accepts a strict-read grant with a canonical HTTP origin and port', {
      ...grant, mode: 'strict_read', origin: 'http://localhost:8080', tabId: 0,
    }, true],
    ['accepts an advanced diagnostic grant with millisecond precision', {
      ...grant, mode: 'advanced_diagnostic', expiresAt: '2026-12-06T12:00:00.123Z',
    }, true],
    ...invalidOrigins.map((value): Case => [`rejects origin ${JSON.stringify(value)}`, { ...grant, origin: value }, false]),
    ['rejects an origin longer than 2048 characters', { ...grant, origin: `https://${'a'.repeat(2041)}` }, false],
    ...invalidTimestamps.map((expiresAt): Case => [`rejects timestamp ${expiresAt}`, { ...grant, expiresAt }, false]),
    ['rejects an unknown authority mode', { ...grant, mode: 'diagnostic' }, false],
    ['rejects a non-revocable grant', { ...grant, revocable: false }, false],
    ['rejects negative tab IDs', { ...grant, tabId: -1 }, false],
    ['rejects fractional tab IDs', { ...grant, tabId: 1.5 }, false],
    ['rejects a missing principal field', { ...grant, deviceId: undefined }, false],
    ['rejects an inherited principal field', withInheritedField(grant, 'deviceId'), false],
    ['rejects an ID with leading spaces', { ...grant, clientId: ' client' }, false],
    ['rejects an ID with trailing spaces', { ...grant, policyVersion: 'policy-1 ' }, false],
    ['rejects extra fields', { ...grant, extra: true }, false],
  ]);
});

describe('DocumentRefSchema', () => {
  checkParity(protocol.DocumentRefSchema, extension.DocumentRefSchema, [
    ['accepts a document', document, true],
    ['accepts ID and numeric boundaries', {
      profileId: 'x', documentId: 'x'.repeat(256), tabId: 0, frameId: Number.MAX_SAFE_INTEGER, generation: 0,
    }, true],
    ['rejects an empty ID', { ...document, profileId: '' }, false],
    ['rejects a 257-character ID', { ...document, documentId: 'x'.repeat(257) }, false],
    ['rejects a padded document ID', { ...document, documentId: '\tdocument-1' }, false],
    ['rejects negative tab IDs', { ...document, tabId: -1 }, false],
    ['rejects fractional frame IDs', { ...document, frameId: 0.5 }, false],
    ['rejects a negative generation', { ...document, generation: -1 }, false],
    ['rejects unsafe integers', { ...document, generation: Number.MAX_SAFE_INTEGER + 1 }, false],
    ['rejects non-number IDs', { ...document, tabId: '7' }, false],
    ['rejects extra fields', { ...document, extra: true }, false],
    ['rejects an inherited required field', withInheritedField(document, 'tabId'), false],
    ['rejects an inherited enumerable extra field', Object.assign(Object.create({ extra: true }), document), false],
    ['accepts a custom prototype with all fields own', Object.assign(Object.create({}), document), true],
  ]);
});

describe('ActionRequestSchema', () => {
  const amount = { type: 'money', raw: '€2.50', value: '250', currency: 'EUR', scale: 2 } as const;
  const payment = { kind: 'payment', element, amount, recipient: 'merchant' } as const;
  const actions = [
    { kind: 'snapshot' },
    { kind: 'click', element },
    { kind: 'fill', element, text: '' },
    { kind: 'fill_pii', element, piiRef: 'email' },
    { kind: 'scroll', deltaX: -10, deltaY: 0 },
    { kind: 'navigate', url: 'https://example.com/path?query=1#fragment' },
    payment,
    { kind: 'send', element, recipient: 'contact' },
    { kind: 'oauth', element, recipient: 'provider' },
    { kind: 'sensitive_change', element, change: 'setting' },
    { kind: 'permanent_delete', element },
  ] satisfies protocol.Action[];
  const request = (action: unknown) => ({ document, origin, principal, grantId: grant.id, action });
  const click = request({ kind: 'click', element });
  const differentDocuments = {
    profileId: 'other-profile', tabId: 8, frameId: 1, documentId: 'other-document', generation: 2,
  } satisfies protocol.DocumentRef;

  checkParity(protocol.ActionRequestSchema, extension.ActionRequestSchema, [
    ...actions.flatMap((action): Case[] => [
      [`accepts ${action.kind}`, request(action), true],
      [`rejects extra fields in ${action.kind}`, request({ ...action, unexpected: true }), false],
    ]),
    ...Object.entries(differentDocuments).map(([field, value]): Case => [
      `rejects a different document ${field}`,
      request({ kind: 'click', element: { ...element, document: { ...document, [field]: value } } }),
      false,
    ]),
    ['rejects an unknown action kind', request({ kind: 'other' }), false],
    ['rejects an inherited action kind', request(withInheritedField({ kind: 'click', element }, 'kind')), false],
    ['rejects an inherited request origin', withInheritedField(click, 'origin'), false],
    ['rejects an inherited nested element reference', request({ kind: 'click', element: withInheritedField(element, 'ref') }), false],
    ['rejects an inherited amount scale', request({ ...payment, amount: withInheritedField(amount, 'scale') }), false],
    ['rejects a noncanonical target origin', { ...click, origin: 'https://example.com/' }, false],
    ['rejects extra request fields', { ...click, extra: true }, false],
    ['rejects extra principal fields', { ...click, principal: { ...principal, extra: true } }, false],
    ['rejects a padded grant ID', { ...click, grantId: 'grant-1 ' }, false],
    ['accepts a 32-character element reference', request({
      kind: 'click', element: { ...element, ref: `@e${'1'.repeat(30)}` },
    }), true],
    ...['e1', '@e0', '@e01', '@e-1', `@e${'1'.repeat(31)}`].map((ref): Case => [
      `rejects malformed reference ${ref}`, request({ kind: 'click', element: { ...element, ref } }), false,
    ]),
    ['rejects a click without an element', request({ kind: 'click' }), false],
    ['rejects non-string fill text', request({ kind: 'fill', element, text: 42 }), false],
    ['rejects an empty PII reference', request({ kind: 'fill_pii', element, piiRef: '' }), false],
    ['rejects a fractional scroll delta', request({ kind: 'scroll', deltaX: 0, deltaY: 0.5 }), false],
    ['accepts HTTP navigation', request({ kind: 'navigate', url: 'http://example.com' }), true],
    ['rejects FTP navigation', request({ kind: 'navigate', url: 'ftp://example.com' }), false],
    ['rejects a relative navigation URL', request({ kind: 'navigate', url: '/relative' }), false],
    ['rejects an empty send recipient', request({ kind: 'send', element, recipient: '' }), false],
    ['rejects a missing OAuth recipient', request({ kind: 'oauth', element }), false],
    ['rejects a padded sensitive change ID', request({ kind: 'sensitive_change', element, change: ' setting' }), false],
    ['accepts a JPY payment with scale 0', request({
      ...payment, amount: { ...amount, raw: '¥250', currency: 'JPY', scale: 0 },
    }), true],
    ['accepts a negative exact integer', request({ ...payment, amount: { ...amount, value: '-250' } }), true],
    ['rejects scale 0 for EUR', request({ ...payment, amount: { ...amount, scale: 0 } }), false],
    ['rejects scale 2 for JPY', request({ ...payment, amount: { ...amount, currency: 'JPY' } }), false],
    ['rejects a fractional scale', request({ ...payment, amount: { ...amount, scale: 2.5 } }), false],
    ['rejects scale above 4', request({ ...payment, amount: { ...amount, scale: 5 } }), false],
    ['rejects a lowercase currency code', request({ ...payment, amount: { ...amount, currency: 'eur' } }), false],
    ['rejects a decimal payment value', request({ ...payment, amount: { ...amount, value: '2.50' } }), false],
    ['rejects a leading zero in the payment value', request({ ...payment, amount: { ...amount, value: '0250' } }), false],
  ]);

  it('identifies documents using the same five fields', () => {
    expect(extension.sameDocument(document, { ...document })).toBe(true);
    for (const [field, value] of Object.entries(differentDocuments)) {
      const other = { ...document, [field]: value };
      expect(extension.sameDocument(document, other)).toBe(protocol.sameDocument(document, other));
      expect(extension.sameDocument(document, other), field).toBe(false);
    }
  });
});
