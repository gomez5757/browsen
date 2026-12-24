import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { detectConfinement, HOST_NAME, manifestLocation } from './platform/paths.js';
import { posixLauncher } from './platform/launcher.js';
import { privateDirectory, protectedFile, publishFile } from './platform/registration.js';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withLockOperation } from './transport.js';
import { activeRelease, compileWindowsHelper, defaultRoot, releaseName, runHelper } from './windows.js';

export { HOST_NAME };
const BROWSERS = {
  chrome: 'Google\\Chrome', brave: 'BraveSoftware\\Brave-Browser',
  edge: 'Microsoft\\Edge', firefox: 'Mozilla', chromium: 'Chromium',
} as const;
export type Browser = keyof typeof BROWSERS;
/** Only the browsers given here are registered. */
export type ExtensionIds = Partial<Record<Browser, string>>;
const browsers = (Object.keys(BROWSERS) as Browser[]).filter(b => process.platform !== 'win32' || b !== 'chromium');
const exec = promisify(execFile);

function validId(browser: Browser, id: string): boolean {
  if (browser !== 'firefox') return /^[a-p]{32}$/.test(id);
  return /^(?:[\w.-]+@[\w.-]+|\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\})$/i.test(id);
}

function registryKey(browser: Browser) {
  return `HKCU\\Software\\${BROWSERS[browser]}\\NativeMessagingHosts\\${HOST_NAME}`;
}

export function manifest(browser: Browser, extensionId: string, binaryPath: string) {
  if (!isAbsolute(binaryPath) || /[\0\r\n]/.test(binaryPath)) throw new Error('Invalid absolute executable path');
  if (!validId(browser, extensionId)) throw new Error(`Invalid extension ID for ${browser}`);
  return {
    name: HOST_NAME, description: 'Browsen Native Messaging Host', path: binaryPath, type: 'stdio',
    ...(browser === 'firefox' ? { allowed_extensions: [extensionId] }
      : { allowed_origins: [`chrome-extension://${extensionId}/`] }),
  };
}

export interface InstallerOptions {
  /** Overrides installation location and disables any access to the real registry. */
  root?: string;
  kit?: { dir: string; channel: string };
  dryRun?: boolean;
}

function installRoot(options: InstallerOptions) {
  return resolve(options.root ?? (process.platform === 'win32' ? defaultRoot() : join(homedir(), '.browsen')), 'native-host');
}

export function planInstallation(ids: ExtensionIds, options: InstallerOptions = {}) {
  const root = installRoot(options);
  const windows = process.platform === 'win32';
  const binaryPath = join(root, windows ? 'browsen-host.exe' : 'browsen-host');
  const chosen = browsers.filter(browser => ids[browser] !== undefined);
  if (!chosen.length) throw new Error('Give at least one extension ID');
  return chosen.map(browser => ({
    browser, registryKey: registryKey(browser), binaryPath,
    manifestPath: windows ? join(root, `${browser}.json`) : manifestLocation(browser, process.platform, options.root),
    manifest: manifest(browser, ids[browser]!, binaryPath),
  }));
}

async function readRegistration(browser: Browser): Promise<string | undefined> {
  // reg.exe can render redirected query results in the console code page.
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($env:BROWSEN_REGISTRY_SUBKEY)',
    'if ($null -ne $key) { try { $value = $key.GetValue(\'\', $null, \'DoNotExpandEnvironmentNames\'); if ($null -ne $value) { [Console]::Write(\'1\' + $value) } } finally { $key.Dispose() } }',
  ].join('; ');
  const { stdout } = await exec(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, env: { ...process.env, BROWSEN_REGISTRY_SUBKEY: registryKey(browser).slice('HKCU\\'.length) },
  });
  return stdout.startsWith('1') ? stdout.slice(1) : undefined;
}

