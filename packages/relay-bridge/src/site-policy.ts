import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { SitePolicySchema, type SitePolicy } from '@browsen/core-protocol';

export function daemonDataRoot(): string {
  return process.platform === 'win32' && process.env.LOCALAPPDATA
    ? join(process.env.LOCALAPPDATA, 'Browsen') : join(homedir(), '.browsen');
}

export function readSitePolicy(path: string): SitePolicy {
  try {
    const text = readFileSync(path, 'utf8').trim();
    if (text) {
      const parsed = SitePolicySchema.safeParse(JSON.parse(text));
      if (parsed.success) return parsed.data;
      throw new Error('INVALID_SITE_POLICY');
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('INVALID_SITE_POLICY');
  }
  return { allow: [], block: [] };
}

export function editSitePolicy(path: string, operation: 'allow' | 'block' | 'remove', pattern: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = `${path}.lock`;
  // Serialize read-modify-write across CLI processes.
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('SITE_POLICY_BUSY');
    throw error;
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    const policy = readSitePolicy(path);
    if (operation === 'remove') {
      policy.allow = policy.allow.filter(value => value !== pattern);
      policy.block = policy.block.filter(value => value !== pattern);
    } else if (!policy[operation].includes(pattern)) {
      policy[operation].push(pattern);
    }
    if (!SitePolicySchema.safeParse(policy).success) throw new Error('INVALID_SITE_POLICY');
    writeFileSync(temporary, `${JSON.stringify(policy, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    try { rmSync(temporary, { force: true }); } finally { rmdirSync(lock); }
  }
}
