import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { update } from '../src/update.js';

const zipModule = '../../../scripts/release/zip.mjs';
const { zip } = await import(zipModule);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const host = 'node_modules/@browsen/native-host';
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { force: true, recursive: true });
});

async function fixture() {
  const tmp = await mkdtemp(join(tmpdir(), 'browsen-update-zip-'));
  roots.push(tmp);
  const root = join(tmp, 'Browsen');
  const offline = join(tmp, 'runtime.zip');
  const installed = join(root, 'native-host');
  const old = join(installed, 'release-old');
  const active = join(installed, 'active.json');
  const stable = join(root, 'extension', 'manifest.json');
  const chrome = '{"version":"0.13.0","manifest_version":3}';
  const put = async (path: string, value: string | Buffer) => {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, value);
  };
  const files = new Map(Object.entries({
    'cli/dist/bin.js': 'cli', 'cli/dist/daemon.js': 'daemon', 'browsen.cmd': 'launcher', 'node.exe': 'node',
    [host + '/bridge.exe']: 'helper', [host + '/dist/index.js']: 'index',
    [host + '/dist/host-main.js']: 'host-main', [host + '/dist/transport.js']: 'transport',
    [host + '/package.json']: '{"name":"native-host"}',
    'node_modules/@browsen/core-protocol/package.json': '{}',
    'node_modules/@browsen/core-protocol/dist/index.js': 'core',
    'node_modules/zod/package.json': '{}', 'node_modules/zod/index.js': 'zod',
    'extensions/chrome/manifest.json': chrome, 'extensions/chrome/mv3/service-worker.js': 'worker',
    'extensions/firefox/manifest.json': '{"version":"1"}',
  }).map(([path, value]) => [path, Buffer.from(value)]));
  const entries = [...files].map(([path, data]) => ({ path, size: data.length, sha256: sha(data) }));
  files.set('manifest.json', Buffer.from(JSON.stringify({
    format: 1, version: '0.15.0', platform: 'win32', arch: process.arch, entries,
  })));
  const archive: Buffer = zip(files);
  await put(offline, archive);
  const ownership = '{"chrome":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}';
  const oldManifest = join(old, 'chrome.json');
  const register = vi.fn(async () => {});
  const lock = async <T>(_name: string, action: () => Promise<T>) => action();
  const install = async () => {
    await put(active, '{"release":"release-old"}');
    await put(oldManifest, '{"name":"com.browsen.native_host"}');
    await put(join(old, 'ownership.json'), ownership);
    await put(stable, 'original');
  };
  return { options: { root, offline, sha256: sha(archive), lock, register }, install, installed, active,
    stable, chrome, ownership, oldManifest, register, tmp };
}

