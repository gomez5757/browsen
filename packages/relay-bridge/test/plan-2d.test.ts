import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import { connectBridge, type BridgePeer } from '@browsen/native-host';
import { expect, it, vi } from 'vitest';
import { handshake } from '../../cli-mcp/src/bridge.js';
import { awaitPublication, readStatus } from '../../cli-mcp/src/status.js';
import { compileWindowsHelper } from '../../native-host/src/windows.js';
import { startDaemon } from '../src/daemon.js';
import { NetworkStore } from '../src/data/network-store.js';

const request = { method: 'GET', url: 'https://example.test/api', body: 'hello', durationMs: 42 };

it('keeps elapsed time without inventing phases and releases idle captures at TTL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-har-'));
  vi.useFakeTimers();
  const store = new NetworkStore({ ttlMs: 100, now: () => Date.now() });
  try {
    const { networkId } = store.add([request]);
    const { file } = await store.har(networkId, dir);
    const { log } = JSON.parse(await readFile(file, 'utf8'));
    expect(log.entries[0]).toMatchObject({ time: 42, timings: { send: null, wait: null, receive: null } });
    vi.advanceTimersByTime(100);
    expect(store['captures'].size).toBe(0);
    expect(store['size']).toBe(0);
  } finally {
    store.purge();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  }
});

function resources() {
  return process.getActiveResourcesInfo().filter(name => /TCP|Pipe|ProcessWrap|FSEvent|Timeout/i.test(name)).sort();
}

it('waits for publication, reconnects 100 times and releases transport handles', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-status-'));
  const options = { root: join(dir, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(dir, 'bridge.exe') : '' };
  const baseline = resources();
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon(options);
    try {
      const lock = join(options.root, 'bridge.lock');
      await writeFile(lock + '.op', String(process.pid), { flag: 'wx' });
      await rename(lock, lock + '.pending');
      let published = false;
      const ready = awaitPublication(options.root).then(() => { published = true; });
      await setImmediate();
      expect(published).toBe(false);
      await rename(lock + '.pending', lock);
      await rm(lock + '.op');
      await ready;
      expect(JSON.parse(await readFile(lock, 'utf8')).instanceId).toBe(daemon.lock.instanceId);
      await setImmediate();
      const listening = resources();
      for (let i = 0; i < 100; i++) {
        const peer = await connectBridge(options);
        try {
          expect(await readStatus(peer)).toMatchObject({ pid: process.pid, connectedExtensions: 0 });
        } finally {
          peer.close();
        }
      }
      await expect.poll(resources, { timeout: 5000 }).toEqual(listening);
    } finally { await daemon.close(); }
    await expect.poll(resources, { timeout: 5000 }).toEqual(baseline);
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 120_000);

async function receive(peer: BridgePeer) {
  const { done, value } = await peer.messages.next();
  if (done) throw new Error('Unexpected disconnect');
  return value;
}

it('purges only the closed tab, space or extension session across CLI calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-purge-'));
  const options = { root: join(dir, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(dir, 'bridge.exe') : '', mode: 'interactive' as const };
  vi.stubEnv('BROWSEN_RECIPES_DIR', join(dir, 'recipes'));
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon(options);
    try {
      const ext = await connectBridge({ ...options, role: 'extension' });
      const cli = await connectBridge(options);
      const ids = { connectionId: randomUUID(), panicId: '' };
      await handshake(ext);
      await handshake(cli);
      await ext.send({ type: 'extension:hello', ...ids });
      expect(await receive(ext)).toMatchObject({ type: 'host:site-policy' });
      const call = async (name: string, args: object, result?: object) => {
        await cli.send({ type: 'cli:tool', mode: 'interactive', requestId: randomUUID(), name, arguments: args });
        if (result) {
          const outbound = z.object({ type: z.literal('host:exec'), requestId: z.uuid() }).parse(await receive(ext));
          await ext.send({ type: 'extension:exec-result', ...ids, requestId: outbound.requestId, ok: true, result });
        }
        return receive(cli);
      };
      const capture = async (tabId: number, space: string) => {
        await call('browsen_open', { url: request.url, space }, { id: tabId, space, url: request.url });
        const reply = await call('browsen_run', { tabId, steps: [{ do: 'tree' }], capture: { full: true } },
          { ok: true, results: [], networkLog: [request] });
        return z.object({ result: z.object({ networkId: z.string() }) }).parse(reply).result.networkId;
      };
      const get = (networkId: string) => call('browsen_network', { networkId, id: 'r1' });
      const a = await capture(7, 'one');
      const b = await capture(8, 'one');
      const c = await capture(9, 'two');
      await call('browsen_tab_close', { tabId: 7 }, { tabId: 7, closed: false });
      expect(await get(a)).toMatchObject({ error: 'NETWORK_NOT_FOUND' });
      expect(await get(b)).toMatchObject({ result: { body: 'hello' } });
      await call('browsen_space_close', { space: 'one' }, { space: 'one', closed: 1 });
      expect(await get(b)).toMatchObject({ error: 'NETWORK_NOT_FOUND' });
      expect(await get(c)).toMatchObject({ result: { body: 'hello' } });
      ext.close();
      await expect.poll(() => get(c)).toMatchObject({ error: 'NO_EXTENSION_CONNECTED' });
      const ext2 = await connectBridge({ ...options, role: 'extension' });
      await handshake(ext2);
      await ext2.send({ type: 'extension:hello', connectionId: randomUUID(), panicId: '' });
      expect(await receive(ext2)).toMatchObject({ type: 'host:site-policy' });
      expect(await get(c)).toMatchObject({ error: 'NETWORK_NOT_FOUND' });
      ext2.close();
      cli.close();
    } finally { await daemon.close(); }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
