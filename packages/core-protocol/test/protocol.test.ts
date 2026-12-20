import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import * as protocol from '../src/index.js';

const origin = 'https://example.test:8443';
const principal = { clientId: 'client', deviceId: 'device' };
const document = { profileId: 'profile', tabId: 2, frameId: 0, documentId: 'doc', generation: 0 };
const target = { document, origin };
const element = { ref: '@e1', document };
const envelope = { requestId: 'request', idempotencyKey: 'key', grantId: 'grant', timeoutMs: 1_000 };
const action = { kind: 'click', element };
const request = { principal, ...target, action, grantId: 'grant' };
const expiresAt = '2030-01-01T00:00:00Z';
const error = { code: 'UNKNOWN_RESULT', message: 'Interrupted after dispatch' };
const money = { raw: '001,230 KWD', type: 'money', value: '1230', currency: 'KWD', scale: 3 };
const coverage = { state: 'partial', observedCount: 1 };

it('preserves own-field validation through Zod object composition', () => {
  const principalSchema = protocol.PrincipalSchema;
  const extended = principalSchema.extend({ stage: z.number().optional() });
  const cases = [
    [principalSchema.strict(), principal],
    [principalSchema.pick({ clientId: true }), { clientId: principal.clientId }],
    [extended, principal],
    [principalSchema.optional(), principal],
    [principalSchema.partial(), {}],
    [principalSchema.omit({ deviceId: true }), { clientId: principal.clientId }],
    [protocol.BatchActionStepSchema, { ...target, action, stepId: 'step' }],
  ] as const;
  for (const [schema, valid] of cases) {
    expect(schema.safeParse(valid).success).toBe(true);
    expect(schema.safeParse(Object.assign(Object.create({ extra: 1 }), valid)).success).toBe(false);
  }
  const inheritedStage = Object.create(Object.defineProperty({}, 'stage', { value: 1 }));
  expect(extended.safeParse(Object.assign(inheritedStage, principal)).success).toBe(false);
  expect(principalSchema.optional().parse(undefined)).toBeUndefined();
});

describe('framing', () => {
  it('uses a four-byte little-endian byte count and keeps incomplete frames', () => {
    const first = protocol.encodeFrame('á🙂');
    const second = protocol.encodeFrame({ ok: true });
    expect([...first.slice(0, 4)]).toEqual([8, 0, 0, 0]);
    const result = protocol.decodeFrames(Uint8Array.from([...first, ...second.slice(0, 5)]));
    expect(result.messages).toEqual(['á🙂']);
    expect(result.remainder).toEqual(second.slice(0, 5));
    expect(protocol.decodeFrames(Uint8Array.from([...result.remainder, ...second.slice(5)]))).toEqual({
      messages: [{ ok: true }], remainder: new Uint8Array(),
    });
  });

  it('rejects oversized prefixes immediately and checks UTF-8, JSON and empty frames', () => {
    expect(() => protocol.encodeFrame('á', 3)).toThrow();
    expect(() => protocol.encodeFrame(undefined)).toThrow();
    expect(() => protocol.decodeFrames(Uint8Array.of(5, 0, 0, 0), 4)).toThrow();
    expect(() => protocol.decodeFrames(Uint8Array.of(0, 0, 0, 0))).toThrow();
    expect(() => protocol.decodeFrames(Uint8Array.of(1, 0, 0, 0, 0xff))).toThrow();
    expect(() => protocol.decodeFrames(Uint8Array.of(1, 0, 0, 0, 0x7b))).toThrow();
  });

  it('round-trips arbitrary JSON values', () => {
    fc.assert(fc.property(fc.jsonValue(), value => {
      expect(protocol.decodeFrames(protocol.encodeFrame(value)).messages).toEqual([JSON.parse(JSON.stringify(value))]);
    }));
  });

  it('encodes ASCII, Unicode, escaped characters and lone surrogates to the exact UTF-8 bytes', () => {
    for (const message of [null, 123, { ascii: 'hello' }, 'ñ漢🦊', '\ud800', '\u0000\\"', { text: 'é'.repeat(2048) }]) {
      const payload = new TextEncoder().encode(JSON.stringify(message));
      const frame = protocol.encodeFrame(message, payload.length);
      expect(frame).toHaveLength(4 + payload.length);
      expect(new DataView(frame.buffer, frame.byteOffset).getUint32(0, true)).toBe(payload.length);
      expect(frame.subarray(4)).toEqual(payload);
      expect(() => protocol.encodeFrame(message, payload.length - 1)).toThrow();
    }
  });

  it('retains the public frame limit and rejects invalid encoding limits', () => {
    expect(protocol.MAX_FRAME_BYTES).toBe(1024 * 1024);
    for (const limit of [0, -1, 1.5, NaN, Infinity, protocol.MAX_FRAME_BYTES + 1]) {
      expect(() => protocol.encodeFrame(1, limit)).toThrow(/limit/);
    }
  });
});

