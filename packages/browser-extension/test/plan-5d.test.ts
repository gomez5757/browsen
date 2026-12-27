import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function event() {
  let handler: (...args: unknown[]) => unknown;
  return { addListener(fn: typeof handler) { handler = fn; }, removeListener() {},
    emit: (...args: unknown[]) => handler(...args) };
}

async function setup(permissionLevel = 'no_ask') {
  vi.useFakeTimers();
  const port = { onMessage: event(), onDisconnect: event(), postMessage: vi.fn() };
  const runtime = { id: 'ext', getURL: (s: string) => 'chrome-extension://ext/' + s,
    connectNative: () => port, onMessage: event(), sendMessage: async () => {} };
  const local = { get: async () => ({ permissionLevel, modeEpoch: 4 }), set: async () => {}, remove: async () => {} };
  const commands = { onCommand: event(), getAll: async () => [] };
  const frame = { id: 'main', loaderId: 'old', url: 'https://example.test/' };
  const evaluate = vi.fn((expression: string): Promise<string> => runInNewContext(expression, { location: frame }));
  const sendCommand = vi.fn(async (_: unknown, method: string, params: Record<string, unknown>) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { ...frame } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate') return { result: { value: await evaluate(String(params.expression)) } };
    return {};
  });
  const attach = vi.fn(async () => {});
  vi.stubGlobal('chrome', { runtime, commands, debugger: { sendCommand, attach, onEvent: event(), onDetach: event(),
    getTargets: async () => [], detach: async () => {} }, tabs: { query: async () => [] }, webNavigation: {},
    notifications: { onClicked: event() }, storage: { local, session: { get: async () => ({}) } } });
  const spaces = await import('../src/mv3/spaces.js');
  vi.spyOn(spaces, 'isOwnedAgentTab').mockResolvedValue(true);
  vi.spyOn(spaces, 'touchSpaces').mockResolvedValue(undefined);
  const permissions = await import('../src/mv3/permissions.js');
  const approve = vi.spyOn(permissions, 'approveAction');
  const { register } = await import('../src/mv3/ownership.js');
  await import('../src/mv3/service-worker.js');
  const flush = () => vi.advanceTimersByTimeAsync(0);
  await flush();
  port.onMessage.emit({ ok: true, version: 2, capabilities: { features: [], security: [] } });
  const { connectionId } = port.postMessage.mock.lastCall![0];
  register(1, 2, '/agent', 'test');
  const result = () => port.postMessage.mock.calls.find(([m]) => m.requestId === 'request')?.[0];
  const dispatch = async (step: object = {}, fields: object = {}, run = false) => {
    const js = { do: 'eval', code: 'Promise.resolve(6*7)', ...step };
    port.onMessage.emit({ type: 'host:exec', connectionId, panicId: '', requestId: 'request', ownerId: 'agent',
      action: run ? 'tab.run' : 'tab.eval', args: { tabId: 1, ...run ? { steps: [js], snapshot: 'none' } : js },
      modeEpoch: 4, ...fields });
    await flush();
    return result();
  };
  return { dispatch, result, attach, sendCommand, evaluate, frame, approve, commands, flush, permissions };
}

it.each([true, false])('runs owned page code without approval (step=%s)', async run => {
  const { dispatch, approve, sendCommand } = await setup();
  expect(await dispatch(run ? {} : { world: 'MAIN' }, {}, run)).toMatchObject({
    ok: true, result: run ? { results: [{ value: 42 }] } : { value: 42 },
  });
  expect(approve).not.toHaveBeenCalled();
  const calls = sendCommand.mock.calls;
  expect(calls.some(([, m]) => m === 'Page.createIsolatedWorld')).toBe(run);
  const params = calls.find(([, m]) => m === 'Runtime.evaluate')![2];
  expect(params.contextId).toBe(run ? 7 : undefined);
  expect(params.returnByValue).toBe(true);
});

