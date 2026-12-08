import { PROTOCOL_VERSION } from '@browsen/core-protocol';
import { EventEmitter, on } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { BridgePeer } from '@browsen/native-host';
import { startDaemon } from '../src/daemon.js';
import { RecipeStore } from '../src/recipes/store.js';
import { editSitePolicy } from '../src/site-policy.js';

const bridge = vi.hoisted(() => ({ handle: (_peer: BridgePeer): Promise<void> => Promise.resolve() }));
vi.mock('@browsen/native-host', () => ({
  startBridge: vi.fn(async handler => {
    bridge.handle = handler;
    return { close: async () => {} };
  }),
}));

function peer(role: BridgePeer['role'], write: (message: unknown) => Promise<void> = async () => {}) {
  const inbox = new EventEmitter();
  const messages = on(inbox, 'message', { close: ['close'] });
  const socket: BridgePeer = {
    role, maxMode: 'interactive',
    messages: (async function* () { for await (const [message] of messages) yield message; })(),
    send: vi.fn(write),
    close: vi.fn(() => inbox.emit('close')),
  };
  const done = bridge.handle(socket);
  const input = (message: object) => inbox.emit('message', message);
  input({ minVersion: PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities: { features: [], security: [] } });
  return { socket, done, input };
}

const request = (requestId: string, args: object = {}) =>
  ({ type: 'cli:exec', action: 'tabs.list', args, requestId, mode: 'strict_read' });
const hello = { type: 'extension:hello', browser: 'chrome', connectionId: 'connection', panicId: '' };
const frameType = (message: unknown) => (message as { type?: string }).type;
function writeGate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it('strips private flags before dispatch and evidence from the extension reply', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension');
  const cli = peer('cli');
  try {
    ext.input(hello);
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
    const steps = [{ do: 'tree', __daemon: { allow: true } }];
    cli.input({ type: 'cli:tool', name: 'browsen_run', requestId: 'private', mode: 'interactive',
      arguments: { tabId: 7, steps, __daemon: { approval: true } } });
    const latest = () => vi.mocked(ext.socket.send).mock.calls.at(-1)?.[0] as { requestId: string; args: unknown };
    await expect.poll(latest).toMatchObject({ action: 'tab.run' });
    expect(latest().args).toEqual({ tabId: 7, steps: [{ do: 'tree' }] });
    ext.input({ type: 'extension:exec-result', requestId: latest().requestId, ok: true, result: {
      ok: true, results: [{ ok: true, delicate: true, approvedBy: 'user', evidence: { before: 'frame' } }],
    } });
    await expect.poll(() => vi.mocked(cli.socket.send).mock.calls.at(-1)?.[0]).toMatchObject({
      requestId: 'private', ok: true, result: { results: [{ delicate: true, approvedBy: 'user' }] },
    });
    expect(JSON.stringify(vi.mocked(cli.socket.send).mock.calls)).not.toContain('evidence');
  } finally {
    ext.socket.close();
    cli.socket.close();
    await Promise.all([ext.done, cli.done, daemon.close()]);
  }
});

it('keeps recipe jobs running after the requesting MCP connection closes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-job-bridge-'));
  vi.stubEnv('BROWSEN_RECIPES_DIR', dir);
  await new RecipeStore(dir).save({ id: 'list', url: 'https://example.test/', steps: [{ do: 'tree' }] });
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension');
  const cli = peer('cli');
  const polling = peer('cli');
  const last = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  const tool = (client: typeof cli, requestId: string, args: object) => client.input({
    type: 'cli:tool', requestId, name: 'browsen_recipe_run', arguments: args, mode: 'interactive',
  });
  try {
    ext.input(hello);
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
    tool(cli, 'job-start', { recipeId: 'list', items: [{}] });
    await expect.poll(() => last(cli)).toMatchObject({ requestId: 'job-start', result: { jobId: expect.any(String) } });
    const { result: { jobId } } = last(cli) as { result: { jobId: string } };
    cli.socket.close();
    await cli.done;
    for (const [action, result] of [['tabs.open', { id: 21 }], ['tab.run', { ok: true }]] as const) {
      await expect.poll(() => last(ext)).toMatchObject({ action });
      ext.input({ type: 'extension:exec-result', requestId: (last(ext) as { requestId: string }).requestId, ok: true, result });
    }
    let request = 0;
    await expect.poll(async () => {
      tool(polling, `status-${request++}`, { jobId });
      await new Promise(resolve => setImmediate(resolve));
      return last(polling);
    }).toMatchObject({ result: { status: 'done', ok: 1, total: 1 } });
  } finally {
    cli.socket.close();
    ext.socket.close();
    polling.socket.close();
    await Promise.all([ext.done, polling.done, daemon.close()]);
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});

