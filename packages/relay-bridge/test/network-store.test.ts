import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NetworkStore } from '../src/data/network-store.js';

const request = { method: 'GET', url: 'https://example.test/api' };

describe('NetworkStore', () => {
  it('discards invalid entries and only returns summaries in request order', () => {
    const store = new NetworkStore();
    const result = store.add([
      null, { method: 'GET' }, { ...request, status: '200' },
      { ...request, body: 'x'.repeat(500_001) }, { ...request, body: 'visible in detail' },
      { ...request, status: 201 },
    ]);
    expect(result).toEqual({
      networkId: expect.stringMatching(/^n_[0-9a-f-]{36}$/),
      total: 2,
      calls: [{ id: 'r1', ...request }, { id: 'r2', ...request, status: 201 }],
    });
    expect(store.get(result.networkId, 'r1').body).toBe('visible in detail');
    expect(store.add({ entries: [request] }).total).toBe(0);
    expect(store.add(Array(1001).fill(request)).total).toBe(0);
  });

  it('only retains allowed metadata from diagnostic rows without a URL', () => {
    const store = new NetworkStore();
    const diagnostic = {
      method: 'GET', url: '', requestId: 0, targetSessionId: 0, hop: 0, failed: false, incomplete: true,
      protocol: 'https://private.test/', body: 'private', error: 'private', headers: { 'X-Note': 'private' },
      timings: { totalMs: 99 },
    };
    const { networkId, total } = store.add([diagnostic, { ...diagnostic, requestId: 'private' }, { ...request, url: '' }]);
    expect(total).toBe(1);
    expect(store.get(networkId, 'r1')).toEqual({ id: 'r1', method: 'GET', url: '', responseHeaders: {} });
    expect(store.waterfall(networkId).requests).toMatchObject([{ protocol: null, totalMs: null, incomplete: true }]);
  });

  it('redacts response headers, URLs, JSON keys and strings, and plain text', () => {
    const store = new NetworkStore();
    const { networkId } = store.add([
      {
        ...request,
        url: `${request.url}?contact=person@example.test`,
        headers: {
          'Set-Cookie': 'session=first',
          cooKie: 'session=second',
          Authorization: 'Basic third',
          'PROXY-AUTHORIZATION': 'Basic fourth',
          'X-Api-Key': 'private header',
          'X-Note': 'Email person@example.test',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ nested: [{ token: 'private value', text: 'Write to person@example.test' }] }),
      },
      { ...request, body: 'For access use Bearer private-value' },
      { ...request, body: 'YWJjZA==', base64: true },
    ]);
    const detail = store.get(networkId, 'r1');
    expect(detail.url).not.toContain('person@example.test');
    expect(detail.responseHeaders).toEqual({
      'X-Api-Key': '[REDACTED]',
      'X-Note': 'Email [REDACTED]',
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(detail.body!)).toEqual({
      nested: [{ token: '[REDACTED]', text: 'Write to [REDACTED]' }],
    });
    expect(store.get(networkId, 'r2').body).toBe('For access use [REDACTED]');
    expect(store.get(networkId, 'r3')).toEqual({
      id: 'r3', ...request, responseHeaders: {}, binary: true,
    });
  });

  it('paginates summaries and filters URLs case-insensitively before applying offsets', () => {
    const store = new NetworkStore();
    const entries = Array.from({ length: 240 }, (_, index) => ({
      ...request, url: `${request.url}/${index % 2 ? 'items' : 'orders'}/${index}`,
    }));
    const added = store.add(entries);
    expect(added).toMatchObject({ total: 240, more: true });
    expect(added.calls.map(call => call.id)).toEqual(entries.slice(0, 30).map((_, index) => `r${index + 1}`));
    const first = store.list(added.networkId);
    expect(first.calls).toHaveLength(50);
    expect(first.next).toBe(50);
    const capped = store.list(added.networkId, { limit: 500 });
    expect(capped.calls).toHaveLength(200);
    expect(capped.next).toBe(200);
    const filtered = store.list(added.networkId, { urlContains: 'ORDERS', offset: 117, limit: 2 });
    expect(filtered).toMatchObject({ total: 120, next: 119 });
    expect(filtered.calls.map(call => call.id)).toEqual(['r235', 'r237']);
    expect(store.list(added.networkId, { urlContains: 'ORDERS', offset: filtered.next! })).toEqual({
      networkId: added.networkId, total: 120, calls: [{ id: 'r239', ...entries[238] }],
    });
  });

  it('cuts the stored body at the default and bounded character limits', () => {
    const store = new NetworkStore();
    const body = 'a'.repeat(220_000);
    const { networkId } = store.add([{ ...request, body }, { ...request, body: 'short' }]);
    expect(store.get(networkId, 'r1')).toMatchObject({ body: body.slice(0, 20_000), truncated: true });
    expect(store.get(networkId, 'r1', 42)).toMatchObject({ body: body.slice(0, 500), truncated: true });
    expect(store.get(networkId, 'r1', 300_000)).toMatchObject({ body: body.slice(0, 200_000), truncated: true });
    expect(store.get(networkId, 'r2')).not.toHaveProperty('truncated');
    expect(store.get(networkId, 'r1', 200_000, undefined, 200_000)).toMatchObject({ body: 'a'.repeat(20_000) });
    expect(store.get(networkId, 'r1', 500, undefined, 1000)).toMatchObject({ truncated: true, next: 1500 });
  });

  it('evicts the oldest capture by count even when it was recently accessed', () => {
    const store = new NetworkStore({ maxLogs: 2 });
    const first = store.add([request]);
    const second = store.add([request]);
    store.list(first.networkId);
    const third = store.add([request]);
    expect(() => store.list(first.networkId)).toThrow('NETWORK_NOT_FOUND');
    expect(store.list(second.networkId).total).toBe(1);
    expect(store.list(third.networkId).total).toBe(1);
  });

  it('counts UTF-8 bytes for bodies and headers across captures', () => {
    const store = new NetworkStore({ maxBytes: 1200 });
    const first = store.add([{ ...request, body: 'é'.repeat(350) }]);
    const second = store.add([{ ...request, headers: { 'X-Note': 'é'.repeat(350) } }]);
    expect(() => store.list(first.networkId)).toThrow('NETWORK_NOT_FOUND');
    expect(store.get(second.networkId, 'r1').responseHeaders['X-Note']).toHaveLength(350);
    const oversized = store.add([{ ...request, body: 'x'.repeat(1400) }]);
    expect(oversized.total).toBe(1);
    expect(() => store.list(oversized.networkId)).toThrow('NETWORK_NOT_FOUND');
  });

  it('expires captures at their TTL and reports missing network and request IDs', async () => {
    let now = 100;
    const store = new NetworkStore({ now: () => now, ttlMs: 200 });
    const { networkId } = store.add([request]);
    now = 299;
    expect(store.list(networkId).total).toBe(1);
    expect(() => store.get(networkId, 'r2')).toThrow('REQUEST_NOT_FOUND');
    expect(() => store.get('missing', 'r1')).toThrow('NETWORK_NOT_FOUND');
    now = 300;
    expect(() => store.list(networkId)).toThrow('NETWORK_NOT_FOUND');
    await expect(store.har(networkId)).rejects.toThrow('NETWORK_NOT_FOUND');
  });

  it('exports sanitized HAR 1.2 files and assigns unique names during concurrent writes', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'browsen-network-'));
    try {
      const now = Date.parse('2026-12-17T09:10:11.000Z');
      const harDir = join(folder, 'har');
      const store = new NetworkStore({ now: () => now, harDir });
      const { networkId } = store.add([{
        ...request, status: 200, mime: 'text/plain', body: 'hello',
        headers: { 'X-Note': 'ok', 'Set-Cookie': 'private' },
        requestHeaders: { authorization: 'private' },
        cookies: ['private'],
        startedAt: now - 50, durationMs: 50,
      }, { ...request, base64: true, body: 'YWJjZA==' }], 'https://example.test/page');

      const first = await store.har(networkId);
      expect(first).toEqual({ file: join(harDir, 'example.test-20261217-091011.har'), entries: 2 });
      const { log } = JSON.parse(await readFile(first.file, 'utf8'));
      expect(log.version).toBe('1.2');
      expect(log.creator).toMatchObject({ name: 'Browsen', version: expect.any(String) });
      expect(log.entries[0]).toEqual({
        startedDateTime: '2026-12-17T09:10:10.950Z', time: 50,
        request: {
          ...request, httpVersion: '', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: -1,
        },
        response: {
          status: 200, statusText: '', httpVersion: '', headers: [{ name: 'X-Note', value: 'ok' }],
          cookies: [], content: { size: 5, mimeType: 'text/plain', text: 'hello' },
          redirectURL: '', headersSize: -1, bodySize: -1,
        },
        cache: {}, timings: { send: null, wait: null, receive: null },
      });
      expect(log.entries[1].response.content).not.toHaveProperty('text');
      expect(log.entries[1].startedDateTime).toBe('2026-12-17T09:10:11.000Z');

      await writeFile(first.file, 'keep');
      const additional = await Promise.all([store.har(networkId), store.har(networkId)]);
      expect(additional.map(({ file }) => basename(file)).sort()).toEqual([
        'example.test-20261217-091011-2.har', 'example.test-20261217-091011-3.har',
      ]);
      expect(await readFile(first.file, 'utf8')).toBe('keep');
      const fallback = store.add([request], 'malformed');
      expect(basename((await store.har(fallback.networkId)).file)).toBe('pagina-20261217-091011.har');
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  });
});

