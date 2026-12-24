import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32, inflateRawSync } from 'node:zlib';

const maxArchive = 192 * 1024 ** 2;
const maxExpanded = 384 * 1024 ** 2;
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const host = 'node_modules/@browsen/native-host';
const windows = process.platform === 'win32';
const posixExecutables = new Set(['node', 'browsen']);

function check(value: unknown, message = 'Invalid runtime ZIP'): asserts value {
  if (!value) throw new Error(message);
}

// Accept the ZIP32 subset emitted by the release scripts. The POSIX kit adds
// regular executable file attributes only to its two root executables.
export function verifyKit(zip: Buffer, expectedSha256: string): Map<string, Buffer> {
  check(zip.length >= 22 && zip.length <= maxArchive, 'Kit size limit');
  check(sha(zip) === expectedSha256, 'Kit SHA-256 mismatch');
  const end = zip.length - 22;
  const count = zip.readUInt16LE(end + 10);
  const directory = zip.readUInt32LE(end + 16);
  check(zip.readUInt32LE(end) === 0x06054b50 && !zip.readUInt32LE(end + 4) &&
    count <= 8192 && count === zip.readUInt16LE(end + 8) && !zip.readUInt16LE(end + 20) &&
    directory + zip.readUInt32LE(end + 12) === end);
  const files = new Map<string, Buffer>();
  const names = new Set<string>();
  const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
  let local = 0, central = directory, total = 0;
  for (let i = 0; i < count; i++) {
    check(central + 46 <= end && local + 30 <= directory &&
      zip.readUInt32LE(central) === 0x02014b50 && zip.readUInt32LE(local) === 0x04034b50 &&
      zip.readUInt32LE(central + 42) === local && zip.readUInt32LE(local + 6) === 0x00080800 &&
      zip.subarray(central + 30, central + 38).every(byte => !byte) &&
      !zip.readUInt16LE(local + 28) &&
      zip.subarray(local + 4, local + 30).equals(zip.subarray(central + 6, central + 32)));
    const length = zip.readUInt16LE(local + 26);
    const start = local + 30 + length;
    const next = start + zip.readUInt32LE(local + 18);
    const size = zip.readUInt32LE(local + 22);
    total += size;
    check(total <= maxExpanded, 'Kit expansion limit');
    check(length <= 1024 && next <= directory && central + 46 + length <= end &&
      zip.subarray(local + 30, start).equals(zip.subarray(central + 46, central + 46 + length)));
    const path = decoder.decode(zip.subarray(local + 30, start));
    const madeBy = zip.readUInt16LE(central + 4);
    const attributes = zip.readUInt32LE(central + 38);
    check((madeBy === 20 && attributes === 0) ||
      (!windows && posixExecutables.has(path) && madeBy === 0x0314 && attributes === 0o100755 * 65536),
    'Invalid runtime ZIP. Invalid kit entry attributes: ' + path);
    const key = path.normalize('NFC').toUpperCase();
    check(!names.has(key) && path.split('/').every(part => part &&
      !/[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part) &&
      !/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part)), 'Unsafe or duplicate kit path');
    names.add(key);
    const bytes = inflateRawSync(zip.subarray(start, next), { maxOutputLength: size || 1 });
    check(bytes.length === size && crc32(bytes) === zip.readUInt32LE(local + 14));
    files.set(path, bytes);
    local = next;
    central += 46 + length;
  }
  check(local === directory && central === end);
  const manifest = files.get('manifest.json');
  check(manifest && manifest.length <= 4 * 1024 ** 2, 'Invalid kit manifest');
  const meta = JSON.parse(decoder.decode(manifest));
  check(meta.format === 1 && /^\d+\.\d+\.\d+$/.test(meta.version) && meta.platform === process.platform &&
    meta.arch === process.arch && Array.isArray(meta.entries) && meta.entries.length === count - 1,
  'Incompatible runtime kit');
  const remaining = new Set(files.keys());
  remaining.delete('manifest.json');
  for (const entry of meta.entries) {
    const data = files.get(entry.path);
    check(data && remaining.delete(entry.path) && data.length === entry.size &&
      sha(data) === entry.sha256, 'Kit entry digest mismatch: ' + entry.path);
  }
  for (const name of ['cli/dist/bin.js', 'cli/dist/daemon.js', host + '/dist/index.js',
    host + '/dist/host-main.js', 'extensions/chrome/manifest.json', 'extensions/firefox/manifest.json',
    ...(windows ? ['browsen.cmd', 'node.exe', host + '/bridge.exe'] : ['browsen', 'node'])]) {
    check(files.get(name)?.length, 'Missing kit component: ' + name);
  }
  return files;
}

async function privateVersion(parent: string) {
  if (!windows) return mkdtemp(join(parent, 'runtime-'));
  // mkdir mode bits do not restrict access on Windows. Set a protected DACL at creation.
  const dir = join(parent, 'runtime-' + randomUUID());
  const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
    '$acl = [Security.AccessControl.DirectorySecurity]::new()',
    '$acl.SetSecurityDescriptorSddlForm("O:${sid}D:P(A;OICI;FA;;;$sid)")',
    '[void][IO.Directory]::CreateDirectory($env:BROWSEN_VERSION_DIR, $acl)',
  ].join('; ');
  await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true, env: { ...process.env, BROWSEN_VERSION_DIR: dir },
  });
  return dir;
}

export async function readKit(archive: string, expectedSha256: string): Promise<Map<string, Buffer>> {
  const file = await open(archive, 'r');
  try {
    const info = await file.stat();
    check(info.isFile() && info.size <= maxArchive, 'Kit size limit');
    const data = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      check(bytesRead);
      offset += bytesRead;
    }
    return verifyKit(data, expectedSha256);
  } finally { await file.close(); }
}

export async function extractKit(archive: string, expectedSha256: string, root: string) {
  const files = await readKit(archive, expectedSha256);
  const parent = resolve(root, 'versions');
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const dir = await privateVersion(parent);
  try {
    for (const [name, data] of files) {
      const path = join(dir, name);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, data, { flag: 'wx', mode: !windows && posixExecutables.has(name) ? 0o700 : 0o600 });
    }
    return dir;
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

export async function installKit(archive: string, expectedSha256: string, root: string,
  ids: Partial<Record<'chrome' | 'brave' | 'edge' | 'firefox', string>>, channel = 'stable',
  sandboxRoot?: string) {
  check(/^[a-z][a-z0-9-]{0,31}$/.test(channel), 'Invalid extension channel');
  const dir = await extractKit(archive, expectedSha256, root);
  if (!windows) {
    // POSIX has no Windows native registration. One pointer promotes CLI and extensions together.
    const active = resolve(root, 'active-' + channel);
    const temporary = active + '.' + randomUUID();
    await symlink(dir, temporary, 'dir');
    try { await rename(temporary, active); }
    finally { await rm(temporary, { force: true }); }
    return { dir, extensions: join(active, 'extensions'), launcher: join(active, 'browsen') };
  }
  const installer = await import(pathToFileURL(join(dir, host, 'dist/index.js')).href);
  const plan = await installer.installNativeHost(ids, { root: sandboxRoot, kit: { dir, channel } });
  return { dir, plan, launcher: join(dir, 'browsen.cmd'),
    extensions: join(dirname(dirname(plan[0].binaryPath)), 'extensions-' + channel) };
}
