import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const spawn = vi.hoisted(() => vi.fn(() => ({ on: vi.fn(), unref: vi.fn() })));
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn }));

afterEach(() => { vi.unstubAllEnvs(); spawn.mockClear(); });

it.skipIf(process.platform !== 'win32').each([[false, 1], [true, 0]])('with a live pid and endpoint alive=%s spawns %i daemons', async (alive, spawned) => {
  const root = await mkdtemp(join(tmpdir(), 'browsen-stale-'));
  vi.stubEnv('BROWSEN_BRIDGE_ROOT', root);
  vi.stubEnv('LOCALAPPDATA', root);
  vi.stubEnv('BROWSEN_NO_AUTOSTART', '');
  try {
    const { ensureDaemonStarted } = await import('../src/bridge.js');
    const { bridgeRoot } = await import('../src/bridge-lifecycle.js');
    const endpoint = { kind: 'pipe', name: 'gone' };

    await mkdir(bridgeRoot(), { recursive: true });
    expect(bridgeRoot().startsWith(root)).toBe(true);
    await writeFile(join(bridgeRoot(), 'bridge.lock'), JSON.stringify({ pid: process.pid, expiry: Date.now() + 60_000, endpoint }));
    const peer = { close: vi.fn() };
    const connectBridge = vi.fn().mockRejectedValueOnce(new Error('Bridge authentication failed')).mockResolvedValue(peer);
    const isEndpointAlive = vi.fn(async () => alive);
    const result = await ensureDaemonStarted({ withLockOperation: (_path, run) => run(), connectBridge, isEndpointAlive }, 'interactive');
    expect(isEndpointAlive).toHaveBeenCalledWith(endpoint);
    expect(spawn).toHaveBeenCalledTimes(spawned);
    expect(result).toBe(alive ? undefined : peer);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('replaces a pre-boot lock without trusting its endpoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browsen-stale-'));
  vi.stubEnv('BROWSEN_BRIDGE_ROOT', root); vi.stubEnv('LOCALAPPDATA', root); vi.stubEnv('BROWSEN_NO_AUTOSTART', '');
  try {
    const { ensureDaemonStarted } = await import('../src/bridge.js');
    const { bridgeRoot } = await import('../src/bridge-lifecycle.js');
    await mkdir(bridgeRoot(), { recursive: true });
    const path = join(bridgeRoot(), 'bridge.lock');
    await writeFile(path, JSON.stringify({ pid: process.pid, expiry: Date.now() + 60_000, endpoint: { kind: 'pipe', name: 'x' } }));
    const old = new Date(Date.now() - (await import('node:os')).uptime() * 1000 - 60_000);
    await (await import('node:fs/promises')).utimes(path, old, old);
    const peer = { close: vi.fn() }, isEndpointAlive = vi.fn(async () => true);
    const connectBridge = vi.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue(peer);
    await ensureDaemonStarted({ withLockOperation: (_p, run) => run(), connectBridge, isEndpointAlive }, 'interactive');
    expect(spawn).toHaveBeenCalledTimes(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});
