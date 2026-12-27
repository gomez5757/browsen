import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import { connect, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { homedir, uptime } from 'node:os';
import { join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { BROWSER_TO_HOST_LIMIT, nativeTransport, readFrames, writeFrame } from './native-stdio.js';
import { connectUnix, listenUnix, peerHelper, socketPath, verifyPeer } from './platform/unix.js';
import { defaultRoot, runHelper, spawnHelper, windowsHelperPath } from './windows.js';

const LOCAL = '127.0.0.1';
const TIMEOUT_MS = 5000;
const LOCK_LIFETIME_MS = 24 * 60 * 60 * 1000;
const token = z.string().regex(/^[0-9a-f]{64}$/);
const namespaceSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const endpoint = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('unix'), path: z.string() }),
  z.strictObject({ kind: z.literal('pipe'), name: z.string().regex(/^browsen-[0-9a-f]{24}-[a-z0-9-]+$/) }),
  z.strictObject({ kind: z.literal('tcp'), port: z.int().min(1).max(65535) }),
]);
const lockSchema = z.strictObject({
  pid: z.int().positive(), instanceId: z.uuid(), namespace: namespaceSchema,
  nonce: token, expiry: z.int().positive(), endpoint,
});
export type BridgeLock = z.infer<typeof lockSchema>;

const identitySchema = z.object({
  role: z.enum(['extension', 'cli', 'viewer']),
  maxMode: z.enum(['strict_read', 'interactive']),
});
type Identity = z.infer<typeof identitySchema>;

export interface TransportOptions {
  root?: string;
  namespace?: string;
  helperPath?: string;
  /** Select the loopback fallback explicitly when named pipes are unavailable. */
  transport?: 'pipe' | 'tcp' | 'unix';
  role?: Identity['role'];
  mode?: Identity['maxMode'];
  lockLifetimeMs?: number;
  renewIntervalMs?: number;
}

export interface BridgePeer {
  readonly role: Identity['role'];
  readonly maxMode: Identity['maxMode'];
  messages: AsyncGenerator<unknown>;
  send(message: unknown): Promise<void>;
  close(): void;
}

interface Connection {
  input: Readable;
  output: Writable;
  close(): void;
}

async function settings(options: TransportOptions) {
  const root = process.platform === 'win32' ? options.root ?? defaultRoot()
    : resolve(options.root ?? join(homedir(), '.browsen'));
  return {
    root,
    namespace: namespaceSchema.parse(options.namespace ?? (process.env.BROWSEN_BRIDGE_NAMESPACE || 'default')),
    helper: options.helperPath ?? (process.platform === 'win32' ? await windowsHelperPath(root) : ''),
    path: join(root, 'bridge.lock'),
    sid: undefined as string | undefined,
    verified: new Map<string, { fingerprint: string; at: number }>(),
  };
}
type Settings = Awaited<ReturnType<typeof settings>>;

const ACL_CACHE_MS = 30_000;