function reg(...args: string[]) {
  return exec(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'), args, { windowsHide: true });
}

async function writeRegistration(browser: Browser, path: string | undefined) {
  if (path === undefined) await reg('delete', registryKey(browser), '/ve', '/f');
  else await reg('add', registryKey(browser), '/ve', '/t', 'REG_SZ', '/d', path, '/f');
}

async function writeAtomic(path: string, data: string) {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, data, { flag: 'wx', flush: true });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

async function copyRuntime(root: string, helper?: string, node = process.execPath) {
  const require = createRequire(import.meta.url);
  const core = dirname(fileURLToPath(import.meta.resolve('@browsen/core-protocol')));
  const zod = dirname(require.resolve('zod/package.json'));
  const modules = join(root, 'node_modules');
  const coreTarget = join(modules, '@browsen', 'core-protocol');
  const ownDist = fileURLToPath(new URL('../dist/', import.meta.url));
  await mkdir(coreTarget, { recursive: true });
  await Promise.all([
    cp(ownDist, join(root, 'dist'), { recursive: true }),
    cp(core, join(coreTarget, 'dist'), { recursive: true }),
    cp(join(core, '..', 'package.json'), join(coreTarget, 'package.json')),
    // Only what runs: its sources and types are four fifths of the folder.
    cp(zod, join(modules, 'zod'), { recursive: true, filter: path => !/[/\\]zod[/\\]src$|\.(?:[cm]?ts|map|md)$/.test(path) }),
    ...(helper ? [cp(helper, join(root, 'bridge.exe')), cp(helper, join(root, 'browsen-host.exe')),
      cp(node, join(root, 'node.exe'))] : [
      cp(fileURLToPath(new URL('../posix/peer.c', import.meta.url)), join(root, 'posix/peer.c')),
      publishFile(join(root, 'browsen-host'), posixLauncher(node, join(root, 'dist/host-main.js')), 0o700),
    ]),
    writeFile(join(root, 'package.json'), '{"type":"module"}\n'),
  ]);
}

async function prepareInstallRoot(root: string, helper: string, kit?: InstallerOptions['kit']) {
  if (kit) await cp(join(kit.dir, 'node_modules/@browsen/native-host/bridge.exe'), helper);
  else await compileWindowsHelper(helper);
  await runHelper(helper, 'acl', 'create', dirname(root));
  await mkdir(root, { recursive: true });
}

type Plan = ReturnType<typeof planInstallation>;
export function installNativeHost<T extends ExtensionIds>(ids: T, options?: InstallerOptions):
  Promise<Array<Plan[number] & { browser: keyof T & Browser }>>;
export async function installNativeHost(ids: ExtensionIds, options: InstallerOptions = {}) {
  const plan = planInstallation(ids, options);
  if (options.dryRun) return plan;
  const root = installRoot(options);
  if (process.platform !== 'win32') {
    if (!options.root) await privateDirectory(dirname(root));
    await privateDirectory(root);
    return withLockOperation(join(root, 'install.lock'), async () => {
      const previous = await activeRelease(root);
      const old: ExtensionIds = previous ? JSON.parse(await readFile(join(previous, 'ownership.json'), 'utf8')) : {};
      const merged = { ...old, ...ids };
      const release = await mkdtemp(join(root, 'release-'));
      const binaryPath = join(release, 'browsen-host');
      const installed = planInstallation(merged, options).map(item => ({ ...item, binaryPath,
        manifest: manifest(item.browser, merged[item.browser]!, binaryPath) }));
      const backups = new Map<string, string | undefined>();
      try {
        await copyRuntime(release, undefined, options.kit && join(options.kit.dir, 'node'));
        await publishFile(join(release, 'ownership.json'), JSON.stringify(merged));
        for (const item of installed) {
          const path = item.manifestPath;
          const prior = await exists(path) ? await readFile(path, 'utf8') : undefined;
          if (prior !== undefined && (!previous || !old[item.browser] ||
            prior !== JSON.stringify(manifest(item.browser, old[item.browser]!, join(previous, 'browsen-host'))))) {
            throw new Error('Unmanaged native manifest: ' + path);
          }
          await publishFile(path, JSON.stringify(item.manifest));
          backups.set(path, prior);
        }
        await publishFile(join(root, 'active.json'), JSON.stringify({ release: basename(release) }));
      } catch (error) {
        for (const [path, data] of backups) {
          if (data === undefined) await rm(path, { force: true });
          else await publishFile(path, data);
        }
        await rm(release, { recursive: true, force: true });
        throw error;
      }
      await pruneReleases(root, release, previous).catch(() => undefined);
      return installed.filter(item => ids[item.browser] !== undefined);
    });
  }
  const staging = await mkdtemp(join(tmpdir(), 'browsen-installer-'));
  try {
    const helper = join(staging, 'bridge.exe');
    await prepareInstallRoot(root, helper, options.kit);
    return await withLockOperation(join(root, 'install.lock'), () => activateInstallation(root, helper, ids, options));
  } finally { await rm(staging, { recursive: true, force: true }); }
}

interface Journal {
  release: string;
  registry: boolean;
  old: Partial<Record<Browser, string | null>>;
  channel?: string;
}

function stablePath(root: string, channel: string) {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(channel)) throw new Error('Invalid extension channel');
  return join(root, 'extensions-' + channel);
}

