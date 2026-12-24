import { PROTOCOL_VERSION } from '@browsen/core-protocol';
import { ownershipHandshake } from '../../cli-mcp/src/agent-space.js';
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
  input(role === 'cli' ? ownershipHandshake :
    { minVersion: PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities: { features: [], security: [] } });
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

async function openTab(cli: ReturnType<typeof peer>, extension: ReturnType<typeof peer>, id: number) {
  const last = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  cli.input({ type: 'cli:exec', action: 'tabs.open', args: { url: 'https://allowed.example.es/' },
    requestId: 'open', mode: 'interactive' });
  await expect.poll(() => last(extension)).toMatchObject({ action: 'tabs.open', ownerId: expect.any(String) });
  const { requestId } = last(extension) as { requestId: string };
  extension.input({ type: 'extension:exec-result', requestId, ok: true, result: { id } });
  await expect.poll(() => last(cli)).toMatchObject({ requestId: 'open', ok: true, result: { id } });
}

it('strips private flags before dispatch and evidence from the extension reply', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension');
  const cli = peer('cli');
  try {
    ext.input(hello);
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
    await openTab(cli, ext, 7);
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

it('lets the agent use the tabs its own actions opened, and only those', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension');
  const cli = peer('cli');
  const latest = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  try {
    ext.input(hello);
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
    await openTab(cli, ext, 7);
    cli.input({ type: 'cli:tool', name: 'browsen_run', requestId: 'popup', mode: 'interactive', arguments: { tabId: 7, steps: [{ do: 'tree' }] } });
    await expect.poll(() => latest(ext)).toMatchObject({ action: 'tab.run' });
    const owner = `/${(latest(ext) as { ownerId: string }).ownerId}`;
    ext.input({ type: 'extension:exec-result', requestId: (latest(ext) as { requestId: string }).requestId, ok: true,
      result: { ok: true, results: [], newTabs: [{ id: 8, url: 'https://allowed.example.es/popup' }] } });
    await expect.poll(() => latest(cli)).toMatchObject({ requestId: 'popup', ok: true });
    cli.input({ type: 'cli:exec', action: 'tabs.list', args: {}, requestId: 'list', mode: 'interactive' });
    await expect.poll(() => latest(ext)).toMatchObject({ action: 'tabs.list' });
    ext.input({ type: 'extension:exec-result', requestId: (latest(ext) as { requestId: string }).requestId, ok: true,
      // 10 is a window the page opened after the call ended; 9 and 11 belong to nobody here.
      result: [{ id: 7 }, { id: 8 }, { id: 9 }, { id: 10, owner }, { id: 11, owner: '/other' }] });
    await expect.poll(() => latest(cli)).toMatchObject({ requestId: 'list', ok: true, result: [{ id: 7 }, { id: 8 }, { id: 10 }] });
    expect(JSON.stringify(latest(cli))).not.toContain('owner');
  } finally {
    ext.socket.close();
    cli.socket.close();
    await Promise.all([ext.done, cli.done, daemon.close()]);
  }
});

it('keeps the tabs of the agent when the user renames the profile', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension');
  const cli = peer('cli');
  const latest = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  try {
    ext.input({ ...hello, profile: 'Trabajo' });
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
    await openTab(cli, ext, 7);
    ext.input({ ...hello, profile: 'Casa' });
    cli.input({ type: 'cli:exec', action: 'tabs.list', args: {}, requestId: 'list', mode: 'interactive', profile: 'Casa' });
    await expect.poll(() => latest(ext)).toMatchObject({ action: 'tabs.list' });
    ext.input({ type: 'extension:exec-result', requestId: (latest(ext) as { requestId: string }).requestId, ok: true, result: [{ id: 7 }, { id: 9 }] });
    await expect.poll(() => latest(cli)).toMatchObject({ requestId: 'list', ok: true, result: [{ id: 7 }] });
  } finally {
    ext.socket.close();
    cli.socket.close();
    await Promise.all([ext.done, cli.done, daemon.close()]);
  }
});

