import { join } from 'node:path';
import { normalizeSitePattern } from '@browsen/core-protocol';
import { daemonDataRoot, editSitePolicy, readSitePolicy } from '@browsen/relay-bridge';

export async function main(args: string[], root = daemonDataRoot()): Promise<void> {
  const [operation, input] = args;
  const path = join(root, 'sites.json');
  try {
    if (operation === 'list' && args.length === 1) {
      const { allow, block } = readSitePolicy(path);
      console.log(`Permitidos: ${allow.join(', ') || 'ninguna regla'}\nBloqueados: ${block.join(', ') || 'ninguna regla'}`);
      return;
    }
    if ((operation === 'allow' || operation === 'block' || operation === 'remove') && input && args.length === 2) {
      const pattern = normalizeSitePattern(input);
      if (!pattern) throw new Error('Patrón inválido. Usa un origen HTTP(S), un host o un comodín como *.example.es.');
      editSitePolicy(path, operation, pattern);
      const messages = { allow: 'Permiso guardado', block: 'Bloqueo guardado', remove: 'Regla retirada' };
      console.log(`${messages[operation]}: ${pattern}`);
      return;
    }
    throw new Error('Uso: browsen sites list | allow <patrón> | block <patrón> | remove <patrón>');
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_SITE_POLICY') {
      throw new Error('sites.json no es válido o se ha alcanzado el límite de 256 reglas por lista.');
    }
    if (error instanceof Error && error.message === 'SITE_POLICY_BUSY') {
      throw new Error('Hay otra edición de la política en curso. Vuelve a intentarlo.');
    }
    if ((error as NodeJS.ErrnoException).code) throw new Error('No se pudo guardar la política de sitios.');
    throw error;
  }
}
