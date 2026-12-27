import { randomUUID } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import { join } from 'node:path';
import { exchange, handshake, withBridge } from './bridge.js';
import { registerBridgeClose } from './bridge-lifecycle.js';

export interface StatusResult {
  connectedExtensions: number;
  browsers?: string[];
  panicActive: boolean;
  pid: number;
}

function parseStatusReply(raw: unknown, expectedRequestId: string): StatusResult | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (Object.keys(obj).length !== 4 || obj.type !== 'cli:result' || obj.requestId !== expectedRequestId || obj.ok !== true) return null;
  if (typeof obj.result !== 'object' || obj.result === null || Array.isArray(obj.result)) return null;
  const res = obj.result as Record<string, unknown>;
  if (typeof res.connectedExtensions !== 'number' || !Number.isInteger(res.connectedExtensions) || res.connectedExtensions < 0) return null;
  if (res.browsers !== undefined && (!Array.isArray(res.browsers) || !res.browsers.every(item => typeof item === 'string'))) return null;
  if (typeof res.panicActive !== 'boolean') return null;
  if (typeof res.pid !== 'number' || !Number.isInteger(res.pid) || res.pid <= 0) return null;
  return {
    connectedExtensions: res.connectedExtensions,
    ...(res.browsers !== undefined ? { browsers: res.browsers } : {}),
    panicActive: res.panicActive,
    pid: res.pid,
  };
}

// A publisher already owns the operation lock. Let it publish before autostart
// can race it for the same pipe. The transport still authenticates the endpoint.
export async function awaitPublication(root: string): Promise<void> {
  const lock = join(root, 'bridge.lock');
  const publishing = () => !existsSync(lock) && existsSync(`${lock}.op`);
  if (!publishing()) return;
  await new Promise<void>((resolve, reject) => {
    const watcher = watch(root, () => { if (!publishing()) finish(); });
    const timer = setTimeout(finish, 8000).unref();
    const unregister = registerBridgeClose(() => finish(new Error('The bridge connection was closed.')));
    watcher.once('error', finish);
    function finish(error?: Error) {
      unregister();
      clearTimeout(timer);
      watcher.close();
      if (error) reject(error);
      else resolve();
    }
    if (!publishing()) finish();
  });
}

export async function readStatus(peer: Parameters<typeof handshake>[0]) {
  const unregister = registerBridgeClose(() => peer.close());
  try {
    await handshake(peer);
    const requestId = randomUUID();
    const reply = parseStatusReply(await exchange(peer, { type: 'cli:status', requestId }), requestId);
    if (!reply) throw new Error('The bridge did not confirm the command.');
    return reply;
  } finally {
    unregister();
  }
}

export async function main(args: string[]): Promise<void> {
  const json = args.length === 1 && args[0] === '--json';
  if (args.length && !json) throw new Error('Uso: browsen status [--json]');
  if (process.env.LOCALAPPDATA) await awaitPublication(join(process.env.LOCALAPPDATA, 'Browsen'));
  const status = await withBridge(readStatus, true);
  if (json) {
    console.log(JSON.stringify(status));
    return;
  }
  const { connectedExtensions, browsers = [], panicActive, pid } = status;
  const detail = browsers.length ? ` (${browsers.join(', ')})` : '';
  console.log(`Browsen en marcha (PID ${pid}). Extensiones conectadas: ${connectedExtensions}${detail}. Parada de emergencia: ${panicActive ? 'activa' : 'inactiva'}.`);
}
