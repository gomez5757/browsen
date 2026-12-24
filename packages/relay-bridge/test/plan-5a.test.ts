import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectBridge } from '@browsen/native-host';
import { PROTOCOL_VERSION } from '@browsen/core-protocol';
import { expect, it, vi } from 'vitest';
import { ownershipHandshake } from '../../cli-mcp/src/agent-space.js';
import type { withBridge } from '../../cli-mcp/src/bridge.js';
import { main } from '../../cli-mcp/src/panic.js';
import { supervise } from '../../native-host/src/platform/supervisor.js';
import { compileWindowsHelper } from '../../native-host/src/windows.js';
import { startDaemon } from '../src/daemon.js';
import { IsolatedSessionManager } from '../src/isolated-session.js';

const binding = { isolated: true, sessionId: 'session', ownerId: 'owner', modeEpoch: 5, executable: process.execPath } as const;
const loop = 'while(true){}';
const treeCode = `require('node:child_process').spawn(process.execPath,['-e',
  "require('node:fs').writeFileSync('pid',String(process.pid));while(true){}"],{stdio:'ignore'});while(true){}`;
function alive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

it('only accepts an explicit disposable profile and fixed launch arguments', async () => {
  const launch = vi.fn(async (_file: string, _args: string[], _profile: string) => ({
    pid: 1, closed: new Promise<boolean>(() => {}), stop: async () => ({ stopped: true as const }),
  }));
  const manager = new IsolatedSessionManager(launch);
  for (const extra of [{ profile: 'User Data' }, { userDataDir: 'User Data' }, { args: ['mailto:x'] }, { isolated: false }]) {
    await expect(manager.open(Object.assign({}, binding, extra) as typeof binding)).rejects.toThrow('INVALID_REQUEST');
  }
  expect(launch).not.toHaveBeenCalled();
  const session = await manager.open(binding);
  try {
    expect(session).toMatchObject({ ownerId: 'owner', sessionId: 'session', modeEpoch: 5 });
    expect(session.profile).not.toContain('User Data');
    if (process.platform !== 'win32') expect(statSync(session.profile).mode & 0o077).toBe(0);
    const args = launch.mock.calls[0]![1];
    expect(args).toContain('--user-data-dir=' + session.profile);
    expect(args.filter(arg => !arg.startsWith('--'))).toEqual(['about:blank']);
  } finally { await session.close(); }
  expect(existsSync(session.profile)).toBe(false);
});

it('terminates a blocked child and grandchild while leaving an unrelated process alive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browsen-test-'));
  const other = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { windowsHide: true });
  try {
    const tree = await supervise(process.execPath, ['-e', treeCode], dir);
    const file = join(dir, 'pid');
    try {
      await expect.poll(() => existsSync(file)).toBe(true);
    } finally { expect(await tree.stop()).toMatchObject({ pid: tree.pid, stopped: true }); }
    expect(alive(tree.pid)).toBe(false);
    expect(alive(Number(readFileSync(file)))).toBe(false);
    expect(alive(other.pid!)).toBe(true);
  } finally {
    other.kill();
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

it('reaps the disposable tree and directory on abrupt owner exit', async () => {
  const source = new URL('../../native-host/dist/platform/supervisor.js', import.meta.url).href;
  const owner = spawn(process.execPath, ['--input-type=module', '-e', `
    import { supervise } from '${source}';
    import { mkdtempSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const dir = mkdtempSync(join(tmpdir(), 'browsen-isolated-'));
    const tree = await supervise(process.execPath,['-e','while(true){}'],dir,true);
    console.log(JSON.stringify([tree.pid,dir]));
    process.exit(1);
  `], { windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'] });
  const result = once(owner, 'close');
  let output = '';
  owner.stdout.on('data', data => { output += data; });
  expect((await result)[0]).toBe(1);
  const [pid, profile] = JSON.parse(output);
  await expect.poll(() => existsSync(profile), { timeout: 8000 }).toBe(false);
  expect(alive(pid)).toBe(false);
}, 20000);

it('closes on channel loss, stops independently, persists and resets via authenticated CLI', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'browsen-control-'));
  const options = { root: join(dir, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(dir, 'bridge.exe') : '' };
  if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
  const profiles: string[] = [];
  const sessions = new IsolatedSessionManager((file, _, profile) => {
    profiles.push(profile);
    return supervise(file, ['-e', loop], profile, true);
  });
  const connect: typeof withBridge = async (run, _, mode = 'strict_read') => {
    const peer = await connectBridge({ ...options, role: 'cli', mode });
    try { return await run(peer); } finally { peer.close(); }
  };
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const cli = async (...flags: string[]) => {
    await main([...flags, '--json'], connect);
    return JSON.parse(log.mock.calls.at(-1)![0]);
  };
  let daemon = await startDaemon({ ...options, isolatedSessions: sessions, isolatedExecutable: process.execPath });
  try {
    await connect(async peer => {
      await peer.send(ownershipHandshake);
      await peer.messages.next();
      await peer.send({ type: 'cli:isolated', requestId: 'open', isolated: true });
      expect((await peer.messages.next()).value).toMatchObject({ ok: true });
    }, false, 'interactive');
    await expect.poll(() => existsSync(profiles[0]!), { timeout: 5000 }).toBe(false);
    const session = await sessions.open(binding);
    const before = await cli('--status');
    expect(before.isolatedClosed).toBe(false);
    const stop = await cli();
    expect(stop).toMatchObject({ panicLatched: true, stopped: true, isolatedClosed: true, epoch: before.epoch + 1 });
    expect(existsSync(session.profile)).toBe(false);
    expect(alive(session.pid)).toBe(false);
    await daemon.close();
    daemon = await startDaemon(options);
    expect((await cli('--status')).panicLatched).toBe(true);
    await connect(async peer => {
      await peer.send(ownershipHandshake);
      await peer.messages.next();
      await peer.send({ type: 'cli:exec', action: 'tabs.list', args: {}, requestId: 'check', mode: 'strict_read' });
      expect((await peer.messages.next()).value).toMatchObject({ error: 'PANIC_ACTIVE' });
    });
    expect((await cli('--clear')).panicLatched).toBe(false);
    expect((await cli('--status')).panicLatched).toBe(false);
    await cli();
    expect((await cli('--reset')).panicLatched).toBe(false);
    const extension = await connectBridge({ ...options, role: 'extension', mode: 'interactive' });
    try {
      await extension.send({ minVersion: PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION,
        capabilities: { features: [], security: [] } });
      await extension.messages.next();
      await extension.send({ type: 'extension:hello', browser: 'chrome', connectionId: randomUUID(), panicId: '' });
      await extension.messages.next();
      // The extension never sends its panic acknowledgement.
      expect((await cli()).stopped).toBe(true);
      expect((await extension.messages.next()).value).toMatchObject({ type: 'host:panic' });
    } finally { extension.close(); }
  } finally {
    log.mockRestore();
    await daemon.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 40000);
