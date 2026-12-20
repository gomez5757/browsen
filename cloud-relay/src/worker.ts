import { z } from 'zod';
import {
  bytes, counterSchema, deviceId, encode, envelopeProof, envelopeSchema, identitySchema,
  idSchema, MESSAGE_TTL, sign, signatureSchema, verify,
} from './crypto.js';
import type { Envelope, Identity, PublicIdentity } from './crypto.js';

// The transport observes IP, timestamp, byte size and routing ID. Its protocol
// also exposes device fingerprints, public keys, operation types and counters.
// Request bodies and headers are never logged or forwarded to another service.
export const OBSERVABLE_TRANSPORT_METADATA = ['IP', 'timestamp', 'byte size', 'routing ID'] as const;

const controlSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('init'), identity: identitySchema }),
  z.strictObject({ kind: z.literal('add'), identity: identitySchema }),
  z.strictObject({ kind: z.literal('revoke'), target: idSchema }),
  z.strictObject({ kind: z.literal('pull') }),
  z.strictObject({ kind: z.literal('ack'), sender: idSchema, sequence: counterSchema }),
]);
export type Control = z.infer<typeof controlSchema>;

const signedControlSchema = z.strictObject({
  kind: z.literal('control'), route: idSchema, actor: idSchema, counter: counterSchema,
  expiresAt: counterSchema, command: controlSchema, signature: signatureSchema,
});
type SignedControl = z.infer<typeof signedControlSchema>;
const packetSchema = z.discriminatedUnion('kind', [
  signedControlSchema,
  z.strictObject({ kind: z.literal('send'), envelope: envelopeSchema }),
]);

function controlProof(packet: Omit<SignedControl, 'signature'>) {
  const command = packet.command;
  const details = command.kind === 'init' || command.kind === 'add'
    ? [command.identity.signing, command.identity.agreement]
    : command.kind === 'revoke' ? [command.target]
    : command.kind === 'ack' ? [command.sender, command.sequence] : [];
  return bytes(['browsen-relay-control-v1', packet.route, packet.actor, packet.counter,
    packet.expiresAt, command.kind, ...details]);
}

const CONTROL_TTL = 60_000;
export async function signControl(
  identity: Identity, route: string, counter: number, command: Control, now = Date.now(),
) {
  const packet = {
    kind: 'control' as const, route, actor: await deviceId(identity.publicKeys), counter,
    expiresAt: now + CONTROL_TTL, command: controlSchema.parse(command),
  };
  return signedControlSchema.parse({ ...packet, signature: await sign(identity, controlProof(packet)) });
}

interface Transaction {
  get<T>(key: string): Promise<T | undefined>;
  list<T>(options: { prefix: string }): Promise<Map<string, T>>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
}

interface Storage {
  transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T>;
}

interface Env {
  /**
   * Comma-separated route IDs (the owner device IDs) allowed to start a route. Unset allows none, so a
   * deployed relay cannot be filled with routes by strangers; each route is a Durable Object that costs money.
   */
  ROUTES?: string;
  RELAY: {
    idFromName(name: string): unknown;
    get(id: unknown): { fetch(request: Request): Promise<Response> };
  };
}

const MAX_REQUEST_BYTES = 100_000;
const MAX_DEVICES = 128;
const MAX_INBOX = 8;
const RATE_WINDOW = 60_000;
const MAX_IP_REQUESTS = 240;
const MAX_DEVICE_REQUESTS = 32;
const fixedPath = 'https://relay.internal/';
const ipQuotaPath = '/ip-quota';
const ipQuotaKey = 'ip-quota';
const response = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
const denied = () => response({ error: 'unauthorized' }, 403);
const replay = () => response({ error: 'replay' }, 409);
const invalid = () => response({ error: 'invalid request' }, 400);
const ok = () => response({ ok: true });
const rateLimited = () => response({ error: 'rate limit' }, 429);

interface Quota { window: number; count: number }

function consumeQuota(previous: Quota | undefined, max: number, now: number): Quota | undefined {
  const window = Math.floor(now / RATE_WINDOW);
  const count = previous?.window === window ? previous.count : 0;
  return count < max ? { window, count: count + 1 } : undefined;
}

