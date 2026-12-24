import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function event() {
  let emit: (...args: unknown[]) => unknown;
  return {
    addListener(fn: typeof emit) { emit = fn; },
    emit: (...args: unknown[]) => emit(...args),
  };
}

async function worker(data: Record<string, unknown> = {}) {
  vi.useFakeTimers();
  const port = { onMessage: event(), onDisconnect: event(), postMessage: vi.fn() };
  const runtime = { id: 'ext', getURL: (path: string) => 'chrome-extension://ext/' + path,
    connectNative: () => port, onMessage: event(), sendMessage: async () => {} };
  const local = {
    get: async () => ({ ...data }),
    set: async (patch: object) => { Object.assign(data, patch); },
    remove: async (key: string) => { delete data[key]; },
  };
  const commands = { onCommand: event(), getAll: async () => [] };
  vi.stubGlobal('chrome', { runtime, commands, debugger: {}, tabs: { query: async () => [] }, webNavigation: {}, notifications: { onClicked: event() },
    storage: { local, session: { get: async () => ({}) } } });
  const live = await import('../src/mv3/live-exec.js');
  const execute = vi.spyOn(live, 'executeLiveAction');
  await import('../src/mv3/service-worker.js');
  const flush = () => vi.advanceTimersByTimeAsync(0);
  await flush();
  port.onMessage.emit({ ok: true, version: 2, capabilities: { features: [], security: [] } });
  const { connectionId } = port.postMessage.mock.lastCall![0];
  const ui = (cmd: string, level?: string, url = runtime.getURL('popup/popup.html')) =>
    new Promise(resolve => {
      if (!runtime.onMessage.emit({ type: 'browsen:' + cmd, level }, { id: runtime.id, url }, resolve)) resolve(false);
    });
  const dispatch = async (requestId: string, fields: object = {}) => {
    port.onMessage.emit({ type: 'host:exec', connectionId, panicId: data.panicId ?? '', requestId,
      action: 'tabs.list', ...fields });
    await flush();
    return port.postMessage.mock.calls.find(([m]) => m.requestId === requestId)?.[0];
  };
  return { ui, dispatch, execute, port, commands, flush, data };
}

it('allows elevation only from the extension popup', async () => {
  const { ui, dispatch, data } = await worker();
  expect(await ui('permission', 'no_ask', 'https://example.test/')).toBe(false);
  expect(await dispatch('agent', { action: 'permissions.raise', args: { level: 'no_ask', fromPopup: true } }))
    .toMatchObject({ ok: false, error: 'PERMISSION_LOWERING_REQUIRES_POPUP' });
  expect(await ui('permission', 'no_ask')).toBe('no_ask');
  expect(data.modeEpoch).toBe(1);
});

it('rejects the initial epoch after a round trip through ask_all', async () => {
  const { ui, dispatch, data } = await worker({ permissionLevel: 'no_ask', modeEpoch: 5 });
  expect(await dispatch('restrict', { action: 'permissions.raise', args: { level: 'ask_all' } })).toMatchObject({ ok: true });
  await ui('permission', 'no_ask');
  expect(data.modeEpoch).toBe(7);
  expect(await dispatch('old', { modeEpoch: 5 })).toMatchObject({ error: 'MODE_REVOKED' });
});

it('latches shortcut panic across worker restarts until local resume', async () => {
  const first = await worker({ modeEpoch: 3 });
  first.commands.onCommand.emit('panic-stop');
  await first.flush();
  vi.resetModules();
  const { ui, dispatch } = await worker(first.data);
  expect(await ui('status')).toMatchObject({ panicLatched: true, modeEpoch: 4, panicAck: { epoch: 4, latched: true } });
  expect(await ui('resume', undefined, 'https://example.test/')).toBe(false);
  expect(await dispatch('blocked')).toMatchObject({ error: 'PANIC_ACTIVE' });
  expect(await ui('resume')).toBe(true);
  expect(await dispatch('resumed')).toMatchObject({ ok: true });
});

it('acknowledges panic while the renderer remains unresponsive', async () => {
  const { ui, execute, dispatch, port } = await worker();
  execute.mockImplementationOnce(() => new Promise(() => {}));
  await dispatch('hung');
  expect(await ui('panic')).toBe(true);
  expect(port.postMessage).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'extension:panic', panicAck: { epoch: 1, latched: true, revokedAt: Date.now() },
  }));
  expect(execute.mock.calls[0]![2].signal?.aborted).toBe(true);
});

it('blocks fresh dispatch until the revoked operation confirms shutdown', async () => {
  const { ui, execute, dispatch, flush } = await worker({ permissionLevel: 'no_ask' });
  let finish!: () => void;
  execute.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({}); }));
  await dispatch('pending');
  await ui('permission', 'ask_all');
  expect(execute.mock.calls[0]![2].signal?.aborted).toBe(true);
  expect(await dispatch('early', { modeEpoch: 1 })).toMatchObject({ error: 'MODE_REVOKED' });
  expect(execute).toHaveBeenCalledOnce();
  finish();
  await flush();
  expect(await dispatch('fresh', { modeEpoch: 1 })).toMatchObject({ ok: true });
});

it('waits for Chrome to confirm detach even after the session cleanup returns', async () => {
  const { ui, dispatch } = await worker();
  const { register } = await import('../src/mv3/ownership.js');
  register(19, 1, '/owner', 'space');
  const getTargets = vi.fn().mockResolvedValueOnce([{ tabId: 19, attached: true }]).mockResolvedValue([]);
  Object.assign(chrome.debugger, { getTargets });
  await ui('permission', 'read_only');
  expect(await dispatch('waiting')).toMatchObject({ error: 'MODE_REVOKED' });
  await vi.advanceTimersByTimeAsync(500);
  expect(await dispatch('detached')).toMatchObject({ ok: true });
  expect(getTargets).toHaveBeenCalledTimes(2);
});
