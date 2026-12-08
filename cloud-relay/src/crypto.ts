import { z } from 'zod';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const bytes = (value: unknown) => encoder.encode(JSON.stringify(value));
export const encode = (value: ArrayBuffer | Uint8Array) =>
  Array.from(value instanceof Uint8Array ? value : new Uint8Array(value),
    byte => byte.toString(16).padStart(2, '0')).join('');
export const decode = (hex: string) =>
  Uint8Array.from({ length: hex.length / 2 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16));

const hex = (size: number) => z.string().length(size * 2).regex(/^[0-9a-f]+$/);
export const idSchema = hex(32);
export const signatureSchema = hex(64);
export const counterSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const identitySchema = z.strictObject({ signing: hex(32), agreement: hex(32) });
export type PublicIdentity = z.infer<typeof identitySchema>;
export const MAX_CIPHERTEXT_HEX = 96_000;
export const MESSAGE_TTL = 60_000;
export const envelopeSchema = z.strictObject({
  route: idSchema, sender: idSchema, recipient: idSchema, sequence: counterSchema,
  epoch: hex(32), expiresAt: counterSchema,
  nonce: hex(12), ciphertext: z.string().min(32).max(MAX_CIPHERTEXT_HEX).regex(/^(?:[0-9a-f]{2})+$/),
  signature: signatureSchema,
});
export type Envelope = z.infer<typeof envelopeSchema>;

export interface Identity {
  readonly publicKeys: Readonly<PublicIdentity>;
  readonly signingKey: CryptoKey;
  readonly agreementKey: CryptoKey;
}

export async function createIdentity(): Promise<Identity> {
  const signing = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify']) as CryptoKeyPair;
  const agreement = await crypto.subtle.generateKey('X25519', false, ['deriveBits']) as CryptoKeyPair;
  return Object.freeze({
    publicKeys: Object.freeze({
      signing: encode(await crypto.subtle.exportKey('raw', signing.publicKey)),
      agreement: encode(await crypto.subtle.exportKey('raw', agreement.publicKey)),
    }),
    signingKey: signing.privateKey,
    agreementKey: agreement.privateKey,
  });
}

export async function deviceId(keys: PublicIdentity): Promise<string> {
  return encode(await crypto.subtle.digest('SHA-256', bytes(['browsen-device-v1', keys.signing, keys.agreement])));
}

export async function sign(identity: Identity, data: Uint8Array<ArrayBuffer>): Promise<string> {
  return encode(await crypto.subtle.sign('Ed25519', identity.signingKey, data));
}

export async function verify(keys: PublicIdentity, signature: string, data: Uint8Array<ArrayBuffer>): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey('raw', decode(keys.signing), 'Ed25519', false, ['verify']);
    return await crypto.subtle.verify('Ed25519', key, decode(signature), data);
  } catch {
    return false;
  }
}

type Header = Omit<Envelope, 'ciphertext' | 'signature'>;
const headerFields = (header: Header) => [
  'browsen-envelope-v2', header.route, header.sender, header.recipient, header.sequence,
  header.nonce, header.epoch, header.expiresAt,
];
export const envelopeProof = (envelope: Omit<Envelope, 'signature'>) =>
  bytes([...headerFields(envelope), envelope.ciphertext]);

