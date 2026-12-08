import { requestBridge } from './bridge.js';

export async function main(args: string[]): Promise<void> {
  if (args.length) throw new Error('Uso: browsen daemon');
  let close: (() => Promise<void>) | undefined;
  let stopping = false;
  const stop = () => {
    stopping = true;
    void close?.().catch(() => {
      console.error('browsen: No se pudo cerrar el puente.');
      process.exitCode = 1;
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const { startDaemon } = await import('@browsen/relay-bridge/daemon');
    const daemon = await startDaemon();
    close = daemon.close;
    if (stopping) await close();
    else console.log(`Browsen daemon ready (pid=${process.pid})`);
  } catch (error) {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    throw error;
  }
}

export async function panic(args: string[]): Promise<void> {
  if (args.length) throw new Error('Uso: browsen panic');
  try {
    const result = await requestBridge({ type: 'cli:panic' });
    if (typeof result !== 'object' || result === null || !('panicActive' in result) || result.panicActive !== true) {
      throw new Error('Missing panic confirmation');
    }
  } catch {
    throw new Error('El puente no ha confirmado la parada. Pulsa «Parar» en la extensión de Browsen.');
  }
  console.log('Parada de emergencia activada en el puente.');
}