it('translates direct timing options and projects before returning to the CLI', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension');
  const cli = peer('cli');
  const latest = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  try {
    ext.input(hello);
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
    await openTab(cli, ext, 7);
    cli.input({ type: 'cli:exec', action: 'tab.timings', requestId: 'heap', mode: 'strict_read',
      args: { tabId: 7, memory: true, vitals: false, listenMs: 200 } });
    await expect.poll(() => latest(ext)).toMatchObject({ action: 'tab.timings' });
    const request = latest(ext) as { requestId: string; args: unknown };
    expect(request.args).toEqual({ tabId: 7, heap: true, vitals: false, listenMs: 200 });
    ext.input({ type: 'extension:exec-result', requestId: request.requestId, ok: true,
      result: { frames: [], performance: { heap: { before: { usedSize: 10, totalSize: 50, sample: 'raw-data' },
        after: { usedSize: 15, totalSize: 60 } } } } });
    await expect.poll(() => latest(cli)).toMatchObject({ requestId: 'heap', ok: true, result: { memory: { deltaBytes: 5 } } });
    expect(JSON.stringify(latest(cli))).not.toMatch(/raw-data|"heap":/);
  } finally {
    ext.socket.close();
    cli.socket.close();
    await Promise.all([ext.done, cli.done, daemon.close()]);
  }
});

it('cancels the pending recipe action on disconnect and denies job access to another connection', async () => {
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
    await expect.poll(() => last(ext)).toMatchObject({ action: 'tabs.open' });
    const { requestId } = last(ext) as { requestId: string };
    tool(cli, 'own-status', { jobId });
    await expect.poll(() => last(cli)).toMatchObject({ requestId: 'own-status', ok: true });
    cli.socket.close();
    await cli.done;
    await expect.poll(() => last(ext)).toMatchObject({ type: 'host:cancel', requestId });
    tool(polling, 'other-status', { jobId });
    await expect.poll(() => last(polling)).toMatchObject({ requestId: 'other-status', ok: false, error: 'INVALID_RECIPE_JOB' });
  } finally {
    cli.socket.close();
    ext.socket.close();
    polling.socket.close();
    await Promise.all([ext.done, polling.done, daemon.close()]);
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

it('keeps a batch reachable after the browser reconnects and after the daemon restarts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-job-bridge-'));
  vi.stubEnv('BROWSEN_RECIPES_DIR', dir);
  await new RecipeStore(dir).save({ id: 'list', url: 'https://example.test/', steps: [{ do: 'tree' }] });
  const last = (client: ReturnType<typeof peer>) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  const tool = (client: ReturnType<typeof peer>, requestId: string, args: object) => client.input({
    type: 'cli:tool', requestId, name: 'browsen_recipe_run', arguments: args, mode: 'interactive',
  });
  let jobId = '';
  try {
    for (const round of ['before', 'after']) {
      const daemon = await startDaemon({ credentialVault: null });
      let ext = peer('extension');
      const cli = peer('cli');
      try {
        ext.input(hello);
        await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
        if (round === 'before') {
          tool(cli, 'start', { recipeId: 'list', items: [{}] });
          await expect.poll(() => last(cli)).toMatchObject({ requestId: 'start', ok: true });
          ({ result: { jobId } } = last(cli) as { result: { jobId: string } });
          await expect.poll(() => last(ext)).toMatchObject({ action: 'tabs.open' });
          // A second profile without a name becomes the chosen one: the batch is still running in the first.
          const second = peer('extension');
          second.input({ ...hello, connectionId: 'second' });
          await expect.poll(() => vi.mocked(second.socket.send).mock.calls.length).toBe(2);
          tool(cli, 'two', { jobId, resume: true });
          await expect.poll(() => last(cli)).toMatchObject({ requestId: 'two', ok: true, result: { status: 'running' } });
          expect(vi.mocked(second.socket.send).mock.calls.length).toBe(2);
          second.socket.close();
          await second.done;
          ext.socket.close();
          await ext.done;
          ext = peer('extension');
          ext.input(hello);
          await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
        }
        tool(cli, round, { jobId });
        await expect.poll(() => last(cli)).toMatchObject({ requestId: round, ok: true, result: { status: 'stopped', total: 1 } });
        if (round === 'after') {
          // Whoever resumes it owns it from then on.
          tool(cli, 'resume', { jobId, resume: true });
          await expect.poll(() => last(cli)).toMatchObject({ requestId: 'resume', ok: true });
          const other = peer('cli');
          tool(other, 'other', { jobId, resume: true });
          await expect.poll(() => last(other)).toMatchObject({ requestId: 'other', ok: false, error: 'INVALID_RECIPE_JOB' });
          other.socket.close();
          await other.done;
        }
      } finally {
        cli.socket.close();
        ext.socket.close();
        await Promise.all([ext.done, cli.done, daemon.close()]);
      }
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);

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
    await startDaemon({ credentialVault: null, extensionGraceMs: 0 });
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
    await openTab(cli, chrome, 1);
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
    expect(vi.mocked(chrome.socket.send).mock.calls).toHaveLength(3);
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

it('waits for the requested browser during a cold start even if another connects first', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const chrome = peer('extension');
  const brave = peer('extension');
  const cli = peer('cli');
  const last = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  try {
    cli.input({ ...request('cold'), browser: 'brave' });
    chrome.input(hello);
    await expect.poll(() => vi.mocked(chrome.socket.send).mock.calls.length).toBe(2);
    brave.input({ ...hello, browser: 'brave', connectionId: 'connection-brave' });
    await expect.poll(() => last(brave)).toMatchObject({ action: 'tabs.list' });
    expect(last(chrome)).not.toMatchObject({ action: 'tabs.list' });
  } finally {
    for (const client of [chrome, brave, cli]) client.socket.close();
    await Promise.all([chrome.done, brave.done, cli.done, daemon.close()]);
  }
});

it('lets a client use a shared tab but never close or take it over, until sharing ends', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension');
  const cli = peer('cli');
  const last = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  const list = async (id: string, tabs: object[]) => {
    cli.input(request(id));
    await expect.poll(() => last(ext)).toMatchObject({ action: 'tabs.list' });
    ext.input({ type: 'extension:exec-result', requestId: (last(ext) as { requestId: string }).requestId, ok: true, result: tabs });
    await expect.poll(() => last(cli)).toMatchObject({ requestId: id, ok: true });
    return (last(cli) as { result: unknown }).result;
  };
  const run = (requestId: string, action: string, args: object) =>
    cli.input({ type: 'cli:exec', action, args, requestId, mode: 'interactive' });
  const denied = async (id: string) =>
    expect.poll(() => last(cli)).toMatchObject({ requestId: id, ok: false, error: 'TAB_NOT_AUTHORIZED' });
  try {
    ext.input(hello);
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
    expect(await list('one', [{ id: 5, shared: true }, { id: 6 }])).toMatchObject([{ id: 5 }]);
    run('close', 'tab.close', { tabId: 5 });
    await denied('close');
    run('take', 'tabs.open', { tabId: 5, url: 'https://allowed.example.es/' });
    await denied('take');
    run('private', 'tab.tree', { tabId: 6 });
    await denied('private');
    run('read', 'tab.tree', { tabId: 5 });
    await expect.poll(() => last(ext)).toMatchObject({ action: 'tab.tree' });
    ext.input({ type: 'extension:exec-result', requestId: (last(ext) as { requestId: string }).requestId, ok: true, result: {} });
    await expect.poll(() => last(cli)).toMatchObject({ requestId: 'read', ok: true });
    expect(await list('two', [{ id: 5 }])).toEqual([]);
    run('after', 'tab.tree', { tabId: 5 });
    await denied('after');
  } finally {
    ext.socket.close();
    cli.socket.close();
    await Promise.all([ext.done, cli.done, daemon.close()]);
  }
});