async function encryptionKey(identity: Identity, peer: PublicIdentity, header: Header) {
  const publicKey = await crypto.subtle.importKey('raw', decode(peer.agreement), 'X25519', false, []);
  const shared = await crypto.subtle.deriveBits({ name: 'X25519', public: publicKey }, identity.agreementKey, 256);
  const material = await crypto.subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({
    name: 'HKDF', hash: 'SHA-256', salt: decode(header.route),
    info: bytes(['browsen-direction-v2', header.sender, header.recipient, header.epoch]),
  }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

export interface PendingReceived {
  id: string;
  envelope: Envelope;
  peer: PublicIdentity;
}
export const MAX_PENDING_RECEIVED = 128;
export const PENDING_RECEIVE_BATCH = 32;

function samePeer(current: PublicIdentity | undefined, expected: PublicIdentity): boolean {
  return current?.signing === expected.signing && current.agreement === expected.agreement;
}

export interface EndpointState {
  // Persist reservations before returning. Use a single writer per identity and route across restarts.
  reserveSend(): number;
  peer(id: string): PublicIdentity | undefined;
  pin(id: string, identity: PublicIdentity): void;
  revoke(id: string): void;
  acceptReceive(message: PendingReceived): boolean;
  listPendingReceived(): PendingReceived[];
  ackProcessed(id: string): void;
}

export class MemoryEndpointState implements EndpointState {
  #sequence = 0;
  #peers = new Map<string, PublicIdentity>();
  #revoked = new Set<string>();
  #received = new Map<string, number>();
  #pending = new Map<string, PendingReceived>();

  reserveSend() { return counterSchema.parse(++this.#sequence); }
  peer(id: string) { return this.#peers.get(id); }
  pin(id: string, identity: PublicIdentity) {
    if (this.#revoked.has(id)) throw new Error('Device revoked');
    this.#peers.set(id, Object.freeze(identitySchema.parse(identity)));
  }
  revoke(id: string) {
    this.#revoked.add(id);
    this.#peers.delete(id);
    for (const [key, message] of this.#pending) if (message.envelope.sender === id) this.#pending.delete(key);
  }
  acceptReceive(message: PendingReceived) {
    const { sender, sequence } = message.envelope;
    if (!samePeer(this.peer(sender), message.peer)) return false;
    if (sequence <= (this.#received.get(sender) ?? 0)) {
      return this.#pending.get(message.id)?.envelope.signature === message.envelope.signature;
    }
    if (this.#pending.size >= MAX_PENDING_RECEIVED) return false;
    this.#pending.set(message.id, message);
    this.#received.set(sender, sequence);
    return true;
  }
  listPendingReceived() {
    const batch: PendingReceived[] = [];
    for (const message of this.#pending.values()) {
      batch.push(structuredClone(message));
      if (batch.length === PENDING_RECEIVE_BATCH) break;
    }
    return batch;
  }
  ackProcessed(id: string) { this.#pending.delete(id); }
}

const inviteSchema = z.strictObject({
  owner: identitySchema, route: idSchema, token: hex(32), expiresAt: counterSchema,
});
export type PairingInvite = z.infer<typeof inviteSchema>;
export interface PairingAnswer {
  identity: PublicIdentity;
  proof: string;
}

async function pairingProof(invite: PairingInvite, identity: PublicIdentity) {
  const key = await crypto.subtle.importKey('raw', decode(invite.token),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  const data = bytes(['browsen-pairing-v1', invite.route, invite.expiresAt, identity.signing, identity.agreement]);
  return { key, data };
}

const sendQueues = new Map<string, Promise<unknown>>();

export class Endpoint {
  #invites = new Map<string, PairingInvite>();
  // A new handle always derives fresh send keys, including after a database restore.
  #epoch = encode(crypto.getRandomValues(new Uint8Array(32)));

  private constructor(
    private readonly identity: Identity,
    readonly route: string,
    readonly id: string,
    private readonly state: EndpointState,
  ) {}

  static async open(identity: Identity, state: EndpointState, route?: string) {
    const id = await deviceId(identity.publicKeys);
    return new Endpoint(identity, idSchema.parse(route ?? id), id, state);
  }

  createInvite(now = Date.now(), ttlMs = 120_000): Readonly<PairingInvite> {
    if (this.route !== this.id || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 300_000) {
      throw new Error('Invalid pairing request');
    }
    for (const [token, invite] of this.#invites) {
      if (invite.expiresAt <= now) this.#invites.delete(token);
    }
    if (this.#invites.size >= 16) throw new Error('Too many pairing invites');
    const invite = Object.freeze({
      owner: this.identity.publicKeys, route: this.route,
      token: encode(crypto.getRandomValues(new Uint8Array(32))), expiresAt: now + ttlMs,
    });
    this.#invites.set(invite.token, invite);
    return invite;
  }

  async answerInvite(input: unknown, now = Date.now()): Promise<PairingAnswer> {
    const invite = inviteSchema.parse(input);
    if (invite.route !== this.route || invite.expiresAt <= now || await deviceId(invite.owner) !== this.route) {
      throw new Error('Invalid pairing invite');
    }
    const identity = this.identity.publicKeys;
    const { key, data } = await pairingProof(invite, identity);
    const proof = encode(await crypto.subtle.sign('HMAC', key, data));
    this.state.pin(this.route, invite.owner);
    return { identity, proof };
  }

  async acceptPairing(token: string, input: PairingAnswer, clock = Date.now): Promise<string> {
    const invite = this.#invites.get(token);
    if (!invite || invite.expiresAt <= clock()) throw new Error('Invalid pairing invite');
    const identity = identitySchema.parse(input.identity);
    const proof = hex(32).parse(input.proof);
    const { key, data } = await pairingProof(invite, identity);
    const valid = await crypto.subtle.verify('HMAC', key, decode(proof), data);
    const id = await deviceId(identity);
    if (!valid || id === this.id || this.#invites.get(token) !== invite || invite.expiresAt <= clock()) {
      throw new Error('Invalid pairing answer');
    }
    this.state.pin(id, identity);
    this.#invites.delete(token);
    return id;
  }

  revoke(id: string) { this.state.revoke(id); }

  /** Use for delivery: reserve, encrypt and await the transport in sequence order. */
  async send<T>(recipient: string, payload: unknown, deliver: (envelope: Envelope) => Promise<T>,
    ttlMs = MESSAGE_TTL): Promise<T> {
    const queue = this.id + ':' + this.route;
    const prior = sendQueues.get(queue) ?? Promise.resolve();
    const current = prior.then(async () => deliver(await this.seal(recipient, payload, ttlMs)));
    const tail = current.catch(() => {});
    sendQueues.set(queue, tail);
    try {
      return await current;
    } finally {
      if (sendQueues.get(queue) === tail) sendQueues.delete(queue);
    }
  }

  async seal(recipient: string, payload: unknown, ttlMs = MESSAGE_TTL): Promise<Envelope> {
    const peer = this.state.peer(recipient);
    if (!peer) throw new Error('Unknown or revoked recipient');
    const plaintext = bytes(payload);
    if (plaintext.length * 2 + 32 > MAX_CIPHERTEXT_HEX) throw new Error('Envelope too large');
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MESSAGE_TTL) throw new Error('Invalid envelope TTL');
    const sequence = this.state.reserveSend();
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const header = { route: this.route, sender: this.id, recipient, sequence, nonce: encode(iv),
      expiresAt: Date.now() + ttlMs, epoch: this.#epoch };
    const key = await encryptionKey(this.identity, peer, header);
    const ciphertext = encode(await crypto.subtle.encrypt({
      name: 'AES-GCM', iv, additionalData: bytes(headerFields(header)),
    }, key, plaintext));
    const envelope = { ...header, ciphertext };
    const signature = await sign(this.identity, envelopeProof(envelope));
    if (!this.state.peer(recipient)) throw new Error('Device revoked');
    return { ...envelope, signature };
  }

  async openEnvelope(input: unknown): Promise<unknown> {
    const envelope = envelopeSchema.parse(input);
    const peer = this.state.peer(envelope.sender);
    if (envelope.expiresAt <= Date.now()) throw new Error('Expired envelope');
    if (!peer || envelope.route !== this.route || envelope.recipient !== this.id ||
        !await verify(peer, envelope.signature, envelopeProof(envelope))) {
      throw new Error('Unauthenticated envelope');
    }
    const plaintext = await this.decrypt(envelope, peer);
    if (envelope.expiresAt <= Date.now()) throw new Error('Expired envelope');
    const id = envelope.sender + ':' + envelope.sequence;
    if (!this.state.acceptReceive({ id, envelope, peer })) throw new Error('Replay, revoked device or pending inbox full');
    return plaintext;
  }

  async listPendingReceived() {
    const batch = this.state.listPendingReceived().filter(({ envelope, peer }) => samePeer(this.state.peer(envelope.sender), peer));
    const decrypted = await Promise.all(batch.map(async ({ id, envelope, peer }) => ({
      peer, message: { id, sender: envelope.sender, sequence: envelope.sequence, payload: await this.decrypt(envelope, peer) },
    })));
    return decrypted.filter(({ peer, message }) => samePeer(this.state.peer(message.sender), peer)).map(({ message }) => message);
  }

  ackProcessed(id: string) { this.state.ackProcessed(id); }

  private async decrypt(envelope: Envelope, peer: PublicIdentity): Promise<unknown> {
    const key = await encryptionKey(this.identity, peer, envelope);
    return JSON.parse(decoder.decode(await crypto.subtle.decrypt({
      name: 'AES-GCM', iv: decode(envelope.nonce), additionalData: bytes(headerFields(envelope)),
    }, key, decode(envelope.ciphertext))));
  }
}