function statFingerprint(stat: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number; mode: number; uid: number }) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.mode}:${stat.uid}`;
}

function recordVerified(config: Settings, target: string, stat: Parameters<typeof statFingerprint>[0]) {
  config.verified.set(target, { fingerprint: statFingerprint(stat), at: Date.now() });
}

function isRecentlyVerified(config: Settings, target: string, stat: Parameters<typeof statFingerprint>[0]) {
  const cached = config.verified.get(target);
  return cached !== undefined && cached.fingerprint === statFingerprint(stat) && Date.now() - cached.at < ACL_CACHE_MS;
}

async function verifyProtected(path: string, helper: string, operation: 'create' | 'directory' | 'file') {
  if (process.platform === 'win32') {
    await runHelper(helper, 'acl', operation, path);
    return;
  }
  if (operation === 'create') await mkdir(path, { mode: 0o700, recursive: true });
  const stat = await lstat(path);
  if ((operation === 'file' ? !stat.isFile() : !stat.isDirectory()) ||
      stat.uid !== process.geteuid?.() || (stat.mode & 0o7777) !== (operation === 'file' ? 0o600 : 0o700)) {
    throw new Error('Unprotected bridge lock path');
  }
}

async function readLock(config: Settings, keyPath?: string, reuseVerified = false) {
  // Missing locks do not need a helper process; no contents are read until every ACL is checked.
  const metadata = await lstat(config.path);
  if (metadata.size > 4096) throw new Error('Invalid bridge lock size');
  const rootStat = reuseVerified ? await lstat(config.root) : undefined;
  const skipAcl = reuseVerified && !keyPath && rootStat !== undefined &&
    rootStat.isDirectory() && !rootStat.isSymbolicLink() &&
    metadata.isFile() && !metadata.isSymbolicLink() &&
    isRecentlyVerified(config, config.root, rootStat) &&
    isRecentlyVerified(config, config.path, metadata);
  if (!skipAcl) {
    const paths: Array<['directory' | 'file', string]> = [['directory', config.root], ['file', config.path]];
    if (keyPath) paths.push(['file', keyPath]);
    if (process.platform === 'win32') {
      try {
        config.sid = await runHelper(config.helper, 'acl-batch', ...paths.flat());
        if (!/^S-1-(?:\d+-)+\d+$/.test(config.sid)) throw new Error('Invalid Windows user SID');
      } catch (error) {
        // Older installed helpers reject unknown commands with exit 1 and no diagnostic.
        const failure = error as { code?: unknown; stderr?: string };
        if (failure.code !== 1 || failure.stderr?.trim() !== '') throw error;
        await Promise.all(paths.map(([operation, path]) => verifyProtected(path, config.helper, operation)));
      }
    } else {
      await Promise.all(paths.map(([operation, path]) => verifyProtected(path, config.helper, operation)));
    }
    if (reuseVerified && !keyPath) {
      const [verifiedRoot, verifiedLock] = await Promise.all([lstat(config.root), lstat(config.path)]);
      recordVerified(config, config.root, verifiedRoot);
      recordVerified(config, config.path, verifiedLock);
    }
  }
  return lockSchema.parse(JSON.parse(await readFile(config.path, 'utf8')));
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

// Windows reuses process ids after a reboot, so a lock written before boot can point at an unrelated process.
async function writtenBeforeBoot(path: string): Promise<boolean> {
  const { mtimeMs } = await lstat(path);
  return mtimeMs < Date.now() - uptime() * 1000;
}

function missingFile(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') throw error;
}

// Windows refuses to open a file that another process is deleting; it is gone a moment later.
function deletePending(error: NodeJS.ErrnoException): boolean {
  return process.platform === 'win32' && (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY');
}

/** @internal */
export async function withLockOperation<T>(path: string, operation: () => Promise<T>): Promise<T> {
  const deadline = Date.now() + 2 * TIMEOUT_MS;
  const isOrphan = async () => {
    const stat = await lstat(path).catch(missingFile);
    if (!stat) return false;
    const contents = await readFile(path, 'utf8').catch(error => deletePending(error) ? undefined : missingFile(error));
    if (contents === undefined) return false;
    const pid = Number(contents);
    const orphan = stat.mtimeMs < Date.now() - uptime() * 1000 ||
      (Number.isSafeInteger(pid) && pid > 0 ? !isPidAlive(pid) : Date.now() - stat.mtimeMs > TIMEOUT_MS);
    if (!orphan) return false;
    const current = await lstat(path).catch(missingFile);
    return current?.ino === stat.ino && current.mtimeMs === stat.mtimeMs;
  };
  while (true) {
    const file = await open(path, 'wx', 0o600).catch(error => {
      if (error.code !== 'EEXIST' && !deletePending(error)) throw error;
      return undefined;
    });
    if (file) {
      try {
        try { await file.writeFile(String(process.pid)); }
        finally { await file.close(); }
        return await operation();
      } finally { await unlink(path); }
    }
    if (await isOrphan()) {
      // Recheck under a separate mutex so concurrent reapers cannot unlink a new owner's file.
      await withLockOperation(`${path}.recovery`, async () => {
        if (await isOrphan()) await unlink(path);
      });
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for lock operation: ${path}`);
    await delay(15);
  }
}

async function writeProtected(path: string, contents: string | (() => string), config: Settings, beforeRename?: () => void) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await verifyProtected(temporary, config.helper, 'file');
      await file.writeFile(typeof contents === 'string' ? contents : contents());
      await file.sync();
    } finally { await file.close(); }
    beforeRename?.();
    await rename(temporary, path);
    if (path === config.path) recordVerified(config, path, await lstat(path));
  } finally { await rm(temporary, { force: true }); }
}