it('answers with an error, and keeps the client, when one result is too large to send', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension');
  const cli = peer('cli');
  const last = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  try {
    ext.input(hello);
    await openTab(cli, ext, 1);
    cli.input({ ...request('big', { tabId: 1 }), action: 'tab.read' });
    await expect.poll(() => last(ext)).toMatchObject({ action: 'tab.read' });
    ext.input({ type: 'extension:exec-result', requestId: (last(ext) as { requestId: string }).requestId, ok: true, result: { rows: Array(600).fill('a b '.repeat(2000)) } });
    await expect.poll(() => last(cli), { timeout: 10_000 }).toMatchObject({ requestId: 'big', ok: false, error: 'RESULT_TOO_LARGE' });
    expect(cli.socket.close).not.toHaveBeenCalled();
  } finally {
    for (const client of [ext, cli]) client.socket.close();
    await Promise.all([ext.done, cli.done, daemon.close()]);
  }
}, 20_000);

it('makes several large results wait their turn instead of cutting the client', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const gate = writeGate();
  const ext = peer('extension');
  const cli = peer('cli', async message => { if ((message as { requestId?: string }).requestId?.startsWith('big')) await gate.promise; });
  const last = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  const ids = ['big1', 'big2', 'big3'];
  try {
    ext.input(hello);
    await openTab(cli, ext, 1);
    for (const id of ids) {
      cli.input({ ...request(id, { tabId: 1 }), action: 'tab.read' });
      await expect.poll(() => last(ext)).toMatchObject({ action: 'tab.read' });
      const { requestId } = last(ext) as { requestId: string };
      ext.input({ type: 'extension:exec-result', requestId, ok: true, result: { rows: Array(170).fill('a b '.repeat(4000)) } });
      await expect.poll(() => vi.mocked(cli.socket.send).mock.calls.length).toBeGreaterThan(1);
      vi.mocked(ext.socket.send).mockClear();
    }
    gate.release();
    await expect.poll(() => vi.mocked(cli.socket.send).mock.calls.map(([m]) => m as { requestId?: string; ok?: boolean })
      .filter(m => m.requestId?.startsWith('big')).map(m => [m.requestId, m.ok]), { timeout: 10_000 }).toEqual(ids.map(id => [id, true]));
    expect(cli.socket.close).not.toHaveBeenCalled();
  } finally {
    gate.release();
    for (const client of [ext, cli]) client.socket.close();
    await Promise.all([ext.done, cli.done, daemon.close()]);
  }
}, 20_000);

