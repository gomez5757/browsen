import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import * as host from '../src/index.js';
import { compileWindowsHelper, runHelper } from '../src/windows.js';

const children = vi.hoisted(() => [] as ChildProcess[]);
vi.mock(import('node:child_process'), async original => {
  const child = await original();
  return { ...child, spawn: new Proxy(child.spawn, {
    apply(target, self, args) {
      const result = Reflect.apply(target, self, args);
      if (args[1]?.[1] === 'daemon') children.push(result);
      return result;
    },
  }) };
});

const home = "/Users/Jo sé d'Ávila";
const ids = { chrome: 'a'.repeat(32), chromium: 'b'.repeat(32), brave: 'c'.repeat(32),
  edge: 'd'.repeat(32), firefox: 'native@browsen.example' };

it.each(['linux', 'darwin'] as const)('uses exact %s user manifests', platform => {
  const vendors = platform === 'linux'
    ? ['google-chrome', 'chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge', '']
    : ['Google/Chrome', 'Chromium', 'BraveSoftware/Brave-Browser', 'Microsoft Edge', 'Mozilla'];
  const prefix = home + (platform === 'linux' ? '/.config/' : '/Library/Application Support/');
  (Object.keys(ids) as Array<keyof typeof ids>).forEach((browser, i) => {
    const dir = vendors[i] ? prefix + vendors[i] + '/NativeMessagingHosts' : home + '/.mozilla/native-messaging-hosts';
    expect(host.manifestLocation(browser, platform, home)).toBe(dir + '/com.browsen.native_host.json');
    const path = home + '/.browsen/native-host/browsen-host';
    expect(host.manifest(browser, ids[browser], path)).toEqual({
      name: host.HOST_NAME, description: 'Browsen Native Messaging Host', path, type: 'stdio',
      ...(browser === 'firefox' ? { allowed_extensions: [ids.firefox] }
        : { allowed_origins: ['chrome-extension://' + ids[browser] + '/'] }),
    });
  });
  expect(() => host.manifestLocation('chrome', platform, 'relative')).toThrow();
  expect(() => host.posixLauncher('node', '/entry')).toThrow();
  expect(host.posixLauncher(home + '/node', '/entry')).toContain("d'\\''Ávila");
});

it('identifies confined browser installations independently', () => {
  expect(host.detectConfinement('chromium', 'linux', {}, p => p === '/snap/bin/chromium')).toBe('Snap');
  expect(host.detectConfinement('firefox', 'linux', { FLATPAK_ID: 'org.mozilla.firefox' }, () => false)).toBe('Flatpak');
  expect(host.detectConfinement('edge', 'linux', { SNAP_NAME: 'chromium' }, () => false)).toBeUndefined();
});

it.skipIf(process.platform === 'win32')('publishes private manifests and executable, and removes only owned files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'b4 á-'));
  try {
    const plan = await host.installNativeHost(ids, { root });
    expect(plan).toHaveLength(5);
    for (const item of plan) {
      const mode = async (path: string) => (await stat(path)).mode & 0o777;
      expect(await mode(item.binaryPath)).toBe(0o700);
      expect(await mode(dirname(item.manifestPath))).toBe(0o700);
      expect(await mode(item.manifestPath)).toBe(0o600);
      expect(JSON.parse(await readFile(item.manifestPath, 'utf8'))).toEqual({
        name: host.HOST_NAME, description: expect.any(String), type: 'stdio', path: item.binaryPath,
        ...(item.browser === 'firefox' ? { allowed_extensions: [ids.firefox] }
          : { allowed_origins: ['chrome-extension://' + ids[item.browser] + '/'] }),
      });
    }
    await host.uninstallNativeHost({ root });
    for (const item of plan) await expect(stat(item.manifestPath)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30000);

it('serializes competing starts and negotiates two local handshakes with one live daemon', async () => {
  const base = await mkdtemp(join(tmpdir(), 'b4-'));
  const windows = process.platform === 'win32';
  const root = join(base, windows ? 'Browsen' : '.browsen');
  const peers: Array<{ close(): void }> = [];
  try {
    vi.stubEnv(windows ? 'LOCALAPPDATA' : 'HOME', base);
    vi.stubEnv('BROWSEN_NO_AUTOSTART', '0');
    vi.stubEnv('BROWSEN_BRIDGE_NAMESPACE', 'plan4d-' + randomUUID());
    if (windows) {
      const helper = join(base, 'bridge.exe');
      await compileWindowsHelper(helper);
      await runHelper(helper, 'acl', 'create', root);
      vi.stubEnv('BROWSEN_WINDOWS_HELPER', helper);
    } else {
      const { mkdir } = await import('node:fs/promises');
      await mkdir(root, { mode: 0o700 });
    }
    const cli = await import('../../cli-mcp/dist/bridge.js');
    const start = async () => {
      const peer = await cli.ensureDaemonStarted(host, 'strict_read');
      if (!peer) throw new Error('Daemon did not start');
      peers.push(peer);
      expect((await cli.handshake(peer)).ok).toBe(true);
    };
    const results = await Promise.allSettled([start(), start()]);
    for (const result of results) if (result.status === 'rejected') throw result.reason;
    expect(children).toHaveLength(1);
    const lock = JSON.parse(await readFile(join(root, 'bridge.lock'), 'utf8'));
    expect(lock.pid).toBe(children[0]!.pid);
    expect(process.kill(lock.pid, 0)).toBe(true);
  } finally {
    for (const peer of peers) peer.close();
    for (const child of children) {
      if (child.exitCode !== null || child.signalCode !== null) continue;
      const exited = once(child, 'exit');
      child.ref();
      child.kill();
      await exited;
    }
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true, maxRetries: 5 });
  }
}, 30000);