const keyFiles = ['bridge.interactive.key', 'bridge.extension.key', 'bridge.viewer.key'] as const;
type Keys = Record<(typeof keyFiles)[number], string>;

export function isEndpointAlive(target: BridgeLock['endpoint']): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(alive);
    };
    const socket = target.kind === 'tcp'
      ? connect({ host: LOCAL, port: target.port })
      : connect(target.kind === 'pipe' ? `\\\\.\\pipe\\${target.name}` : target.path);
    const timer = setTimeout(() => finish(true), 500).unref();
    socket.once('connect', () => finish(true));
    socket.once('error', (error: NodeJS.ErrnoException) => {
      const dead = target.kind === 'pipe'
        ? error.code === 'ENOENT'
        : target.kind === 'unix'
          ? error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
          : error.code === 'ECONNREFUSED';
      finish(!dead);
    });
  });
}

async function publishLock(config: Settings, lock: BridgeLock, keys: Keys, lifetime: number, bindEndpoint: () => Promise<void>) {
  await withLockOperation(`${config.path}.op`, async () => {
    const previous = await lstat(config.path).catch(missingFile);
    if (previous) {
      // An empty or cut lock says nothing about its owner. Binding the endpoint below still fails while one is alive.
      const existing = await readLock(config).catch(error => { if (error instanceof SyntaxError) return undefined; throw error; });
      if (existing && existing.expiry > Date.now() && isPidAlive(existing.pid) &&
          !await writtenBeforeBoot(config.path) && await isEndpointAlive(existing.endpoint)) {
        throw Object.assign(new Error('Bridge lock already exists'), { code: 'EEXIST' });
      }
    }
    await bindEndpoint();
    if (previous) await unlink(config.path);
    try {
      for (const name of keyFiles) await writeProtected(join(config.root, name), keys[name], config);
      await writeProtected(config.path, () => {
        lock.expiry = Date.now() + lifetime;
        return JSON.stringify(lock);
      }, config);
    } catch (error) {
      for (const name of keyFiles) await rm(join(config.root, name), { force: true });
      throw error;
    }
  });
}

function randomToken() { return randomBytes(32).toString('hex'); }