async function readPacket(request: Request) {
  const url = new URL(request.url);
  if (request.method !== 'POST' || url.pathname !== '/' || url.href.includes('?') || !request.body) return;
  const reader = request.body.getReader();
  const buffer = new Uint8Array(MAX_REQUEST_BYTES);
  let offset = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.length > buffer.length) {
        void reader.cancel().catch(() => {});
        return;
      }
      buffer.set(value, offset);
      offset += value.length;
    }
    const parsed = packetSchema.safeParse(JSON.parse(new TextDecoder('utf-8', { fatal: true })
      .decode(buffer.subarray(0, offset))));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return;
  } finally {
    reader.releaseLock();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    try {
      const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';
      const ipBucket = 'ip:' + encode(await crypto.subtle.digest('SHA-256', bytes(ip)));
      const limiter = env.RELAY.get(env.RELAY.idFromName(ipBucket));
      const decision = await limiter.fetch(new Request(new URL(ipQuotaPath, fixedPath), { method: 'POST' }));
      if (decision.status === 429) return rateLimited();
      if (!decision.ok) return response({ error: 'unavailable' }, 503);
      const packet = await readPacket(request);
      if (!packet) return invalid();
      const route = packet.kind === 'send' ? packet.envelope.route : packet.route;
      if ('command' in packet && packet.command.kind === 'init' &&
          !(env.ROUTES ?? '').split(',').map(id => id.trim()).includes(route)) return response({ error: 'route not allowed' }, 403);
      return await env.RELAY.get(env.RELAY.idFromName(route)).fetch(new Request(fixedPath, {
        method: 'POST', body: JSON.stringify(packet),
      }));
    } catch {
      return response({ error: 'unavailable' }, 503);
    }
  },
};

interface Device {
  identity: PublicIdentity;
  sent: number;
  control: number;
  inbox: Message[];
  quota?: Quota;
}
interface Message {
  sender: string;
  sequence: number;
  expiresAt: number;
}

const DEVICE_PREFIX = 'device:';
const deviceKey = (id: string) => DEVICE_PREFIX + id;
const revokedKey = (id: string) => 'revoked:' + id;
const messageKey = (recipient: string, message: Pick<Message, 'sender' | 'sequence'>) =>
  ['message', recipient, message.sender, message.sequence].join(':');
const newDevice = (identity: PublicIdentity, control = 0): Device =>
  ({ identity, sent: 0, control, inbox: [] });

async function prune(tx: Transaction, recipient: string, device: Device, now: number) {
  const pending: Message[] = [];
  for (const message of device.inbox) {
    if (message.expiresAt > now && !await tx.get<boolean>(revokedKey(message.sender))) pending.push(message);
    else await tx.delete(messageKey(recipient, message));
  }
  device.inbox = pending;
}

async function migrateDevices(tx: Transaction) {
  if (await tx.get<number>('devices') === undefined) return;
  const devices = await tx.list<Device & { revoked: boolean }>({ prefix: DEVICE_PREFIX });
  let active = 0;
  for (const [key, { revoked, ...device }] of devices) {
    const id = key.slice(DEVICE_PREFIX.length);
    // Legacy envelopes have no authenticated expiration.
    for (const message of device.inbox) await tx.delete(messageKey(id, message));
    if (revoked) {
      await tx.put(revokedKey(id), true);
      await tx.delete(key);
    } else {
      await tx.put(key, { ...device, inbox: [] });
      active++;
    }
  }
  await tx.put('active-devices', active);
  await tx.delete('devices');
}

export class Relay {
  constructor(private readonly state: { storage: Storage }) {}

  async fetch(request: Request): Promise<Response> {
    if (request.method === 'POST' && request.url === new URL(ipQuotaPath, fixedPath).href) {
      return this.state.storage.transaction(async tx => {
        const quota = consumeQuota(await tx.get<Quota>(ipQuotaKey), MAX_IP_REQUESTS, Date.now());
        if (!quota) return rateLimited();
        await tx.put(ipQuotaKey, quota);
        if (quota.count === 1) await tx.setAlarm((quota.window + 1) * RATE_WINDOW);
        return ok();
      });
    }
    const packet = await readPacket(request);
    if (!packet) return invalid();
    return this.state.storage.transaction(async tx => {
      await migrateDevices(tx);
      return packet.kind === 'send' ? this.send(tx, packet.envelope) : this.control(tx, packet);
    });
  }

  async alarm() {
    await this.state.storage.transaction(async tx => {
      const now = Date.now();
      const quota = await tx.get<Quota>(ipQuotaKey);
      if (quota) {
        const expiresAt = (quota.window + 1) * RATE_WINDOW;
        if (expiresAt <= now) await tx.delete(ipQuotaKey);
        else await tx.setAlarm(expiresAt);
        return;
      }
      let next = Infinity;
      const devices = await tx.list<Device>({ prefix: DEVICE_PREFIX });
      for (const [key, device] of devices) {
        const before = device.inbox.length;
        await prune(tx, key.slice(DEVICE_PREFIX.length), device, now);
        if (device.inbox.length !== before) await tx.put(key, device);
        for (const message of device.inbox) next = Math.min(next, message.expiresAt);
      }
      if (Number.isFinite(next)) await tx.setAlarm(next);
    });
  }

