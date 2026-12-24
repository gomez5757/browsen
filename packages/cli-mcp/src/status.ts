import { randomUUID } from 'node:crypto';
import { existsSync, watch } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { exchange, handshake, withBridge } from './bridge.js';
import { registerBridgeClose } from './bridge-lifecycle.js';

const status = z.strictObject({
  type: z.literal('cli:result'), requestId: z.uuid(), ok: z.literal(true),
  result: z.object({
    connectedExtensions: z.int().nonnegative(),
    browsers: z.array(z.string()).optional(),
    panicActive: z.boolean(),
    pid: z.int().positive(),
  }),
});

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
    const reply = status.safeParse(await exchange(peer, { type: 'cli:status', requestId }));
    if (!reply.success || reply.data.requestId !== requestId) throw new Error('The bridge did not confirm the command.');
    return reply.data.result;
  } finally {
    unregister();
  }
}

export async function main(args: string[]): Promise<void> {
  if (args.length) throw new Error('Uso: browsen status');
  if (process.env.LOCALAPPDATA) await awaitPublication(join(process.env.LOCALAPPDATA, 'Browsen'));
  const { connectedExtensions, browsers = [], panicActive, pid } = await withBridge(readStatus, true);
  const detail = browsers.length ? ` (${browsers.join(', ')})` : '';
  console.log(`Puente autenticado (PID ${pid}). Extensiones conectadas: ${connectedExtensions}${detail}. Parada de emergencia: ${panicActive ? 'activa' : 'inactiva'}.`);
}