function equal(left: string, right: string) {
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

const helloSchema = z.strictObject({
  kind: z.literal('hello'), instanceId: z.uuid(), challenge: token,
  host: z.string(), origin: z.string(), expiry: lockSchema.shape.expiry, ...identitySchema.shape,
});
const proofSchema = z.strictObject({ kind: z.literal('proof'), challenge: token, proof: token });
const finishSchema = z.strictObject({ kind: z.literal('finish'), proof: token });

function address(lock: BridgeLock) {
  if (lock.endpoint.kind === 'unix') return { host: lock.endpoint.path, origin: 'unix://' + lock.endpoint.path };
  const host = lock.endpoint.kind === 'tcp' ? `${LOCAL}:${lock.endpoint.port}` : lock.endpoint.name;
  return { host, origin: lock.endpoint.kind === 'tcp' ? `http://${host}` : `pipe://${host}` };
}

function keyFile({ role, maxMode }: Identity) {
  if ((role === 'extension' || role === 'viewer') && maxMode !== 'interactive') throw new Error('Unsupported bridge identity');
  if (role === 'extension') return 'bridge.extension.key';
  if (role === 'viewer') return 'bridge.viewer.key';
  return maxMode === 'interactive' ? 'bridge.interactive.key' : undefined;
}

function proof(lock: BridgeLock, hello: z.infer<typeof helloSchema>, key: string, step: string, serverChallenge: string) {
  const { host, origin } = address(lock);
  return createHmac('sha256', Buffer.from(key, 'hex')).update(JSON.stringify([
    'browsen-bridge-v2', step, hello.role, hello.maxMode, lock.pid, lock.namespace, lock.instanceId, hello.expiry,
    host, origin, hello.challenge, serverChallenge,
  ])).digest('hex');
}

type Authentication =
  | { kind: 'server'; keys: Keys; recentExpiries: ReadonlyMap<number, number>; publication: { pendingExpiry?: number } }
  | { kind: 'client'; identity: Identity; key: string };

async function authenticate(connection: Connection, lock: BridgeLock, auth: Authentication, signal?: AbortSignal): Promise<BridgePeer> {
  // Destroying the channel bounds both reads and writes during the handshake.
  const timeout = setTimeout(() => connection.close(), TIMEOUT_MS);
  signal?.addEventListener('abort', connection.close, { once: true });
  let authenticated = false;
  const messages = readFrames(connection.input, () => authenticated ? BROWSER_TO_HOST_LIMIT : 4096);
  const next = async () => {
    const item = await messages.next();
    if (item.done) throw new Error('Bridge disconnected during authentication');
    return item.value;
  };
  const send = async (message: unknown) => writeFrame(connection.output, message, BROWSER_TO_HOST_LIMIT);
  const { host, origin } = address(lock);
  try {
    signal?.throwIfAborted();
    let identity: Identity;
    if (auth.kind === 'server') {
      const hello = helloSchema.parse(await next());
      if (hello.instanceId !== lock.instanceId || hello.host !== host || hello.origin !== origin) {
        throw new Error('Bridge identity mismatch');
      }
      const now = Date.now();
      const pendingExpiry = auth.publication.pendingExpiry ?? 0;
      const currentIsLive = now < lock.expiry;
      const published = currentIsLive && (hello.expiry === lock.expiry ||
        (auth.recentExpiries.get(hello.expiry) ?? 0) > now);
      if (!published && !(hello.expiry === pendingExpiry && pendingExpiry > now)) {
        throw new Error('Bridge lock expired');
      }
      const name = keyFile(hello);
      const key = name ? auth.keys[name] : lock.nonce;
      identity = { role: hello.role, maxMode: hello.maxMode };
      const challenge = randomToken();
      await send({ kind: 'proof', challenge, proof: proof(lock, hello, key, 'server', challenge) });
      const finish = finishSchema.parse(await next());
      if (!equal(finish.proof, proof(lock, hello, key, 'client', challenge))) {
        throw new Error('Bridge authentication failed');
      }
      await send({ kind: 'finish', proof: proof(lock, hello, key, 'accepted', challenge) });
    } else {
      identity = auth.identity;
      const hello = { kind: 'hello' as const, instanceId: lock.instanceId, challenge: randomToken(),
        expiry: lock.expiry, host, origin, ...identity };
      await send(hello);
      const reply = proofSchema.parse(await next());
      if (!equal(reply.proof, proof(lock, hello, auth.key, 'server', reply.challenge))) {
        throw new Error('Bridge authentication failed');
      }
      await send({ kind: 'finish', proof: proof(lock, hello, auth.key, 'client', reply.challenge) });
      const finish = finishSchema.parse(await next());
      if (!equal(finish.proof, proof(lock, hello, auth.key, 'accepted', reply.challenge))) {
        throw new Error('Bridge authentication failed');
      }
    }
    authenticated = true;
    return { ...identity, messages, send, close: connection.close };
  } catch {
    connection.close();
    throw new Error('Bridge authentication failed');
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', connection.close);
  }
}

async function pipeName(helper: string, namespace: string, verifiedSid?: string) {
  const sid = verifiedSid ?? await runHelper(helper, 'sid');
  if (!/^S-1-(?:\d+-)+\d+$/.test(sid)) throw new Error('Invalid Windows user SID');
  const userHash = createHash('sha256').update(sid).digest('hex').slice(0, 24);
  return `browsen-${userHash}-${namespace}`;
}

function socketConnection(socket: Socket): Connection {
  socket.setNoDelay(true);
  socket.on('error', () => socket.destroy());
  return { input: socket, output: socket, close: () => socket.destroy() };
}

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: LOCAL, port: 0, exclusive: true }, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const bound = server.address();
  if (typeof bound !== 'object' || bound === null || bound.address !== LOCAL) throw new Error('Invalid loopback binding');
  return bound.port;
}

async function verifyProxy(socket: Socket, secret: Buffer) {
  // Read exactly the private proxy preface, leaving the application frames in the stream.
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => socket.destroy(), TIMEOUT_MS);
    const cleanup = () => {
      clearTimeout(timeout);
      socket.off('readable', read);
      socket.off('close', close);
    };
    const close = () => { cleanup(); reject(new Error('Pipe proxy disconnected')); };
    const read = () => {
      const received: Buffer | null = socket.read(secret.length);
      if (!received) return;
      cleanup();
      if (received.length === secret.length && timingSafeEqual(secret, received)) resolve();
      else reject(new Error('Invalid pipe proxy'));
    };
    socket.on('readable', read);
    socket.once('close', close);
  });
}