describe('handshake', () => {
  const capabilities = { features: ['snapshot-diff'], security: ['origin-binding'] };
  const current = { minVersion: protocol.PROTOCOL_VERSION - 1, maxVersion: protocol.PROTOCOL_VERSION, capabilities };
  const previous = { ...current, maxVersion: current.minVersion, capabilities: { ...capabilities, features: [] } };

  it('selects the highest common version in either endpoint direction', () => {
    expect(protocol.HandshakeRequestSchema.parse(current)).toEqual(current);
    expect(protocol.negotiateCapabilities(current, current)).toMatchObject({ ok: true, version: current.maxVersion });
    for (const [client, host] of [[current, previous], [previous, current]] as const) {
      const result = protocol.negotiateCapabilities(client, host);
      expect(protocol.HandshakeResponseSchema.parse(result)).toEqual({
        ok: true, version: previous.maxVersion, capabilities: previous.capabilities,
      });
    }
  });

  it('rejects range gaps, security mismatches, malformed capabilities and required feature loss', () => {
    const downgraded = { ...previous, capabilities: { ...previous.capabilities, security: [] } };
    expect(protocol.negotiateCapabilities(current, downgraded)).toMatchObject({ ok: false, code: 'SECURITY_DOWNGRADE' });
    expect(protocol.negotiateCapabilities(downgraded, current)).toMatchObject({ ok: false, code: 'SECURITY_DOWNGRADE' });
    expect(protocol.negotiateCapabilities({ ...current, minVersion: current.maxVersion }, previous))
      .toMatchObject({ ok: false, code: 'VERSION_INCOMPATIBLE' });
    expect(protocol.negotiateCapabilities({ ...current, requiredFeatures: capabilities.features }, previous))
      .toMatchObject({ ok: false, code: 'CAPABILITY_INCOMPATIBLE' });
    expect(protocol.CapabilitySetSchema.safeParse({ ...capabilities, features: ['origin-binding'] }).success).toBe(false);
    expect(protocol.HandshakeRequestSchema.safeParse({ ...current, minVersion: current.maxVersion + 1 }).success).toBe(false);
    expect(protocol.HandshakeResponseSchema.safeParse({ ok: false, code: 'SECURITY_DOWNGRADE', version: 1 }).success).toBe(false);
  });
});

describe('authority', () => {
  const grant = { id: 'grant', ...principal, profileId: 'profile', tabId: 2, origin, mode: 'interactive',
    expiresAt, revocable: true, policyVersion: 'v1' };

  it('validates scoped grants and rejects wildcards, paths and irrevocable grants', () => {
    expect(protocol.GrantSchema.parse(grant)).toEqual(grant);
    for (const invalid of ['https://*.example.test', origin + '/path', 'https://user@example.test', 'null']) {
      expect(protocol.GrantSchema.safeParse({ ...grant, origin: invalid }).success).toBe(false);
    }
    expect(protocol.GrantSchema.safeParse({ ...grant, revocable: false }).success).toBe(false);
    expect(protocol.GrantSchema.safeParse({ ...grant, expiresAt: 'tomorrow' }).success).toBe(false);
  });

  it('validates closed actions and document bindings', () => {
    expect(protocol.ActionRequestSchema.parse(request)).toEqual(request);
    expect(protocol.ActionRequestSchema.safeParse({
      ...request, action: { ...action, element: { ...element, document: { ...document, generation: 1 } } },
    }).success).toBe(false);
    expect(protocol.ActionRequestSchema.safeParse({ ...request, action: { kind: 'evaluate', script: '1' } }).success).toBe(false);
    expect(protocol.ActionRequestSchema.safeParse({ ...request, action: { kind: 'network_summary' } }).success).toBe(false);
  });

  it('recognises permanent deletion as a kind and requires an element on the action', () => {
    const kind = 'permanent_delete';
    expect([...protocol.ActionKindSchema.options].sort()).toEqual(
      protocol.ActionSchema.options.map(variant => variant.shape.kind.value).sort(),
    );
    expect(protocol.ActionKindSchema.parse(kind)).toBe(kind);
    expect(protocol.ActionRequestSchema.parse({ ...request, action: { kind, element } })).toMatchObject({ action: { kind, element } });
    expect(protocol.ActionSchema.safeParse({ kind }).success).toBe(false);
  });
});

