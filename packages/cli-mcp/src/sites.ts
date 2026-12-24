import { join } from 'node:path';
import { blockedSiteOrigin, normalizeSitePattern } from '@browsen/core-protocol';
import { clearSitePolicy, daemonDataRoot, editSitePolicy, readSitePolicy } from '@browsen/relay-bridge';

function parseHttpUrl(raw: string): URL {
  let url: URL;
  try { url = new URL(raw); } catch {
    throw new Error('URL inválida. Usa una URL HTTP(S) completa, por ejemplo https://example.es.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('URL inválida. Usa una URL HTTP(S) completa, por ejemplo https://example.es.');
  }
  return url;
}

export async function main(args: string[], root = daemonDataRoot()): Promise<void> {
  const [operation, input] = args;
  const path = join(root, 'sites.json');
  try {
    if (operation === 'list' && (args.length === 1 || (args.length === 2 && args[1] === '--json'))) {
      const { allow, block } = readSitePolicy(path);
      if (args[1] === '--json') {
        console.log(JSON.stringify({ allow, block }));
      } else {
        console.log(`Permitidos: ${allow.join(', ') || 'ninguna regla'}\nBloqueados: ${block.join(', ') || 'ninguna regla'}`);
      }
      return;
    }
    if (operation === 'check') {
      const asJson = args.at(-1) === '--json';
      const inputs = asJson ? args.slice(1, -1) : args.slice(1);
      if (inputs.length >= 1 && !inputs.includes('--json')) {
        const urls = inputs.map(parseHttpUrl);
        const policy = readSitePolicy(path);
        const results = urls.map((url) => {
          const blockedOrigin = blockedSiteOrigin(policy, url.href);
          return { url: url.href, origin: url.origin, allowed: !blockedOrigin, blockedOrigin: blockedOrigin ?? null };
        });
        if (asJson) {
          console.log(JSON.stringify(results.length === 1 ? results[0] : results));
        } else {
          console.log(results.map((r) => (r.allowed ? `Permitido: ${r.origin}` : `Bloqueado: ${r.blockedOrigin}`)).join('\n'));
        }
        return;
      }
    }
    if (operation === 'clear' && (args.length === 1 || (args.length === 2 && (args[1] === '--allow' || args[1] === '--block')))) {
      const scope = args[1] === '--allow' ? 'allow' : args[1] === '--block' ? 'block' : 'all';
      clearSitePolicy(path, scope);
      const label = scope === 'all' ? 'allow y block' : scope;
      console.log(`Política limpiada: ${label}`);
      return;
    }
    if ((operation === 'allow' || operation === 'block' || operation === 'remove') && input && args.length === 2) {
      const pattern = normalizeSitePattern(input);
      if (!pattern) throw new Error('Patrón inválido. Usa un origen HTTP(S), un host o un comodín como *.example.es.');
      const known = readSitePolicy(path);
      if (operation === 'remove' && ![...known.allow, ...known.block].includes(pattern)) throw new Error(`No hay ninguna regla para ${pattern}. Míralas con: browsen sites list`);
      editSitePolicy(path, operation, pattern);
      const messages = { allow: 'Permiso guardado', block: 'Bloqueo guardado', remove: 'Regla retirada' };
      console.log(`${messages[operation]}: ${pattern}`);
      return;
    }
    throw new Error('Uso: browsen sites list [--json] | allow <patrón> | block <patrón> | remove <patrón> | check <url...> [--json] | clear [--allow|--block]');
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_SITE_POLICY') {
      throw new Error('sites.json no es válido o se ha alcanzado el límite de 256 reglas por lista. Para empezar de cero: browsen sites clear. El archivo de ahora queda guardado al lado.');
    }
    if (error instanceof Error && error.message === 'SITE_POLICY_BUSY') {
      throw new Error('Hay otra edición de la política en curso. Vuelve a intentarlo.');
    }
    if ((error as NodeJS.ErrnoException).code) throw new Error('No se pudo guardar la política de sitios.');
    throw error;
  }
}
