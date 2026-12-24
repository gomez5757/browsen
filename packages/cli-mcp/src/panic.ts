import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ownershipHandshake } from './agent-space.js';
import { withBridge } from './bridge.js';

const ack = z.object({
  type: z.literal('cli:result'), requestId: z.uuid(), ok: z.literal(true),
  result: z.object({ stopped: z.boolean(), panicLatched: z.boolean(), isolatedClosed: z.boolean(), epoch: z.int() }),
});

export async function main(args: string[], connect = withBridge): Promise<void> {
  const flags = args.filter(arg => arg !== '--json');
  if (flags.length > 1 || flags.some(arg => !['--status', '--clear', '--reset'].includes(arg))) {
    throw new Error('Uso: browsen panic [--status | --reset | --clear] [--json]');
  }
  const operation = flags[0] === '--status' ? 'status' : flags.length ? 'reset' : 'stop';
  const requestId = randomUUID();
  const result = await connect(async peer => {
    const timer = setTimeout(() => peer.close(), 10_000);
    try {
      await peer.send(ownershipHandshake);
      z.object({ ok: z.literal(true), version: z.literal(3) }).parse((await peer.messages.next()).value);
      await peer.send({ type: 'cli:panic', operation, requestId });
      const response = ack.parse((await peer.messages.next()).value);
      if (response.requestId !== requestId || (operation === 'stop' && !response.result.stopped) ||
          (operation === 'reset' && response.result.panicLatched)) throw new Error('Missing confirmation');
      return response.result;
    } finally {
      clearTimeout(timer);
    }
  }, false, operation === 'reset' ? 'interactive' : 'strict_read').catch(() => {
    throw new Error(operation === 'reset' ? 'No se pudo reanudar. Comprueba la parada en cada extensión.'
      : 'El puente no ha confirmado el estado. Comprueba la extensión de Browsen.');
  });
  console.log(args.includes('--json') ? JSON.stringify(result) :
    result.panicLatched ? 'Parada de emergencia activa.' : 'Parada de emergencia desactivada.');
}
