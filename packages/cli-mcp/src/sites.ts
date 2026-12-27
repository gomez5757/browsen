import { join } from 'node:path';
import { blockedSiteOrigin, normalizeSitePattern } from '@browsen/core-protocol/site-policy';
import { clearSitePolicy, daemonDataRoot, editSitePolicy, readSitePolicy } from '@browsen/relay-bridge/site-policy';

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

/** The rules that keep this pattern closed. A block wins over an allow. */
function blockingRules(block: string[], pattern: string): string[] {
  const urls = pattern.includes('://') ? [pattern] : ['https://', 'http://'].map(scheme => scheme + pattern.replace('*.', 'www.'));
  return block.filter(rule => rule === pattern || urls.some(url => blockedSiteOrigin({ allow: [], block: [rule] }, url)));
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
      const label = scope === 'all' ? 'permitidos y bloqueados' : scope === 'allow' ? 'permitidos' : 'bloqueados';
      console.log(`Reglas borradas: ${label}`);
      return;
    }
    if ((operation === 'allow' || operation === 'block' || operation === 'remove') && input && args.length === 2) {
      // A pasted address stands for its site.
      const pattern = normalizeSitePattern(/^https?:\/\//i.test(input) && URL.canParse(input) ? new URL(input).origin : input);
      if (!pattern) throw new Error('Patrón inválido. Usa un origen HTTP(S), un host o un comodín como *.example.es.');
      // Found by the tester on 2026-12-25: "block banco" said it was blocked and banco.es stayed open.
      const name = pattern.replace(/^https?:\/\//, '').replace(/:\d+$/, '');
      if (operation !== 'remove' && !/[.\]]/.test(name) && name !== 'localhost' && !/^https?:/i.test(input))
        throw new Error(`«${input}» no es una dirección completa. Escribe el sitio con su terminación, por ejemplo ${input}.es.`);
      const known = readSitePolicy(path);
      if (operation === 'remove' && ![...known.allow, ...known.block].includes(pattern)) throw new Error(`No hay ninguna regla para ${pattern}. Míralas con: browsen sites list`);
      editSitePolicy(path, operation, pattern);
      const messages = { allow: 'Permiso guardado', block: 'Bloqueo guardado', remove: 'Regla retirada' };
      console.log(`${messages[operation]}: ${pattern}`);
      const rules = operation === 'allow' ? blockingRules(known.block, pattern) : [];
      if (rules.length) console.log(`Pero sigue bloqueado, porque un bloqueo manda sobre un permiso. Para quitarlo: ${rules.map(rule => `browsen sites remove ${rule}`).join(' y ')}`);
      return;
    }
    throw new Error([
      'Uso: browsen sites <comando>',
      '  list [--json]                 Ver sitios permitidos y bloqueados',
      '  allow <patrón>                Permitir un sitio o comodín (*.example.es)',
      '  block <patrón>                Bloquear un sitio o comodín',
      '  remove <patrón>               Quitar una regla guardada',
      '  check <url...> [--json]       Comprobar si una o más URL están permitidas',
      '  clear [--allow|--block]       Borrar reglas guardadas',
    ].join('\n'));
  } catch (error) {
    if (error instanceof Error && error.message === 'INVALID_SITE_POLICY') {
      throw new Error('sites.json no es válido o se ha alcanzado el límite de 256 reglas por lista. Para empezar de cero: browsen sites clear. El archivo de ahora queda guardado al lado.');
    }
    if (error instanceof Error && error.message === 'SITE_POLICY_BUSY') {
      throw new Error('Hay otro cambio de reglas en curso. Vuelve a intentarlo.');
    }
    if ((error as NodeJS.ErrnoException).code) throw new Error('No se pudo guardar la política de sitios.');
    throw error;
  }
}
