import { randomUUID } from 'node:crypto';
import { copyFile, mkdtemp, readdir, readFile, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { tmpdir, uptime } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { connectBridge, startBridge } from '../src/transport.js';
import type { BridgePeer } from '../src/transport.js';
import { writeFrame } from '../src/native-stdio.js';
import { compileWindowsHelper, runHelper } from '../src/windows.js';

vi.mock(import('node:fs/promises'), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, rename: vi.fn(fs.rename) };
});

let sandbox: string;
let helperPath: string;
beforeAll(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'browsen-transport-'));
  helperPath = join(sandbox, 'bridge.exe');
  if (process.platform === 'win32') {
    await compileWindowsHelper(helperPath);
    // The first run of a new executable waits for the antivirus scan (up to seconds under load); pay it here, not inside a test.
    await runHelper(helperPath, 'sid');
  }
}, 30_000);
afterAll(async () => { await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

async function echo(peer: BridgePeer) {
  for await (const message of peer.messages) await peer.send(message);
}

describe('local authenticated bridge', () => {
  it('authenticates using the renewed lock before rename returns', async () => {
    const root = join(sandbox, 'renew-publication');
    const path = join(root, 'bridge.lock');
    const options = { root, transport: 'tcp' as const, helperPath, lockLifetimeMs: 4000, renewIntervalMs: 250 };
    const bridge = await startBridge(echo, options);
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let report!: (result: { expiry: number; reply: unknown } | { error: unknown }) => void;
    const connection = new Promise<Parameters<typeof report>[0]>(resolve => { report = resolve; });
    vi.mocked(rename).mockImplementation(async (source, target) => {
      await fs.rename(source, target);
      if (target !== path) return;
      vi.mocked(rename).mockImplementation(fs.rename);
      try {
        const { expiry } = JSON.parse(await readFile(path, 'utf8'));
        const peer = await connectBridge(options);
        try {
          await peer.send('during publication');
          report({ expiry, reply: (await peer.messages.next()).value });
        } finally { peer.close(); }
      } catch (error) { report({ error }); }
    });
    try {
      const result = await connection;
      expect(result).toEqual({ expiry: expect.any(Number), reply: 'during publication' });
      if ('expiry' in result) expect(result.expiry).toBeGreaterThan(bridge.lock.expiry);
    } finally {
      vi.mocked(rename).mockImplementation(fs.rename);
      await bridge.close();
    }
  });

  it('publishes the complete loopback lock atomically and refuses to replace it', async () => {
    const root = join(sandbox, 'loopback');
    const options = { root, transport: 'tcp' as const, helperPath };
    const bridge = await startBridge(echo, options);
    const path = join(root, 'bridge.lock');
    try {
      const published = await readFile(path, 'utf8');
      expect(JSON.parse(published)).toEqual(bridge.lock);
      expect(bridge.lock.endpoint).toEqual({ kind: 'tcp', port: expect.any(Number) });
      expect(bridge.lock.expiry).toBeGreaterThan(Date.now());
      await expect(startBridge(echo, options)).rejects.toMatchObject({ code: 'EEXIST' });
      expect(await readFile(path, 'utf8')).toBe(published);
      expect((await readdir(root)).sort()).toEqual(['bridge.extension.key', 'bridge.interactive.key', 'bridge.lock']);
      const peer = await connectBridge(options);
      try {
        await peer.send('hola');
        expect(await peer.messages.next()).toMatchObject({ value: 'hola', done: false });
      } finally { peer.close(); }
      await writeFile(path, JSON.stringify({ ...bridge.lock, expiry: Date.now() - 1 }));
      await expect(connectBridge(options)).rejects.toThrow(/expired/);
    } finally { await bridge.close(); }
    expect(await readdir(root)).toEqual([]);
  }, 15000);

  it('replaces a lock written before the last boot even if its pid now belongs to another live process', async () => {
    const root = join(sandbox, 'reboot');
    const options = { root, transport: 'tcp' as const, helperPath };
    const first = await startBridge(echo, options);
    const path = join(root, 'bridge.lock');
    const stale = await readFile(path, 'utf8');
    await first.close();
    // Same content as before the reboot; the pid is this test process, which is alive.
    await writeFile(path, JSON.stringify({ ...JSON.parse(stale), pid: process.pid }));
    const beforeBoot = new Date(Date.now() - uptime() * 1000 - 60_000);
    await utimes(path, beforeBoot, beforeBoot);
    const second = await startBridge(echo, options);
    try {
      expect(second.lock.instanceId).not.toBe(JSON.parse(stale).instanceId);
    } finally { await second.close(); }
  }, 15000);

  it.each(['host', 'origin'])('rejects a mismatched loopback %s before sending proof', async field => {
    const options = { root: join(sandbox, `bad-${field}`), transport: 'tcp' as const, helperPath };
    const bridge = await startBridge(() => { throw new Error('Unexpected authenticated peer'); }, options);
    try {
      if (bridge.lock.endpoint.kind !== 'tcp') throw new Error('Expected TCP');
      const { port } = bridge.lock.endpoint;
      const host = `127.0.0.1:${port}`;
      const socket = createConnection({ host: '127.0.0.1', port });
      const received: Buffer[] = [];
      socket.on('data', chunk => received.push(chunk));
      const closed = new Promise<void>((resolve, reject) => { socket.once('close', () => resolve()); socket.once('error', reject); });
      await writeFrame(socket, { kind: 'hello', instanceId: bridge.lock.instanceId,
        expiry: bridge.lock.expiry, role: 'cli', maxMode: 'strict_read',
        challenge: '0'.repeat(64), host, origin: `http://${host}`, [field]: 'https://example.invalid' });
      await closed;
      expect(received).toEqual([]);
    } finally { await bridge.close(); }
  });

  it('authenticates three distinct identities and rejects credentials for another role or mode', async () => {
    const root = join(sandbox, 'identities');
    const options = { root, transport: 'tcp' as const, helperPath };
    const accepted: Array<Pick<BridgePeer, 'role' | 'maxMode'>> = [];
    const bridge = await startBridge(peer => {
      accepted.push({ role: peer.role, maxMode: peer.maxMode });
      return echo(peer);
    }, options);
    const interactive = join(root, 'bridge.interactive.key');
    const extension = join(root, 'bridge.extension.key');
    try {
      const identities = [
        { role: 'cli', mode: 'strict_read' },
        { role: 'cli', mode: 'interactive' },
        { role: 'extension', mode: 'interactive' },
      ] as const;
      for (const { role, mode } of identities) {
        const peer = await connectBridge({ ...options, role, mode });
        try {
          expect(peer).toMatchObject({ role, maxMode: mode });
          await peer.send(role);
          expect((await peer.messages.next()).value).toBe(role);
        } finally { peer.close(); }
      }
      expect(accepted).toEqual(identities.map(({ role, mode }) => ({ role, maxMode: mode })));

      await copyFile(interactive, extension);
      await expect(connectBridge({ ...options, role: 'extension', mode: 'interactive' })).rejects.toThrow(/authentication failed/);
      await writeFile(interactive, bridge.lock.nonce);
      await expect(connectBridge({ ...options, mode: 'interactive' })).rejects.toThrow(/authentication failed/);
      await expect(connectBridge({ ...options, role: 'extension' })).rejects.toThrow(/Unsupported/);
      expect(accepted).toHaveLength(3);
    } finally { await bridge.close(); }
  }, 15000);

  const transports = process.platform === 'win32' ? ['tcp', 'pipe'] as const : ['tcp'] as const;
  it.each(transports)('renews a live %s lock beyond its initial expiry and stops after losing ownership', async transport => {
    const root = join(sandbox, `renew-${transport}`);
    const options = { root, transport, namespace: randomUUID(), helperPath,
      lockLifetimeMs: 1500, renewIntervalMs: 300 };
    const bridge = await startBridge(echo, options);
    try {
      await delay(Math.max(0, bridge.lock.expiry - Date.now()) + 150);
      const renewed = await vi.waitFor(async () => {
        const published = JSON.parse(await readFile(join(root, 'bridge.lock'), 'utf8'));
        expect(published.instanceId).toBe(bridge.lock.instanceId);
        expect(published.expiry).toBeGreaterThan(Date.now());
        return published;
      }, { timeout: 5000 });
      const peer = await connectBridge(options);
      try {
        await peer.send('renewed');
        expect((await peer.messages.next()).value).toBe('renewed');
        const replacement = { ...renewed, instanceId: randomUUID() };
        const operation = join(root, 'bridge.lock.op');
        await vi.waitFor(() => writeFile(operation, String(process.pid), { flag: 'wx', mode: 0o600 }));
        try { await writeFile(join(root, 'bridge.lock'), JSON.stringify(replacement)); }
        finally { await unlink(operation); }
        expect(await peer.messages.next()).toMatchObject({ done: true });
        await bridge.close();
        expect(JSON.parse(await readFile(join(root, 'bridge.lock'), 'utf8')).instanceId).toBe(replacement.instanceId);
      } finally { peer.close(); }
    } finally { await bridge.close(); }
    const restarted = await startBridge(echo, { ...options, root: join(root, '..', `restart-${transport}`) });
    await restarted.close();
  }, 20000);

  it('lets only one of two concurrent TCP starts replace a stale lock', async () => {
    const root = join(sandbox, 'race');
    const options = { root, transport: 'tcp' as const, helperPath };
    const previous = await startBridge(echo, options);
    const path = join(root, 'bridge.lock');
    const started: Awaited<ReturnType<typeof startBridge>>[] = [];
    try {
      await writeFile(path, JSON.stringify({ ...previous.lock, expiry: Date.now() - 1 }));
      const operation = join(root, 'bridge.lock.op');
      await writeFile(operation, String(process.pid), { mode: 0o600 });
      const beforeBoot = new Date(Date.now() - uptime() * 1000 - 60_000);
      await utimes(operation, beforeBoot, beforeBoot);
      const results = await Promise.allSettled([startBridge(echo, options), startBridge(echo, options)]);
      for (const result of results) if (result.status === 'fulfilled') started.push(result.value);
      expect(started).toHaveLength(1);
      expect(results.find(result => result.status === 'rejected')).toMatchObject({ reason: { code: 'EEXIST' } });
      await previous.close();
      expect(JSON.parse(await readFile(path, 'utf8')).instanceId).toBe(started[0]!.lock.instanceId);
      const peer = await connectBridge({ ...options, mode: 'interactive' });
      peer.close();
    } finally {
      await previous.close();
      await Promise.all(started.map(bridge => bridge.close()));
    }
  }, 15000);

  it.skipIf(process.platform !== 'win32')('roundtrips on Windows named pipes and rejects a bad token', async () => {
    const options = { root: join(sandbox, 'pipe'), namespace: randomUUID(), helperPath };
    let accepted = 0;
    const bridge = await startBridge(peer => { accepted++; return echo(peer); }, options);
    try {
      expect(bridge.lock.endpoint).toEqual({ kind: 'pipe', name: expect.stringMatching(/^browsen-[0-9a-f]{24}-/) });
      const peer = await connectBridge(options);
      try {
        await peer.send({ text: '🦊' });
        expect(await peer.messages.next()).toEqual({ value: { text: '🦊' }, done: false });
      } finally { peer.close(); }
      await writeFile(join(options.root, 'bridge.lock'), JSON.stringify({ ...bridge.lock, nonce: '0'.repeat(64) }));
      await expect(connectBridge(options)).rejects.toThrow(/authentication failed/);
      expect(accepted).toBe(1);
    } finally { await bridge.close(); }
  }, 12000);
});
