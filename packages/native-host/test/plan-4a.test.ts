import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import { nativeTransport, readFrames, writeFrame } from '../src/native-stdio.js';
import { checkCredentials, checkEndpoint, removeStale, socketPath } from '../src/platform/unix.js';
import { connectBridge, startBridge } from '../src/transport.js';
import { compileWindowsHelper } from '../src/windows.js';

it('selects local transports and rejects altered and oversized Unix paths by UTF-8 byte length', () => {
  expect(['linux', 'darwin', 'win32'].map(p => nativeTransport(p as NodeJS.Platform))).toEqual(['unix', 'unix', 'pipe']);
  expect(Buffer.byteLength(socketPath('/' + 'a'.repeat(87)))).toBe(100);
  expect(() => socketPath('/' + 'é'.repeat(44))).toThrow('SOCKET_PATH_TOO_LONG');
  expect(() => socketPath('/tmp/\0bad')).toThrow();
  expect(() => checkEndpoint('/private', '/other/bridge.sock')).toThrow();
});

it('requires a kernel UID and checks the daemon PID independently of the lock claims', () => {
  checkCredentials('501 20 123\n', 501, 123);
  for (const result of ['502 20 123\n', '501 20 234\n', '{"uid":501}', '501 20 0\n', '501 20 123\nextra']) {
    expect(() => checkCredentials(result, 501, 123)).toThrow();
  }
});

it('only removes an unchanged, refused socket under the publication lock', async () => {
  const stat = { ino: 1n, dev: 2n, ctimeNs: 3n };
  const inspect = vi.fn(async () => stat);
  const remove = vi.fn(async () => {});
  const refused = async () => { throw Object.assign(new Error(), { code: 'ECONNREFUSED' }); };
  await expect(removeStale('/s', inspect, async () => {}, remove)).rejects.toMatchObject({ code: 'EADDRINUSE' });
  await expect(removeStale('/s', inspect, async () => { throw new Error('timeout'); }, remove)).rejects.toThrow('timeout');
  inspect.mockResolvedValueOnce(stat).mockResolvedValueOnce({ ...stat, ino: 2n });
  await expect(removeStale('/s', inspect, refused, remove)).rejects.toThrow('changed');
  expect(remove).not.toHaveBeenCalled();
  await removeStale('/s', inspect, refused, remove);
  expect(remove).toHaveBeenCalledExactlyOnceWith('/s');
});

it('checks the helper source and compiles against the platform socket headers on POSIX', async () => {
  const path = fileURLToPath(new URL('../posix/peer.c', import.meta.url));
  const source = await readFile(path, 'utf8');
  for (const symbol of ['getpeername', 'AF_UNIX', 'SO_PEERCRED', 'getpeereid', 'LOCAL_PEERPID']) {
    expect(source).toContain(symbol);
  }
  if (process.platform !== 'win32') execFileSync('cc', ['-Wall', '-Werror', '-fsyntax-only', path]);
});

it('rejects a replay of a valid finish and refuses a TCP lock when Unix is required', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'b4-'));
  const root = join(sandbox, 'r');
  const helperPath = join(sandbox, 'bridge.exe');
  const windows = process.platform === 'win32';
  try {
    if (windows) await compileWindowsHelper(helperPath);
    const options = windows ? { root, helperPath, transport: 'tcp' as const } : { root };
    const accepted = vi.fn();
    const bridge = await startBridge(accepted, options);
    try {
      const { lock } = bridge;
      const ep = lock.endpoint;
      if (ep.kind === 'pipe') throw new Error('Expected socket');
      const host = ep.kind === 'tcp' ? '127.0.0.1:' + ep.port : ep.path;
      const origin = (ep.kind === 'tcp' ? 'http://' : 'unix://') + host;
      if (!windows) {
        expect(ep.kind).toBe('unix');
        for (const [path, mode] of [[root, 0o700], [host, 0o600], [join(root, 'bridge.lock'), 0o600]] as const) {
          expect((await lstat(path)).mode & 0o777).toBe(mode);
        }
        (await connectBridge({ root })).close();
        accepted.mockClear();
      }
      const hello = { kind: 'hello', instanceId: lock.instanceId, challenge: randomBytes(32).toString('hex'),
        host, origin, expiry: lock.expiry, role: 'cli', maxMode: 'strict_read' };
      let proof: string | undefined;
      for (const replay of [false, true]) {
        const socket = ep.kind === 'tcp' ? connect(ep.port, '127.0.0.1') : connect(ep.path);
        try {
          const frames = readFrames(socket);
          await writeFrame(socket, hello);
          const { challenge } = (await frames.next()).value as { challenge: string };
          proof ??= createHmac('sha256', Buffer.from(lock.nonce, 'hex')).update(JSON.stringify([
            'browsen-bridge-v2', 'client', hello.role, hello.maxMode, lock.pid, lock.namespace, lock.instanceId,
            lock.expiry, host, origin, hello.challenge, challenge,
          ])).digest('hex');
          await writeFrame(socket, { kind: 'finish', proof });
          expect(Boolean((await frames.next()).done)).toBe(replay);
        } finally { socket.destroy(); }
      }
      expect(accepted).toHaveBeenCalledTimes(1);
      await writeFile(join(root, 'bridge.lock'), JSON.stringify({ ...lock, endpoint: { kind: 'tcp', port: 1 } }));
      await expect(connectBridge({ ...options, transport: 'unix' })).rejects.toThrow('identity mismatch');
    } finally { await bridge.close(); }
  } finally { await rm(sandbox, { recursive: true, force: true }); }
}, 30000);
