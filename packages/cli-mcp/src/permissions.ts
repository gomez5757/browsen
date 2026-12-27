import { requestBridge } from './bridge.js';

const labels = new Map([
  ['read_only', 'Solo leer'], ['ask_all', 'Preguntar todo'],
  ['ask_sensitive', 'Preguntar lo delicado'], ['no_ask', 'Sin preguntar'],
]);

export async function main(args: string[]): Promise<void> {
  const [operation, level] = args;
  const raise = operation === 'subir' && args.length === 2 && level !== undefined && labels.has(level);
  if (args.length && !raise) {
    throw new Error('Uso: browsen permisos | browsen permisos subir <read_only|ask_all|ask_sensitive>. «Sin preguntar» solo se pone en el menú de la extensión.');
  }
  try {
    const browser = process.env.BROWSEN_BROWSER;
    const result = await requestBridge({
      type: 'cli:exec', action: raise ? 'permissions.raise' : 'permissions.get', mode: 'interactive',
      args: raise ? { level } : {}, ...(browser && { browser }),
    });
    const current = result && typeof result === 'object' && 'level' in result ? String(result.level) : '';
    const label = labels.get(current);
    if (!label) throw new Error('El navegador no ha devuelto un nivel de permisos válido.');
    console.log(`${label} (${current})`);
  } catch (error) {
    if (error instanceof Error && error.message === 'PERMISSION_LOWERING_REQUIRES_POPUP') {
      throw new Error('Para bajar el nivel de permisos, usa el menú de la extensión.');
    }
    if (error instanceof Error && error.message === 'NO_EXTENSION_CONNECTED') {
      throw new Error('No hay ningún navegador conectado a Browsen.');
    }
    throw error;
  }
}
