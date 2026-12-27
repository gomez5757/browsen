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

vi.mock(import('../src/windows.js'), async importOriginal => {
  const windows = await importOriginal();
  return { ...windows, runHelper: vi.fn(windows.runHelper) };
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
  it('rejects a missing lock before starting any ACL helper', async () => {
    vi.mocked(runHelper).mockClear();
    await expect(connectBridge({ root: join(sandbox, 'missing'), helperPath })).rejects.toMatchObject({ code: 'ENOENT' });
    expect(runHelper).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform !== 'win32')('checks all connection ACLs and obtains the SID in one helper call', async () => {
    const root = join(sandbox, 'batched-acl');
    const options = { root, namespace: randomUUID(), helperPath };
    const bridge = await startBridge(echo, options);
    try {
      vi.mocked(runHelper).mockClear();
      const peer = await connectBridge({ ...options, role: 'viewer', mode: 'interactive' });
      try {
        expect(vi.mocked(runHelper).mock.calls).toEqual([[helperPath, 'acl-batch',
          'directory', root, 'file', join(root, 'bridge.lock'), 'file', join(root, 'bridge.viewer.key')]]);
        await peer.send('batched');
        expect((await peer.messages.next()).value).toBe('batched');
      } finally { peer.close(); }
    } finally { await bridge.close(); }
  }, 12000);

  it.skipIf(process.platform !== 'win32')('validates every ACL with an older helper before using its SID command', async () => {
    const root = join(sandbox, 'legacy-acl');
    const options = { root, namespace: randomUUID(), helperPath };
    const bridge = await startBridge(echo, options);
    const windows = await vi.importActual<typeof import('../src/windows.js')>('../src/windows.js');
    vi.mocked(runHelper).mockClear();
    vi.mocked(runHelper).mockImplementation((path, ...args) => {
      if (args[0] === 'acl-batch') return Promise.reject(Object.assign(new Error('Unknown command'), { code: 1, stderr: '' }));
      return windows.runHelper(path, ...args);
    });
    try {
      const peer = await connectBridge({ ...options, mode: 'interactive' });
      try {
        const calls = vi.mocked(runHelper).mock.calls;
        expect(calls).toContainEqual([helperPath, 'acl', 'directory', root]);
        expect(calls).toContainEqual([helperPath, 'acl', 'file', join(root, 'bridge.lock')]);
        expect(calls).toContainEqual([helperPath, 'acl', 'file', join(root, 'bridge.interactive.key')]);
        expect(calls.at(-1)).toEqual([helperPath, 'sid']);
        await peer.send('legacy');
        expect((await peer.messages.next()).value).toBe('legacy');
      } finally { peer.close(); }
    } finally {
      vi.mocked(runHelper).mockImplementation(windows.runHelper);
      await bridge.close();
    }
  }, 12000);

  it.skipIf(process.platform !== 'win32')('does not retry or bypass a helper ACL rejection', async () => {
    const root = join(sandbox, 'rejected-acl');
    const options = { root, transport: 'tcp' as const, helperPath };
    const bridge = await startBridge(echo, options);
    const windows = await vi.importActual<typeof import('../src/windows.js')>('../src/windows.js');
    vi.mocked(runHelper).mockClear();
    const denial = Object.assign(new Error('Denied'), { code: 1, stderr: 'UnauthorizedAccessException' });
    vi.mocked(runHelper).mockRejectedValueOnce(denial);
    try {
      await expect(connectBridge(options)).rejects.toBe(denial);
      expect(runHelper).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(runHelper).mockImplementation(windows.runHelper);
      await bridge.close();
    }
  });

  it.skipIf(process.platform !== 'win32')('rejects changed directory, lock and key ACLs on subsequent connections', async () => {
    const root = join(sandbox, 'changed-acl');
    const options = { root, transport: 'tcp' as const, mode: 'interactive' as const, helperPath };
    const bridge = await startBridge(echo, options);
    try {
      (await connectBridge(options)).close();
      for (const path of [root, join(root, 'bridge.lock'), join(root, 'bridge.interactive.key')]) {
        await runHelper('icacls.exe', path, '/grant', '*S-1-1-0:(R)');
        try { await expect(connectBridge(options)).rejects.toThrow(/UnauthorizedAccessException/); }
        finally { await runHelper('icacls.exe', path, '/remove:g', '*S-1-1-0'); }
      }
      (await connectBridge(options)).close();
    } finally { await bridge.close(); }
  }, 15000);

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
      expect((await readdir(root)).sort()).toEqual(['bridge.extension.key', 'bridge.interactive.key', 'bridge.lock', 'bridge.viewer.key']);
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
    await writeFile(path, JSON.stringify({ ...JSON.parse(stale), pid: process.pid }), { mode: 0o600 });
    const beforeBoot = new Date(Date.now() - uptime() * 1000 - 60_000);
    await utimes(path, beforeBoot, beforeBoot);
    const second = await startBridge(echo, options);
    try {
      expect(second.lock.instanceId).not.toBe(JSON.parse(stale).instanceId);
    } finally { await second.close(); }
  }, 15000);

  it('replaces a lock whose endpoint is dead even if the pid was recycled in the same boot', async () => {
    const root = join(sandbox, 'pid-reuse');
    const options = { root, transport: 'tcp' as const, helperPath };
    const first = await startBridge(echo, options);
    const path = join(root, 'bridge.lock');
    const stale = await readFile(path, 'utf8');
    await first.close();
    // Fresh mtime (same boot) and live pid (this test process), but the endpoint is closed.
    await writeFile(path, JSON.stringify({ ...JSON.parse(stale), pid: process.pid }), { mode: 0o600 });
    const second = await startBridge(echo, options);
    try {
      expect(second.lock.instanceId).not.toBe(JSON.parse(stale).instanceId);
    } finally { await second.close(); }
  }, 15000);

  // Measured on 2026-12-23: waiting for the pipe of a killed process took three of the seven seconds of every reconnection.
  it.runIf(process.platform === 'win32')('does not wait for the pipe of a process that ended', async () => {
    const options = { root: join(sandbox, 'dead-owner'), helperPath, namespace: `dead-${process.pid}` };
    const bridge = await startBridge(echo, options);
    const path = join(options.root, 'bridge.lock');
    const contents = await readFile(path, 'utf8');
    try {
      await writeFile(path, JSON.stringify({ ...JSON.parse(contents), pid: 2 ** 22 + 1 }));
      await expect(connectBridge({ ...options, role: 'cli', mode: 'interactive' })).rejects.toThrow('Bridge process ended');
    } finally {
      await writeFile(path, contents);
      await bridge.close();
    }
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
      lockLifetimeMs: 2500, renewIntervalMs: 400 };
    // A renewal verifies the protected temp file once; the lease leaves headroom for antivirus jitter without inflating the run.
    const bridge = await startBridge(echo, options);
    try {
      await delay(Math.max(0, bridge.lock.expiry - Date.now()) + 150);
      const renewed = await vi.waitFor(async () => {
        const published = JSON.parse(await readFile(join(root, 'bridge.lock'), 'utf8'));
        expect(published.instanceId).toBe(bridge.lock.instanceId);
        expect(published.expiry).toBeGreaterThan(Date.now());
        return published;
      }, { timeout: 10_000 });
      const peer = await connectBridge(options);
      try {
        await peer.send('renewed');
        expect((await peer.messages.next()).value).toBe('renewed');
        const replacement = { ...renewed, instanceId: randomUUID() };
        const operation = join(root, 'bridge.lock.op');
        await vi.waitFor(() => writeFile(operation, String(process.pid), { flag: 'wx', mode: 0o600 }), { timeout: 10_000 });
        try { await writeFile(join(root, 'bridge.lock'), JSON.stringify(replacement)); }
        finally { await unlink(operation); }
        expect(await peer.messages.next()).toMatchObject({ done: true });
        await bridge.close();
        expect(JSON.parse(await readFile(join(root, 'bridge.lock'), 'utf8')).instanceId).toBe(replacement.instanceId);
      } finally { peer.close(); }
    } finally { await bridge.close(); }
    const restarted = await startBridge(echo, { ...options, root: join(root, '..', `restart-${transport}`) });
    await restarted.close();
  }, 60_000);

  it('uses BROWSEN_BRIDGE_NAMESPACE when no namespace is passed, so a test daemon can run beside the real one', async () => {
    const root = join(sandbox, 'env-namespace');
    const options = { root, transport: 'tcp' as const, helperPath };
    const previous = process.env.BROWSEN_BRIDGE_NAMESPACE;
    process.env.BROWSEN_BRIDGE_NAMESPACE = 'probe-ns';
    try {
      const bridge = await startBridge(echo, options);
      try {
        expect(bridge.lock.namespace).toBe('probe-ns');
        (await connectBridge(options)).close();
        delete process.env.BROWSEN_BRIDGE_NAMESPACE;
        await expect(connectBridge(options)).rejects.toThrow(/identity mismatch/);
      } finally { await bridge.close(); }
    } finally {
      if (previous === undefined) delete process.env.BROWSEN_BRIDGE_NAMESPACE;
      else process.env.BROWSEN_BRIDGE_NAMESPACE = previous;
    }
  }, 15000);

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

