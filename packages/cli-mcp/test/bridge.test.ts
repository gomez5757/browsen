import { ownershipHandshake } from '../src/agent-space.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { readFile, connectBridge } = vi.hoisted(() => ({ readFile: vi.fn(), connectBridge: vi.fn() }));
vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  readFile,
}));
vi.mock('node:url', async importOriginal => ({
  ...await importOriginal<typeof import('node:url')>(),
  pathToFileURL: () => new URL('data:text/javascript,export const connectBridge = globalThis.browsenTestConnectBridge;'),
}));

function fakePeer(answerHandshake = true, version = 3, features = ['ownership-v1']) {
  const inbox: unknown[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let readError: Error | undefined;
  function push(message: unknown) {
    inbox.push(message);
    wake?.();
  }
  function disconnect(error?: Error) {
    readError = error;
    closed = true;
    wake?.();
  }
  async function* messages() {
    while (!closed) {
      if (inbox.length) yield inbox.shift();
      else await new Promise<void>(resolve => { wake = resolve; });
    }
    if (readError) throw readError;
  }
  const send = vi.fn(async (message: { requestId?: string }) => {
    if (answerHandshake && !message.requestId) {
      push({ ok: true, version, capabilities: { features, security: [] } });
    }
  });
  return {
    messages: messages(),
    send,
    close: vi.fn(() => disconnect()),
    disconnect,
    async sent(count: number) {
      await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(count), { interval: 1 });
    },
    reply(index: number, result: unknown) {
      const requestId = send.mock.calls[index]?.[0].requestId;
      expect(requestId).toBeTypeOf('string');
      push({ type: 'cli:result', requestId, ok: true, result });
    },
  };
}

let bridge: typeof import('../src/bridge.js');
const status = () => bridge.requestBridge({ type: 'cli:status' });
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

beforeEach(async () => {
  vi.resetModules();
  bridge = await import('../src/bridge.js');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  vi.useFakeTimers();
  vi.stubGlobal('browsenTestConnectBridge', connectBridge);
  vi.stubEnv('LOCALAPPDATA', 'C:\\browsen-test');
  vi.stubEnv('BROWSEN_NO_AUTOSTART', '1');
  vi.stubEnv('BROWSEN_BRIDGE_IDLE_MS', undefined);
  readFile.mockReset().mockResolvedValue('{"release":"release-test"}');
  connectBridge.mockReset();
});

afterEach(() => {
  bridge.closeBridge();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  Object.defineProperty(process, 'platform', platform);
});