it('drops an execution cancelled while a previous socket write waits for drain', async () => {
  await startDaemon({ credentialVault: null });
  const gate = writeGate();
  const ext = peer('extension', async message => {
    if (frameType(message) === 'host:exec') await gate.promise;
  });
  const cli = peer('cli');
  try {
    ext.input(hello);
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
    cli.input(request('first'));
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(3);
    cli.input(request('cancelled'));
    cli.input({ type: 'cli:cancel', requestId: 'cancelled' });
    await expect.poll(() => vi.mocked(cli.socket.send).mock.calls.at(-1)?.[0]).toMatchObject({
      requestId: 'cancelled', error: 'CANCELLED',
    });
    gate.release();
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.map(([message]) => frameType(message)))
      .toEqual([undefined, 'host:site-policy', 'host:exec', 'host:cancel']);
  } finally {
    gate.release();
    ext.socket.close();
    cli.socket.close();
    await Promise.all([ext.done, cli.done]);
  }
});

it.each([['messages', 33, ''], ['bytes', 12, 'x'.repeat(500_000)]])(
  'closes a backpressured socket when queued %s exceed its budget', async (_budget, requests, payload) => {
    await startDaemon({ credentialVault: null });
    const gate = writeGate();
    const ext = peer('extension', async message => {
      if (frameType(message) === 'host:exec') await gate.promise;
    });
    const cli = peer('cli');
    try {
      ext.input(hello);
      await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
      cli.input(request('first'));
      await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(3);
      for (let i = 0; i < requests; i++) {
        const requestId = String(i);
        cli.input(request(requestId, { payload }));
        cli.input({ type: 'cli:cancel', requestId });
      }
      await expect.poll(() => vi.mocked(ext.socket.close).mock.calls.length).toBeGreaterThan(0);
    } finally {
      gate.release();
      ext.socket.close();
      cli.socket.close();
      await Promise.all([ext.done, cli.done]);
    }
  },
);

it('blocks direct, batched, fetch and recipe destinations and broadcasts edits to each browser', async () => {
  const root = await mkdtemp(join(tmpdir(), 'browsen-site-bridge-'));
  const policyFile = join(root, 'sites.json');
  editSitePolicy(policyFile, 'allow', '*.example.es');
  editSitePolicy(policyFile, 'block', 'blocked.example.es');
  const loadRecipe = vi.spyOn(RecipeStore.prototype, 'load').mockResolvedValue({
    id: 'blocked', description: 'Blocked recipe', url: 'https://blocked.example.es/private',
    steps: [{ do: 'tree' }],
  });
  const daemon = await startDaemon({ root, credentialVault: null });
  const chrome = peer('extension');
  const brave = peer('extension');
  const cli = peer('cli');
  const latest = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  try {
    chrome.input(hello);
    brave.input({ ...hello, browser: 'brave', connectionId: 'brave-connection' });
    for (const browser of [chrome, brave]) {
      await expect.poll(() => latest(browser)).toMatchObject({
        type: 'host:site-policy', policy: { allow: ['*.example.es'], block: ['blocked.example.es'] },
      });
    }
    const url = 'https://person:secret@blocked.example.es/private?token=secret';
    const steps = [{ do: 'tree' }, { do: 'goto', url }];
    const calls = [
      ['browsen_open', { url }], ['browsen_run', { tabId: 1, steps }],
      ['browsen_act', { tabId: 1, step: steps[1] }], ['browsen_batch_act', { tabId: 1, steps }],
      ['browsen_fetch_in_session', { tabId: 1, url }], ['browsen_recipe_run', { recipeId: 'blocked' }],
    ] as const;
    for (const [name, args] of calls) {
      cli.input({ type: 'cli:tool', requestId: name, name, arguments: args, mode: 'interactive' });
      await expect.poll(() => latest(cli)).toEqual({
        type: 'cli:result', requestId: name, ok: false, error: 'SITE_BLOCKED:https://blocked.example.es',
      });
    }
    expect(vi.mocked(chrome.socket.send).mock.calls).toHaveLength(2);
    expect(vi.mocked(brave.socket.send).mock.calls).toHaveLength(2);
    editSitePolicy(policyFile, 'remove', 'blocked.example.es');
    for (const browser of [chrome, brave]) {
      await expect.poll(() => latest(browser), { timeout: 2_500 }).toMatchObject({
        type: 'host:site-policy', policy: { allow: ['*.example.es'], block: [] },
      });
    }
    cli.input({ type: 'cli:tool', requestId: 'allowed', name: 'browsen_open', arguments: { url }, mode: 'interactive' });
    await expect.poll(() => latest(chrome)).toMatchObject({ type: 'host:exec', action: 'tabs.open' });
    await writeFile(policyFile, '{broken');
    await expect.poll(() => latest(brave), { timeout: 2_500 }).toMatchObject({ type: 'host:site-policy', policy: null });
    await rm(policyFile);
    await expect.poll(() => latest(brave), { timeout: 2_500 }).toMatchObject({
      type: 'host:site-policy', policy: { allow: [], block: [] },
    });
  } finally {
    for (const client of [chrome, brave, cli]) client.socket.close();
    await Promise.all([chrome.done, brave.done, cli.done]);
    await daemon.close();
    loadRecipe.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 12_000);