describe('snapshots and exact data', () => {
  it('binds numbered refs to documents and validates nodes, diffs and pages', () => {
    const node = { element, role: 'button', name: 'Save' };
    expect(protocol.SnapshotNodeSchema.parse({ ...node, children: [{ role: 'text', name: 'Save' }] })).toMatchObject(node);
    expect(protocol.ElementRefSchema.safeParse({ ...element, ref: '@e01' }).success).toBe(false);
    expect(protocol.SnapshotDiffSchema.safeParse({ document, fromGeneration: 0, upserted: [], removed: [] }).success).toBe(false);
    expect(protocol.SnapshotDiffSchema.parse({
      document: { ...document, generation: 1 }, fromGeneration: 0,
      upserted: [{ ...node, element: { ...element, document: { ...document, generation: 1 } } }], removed: [element],
    })).toMatchObject({ fromGeneration: 0 });
    expect(protocol.PagedResultSchema.parse({ cursor: null, nextCursor: 'opaque', coverage, items: [money] })).toMatchObject({ coverage });
    expect(protocol.PagedResultSchema.safeParse({ cursor: null, nextCursor: null, coverage: 'all', items: [] }).success).toBe(false);
  });

  it('preserves leading zeros and exact minor units', () => {
    const id = { raw: '00123', type: 'string', value: '00123' };
    expect(protocol.TypedValueSchema.parse(id)).toEqual(id);
    expect(protocol.TypedValueSchema.parse(money)).toEqual(money);
    expect(protocol.TypedValueSchema.safeParse({ ...money, scale: 2 }).success).toBe(false);
    expect(protocol.TypedValueSchema.safeParse({ ...money, value: 1.23 }).success).toBe(false);
    expect(protocol.TypedValueSchema.parse({ ...money, value: '9007199254740993123' }).value).toBe('9007199254740993123');
  });
});