async function startPipeHelper(helper: string, name: string, port: number, secret: Buffer) {
  const child = spawnHelper(helper, ['listen', name, String(port)], {
    ...process.env, BROWSEN_PIPE_PROXY_KEY: secret.toString('base64'),
  });
  const timeout = setTimeout(() => child.kill(), TIMEOUT_MS);
  try {
    let buffered = '';
    for await (const chunk of child.stdout.iterator({ destroyOnReturn: false })) {
      buffered += chunk.toString();
      if (buffered === 'ready\r\n' || buffered === 'ready\n') return child;
      if (buffered.length > 7) break;
    }
    throw new Error('Windows named pipe could not be created');
  } catch (error) {
    child.kill();
    throw error;
  } finally { clearTimeout(timeout); }
}

async function stopPipeHelper(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const timeout = setTimeout(() => child.kill(), 500).unref();
  child.stdin.end();
  try { await exited; }
  finally { clearTimeout(timeout); }
}

export async function startBridge(
  onPeer: (peer: BridgePeer) => void | Promise<void>,
  options: TransportOptions = {},
): Promise<{ lock: BridgeLock; close(): Promise<void> }> {
  const config = await settings(options);
  const mode = options.transport ?? nativeTransport();
  const lifetime = options.lockLifetimeMs ?? LOCK_LIFETIME_MS;
  const renewInterval = options.renewIntervalMs ?? Math.floor(lifetime / 2);
  if (!Number.isSafeInteger(lifetime) || lifetime <= 0) throw new RangeError('Invalid bridge lock lifetime');
  if (mode === 'pipe' && process.platform !== 'win32') throw new Error('Named pipes require Windows');
  if (mode === 'unix' && process.platform === 'win32') throw new Error('Unix sockets require POSIX');
  const path = mode === 'unix' ? socketPath(config.root) : undefined;
  await verifyProtected(config.root, config.helper, 'create');
  recordVerified(config, config.root, await lstat(config.root));
  if (path && !config.helper) config.helper = await peerHelper(config.root);
  const sockets = new Set<Socket>();
  const secret = mode === 'pipe' ? randomBytes(32) : undefined;
  const keys = { 'bridge.interactive.key': randomToken(), 'bridge.extension.key': randomToken(), 'bridge.viewer.key': randomToken() };
  const recentExpiries = new Map<number, number>();
  const publication: { pendingExpiry?: number } = {};
  let lock: BridgeLock | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  const server = createServer(socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    const connection = socketConnection(socket);
    void (async () => {
      if (!lock || closing) throw new Error('Invalid bridge client');
      if (mode === 'unix') await verifyPeer(socket, config.helper);
      else if (socket.remoteAddress !== LOCAL) throw new Error('Invalid bridge client');
      if (secret) await verifyProxy(socket, secret);
      await onPeer(await authenticate(connection, lock, { kind: 'server', keys, recentExpiries, publication }));
    })().catch(() => connection.close());
  });
  let closing: Promise<void> | undefined;
  let published = false;
  let timer: NodeJS.Timeout | undefined;
  let renewing = false;
  let renewalFailures = 0;
  function close() {
    return closing ??= (async () => {
      clearInterval(timer);
      const pipeStopped = child && stopPipeHelper(child);
      for (const socket of sockets) socket.destroy();
      await Promise.all([pipeStopped, new Promise<void>(resolve => server.close(() => resolve()))]);
      if (published) {
        await withLockOperation(`${config.path}.op`, async () => {
          if (!await lstat(config.path).catch(missingFile) ||
              (await readLock(config, undefined, true)).instanceId !== lock?.instanceId) return;
          await unlink(config.path);
          for (const name of keyFiles) await rm(join(config.root, name), { force: true });
        });
      }
    })();
  }
  async function renew(current: BridgeLock) {
    if (renewing || closing) return;
    renewing = true;
    try {
      const owned = await withLockOperation(`${config.path}.op`, async () => {
        if (closing) return true;
        if (!await lstat(config.path).catch(missingFile) ||
            (await readLock(config, undefined, true)).instanceId !== current.instanceId) return false;
        const renewed = { ...current };
        try {
          await writeProtected(config.path, () => {
            renewed.expiry = Date.now() + lifetime;
            return JSON.stringify(renewed);
          }, config, () => { publication.pendingExpiry = renewed.expiry; });
          const now = Date.now();
          for (const [oldExpiry, until] of recentExpiries) {
            if (until <= now) recentExpiries.delete(oldExpiry);
          }
          recentExpiries.set(current.expiry, now + TIMEOUT_MS);
          current.expiry = renewed.expiry;
        } finally { delete publication.pendingExpiry; }
        return true;
      });
      if (!owned) await close();
      renewalFailures = 0;
    } catch {
      if (++renewalFailures >= 3 || Date.now() >= current.expiry) await close().catch(() => {});
    } finally { renewing = false; }
  }
  try {
    let selected: BridgeLock['endpoint'];
    let bindEndpoint = async () => {};
    if (path) {
      selected = { kind: 'unix', path };
      bindEndpoint = () => listenUnix(server, path);
    } else if (secret) {
      const port = await listen(server);
      const name = await pipeName(config.helper, config.namespace);
      selected = { kind: 'pipe', name };
      bindEndpoint = async () => { child = await startPipeHelper(config.helper, name, port, secret); };
    } else {
      selected = { kind: 'tcp', port: await listen(server) };
    }
    const current: BridgeLock = { pid: process.pid, instanceId: randomUUID(), nonce: randomToken(),
      expiry: Date.now() + lifetime, namespace: config.namespace, endpoint: selected };
    lock = current;
    await publishLock(config, current, keys, lifetime, bindEndpoint);
    published = true;
    child?.once('exit', () => { void close().catch(() => {}); });
    if (child && (child.exitCode !== null || child.signalCode !== null)) throw new Error('Windows named pipe stopped');
    if (renewInterval > 0 && renewInterval < lifetime) {
      timer = setInterval(() => { void renew(current); }, renewInterval).unref();
    }
    return { lock: structuredClone(lock), close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function connectBridge(options: TransportOptions = {}, signal?: AbortSignal): Promise<BridgePeer> {
  signal?.throwIfAborted();
  const config = await settings(options);
  const identity = identitySchema.parse({ role: options.role ?? 'cli', maxMode: options.mode ?? 'strict_read' });
  const name = keyFile(identity);
  const keyPath = name ? join(config.root, name) : undefined;
  const lock = await readLock(config, keyPath);
  const required = options.transport ?? (process.platform === 'win32' ? undefined : 'unix');
  if (lock.namespace !== config.namespace || Date.now() >= lock.expiry ||
      (required && required !== lock.endpoint.kind)) {
    throw new Error('Bridge lock identity mismatch or expired');
  }
  let key = lock.nonce;
  if (keyPath) {
    if ((await lstat(keyPath)).size !== 64) throw new Error('Invalid bridge key size');
    key = token.parse(await readFile(keyPath, 'utf8'));
  }
  const auth = { kind: 'client', identity, key } as const;
  signal?.throwIfAborted();
  if (lock.endpoint.kind === 'unix') {
    if (process.platform === 'win32') throw new Error('Unix sockets require POSIX');
    const socket = await connectUnix(config.root, lock.endpoint.path, signal);
    try {
      await verifyPeer(socket, config.helper || await peerHelper(config.root), lock.pid);
      return await authenticate(socketConnection(socket), lock, auth, signal);
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }
  if (lock.endpoint.kind === 'tcp') {
    return authenticate(socketConnection(connect({ host: LOCAL, port: lock.endpoint.port })), lock, auth, signal);
  }
  if (process.platform !== 'win32' || lock.endpoint.name !== await pipeName(config.helper, config.namespace, config.sid)) {
    throw new Error('Unexpected Windows named pipe identity');
  }
  signal?.throwIfAborted();
  // The helper waits three seconds for a pipe that is gone: a dead owner means it will not come back.
  if (!isPidAlive(lock.pid)) throw new Error('Bridge process ended');
  const child = spawnHelper(config.helper, ['connect', lock.endpoint.name]);
  return authenticate({ input: child.stdout, output: child.stdin, close: () => {
    child.stdout.destroy();
    child.stdin.destroy();
    child.kill();
  } }, lock, auth, signal);
}
