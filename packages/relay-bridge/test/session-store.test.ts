import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDpapiCodec } from '../src/security/dpapi.js';
import { createSessionStore } from '../src/session-store.js';

const origin = 'https://shop.test';
const fixture = { cookies: [{ name: 'sid', value: 'sample-session-fixture' }] };
const lifetime = 7 * 86400_000;
let dir: string;
let time: number;
const store = () => createSessionStore({ dir, now: () => time, codec: createDpapiCodec({ testMode: true }) });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'browsen-sessions-'));
  time = Date.UTC(2026, 11, 17);
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it('saves, lists and loads sessions across store instances, and deletes by id', async () => {
  const first = store();
  const saved = await first.save(origin, fixture);
  expect(saved).toEqual({ id: expect.any(String), origin, createdAt: new Date(time).toISOString(),
    expiresAt: new Date(time + lifetime).toISOString() });
  const second = store();
  expect(await second.list()).toEqual([saved]);
  expect(await second.load(saved.id)).toEqual({ metadata: saved, payload: fixture });
  expect(await second.delete(saved.id)).toBe(true);
  expect(await first.list()).toEqual([]);
  expect(await second.delete(saved.id)).toBe(false);
  await expect(first.load(saved.id)).rejects.toThrow('SESSION_NOT_FOUND');
  await expect(first.load('../unrelated')).rejects.toThrow('SESSION_NOT_FOUND');
});

it('works around a damaged file and lets it be deleted', async () => {
  const sessions = store();
  const [bad, good] = [await sessions.save(origin, fixture), await sessions.save(origin, fixture)];
  await writeFile(join(dir, `${bad.id}.session`), '{"origin":"https://sh');
  expect(await sessions.list()).toEqual([good]);
  await sessions.save(origin, fixture);
  await expect(sessions.load(bad.id)).rejects.toThrow('SESSION_INVALID_FILE');
  expect(await sessions.delete(bad.id)).toBe(true);
  // Cut short at the end, or with a header that is no session.
  const file = join(dir, `${good.id}.session`);
  await writeFile(file, (await readFile(file)).subarray(0, -5));
  await expect(sessions.load(good.id)).rejects.toThrow('SESSION_INVALID_FILE');
  await writeFile(file, 'null\n');
  expect(await sessions.list()).toHaveLength(1);
});

it('expires at seven days and removes expired files when listing', async () => {
  const sessions = store();
  const { id } = await sessions.save(origin, fixture);
  time += lifetime - 1;
  expect(await sessions.list()).toHaveLength(1);
  time++;
  await expect(sessions.load(id)).rejects.toThrow('SESSION_EXPIRED');
  expect(await sessions.list()).toEqual([]);
  expect(await readdir(dir)).toEqual([]);
});

// Two 5 MB files and 50 encrypted saves: 1.7 s alone, over 5 s with the whole suite on the disk (2026-12-17).
it('enforces the size and capacity limits even with concurrent saves', async () => {
  const sessions = store();
  const large = 'é'.repeat(5 * 1024 * 1024 / 2 - 1);
  await expect(sessions.save(origin, large + 'é')).rejects.toThrow('SESSION_TOO_LARGE');
  const accepted = await sessions.save(origin, large);
  expect((await sessions.load(accepted.id)).payload).toBe(large);
  await Promise.all(Array.from({ length: 48 }, () => sessions.save(origin, fixture)));
  const outcomes = await Promise.allSettled([sessions.save(origin, fixture), sessions.save(origin, fixture)]);
  expect(outcomes).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: new Error('SESSION_LIMIT_REACHED') }]);
  expect(await sessions.list()).toHaveLength(50);
  time += lifetime;
  await sessions.save(origin, fixture);
  expect(await sessions.list()).toHaveLength(1);
}, 20_000);

it('writes only transformed payload bytes and lists without decrypting', async () => {
  const transform = (bytes: Buffer) => Buffer.from(bytes.map(byte => byte ^ 0xff));
  const sessions = createSessionStore({ dir, codec: { protect: transform, unprotect: transform } });
  const saved = await sessions.save(origin, fixture);
  const raw = await readFile(join(dir, `${saved.id}.session`));
  expect(raw.includes(fixture.cookies[0]!.value)).toBe(false);
  const listing = createSessionStore({ dir, codec: {
    protect: transform, unprotect: () => { throw new Error('unexpected decryption'); },
  } });
  expect(await listing.list()).toEqual([saved]);
  expect((await sessions.load(saved.id)).payload).toEqual(fixture);
});