it.each(['read_only', 'ask_sensitive', 'ask_all'])('blocks %s before attach', async level => {
  const { dispatch, attach, sendCommand } = await setup(level);
  expect(await dispatch({}, {}, true)).toMatchObject({ error: 'EVAL_REQUIRES_NO_ASK' });
  expect(attach).not.toHaveBeenCalled();
  expect(sendCommand).not.toHaveBeenCalled();
});

it.each([
  [{ ownerId: 'other' }, 'TAB_NOT_AUTHORIZED'], [{ modeEpoch: 3 }, 'MODE_EPOCH_STALE'],
] as const)('rejects invalid dispatch %j', async (fields, error) => {
  const { dispatch, attach, sendCommand } = await setup();
  expect(await dispatch({}, fields)).toMatchObject({ error });
  expect(attach).not.toHaveBeenCalled();
  expect(sendCommand).not.toHaveBeenCalled();
});

it.each([{ world: 'other' }, { timeoutMs: Infinity }, { timeoutMs: -1 }, { code: 'x'.repeat(65537) }])
  ('validates arguments before CDP', async step => {
    const { dispatch, attach } = await setup();
    expect(await dispatch(step)).toMatchObject({ error: 'INVALID_REQUEST' });
    expect(attach).not.toHaveBeenCalled();
  });

it('discards a result after navigation', async () => {
  const { evaluate, frame, dispatch } = await setup();
  evaluate.mockImplementationOnce(async () => { frame.loaderId = 'new'; return '42'; });
  expect(await dispatch()).toMatchObject({ error: 'DOCUMENT_CHANGED' });
});

it('limits the result before CDP serialization', async () => {
  const { dispatch, evaluate } = await setup();
  expect(await dispatch({ code: '"x".repeat(90000)' })).toMatchObject({ error: 'RESULT_TOO_LARGE' });
  expect(await evaluate.mock.results[0]!.value).toBe('');
});

it.each([
  ['"😀".repeat(17000)', false, 'RESULT_TOO_LARGE'],
  ['"😀".repeat(16383)', false, 'ok'],
  ['"😀".repeat(500000)', true, 'RESULT_TOO_LARGE'],
] as const)('measures UTF-8 bytes and respects surrogate pairs for %s (save=%s)', async (code, saveResult, outcome) => {
  const { dispatch } = await setup();
  const res = await dispatch({ code, ...(saveResult && { saveResult: true }) });
  if (outcome === 'ok') expect(res).toMatchObject({ ok: true, result: { value: '😀'.repeat(16383) } });
  else expect(res).toMatchObject({ error: outcome });
});

it.each(['new Promise(()=>{})', 'while(true){}'])('interrupts %s', async code => {
  const { dispatch, result, evaluate, sendCommand } = await setup();
  evaluate.mockReturnValueOnce(new Promise(() => {}));
  expect(await dispatch({ code, timeoutMs: 20 })).toBeUndefined();
  await vi.advanceTimersByTimeAsync(20);
  expect(result()).toMatchObject({ error: 'RUN_DEADLINE' });
  expect(sendCommand.mock.calls.some(([, m]) => m === 'Runtime.terminateExecution')).toBe(true);
});

it.each(['PANIC_ACTIVE', 'MODE_EPOCH_STALE'])('interrupts an active page on %s', async error => {
  const { dispatch, result, evaluate, sendCommand, commands, flush, permissions } = await setup();
  evaluate.mockReturnValueOnce(new Promise(() => {}));
  expect(await dispatch()).toBeUndefined();
  if (error === 'PANIC_ACTIVE') commands.onCommand.emit('panic-stop');
  else await permissions.updatePermission('ask_all', true);
  await flush();
  expect(result()).toMatchObject({ error });
  expect(sendCommand.mock.calls.some(([, m]) => m === 'Runtime.terminateExecution')).toBe(true);
});
