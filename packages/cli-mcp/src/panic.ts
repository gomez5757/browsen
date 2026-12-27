import { randomUUID } from 'node:crypto';
import { ownershipHandshake } from './agent-space.js';
import { withBridge } from './bridge.js';

type PanicResult = { stopped: boolean; panicLatched: boolean; isolatedClosed: boolean; epoch: number };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function parsePanicAck(value: unknown, expectedRequestId: string): PanicResult {
  if (!isRecord(value) || value.type !== 'cli:result' || value.requestId !== expectedRequestId || value.ok !== true || !isRecord(value.result)) {
    throw new Error('Missing confirmation');
  }
  const { stopped, panicLatched, isolatedClosed, epoch } = value.result;
  if (typeof stopped !== 'boolean' || typeof panicLatched !== 'boolean' || typeof isolatedClosed !== 'boolean' || typeof epoch !== 'number' || !Number.isInteger(epoch)) {
    throw new Error('Missing confirmation');
  }
  return { stopped, panicLatched, isolatedClosed, epoch };
}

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
      const handshake = (await peer.messages.next()).value;
      if (!isRecord(handshake) || handshake.ok !== true || handshake.version !== 3) {
        throw new Error('Missing confirmation');
      }
      await peer.send({ type: 'cli:panic', operation, requestId });
      const panicResult = parsePanicAck((await peer.messages.next()).value, requestId);
      if ((operation === 'stop' && !panicResult.stopped) ||
          (operation === 'reset' && panicResult.panicLatched)) throw new Error('Missing confirmation');
      return panicResult;
    } finally {
      clearTimeout(timer);
    }
  }, false, operation === 'reset' ? 'interactive' : 'strict_read').catch((error: unknown) => {
    if (error instanceof Error && error.message.includes('No authenticated local bridge')) {
      throw new Error('Browsen no responde, seguramente porque no está en marcha. Si tienes el navegador abierto, usa «Parar ya» o «Reanudar» en el menú de la extensión. Mira qué falla con: browsen doctor');
    }
    throw new Error(operation === 'reset' ? 'Browsen sigue parado. Solo tú puedes reanudarlo: pulsa «Reanudar» en el menú de la extensión, en cada navegador.'
      : 'El puente no ha confirmado el estado. Comprueba la extensión de Browsen.');
  });
  console.log(args.includes('--json') ? JSON.stringify(result) :
    result.panicLatched ? 'Parada de emergencia activa.' : 'Parada de emergencia desactivada.');
}
