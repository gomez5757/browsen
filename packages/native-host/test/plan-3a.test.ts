import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { extractKit, verifyKit } from '../../cli-mcp/src/kit.js';
import { installNativeHost, recoverInstallation } from '../src/installer.js';
import * as windows from '../src/windows.js';

vi.mock(import('node:fs/promises'), async load => {
  const fs = await load();
  return { ...fs, rename: vi.fn(fs.rename) };
});

const zipModule = '../../../scripts/release/zip.mjs';
const { zip }: { zip: (files: Map<string, Buffer>) => Buffer } = await import(zipModule);
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const helper = 'node_modules/@browsen/native-host/bridge.exe';
const paths = ['cli/dist/bin.js', 'cli/dist/daemon.js', 'node_modules/@browsen/native-host/dist/index.js',
  'node_modules/@browsen/native-host/dist/host-main.js', 'extensions/chrome/manifest.json',
  'extensions/firefox/manifest.json', 'datos/ñ y 漢字.txt',
  ...(process.platform === 'win32' ? ['browsen.cmd', 'node.exe', helper] : ['browsen', 'node'])];

function fixture(extra: string[] = [], version = '0.15.0') {
  const files = new Map([...paths, ...extra].map(name => [name, Buffer.from(name)] as const));
  const entries = [...files].map(([path, data]) => ({ path, size: data.length, sha256: sha(data) }));
  files.set('manifest.json', Buffer.from(JSON.stringify({
    format: 1, version, platform: process.platform, arch: process.arch, entries,
  })));
  return zip(files);
}

it('fails closed on a wrong digest or incompatible release', () => {
  expect(() => verifyKit(fixture(), '0'.repeat(64))).toThrow(/SHA-256/);
  const bytes = fixture([], '9');
  expect(() => verifyKit(bytes, sha(bytes))).toThrow(/Incompatible/);
});

it.each(['../escape', '/absolute', 'C:/path', 'CLI/dist/BIN.js', 'a\\b', 'aux.txt'])('rejects %s', path => {
  const bytes = fixture([path]);
  expect(() => verifyKit(bytes, sha(bytes))).toThrow(/Unsafe/);
});

it('rejects symlinks and oversized expansion before inflating', () => {
  const bytes = fixture();
  const central = bytes.readUInt32LE(bytes.length - 6);
  bytes.writeUInt16LE(0o120777, central + 40);
  expect(() => verifyKit(bytes, sha(bytes))).toThrow(/ZIP/);
  bytes.writeUInt16LE(0, central + 40);
  bytes.writeUInt32LE(0xffffffff, central + 24);
  bytes.writeUInt32LE(0xffffffff, 22);
  expect(() => verifyKit(bytes, sha(bytes))).toThrow(/expansion/);
});

let root: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(rename).mockReset();
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
  root = undefined;
});

async function prepare() {
  root = await mkdtemp(join(tmpdir(), 'kit prueba ñ-'));
  const archive = join(root, 'kit.zip');
  const bytes = fixture();
  await writeFile(archive, bytes);
  return { root, dir: await extractKit(archive, sha(bytes), root) };
}

it('extracts Unicode filenames into a private sibling version', async () => {
  const { dir } = await prepare();
  expect(await readFile(join(dir, 'datos/ñ y 漢字.txt'), 'utf8')).toBe('datos/ñ y 漢字.txt');
});

it.skipIf(process.platform !== 'win32')('uses the prepared helper and rolls back a failed commit', async () => {
  const { root: workspace, dir } = await prepare();
  const root = join(workspace, 'Browsen');
  await windows.compileWindowsHelper(join(dir, helper));
  await copyFile(process.execPath, join(dir, 'node.exe'));
  const compiler = vi.spyOn(windows, 'compileWindowsHelper').mockRejectedValue(new Error('no compiler'));
  const options = { root, kit: { dir, channel: 'stable' } };
  const ids = { chrome: 'a'.repeat(32) };
  const [first] = await installNativeHost(ids, options);
  const base = join(root, 'native-host');
  const active = join(base, 'active.json');
  const stable = join(base, 'extensions-stable/chrome/manifest.json');
  const before = await Promise.all([active, stable, first!.manifestPath].map(path => readFile(path, 'utf8')));
  await writeFile(join(dir, 'extensions/chrome/manifest.json'), 'new');
  const fs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  vi.mocked(rename).mockImplementation(async (from, to) => {
    if (to === active) throw new Error('commit failed');
    return fs.rename(from, to);
  });
  await expect(installNativeHost(ids, options)).rejects.toThrow('commit failed');
  expect(compiler).not.toHaveBeenCalled();
  expect(await Promise.all([active, stable, first!.manifestPath].map(path => readFile(path, 'utf8')))).toEqual(before);
  await windows.runHelper(await windows.windowsHelperPath(root), 'acl', 'create', root);
}, 45000);

it('recovers interrupted directory promotion and tolerates repeated recovery', async () => {
  const { root } = await prepare();
  const base = join(root, 'native-host');
  const release = join(base, 'release-abc');
  await mkdir(join(release, 'previous'), { recursive: true });
  await writeFile(join(release, 'previous/version'), 'old');
  await mkdir(join(base, 'extensions-stable'));
  await writeFile(join(base, 'activation.json'), JSON.stringify({
    release: 'release-abc', channel: 'stable', old: {}, registry: false,
  }));
  await recoverInstallation({ root });
  await recoverInstallation({ root });
  expect(await readFile(join(base, 'extensions-stable/version'), 'utf8')).toBe('old');
});
