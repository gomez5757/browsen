import { z } from 'zod';
import { ownObject, withOwnFields } from './common.js';
import { MAX_FRAME_BYTES } from './limits.js';

export { MAX_FRAME_BYTES } from './limits.js';

// Existing transports advertise v1–v2 until they implement the new routes.
export const PROTOCOL_VERSION = 2;
export const MIN_PROTOCOL_VERSION = 1;
export const MAX_PROTOCOL_VERSION = 3;
export const V3_CAPABILITIES = Object.freeze([
  'ownership-v1', 'verified-v1', 'batch-read-v1', 'flow-v1', 'free-js-v1', 'diagnostics-v1',
] as const);
export type V3Capability = typeof V3_CAPABILITIES[number];
const v3Features = new Set<string>(V3_CAPABILITIES);

const CapabilityNameSchema = z.string().max(64).regex(/^[a-z][a-z0-9-]*$/);
const CapabilityListSchema = withOwnFields(z.array(CapabilityNameSchema).max(128)
  .refine(values => new Set(values).size === values.length, 'Duplicate capability'));

export const CapabilitySetSchema = ownObject(z.strictObject({
  features: CapabilityListSchema,
  security: CapabilityListSchema,
}).refine(({ features, security }) => !security.some(name => features.includes(name)),
  'Security capabilities cannot be advertised as optional features'));
export type CapabilitySet = z.infer<typeof CapabilitySetSchema>;

export const HandshakeRequestSchema = ownObject(z.strictObject({
  minVersion: z.int().positive(),
  maxVersion: z.int().positive(),
  capabilities: CapabilitySetSchema,
  requiredFeatures: CapabilityListSchema.optional(),
}).refine(({ minVersion, maxVersion }) => minVersion <= maxVersion, 'Invalid version range')
  .refine(({ capabilities, requiredFeatures }) =>
    requiredFeatures?.every(name => capabilities.features.includes(name)) ?? true,
  'Required features must be advertised'));
export type HandshakeRequest = z.infer<typeof HandshakeRequestSchema>;

export const HandshakeResponseSchema = withOwnFields(z.discriminatedUnion('ok', [
  ownObject(z.strictObject({ ok: z.literal(true), version: z.int().positive(), capabilities: CapabilitySetSchema })),
  ownObject(z.strictObject({
    ok: z.literal(false),
    code: z.enum(['INVALID_HANDSHAKE', 'VERSION_INCOMPATIBLE', 'SECURITY_DOWNGRADE', 'CAPABILITY_INCOMPATIBLE']),
  })),
]), ['ok']);
export type HandshakeResponse = z.infer<typeof HandshakeResponseSchema>;

export function requireCapability(negotiated: HandshakeResponse, cap: V3Capability): HandshakeResponse {
  if (!negotiated.ok) return negotiated;
  if (negotiated.version !== MAX_PROTOCOL_VERSION) return { ok: false, code: 'VERSION_INCOMPATIBLE' };
  return negotiated.capabilities.features.includes(cap)
    ? negotiated : { ok: false, code: 'CAPABILITY_INCOMPATIBLE' };
}

// Each endpoint must advertise guarantees it can enforce across its entire offered range.
export function negotiateCapabilities(clientRange: HandshakeRequest, hostRange: HandshakeRequest): HandshakeResponse {
  const client = HandshakeRequestSchema.safeParse(clientRange);
  const host = HandshakeRequestSchema.safeParse(hostRange);
  if (!client.success || !host.success) return { ok: false, code: 'INVALID_HANDSHAKE' };

  const version = Math.min(client.data.maxVersion, host.data.maxVersion, MAX_PROTOCOL_VERSION);
  if (version < Math.max(client.data.minVersion, host.data.minVersion, MIN_PROTOCOL_VERSION)) {
    return { ok: false, code: 'VERSION_INCOMPATIBLE' };
  }

  const { security } = client.data.capabilities;
  const hostSecurity = host.data.capabilities.security;
  if (security.length !== hostSecurity.length || security.some(name => !hostSecurity.includes(name))) {
    return { ok: false, code: 'SECURITY_DOWNGRADE' };
  }

  const features = client.data.capabilities.features.filter(name =>
    (version >= 3 || !v3Features.has(name)) && host.data.capabilities.features.includes(name));
  const required = [...(client.data.requiredFeatures ?? []), ...(host.data.requiredFeatures ?? [])];
  if (required.some(name => !features.includes(name))) return { ok: false, code: 'CAPABILITY_INCOMPATIBLE' };
  return { ok: true, version, capabilities: { features: features.sort(), security: [...security].sort() } };
}

const HEADER_BYTES = 4;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const nonAscii = /[^\x00-\x7f]/;

function validateFrameLimit(maxBytes: number): void {
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FRAME_BYTES) {
    throw new RangeError('Invalid frame size limit');
  }
}

export function encodeFrame(message: unknown, maxBytes = MAX_FRAME_BYTES): Uint8Array {
  validateFrameLimit(maxBytes);
  const json = JSON.stringify(message);
  if (json === undefined) throw new TypeError('Expected a JSON message');
  if (json.length > maxBytes) throw new RangeError('Frame exceeds size limit');
  // ASCII JSON fits directly; avoid allocating and then copying an encoded payload.
  const payload = nonAscii.test(json) ? encoder.encode(json) : undefined;
  const size = payload?.length ?? json.length;
  if (size > maxBytes) throw new RangeError('Frame exceeds size limit');
  const frame = new Uint8Array(HEADER_BYTES + size);
  new DataView(frame.buffer).setUint32(0, size, true);
  if (payload) frame.set(payload, HEADER_BYTES);
  else encoder.encodeInto(json, frame.subarray(HEADER_BYTES));
  return frame;
}

export interface DecodedFrames {
  messages: unknown[];
  remainder: Uint8Array;
}

// Supply the returned remainder before the next transport chunk.
export function decodeFrames(bytes: Uint8Array, maxBytes = MAX_FRAME_BYTES): DecodedFrames {
  validateFrameLimit(maxBytes);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const messages: unknown[] = [];
  let offset = 0;
  while (bytes.length - offset >= HEADER_BYTES) {
    const size = view.getUint32(offset, true);
    if (size === 0 || size > maxBytes) throw new RangeError('Invalid frame size');

    const start = offset + HEADER_BYTES;
    const end = start + size;
    if (end > bytes.length) break;
    messages.push(JSON.parse(decoder.decode(bytes.subarray(start, end))));
    offset = end;
  }
  return { messages, remainder: new Uint8Array(bytes.subarray(offset)) };
}
