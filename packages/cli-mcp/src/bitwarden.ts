import { spawn } from 'node:child_process';
import { bitwardenCommand, bitwardenEnv } from '@browsen/relay-bridge/bitwarden';
import { requestBridge } from './bridge.js';

/** Runs bw without a shell. Interactive runs share the user's terminal for the master password prompt. */
export type BitwardenCli = (args: string[], interactive?: boolean) => Promise<string>;

const runBitwarden: BitwardenCli = (args, interactive = false) => new Promise((resolve, reject) => {
  const command = bitwardenCommand();
  if (!command) {
    reject(new Error('BW_NOT_INSTALLED'));
    return;
  }
  const child = spawn(command.file, [...command.prefix, ...args], {
    env: bitwardenEnv(null),
    stdio: [interactive ? 'inherit' : 'ignore', 'pipe', interactive ? 'inherit' : 'ignore'], windowsHide: !interactive, shell: false,
  });
  let output = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
  child.on('error', reject);
  child.on('close', code => code === 0 ? resolve(output) : reject(new Error('BW_FAILED')));
});

const usage = 'Uso: browsen bitwarden | browsen bitwarden olvidar';

export async function main(args: string[], run: BitwardenCli = runBitwarden, send = requestBridge): Promise<void> {
  const forget = args.length === 1 && args[0] === 'olvidar';
  if (args.length && !forget) throw new Error(usage);
  if (forget) {
    await send({ type: 'cli:bitwarden', session: null, mode: 'interactive' });
    console.log('Browsen ha olvidado la sesión de Bitwarden.');
    return;
  }
  let status: unknown;
  try {
    status = (JSON.parse(await run(['status'])) as { status?: unknown }).status;
  } catch (error) {
    throw new Error(error instanceof Error && error.message === 'BW_NOT_INSTALLED'
      ? 'No encuentro bw. Instala la herramienta de terminal de Bitwarden.' : 'No se pudo consultar el estado de Bitwarden.');
  }
  if (status === 'unauthenticated') {
    console.log('Primero inicia sesión en Bitwarden con: bw login');
    process.exitCode = 1;
    return;
  }
  let session = '';
  try {
    session = (await run(['unlock', '--raw'], true)).trim();
  } catch { /* Reported below without any output from bw. */ }
  if (!session) throw new Error('No se pudo desbloquear Bitwarden.');
  try {
    await send({ type: 'cli:bitwarden', session, mode: 'interactive' });
  } catch {
    throw new Error('No se pudo entregar la sesión a Browsen.');
  }
  console.log('Bitwarden desbloqueado para Browsen.');
}
