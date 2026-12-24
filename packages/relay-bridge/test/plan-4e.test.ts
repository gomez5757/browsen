import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { BitwardenSession, bitwardenEnv, saveBitwardenLogin } from '../src/auth/bitwarden.js';
import { RecipeJobs } from '../src/recipes/jobs.js';
import { RecipeStore } from '../src/recipes/store.js';
import { checkEnvTarget } from '../src/secrets.js';
import { createSecretCodec } from '../src/security/codec.js';
import { createSessionStore } from '../src/session-store.js';

const dirs: string[] = [];
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'browsen-4e-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const key = randomBytes(32).toString('base64');
const codec = () => createSecretCodec({ load: () => key, create: () => { throw new Error(); } });
const secret = 'fixture-private-value-4e';

function checkFiles(dir: string) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) checkFiles(path);
    else expect(readFileSync(path).includes(Buffer.from(secret))).toBe(false);
  }
}

it('restores encrypted cookies with a fresh codec', async () => {
  const dir = sandbox();
  const payload = { cookies: [{ name: 'sid', value: secret }] };
  const saved = await createSessionStore({ dir, codec: codec() }).save('https://example.test', payload);
  checkFiles(dir);
  expect(await createSessionStore({ dir, codec: codec() }).load(saved.id)).toMatchObject({ payload });
});

it('recovers sealed recipe defaults and resumes encrypted rows after interruption', async () => {
  const dir = sandbox(), copy = sandbox();
  const store = new RecipeStore(dir, codec());
  const recipe = { id: 'report', url: 'https://example.test', steps: [{ do: 'tree' as const }],
    params: { token: { type: 'string' as const, secret: true, default: secret } } };
  await store.save(recipe);
  const jobs = new RecipeJobs(store);
  const id = jobs.start(recipe, [{ token: secret }, { token: secret }],
    { space: 'test', snapshot: false, onError: 'stop' }, async (job, _, __, dispatch) => {
      dispatch();
      if (!job.done) cpSync(dir, copy, { recursive: true });
      return { ok: true, attempts: 1 };
    });
  await jobs.wait(id);
  checkFiles(copy);
  const restored = new RecipeStore(copy, codec());
  expect(await restored.load(recipe.id)).toMatchObject(recipe);
  const restarted = new RecipeJobs(restored);
  expect(restarted.status(id).status).toBe('stopped');
  const seen: unknown[] = [];
  restarted.resume(id, () => ({ run: async (_, row) => {
    seen.push(row.token);
    return { ok: true, attempts: 1 };
  } }));
  await restarted.wait(id);
  expect(seen).toEqual([secret]);
  checkFiles(copy);
});

it('rejects external, sensitive and multiply linked env targets', async () => {
  const dir = sandbox(), home = join(dir, 'home');
  mkdirSync(home);
  const check = (envFile: string) => checkEnvTarget({ name: 'TOKEN', envFile }, home);
  await expect(check(join(home, '.env.local'))).resolves.toMatchObject({ name: 'TOKEN' });
  await expect(check(join(dir, '.env'))).rejects.toThrow('INVALID_SECRET_TARGET');
  for (const name of ['.ssh', '.git', 'node_modules']) {
    mkdirSync(join(home, name));
    await expect(check(join(home, name, '.env'))).rejects.toThrow('INVALID_SECRET_TARGET');
  }
  writeFileSync(join(dir, 'other'), 'fixture');
  linkSync(join(dir, 'other'), join(home, '.env'));
  await expect(check(join(home, '.env'))).rejects.toThrow('INVALID_SECRET_TARGET');
});

it('passes Bitwarden secrets only in memory through stdin and the child environment', async () => {
  const dir = sandbox(), path = join(dir, 'bitwarden.session');
  const session = new BitwardenSession(path);
  session.set(secret);
  expect(bitwardenEnv(session).BW_SESSION).toBe(secret);
  expect(existsSync(path)).toBe(false);
  expect(new BitwardenSession().get()).toBeUndefined();
  const calls: string[][] = [];
  const result = await saveBitwardenLogin({ origin: 'https://example.test', username: 'test', password: secret },
    async (args, input) => {
      calls.push([...args]);
      if (args[0] === 'status') return JSON.stringify({ status: 'unlocked' });
      if (args[0] === 'encode') return Buffer.from(input!).toString('base64');
      expect(Buffer.from(input!, 'base64').toString()).toContain(secret);
      return '';
    });
  expect(result).toBeUndefined();
  expect(calls).toEqual([['status'], ['encode'], ['create', 'item']]);
  session.forget();
  expect(bitwardenEnv(session).BW_SESSION).toBeUndefined();
  expect(readdirSync(dir)).toEqual([]);
});
