import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { diagnose } from '../src/doctor.js';
import { steps, update } from '../src/update.js';
import { errorHint } from '../src/error-hints.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, rename: vi.fn(fs.rename), writeFile: vi.fn(fs.writeFile) };
});

const hash = (data: string) => createHash('sha256').update(data).digest('hex');
const id = 'b'.repeat(32);
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(import.meta.dirname, '.update-'));
  dirs.push(root);
  const offline = join(root, 'kit');
  const host = join(root, 'native-host');
  const releaseDir = join(host, 'release-old');
  const active = join(host, 'active.json');
  const stable = join(root, 'extension', 'manifest.json');
  const put = async (path: string, value: string) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
  };
  await put(active, '{"release":"release-old"}');
  await put(stable, 'original');
  await put(join(root, 'panic.state'), 'active');
  await put(join(root, 'permissions.json'), 'restricted');
  const original = join(releaseDir, 'chrome.json');
  await put(original, JSON.stringify({ allowed_origins: [`chrome-extension://${id}/`] }));
  let registration = original;
  const register = async (_browser: string, _from: string, to: string) => { registration = to; };
  const lock = async <T>(_name: string, action: () => Promise<T>) => action();
  const files: Record<string, string> = {};
  for (const name of ['bridge.exe', 'browsen-host.exe', 'node.exe', 'dist/index.js', 'dist/transport.js', 'dist/host-main.js', 'package.json']) {
    await put(join(offline, 'native-host', name), name);
    files['native-host/' + name] = hash(name);
  }
  const manifest = '{"version":"0.15.0","manifest_version":3}';
  await put(join(offline, 'extension/manifest.json'), manifest);
  files['extension/manifest.json'] = hash(manifest);
  const kit = JSON.stringify({ version: '0.15.0', files });
  await put(join(offline, 'kit.json'), kit);
  const options = { root, offline, sha256: hash(kit), lock, register };
  const intact = async () => {
    expect(await readFile(active, 'utf8')).toBe('{"release":"release-old"}');
    expect(await readFile(stable, 'utf8')).toBe('original');
    expect(registration).toBe(original);
    expect(existsSync(original)).toBe(true);
    expect(existsSync(join(host, 'update.json'))).toBe(false);
    expect(await readFile(join(root, 'panic.state'), 'utf8')).toBe('active');
    expect(await readFile(join(root, 'permissions.json'), 'utf8')).toBe('restricted');
  };
  return { options, intact, releaseDir, active, stable, manifest, registration: () => registration };
}

it.each(steps)('rolls back after %s', async step => {
  const { options, intact } = await fixture();
  await expect(update({ ...options, after: current => { if (step === current) throw new Error(step); } })).rejects.toThrow(step);
  await intact();
});

it.each(['ENOSPC', 'EBUSY', 'EPERM'])('preserves active version on %s', async code => {
  const { options, intact } = await fixture();
  const failure = Object.assign(new Error(code), { code });
  await expect(update({ ...options, after: step => {
    if (code === 'ENOSPC' && step === 'publish-extension') vi.mocked(writeFile).mockRejectedValueOnce(failure);
    if (code !== 'ENOSPC' && step === 'save-extension') {
      // The next rename publishes the journal, then the stable directory.
      const real = vi.mocked(rename).getMockImplementation()!;
      vi.mocked(rename).mockImplementationOnce(real).mockRejectedValueOnce(failure);
    }
  } })).rejects.toMatchObject({ code });
  await intact();
});

it('recovers after process death without reverting secrets or clearing panic', async () => {
  const { options, intact } = await fixture();
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { update } from '${new URL('../dist/update.js', import.meta.url).href}';
    await update({ ...JSON.parse(process.argv[1]), lock: (_, run) => run(), register: async () => {},
      after(step) { if (step === 'active') process.exit(71); } });
  `, JSON.stringify(options)], { encoding: 'utf8' });
  expect(child.status, child.stderr).toBe(71);
  const secret = join(options.root, 'secret');
  await writeFile(secret, 'rotated');
  const resume = { root: options.root, lock: options.lock, register: options.register, resume: true };
  expect(await update(resume)).toEqual({ state: 'rolled-back' });
  expect(await update(resume)).toEqual({ state: 'idle' });
  expect(await readFile(secret, 'utf8')).toBe('rotated');
  await intact();
});

it('checks independent pin and payload before publication, including dry runs', async () => {
  const { options, intact, active, stable, manifest, registration } = await fixture();
  await expect(update({ root: options.root })).rejects.toThrow(/sha256/);
  await expect(update({ ...options, sha256: '0'.repeat(64) })).rejects.toThrow(/SHA-256/);
  await expect(update({ ...options, sha256: 'abc' })).rejects.toThrow('64 cifras');
  await expect(update({ ...options, sha256: options.sha256.toUpperCase(), dryRun: true })).resolves.toMatchObject({ state: 'dry-run' });
  expect(await update({ ...options, dryRun: true })).toMatchObject({ state: 'dry-run' });
  await intact();
  const file = join(options.offline, 'native-host', 'node.exe');
  await writeFile(file, 'changed');
  await expect(update(options)).rejects.toThrow(/SHA-256/);
  await intact();
  await writeFile(file, 'node.exe');
  expect(await update(options)).toMatchObject({ state: 'updated' });
  const { release } = JSON.parse(await readFile(active, 'utf8'));
  expect(registration()).toBe(join(options.root, 'native-host', release, 'chrome.json'));
  expect(await readFile(stable, 'utf8')).toBe(manifest);
});

it.each(['HOST_MISSING', 'EXTENSION_NOT_LOADED', 'ID_MISMATCH', 'PAIRING_REQUIRED', 'DAEMON_DOWN',
  'POLICY_BLOCKED', 'VERSION_INCOMPATIBLE', 'OK'])('doctor reports %s', async code => {
  const { releaseDir } = await fixture();
  const close = vi.fn();
  const load = async () => ({
    releaseDir, host: {
      diagnoseInstallation: async () => [{
        browser: 'chrome' as const, registryKeyMatches: true, binaryExists: code !== 'HOST_MISSING',
        manifestExists: true, allowedIdsValid: true,
      }],
      connectBridge: async () => {
        if (code === 'DAEMON_DOWN') throw new Error('Connection refused');
        if (code === 'POLICY_BLOCKED') throw Object.assign(new Error(), { code: 'EACCES' });
        if (code === 'PAIRING_REQUIRED') throw new Error('Bridge authentication failed');
        return { close, send: async () => {}, messages: (async function* () {})() };
      },
    },
  });
  const status = async () => {
    if (code === 'VERSION_INCOMPATIBLE') throw new Error('Handshake rejected (VERSION_MISMATCH).');
    return { connectedExtensions: 1, browsers: [code === 'EXTENSION_NOT_LOADED' ? 'edge' : 'chrome (Default)'], panicActive: false, pid: 1 };
  };
  expect(await diagnose('chrome', code === 'ID_MISMATCH' ? 'c'.repeat(32) : id, load, status)).toBe(code);
  if (code !== 'OK') expect(errorHint(code)).toBeTruthy();
});
