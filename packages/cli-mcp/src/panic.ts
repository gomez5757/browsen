import { requestBridge } from './bridge.js';

export async function main(args: string[]): Promise<void> {
  if (args.length) throw new Error('Uso: browsen panic');
  try {
    const result = await requestBridge({ type: 'cli:panic' });
    if (typeof result !== 'object' || result === null || !('revoked' in result) || result.revoked !== true) {
      throw new Error('Missing revocation confirmation');
    }
  } catch {
    throw new Error('El puente no ha confirmado la parada. Pulsa «Parar» en la extensión de Browsen.');
  }
  console.log('El puente ha confirmado la revocación.');
}