it.skipIf(process.platform !== 'win32')('verifies the ZIP pin and simulates without creating an installation', async () => {
  const { options, tmp, register } = await fixture();
  await expect(update({ ...options, sha256: '0'.repeat(64), dryRun: true })).rejects.toThrow('Kit SHA-256 mismatch');
  expect(await update({ ...options, dryRun: true })).toEqual({ state: 'dry-run', version: '0.15.0' });
  expect(await readdir(tmp)).toEqual(['runtime.zip']);
  expect(register).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== 'win32')('maps the ZIP into the existing Windows host and stable Chrome extension', async () => {
  const { options, install, installed, active, stable, chrome, ownership, oldManifest, register } = await fixture();
  await install();
  expect(await update(options)).toEqual({ state: 'updated', version: '0.15.0' });
  const { release } = JSON.parse(await readFile(active, 'utf8'));
  const next = join(installed, release);
  expect(await readFile(join(next, 'bridge.exe'), 'utf8')).toBe('helper');
  expect(await readFile(join(next, 'browsen-host.exe'), 'utf8')).toBe('helper');
  expect(await readFile(join(next, 'node.exe'), 'utf8')).toBe('node');
  expect(await readFile(join(next, 'package.json'), 'utf8')).toBe('{"type":"module"}\n');
  expect(await readFile(join(next, 'dist', 'transport.js'), 'utf8')).toBe('transport');
  expect(await readFile(join(next, 'node_modules/@browsen/core-protocol/dist/index.js'), 'utf8')).toBe('core');
  expect(await readFile(join(next, 'node_modules/zod/index.js'), 'utf8')).toBe('zod');
  expect(await readFile(join(next, 'ownership.json'), 'utf8')).toBe(ownership);
  expect(await readFile(stable, 'utf8')).toBe(chrome);
  expect(await readFile(join(dirname(stable), 'mv3', 'service-worker.js'), 'utf8')).toBe('worker');
  expect(register).toHaveBeenCalledExactlyOnceWith('chrome', oldManifest, join(next, 'chrome.json'));
});

it.skipIf(process.platform !== 'win32')('rolls back ZIP publication when interrupted after activation', async () => {
  const { options, install, installed, active, stable, oldManifest, register } = await fixture();
  await install();
  await expect(update({ ...options, after: step => {
    if (step === 'active') throw new Error('test interruption');
  } })).rejects.toThrow('test interruption');
  expect(await readFile(active, 'utf8')).toBe('{"release":"release-old"}');
  expect(await readFile(stable, 'utf8')).toBe('original');
  expect(await readdir(installed)).toEqual(['active.json', 'release-old']);
  expect(register).toHaveBeenCalledTimes(2);
  expect(register).toHaveBeenLastCalledWith('chrome', expect.any(String), oldManifest);
});

it.skipIf(process.platform !== 'win32').each([
  ['native-host/release-old/runtime.json', 'no admite instalaciones por canal'],
  ['native-host/activation.json', 'activación del instalador pendiente'],
])('rejects updates over %s without changing registration', async (file, message) => {
  const { options, install, register, active, stable } = await fixture();
  await install();
  await writeFile(join(options.root, file), '{}');
  await expect(update(options)).rejects.toThrow(message);
  expect(await readFile(active, 'utf8')).toBe('{"release":"release-old"}');
  expect(await readFile(stable, 'utf8')).toBe('original');
  expect(register).not.toHaveBeenCalled();
});

it.skipIf(process.platform !== 'win32')('creates the stable extension folder on the first update and takes it back on failure', async () => {
  const { options, install, stable, chrome } = await fixture();
  await install();
  await rm(dirname(stable), { recursive: true });
  await expect(update({ ...options, after: step => {
    if (step === 'active') throw new Error('test interruption');
  } })).rejects.toThrow('test interruption');
  await expect(readFile(stable)).rejects.toThrow('ENOENT');
  expect(await update(options)).toEqual({ state: 'updated', version: '0.15.0', loadExtension: dirname(stable) });
  expect(await readFile(stable, 'utf8')).toBe(chrome);
});

it.skipIf(process.platform !== 'win32')('clears versions older than the one just replaced and says when the new one is older', async () => {
  const { options, install, installed, active } = await fixture();
  await install();
  const id = (c: string) => 'release-' + c.repeat(32);
  for (const [name, file] of [[id('a'), 'chrome.json'], [id('b'), 'brave.json']] as const) {
    await mkdir(join(installed, name));
    await writeFile(join(installed, name, file), '{}');
  }
  await mkdir(join(options.root, id('c') + '.previous'));
  await writeFile(active, '{"release":"release-old","version":"0.100.0"}');
  expect(await update(options)).toEqual({ state: 'updated', version: '0.15.0', olderThan: '0.100.0' });
  const left = await readdir(installed);
  // Brave was registered on its own and still points at that one.
  expect(left).toEqual(expect.arrayContaining(['release-old', id('b')]));
  expect(left).not.toContain(id('a'));
  expect(await readdir(options.root)).not.toContain(id('c') + '.previous');
});