  private async send(tx: Transaction, envelope: Envelope) {
    if (await tx.get<string>('route') !== envelope.route || envelope.sender === envelope.recipient) return denied();
    const sender = await tx.get<Device>(deviceKey(envelope.sender));
    if (!sender ||
        !await verify(sender.identity, envelope.signature, envelopeProof(envelope))) return denied();
    const now = Date.now();
    if (envelope.expiresAt <= now || envelope.expiresAt > now + MESSAGE_TTL) return denied();
    if (!await this.chargeDevice(tx, envelope.sender, sender, now)) return rateLimited();
    const recipient = await tx.get<Device>(deviceKey(envelope.recipient));
    if (!recipient) return denied();
    if (envelope.sequence <= sender.sent) return replay();
    await prune(tx, envelope.recipient, recipient, now);
    if (recipient.inbox.length >= MAX_INBOX) return response({ error: 'inbox full' }, 429);
    recipient.inbox.push({ sender: envelope.sender, sequence: envelope.sequence, expiresAt: envelope.expiresAt });
    sender.sent = envelope.sequence;
    await tx.put(messageKey(envelope.recipient, envelope), envelope);
    await tx.put(deviceKey(envelope.recipient), recipient);
    await tx.put(deviceKey(envelope.sender), sender);
    const alarm = await tx.getAlarm();
    if (alarm === null || envelope.expiresAt < alarm) await tx.setAlarm(envelope.expiresAt);
    return ok();
  }

  private async control(tx: Transaction, packet: SignedControl) {
    const { actor, route, counter, command, expiresAt, signature } = packet;
    const now = Date.now();
    if (expiresAt <= now || expiresAt > now + CONTROL_TTL) return denied();
    const registeredRoute = await tx.get<string>('route');
    if (command.kind === 'init') {
      if (registeredRoute || actor !== route || await deviceId(command.identity) !== route ||
          !await verify(command.identity, signature, controlProof(packet))) return denied();
      await tx.put('route', route);
      await tx.put('active-devices', 1);
      const device = newDevice(command.identity, counter);
      await this.chargeDevice(tx, actor, device, now);
      return ok();
    }
    if (registeredRoute !== route) return denied();
    const device = await tx.get<Device>(deviceKey(actor));
    if (!device || !await verify(device.identity, signature, controlProof(packet))) return denied();
    if (!await this.chargeDevice(tx, actor, device, now)) return rateLimited();
    if (counter <= device.control) return replay();
    let result = ok();

    switch (command.kind) {
      case 'add': {
        if (actor !== route) return denied();
        const target = await deviceId(command.identity);
        if (await tx.get<Device>(deviceKey(target)) || await tx.get<boolean>(revokedKey(target))) return denied();
        const count = (await tx.get<number>('active-devices')) ?? MAX_DEVICES;
        if (count >= MAX_DEVICES) return response({ error: 'device limit' }, 409);
        await tx.put(deviceKey(target), newDevice(command.identity));
        await tx.put('active-devices', count + 1);
        break;
      }
      case 'revoke': {
        if (actor !== route || command.target === actor) return denied();
        const target = await tx.get<Device>(deviceKey(command.target));
        if (!target) return denied();
        for (const pending of target.inbox) await tx.delete(messageKey(command.target, pending));
        await tx.put(revokedKey(command.target), true);
        await tx.delete(deviceKey(command.target));
        const count = (await tx.get<number>('active-devices')) ?? MAX_DEVICES;
        await tx.put('active-devices', count - 1);
        break;
      }
      case 'pull':
      case 'ack': {
        await prune(tx, actor, device, Date.now());
        if (command.kind === 'ack') {
          await tx.delete(messageKey(actor, command));
          device.inbox = device.inbox.filter(message =>
            message.sender !== command.sender || message.sequence !== command.sequence);
        } else {
          const next = device.inbox[0];
          result = response({ envelope: next ? await tx.get<Envelope>(messageKey(actor, next)) : null });
        }
        break;
      }
    }
    await tx.put(deviceKey(actor), { ...device, control: counter });
    return result;
  }

  private async chargeDevice(tx: Transaction, actor: string, device: Device, now: number): Promise<boolean> {
    const quota = consumeQuota(device.quota, MAX_DEVICE_REQUESTS, now);
    if (!quota) return false;
    device.quota = quota;
    await tx.put(deviceKey(actor), device);
    return true;
  }
}
