import { constants, realpath as portableRealpath } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { lstat, open, realpath, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, parse, relative, resolve, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const resolvePortablePath = promisify(portableRealpath);

function resolveVerifiedPath(path: string): Promise<string> {
  return realpath(path).catch((error: NodeJS.ErrnoException) => {
    // The Windows native resolver can reject a traversable ancestor under restricted directory grants.
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    return resolvePortablePath(path);
  });
}

export class VerifiedFileError extends Error {
  constructor(readonly code: 'INVALID_PATH' | 'TOO_LARGE' | 'FILE_UNAVAILABLE') {
    super(code);
  }
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function checkPath(path: string) {
  const parts = path.slice(parse(path).root.length).split(sep);
  if (parts.some(part => /^(?:\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.docker|\.pki|\.config\/gcloud|\.git|\.password-store|\.mozilla|keychains|\.netrc|\.npmrc|\.env(?:\..*)?)$/i.test(part)) ||
      /^\/(?:etc|proc|sys|dev|boot|root|private\/etc)(?:\/|$)/.test(path) ||
      /(?:^|\/)(?:\.config\/(?:gcloud|google-chrome|chromium)|library\/application support\/google\/chrome|appdata\/local\/(?:google\/chrome|microsoft\/edge)\/user data)(?:\/|$)/i.test(path.replaceAll('\\', '/')) ||
      (process.platform === 'win32' && (!/^[a-z]:\\/i.test(path) || /^[a-z]:\\(?:windows|programdata)(?:\\|$)/i.test(path) ||
        parts.some(part => /[:. ]$|:|^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part))))) {
    throw new VerifiedFileError('INVALID_PATH');
  }
}

const script = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$type = [System.Security.Principal.SecurityIdentifier]
$files = $env:BR_FILE.Split([char]124)
for ($i = 0; $i -lt $files.Count; $i++) { try {
$file = $files[$i]
if ($file -notmatch '^[A-Za-z]:' -or -not [IO.File]::Exists($file)) { throw 'file' }
foreach ($p in @($file, [IO.Path]::GetDirectoryName($file))) {
  if ($p -eq $file) { $acl = [IO.File]::GetAccessControl($p) }
  else { $acl = [IO.Directory]::GetAccessControl($p) }
  if ($acl.GetOwner($type).Value -notin @($sid.Value, 'S-1-5-32-544')) { throw 'owner' }
  foreach ($ace in $acl.GetAccessRules($true,$true,$type)) {
    if ($ace.AccessControlType -eq 'Allow' -and $ace.IdentityReference.Value -in @('S-1-1-0','S-1-5-11','S-1-5-32-545','S-1-5-32-546') -and ($ace.FileSystemRights -band 0xD0156)) { throw 'write' }
  }
  if ($env:BR_PRIVATE -eq '1' -and $p -eq $file) {
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','Allow'))
    [IO.File]::SetAccessControl($p, $acl)
  }
}
[Console]::Out.WriteLine("ok $i") } catch { } }
`;
const runAccessCheck = promisify(execFile);

/** Which of these files are safe. One PowerShell checks them all, without blocking the daemon. */
async function accessResults(paths: string[], privateFile: boolean): Promise<Set<number>> {
  try {
    const { stdout } = await runAccessCheck(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: 15000,
        env: { ...process.env, BR_FILE: paths.join('|'), BR_PRIVATE: privateFile ? '1' : '0' } });
    return new Set([...stdout.matchAll(/^ok (\d+)\r?$/gm)].map(match => Number(match[1])));
  } catch { return new Set(); }
}

const queued: { path: string; done: (ok: boolean) => void }[] = [];
let checking = false;
async function checkQueued() {
  if (checking) return;
  checking = true;
  while (queued.length) {
    const batch = queued.splice(0, 50);
    const safe = await accessResults(batch.map(item => item.path), false);
    batch.forEach((item, index) => item.done(safe.has(index)));
  }
  checking = false;
}

async function checkWindowsAccess(path: string, privateFile = false): Promise<void> {
  if (process.platform !== 'win32') return;
  // Reads that arrive while a check runs, such as listing recipes, share the next one.
  const ok = privateFile ? (await accessResults([path], true)).has(0) : await new Promise<boolean>(done => {
    queued.push({ path, done });
    void checkQueued();
  });
  if (!ok) throw new VerifiedFileError('INVALID_PATH');
}

async function inspectPath(path: string, directory = false): Promise<BigIntStats[]> {
  checkPath(path);
  const root = parse(path).root;
  const entries = [root];
  for (const segment of path.slice(root.length).split(sep)) {
    entries.push(resolve(entries.at(-1)!, segment));
  }
  const stats: BigIntStats[] = [];
  for (const [index, entry] of entries.entries()) {
    const info = await lstat(entry, { bigint: true });
    const leaf = !directory && index === entries.length - 1;
    const uid = process.getuid?.();
    if (uid !== undefined && ((info.uid !== BigInt(uid) && (leaf || info.uid !== 0n)) ||
        ((info.mode & 0o022n) && (leaf || !(info.mode & 0o1000n) || info.uid !== 0n)))) {
      throw new VerifiedFileError('INVALID_PATH');
    }
    if (info.isSymbolicLink() || (leaf ? !info.isFile() : !info.isDirectory()) ||
        relative(entry, await resolveVerifiedPath(entry)) !== '') {
      throw new VerifiedFileError('INVALID_PATH');
    }
    stats.push(info);
  }
  return stats;
}

// Windows may hand out 8.3 aliases such as RUNNER~1; spell each one out so the link check compares like with like.
async function expandShortNames(path: string): Promise<string> {
  if (process.platform !== 'win32' || !path.includes('~')) return path;
  let current = parse(path).root;
  for (const segment of path.slice(current.length).split(sep)) {
    let next = join(current, segment);
    if (segment.includes('~') && !(await lstat(next)).isSymbolicLink()) next = join(current, basename(await resolveVerifiedPath(next)));
    current = next;
  }
  return current;
}

async function openVerifiedFile(requested: string) {
  const path = await expandShortNames(requested);
  const before = await inspectPath(path);
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat({ bigint: true });
    if (info.nlink !== 1n) throw new VerifiedFileError('INVALID_PATH');
    await checkWindowsAccess(path);
    const after = await inspectPath(path);
    if (!info.isFile() || info.nlink !== 1n || !sameFile(info, before.at(-1)!) ||
        info.dev !== before.at(-2)!.dev || !before.every((entry, index) => sameFile(entry, after[index]!))) {
      throw new VerifiedFileError('INVALID_PATH');
    }
    return { handle, info, before, path };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function verifyRegularFile(path: string): Promise<void> {
  const { handle } = await openVerifiedFile(resolve(path));
  await handle.close();
}

export async function readVerifiedFile(path: string, maxBytes: number): Promise<Buffer> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid size limit');
  const { handle, info, before, path: canonical } = await openVerifiedFile(resolve(path));
  try {
    if (info.size > BigInt(maxBytes)) throw new VerifiedFileError('TOO_LARGE');
    const data = Buffer.alloc(Number(info.size));
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) throw new VerifiedFileError('FILE_UNAVAILABLE');
      offset += bytesRead;
    }
    const final = await handle.stat({ bigint: true });
    const after = await inspectPath(canonical);
    if (final.nlink !== 1n || !before.every((s, i) => sameFile(s, after[i]!))) throw new VerifiedFileError('INVALID_PATH');
    if (final.size > BigInt(maxBytes)) throw new VerifiedFileError('TOO_LARGE');
    if (final.size !== info.size || final.mtimeNs !== info.mtimeNs || final.ctimeNs !== info.ctimeNs) {
      throw new VerifiedFileError('FILE_UNAVAILABLE');
    }
    return data;
  } finally {
    await handle.close();
  }
}

const STREAM_CHUNK_BYTES = 1024 * 1024;

export async function copyVerifiedFile(
  srcPath: string,
  destPath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<bigint> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid size limit');
  const { handle: src, info, before, path: canonical } = await openVerifiedFile(resolve(srcPath));
  let dest: Awaited<ReturnType<typeof open>> | undefined;
  let completed = false;
  try {
    if (info.size > BigInt(maxBytes)) throw new VerifiedFileError('TOO_LARGE');
    dest = await open(destPath, 'wx', 0o600);
    const chunkSize = info.size === 0n ? 0 : Number(info.size < BigInt(STREAM_CHUNK_BYTES) ? info.size : BigInt(STREAM_CHUNK_BYTES));
    const buf = chunkSize > 0 ? Buffer.allocUnsafe(chunkSize) : Buffer.alloc(0);
    let offset = 0;
    while (BigInt(offset) < info.size) {
      if (signal?.aborted) throw new Error('CANCELLED');
      const remaining = info.size - BigInt(offset);
      const toRead = Number(remaining < BigInt(buf.length) ? remaining : BigInt(buf.length));
      const { bytesRead } = await src.read(buf, 0, toRead, offset);
      if (!bytesRead) throw new VerifiedFileError('FILE_UNAVAILABLE');
      let written = 0;
      while (written < bytesRead) {
        const result = await dest.write(buf, written, bytesRead - written, offset + written);
        if (!result.bytesWritten) throw new VerifiedFileError('FILE_UNAVAILABLE');
        written += result.bytesWritten;
      }
      offset += bytesRead;
      if (BigInt(offset) > BigInt(maxBytes)) throw new VerifiedFileError('TOO_LARGE');
    }
    const final = await src.stat({ bigint: true });
    const after = await inspectPath(canonical);
    if (final.nlink !== 1n || !before.every((s, i) => sameFile(s, after[i]!))) throw new VerifiedFileError('INVALID_PATH');
    if (final.size > BigInt(maxBytes)) throw new VerifiedFileError('TOO_LARGE');
    if (final.size !== info.size || final.mtimeNs !== info.mtimeNs || final.ctimeNs !== info.ctimeNs || BigInt(offset) !== info.size) {
      throw new VerifiedFileError('FILE_UNAVAILABLE');
    }
    completed = true;
    return info.size;
  } finally {
    await src.close();
    if (dest) {
      await dest.close();
      if (!completed) await unlink(destPath).catch(() => {});
    }
  }
}

export async function writeVerifiedFile(path: string, data: Buffer, maxBytes: number): Promise<void> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError('Invalid size limit');
  if (data.length > maxBytes) throw new VerifiedFileError('TOO_LARGE');
  const parent = await expandShortNames(dirname(resolve(path)));
  const target = join(parent, basename(resolve(path)));
  checkPath(target);
  const ancestors = await inspectPath(parent, true);
  async function stable() {
    const current = await inspectPath(parent, true);
    if (!ancestors.every((s, i) => sameFile(s, current[i]!))) throw new VerifiedFileError('INVALID_PATH');
  }
  const existing = await lstat(target, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  if (existing) await verifyRegularFile(target);
  await stable();
  const tmp = join(parent, '.' + randomUUID() + '.tmp');
  const handle = await open(tmp, 'wx', 0o600);
  let published = false;
  const created = await handle.stat({ bigint: true });
  async function verifyTemp() {
    await stable();
    const current = await lstat(tmp, { bigint: true });
    if (!sameFile(created, current) || !current.isFile() || current.nlink !== 1n) throw new VerifiedFileError('INVALID_PATH');
  }
  try {
    await verifyTemp();
    await checkWindowsAccess(tmp, true);
    await verifyTemp();
    await handle.writeFile(data);
    await handle.sync();
    const current = await lstat(target, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
      return undefined;
    });
    if (current ? !existing || !sameFile(current, existing) || current.nlink !== 1n : existing) {
      throw new VerifiedFileError('INVALID_PATH');
    }
    await verifyTemp();
    await rename(tmp, target);
    published = true;
    await stable();
    if (!sameFile(created, await lstat(target, { bigint: true }))) throw new VerifiedFileError('INVALID_PATH');
  } finally {
    await handle.close();
    if (!published) await verifyTemp().then(() => unlink(tmp)).catch(() => {});
  }
}
