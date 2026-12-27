import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { NetworkStore } from '../src/data/network-store.js';

const request = { method: 'GET', url: 'https://example.test/a', status: 200 };
const phases = { queueMs: 1, connectMs: 10, tlsMs: 7, sendMs: 2, ttfbMs: 20, downloadMs: 4 };

async function exportHar(store: NetworkStore, id: string) {
  const dir = await mkdtemp(join(tmpdir(), 'har-test-'));
  try {
    const result = await store.har(id, dir, { strict: true });
    const { log } = JSON.parse(await readFile(result.file, 'utf8'));
    return { log, excluded: result.excluded };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

it('counts TLS inside connect and preserves missing DNS and unknown wait', async () => {
  const store = new NetworkStore();
  const { networkId } = store.add([{ ...request, timings: phases }, { ...request, durationMs: 55 }]);
  const { requests } = store.waterfall(networkId);
  expect(requests[0]).toMatchObject({ ...phases, dnsMs: null, totalMs: 37 });
  expect(requests[1]).toMatchObject({ totalMs: 55, ttfbMs: null, downloadMs: null });
  const { log, excluded } = await exportHar(store, networkId);
  expect(excluded).toBe(1);
  expect(log.entries).toHaveLength(1);
  expect(log.entries[0]).toMatchObject({ time: 37, timings: {
    blocked: 1, dns: -1, connect: 10, ssl: 7, send: 2, wait: 20, receive: 4,
  } });
});

it('separates cached responses, reused h2 connections, redirects and partial downloads', () => {
  const store = new NetworkStore();
  const { networkId } = store.add([
    { ...request, ...phases, fromCache: true, durationMs: 3 },
    { ...request, ...phases, protocol: 'h2', connectionReused: true, status: 302, redirectHop: 0 },
    { ...request, status: 206, protocol: 'http/1.1', redirectHop: 1, ttfbMs: 8 },
    { ...request, error: 'aborted', downloadMs: 2 },
  ]);
  expect(store.waterfall(networkId).requests).toMatchObject([
    { fromCache: true, connectMs: null, sendMs: null, ttfbMs: null, totalMs: 3 },
    { protocol: 'h2', connectionReused: true, connectMs: null, tlsMs: null, redirectHop: 0 },
    { protocol: 'http/1.1', redirectHop: 1, incomplete: true, downloadMs: null, totalMs: null },
    { incomplete: true, downloadMs: 2 },
  ]);
});

it('retains independently measured loopback response and download delays', async () => {
  // Each delay starts once the client has taken its mark, so a slow machine can only lengthen it.
  const server = createServer();
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback port');
    const url = `http://127.0.0.1:${address.port}/`;
    const received = once(server, 'request');
    const req = get(url);
    const responded = once(req, 'response');
    const [, res] = await received;
    const sent = performance.now();
    setTimeout(() => res.write('a'), 40);
    const [response] = await responded;
    const first = performance.now();
    setTimeout(() => res.end('b'), 60);
    response.resume();
    await once(response, 'end');
    const last = performance.now();
    const ttfbMs = first - sent;
    const downloadMs = last - first;
    expect(ttfbMs).toBeGreaterThanOrEqual(30);
    expect(downloadMs).toBeGreaterThanOrEqual(45);
    const store = new NetworkStore();
    const { networkId } = store.add([{ ...request, url, ttfbMs, downloadMs, durationMs: last - sent }]);
    expect(store.waterfall(networkId).requests[0]).toMatchObject({ ttfbMs, downloadMs, totalMs: last - sent });
  } finally {
    server.close();
  }
});

it('omits credentials, queries, fragments, cookies, headers and bodies from both exports', async () => {
  const store = new NetworkStore();
  const { networkId } = store.add([{
    ...request, ...phases, url: 'https://user:MARKPASS@example.test/a?%74oken=MARKQUERY#MARKHASH',
    headers: { Authorization: 'MARKAUTH', Cookie: 'MARKCOOKIE', 'Set-Cookie': 'MARKSET', 'X-Key': 'MARKKEY' },
    requestHeaders: { Authorization: 'MARKREQ' }, body: '{"payload":"MARKBODY"}',
  }]);
  const { log } = await exportHar(store, networkId);
  expect(log.entries[0].request.url).toBe(request.url);
  expect(JSON.stringify([log, store.waterfall(networkId)])).not.toContain('MARK');
});

it('bounds pages and highlights and enforces owner, close, TTL and byte limits', async () => {
  let now = 0;
  const store = new NetworkStore({ now: () => now, ttlMs: 1000 });
  const owner = { session: Symbol(), tabId: 7, ownerId: 'alice' };
  const { networkId } = store.add(Array(600).fill({ ...request, ...phases }), undefined, owner);
  const view = store.waterfall(networkId, owner);
  expect(view.requests).toHaveLength(500);
  expect(view.slowest).toHaveLength(20);
  expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThan(256 * 1024);
  expect(store.waterfall(networkId, { ...owner, offset: view.next! }).requests).toHaveLength(100);
  expect(() => store.waterfall(networkId)).toThrow('NETWORK_NOT_FOUND');
  expect(() => store.list(networkId, { ownerId: 'bob' })).toThrow('NETWORK_NOT_FOUND');
  await expect(store.har(networkId, undefined, { ownerId: 'bob' })).rejects.toThrow('NETWORK_NOT_FOUND');
  store.purge(owner.session, owner.tabId);
  expect(() => store.waterfall(networkId, owner)).toThrow('NETWORK_NOT_FOUND');
  const next = store.add([request]);
  now += 1000;
  expect(() => store.waterfall(next.networkId)).toThrow('NETWORK_NOT_FOUND');
  const tiny = new NetworkStore({ maxBytes: 16 });
  expect(() => tiny.waterfall(tiny.add([request]).networkId)).toThrow('NETWORK_NOT_FOUND');
});