describe('execution and events', () => {
  it('rejects a batch spanning two origins or tabs under one grant', () => {
    const first = { stepId: 'first', ...target, action };
    const read = { kind: 'snapshot' };
    const otherPort = { stepId: 'second', ...target, origin: 'https://example.test:8444', action: read };
    const otherTab = { stepId: 'second', ...target, document: { ...document, tabId: 3 }, action: read };
    for (const second of [otherPort, otherTab]) {
      expect(protocol.BatchActionRequestSchema.safeParse({ ...envelope, steps: [first, second] }).success).toBe(false);
    }
    const sameTab = { ...otherTab, document: { ...document, frameId: 1, documentId: 'frame' } };
    expect(protocol.BatchActionRequestSchema.safeParse({ ...envelope, steps: [first, sameTab] }).success).toBe(true);
  });

  it('validates envelopes and keeps uncertain writes distinct from failures', () => {
    const steps = [{ stepId: 'step', ...target, action }];
    expect(protocol.BatchActionRequestSchema.parse({ ...envelope, steps }).steps).toEqual(steps);
    expect(protocol.BatchActionRequestSchema.safeParse({ ...envelope, steps: [...steps, ...steps] }).success).toBe(false);
    expect(protocol.CommandEnvelopeSchema.safeParse({ ...envelope, timeoutMs: 0 }).success).toBe(false);
    const result = { requestId: 'request', steps: [{ stepId: 'step', outcome: 'unknown_result', error }] };
    expect(protocol.BatchActionResultSchema.parse(result)).toEqual(result);
    expect(protocol.BatchActionResultSchema.safeParse({
      ...result, steps: [{ stepId: 'step', outcome: 'failed', error }],
    }).success).toBe(false);
  });

  it('validates sequence numbers, structured errors and attachment limits', () => {
    const event = { streamId: 'session', sequence: 0, timestamp: expiresAt, type: 'error', error };
    expect(protocol.SequencedEventSchema.parse(event)).toEqual(event);
    expect(protocol.SequencedEventSchema.safeParse({ ...event, sequence: -1 }).success).toBe(false);
    expect(protocol.BrowsenErrorSchema.safeParse({ code: protocol.STALE_REF, message: 'Reloaded' }).success).toBe(true);
    expect(protocol.BrowsenErrorSchema.safeParse({ ...error, retryable: true }).success).toBe(false);
    const attachment = { id: 'blob', mediaType: 'image/webp', sizeBytes: 10, createdAt: '2029-12-31T23:59:30Z', expiresAt };
    expect(protocol.AttachmentHandleSchema.parse(attachment)).toEqual(attachment);
    expect(protocol.AttachmentHandleSchema.safeParse({ ...attachment, sizeBytes: protocol.MAX_ATTACHMENT_BYTES + 1 }).success).toBe(false);
    expect(protocol.AttachmentHandleSchema.safeParse({ ...attachment, createdAt: expiresAt }).success).toBe(false);
    expect(protocol.AttachmentHandleSchema.safeParse({ ...attachment, createdAt: '2029-01-01T00:00:00Z' }).success).toBe(false);
  });
});

describe('consent and advanced workflows', () => {
  it('requires exact approval bindings for payment amount and recipient', () => {
    const approval = { id: 'approval', ...request, action: { kind: 'payment', element, amount: money, recipient: 'seller' },
      expiresAt, policyVersion: 'v1' };
    expect(protocol.ApprovalRequestSchema.parse(approval)).toEqual(approval);
    expect(protocol.ApprovalRequestSchema.safeParse({ ...approval, action: { ...approval.action, recipient: '' } }).success).toBe(false);
    expect(protocol.ApprovalRequestSchema.safeParse({ ...approval, policyVersion: undefined }).success).toBe(false);
  });

  it('validates opaque PII bindings and rejects embedded source values', () => {
    const pii = { ref: 'opaque', sessionId: 'session', sourceOrigin: origin, targetOrigin: origin, targetField: element, expiresAt, oneTime: true };
    expect(protocol.OpaquePiiRefSchema.parse(pii)).toEqual(pii);
    expect(protocol.OpaquePiiRefSchema.safeParse({ ...pii, value: 'secret' }).success).toBe(false);
    expect(protocol.OpaquePiiRefSchema.safeParse({ ...pii, oneTime: false }).success).toBe(false);
  });

  it('accepts declarative recipes and rejects executable or undeclared steps', () => {
    const recipe = { id: 'recipe', version: 1, permissions: [{ origin, actions: ['click'] }],
      steps: [{ stepId: 'step', origin, action: { kind: 'click', selector: '#save' } }] };
    expect(protocol.RecipeSchema.parse(recipe)).toEqual(recipe);
    expect(protocol.RecipeSchema.safeParse({ ...recipe, steps: [{ ...recipe.steps[0], script: '1' }] }).success).toBe(false);
    expect(protocol.RecipeSchema.safeParse({ ...recipe, permissions: [] }).success).toBe(false);
  });

  it('validates evidence links and prevents a clean verdict on partial data', () => {
    const right = { ...target, document: { ...document, tabId: 3 } };
    expect(protocol.ReconcileConfigSchema.parse({
      left: target, right, keyFields: ['id'], compareFields: ['amount'],
    })).toMatchObject({ keyFields: ['id'] });
    const evidence = { ...target, element };
    const result = { status: 'inconclusive', matches: [{ key: '00123', left: evidence, right: { ...right } }],
      missing: [], duplicates: [], diffs: [], coverage: { left: coverage, right: coverage } };
    expect(protocol.ReconcileResultSchema.parse(result)).toEqual(result);
    expect(protocol.ReconcileResultSchema.safeParse({ ...result, status: 'all_matched' }).success).toBe(false);
  });
});