// Found by the tester on 2026-12-24: a whole body kept the keys that every other reply hides.
it('hides every secret key in a whole body and keeps the words that only look like one', () => {
  const store = new NetworkStore();
  const secret = { pass: 'Gato#1234x', passw: 'Kiwi8842ab', userPass: 'Sandia-77!x', user_pass: 'Uva!5521qq', codigo_sms: '551234', secreto: 'MiSecreto99', recoveryKey: 'A1B2-C3D4', 'Recovery key': 'Z9Y8', passcode: 4821 };
  const plain = { compass: 'norte', passengers: 3, bypass: true, pass: true };
  const body = (value: object, indent?: number) => {
    const { networkId } = store.add([{ method: 'GET', url: 'https://example.test/a', status: 200, mime: 'application/json', body: JSON.stringify(value, null, indent) }]);
    return JSON.parse(store.get(networkId, 'r1').body!) as object;
  };
  for (const indent of [undefined, 2]) expect(new Set(Object.values(body(secret, indent)))).toEqual(new Set(['[REDACTED]']));
  expect(body(plain)).toEqual(plain);
});

it('preserves innocent HAR headers and text bodies containing ?, &, or = while redacting secrets', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'browsen-har-'));
  try {
    const store = new NetworkStore({ now: () => Date.UTC(2026, 11, 27), harDir: folder });
    const { networkId } = store.add([{
      ...request,
      status: 200,
      mime: 'text/plain',
      headers: {
        Link: '<https://example.test/next?page=2>; rel="next"',
        Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
        'If-None-Match': '"v1=abc"',
        'Cache-Control': 'max-age=3600',
        'X-Api-Key': 'CANARY_HEADER_KEY',
        Location: 'https://example.test/callback?page=2&token=CANARY_TOKEN&code=CANARY_CODE',
      },
      body: 'Q&A: ¿Qué? a = b&token=CANARY_BODY_TOKEN',
    }]);
    const { file } = await store.har(networkId);
    const { log } = JSON.parse(await readFile(file, 'utf8'));
    const headers = Object.fromEntries(log.entries[0].response.headers.map((h: { name: string; value: string }) => [h.name, h.value]));
    expect(headers).toMatchObject({
      Link: '<https://example.test/next?page=2>; rel="next"',
      Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8',
      'If-None-Match': '"v1=abc"',
      'Cache-Control': 'max-age=3600',
      'X-Api-Key': '[REDACTED]',
    });
    expect(headers.Location).toContain('page=2');
    expect(headers.Location).not.toMatch(/CANARY_TOKEN|CANARY_CODE/);
    expect(log.entries[0].response.content.text).toContain('Q&A: ¿Qué? a = b');
    expect(log.entries[0].response.content.text).not.toContain('CANARY_BODY_TOKEN');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
