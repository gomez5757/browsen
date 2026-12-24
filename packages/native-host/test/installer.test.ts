import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HandshakeRequestSchema, negotiateCapabilities } from '@browsen/core-protocol';
import { diagnoseInstallation, HOST_NAME, installNativeHost, sameManifest, uninstallNativeHost } from '../src/installer.js';
import { readFrames, writeFrame } from '../src/native-stdio.js';
import { startBridge } from '../src/transport.js';
import { windowsHelperPath } from '../src/windows.js';

const registry = vi.hoisted(() => ({ values: undefined as Map<string, string> | undefined }));

vi.mock(import('node:child_process'), async importOriginal => {
  const child = await importOriginal();
  const { promisify } = await import('node:util');
  const realExec = promisify(child.execFile);
  const execFile = child.execFile.bind(child);
  return { ...child, execFile: Object.assign(execFile, {
    [promisify.custom]: async (file: string, args: string[], options: { env?: NodeJS.ProcessEnv }) => {
      const values = registry.values;
      if (values && basename(file) === 'powershell.exe') {
        const key = `HKCU\\${options.env?.BROWSEN_REGISTRY_SUBKEY}`;
        const value = values.get(key);
        return { stdout: value === undefined ? '' : `1${value}`, stderr: '' };
      }
      if (values && basename(file) === 'reg.exe') {
        const [action, key] = args;
        if (key === undefined) throw new Error('Missing registry key');
        if (action === 'add') {
          const value = args[args.indexOf('/d') + 1];
          if (value === undefined) throw new Error('Missing registry value');
          values.set(key, value);
        } else if (action === 'delete') values.delete(key);
        else throw new Error('Unexpected registry operation');
        return { stdout: '', stderr: '' };
      }
      return realExec(file, args, options);
    },
  }) };
});

vi.mock(import('node:fs/promises'), async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, open: vi.fn(fs.open), rename: vi.fn(fs.rename) };
});

const ids = { chrome: 'a'.repeat(32), brave: 'b'.repeat(32), edge: 'e'.repeat(32), firefox: 'bridge@browsen.example' };
let root: string;
beforeEach(async () => { root = join(await mkdtemp(join(tmpdir(), 'browsen instalación-')), 'Browsen'); });
afterEach(async () => { await rm(join(root, '..'), { recursive: true, force: true, maxRetries: 5 }); });

