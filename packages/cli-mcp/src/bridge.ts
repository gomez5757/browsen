import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { lstat, readFile } from 'node:fs/promises';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HandshakeResponseSchema, MIN_PROTOCOL_VERSION } from '@browsen/core-protocol/handshake';
import { ownershipHandshake } from './agent-space.js';
import type { AuthorityMode } from '@browsen/core-protocol';
import type { ToolName } from './tools.js';
import { bridgeRoot, registerBridgeClose } from './bridge-lifecycle.js';

export const browsers = ['chrome', 'brave', 'edge', 'firefox'] as const;
export type Browser = typeof browsers[number];

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
async function challengeAt(file: string) {
  try {
    const raw = await readFile(file, 'utf8');
    if (!/^[a-f0-9]{32}$/.test(raw)) throw new Error('Invalid pairing challenge.');
    return raw;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

// Local user confirmation only. Native transport still authenticates independently.
export async function pairProfile(root: string, browser: Browser, folder: string, extensionId: string,
  dryRun: boolean, code?: string) {
  const key = digest(JSON.stringify([browser, folder, extensionId]));
  const pending = join(root, key + '.pending');
  const paired = join(root, key + '.paired');
  if (await challengeAt(paired)) {
    if (code !== undefined) throw new Error('Ese código ya se usó. Repite browsen setup sin --resume --code.');
    return { status: 'unchanged' } as const;
  }
  let challenge = await challengeAt(pending);
  if (code !== undefined) {
    if (!challenge || digest(challenge + ':' + extensionId).slice(0, 16) !== code) {
      throw new Error('El código no corresponde a este perfil. Copia el que muestra el menú de Browsen de ese navegador.');
    }
    // Only one concurrent consumer can move the pending file.
    if (!dryRun) await rename(pending, paired);
    return { status: dryRun ? 'preview' : 'changed' } as const;
  }
  if (!challenge && !dryRun) {
    await mkdir(root, { recursive: true, mode: 0o700 });
    challenge = randomBytes(16).toString('hex');
    await writeFile(pending, challenge, { flag: 'wx', mode: 0o600 });
  }
  return { status: 'confirm', challenge } as const;
}
type ExtensionIds = Record<Browser, string>;
interface NativePeer {
  messages: AsyncGenerator<unknown>;
  send(message: unknown): Promise<void>;
  close(): void;
}
interface NativeHost {
  withLockOperation?<T>(path: string, operation: () => Promise<T>): Promise<T>;
  manifestLocation?(browser: Browser): string;
  detectConfinement?(browser: Browser): string | undefined;
  isEndpointAlive?(endpoint: unknown): Promise<boolean>;
  connectBridge(options?: { role?: 'cli' | 'extension'; mode?: BridgeMode }): Promise<NativePeer>;
  diagnoseInstallation(ids: ExtensionIds): Promise<Array<{
    browser: Browser;
    binaryExists: boolean;
    manifestExists: boolean;
    registryKeyMatches: boolean;
    allowedIdsValid: boolean;
  }>>;
}

function parseActiveRelease(raw: unknown): { release: string } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Invalid active release.');
  const release = (raw as Record<string, unknown>).release;
  if (typeof release !== 'string' || !/^release-[a-z0-9]+$/i.test(release)) throw new Error('Invalid active release.');
  return { release };
}
type Installation = { host: NativeHost; releaseDir: string };
let cachedInstallation: Promise<Installation> | undefined;

async function loadInstalledHost(): Promise<Installation> {
  const root = join(bridgeRoot(), 'native-host');
  const active = parseActiveRelease(JSON.parse(await readFile(join(root, 'active.json'), 'utf8')));
  const releaseDir = join(root, active.release);
  // The native installer supplies this runtime and the authenticated transport.
  const host: NativeHost = await import(pathToFileURL(join(releaseDir, 'dist', 'index.js')).href);
  return { host, releaseDir };
}

export function installedHost(): Promise<Installation> {
  if (cachedInstallation) return cachedInstallation;
  const loading = loadInstalledHost().catch(error => {
    if (cachedInstallation === loading) cachedInstallation = undefined;
    throw error;
  });
  cachedInstallation = loading;
  return loading;
}

export async function exchange(peer: NativePeer, message: unknown, timeoutMs = 5000): Promise<unknown> {
  const deadline = setTimeout(() => peer.close(), timeoutMs);
  try {
    await peer.send(message);
    const result = await peer.messages.next();
    if (result.done) throw new Error('The bridge disconnected without replying.');
    return result.value;
  } finally {
    clearTimeout(deadline);
  }
}

export async function handshake(peer: NativePeer) {
  // Status and emergency stop remain available on older daemons. Browser
  // commands check the negotiated guarantee on this exact pool before sending.
  const { maxVersion, capabilities } = ownershipHandshake;
  const raw = await exchange(peer, {
    minVersion: MIN_PROTOCOL_VERSION, maxVersion, capabilities,
  });
  const parsed = HandshakeResponseSchema.safeParse(raw);
  if (!parsed.success) throw new Error('The bridge did not return a valid version handshake.');
  const reply = parsed.data;
  if (!reply.ok) throw new Error(`Handshake rejected (${reply.code}).`);
  if (reply.version < MIN_PROTOCOL_VERSION || reply.version > maxVersion ||
      reply.capabilities.features.some(feature => !capabilities.features.includes(feature)) || reply.capabilities.security.length !== 0) {
    throw new Error('The bridge negotiated an unsupported version or capability set.');
  }
  return reply;
}

function parseLockMeta(raw: unknown): { pid: number; expiry: number; endpoint: unknown } | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.pid !== 'number' || !Number.isInteger(obj.pid) || obj.pid <= 0) return null;
  if (typeof obj.expiry !== 'number' || !Number.isFinite(obj.expiry)) return null;
  return { pid: obj.pid, expiry: obj.expiry, endpoint: obj.endpoint };
}

function isPidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

type BridgeMode = 'strict_read' | 'interactive';

type StartupHost = Pick<NativeHost, 'withLockOperation' | 'connectBridge' | 'isEndpointAlive'>;

export async function ensureDaemonStarted(host: StartupHost, mode: BridgeMode): Promise<NativePeer | undefined> {
  if (process.env.BROWSEN_NO_AUTOSTART === '1' || !host.withLockOperation) return;
  const root = bridgeRoot();
  return host.withLockOperation(join(root, 'daemon-start.lock'), () => startLocked(host, mode, join(root, 'bridge.lock')));
}

async function startLocked(host: StartupHost, mode: BridgeMode, lockPath: string): Promise<NativePeer | undefined> {
  try {
    await lstat(lockPath);
    const meta = parseLockMeta(JSON.parse(await readFile(lockPath, 'utf8')));
    // A lock older than the last boot is stale even if Windows gave its pid to another process.
    const bootedAfter = (await lstat(lockPath)).mtimeMs < Date.now() - uptime() * 1000;
    if (!meta || (meta.expiry > Date.now() && isPidAlive(meta.pid) && !bootedAfter)) {
      // A published endpoint can fail authentication. Leave its lock and process alone,
      // unless the endpoint itself is gone (e.g. Windows reused the dead daemon's pid).
      try {
        return await host.connectBridge({ role: 'cli', mode });
      } catch {
        // Authentication hides the socket error, so probe the endpoint itself.
        if (!meta || !host.isEndpointAlive || await host.isEndpointAlive(meta.endpoint)) return undefined;
      }
    }
  } catch (error) {
    // An empty or cut lock is damage from a power cut. The daemon replaces it, unless another one still holds the endpoint.
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  const child = spawn(process.execPath, [fileURLToPath(new URL('./bin.js', import.meta.url)), 'daemon'], {
    detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
  const deadline = AbortSignal.timeout(8000);
  try {
    while (!deadline.aborted) {
      const attempt = host.connectBridge({ role: 'cli', mode }).then(peer => {
        if (deadline.aborted) {
          peer.close();
          return undefined;
        }
        return peer;
      }, () => undefined);
      const peer = await new Promise<NativePeer | undefined>(resolve => {
        const expired = () => resolve(undefined);
        deadline.addEventListener('abort', expired, { once: true });
        void attempt.then(value => {
          deadline.removeEventListener('abort', expired);
          resolve(value);
        });
      });
      if (peer) return peer;
      await delay(100, undefined, { signal: deadline });
    }
  } catch {
    return;
  }
}

async function connectBridge(autostart: boolean, mode: BridgeMode): Promise<NativePeer> {
  const loading = autostart ? installedHost() : loadInstalledHost();
  try {
    const { host } = await loading;
    try {
      return await host.connectBridge({ role: 'cli', mode });
    } catch {
      if (cachedInstallation === loading) cachedInstallation = undefined;
      const peer = autostart ? await ensureDaemonStarted(host, mode) : undefined;
      if (peer) return peer;
    }
  } catch {
    // Missing or unusable native installation.
  }
  throw new Error('Browsen no está en marcha o no se ha podido conectar. Mira qué falla con: browsen doctor. (No authenticated local bridge)');
}

export async function withBridge<T>(
  operation: (peer: NativePeer) => Promise<T>,
  autostart = false,
  mode: BridgeMode = 'strict_read',
): Promise<T> {
  const peer = await connectBridge(autostart, mode);
  try {
    return await operation(peer);
  } finally {
    peer.close();
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function isJsonValue(value: unknown): boolean {
  if (value === null) return true;
  const t = typeof value;
  if (t === 'string' || t === 'boolean') return true;
  if (t === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (t === 'object') return Object.values(value as Record<string, unknown>).every(isJsonValue);
  return false;
}
type BridgeResponse =
  | { type: 'cli:result'; requestId: string; ok: true; result: unknown }
  | { type: 'cli:result'; requestId: string; ok: false; error?: string };
function parseBridgeResponse(raw: unknown): BridgeResponse | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (obj.type !== 'cli:result' || typeof obj.requestId !== 'string' || !UUID_RE.test(obj.requestId)) return null;
  if (obj.ok === true) {
    if (keys.length !== 4 || !('result' in obj) || !isJsonValue(obj.result)) return null;
    return { type: 'cli:result', requestId: obj.requestId, ok: true, result: obj.result };
  }
  if (obj.ok === false) {
    if (keys.some(k => k !== 'type' && k !== 'requestId' && k !== 'ok' && k !== 'error')) return null;
    if (obj.error !== undefined && typeof obj.error !== 'string') return null;
    return { type: 'cli:result', requestId: obj.requestId, ok: false, ...(obj.error !== undefined ? { error: obj.error } : {}) };
  }
  return null;
}
type Command =
  | { type: 'cli:tool'; name: ToolName; arguments: unknown; mode: AuthorityMode; browser?: string }
  | { type: 'cli:exec'; action: string; args: unknown; mode: AuthorityMode; browser?: string }
  | { type: 'cli:status' }
  | { type: 'cli:panic' }
  // Only `browsen bitwarden` sends this; the MCP server never builds it.
  | { type: 'cli:bitwarden'; session: string | null; mode: 'interactive' };

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  cleanup(): void;
}

interface BridgePool {
  negotiated?: Awaited<ReturnType<typeof handshake>>;
  mode: BridgeMode;
  ready: Promise<NativePeer>;
  rejectReady(error: Error): void;
  peer?: NativePeer;
  closed?: Error;
  pending: Map<string, PendingRequest>;
  idleTimer: NodeJS.Timeout | undefined;
}

const activePools = new Map<BridgeMode, BridgePool>();
const panicPools = new Set<BridgePool>();

function closePool(pool: BridgePool, error: Error): void {
  if (pool.closed) return;
  pool.closed = error;
  if (activePools.get(pool.mode) === pool) activePools.delete(pool.mode);
  panicPools.delete(pool);
  clearTimeout(pool.idleTimer);
  pool.idleTimer = undefined;
  pool.rejectReady(error);
  for (const request of pool.pending.values()) {
    clearTimeout(request.timer);
    request.cleanup();
    request.reject(error);
  }
  pool.pending.clear();
  pool.peer?.close();
}

export function closeBridge(): void {
  for (const pool of [...activePools.values(), ...panicPools]) {
    closePool(pool, new Error('The bridge connection was closed.'));
  }
}

registerBridgeClose(closeBridge);

function expireWhenIdle(pool: BridgePool): void {
  const configured = Number(process.env.BROWSEN_BRIDGE_IDLE_MS || 2000);
  const idleMs = Number.isFinite(configured) ? Math.min(60_000, Math.max(50, configured)) : 2000;
  pool.idleTimer = setTimeout(() => closePool(pool, new Error('The bridge connection expired while idle.')), idleMs);
  pool.idleTimer.unref?.();
}

function takeRequest(pool: BridgePool, requestId: string): PendingRequest | undefined {
  const request = pool.pending.get(requestId);
  if (!request) return;
  pool.pending.delete(requestId);
  clearTimeout(request.timer);
  request.cleanup();
  if (pool.pending.size === 0) expireWhenIdle(pool);
  return request;
}

async function readReplies(pool: BridgePool, peer: NativePeer): Promise<void> {
  try {
    for await (const message of peer.messages) {
      if (typeof message === 'object' && message !== null && 'requestId' in message &&
          typeof message.requestId === 'string') {
        takeRequest(pool, message.requestId)?.resolve(message);
      }
    }
  } catch (cause) {
    closePool(pool, new Error('The bridge connection failed while reading replies.', { cause }));
    return;
  }
  closePool(pool, new Error('The bridge disconnected without replying.'));
}

function bridgePool(mode: BridgeMode, panic: boolean): BridgePool {
  const active = activePools.get(mode);
  if (!panic && active) return active;
  let resolveReady!: (peer: NativePeer) => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<NativePeer>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const pool: BridgePool = { mode, ready, rejectReady, pending: new Map(), idleTimer: undefined };
  // Panic uses a fresh connection and must never start a daemon.
  if (panic) panicPools.add(pool);
  else activePools.set(mode, pool);
  void (async () => {
    try {
      const peer = await connectBridge(!panic, mode);
      if (pool.closed) {
        peer.close();
        return;
      }
      pool.peer = peer;
      pool.negotiated = await handshake(peer);
      if (pool.closed) return;
      expireWhenIdle(pool);
      resolveReady(peer);
      void readReplies(pool, peer);
    } catch (error) {
      closePool(pool, error instanceof Error ? error : new Error('The bridge handshake failed.'));
    }
  })();
  return pool;
}

async function readyPeer(pool: BridgePool, signal?: AbortSignal): Promise<NativePeer> {
  if (!signal) return pool.ready;
  let abort!: () => void;
  const promise = new Promise<NativePeer>((resolve, reject) => {
    abort = () => reject(new Error('CANCELLED'));
    signal.addEventListener('abort', abort, { once: true });
    void pool.ready.then(resolve, reject);
  });
  try {
    return await promise;
  } finally {
    signal.removeEventListener('abort', abort);
  }
}

async function requestPooled(pool: BridgePool, message: Command & { requestId: string }, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
  const peer = await readyPeer(pool, signal);
  if (signal?.aborted) throw new Error('CANCELLED');
  if (pool.closed) throw pool.closed;
  if (message.type === 'cli:exec' || message.type === 'cli:tool') {
    if (pool.negotiated?.version !== ownershipHandshake.minVersion) {
      throw new Error('VERSION_INCOMPATIBLE. Update the local bridge to protocol v3.');
    }
    if (!pool.negotiated.capabilities.features.includes('ownership-v1')) {
      throw new Error('CAPABILITY_INCOMPATIBLE. Update the local bridge to support ownership-v1.');
    }
  }
  clearTimeout(pool.idleTimer);
  pool.idleTimer = undefined;
  const { requestId } = message;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const pending = takeRequest(pool, requestId);
      if (!pending) return;
      pending.reject(new Error('The bridge timed out before confirming the command.'));
      // Nobody waits for the answer any more, so the browser must stop working on it too.
      void Promise.resolve().then(() => peer.send({ type: 'cli:cancel', requestId })).catch(() => {});
    }, timeoutMs);
    const abort = () => {
      const pending = takeRequest(pool, requestId);
      if (!pending) return;
      pending.reject(new Error('CANCELLED'));
      void Promise.resolve().then(() => peer.send({ type: 'cli:cancel', requestId })).catch(() => {});
    };
    const cleanup = () => signal?.removeEventListener('abort', abort);
    pool.pending.set(requestId, { resolve, reject, timer, cleanup });
    signal?.addEventListener('abort', abort, { once: true });
    void peer.send(message).catch(cause => {
      closePool(pool, new Error('The bridge connection failed while sending a command.', { cause }));
    });
  });
}

