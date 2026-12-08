import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { browsers, handshake, installedHost } from './bridge.js';
import type { Browser } from './bridge.js';

const chromeId = /^[a-p]{32}$/;
const firefoxId = /^(?:[\w.-]+@[\w.-]+|\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\})$/i;
const manifest = z.object({
  allowed_origins: z.array(z.string()).length(1).optional(),
  allowed_extensions: z.array(z.string()).length(1).optional(),
});
const placeholders = { chrome: 'a'.repeat(32), brave: 'a'.repeat(32), edge: 'a'.repeat(32), firefox: 'missing@browsen.invalid' };

async function allowedId(releaseDir: string, browser: Browser): Promise<string | undefined> {
  try {
    const info = manifest.parse(JSON.parse(await readFile(join(releaseDir, `${browser}.json`), 'utf8')));
    if (browser === 'firefox') {
      const id = info.allowed_extensions?.[0];
      return !info.allowed_origins && id && firefoxId.test(id) ? id : undefined;
    }
    return !info.allowed_extensions
      ? /^chrome-extension:\/\/([a-p]{32})\/$/.exec(info.allowed_origins?.[0] ?? '')?.[1]
      : undefined;
  } catch {
    return undefined;
  }
}

export async function main(args: string[]): Promise<void> {
  const browser = z.enum(browsers).safeParse(args[0] ?? 'chrome');
  const expected = args[2];
  if (!browser.success || (args.length > 1 && (args.length !== 3 || args[1] !== '--extension-id' ||
    !(browser.data === 'firefox' ? firefoxId : chromeId).test(expected ?? '')))) {
    throw new Error('Uso: browsen doctor [chrome|brave|edge|firefox] [--extension-id <id>]');
  }
  let failed = false;
  const check = (ok: boolean, label: string, fix: string) => {
    if (!ok) failed = true;
    console.log(ok ? `OK  ${label}` : `ERROR  ${label}. ${fix}`);
  };
  check(Number(process.versions.node.split('.')[0]) >= 22, `Node ${process.versions.node}`, 'Instala Node 22 o posterior.');
  let installation: Awaited<ReturnType<typeof installedHost>>;
  try {
    installation = await installedHost();
  } catch {
    check(false, 'Host nativo de Windows', 'Instala el host de Browsen para tu usuario y vuelve a ejecutar doctor.');
    console.log('Pendientes el registro, el ID de extensión y la conexión al puente.');
    process.exitCode = 1;
    return;
  }

  const { host, releaseDir } = installation;
  const browserIds = await Promise.all(browsers.map(async current => [current, await allowedId(releaseDir, current)] as const));
  const installedIds = Object.fromEntries(browserIds);
  const ids = { ...placeholders };
  for (const [current, id] of browserIds) if (id) ids[current] = id;
  if (expected) ids[browser.data] = expected;
  try {
    const registration = (await host.diagnoseInstallation(ids)).find(row => row.browser === browser.data);
    check(!!registration?.registryKeyMatches && registration.binaryExists && registration.manifestExists,
      `Registro del host para ${browser.data}`, 'Reinstala el host nativo para el navegador elegido.');
    check(!!installedIds[browser.data] && !!registration?.allowedIdsValid,
      expected ? 'ID de extensión coincide con el autorizado' : 'El manifiesto autoriza un ID de extensión exacto',
      'Copia el ID de tu extensión desde el gestor de extensiones y reinstala el host con ese ID.');
  } catch {
    check(false, 'Registro e ID de extensión', 'Reinstala el host nativo y comprueba el ID en tu navegador.');
  }

  const peer = await host.connectBridge().catch(() => undefined);
  check(peer !== undefined, 'Conexión autenticada con el puente', 'Inicia o reinicia el puente local de Browsen.');
  if (peer) {
    try {
      const { version } = await handshake(peer);
      check(true, `Protocolo compatible (v${version})`, '');
    } catch {
      check(false, 'Compatibilidad del protocolo', 'Actualiza la CLI, el host y el puente de Browsen a la misma versión.');
    } finally {
      peer.close();
    }
  }
  if (failed) process.exitCode = 1;
}