describe('native host installer', () => {
  it.skipIf(process.platform !== 'win32')('serializes a second install through the first install rollback', async () => {
    const activePath = join(root, 'native-host', 'active.json');
    const lockPath = join(root, 'native-host', 'install.lock');
    const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
    let activationReached!: () => void;
    let failActivation!: () => void;
    let contended!: () => void;
    const atActivation = new Promise<void>(resolve => { activationReached = resolve; });
    const failFirst = new Promise<void>(resolve => { failActivation = resolve; });
    const contention = new Promise<void>(resolve => { contended = resolve; });
    let firstActivation = true;
    vi.mocked(rename).mockImplementation(async (source, target) => {
      if (target !== activePath || !firstActivation) return fs.rename(source, target);
      firstActivation = false;
      activationReached();
      await failFirst;
      throw new Error('First activation failed');
    });
    vi.mocked(open).mockImplementation(async (path, flags, mode) => {
      try { return await fs.open(path, flags, mode); }
      catch (error) {
        if (path === lockPath && (error as NodeJS.ErrnoException).code === 'EEXIST') contended();
        throw error;
      }
    });
    registry.values = new Map();
    vi.stubEnv('LOCALAPPDATA', dirname(root));
    const first = installNativeHost(ids).catch((error: unknown) => error);
    let second: ReturnType<typeof installNativeHost> | undefined;
    try {
      await Promise.race([atActivation, first.then(error => { throw error; })]);
      second = installNativeHost({ ...ids, chrome: 'c'.repeat(32) });
      await Promise.race([contention, second]);
      failActivation();
      expect(await first).toEqual(new Error('First activation failed'));
      const installed = await second;
      expect(registry.values).toEqual(new Map(installed.map(item => [item.registryKey, item.manifestPath])));
      expect(JSON.parse(await readFile(activePath, 'utf8'))).toEqual({ release: basename(dirname(installed[0]!.binaryPath)) });
    } finally {
      failActivation();
      await Promise.allSettled([first, second]);
      vi.mocked(open).mockImplementation(fs.open);
      vi.mocked(rename).mockImplementation(fs.rename);
      vi.unstubAllEnvs();
      registry.values = undefined;
    }
  }, 45000);

  it('plans exact IDs and per-user registrations without writing files', async () => {
    const plan = await installNativeHost(ids, { root, dryRun: true });
    expect(plan.map(item => item.browser)).toEqual(['chrome', 'brave', 'edge', 'firefox']);
    for (const item of plan) {
      expect(item.manifest).toEqual({ name: HOST_NAME, description: expect.any(String), path: item.binaryPath, type: 'stdio',
        ...(item.browser === 'firefox' ? { allowed_extensions: [ids.firefox] }
          : { allowed_origins: [`chrome-extension://${ids[item.browser]}/`] }) });
      expect(item.registryKey).toMatch(/^HKCU\\Software\\.+\\NativeMessagingHosts\\com\.browsen\.native_host$/);
    }
    expect(await readdir(join(root, '..'))).toEqual([]);
    await expect(installNativeHost({ ...ids, firefox: '*@browsen.example' }, { root, dryRun: true })).rejects.toThrow(/Invalid/);
    await expect(installNativeHost({ ...ids, chrome: '*' }, { root, dryRun: true })).rejects.toThrow(/Invalid/);
    // Only the browsers given are registered, so a Chrome-only setup needs no placeholder IDs.
    const chromeOnly = await installNativeHost({ chrome: ids.chrome, firefox: ids.firefox }, { root, dryRun: true });
    expect(chromeOnly.map(item => item.browser)).toEqual(['chrome', 'firefox']);
    await expect(installNativeHost({}, { root, dryRun: true })).rejects.toThrow(/at least one/);
  });

  it.skipIf(process.platform !== 'win32')('installs and diagnoses four actual manifests in an isolated root', async () => {
    const namespace = `test-${randomUUID().slice(0, 12)}`;
    const plan = await installNativeHost(ids, { root });
    const release = dirname(plan[0]!.binaryPath);
    expect(await windowsHelperPath(root)).toBe(join(release, 'bridge.exe'));
    // Use this checkout's source for the launcher test even when the local dist predates it.
    const source = new URL('../src/', import.meta.url);
    for (const name of await readdir(source)) {
      if (!name.endsWith('.ts')) continue;
      const { outputText } = ts.transpileModule(await readFile(new URL(name, source), 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
      });
      await writeFile(join(release, 'dist', name.replace(/\.ts$/, '.js')), outputText);
    }
    for (const item of plan) expect(JSON.parse(await readFile(item.manifestPath, 'utf8'))).toEqual(item.manifest);
    const diagnosis = await diagnoseInstallation(ids, { root });
    for (const item of diagnosis) expect(item).toMatchObject({ manifestExists: true, binaryExists: true,
      registryKeyMatches: false, allowedIdsValid: true });
    const hello = { minVersion: 1, maxVersion: 2, capabilities: { features: [], security: [] } };
    const bridge = await startBridge(async peer => {
      const first = await peer.messages.next();
      await peer.send(negotiateCapabilities(HandshakeRequestSchema.parse(first.value), hello));
      for await (const message of peer.messages) await peer.send(message);
    }, { root, namespace });
    const launcher = spawn(plan[0]!.binaryPath, [], {
      env: { ...process.env, LOCALAPPDATA: join(root, '..'), BROWSEN_BRIDGE_NAMESPACE: namespace },
      windowsHide: true,
    });
    const closed = once(launcher, 'close');
    launcher.stderr.resume();
    const closeInput = setTimeout(() => launcher.stdin.end(), 20_000);
    const killLauncher = setTimeout(() => launcher.kill(), 25_000);
    try {
      const browser = readFrames(launcher.stdout);
      await writeFrame(launcher.stdin, hello);
      expect(await browser.next()).toMatchObject({ value: { ok: true, version: 2 } });
      await writeFrame(launcher.stdin, { data: 'ñ🦊' });
      expect(await browser.next()).toMatchObject({ value: { data: 'ñ🦊' } });
      launcher.stdin.end();
      expect(await closed).toEqual([0, null]);
    } finally {
      launcher.stdin.end();
      try {
        await closed;
      } finally {
        clearTimeout(closeInput);
        clearTimeout(killLauncher);
        await bridge.close();
      }
    }
    const firefox = plan.find(item => item.browser === 'firefox')!;
    await writeFile(firefox.manifestPath, JSON.stringify({ ...firefox.manifest, allowed_extensions: ['*'] }));
    expect((await diagnoseInstallation(ids, { root })).find(item => item.browser === 'firefox')?.allowedIdsValid).toBe(false);
    await uninstallNativeHost({ root, dryRun: true });
    expect(await readFile(firefox.manifestPath, 'utf8')).toContain('*');
    await uninstallNativeHost({ root });
    expect((await diagnoseInstallation(ids, { root })).every(item => !item.manifestExists && !item.binaryExists)).toBe(true);
  }, 45000);

  it.skipIf(process.platform !== 'win32')('keeps the browsers it had when another one is added', async () => {
    await installNativeHost({ chrome: 'a'.repeat(32) }, { root });
    const added = await installNativeHost({ brave: 'b'.repeat(32) }, { root });
    expect(added.map(item => item.browser)).toEqual(['brave']);
    const both = await diagnoseInstallation({ chrome: 'a'.repeat(32), brave: 'b'.repeat(32) }, { root });
    expect(both).toMatchObject([{ manifestExists: true, allowedIdsValid: true }, { manifestExists: true, allowedIdsValid: true }]);
  }, 45_000);

  // Found by the tester on 2026-12-24: every install left 9 MB behind.
  it('keeps the active release and the one before, and drops the older ones', async () => {
    const releases = async () => (await readdir(join(root, 'native-host'))).filter(name => /release-/.test(name));
    for (const id of ['a', 'b', 'c', 'd']) await installNativeHost({ chrome: id.repeat(32) }, { root });
    expect(await releases()).toHaveLength(2);
    expect(await diagnoseInstallation({ chrome: 'd'.repeat(32) }, { root })).toMatchObject([{ manifestExists: true, allowedIdsValid: true }]);
  }, 60_000);

  it.skipIf(process.platform !== 'win32')('preserves the prior manifests, IDs and helper if activation fails', async () => {
    const previous = await installNativeHost(ids, { root });
    const installDir = join(root, 'native-host');
    const activePath = join(installDir, 'active.json');
    const active = await readFile(activePath, 'utf8');
    const helper = await windowsHelperPath(root);
    const previousFiles = await readdir(installDir);
    const helperBytes = await readFile(helper);
    const registrations = new Map(previous.slice(0, -1).map(item => [item.registryKey, item.manifestPath]));
    registry.values = new Map(registrations);
    vi.stubEnv('LOCALAPPDATA', dirname(root));
    const realRename = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')).rename;
    vi.mocked(rename).mockImplementation(async (source, target) => {
      if (target !== activePath) return realRename(source, target);
      expect(registry.values?.size).toBe(4);
      for (const item of previous) expect(registry.values?.get(item.registryKey)).not.toBe(item.manifestPath);
      throw new Error('Activation failed');
    });
    try {
      await expect(installNativeHost({ ...ids, chrome: 'c'.repeat(32) })).rejects.toThrow('Activation failed');
      expect(registry.values).toEqual(registrations);
    } finally {
      vi.mocked(rename).mockImplementation(realRename);
      vi.unstubAllEnvs();
      registry.values = undefined;
    }
    expect(await readdir(installDir)).toEqual(previousFiles);
    expect(await readFile(activePath, 'utf8')).toBe(active);
    expect(await windowsHelperPath(root)).toBe(helper);
    expect((await readFile(helper)).equals(helperBytes)).toBe(true);
    for (const item of previous) {
      expect(JSON.parse(await readFile(item.manifestPath, 'utf8'))).toEqual(item.manifest);
    }
    await uninstallNativeHost({ root });
  }, 45000);
});

it('recognizes its own manifest whatever the spacing, and no other', () => {
  const expected = { name: HOST_NAME, path: 'C:\\a.exe' };
  expect(sameManifest(JSON.stringify(expected), expected)).toBe(true);
  expect(sameManifest(JSON.stringify(expected, null, 2) + '\n', expected)).toBe(true);
  expect(sameManifest(JSON.stringify({ ...expected, path: 'C:\\b.exe' }), expected)).toBe(false);
  expect(sameManifest('{', expected)).toBe(false);
});
