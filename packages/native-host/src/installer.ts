import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { withLockOperation } from './transport.js';
import { activeRelease, compileWindowsHelper, defaultRoot, releaseName, runHelper } from './windows.js';

export const HOST_NAME = 'com.browsen.native_host';
const BROWSERS = {
  chrome: 'Google\\Chrome', brave: 'BraveSoftware\\Brave-Browser',
  edge: 'Microsoft\\Edge', firefox: 'Mozilla',
} as const;
export type Browser = keyof typeof BROWSERS;
/** Only the browsers given here are registered. */
export type ExtensionIds = Partial<Record<Browser, string>>;
const browsers = Object.keys(BROWSERS) as Browser[];
const exec = promisify(execFile);

function validId(browser: Browser, id: string): boolean {
  if (browser !== 'firefox') return /^[a-p]{32}$/.test(id);
  return /^(?:[\w.-]+@[\w.-]+|\{[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\})$/i.test(id);
}

function registryKey(browser: Browser) {
  return `HKCU\\Software\\${BROWSERS[browser]}\\NativeMessagingHosts\\${HOST_NAME}`;
}

function manifest(browser: Browser, extensionId: string, binaryPath: string) {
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
  dryRun?: boolean;
}

function installRoot(options: InstallerOptions) {
  return resolve(options.root ?? defaultRoot(), 'native-host');
}

export function planInstallation(ids: ExtensionIds, options: InstallerOptions = {}) {
  const root = installRoot(options);
  const binaryPath = join(root, 'browsen-host.exe');
  const chosen = browsers.filter(browser => ids[browser] !== undefined);
  if (!chosen.length) throw new Error('Give at least one extension ID');
  return chosen.map(browser => ({
    browser, registryKey: registryKey(browser), binaryPath,
    manifestPath: join(root, `${browser}.json`), manifest: manifest(browser, ids[browser]!, binaryPath),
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
    await writeFile(temp, data, { flag: 'wx' });
    await rename(temp, path);
  } finally { await rm(temp, { force: true }); }
}

async function copyRuntime(root: string, helper: string) {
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
    cp(zod, join(modules, 'zod'), { recursive: true }),
    cp(helper, join(root, 'bridge.exe')),
    cp(helper, join(root, 'browsen-host.exe')),
    cp(process.execPath, join(root, 'node.exe')),
    writeFile(join(root, 'package.json'), '{"type":"module"}\n'),
  ]);
}

async function prepareInstallRoot(root: string, helper: string) {
  await compileWindowsHelper(helper);
  await runHelper(helper, 'acl', 'create', dirname(root));
  await mkdir(root, { recursive: true });
}

export async function installNativeHost(ids: ExtensionIds, options: InstallerOptions = {}) {
  const plan = planInstallation(ids, options);
  if (options.dryRun) return plan;
  if (process.platform !== 'win32') throw new Error('Native host installation requires Windows');
  const root = installRoot(options);
  const staging = await mkdtemp(join(tmpdir(), 'browsen-installer-'));
  try {
    const helper = join(staging, 'bridge.exe');
    await prepareInstallRoot(root, helper);
    return await withLockOperation(join(root, 'install.lock'), () => activateInstallation(root, helper, ids, plan, options));
  } finally { await rm(staging, { recursive: true, force: true }); }
}

async function activateInstallation(
  root: string, helper: string, ids: ExtensionIds, plan: ReturnType<typeof planInstallation>, options: InstallerOptions,
) {
  // Stage the payload as a unit so browsers still running an older release keep its files.
  const release = await mkdtemp(join(root, 'release-'));
  try {
    await copyRuntime(release, helper);
    const binaryPath = join(release, 'browsen-host.exe');
    await Promise.all(plan.map(item => writeFile(join(release, `${item.browser}.json`),
      `${JSON.stringify(manifest(item.browser, ids[item.browser]!, binaryPath), null, 2)}\n`)));
    const chosen = plan.map(item => item.browser);
    const old = await Promise.all(chosen.map(async browser =>
      options.root ? undefined : readRegistration(browser)));
    const changed: number[] = [];
    try {
      for (const [index, browser] of chosen.entries()) {
        if (options.root) continue;
        await writeRegistration(browser, join(release, `${browser}.json`));
        changed.push(index);
      }
      await writeAtomic(join(root, 'active.json'), JSON.stringify({ release: basename(release) }));
    } catch (error) {
      const results = await Promise.allSettled(changed.map(index => writeRegistration(chosen[index]!, old[index])));
      if (results.some(result => result.status === 'rejected')) {
        throw new AggregateError([error, ...results], 'Native host registration rollback failed');
      }
      throw error;
    }
    return plan.map(item => ({ ...item, binaryPath, manifestPath: join(release, `${item.browser}.json`),
      manifest: manifest(item.browser, ids[item.browser]!, binaryPath) }));
  } catch (error) {
    if (!(error instanceof AggregateError)) await rm(release, { recursive: true, force: true });
    throw error;
  }
}

export async function uninstallNativeHost(options: InstallerOptions = {}) {
  const root = installRoot(options);
  const plan = browsers.map(browser => ({ browser, registryKey: registryKey(browser) }));
  if (options.dryRun) return plan;
  if (process.platform !== 'win32') throw new Error('Native host removal requires Windows');
  try {
    await stat(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const staging = await mkdtemp(join(tmpdir(), 'browsen-installer-'));
    try { await prepareInstallRoot(root, join(staging, 'bridge.exe')); }
    finally { await rm(staging, { recursive: true, force: true }); }
  }
  await withLockOperation(join(root, 'install.lock'), () => removeInstallation(root, options));
  return plan;
}

async function removeInstallation(root: string, options: InstallerOptions) {
  const release = await activeRelease(root);
  if (!options.root) {
    for (const browser of browsers) {
      const registered = await readRegistration(browser);
      if (!registered) continue;
      const [subfolder, filename, ...rest] = relative(root, registered).split('\\');
      if (subfolder && releaseName.test(subfolder) && filename?.toLowerCase() === `${browser}.json` && rest.length === 0) {
        await reg('delete', registryKey(browser), '/f');
      }
    }
  }
  if (release) {
    const entries = await readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && releaseName.test(entry.name)) {
        await rm(join(root, entry.name), { recursive: true, force: true });
      }
    }
    for (const filename of ['bridge.exe', 'active.json']) await rm(join(root, filename), { force: true });
  }
}

export async function diagnoseInstallation(ids: ExtensionIds, options: InstallerOptions = {}) {
  const plan = planInstallation(ids, options);
  const release = await activeRelease(installRoot(options));
  return Promise.all(plan.map(async item => {
    const expectedPath = release ? join(release, `${item.browser}.json`) : item.manifestPath;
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
      manifestExists: manifestStat?.isFile() ?? false, binaryExists: (await stat(binaryPath).catch(() => undefined))?.isFile() ?? false,
      registryKeyMatches: registered?.toLowerCase() === expectedPath.toLowerCase(), allowedIdsValid: valid };
  }));
}