async function exists(path: string) {
  try { await stat(path); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

// active.json is the commit point. Renaming staged files back makes rollback
// restartable even if recovery itself is interrupted.
async function recover(root: string, options: InstallerOptions) {
  const path = join(root, 'activation.json');
  if (!await exists(path)) return;
  const journal: Journal = JSON.parse(await readFile(path, 'utf8'));
  if (!releaseName.test(journal.release) || journal.registry !== !options.root) throw new Error('Invalid activation journal');
  const release = join(root, journal.release);
  const committed = await activeRelease(root) === release;
  const backup = join(release, 'previous');
  if (!committed) {
    for (const browser of browsers) {
      if (!journal.registry || !Object.hasOwn(journal.old, browser)) continue;
      if (await readRegistration(browser) === join(release, browser + '.json')) {
        await writeRegistration(browser, journal.old[browser] ?? undefined);
      }
    }
    if (journal.channel !== undefined) {
      const stable = stablePath(root, journal.channel);
      const staged = join(release, 'extensions');
      if (!await exists(staged) && await exists(stable)) await rename(stable, staged);
      if (await exists(backup)) await rename(backup, stable);
    }
  }
  await rm(path);
  if (committed) await rm(backup, { recursive: true, force: true });
}

export async function recoverInstallation(options: InstallerOptions = {}) {
  const root = installRoot(options);
  if (!options.dryRun && await exists(root)) {
    await withLockOperation(join(root, 'install.lock'), () => recover(root, options));
  }
}

async function activateInstallation(
  root: string, helper: string, requested: ExtensionIds, options: InstallerOptions,
) {
  await recover(root, options);
  // Adding a browser keeps the ones this installer already registered, unless the user pointed them elsewhere.
  const ids: ExtensionIds = { ...requested };
  const previous = await activeRelease(root);
  if (previous && await exists(join(previous, 'ownership.json'))) {
    const before: ExtensionIds = JSON.parse(await readFile(join(previous, 'ownership.json'), 'utf8'));
    for (const browser of browsers) {
      const id = before[browser];
      if (ids[browser] !== undefined || !id || !validId(browser, id)) continue;
      if (options.root || (await readRegistration(browser))?.toLowerCase() === join(previous, `${browser}.json`).toLowerCase()) ids[browser] = id;
    }
  }
  const plan = planInstallation(ids, options);
  const kit = options.kit;
  const stable = kit && stablePath(root, kit.channel);
  const release = await mkdtemp(join(root, 'release-'));
  try {
    await copyRuntime(release, helper, kit && join(kit.dir, 'node.exe'));
    if (kit) {
      await cp(join(kit.dir, 'extensions'), join(release, 'extensions'), { recursive: true });
      await writeFile(join(release, 'runtime.json'), JSON.stringify(kit));
    }
    const binaryPath = join(release, 'browsen-host.exe');
    await Promise.all(plan.map(item => writeFile(join(release, `${item.browser}.json`),
      `${JSON.stringify(manifest(item.browser, ids[item.browser]!, binaryPath), null, 2)}\n`)));
    const chosen = plan.map(item => item.browser);
    const old = await Promise.all(chosen.map(async browser =>
      options.root ? undefined : readRegistration(browser)));
    await writeFile(join(release, 'ownership.json'), JSON.stringify(ids));
    const journal: Journal = {
      release: basename(release), registry: !options.root,
      old: Object.fromEntries(chosen.map((browser, i) => [browser, old[i] ?? null])),
      ...(kit && { channel: kit.channel }),
    };
    await writeAtomic(join(root, 'activation.json'), JSON.stringify(journal));
    try {
      if (stable) {
        if (await exists(stable)) await rename(stable, join(release, 'previous'));
        await rename(join(release, 'extensions'), stable);
      }
      for (const browser of chosen) {
        if (options.root) continue;
        await writeRegistration(browser, join(release, `${browser}.json`));
      }
      await writeAtomic(join(root, 'active.json'), JSON.stringify({ release: basename(release) }));
    } catch (error) {
      try { await recover(root, options); }
      catch (rollback) { throw new AggregateError([error, rollback], 'Native host rollback failed'); }
      throw error;
    }
    // A committed release must survive cleanup failure. Retry on the next operation.
    await recover(root, options).catch(() => undefined);
    await pruneReleases(root, release, previous).catch(() => undefined);
    return plan.filter(item => requested[item.browser] !== undefined).map(item => ({ ...item, binaryPath, manifestPath: join(release, `${item.browser}.json`),
      manifest: manifest(item.browser, ids[item.browser]!, binaryPath) }));
  } catch (error) {
    if (!(error instanceof AggregateError)) await rm(release, { recursive: true, force: true });
    throw error;
  }
}

/** Each release takes about 9 MB. The one before may still run: a browser holds it until it restarts. */
async function pruneReleases(root: string, ...keep: (string | undefined)[]) {
  // A browser this installation left alone may still point to an older one.
  const used = process.platform === 'win32' ? await Promise.all(browsers.map(readRegistration)) : [];
  for (const name of await readdir(root)) {
    const path = join(root, name);
    if (name.startsWith('old-release-')) await rm(path, { recursive: true, force: true }).catch(() => undefined);
    if (!releaseName.test(name) || keep.includes(path) || used.some(manifestPath => manifestPath?.toLowerCase().startsWith(path.toLowerCase()))) continue;
    // Windows does not rename a folder in use, so a release that still runs stays whole.
    const gone = join(root, 'old-' + name);
    await rename(path, gone).then(() => rm(gone, { recursive: true, force: true })).catch(() => undefined);
  }
}

export async function uninstallNativeHost(options: InstallerOptions = {}) {
  const root = installRoot(options);
  const plan = browsers.map(browser => ({ browser, registryKey: registryKey(browser) }));
  if (options.dryRun && (options.root || process.platform === 'win32')) return plan;
  if (process.platform !== 'win32') {
    const removed: string[] = [];
    if (await exists(root)) await withLockOperation(join(root, 'install.lock'), async () => {
      const release = await activeRelease(root);
      if (!release) return;
      const ids: ExtensionIds = JSON.parse(await readFile(join(release, 'ownership.json'), 'utf8'));
      for (const item of planInstallation(ids, options)) {
        const expected = manifest(item.browser, ids[item.browser]!, join(release, 'browsen-host'));
        if (await protectedFile(item.manifestPath) && await readFile(item.manifestPath, 'utf8') === JSON.stringify(expected)) {
          if (!options.dryRun) await rm(item.manifestPath);
          removed.push(item.browser);
        }
      }
      if (!options.dryRun) await rm(join(root, 'active.json'));
    });
    return plan.filter(item => removed.includes(item.browser));
  }
  try {
    await stat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return [];
  }
  const removed = await withLockOperation(join(root, 'install.lock'), () => removeInstallation(root, options));
  return options.root ? plan : plan.filter(item => removed.includes(item.browser));
}

/** The updater writes the same manifest with other spacing, so compare what it says. */
export function sameManifest(text: string, expected: object): boolean {
  try { return JSON.stringify(JSON.parse(text)) === JSON.stringify(expected); } catch { return false; }
}

async function removeInstallation(root: string, options: InstallerOptions) {
  const removed: string[] = [];
  await recover(root, options);
  const release = await activeRelease(root);
  if (!options.root) {
    for (const browser of browsers) {
      const registered = await readRegistration(browser);
      if (!registered) continue;
      const [subfolder, filename, ...rest] = relative(root, registered).split('\\');
      if (subfolder && releaseName.test(subfolder) && filename?.toLowerCase() === `${browser}.json` && rest.length === 0) {
        const dir = join(root, subfolder);
        const receipt = join(dir, 'ownership.json');
        if (!await exists(receipt) || !await exists(registered)) continue;
        const ids: ExtensionIds = JSON.parse(await readFile(receipt, 'utf8'));
        const id = ids[browser];
        if (!id || !validId(browser, id)) continue;
        const expected = manifest(browser, id, join(dir, 'browsen-host.exe'));
        if (sameManifest(await readFile(registered, 'utf8'), expected) && await readRegistration(browser) === registered) {
          await writeRegistration(browser, undefined);
          removed.push(browser);
        }
      }
    }
  }
  // Existing browsers can still hold the executable and lazily import its modules.
  if (release && await exists(join(release, 'ownership.json'))) await rm(join(root, 'active.json'));
  return removed;
}

export async function diagnoseInstallation(ids: ExtensionIds, options: InstallerOptions = {}) {
  const plan = planInstallation(ids, options);
  const release = await activeRelease(installRoot(options));
  return Promise.all(plan.map(async item => {
    const windows = process.platform === 'win32';
    const expectedPath = windows && release ? join(release, `${item.browser}.json`) : item.manifestPath;
    const binaryPath = release ? join(release, basename(item.binaryPath)) : item.binaryPath;
    const registered = process.platform === 'win32' && !options.root && !options.dryRun
      ? await readRegistration(item.browser) : undefined;
    const manifestStat = await stat(expectedPath).catch(() => undefined);
    const expected = manifest(item.browser, ids[item.browser]!, binaryPath);
    let valid = false;
    try {
      const actual = JSON.parse(await readFile(expectedPath, 'utf8'));
      const arrayKey = 'allowed_extensions' in expected ? 'allowed_extensions' : 'allowed_origins';
      const otherKey = arrayKey === 'allowed_extensions' ? 'allowed_origins' : 'allowed_extensions';
      const allowed = 'allowed_extensions' in expected ? expected.allowed_extensions : expected.allowed_origins;
      valid = actual.name === HOST_NAME && actual.type === 'stdio' && actual.path === binaryPath &&
        !Object.hasOwn(actual, otherKey) && JSON.stringify(actual[arrayKey]) === JSON.stringify(allowed);
    } catch { /* A missing or malformed manifest does not authorize any IDs. */ }
    return { browser: item.browser, manifestPath: expectedPath, binaryPath, registryKey: item.registryKey,
      confinement: detectConfinement(item.browser),
      manifestExists: manifestStat?.isFile() ?? false,
      binaryExists: windows ? (await stat(binaryPath).catch(() => undefined))?.isFile() ?? false : await protectedFile(binaryPath, true),
      registryKeyMatches: windows ? registered?.toLowerCase() === expectedPath.toLowerCase()
        : !!release && await protectedFile(expectedPath), allowedIdsValid: valid };
  }));
}
