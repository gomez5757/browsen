import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectBridge, type BridgePeer } from '@browsen/native-host';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ownershipHandshake } from '../../cli-mcp/src/agent-space.js';
import { compileWindowsHelper } from '../../native-host/src/windows.js';
import { startDaemon } from '../src/daemon.js';
import { createSessionStore } from '../src/session-store.js';
import { createDpapiCodec } from '../src/security/dpapi.js';

const sandbox = await mkdtemp(join(tmpdir(), 'browsen-owner-'));
const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
const legacy = { minVersion: 2, maxVersion: 2, capabilities: { features: [], security: [] } };
const ids = { connectionId: randomUUID(), panicId: '' };
let daemon: Awaited<ReturnType<typeof startDaemon>>;
let extension: BridgePeer;

async function receive(peer: BridgePeer) {
  const timer = setTimeout(() => peer.close(), 5000);
  try {
    const next = await peer.messages.next();
    expect(next.done).toBe(false);
    return next.value;
  } finally { clearTimeout(timer); }
}

async function connect(role: 'cli' | 'extension' = 'cli', hello: object = ownershipHandshake) {
  const peer = await connectBridge({ ...options, role, mode: 'interactive' });
  await peer.send(hello);
  expect(await receive(peer)).toMatchObject({ ok: true });
  return peer;
}

async function register() {
  extension = await connect('extension', legacy);
  await extension.send({ type: 'extension:hello', ...ids, browser: 'chrome' });
  expect(await receive(extension)).toMatchObject({ type: 'host:site-policy' });
}

beforeAll(async () => {
  if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
  daemon = await startDaemon(options);
  await register();
}, 30000);

afterAll(async () => {
  await daemon?.close();
  await rm(sandbox, { recursive: true, force: true });
});

async function call(peer: BridgePeer, name: string, args: object = {}) {
  await peer.send({ type: 'cli:tool', requestId: randomUUID(), mode: 'interactive', name, arguments: args });
  return receive(peer);
}

async function respond(action: string, result: unknown) {
  const request = await receive(extension);
  expect(request.action).toBe(action);
  await extension.send({ type: 'extension:exec-result', ...ids, requestId: request.requestId, ok: true, result });
  return request;
}

async function open(peer: BridgePeer, id: number, ownerId = 'forged') {
  const response = call(peer, 'browsen_open', { url: 'https://example.test/', space: 'default', ownerId, reuseUserTabs: true });
  const request = await respond('tabs.open', { id });
  expect(request.args.ownerId).toBeUndefined();
  expect(request.args.reuseUserTabs).toBe(false);
  expect(request.ownerId).not.toBe(ownerId);
  expect(await response).toMatchObject({ ok: true, result: { id, space: 'default' } });
  return request;
}

it('isolates same-name spaces, listings and closes even with a copied owner', async () => {
  const a = await connect(), b = await connect();
  const first = await open(a, 11);
  expect(await call(b, 'browsen_space_close', { space: 'default', ownerId: first.ownerId })).toMatchObject({ ok: true, result: { closed: 0 } });
  const second = await open(b, 12, first.ownerId);
  expect(second.args.space).not.toBe(first.args.space);
  const tabs = call(b, 'browsen_tabs');
  await respond('tabs.list', [{ id: 11 }, { id: 12 }, { id: 99 }]);
  expect((await tabs).result).toEqual([{ id: 12 }]);
  const spaces = call(b, 'browsen_spaces');
  await respond('spaces.list', [{ space: first.args.space, tabs: [{ id: 11 }] },
    { space: second.args.space, tabs: [{ id: 12, title: 'person@example.test' }] }]);
  expect((await spaces).result).toEqual([{ space: 'default', tabs: [{ id: 12, title: '[REDACTED]' }] }]);
  expect(await call(b, 'browsen_tab_close', { tabId: 11, ownerId: first.ownerId })).toMatchObject({ error: 'TAB_NOT_AUTHORIZED' });
  expect(await call(b, 'browsen_read', { tabId: 11 })).toMatchObject({ error: 'TAB_NOT_AUTHORIZED' });
  const capture = call(a, 'browsen_run', { tabId: 11, steps: [{ do: 'tree' }], capture: { full: true } });
  await respond('tab.run', { ok: true, results: [], networkLog: [{ method: 'GET', url: 'https://example.test/event' }] });
  const { networkId } = (await capture).result;
  expect(await call(a, 'browsen_network', { networkId })).toMatchObject({ ok: true });
  expect(await call(b, 'browsen_network', { networkId })).toMatchObject({ error: 'NETWORK_NOT_FOUND' });
  const close = call(b, 'browsen_space_close', { space: 'default' });
  expect((await respond('space.close', { closed: 1 })).args.space).toBe(second.args.space);
  expect(await close).toMatchObject({ ok: true });
  a.close();
  b.close();
}, 30000);

