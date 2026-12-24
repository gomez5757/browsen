import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const release = '../../../scripts/release/zip.mjs';
const { zip } = await import(release);
const platform = process.platform;
const host = 'node_modules/@browsen/native-host';
const executableAttributes = 0o100755 * 65536;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

function fixture(platform: NodeJS.Platform) {
  const files = new Map([
    ...['cli/dist/bin.js', 'cli/dist/daemon.js', host + '/dist/index.js', host + '/dist/host-main.js',
      'extensions/chrome/manifest.json', 'extensions/firefox/manifest.json']
      .map(path => [path, Buffer.from('{}\n')] as const),
    ['node', Buffer.from('#!/bin/sh\nprintf "%s" "$2"\n')],
    ['browsen', Buffer.from('#!/bin/sh\nbase=$(dirname "$0")\nexec "$base/node" "$base/cli/dist/bin.js" "$@"\n')],
  ]);
  if (platform === 'win32') {
    for (const name of ['browsen.cmd', 'node.exe', host + '/bridge.exe']) files.set(name, Buffer.from('fixture'));
  }
  const entries = [...files].map(([path, bytes]) => ({ path, size: bytes.length, sha256: sha(bytes) }));
  files.set('manifest.json', Buffer.from(JSON.stringify({
    format: 1, version: '0.15.0', platform, arch: process.arch, entries,
  })));
  const archive: Buffer = zip(files);
  const central = new Map<string, number>();
  let cursor = archive.readUInt32LE(archive.length - 6);
  while (cursor < archive.length - 22) {
    const length = archive.readUInt16LE(cursor + 28);
    central.set(archive.toString('utf8', cursor + 46, cursor + 46 + length), cursor);
    cursor += 46 + length;
  }
  function attributes(name: string, value: number, madeBy = 0x0314) {
    const offset = central.get(name)!;
    archive.writeUInt16LE(madeBy, offset + 4);
    archive.writeUInt32LE(value, offset + 38);
  }
  if (platform !== 'win32') {
    attributes('node', executableAttributes);
    attributes('browsen', executableAttributes);
  }
  return { archive, attributes, central };
}

async function loadKit(platform: NodeJS.Platform) {
  vi.resetModules();
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }));
  return import('../src/kit.js');
}

afterEach(() => { vi.unstubAllGlobals(); });

it('verifies POSIX executable entries emitted by the runtime packager', async () => {
  const { verifyKit } = await loadKit('linux');
  const { archive, attributes } = fixture('linux');
  const files = verifyKit(archive, sha(archive));
  expect(files.get('browsen')?.toString()).toMatch(/^#!\/bin\/sh\n/);
  expect(files.get('node')?.toString()).toMatch(/^#!\/bin\/sh\n/);
  attributes('node', 0, 20);
  attributes('browsen', 0, 20);
  expect(verifyKit(archive, sha(archive))).toEqual(files);
});

it.each([
  ['node', 0o120777 * 65536, 0x0314],
  ['browsen', 0o104755 * 65536, 0x0314],
  ['node', executableAttributes + 0x10, 0x0314],
  ['node', executableAttributes, 20],
  ['node', 0, 0x0314],
  ['cli/dist/bin.js', executableAttributes, 0x0314],
])('rejects unsupported metadata on %s (%i, %i)', async (name, value, madeBy) => {
  const { verifyKit } = await loadKit('linux');
  const { archive, attributes } = fixture('linux');
  attributes(name, value, madeBy);
  expect(() => verifyKit(archive, sha(archive))).toThrow('Invalid kit entry attributes: ' + name);
});

it('rejects extra fields on a POSIX executable', async () => {
  const { verifyKit } = await loadKit('linux');
  const { archive, central } = fixture('linux');
  archive.writeUInt16LE(1, central.get('node')! + 30);
  expect(() => verifyKit(archive, sha(archive))).toThrow('Invalid runtime ZIP');
});

it('accepts a plain Windows kit and rejects Unix metadata in it', async () => {
  const { verifyKit } = await loadKit('win32');
  const { archive, attributes } = fixture('win32');
  expect(verifyKit(archive, sha(archive)).get('node.exe')).toBeDefined();
  attributes('node', executableAttributes);
  expect(() => verifyKit(archive, sha(archive))).toThrow('Invalid kit entry attributes: node');
});

it('reads and verifies the archive without extraction', async () => {
  const { readKit } = await loadKit('linux');
  const { archive } = fixture('linux');
  const root = await mkdtemp(join(tmpdir(), 'browsen-read-kit-'));
  try {
    const source = join(root, 'runtime.zip');
    await writeFile(source, archive);
    expect((await readKit(source, sha(archive))).get('browsen')).toBeDefined();
    await expect(readKit(source, '0'.repeat(64))).rejects.toThrow('Kit SHA-256 mismatch');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(platform === 'win32')('extracts private POSIX executables and launches the CLI wrapper', async () => {
  const { extractKit } = await import('../src/kit.js');
  const { archive } = fixture(platform);
  const root = await mkdtemp(join(tmpdir(), 'browsen-posix-kit-'));
  try {
    const source = join(root, 'runtime.zip');
    await writeFile(source, archive);
    const dir = await extractKit(source, sha(archive), root);
    for (const [name, mode] of [['browsen', 0o700], ['node', 0o700], ['cli', 0o700],
      ['cli/dist/bin.js', 0o600]] as const) {
      expect((await stat(join(dir, name))).mode & 0o777).toBe(mode);
    }
    expect(execFileSync(join(dir, 'browsen'), ['argument'], { encoding: 'utf8', windowsHide: true })).toBe('argument');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
