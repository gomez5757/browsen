import { VerifiedFileError } from './io/verified-file.js';
import { randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { SitePolicySchema } from '@browsen/core-protocol/extension';
import type { SitePolicy } from '@browsen/core-protocol/site-policy';

export function daemonDataRoot(): string {
  return process.platform === 'win32' && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'Browsen') : join(homedir(), '.browsen');
}

// Synchronous callers hold a directory lock throughout their read-modify-write.
export function checkedTarget(path: string) {
  path = resolve(path);
  const parent = dirname(path);
  for (let dir = parent; ; dir = dirname(dir)) {
    const stat = lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink() ||
        (process.getuid && ((stat.uid !== 0 && stat.uid !== process.getuid()) ||
          ((stat.mode & 0o022) && !(stat.uid === 0 && (stat.mode & 0o1000)))))) throw new VerifiedFileError('INVALID_PATH');
    if (dirname(dir) === dir) break;
  }
  if (relative(parent, realpathSync.native(parent))) throw new VerifiedFileError('INVALID_PATH');
  const folder = lstatSync(parent, { bigint: true });
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1n || stat.dev !== folder.dev ||
      (process.getuid && (stat.uid !== BigInt(process.getuid()) || (stat.mode & 0o022n))))) throw new VerifiedFileError('INVALID_PATH');
  return { stat, identity: [folder.dev, folder.ino, stat?.dev, stat?.ino, stat?.ctimeNs].join('/') };
}

export function checkedText(path: string): string {
  const { stat, identity } = checkedTarget(path);
  if (!stat) return '';
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const current = fstatSync(fd, { bigint: true });
    if (current.dev !== stat.dev || current.ino !== stat.ino || current.nlink !== 1n ||
        current.size > 4n * 1024n * 1024n || checkedTarget(path).identity !== identity) throw new VerifiedFileError('INVALID_PATH');
    const text = readFileSync(fd, 'utf8');
    if (checkedTarget(path).identity !== identity) throw new VerifiedFileError('INVALID_PATH');
    return text;
  } finally { closeSync(fd); }
}

export function publishText(path: string, text: string, identity: string) {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`);
  if (checkedTarget(path).identity !== identity) throw new VerifiedFileError('INVALID_PATH');
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    const before = fstatSync(fd, { bigint: true });
    writeFileSync(fd, text);
    fsyncSync(fd);
    const current = checkedTarget(temporary).stat;
    if (current?.ino !== before.ino || current.dev !== before.dev || checkedTarget(path).identity !== identity) {
      throw new VerifiedFileError('INVALID_PATH');
    }
    renameSync(temporary, path);
  } finally {
    closeSync(fd);
    rmSync(temporary, { force: true });
  }
}

export function readSitePolicy(path: string): SitePolicy {
  try {
    const text = checkedText(path).trim();
    if (text) {
      const parsed = SitePolicySchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
      throw new Error('INVALID_SITE_POLICY');
    }
    // A power cut can leave the file empty: that is damage, not a list without rules.
    if (checkedTarget(path).stat) throw new Error('INVALID_SITE_POLICY');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('INVALID_SITE_POLICY');
  }
  return { allow: [], block: [] };
}

/** Serializes read-modify-write across CLI processes. An edit takes milliseconds: an older lock is from a process that died. */
function takeLock(lock: string): void {
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    if (Date.now() - lstatSync(lock).mtimeMs < 30_000) throw new Error('SITE_POLICY_BUSY');
    rmdirSync(lock);
    mkdirSync(lock, { mode: 0o700 });
  }
}

export function editSitePolicy(path: string, operation: 'allow' | 'block' | 'remove', pattern: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  takeLock(lock);
  try {
    const identity = checkedTarget(path).identity;
    const policy = readSitePolicy(path);
    if (operation === 'remove') {
      policy.allow = policy.allow.filter(value => value !== pattern);
      policy.block = policy.block.filter(value => value !== pattern);
    } else if (!policy[operation].includes(pattern)) {
      policy[operation].push(pattern);
    }
    if (!SitePolicySchema.safeParse(policy).success) throw new Error('INVALID_SITE_POLICY');
    publishText(path, `${JSON.stringify(policy, null, 2)}\n`, identity);
  } finally {
    rmdirSync(lock);
  }
}

export function clearSitePolicy(path: string, scope: 'all' | 'allow' | 'block' = 'all'): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  takeLock(lock);
  try {
    const identity = checkedTarget(path).identity;
    let policy: SitePolicy;
    // Clearing everything is the way out of a damaged file, which stays beside the new one.
    try { policy = readSitePolicy(path); } catch (error) {
      if (scope !== 'all') throw error;
      copyFileSync(path, `${path}.damaged`);
      policy = { allow: [], block: [] };
    }
    if (scope === 'all' || scope === 'allow') policy.allow = [];
    if (scope === 'all' || scope === 'block') policy.block = [];
    if (!SitePolicySchema.safeParse(policy).success) throw new Error('INVALID_SITE_POLICY');
    publishText(path, `${JSON.stringify(policy, null, 2)}\n`, identity);
  } finally {
    rmdirSync(lock);
  }
}
