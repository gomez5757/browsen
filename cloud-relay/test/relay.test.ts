import { mkdtempSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createIdentity, Endpoint, MemoryEndpointState, deviceId, envelopeProof, sign, MESSAGE_TTL,
  MAX_PENDING_RECEIVED, PENDING_RECEIVE_BATCH,
} from '../src/crypto.js';
import type { Envelope } from '../src/crypto.js';
import worker, { Relay, signControl } from '../src/worker.js';
import type { Control } from '../src/worker.js';
import { openNodeEndpoint } from '../src/node-state.js';

type Storage = ConstructorParameters<typeof Relay>[0]['storage'];
type Transaction = Parameters<Parameters<Storage['transaction']>[0]>[0];

class TestStorage implements Storage {
  records = new Map<string, unknown>();
  alarmAt: number | null = null;
  #tail: Promise<unknown> = Promise.resolve();

  transaction<T>(run: (tx: Transaction) => Promise<T>): Promise<T> {
    const next = this.#tail.then(async () => {
      const records = structuredClone(this.records);
      let alarmAt = this.alarmAt;
      const result = await run({
        get: async <V>(key: string) => structuredClone(records.get(key)) as V | undefined,
        list: async <V>({ prefix }: { prefix: string }) =>
          structuredClone(new Map([...records].filter(([key]) => key.startsWith(prefix)))) as Map<string, V>,
        put: async (key, value) => { records.set(key, structuredClone(value)); },
        delete: async key => records.delete(key),
        getAlarm: async () => alarmAt,
        setAlarm: async time => { alarmAt = time; },
      });
      this.records = records;
      this.alarmAt = alarmAt;
      return result;
    });
    this.#tail = next.catch(() => {});
    return next;
  }
}

afterEach(() => vi.restoreAllMocks());
let nextIp = 1;

async function setup() {
  const owner = await createIdentity();
  const member = await createIdentity();
  const ownerState = new MemoryEndpointState();
  const sender = await Endpoint.open(owner, ownerState);
  const receiver = await Endpoint.open(member, new MemoryEndpointState(), sender.route);
  const invite = sender.createInvite();
  const answer = await receiver.answerInvite(invite);
  await sender.acceptPairing(invite.token, answer);

  const storage = new TestStorage();
  const ipStorage = new Map<string, TestStorage>();
  let relay = new Relay({ storage });
  const ip = '192.0.2.' + nextIp++;
  const forward = vi.fn((request: Request) => {
    expect(request.headers.has('cookie')).toBe(false);
    expect(request.headers.has('CF-Connecting-IP')).toBe(false);
    expect(new URL(request.url).search).toBe('');
    return relay.fetch(request);
  });
  const request = (body: BodyInit, query = '') => {
    const init = { method: 'POST', body, duplex: 'half',
      headers: { cookie: 'test-request-cookie', 'CF-Connecting-IP': ip } };
    return worker.fetch(new Request('https://relay.example/' + query, init), {
      ROUTES: `other-route, ${sender.route}`,
      RELAY: {
        idFromName: name => name,
        get: key => {
          if (key === sender.route) return { fetch: forward };
          expect(key).toMatch(/^ip:[0-9a-f]{64}$/);
          const name = String(key);
          if (!ipStorage.has(name)) ipStorage.set(name, new TestStorage());
          const limiter = new Relay({ storage: ipStorage.get(name)! });
          return { fetch: request => limiter.fetch(request) };
        },
      },
    });
  };
  const send = (body: unknown, query = '') => request(JSON.stringify(body), query);
  const admin = async (counter: number, command: Control) =>
    send(await signControl(owner, sender.route, counter, command));
  const read = async (counter: number, command: Control = { kind: 'pull' }) =>
    send(await signControl(member, sender.route, counter, command));
  expect((await admin(1, { kind: 'init', identity: owner.publicKeys })).status).toBe(200);
  expect((await admin(2, { kind: 'add', identity: member.publicKeys })).status).toBe(200);
  return {
    owner, member, ownerState, sender, receiver, storage, admin, read, send, request, forward,
    deliver: (envelope: Envelope) => send({ kind: 'send', envelope }),
    restart: () => { relay = new Relay({ storage }); },
    fireAlarm: async () => { storage.alarmAt = null; await relay.alarm(); },
  };
}

