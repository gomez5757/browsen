import { execFile, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);

export function defaultRoot(): string {
  if (!process.env.LOCALAPPDATA) throw new Error('LOCALAPPDATA is required');
  return join(process.env.LOCALAPPDATA, 'Browsen');
}

export const releaseName = /^release-[a-z0-9]+$/i;

export async function activeRelease(root: string): Promise<string | undefined> {
  try {
    const { release } = JSON.parse(await readFile(join(root, 'active.json'), 'utf8'));
    if (typeof release !== 'string' || !releaseName.test(release)) throw new Error('Invalid active release');
    return join(root, release);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function windowsHelperPath(root: string): Promise<string> {
  if (process.env.BROWSEN_WINDOWS_HELPER) return process.env.BROWSEN_WINDOWS_HELPER;
  const installRoot = join(root, 'native-host');
  return join(await activeRelease(installRoot) ?? installRoot, 'bridge.exe');
}

export async function compileWindowsHelper(target: string): Promise<void> {
  if (process.platform !== 'win32') throw new Error('Windows helper requires Windows');
  const compiler = join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe');
  const source = fileURLToPath(new URL('../windows/Bridge.cs', import.meta.url));
  await exec(compiler, ['/nologo', '/target:exe', '/optimize+', `/out:${target}`, source], { windowsHide: true });
}

export async function runHelper(path: string, ...args: string[]): Promise<string> {
  const result = await exec(path, args, { windowsHide: true, timeout: 5000 });
  return result.stdout.trim();
}

export function spawnHelper(path: string, args: string[], environment = process.env) {
  const child = spawn(path, args, { windowsHide: true, env: environment });
  child.stderr.resume();
  // The caller observes startup/transport failures via exit and the protocol stream.
  child.on('error', () => child.stdout.destroy());
  child.stdin.on('error', () => child.stdout.destroy());
  return child;
}
