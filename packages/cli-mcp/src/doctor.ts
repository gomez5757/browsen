import { readStatus } from './status.js';
import { errorHint } from './error-hints.js';
import { daemonDataRoot, readSitePolicy } from '@browsen/relay-bridge/site-policy';
import { secretSitesDamage } from '@browsen/relay-bridge/secrets';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { browsers, installedHost } from './bridge.js';
import type { Browser } from './bridge.js';

const chromeId = /^[a-p]{32}$/;
const firefoxId = /^(?:[\w.-]+@[\w.-]+|\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\})$/i;
const placeholders = { chrome: 'a'.repeat(32), brave: 'a'.repeat(32), edge: 'a'.repeat(32), firefox: 'missing@browsen.invalid' };
const isSingleStringArray = (value: unknown): value is [string] =>
  Array.isArray(value) && value.length === 1 && typeof value[0] === 'string';

async function allowedId(path: string, browser: Browser): Promise<string | undefined> {
  try {
    const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const { allowed_origins: origins, allowed_extensions: extensions } = raw as Record<string, unknown>;
    if ((origins !== undefined && !isSingleStringArray(origins)) || (extensions !== undefined && !isSingleStringArray(extensions))) return undefined;
    if (browser === 'firefox') {
      const id = extensions?.[0];
      return !origins && id && firefoxId.test(id) ? id : undefined;
    }
    return !extensions
      ? /^chrome-extension:\/\/([a-p]{32})\/$/.exec(origins?.[0] ?? '')?.[1]
      : undefined;
  } catch {
    return undefined;
  }
}

type Code = 'HOST_MISSING' | 'EXTENSION_NOT_LOADED' | 'ID_MISMATCH' | 'PAIRING_REQUIRED'
  | 'DAEMON_DOWN' | 'POLICY_BLOCKED' | 'VERSION_INCOMPATIBLE' | 'OK';

export async function diagnose(browser: Browser, expected?: string, load = installedHost, status = readStatus): Promise<Code> {
  if (Number(process.versions.node.split('.')[0]) < 22) return 'VERSION_INCOMPATIBLE';
  let fallback: Code = 'HOST_MISSING';
  try {
    const { host, releaseDir } = await load();
    const path = process.platform !== 'win32' && host.manifestLocation
      ? host.manifestLocation(browser) : join(releaseDir, `${browser}.json`);
    const id = await allowedId(path, browser);
    const ids = { ...placeholders, [browser]: expected ?? id ?? placeholders[browser] };
    const row = (await host.diagnoseInstallation(ids)).find(entry => entry.browser === browser);
    if (!row?.registryKeyMatches || !row.binaryExists || !row.manifestExists) return 'HOST_MISSING';
    if (!id || !row.allowedIdsValid || (expected && expected !== id)) return 'ID_MISMATCH';
    fallback = 'DAEMON_DOWN';
    const peer = await host.connectBridge();
    try {
      const result = await status(peer);
      if (!result.connectedExtensions || (result.browsers &&
        !result.browsers.some(name => name === browser || name.startsWith(browser + ' (')))) return 'EXTENSION_NOT_LOADED';
      return 'OK';
    } finally { peer.close(); }
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
      ? (error as { code: string }).code : '';
    const detail = code + ' ' + message;
    if (/POLICY_BLOCKED|blocked by policy|EACCES|EPERM/i.test(detail)) return 'POLICY_BLOCKED';
    if (/PAIRING_REQUIRED|authentication failed/i.test(detail)) return 'PAIRING_REQUIRED';
    if (/VERSION_INCOMPATIBLE|version handshake|handshake rejected|unsupported version/i.test(detail)) return 'VERSION_INCOMPATIBLE';
    return fallback;
  }
}

async function defaultScheduleDamage(): Promise<{ path: string; tasks: number | 'all' }> {
  const path = join(resolve(process.env.BROWSEN_RECIPES_DIR ?? join(homedir(), '.browsen', 'recipes')), '.schedules.json');
  if (!existsSync(path)) return { path, tasks: 0 };
  const { scheduleDamage } = await import('@browsen/relay-bridge');
  return scheduleDamage();
}

/** Damaged files of Browsen, with what stops working. The connection can be fine with any of them. */
export async function damagedFiles(root = daemonDataRoot(), schedules = defaultScheduleDamage, secretSites = secretSitesDamage): Promise<string[]> {
  const found: string[] = [], sites = join(root, 'sites.json');
  try { readSitePolicy(sites); } catch {
    found.push(`Está dañado ${sites}, el archivo de los sitios permitidos y bloqueados. Mientras siga así, el agente no puede entrar en ningún sitio. Para empezar de cero: browsen sites clear. El archivo de ahora queda guardado al lado.`);
  }
  const { path, tasks } = await schedules();
  if (tasks) {
    found.push(`Está dañado ${path}, el archivo de las tareas programadas. ${tasks === 'all' ? 'No se lanza ninguna y no se pueden cambiar.'
      : tasks === 1 ? 'Una de ellas no se lanza; las demás sí.' : `${tasks} de ellas no se lanzan; las demás sí.`} Para arreglarlo, cámbiale el nombre al archivo y pide a tu asistente que vuelva a programarlas.`);
  }
  const secrets = secretSites();
  if (secrets.damaged) {
    found.push(`Está dañado ${secrets.path}, el archivo de sitios con claves recordadas. Mientras siga así, los secretos de tus archivos .env no se ocultan tras reiniciar. Para arreglarlo, cámbiale el nombre al archivo y vuelve a usar tus claves.`);
  }
  return found;
}

export async function main(argv: string[]): Promise<void> {
  const args = argv.filter(arg => arg !== '--json');
  const rawBrowser = args[0] ?? 'chrome';
  const browser = (browsers as readonly string[]).includes(rawBrowser) ? rawBrowser as Browser : undefined;
  const expected = args[2];
  if (!browser || (args.length > 1 && (args.length !== 3 || args[1] !== '--extension-id' ||
    !(browser === 'firefox' ? firefoxId : chromeId).test(expected ?? '')))) {
    const error = 'Uso: browsen doctor [chrome|brave|edge|firefox] [--extension-id <id>] [--json]';
    if (!argv.includes('--json')) throw new Error(error);
    console.log(JSON.stringify({ ok: false, code: 'INVALID_ARGUMENT', error }));
    process.exitCode = 1;
    return;
  }
  const connection = await diagnose(browser, expected), damaged = await damagedFiles();
  const code = connection === 'OK' && damaged.length ? 'FILES_DAMAGED' : connection;
  const ok = code === 'OK';
  const confinement = process.platform === 'linux'
    ? await installedHost().then(({ host }) => host.detectConfinement?.(browser)).catch(() => undefined) : undefined;
  const action = (connection === 'OK' ? 'Conexión verificada.' : errorHint(connection)) +
    (confinement ? ` Se ha detectado ${browser} en ${confinement}. El confinamiento puede bloquear Native Messaging.` : '') + damaged.map(text => '\n' + text).join('');
  console.log(argv.includes('--json') ? JSON.stringify({ ok, browser, code, action }) : `${browser} · ${code} · ${action}`);
  if (!ok) process.exitCode = 1;
}
