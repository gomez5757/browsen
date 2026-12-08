import { z } from 'zod';
import { requestBridge } from './bridge.js';

const status = z.object({
  connectedExtensions: z.int().nonnegative(),
  browsers: z.array(z.string()).optional(),
  panicActive: z.boolean(),
  pid: z.int().positive(),
});

export async function main(args: string[]): Promise<void> {
  if (args.length) throw new Error('Uso: browsen status');
  const { connectedExtensions, browsers = [], panicActive, pid } = status.parse(await requestBridge({ type: 'cli:status' }));
  const detail = browsers.length ? ` (${browsers.join(', ')})` : '';
  console.log(`Puente autenticado (PID ${pid}). Extensiones conectadas: ${connectedExtensions}${detail}. Parada de emergencia: ${panicActive ? 'activa' : 'inactiva'}.`);
}