// The router must derive the live grant and sanitize outputs at the bridge.
// The requested mode only restricts what the caller is willing to run.
export async function requestBridge(command: Command, signal?: AbortSignal): Promise<unknown> {
  if (signal?.aborted) throw new Error('CANCELLED');
  const requestId = randomUUID();
  // BROWSEN_PROFILE picks the browser profile the user named in the extension popup (e.g. "Browser 2").
  const profile = command.type === 'cli:tool' || command.type === 'cli:exec' ? process.env.BROWSEN_PROFILE?.trim().slice(0, 40) : undefined;
  const message = { ...command, requestId, ...(profile && { profile }) };
  const login = command.type === 'cli:exec' && command.action === 'auth.silent_login';
  const recipe = command.type === 'cli:tool' && command.name === 'browsen_recipe_run' &&
    typeof command.arguments === 'object' && command.arguments !== null &&
    ('recipeId' in command.arguments || 'recipe' in command.arguments) &&
    !['items', 'record', 'action', 'update'].some(key => Object.hasOwn(command.arguments as object, key));
  // A single recipe can use three extension deadlines plus the backoff and final check.
  const longWait = command.type === 'cli:tool' && (command.name === 'browsen_collect' ||
    command.name === 'browsen_recipe_run' && command.arguments && typeof command.arguments === 'object' &&
    ('planId' in command.arguments || 'wait' in command.arguments && ('jobId' in command.arguments || 'items' in command.arguments)));
  const wait = longWait && command.arguments && typeof command.arguments === 'object' && 'wait' in command.arguments &&
    typeof command.arguments.wait === 'number' && Number.isFinite(command.arguments.wait) ? command.arguments.wait : 100;
  const timeoutMs = longWait ? Math.min(3600, Math.max(0, wait)) * 1000 + 30_000 : recipe ? 540_000 : login ? 95_000
    : command.type === 'cli:tool' || command.type === 'cli:exec' ? 125_000 : 5000;
  const mode = 'mode' in command && command.mode === 'interactive' ? 'interactive' : 'strict_read';
  const panic = command.type === 'cli:panic';
  const pool = bridgePool(mode, panic);
  const raw = await requestPooled(pool, message, timeoutMs, signal).finally(() => {
    if (panic) closePool(pool, new Error('The panic connection was closed.'));
  });
  const reply = parseBridgeResponse(raw);
  if (!reply || reply.requestId !== requestId) {
    throw new Error('The bridge did not confirm the command.');
  }
  if (!reply.ok) throw new Error(reply.error ?? 'The bridge did not confirm the command.');
  return reply.result;
}