it('masks one-time codes by key and rejects a reused tab it does not own', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension');
  const cli = peer('cli');
  const last = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  const answer = (result: object) => ext.input({ type: 'extension:exec-result', requestId: (last(ext) as { requestId: string }).requestId, ok: true, result });
  try {
    ext.input(hello);
    await openTab(cli, ext, 1);
    cli.input({ ...request('otp', { tabId: 1 }), action: 'tab.read' });
    await expect.poll(() => last(ext)).toMatchObject({ action: 'tab.read' });
    answer({ otp: 'k7q-mock', totp: 'z9w-mock' });
    await expect.poll(() => last(cli)).toMatchObject({ requestId: 'otp', ok: true });
    expect.soft((last(cli) as { result: unknown }).result).toEqual({ otp: '[REDACTED]', totp: '[REDACTED]' });
    cli.input({ type: 'cli:exec', action: 'tabs.open', args: { url: 'https://allowed.example.es/' }, requestId: 'reuse', mode: 'interactive' });
    await expect.poll(() => last(ext)).toMatchObject({ action: 'tabs.open' });
    answer({ id: 99, reused: true });
    await expect.poll(() => last(cli)).toMatchObject({ requestId: 'reuse' });
    expect.soft(last(cli)).toMatchObject({ ok: false, error: 'TAB_NOT_AUTHORIZED' });
  } finally {
    for (const client of [ext, cli]) client.socket.close();
    await Promise.all([ext.done, cli.done, daemon.close()]);
  }
});

it('says a request for help was cancelled when the person took the tab back, found by the tester on 2026-12-24', async () => {
  const daemon = await startDaemon({ credentialVault: null });
  const ext = peer('extension'), cli = peer('cli');
  const last = (client: typeof cli) => vi.mocked(client.socket.send).mock.calls.at(-1)?.[0];
  const ask = async (requestId: string, args: object, reply: object) => {
    cli.input({ type: 'cli:exec', action: 'user.handover', args: { tabId: 7, ...args }, requestId, mode: 'interactive' });
    await expect.poll(() => last(ext)).toMatchObject({ action: 'user.handover', args });
    ext.input({ type: 'extension:exec-result', requestId: (last(ext) as { requestId: string }).requestId, ...reply });
    await expect.poll(() => last(cli)).toMatchObject({ requestId });
    return last(cli);
  };
  try {
    ext.input(hello);
    await expect.poll(() => vi.mocked(ext.socket.send).mock.calls.length).toBe(2);
    await openTab(cli, ext, 7);
    const gone = { ok: false, error: 'TAB_NOT_AUTHORIZED' };
    await ask('start', { reason: 'login' }, { ok: true, result: { status: 'waiting', tabId: 7, handoverId: 'a'.repeat(16) } });
    expect(await ask('mine', { handoverId: 'a'.repeat(16) }, gone)).toMatchObject({ ok: true, result: { status: 'cancelled', tabId: 7 } });
    expect(await ask('unknown', { handoverId: 'b'.repeat(16) }, gone)).toMatchObject(gone);
  } finally {
    cli.socket.close();
    ext.socket.close();
    await daemon.close();
  }
});
