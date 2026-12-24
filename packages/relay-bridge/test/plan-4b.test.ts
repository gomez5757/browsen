import { execFileSync } from 'node:child_process';
import { chmod, link, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createSecretCodec, type KeyStore } from '../src/security/codec.js';
import { createDpapiCodec } from '../src/security/dpapi.js';
import { readVerifiedFile, writeVerifiedFile } from '../src/io/verified-file.js';

const clear = Buffer.from('private data');
const context = 'cookies/profile/1';

it.runIf(process.platform === 'win32')('reads legacy DPAPI and binds new records to context', () => {
  const codec = createSecretCodec();
  expect(codec.unseal(createDpapiCodec().protect(clear), context)).toEqual(clear);
  const sealed = codec.seal(clear, context);
  expect(codec.unseal(sealed, context)).toEqual(clear);
  expect(() => codec.unseal(sealed, 'sessions/1')).toThrow();
  expect(() => codec.unseal(sealed.subarray(6), 'sessions/1')).toThrow();
}, 30000);

it('reopens the master key and authenticates version, context and tag', () => {
  let key: string | null = null;
  const store: KeyStore = { load: () => key, create: value => { key = value; } };
  const codec = createSecretCodec(store);
  const a = codec.seal(clear, context);
  const b = codec.seal(clear, context);
  expect(a.includes(clear)).toBe(false);
  expect(a.subarray(1, 13)).not.toEqual(b.subarray(1, 13));
  expect(createSecretCodec(store).unseal(a, context)).toEqual(clear);
  expect(() => codec.unseal(a, 'other')).toThrow();
  for (const i of [0, a.length - 1]) {
    const bad = Buffer.from(a);
    bad[i] = bad[i]! ^ 1;
    expect(() => codec.unseal(bad, context)).toThrow();
  }
});

it('fails closed without creating a key on lock or missing key during read', () => {
  const create = vi.fn();
  const codec = createSecretCodec({ load() { throw new Error('locked'); }, create });
  expect(() => codec.seal(clear, context)).toThrow('VAULT_LOCKED');
  const missing = createSecretCodec({ load: () => null, create });
  expect(() => missing.unseal(Buffer.alloc(29, 1), context)).toThrow('VAULT_LOCKED');
  expect(create).not.toHaveBeenCalled();
});

const swap = vi.hoisted(() => ({ beforeOpen: undefined as undefined | (() => Promise<void>) }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, async open(...args: Parameters<typeof fs.open>) {
    await swap.beforeOpen?.();
    return fs.open(...args);
  } };
});

let root = '';
async function fixture() {
  root = await mkdtemp(join(await realpath(tmpdir()), 'verified-'));
  return join(root, 'record');
}
afterEach(async () => {
  swap.beforeOpen = undefined;
  if (root) await rm(root, { force: true, recursive: true });
  root = '';
});

it('creates and atomically replaces a bounded file', async () => {
  const path = await fixture();
  await writeVerifiedFile(path, clear, 32);
  await writeVerifiedFile(path, Buffer.of(4), 32);
  await expect(writeVerifiedFile(path, clear, 1)).rejects.toMatchObject({ code: 'TOO_LARGE' });
  await expect(readVerifiedFile(path, 0)).rejects.toMatchObject({ code: 'TOO_LARGE' });
  expect(await readVerifiedFile(path, 1)).toEqual(Buffer.of(4));
}, 30000);

it('rejects links and sensitive roots for reads and replacements', async () => {
  const path = await fixture();
  await writeFile(path, clear);
  await symlink(root, join(root, 'alias'), 'junction');
  await mkdir(join(root, '.ssh'));
  await writeFile(join(root, '.ssh', 'key'), clear);
  await link(path, join(root, 'hard'));
  for (const name of ['alias/record', '.ssh/key', 'hard']) {
    const target = join(root, name);
    await expect(readVerifiedFile(target, 32)).rejects.toMatchObject({ code: 'INVALID_PATH' });
    await expect(writeVerifiedFile(target, clear, 32)).rejects.toMatchObject({ code: 'INVALID_PATH' });
  }
});

it('rejects a replaced ancestor even when the file inode stays the same', async () => {
  const dir = await fixture();
  await mkdir(dir);
  const path = join(dir, 'data');
  await writeFile(path, clear);
  swap.beforeOpen = async () => {
    await rename(dir, dir + '-old');
    await mkdir(dir);
    await rename(join(dir + '-old', 'data'), path);
  };
  await expect(readVerifiedFile(path, 32)).rejects.toMatchObject({ code: 'INVALID_PATH' });
}, 15000);

it('rejects special devices', async () => {
  await expect(readVerifiedFile(process.platform === 'win32' ? 'NUL' : '/dev/null', 32))
    .rejects.toMatchObject({ code: 'INVALID_PATH' });
});

it.runIf(process.platform !== 'win32')('rejects FIFOs and publicly writable files', async () => {
  const path = await fixture();
  execFileSync('mkfifo', [path]);
  await expect(readVerifiedFile(path, 32)).rejects.toMatchObject({ code: 'INVALID_PATH' });
  await writeFile(path + '2', clear);
  await chmod(path + '2', 0o666);
  await expect(readVerifiedFile(path + '2', 32)).rejects.toMatchObject({ code: 'INVALID_PATH' });
});
