import { readStatus } from './status.js';
import { errorHint } from './error-hints.js';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { browsers, installedHost } from './bridge.js';
import type { Browser } from './bridge.js';

const chromeId = /^[a-p]{32}$/;
const firefoxId = /^(?:[\w.-]+@[\w.-]+|\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\})$/i;
const manifest = z.object({
  allowed_origins: z.array(z.string()).length(1).optional(),
  allowed_extensions: z.array(z.string()).length(1).optional(),
});
const placeholders = { chrome: 'a'.repeat(32), brave: 'a'.repeat(32), edge: 'a'.repeat(32), firefox: 'missing@browsen.invalid' };

async function allowedId(path: string, browser: Browser): Promise<string | undefined> {
  try {
    const info = manifest.parse(JSON.parse(await readFile(path, 'utf8')));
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
    const code = z.object({ code: z.string() }).safeParse(error);
    const detail = (code.success ? code.data.code : '') + ' ' + message;
    if (/POLICY_BLOCKED|blocked by policy|EACCES|EPERM/i.test(detail)) return 'POLICY_BLOCKED';
    if (/PAIRING_REQUIRED|authentication failed/i.test(detail)) return 'PAIRING_REQUIRED';
    if (/VERSION_INCOMPATIBLE|version handshake|handshake rejected|unsupported version/i.test(detail)) return 'VERSION_INCOMPATIBLE';
    return fallback;
  }
}

export async function main(argv: string[]): Promise<void> {
  const args = argv.filter(arg => arg !== '--json');
  const parsed = z.enum(browsers).safeParse(args[0] ?? 'chrome');
  const expected = args[2];
  if (!parsed.success || (args.length > 1 && (args.length !== 3 || args[1] !== '--extension-id' ||
    !(parsed.data === 'firefox' ? firefoxId : chromeId).test(expected ?? '')))) {
    const error = 'Uso: browsen doctor [chrome|brave|edge|firefox] [--extension-id <id>] [--json]';
    if (!argv.includes('--json')) throw new Error(error);
    console.log(JSON.stringify({ ok: false, code: 'INVALID_ARGUMENT', error }));
    process.exitCode = 1;
    return;
  }
  const browser = parsed.data;
  const code = await diagnose(browser, expected);
  const ok = code === 'OK';
  const confinement = process.platform === 'linux'
    ? await installedHost().then(({ host }) => host.detectConfinement?.(browser)).catch(() => undefined) : undefined;
  const action = (ok ? 'Conexión verificada.' : errorHint(code)) +
    (confinement ? ` Se ha detectado ${browser} en ${confinement}. El confinamiento puede bloquear Native Messaging.` : '');
  console.log(argv.includes('--json') ? JSON.stringify({ ok, browser, code, action }) : `${browser} · ${code} · ${action}`);
  if (!ok) process.exitCode = 1;
}