describe('bridge connection pool', () => {
  it.each([[2, 'VERSION_INCOMPATIBLE'], [3, 'CAPABILITY_INCOMPATIBLE']] as const)(
    'blocks browser commands after a v%i handshake without ownership', async (version, code) => {
      const peer = fakePeer(true, version, []);
      connectBridge.mockResolvedValueOnce(peer);
      const state = status();
      await peer.sent(2);
      expect(peer.send.mock.calls[0]?.[0]).toMatchObject({ maxVersion: 3, capabilities: ownershipHandshake.capabilities });
      peer.reply(1, {});
      await state;
      await expect(bridge.requestBridge({ type: 'cli:exec', action: 'tabs.list', args: {}, mode: 'strict_read' }))
        .rejects.toThrow(code);
      await expect(bridge.requestBridge({ type: 'cli:tool', name: 'browsen_tabs', arguments: {}, mode: 'strict_read' }))
        .rejects.toThrow(code);
      expect(peer.send).toHaveBeenCalledTimes(2);
    },
  );

  it.each([
    ['browsen_collect', 'c_0123456789'],
    ['browsen_recipe_run', '3f46cbb5-d5f5-4b61-84b5-ade5cc2f898a'],
  ] as const)('keeps a %s wait open past the default bridge timeout', async (name, jobId) => {
    const peer = fakePeer();
    connectBridge.mockResolvedValueOnce(peer);
    const pending = bridge.requestBridge({ type: 'cli:tool', name,
      arguments: { jobId, wait: 540 }, mode: 'interactive' });
    await peer.sent(2);
    await vi.advanceTimersByTimeAsync(540_000);
    peer.reply(1, { status: 'done' });
    await expect(pending).resolves.toEqual({ status: 'done' });
  });
  it('sends BROWSEN_PROFILE with tool and exec requests only', async () => {
    vi.stubEnv('BROWSEN_PROFILE', '  Browser 2 ');
    try {
      const peer = fakePeer();
      connectBridge.mockResolvedValueOnce(peer);
      const tool = bridge.requestBridge({ type: 'cli:tool', name: 'browsen_tabs', arguments: {}, mode: 'strict_read' });
      await peer.sent(2);
      expect(peer.send.mock.calls[1]?.[0]).toMatchObject({ type: 'cli:tool', profile: 'Browser 2' });
      peer.reply(1, []);
      await tool;
      const state = status();
      await peer.sent(3);
      expect(peer.send.mock.calls[2]?.[0]).not.toHaveProperty('profile');
      peer.reply(2, {});
      await state;
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each(['strict_read', 'interactive'] as const)('opens a direct bridge in %s and closes it on failure', async mode => {
    const peer = fakePeer();
    connectBridge.mockResolvedValueOnce(peer);
    const operation = vi.fn().mockRejectedValue(new Error('cancelled'));
    const result = mode === 'strict_read' ? bridge.withBridge(operation) : bridge.withBridge(operation, false, mode);
    await expect(result).rejects.toThrow('cancelled');
    expect(connectBridge).toHaveBeenCalledExactlyOnceWith({ role: 'cli', mode });
    expect(operation).toHaveBeenCalledExactlyOnceWith(peer);
    expect(peer.close).toHaveBeenCalledTimes(1);
  });

  it('shares the initial handshake and matches out-of-order replies before reusing the peer', async () => {
    const peer = fakePeer();
    connectBridge.mockResolvedValueOnce(peer);
    const first = status();
    const second = status();
    await peer.sent(3);

    peer.reply(2, 'second');
    await expect(second).resolves.toBe('second');
    peer.reply(1, 'first');
    await expect(first).resolves.toBe('first');

    const third = status();
    await peer.sent(4);
    peer.reply(3, 'third');
    await expect(third).resolves.toBe('third');
    expect(connectBridge).toHaveBeenCalledTimes(1);
    expect(readFile).toHaveBeenCalledTimes(1);
    expect(peer.send.mock.calls.filter(([message]) => !message.requestId)).toHaveLength(1);
    expect(peer.close).not.toHaveBeenCalled();
  });

  it.each([
    ['end of stream', undefined, /disconnected/],
    ['read failure', new Error('broken pipe'), /failed while reading/],
  ] as const)('rejects all in-flight requests on %s and reconnects only for the next call', async (_label, error, expected) => {
    const firstPeer = fakePeer();
    const nextPeer = fakePeer();
    connectBridge.mockResolvedValueOnce(firstPeer).mockResolvedValueOnce(nextPeer);
    const first = bridge.requestBridge({ type: 'cli:exec', action: 'tab.snapshot', args: {}, mode: 'strict_read' });
    const second = status();
    const failed = Promise.all([expect(first).rejects.toThrow(expected), expect(second).rejects.toThrow(expected)]);
    await firstPeer.sent(3);
    firstPeer.disconnect(error);
    await failed;
    expect(firstPeer.close).toHaveBeenCalledTimes(1);
    expect(connectBridge).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);

    const fresh = status();
    await nextPeer.sent(2);
    nextPeer.reply(1, 'fresh');
    await expect(fresh).resolves.toBe('fresh');
    expect(connectBridge).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(1);
  });

  it('times out only its own request and ignores a late reply', async () => {
    const peer = fakePeer();
    connectBridge.mockResolvedValueOnce(peer);
    const expired = expect(status()).rejects.toThrow(/timed out/);
    const remaining = bridge.requestBridge({ type: 'cli:exec', action: 'tab.snapshot', args: {}, mode: 'strict_read' });
    await peer.sent(3);
    await vi.advanceTimersByTimeAsync(5000);
    await expired;
    // The timed-out request is also stopped in the browser.
    const timedOut = peer.send.mock.calls.find(([message]) => (message as { type?: string }).type === 'cli:status')?.[0].requestId;
    await vi.waitFor(() => expect(peer.send).toHaveBeenCalledWith({ type: 'cli:cancel', requestId: timedOut }));
    expect(vi.getTimerCount()).toBe(1);
    expect(peer.close).not.toHaveBeenCalled();

    peer.reply(1, 'late');
    peer.reply(2, 'valid');
    await expect(remaining).resolves.toBe('valid');
    await vi.advanceTimersByTimeAsync(2000);
    expect(peer.close).toHaveBeenCalledTimes(1);
  });

  it('resets the configured idle timer when a new request arrives', async () => {
    vi.stubEnv('BROWSEN_BRIDGE_IDLE_MS', '1');
    const peer = fakePeer();
    connectBridge.mockResolvedValueOnce(peer);
    const first = status();
    await peer.sent(2);
    peer.reply(1, null);
    await first;
    await vi.advanceTimersByTimeAsync(25);

    const second = status();
    await peer.sent(3);
    await vi.advanceTimersByTimeAsync(50);
    expect(peer.close).not.toHaveBeenCalled();
    peer.reply(2, null);
    await second;
    await vi.advanceTimersByTimeAsync(49);
    expect(peer.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(peer.close).toHaveBeenCalledTimes(1);
  });

  it('closes the pool immediately and clears timers with a request in flight', async () => {
    const peer = fakePeer();
    connectBridge.mockResolvedValueOnce(peer);
    const failed = expect(status()).rejects.toThrow(/was closed/);
    await peer.sent(2);
    bridge.closeBridge();
    await failed;
    expect(peer.close).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes a handshake in progress and rejects every caller waiting for it', async () => {
    const peer = fakePeer(false);
    connectBridge.mockResolvedValueOnce(peer);
    const failed = Promise.all([
      expect(status()).rejects.toThrow(/was closed/),
      expect(status()).rejects.toThrow(/was closed/),
    ]);
    await peer.sent(1);
    bridge.closeBridge();
    await failed;
    expect(peer.close).toHaveBeenCalledTimes(1);
    expect(connectBridge).toHaveBeenCalledTimes(1);
  });

  it('reloads the installation after a loading or connection error', async () => {
    const peer = fakePeer();
    readFile.mockRejectedValueOnce(new Error('missing active.json'));
    connectBridge.mockRejectedValueOnce(new Error('obsolete release')).mockResolvedValueOnce(peer);
    await expect(status()).rejects.toThrow(/No authenticated local bridge/);
    await expect(status()).rejects.toThrow(/No authenticated local bridge/);
    const recovered = status();
    await peer.sent(2);
    peer.reply(1, true);
    await expect(recovered).resolves.toBe(true);
    expect(readFile).toHaveBeenCalledTimes(3);
    expect(connectBridge).toHaveBeenCalledTimes(2);
  });

  it('runs panic on a separate uncached connection while a pooled request is pending', async () => {
    const pooled = fakePeer();
    const direct = fakePeer();
    connectBridge.mockResolvedValueOnce(pooled).mockResolvedValueOnce(direct);
    const first = status();
    await pooled.sent(2);

    const panic = bridge.requestBridge({ type: 'cli:panic' });
    await direct.sent(2);
    expect(direct.send.mock.calls[1]?.[0]).toMatchObject({ type: 'cli:panic' });
    direct.reply(1, { panicActive: true });
    await expect(panic).resolves.toEqual({ panicActive: true });
    expect(direct.close).toHaveBeenCalledTimes(1);
    expect(pooled.close).not.toHaveBeenCalled();
    pooled.reply(1, false);
    await expect(first).resolves.toBe(false);
    expect(connectBridge).toHaveBeenCalledTimes(2);
    expect(readFile).toHaveBeenCalledTimes(2);
  });

  it('uses separate modes and cancels a single in-flight request', async () => {
    const strict = fakePeer();
    const interactive = fakePeer();
    connectBridge.mockResolvedValueOnce(strict).mockResolvedValueOnce(interactive);
    await expect(bridge.requestBridge({ type: 'cli:status' }, AbortSignal.abort())).rejects.toThrow('CANCELLED');
    expect(connectBridge).not.toHaveBeenCalled();
    const controller = new AbortController();
    const cancelled = expect(bridge.requestBridge({ type: 'cli:status' }, controller.signal)).rejects.toThrow('CANCELLED');
    await strict.sent(2);
    const remaining = status();
    const write = expect(bridge.requestBridge({
      type: 'cli:tool', name: 'browsen_run', arguments: {}, mode: 'interactive',
    })).rejects.toThrow(/was closed/);
    await Promise.all([strict.sent(3), interactive.sent(2)]);
    expect(connectBridge.mock.calls).toEqual([[{ role: 'cli', mode: 'strict_read' }], [{ role: 'cli', mode: 'interactive' }]]);
    const requestId = strict.send.mock.calls[1]?.[0].requestId;
    controller.abort();
    await cancelled;
    expect(strict.send).toHaveBeenLastCalledWith({ type: 'cli:cancel', requestId });
    strict.reply(1, 'late');
    strict.reply(2, 'remaining');
    await expect(remaining).resolves.toBe('remaining');
    bridge.closeBridge();
    await write;
    expect(strict.close).toHaveBeenCalledOnce();
    expect(interactive.close).toHaveBeenCalledOnce();
  });
});
