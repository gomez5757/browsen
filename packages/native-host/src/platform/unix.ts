import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, lstat, readFile, rename, rm, unlink } from 'node:fs/promises';
import { connect } from 'node:net';
import type { Server, Socket } from 'node:net';
import { join, posix } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

export function socketPath(root: string) {
  if (!posix.isAbsolute(root) || root.includes('\0')) throw new Error('Invalid Unix root');
  const path = posix.join(root, 'bridge.sock');
  if (Buffer.byteLength(path) > 100) {
    throw Object.assign(new Error('SOCKET_PATH_TOO_LONG'), { code: 'SOCKET_PATH_TOO_LONG' });
  }
  return path;
}

export function checkEndpoint(root: string, path: string) {
  if (socketPath(root) !== path) throw new Error('Unexpected Unix endpoint');
}

export function checkCredentials(output: string, uid: number, expectedPid?: number) {
  const values = /^(\d+) (\d+) ([1-9]\d*)\n$/.exec(output);
  if (!values || values[0] !== output || !values.slice(1).every(v => Number.isSafeInteger(Number(v))) ||
      Number(values[1]) !== uid || (expectedPid !== undefined && Number(values[3]) !== expectedPid)) {
    throw new Error('Invalid Unix peer credentials');
  }
}

// Development checkouts can build the helper once inside the verified private root.
export async function peerHelper(root: string) {
  const source = fileURLToPath(new URL('../../posix/peer.c', import.meta.url));
  const hash = createHash('sha256').update(await readFile(source)).digest('hex');
  const path = join(root, 'peer-' + hash);
  const existing = await lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    if (!existing.isFile() || existing.uid !== process.geteuid?.() || (existing.mode & 0o7777) !== 0o700) {
      throw new Error('Unprotected Unix peer helper');
    }
    return path;
  }
  const temp = path + '.' + randomUUID();
  try {
    await promisify(execFile)('/usr/bin/cc', ['-O2', source, '-o', temp], { timeout: 15000 }).catch((error: NodeJS.ErrnoException) => {
      throw error.code === 'ENOENT' ? new Error('Browsen needs a C compiler to finish installing: run "sudo apt install gcc" on Debian or Ubuntu, or "xcode-select --install" on macOS, and start it again.') : error;
    });
    await chmod(temp, 0o700);
    await rename(temp, path);
    return path;
  } finally { await rm(temp, { force: true }); }
}

export async function verifyPeer(socket: Socket, helper: string, expectedPid?: number) {
  // Node does not expose peer credentials. Duplicate this socket into the child at spawn.
  const handle = (socket as Socket & { _handle?: { fd?: number; setBlocking?: (on: boolean) => void } })._handle, fd = handle?.fd;
  if (socket.destroyed || fd === undefined || !Number.isInteger(fd) || fd < 0 || !process.geteuid) {
    throw new Error('Unavailable Unix descriptor');
  }
  const child = spawn(helper, [], { stdio: ['ignore', 'pipe', 'ignore', fd], timeout: 5000 });
  let output = '';
  child.stdout!.setEncoding('ascii').on('data', chunk => {
    output += chunk;
    if (output.length > 64) child.kill();
  });
  const [code] = await once(child, 'close');
  // Lending the descriptor leaves this end blocking on macOS: a large write then froze the whole process.
  if (!socket.destroyed) handle?.setBlocking?.(false);
  if (code !== 0 || socket.destroyed) throw new Error('Unix peer verification failed');
  checkCredentials(output, process.geteuid(), expectedPid);
}

async function socketInfo(path: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isSocket() || Number(stat.uid) !== process.geteuid?.() || (stat.mode & 0o7777n) !== 0o600n) {
    throw new Error('Unprotected Unix socket');
  }
  return stat;
}

async function openSocket(path: string, signal?: AbortSignal) {
  const socket = connect({ path });
  socket.on('error', () => socket.destroy());
  try {
    const timeout = AbortSignal.timeout(5000);
    await once(socket, 'connect', { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

export async function connectUnix(root: string, path: string, signal?: AbortSignal) {
  checkEndpoint(root, path);
  await socketInfo(path);
  return openSocket(path, signal);
}

type SocketInfo = Pick<Awaited<ReturnType<typeof socketInfo>>, 'dev' | 'ino' | 'ctimeNs'>;

// Caller holds the publication mutex through probing, binding and publication.
export async function removeStale(path: string, inspect: (path: string) => Promise<SocketInfo> = socketInfo,
  probe: (path: string) => Promise<void> = async p => { (await openSocket(p)).destroy(); }, remove = unlink) {
  const old = await inspect(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!old) return;
  try {
    await probe(path);
    throw Object.assign(new Error('Unix socket already active'), { code: 'EADDRINUSE' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ECONNREFUSED') throw error;
  }
  const current = await inspect(path);
  if (old.dev !== current.dev || old.ino !== current.ino || old.ctimeNs !== current.ctimeNs) {
    throw new Error('Unix socket changed');
  }
  await remove(path);
}

export async function listenUnix(server: Server, path: string) {
  await removeStale(path);
  server.listen({ path, exclusive: true });
  await once(server, 'listening');
  await chmod(path, 0o600);
  await socketInfo(path);
}