import { createServer } from 'node:net';
describe('lock', () => {
  let box = '';
  beforeAll(async () => { box = await mkdtemp(join(tmpdir(), 'browsen-r2-')); if (process.platform === 'win32') await compileWindowsHelper(join(box, 'bridge.exe')); });
  afterAll(() => rm(box, { recursive: true, force: true }));
  it('replaces a pre-boot lock even if something now answers on its endpoint', async () => {
    const root = join(box, 'reboot'), options = { root, transport: 'tcp' as const, helperPath: join(box, 'bridge.exe') };
    const first = await startBridge(echo, options);
    const path = join(root, 'bridge.lock'), stale = JSON.parse(await readFile(path, 'utf8'));
    await first.close();
    const other = createServer().listen(0, '127.0.0.1');
    await new Promise(resolve => other.once('listening', resolve));
    await writeFile(path, JSON.stringify({ ...stale, pid: process.pid, endpoint: { kind: 'tcp', port: (other.address() as { port: number }).port } }), { mode: 0o600 });
    const old = new Date(Date.now() - uptime() * 1000 - 60_000);
    await utimes(path, old, old);
    try { await (await startBridge(echo, options)).close(); } finally { other.close(); }
  }, 15000);
  it('rejects a hello with an expiry that was never published', async () => {
    const options = { root: join(box, 'expiry'), transport: 'tcp' as const, helperPath: join(box, 'bridge.exe') };
    const bridge = await startBridge(() => {}, options);
    try {
      const { port } = bridge.lock.endpoint as { port: number }, host = `127.0.0.1:${port}`;
      const socket = createConnection({ host: '127.0.0.1', port });
      const received: Buffer[] = [];
      socket.on('data', chunk => { received.push(chunk); socket.destroy(); });
      const closed = new Promise<void>(resolve => socket.once('close', () => resolve()));
      await writeFrame(socket, { kind: 'hello', instanceId: bridge.lock.instanceId, expiry: Date.now() - 1000,
        role: 'cli', maxMode: 'strict_read', challenge: '0'.repeat(64), host, origin: `http://${host}` });
      await closed;
      expect(received).toEqual([]);
    } finally { await bridge.close(); }
  }, 15000);
});
