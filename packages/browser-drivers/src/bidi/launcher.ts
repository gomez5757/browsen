import { execFile } from 'node:child_process';
import { readFile, stat, lstat, open } from 'node:fs/promises';
import { isAbsolute, dirname, join, basename } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export interface FirefoxInstallation {
  executable: string;
  version: string;
  firefox160OrNewer: boolean;
}

export function isFirefox160OrNewer(version: string): boolean {
  const match = /^(\d+)(?:\.\d+){0,3}(?:esr|[ab]\d+)?$/i.exec(version.trim());
  return match !== null && Number(match[1]) >= 160;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export async function detectFirefox(executable?: string): Promise<FirefoxInstallation | undefined> {
  const candidates: string[] = [];
  if (executable !== undefined) candidates.push(executable);
  else if (process.platform === 'win32') {
    for (const hive of ['HKCU', 'HKLM']) {
      for (const view of ['/reg:64', '/reg:32']) {
        const { stdout } = await exec('reg.exe', ['query',
          hive + '\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\firefox.exe', '/ve', view],
          { windowsHide: true, timeout: 3000 }).catch(() => ({ stdout: '' }));
        const path = /\bREG_SZ\s+([^\r\n]+)/i.exec(stdout)?.[1]?.trim().replace(/^"|"$/g, '');
        if (path) candidates.push(path);
      }
    }
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (base) candidates.push(join(base, 'Mozilla Firefox', 'firefox.exe'));
    }
  }
  for (const path of new Set(candidates)) {
    if (!isAbsolute(path) || basename(path).toLowerCase() !== 'firefox.exe') continue;
    try {
      if (!(await stat(path)).isFile()) continue;
      const ini = await readFile(join(dirname(path), 'application.ini'), 'utf8');
      const app = /^\[App\][^\S\r\n]*\r?\n([^[]*)/im.exec(ini)?.[1];
      const version = app && /^Version=([^\r\n]+)$/im.exec(app)?.[1]?.trim();
      if (version && /^Name=Firefox[^\S\r\n]*$/im.test(app)) {
        return { executable: path, version, firefox160OrNewer: isFirefox160OrNewer(version) };
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
}

export async function assertFirefoxProfileUnlocked(profilePath: string): Promise<void> {
  if (!isAbsolute(profilePath) || !(await stat(profilePath)).isDirectory()) {
    throw new Error('Firefox requires an explicit existing profile directory');
  }
  for (const name of ['parent.lock', '.parentlock', 'lock']) {
    const path = join(profilePath, name);
    try {
      const marker = await lstat(path);
      if (process.platform === 'win32' && name === 'parent.lock' && marker.isFile()) {
        // Firefox retains this file after shutdown on Windows and opens it without sharing while running.
        const handle = await open(path, 'r');
        await handle.close();
        continue;
      }
    } catch (error) {
      if (missing(error)) continue;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EBUSY' && code !== 'EPERM' && code !== 'EACCES') throw error;
    }
    throw new Error('Firefox profile is locked; close it or select a separate profile');
  }
}

export interface FirefoxLaunchCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly endpoint: string;
}

export async function buildFirefoxLaunchCommand(options: {
  installation: FirefoxInstallation;
  profilePath: string;
  consentGranted: boolean;
  port: number;
}): Promise<FirefoxLaunchCommand> {
  const { installation, profilePath, port } = options;
  if (options.consentGranted !== true) throw new Error('Firefox BiDi requires explicit launch consent');
  if (!isAbsolute(installation.executable) || basename(installation.executable).toLowerCase() !== 'firefox.exe') {
    throw new Error('An explicit Firefox executable is required');
  }
  if (!isFirefox160OrNewer(installation.version)) throw new Error('Browsen BiDi requires Firefox 160 or later');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Invalid Firefox BiDi port');
  await assertFirefoxProfileUnlocked(profilePath);
  // Execute the argv directly, and wait for the new process to announce its endpoint.
  return { executable: installation.executable, args: [
    '--new-instance', '--profile', profilePath, '--remote-debugging-port', String(port),
  ], endpoint: 'ws://127.0.0.1:' + port + '/session' };
}

export interface FirefoxRequestPolicy {
  tabId: number;
  trackerDomains: readonly string[];
  readOnly: boolean;
  grantedPermissions: readonly string[];
}

/** Blocking listener for a consented, host-permission-scoped Firefox webRequest registration. */
export function createFirefoxRequestFilter(policy: FirefoxRequestPolicy) {
  const { tabId, readOnly, grantedPermissions } = policy;
  if (!Number.isSafeInteger(tabId) || tabId < 0 ||
      !['webRequest', 'webRequestBlocking'].every(permission => grantedPermissions.includes(permission))) {
    throw new Error('A Firefox tab and both webRequest permissions are required');
  }
  const domains = policy.trackerDomains.map(domain => {
    const host = domain.trim().toLowerCase().replace(/\.$/, '');
    if (!/^(?:[a-z0-9-]+\.)+[a-z0-9-]+$/.test(host)) throw new Error('Invalid tracker domain');
    return host;
  });
  return (request: { tabId: number; url: string; method: string }): { cancel: true } | undefined => {
    if (request.tabId !== tabId) return;
    const url = URL.parse(request.url);
    if (!url || !['http:', 'https:'].includes(url.protocol)) return;
    const host = url.hostname.replace(/\.$/, '');
    if ((readOnly && !['GET', 'HEAD', 'OPTIONS'].includes(request.method.toUpperCase())) ||
        domains.some(domain => host === domain || host.endsWith('.' + domain))) {
      return { cancel: true };
    }
  };
}
