import { detectPasswordManagers } from '@browsen/relay-bridge/auth';

export async function main(args: string[]): Promise<void> {
  if (args.length !== 1 || args[0] !== 'providers') throw new Error('Uso: browsen auth providers');
  const labels = { ready: 'Listo', locked: 'Requiere configuración o desbloqueo', not_installed: 'No disponible' };
  for (const { name, status, guidance } of await detectPasswordManagers()) {
    console.log(`${name} — ${labels[status]}. ${status === 'ready' ? '' : guidance}`.trimEnd());
  }
}