describe('opaque cloud relay', () => {
  it.each(['memory', 'sqlite'])('bounds the %s pending inbox and recovers in order', async backend => {
    const { sender, member } = await setup();
    const db = backend === 'sqlite' ? new DatabaseSync(':memory:') : undefined;
    try {
      const receiver = db ? (await openNodeEndpoint(db, member, sender.route)).endpoint :
        await Endpoint.open(member, new MemoryEndpointState(), sender.route);
      await receiver.answerInvite(sender.createInvite());
      for (let i = 1; i <= MAX_PENDING_RECEIVED; i++) {
        expect(await receiver.openEnvelope(await sender.seal(receiver.id, i))).toBe(i);
      }
      const extra = await sender.seal(receiver.id, 'retry');
      await expect(receiver.openEnvelope(extra)).rejects.toThrow('inbox full');
      const batch = await receiver.listPendingReceived();
      expect(batch.map(message => message.payload)).toEqual(Array.from({ length: PENDING_RECEIVE_BATCH }, (_, i) => i + 1));
      for (const message of batch) receiver.ackProcessed(message.id);
      expect(await receiver.openEnvelope(extra)).toBe('retry');
      expect((await receiver.listPendingReceived())[0]?.payload).toBe(PENDING_RECEIVE_BATCH + 1);
      receiver.revoke(sender.id);
      expect(await receiver.listPendingReceived()).toEqual([]);
    } finally {
      db?.close();
    }
  });

  it('lets only the routes listed in ROUTES start, so strangers cannot create paid routes', async () => {
    const stranger = await createIdentity();
    const route = await deviceId(stranger.publicKeys);
    const relay = vi.fn();
    const init = async (routes?: string) => worker.fetch(new Request('https://relay.example/', {
      method: 'POST', headers: { 'CF-Connecting-IP': '198.51.100.7' },
      body: JSON.stringify(await signControl(stranger, route, 1, { kind: 'init', identity: stranger.publicKeys })),
    }), {
      ...(routes === undefined ? {} : { ROUTES: routes }),
      RELAY: {
        idFromName: name => name,
        get: key => String(key).startsWith('ip:') ? { fetch: async () => new Response('{}') } : { fetch: relay },
      },
    });
    expect((await init()).status).toBe(403);
    expect((await init('someone-else')).status).toBe(403);
    expect(relay).not.toHaveBeenCalled();
  });

  it('stores and forwards only an opaque signed envelope, with explicit acknowledgment', async () => {
    const { sender, receiver, storage, deliver, read } = await setup();
    const plaintext = { body: 'private-body-marker', url: 'https://private.example/path', cookie: 'session=marker' };
    const envelope = await sender.seal(receiver.id, plaintext);
    expect((await deliver(envelope)).status).toBe(200);
    const stored = JSON.stringify([...storage.records]);
    const pull = await (await read(1)).text();
    expect(JSON.parse(pull)).toEqual({ envelope });
    for (const secret of Object.values(plaintext)) {
      expect(stored).not.toContain(secret);
      expect(pull).not.toContain(secret);
      expect(envelope.ciphertext).not.toContain(Buffer.from(secret).toString('hex'));
    }
    expect(stored).not.toContain('privateKey');
    expect(await receiver.openEnvelope(JSON.parse(pull).envelope)).toEqual(plaintext);
    expect(await (await read(2)).json()).toEqual({ envelope });
    expect((await read(3, { kind: 'ack', sender: sender.id, sequence: envelope.sequence })).status).toBe(200);
    expect(await (await read(4)).json()).toEqual({ envelope: null });
  });

  it('serializes concurrent replay checks and keeps counters across relay restarts', async () => {
    const { sender, receiver, deliver, restart, read } = await setup();
    const old = await sender.seal(receiver.id, 'older');
    const newer = await sender.seal(receiver.id, 'newer');
    const replies = await Promise.all([deliver(newer), deliver(newer)]);
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 409]);
    restart();
    expect((await deliver(old)).status).toBe(409);
    expect((await deliver(newer)).status).toBe(409);
    expect((await read(1)).status).toBe(200);
    expect((await read(1)).status).toBe(409);
    expect(await receiver.openEnvelope(newer)).toBe('newer');
    await expect(receiver.openEnvelope(old)).rejects.toThrow('Replay');
  });

  it('revokes both directions, removes pending revoked senders and forbids reenrollment', async () => {
    const { member, sender, receiver, deliver, send, admin, read, restart } = await setup();
    const outgoing = await sender.seal(receiver.id, 'to be discarded');
    const incoming = await receiver.seal(sender.id, 'also discarded');
    expect((await deliver(outgoing)).status).toBe(200);
    expect((await deliver(incoming)).status).toBe(200);
    expect((await admin(3, { kind: 'revoke', target: receiver.id })).status).toBe(200);
    sender.revoke(receiver.id);
    restart();
    expect(await (await admin(4, { kind: 'pull' })).json()).toEqual({ envelope: null });
    expect((await deliver(incoming)).status).toBe(403);
    expect((await deliver(outgoing)).status).toBe(403);
    expect((await admin(5, { kind: 'add', identity: member.publicKeys })).status).toBe(403);
    expect((await read(1)).status).toBe(403);
    expect((await send(await signControl(member, sender.route, 2, { kind: 'revoke', target: sender.id }))).status).toBe(403);
    await expect(sender.openEnvelope(incoming)).rejects.toThrow();
  });

  it('rejects substituted identities, malformed input and forged ciphertext even with a known route', async () => {
    const { owner, sender, receiver, deliver, send } = await setup();
    const envelope = await sender.seal(receiver.id, 'authenticated');
    const attacker = await createIdentity();
    const modified = (envelope.ciphertext[0] === '0' ? '1' : '0') + envelope.ciphertext.slice(1);
    expect((await deliver({ ...envelope, ciphertext: modified })).status).toBe(403);
    const forged = { ...envelope, signature: await sign(attacker, envelopeProof(envelope)) };
    expect((await deliver(forged)).status).toBe(403);
    expect((await deliver({ ...envelope, sender: await deviceId(attacker.publicKeys) })).status).toBe(403);
    const swap = await signControl(owner, sender.route, 3, { kind: 'add', identity: owner.publicKeys });
    expect((await send({ ...swap, command: { ...swap.command, identity: attacker.publicKeys } })).status).toBe(403);
    expect((await send({ kind: 'send', envelope, url: 'https://private.example/' })).status).toBe(400);
    expect((await send({ kind: 'send', envelope }, '?cookie=marker')).status).toBe(400);
    const badNonce = { ...envelope, nonce: '00'.repeat(12) };
    expect((await deliver(badNonce)).status).toBe(403);
    await expect(receiver.openEnvelope({ ...badNonce, signature: await sign(owner, envelopeProof(badNonce)) }))
      .rejects.toThrow();
    await expect(receiver.openEnvelope({ ...envelope, ciphertext: modified })).rejects.toThrow();
    const badTag = { ...envelope, ciphertext: modified };
    await expect(receiver.openEnvelope({ ...badTag, signature: await sign(owner, envelopeProof(badTag)) })).rejects.toThrow();
    expect(await receiver.openEnvelope(envelope)).toBe('authenticated');
  });

  it('consumes a QR invite once, expires it and binds the reply to both keys', async () => {
    const owner = await Endpoint.open(await createIdentity(), new MemoryEndpointState());
    const member = await Endpoint.open(await createIdentity(), new MemoryEndpointState(), owner.route);
    const invite = owner.createInvite(100, 20);
    await expect(member.answerInvite(invite, 120)).rejects.toThrow();
    const answer = await member.answerInvite(invite, 115);
    const alternative = await createIdentity();
    await expect(owner.acceptPairing(invite.token, { ...answer, identity: alternative.publicKeys }, () => 115)).rejects.toThrow();
    const results = await Promise.allSettled([
      owner.acceptPairing(invite.token, answer, () => 115),
      owner.acceptPairing(invite.token, answer, () => 115),
    ]);
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const expired = owner.createInvite(100, 20);
    const expiredAnswer = await member.answerInvite(expired, 110);
    await expect(owner.acceptPairing(expired.token, expiredAnswer, () => 120)).rejects.toThrow();
  });

  it('continues sequence reservations when an endpoint reopens with the same state', async () => {
    const { owner, ownerState, sender, receiver } = await setup();
    const one = await sender.seal(receiver.id, 1);
    const reopened = await Endpoint.open(owner, ownerState);
    const two = await reopened.seal(receiver.id, 2);
    expect(two.sequence).toBeGreaterThan(one.sequence);
    expect(two.nonce).not.toBe(one.nonce);
    expect(two.epoch).not.toBe(one.epoch);
    const envelopes = await Promise.all(Array.from({ length: 64 }, () => reopened.seal(receiver.id, 3)));
    expect(new Set(envelopes.map(envelope => envelope.nonce)).size).toBe(64);
    expect(envelopes.every(envelope => /^[0-9a-f]{24}$/.test(envelope.nonce))).toBe(true);
  });

  it('shares durable counters, replay checks and revocation between independent endpoint handles', async () => {
    const directory = mkdtempSync(fileURLToPath(new URL('./sqlite-', import.meta.url)));
    const path = join(directory, 'state.sqlite');
    let database = new DatabaseSync(path);
    try {
      const owner = await createIdentity();
      const member = await createIdentity();
      const first = await openNodeEndpoint(database, owner);
      const route = first.endpoint.route;
      const receiver = await openNodeEndpoint(database, member, route);
      const invite = first.endpoint.createInvite();
      await first.endpoint.acceptPairing(invite.token, await receiver.endpoint.answerInvite(invite));
      const second = await openNodeEndpoint(database, owner);
      expect(first.reserveControl()).toBe(1);
      expect(second.reserveControl()).toBe(2);
      const one = await first.endpoint.seal(receiver.endpoint.id, 1);
      const two = await second.endpoint.seal(receiver.endpoint.id, 2);
      expect([one.sequence, two.sequence]).toEqual([1, 2]);
      database.exec(`
        CREATE TRIGGER reject_pending BEFORE INSERT ON browsen_relay_pending
        BEGIN SELECT RAISE(ABORT, 'pending write failed'); END;
      `);
      await expect(receiver.endpoint.openEnvelope(two)).rejects.toThrow('pending write failed');
      expect(await receiver.listPendingReceived()).toEqual([]);
      database.exec('DROP TRIGGER reject_pending');
      expect(await receiver.endpoint.openEnvelope(two)).toBe(2);
      database.close();
      database = new DatabaseSync(path);
      const reopened = await openNodeEndpoint(database, member, route);
      const id = first.endpoint.id + ':2';
      expect(await reopened.listPendingReceived()).toEqual([
        { id, sender: first.endpoint.id, sequence: 2, payload: 2 },
      ]);
      expect(await reopened.endpoint.openEnvelope(two)).toBe(2);
      expect(await reopened.listPendingReceived()).toHaveLength(1);
      await expect(reopened.endpoint.openEnvelope(one)).rejects.toThrow('Replay');
      reopened.ackProcessed(id);
      reopened.ackProcessed(id);
      expect(await reopened.listPendingReceived()).toEqual([]);
      await expect(reopened.endpoint.openEnvelope(two)).rejects.toThrow('Replay');
      const reopenedSender = await openNodeEndpoint(database, owner);
      expect(reopenedSender.reserveControl()).toBe(3);
      const three = await reopenedSender.endpoint.seal(receiver.endpoint.id, 3);
      expect(three.sequence).toBe(3);
      expect(three.epoch).not.toBe(two.epoch);
      expect(await reopened.endpoint.openEnvelope(three)).toBe(3);
      const recovering = reopened.listPendingReceived();
      reopened.endpoint.revoke(reopenedSender.endpoint.id);
      expect(await recovering).toEqual([]);
      expect(await reopened.listPendingReceived()).toEqual([]);
      expect(database.prepare('SELECT count(*) AS count FROM browsen_relay_pending').get()?.count).toBe(0);
      reopenedSender.endpoint.revoke(receiver.endpoint.id);
      await expect(reopenedSender.endpoint.seal(receiver.endpoint.id, 4)).rejects.toThrow('revoked');
    } finally {
      database.close();
      unlinkSync(path);
      rmdirSync(directory);
    }
  });

  it('accepts a fragmented valid packet of 100,000 bytes and never forwards 100,001 bytes', async () => {
    const { sender, receiver, request, forward, read } = await setup();
    const envelope = await sender.seal(receiver.id, 'x'.repeat(47_982));
    const sendWithSize = (size: number) => {
      const json = JSON.stringify({ kind: 'send', envelope });
      const payload = new TextEncoder().encode(json.padEnd(size));
      expect(payload.byteLength).toBe(size);
      return request(new ReadableStream<Uint8Array>({
        start(controller) {
          for (let offset = 0; offset < payload.length; offset += 4096) {
            controller.enqueue(payload.subarray(offset, offset + 4096));
          }
          controller.close();
        },
      }));
    };
    forward.mockClear();
    expect((await sendWithSize(100_001)).status).toBe(400);
    expect(forward).not.toHaveBeenCalled();
    expect((await sendWithSize(100_000)).status).toBe(200);
    expect(forward).toHaveBeenCalledTimes(1);
    expect(await (await read(1)).json()).toEqual({ envelope });
  });

  it('reserves device administration for the owner while members remain active', async () => {
    const { admin, read } = await setup();
    const third = await createIdentity();
    const add = { kind: 'add', identity: third.publicKeys } as const;
    const revoke = { kind: 'revoke', target: await deviceId(third.publicKeys) } as const;
    expect((await read(1, add)).status).toBe(403);
    expect((await admin(3, add)).status).toBe(200);
    expect((await read(1, revoke)).status).toBe(403);
    expect((await read(1)).status).toBe(200);
    expect((await admin(4, revoke)).status).toBe(200);
  });

  it('serializes encryption and delivery across handles and releases the queue after a failure', async () => {
    const { owner, ownerState, sender, receiver, deliver } = await setup();
    const reopened = await Endpoint.open(owner, ownerState);
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let started!: () => void;
    const firstStarted = new Promise<void>(resolve => { started = resolve; });
    const sent: number[] = [];
    const first = sender.send(receiver.id, 1, async envelope => {
      started();
      await blocked;
      expect((await deliver(envelope)).status).toBe(200);
      sent.push(envelope.sequence);
      throw new Error('transport failed after delivery');
    });
    const failure = expect(first).rejects.toThrow('transport failed');
    const second = reopened.send(receiver.id, 2, async envelope => {
      sent.push(envelope.sequence);
      return deliver(envelope);
    });
    await firstStarted;
    expect(sent).toEqual([]);
    release();
    await failure;
    expect((await second).status).toBe(200);
    expect(sent).toEqual([1, 2]);
  });

  it('authenticates expiration, rejects unseen expired envelopes and purges the mailbox on alarms', async () => {
    let now = 60_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { owner, sender, receiver, deliver, storage, fireAlarm, restart } = await setup();
    const late = await sender.seal(receiver.id, 'later', 20_000);
    const early = await sender.seal(receiver.id, 'sooner', 10_000);
    const changed = { ...early, expiresAt: early.expiresAt + 1 };
    expect((await deliver(changed)).status).toBe(403);
    await expect(receiver.openEnvelope({ ...changed, signature: await sign(owner, envelopeProof(changed)) }))
      .rejects.toThrow();
    expect((await deliver(late)).status).toBe(200);
    expect(storage.alarmAt).toBe(late.expiresAt);
    expect((await deliver(early)).status).toBe(200);
    expect(storage.alarmAt).toBe(early.expiresAt);
    now = early.expiresAt;
    const unseen = await sender.seal(receiver.id, 'unseen', 1);
    restart();
    await fireAlarm();
    expect(storage.alarmAt).toBe(late.expiresAt);
    expect(storage.records.has('message:' + receiver.id + ':' + sender.id + ':' + early.sequence)).toBe(false);
    now++;
    await expect(receiver.openEnvelope(unseen)).rejects.toThrow('Expired');
    expect((await deliver(unseen)).status).toBe(403);
    now = late.expiresAt;
    await fireAlarm();
    expect(storage.alarmAt).toBeNull();
    expect([...storage.records.keys()].filter(key => key.startsWith('message:'))).toEqual([]);
  });

  it('rate limits IPs before forwarding and authenticated devices across relay restarts', async () => {
    let now = 120_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { sender, receiver, deliver, read, admin, request, forward, restart, storage } = await setup();
    for (let i = 1; i <= 30; i++) {
      const envelope = await sender.seal(receiver.id, i);
      expect((await deliver(envelope)).status).toBe(200);
      expect((await read(i, { kind: 'ack', sender: sender.id, sequence: envelope.sequence })).status).toBe(200);
    }
    restart();
    const extra = await sender.seal(receiver.id, 'extra');
    expect((await deliver(extra)).status).toBe(429);
    expect((await admin(3, { kind: 'pull' })).status).toBe(429);
    expect([...storage.records.keys()].filter(key => key.startsWith('message:'))).toEqual([]);
    const alreadySent = forward.mock.calls.length;
    const invalidBurst = await Promise.all(Array.from({ length: 242 - alreadySent }, () => request('invalid JSON')));
    expect(invalidBurst.filter(result => result.status === 400)).toHaveLength(240 - alreadySent);
    expect(invalidBurst.filter(result => result.status === 429)).toHaveLength(2);
    expect((await deliver(extra)).status).toBe(429);
    expect(forward).toHaveBeenCalledTimes(alreadySent);
    now += MESSAGE_TTL;
    expect((await sender.send(receiver.id, 'new window', deliver)).status).toBe(200);
  });

  it('charges failed deliveries to a full mailbox against the shared device quota', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(120_000);
    const { sender, receiver, admin, deliver } = await setup();
    for (let i = 0; i < 8; i++) expect((await sender.send(receiver.id, i, deliver)).status).toBe(200);
    const overflow = await sender.seal(receiver.id, 'retry');
    for (let i = 0; i < 22; i++) {
      expect(await (await deliver(overflow)).json()).toEqual({ error: 'inbox full' });
    }
    expect(await (await deliver(overflow)).json()).toEqual({ error: 'rate limit' });
    expect((await admin(3, { kind: 'pull' })).status).toBe(429);
  });

  // 128 signed enrolments take about 1.5 s alone but can pass 5 s while the whole suite loads the PC.
  it('allows exactly 128 active devices and reuses slots without reenrolling revoked identities', async () => {
    let now = 120_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { admin, member, receiver, restart, storage } = await setup();
    const identities = await Promise.all(Array.from({ length: 126 }, () => createIdentity()));
    let counter = 3;
    for (const identity of identities) {
      if ((counter - 1) % 32 === 0) now += MESSAGE_TTL;
      expect((await admin(counter++, { kind: 'add', identity: identity.publicKeys })).status).toBe(200);
    }
    now += MESSAGE_TTL;
    const candidate = await createIdentity();
    const add = { kind: 'add', identity: candidate.publicKeys } as const;
    expect((await admin(counter++, add)).status).toBe(409);
    expect((await admin(counter++, { kind: 'revoke', target: receiver.id })).status).toBe(200);
    restart();
    expect((await admin(counter++, { kind: 'add', identity: member.publicKeys })).status).toBe(403);
    expect((await admin(counter++, add)).status).toBe(200);
    expect(storage.records.get('active-devices')).toBe(128);
    expect(storage.records.get('revoked:' + receiver.id)).toBe(true);
    expect(storage.records.has('device:' + receiver.id)).toBe(false);
  }, 30_000);

  it('migrates existing revoked devices and keeps the owner control counter', async () => {
    const { sender, receiver, member, admin, storage, restart } = await setup();
    const key = 'device:' + receiver.id;
    storage.records.set(key, { identity: member.publicKeys, revoked: true, sent: 0, control: 0, inbox: [] });
    storage.records.set('devices', 2);
    storage.records.delete('active-devices');
    restart();
    expect((await admin(2, { kind: 'pull' })).status).toBe(409);
    expect((await admin(3, { kind: 'add', identity: member.publicKeys })).status).toBe(403);
    expect(storage.records.get('active-devices')).toBe(1);
    expect(storage.records.has(key)).toBe(false);
    expect(storage.records.get('revoked:' + receiver.id)).toBe(true);
    expect(storage.records.has('device:' + sender.id)).toBe(true);
  });
});