it('rejects a live table cursor from a different peer and after reconnect', async () => {
  const a = await connect(), b = await connect();
  await open(a, 21);
  const extraction = call(a, 'browsen_extract_table', { tabId: 21 });
  await respond('tab.tables', { table: { frameUrl: 'https://example.test/', index: 0, headers: ['name'],
    rows: [['one'], ['two'], ['three']], totalRows: 3, truncated: false } });
  const { cursor } = (await extraction).result;
  expect(cursor).toEqual(expect.any(String));
  expect(await call(b, 'browsen_page_cursor', { cursor })).toMatchObject({ error: 'CURSOR_UNKNOWN' });
  expect(await call(a, 'browsen_page_cursor', { cursor, limit: 1 })).toMatchObject({ result: { remaining: 1 } });
  a.close();
  const fresh = await connect();
  expect(await call(fresh, 'browsen_page_cursor', { cursor })).toMatchObject({ error: 'CURSOR_UNKNOWN' });
  fresh.close();
  b.close();
}, 30000);

it('fails closed without ownership negotiation', async () => {
  const old = await connect('cli', legacy);
  expect(await call(old, 'browsen_tabs')).toMatchObject({ error: 'VERSION_INCOMPATIBLE' });
  const missing = await connect('cli', { ...legacy, minVersion: 3, maxVersion: 3 });
  expect(await call(missing, 'browsen_tabs')).toMatchObject({ error: 'CAPABILITY_INCOMPATIBLE' });
  old.close();
  missing.close();
}, 15000);

it('filters saved session metadata and enforces ownership for load and delete', async () => {
  const store = (ownerId: string) => createSessionStore({ ownerId, dir: sandbox, codec: createDpapiCodec({ testMode: true }) });
  const a = store('first'), b = store('second');
  const saved = await a.save('https://example.test', { cookies: [] });
  expect(await b.list()).toEqual([]);
  await expect(b.load(saved.id)).rejects.toThrow('SESSION_NOT_FOUND');
  expect(await b.delete(saved.id)).toBe(false);
  expect(await a.list()).toEqual([saved]);
});

it('keeps panic latched across restart and new requests until a local resume', async () => {
  const panicId = randomUUID();
  await extension.send({ type: 'extension:panic', ...ids, panicId });
  const cli = await connect();
  expect(await call(cli, 'browsen_tabs')).toMatchObject({ error: 'PANIC_ACTIVE' });
  expect(await readFile(join(options.root, 'panic.state'), 'utf8')).toContain(panicId);
  await daemon.close();
  daemon = await startDaemon(options);
  ids.connectionId = randomUUID();
  await register();
  expect(await receive(extension)).toMatchObject({ type: 'host:panic' });
  await extension.send({ type: 'extension:panic', ...ids, panicId });
  const agent = await connect();
  expect(await call(agent, 'browsen_tabs')).toMatchObject({ error: 'PANIC_ACTIVE' });
  expect(await call(agent, 'browsen_open', { url: 'https://example.test/' })).toMatchObject({ error: 'PANIC_ACTIVE' });
  await extension.send({ type: 'extension:resume', ...ids });
  await expect.poll(async () => {
    await agent.send({ type: 'cli:status', requestId: randomUUID() });
    return (await receive(agent)).result.panicActive;
  }).toBe(false);
  const tabs = call(agent, 'browsen_tabs');
  await respond('tabs.list', []);
  expect(await tabs).toMatchObject({ ok: true });
  agent.close();
}, 30000);
