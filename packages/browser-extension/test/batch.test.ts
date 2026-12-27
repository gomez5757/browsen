import { i18n } from './i18n.js';
import { afterEach, expect, it, vi } from 'vitest';
import { executeLiveAction } from '../src/mv3/live-exec.js';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { approveBatch, approvalSource, batchApproval, clearBatchApprovals, updatePermission, type Level } from '../src/mv3/permissions.js';
import { runSteps } from '../src/mv3/run-steps.js';
import { handover } from '../src/mv3/user-io.js';
import { captureTabScreenshot } from '../src/mv3/page-screenshot.js';

vi.mock('../src/mv3/user-io.js', async original => ({
  ...await original<typeof import('../src/mv3/user-io.js')>(), handover: vi.fn(async () => ({ status: 'done' })),
}));
vi.mock('../src/mv3/page-screenshot.js', () => ({ captureTabScreenshot: vi.fn(async () => ({ mimeType: 'image/webp', data: 'image' })) }));
vi.mock('../src/mv3/page-tree.js', async original => ({
  ...await original<typeof import('../src/mv3/page-tree.js')>(),
  lookupRef: (_id: number, ref: string) => ({ fk: '', frameId: 'F0', backendNodeId: Number(ref.slice(1)) }),
}));

type Listener = (source: chrome.debugger.DebuggerSession, method: string, params: object) => void;
function page(initial: Level = 'ask_sensitive') {
  const saved = { permissionLevel: initial };
  let origin = 'https://app.test';
  const listeners = new Set<Listener>();
  const sendCommand = vi.fn(async (_target: unknown, method: string, params: Record<string, unknown> = {}): Promise<unknown> => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F0', securityOrigin: origin } } };
    if (method === 'Runtime.evaluate' && String(params.expression).includes('activeElement')) return { result: { objectId: 'focus' } };
    if (method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('frameElement')) return { result: { value: true } };
    if (method === 'DOM.resolveNode') return { object: { objectId: `obj-${params.backendNodeId}` } };
    if (method === 'DOM.getContentQuads') return { quads: [[0, 0, 20, 0, 20, 20, 0, 20]] };
    if (method === 'Runtime.callFunctionOn') return { result: { value: String(params.functionDeclaration).includes('input?.form') ? false : { top: true } } };
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'n',
      role: { value: params.objectId === 'obj-2' ? 'menuitem' : 'button' }, name: { value: params.objectId === 'obj-2' ? 'Delete' : 'More' } }] };
    return {};
  });
  vi.stubGlobal('chrome', {
    i18n,
    debugger: { sendCommand, onEvent: { addListener: (l: Listener) => listeners.add(l), removeListener: (l: Listener) => listeners.delete(l) } },
    storage: { local: { get: async () => ({ ...saved }), set: async (value: object) => Object.assign(saved, value) } },
  });
  const root = { tabId: 7 };
  const session: TabSession = { tabId: 7, root, target: () => root, children: new Map(), check() {}, left: () => 60_000,
    reqs: new Map(), netOn: false, loading: false };
  return { session, sendCommand, saved, listeners, navigate: (url: string) => { origin = url; },
    emit: (status: number, headers: object = {}) => {
      for (const listener of listeners) listener(root, 'Network.responseReceived', { response: { url: 'https://app.test/data', status, headers } });
    } };
}
const request = { origin: 'https://app.test', planId: 'p_1', summary: '2 elementos · borrar' };
const click = { do: 'click', ref: 'e2' };

it.each([false, true])('rejects a committed redirect when opening a tab (blocked: %s)', async blocked => {
  page('no_ask');
  const committed = { id: 7, url: 'https://other.test/', status: 'complete' };
  Object.assign(chrome, { tabs: { create: async () => ({ id: 7 }), get: async () => committed, remove: async () => {} } });
  await expect(executeLiveAction('tabs.open', { url: request.origin, reuseExisting: false, reuseExactUrl: false }, {
    attachedTabs: new Set(), auth: async () => {}, okSite: url => {
      if (blocked && url === committed.url) throw new Error('SITE_BLOCKED');
    },
  })).rejects.toThrow(blocked ? 'SITE_BLOCKED' : 'ORIGIN_CHANGED');
});

// Found by the tester on 2026-12-24: http to https or a login page gave a bare ORIGIN_CHANGED and left a tab behind.
it('returns the tab of an ordinary opening that the site sent elsewhere, and says where', async () => {
  page('no_ask');
  const committed = { id: 7, url: 'https://other.test/', status: 'complete' };
  Object.assign(chrome, { tabs: { create: async () => ({ id: 7 }), get: async () => committed } });
  expect(await executeLiveAction('tabs.open', { url: request.origin, reuseExisting: false }, {
    attachedTabs: new Set(), auth: async () => {} })).toMatchObject({ id: 7, redirectedTo: 'https://other.test' });
});

it('keeps recipe tab locations private after the row scope has ended', async () => {
  page('no_ask');
  const url = `${request.origin}/status/mock-row-key`;
  const tab = { id: 7, url, title: 'mock-row-key', status: 'complete' };
  const storage: Record<string, unknown> = {};
  Object.assign(chrome.storage, { session: {
    get: async (key: string) => ({ [key]: storage[key] }), set: async (data: object) => Object.assign(storage, data),
  } });
  Object.assign(chrome, { tabs: { create: async () => ({ id: 7 }), update: async () => tab,
    get: async () => tab, query: async () => [tab] } });
  const ctx = { attachedTabs: new Set<number>(), auth: async () => {} };
  await executeLiveAction('tabs.open', { url, reuseExisting: false, __daemon: { planId: request.planId, privateUrl: true } }, ctx);
  expect(await executeLiveAction('tabs.list', {}, ctx)).toMatchObject([{ id: 7, url: request.origin, title: '' }]);
});

it('opens a fresh tab instead of reusing one that showed a private recipe row', async () => {
  page('no_ask');
  const storage: Record<string, unknown> = {};
  Object.assign(chrome.storage, { session: {
    get: async (key: string) => ({ [key]: storage[key] }), set: async (data: object) => Object.assign(storage, data),
  } });
  const tabs = new Map<number, { id: number; url: string; title: string; status: string }>();
  const create = vi.fn(async ({ url }: { url: string }) => {
    const tab = { id: tabs.size + 7, url, title: url.endsWith('paneles') ? 'Paneles' : 'mock-row-key', status: 'complete' };
    tabs.set(tab.id, tab);
    return tab;
  });
  const update = vi.fn(async (id: number, change: { url?: string }) => Object.assign(tabs.get(id)!, change));
  Object.assign(chrome, { tabs: { create, update, get: async (id: number) => tabs.get(id), query: async () => [...tabs.values()] } });
  const ctx = { attachedTabs: new Set<number>(), auth: async () => {} };
  await executeLiveAction('tabs.open', { url: `${request.origin}/status/mock-row-key`, reuseExisting: false,
    __daemon: { planId: request.planId, privateUrl: true } }, ctx);
  update.mockClear();
  const opened = await executeLiveAction('tabs.open', { url: `${request.origin}/paneles`, reuseUserTabs: true }, ctx);
  expect(opened).toMatchObject({ id: 8, url: `${request.origin}/paneles`, title: 'Paneles' });
  expect(update).not.toHaveBeenCalled();
});

// Found by the tester on 2026-12-18: going back in a private batch tab showed the row key in tabs, spaces and reads.
it('locks a private batch tab for the agent and never reuses a tab for a private row', async () => {
  page('no_ask');
  const storage: Record<string, unknown> = {};
  Object.assign(chrome.storage, { session: {
    get: async (key: string) => ({ [key]: storage[key] }), set: async (data: object) => Object.assign(storage, data),
  } });
  const tabs = new Map<number, { id: number; url: string; title: string; status: string }>([
    [5, { id: 5, url: `${request.origin}/home`, title: 'Home', status: 'complete' }]]);
  const create = vi.fn(async ({ url }: { url: string }) => {
    const tab = { id: 7, url, title: 'row', status: 'complete' };
    tabs.set(7, tab);
    return tab;
  });
  Object.assign(chrome, { tabs: { create, get: async (id: number) => tabs.get(id), query: async () => [...tabs.values()],
    update: async (id: number, change: object) => Object.assign(tabs.get(id)!, change) } });
  const ctx = { attachedTabs: new Set<number>(), auth: async () => {} };
  const opened = await executeLiveAction('tabs.open', { url: `${request.origin}/status/mock-row-key`,
    __daemon: { planId: request.planId, privateUrl: true } }, ctx);
  expect(opened).toMatchObject({ id: 7 });
  expect(create).toHaveBeenCalledOnce();
  for (const [action, args] of [['tab.read', {}], ['tab.tree', {}], ['tab.run', { steps: [{ do: 'back' }] }], ['tab.screenshot', {}],
    ['tabs.open', { url: `${request.origin}/other` }], ['user.handover', { reason: 'login' }], ['download.watch', {}]] as const) {
    await expect(executeLiveAction(action, { tabId: 7, ...args }, ctx), action).rejects.toThrow('TAB_PRIVATE_BATCH');
  }
});

it.each([false, true])('stops goto after a committed redirect even with continueOnError (recipe: %s)', async recipe => {
  const setup = page('no_ask');
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.navigate') setup.navigate('https://other.test');
    if (method === 'Runtime.evaluate') return { result: { value: 'complete' } };
    return original(target, method, params);
  });
  const result = await runSteps(setup.session, {
    snapshot: false, continueOnError: true, ...(recipe && { expectedOrigin: request.origin, __daemon: { recipe: true } }),
    steps: [{ do: 'goto', url: `${request.origin}/next` }, { do: 'goto', url: `${request.origin}/again` }],
  });
  expect(result).toMatchObject({ ok: false, results: [{ error: 'ORIGIN_CHANGED' }] });
  expect(setup.sendCommand.mock.calls.filter(([, method]) => method === 'Page.navigate')).toHaveLength(1);
});

it('does not dispatch probe cleanup after the permission becomes read_only', async () => {
  const setup = page('ask_sensitive');
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getPartialAXTree') setup.saved.permissionLevel = 'read_only';
    return original(target, method, params);
  });
  await runSteps(setup.session, { steps: [click], __daemon: { probe: true, planId: 'p_1' } });
  expect(setup.sendCommand.mock.calls.some(([, method]) => method.startsWith('Input.'))).toBe(false);
});

it('stops the probe before generating a local PDF', async () => {
  const { session, sendCommand } = page('ask_all');
  const save = vi.fn(() => true);
  const result = await runSteps(session, { steps: [{ do: 'pdf' }], __daemon: { probe: true, planId: 'p_1' } }, save);
  expect(result).toMatchObject({ ok: true, stoppedBefore: 0 });
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Page.printToPDF')).toBe(false);
  expect(save).not.toHaveBeenCalled();
});

it('refuses a cross-origin link before dispatching an approved click', async () => {
  const setup = page();
  const { token } = await approveBatch(request, {});
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('a[href]')) {
      return { result: { value: ['https://other.test/'] } };
    }
    return original(target, method, params);
  });
  const result = await runSteps(setup.session, { expectedOrigin: request.origin, snapshot: false, steps: [{ do: 'click', ref: 'e1' }],
    __daemon: { planId: request.planId, batchToken: token, evidence: false } });
  expect(result).toMatchObject({ ok: false, results: [{ error: 'GOTO_OTHER_ORIGIN' }] });
  expect(setup.sendCommand.mock.calls.some(([, method]) => method.startsWith('Input.'))).toBe(false);
});

it('does not send an approved key to a focused child frame of unknown origin', async () => {
  const setup = page();
  const { token } = await approveBatch(request, {});
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('frameElement')) return { result: { value: 'frame' } };
    return original(target, method, params);
  });
  const result = await runSteps(setup.session, { expectedOrigin: request.origin, snapshot: false, steps: [{ do: 'press', key: 'a' }],
    __daemon: { planId: request.planId, batchToken: token, evidence: false } });
  expect(result).toMatchObject({ ok: false, results: [{ error: 'ORIGIN_CHANGED' }] });
  expect(setup.sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchKeyEvent')).toBe(false);
});

it('rechecks the grant after authorizing a tab for a batch navigation', async () => {
  const { saved } = page();
  const { token } = await approveBatch(request, {});
  const update = vi.fn(async () => ({ id: 7, url: request.origin, status: 'complete' }));
  Object.assign(chrome, { tabs: { update, get: async () => ({ id: 7, url: request.origin, status: 'complete' }) } });
  await expect(executeLiveAction('tabs.open', { tabId: 7, url: request.origin,
    __daemon: { planId: request.planId, batchToken: token } }, {
    attachedTabs: new Set(), auth: async () => { saved.permissionLevel = 'read_only'; },
  })).rejects.toThrow('ACTION_NOT_ALLOWED');
  expect(update).not.toHaveBeenCalled();
});

afterEach(() => {
  clearBatchApprovals();
  vi.clearAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('reuses one plan approval, binds its origin and plan, and expires after 24 hours', async () => {
  page();
  vi.useFakeTimers();
  const { token } = await approveBatch(request, {});
  expect(token).toEqual(expect.any(String));
  expect(await approveBatch({ ...request, row: 2 }, {})).toEqual({ token });
  expect(handover).toHaveBeenCalledTimes(1);
  expect(batchApproval('ask_sensitive', 'https://app.test/path', { planId: 'p_1', batchToken: token })).toBe('batch');
  for (const [url, planId] of [['https://other.test', 'p_1'], ['https://app.test', 'p_2']]) {
    expect(() => batchApproval('ask_sensitive', url!, { planId, batchToken: token })).toThrow('BATCH_APPROVAL_REQUIRED');
  }
  vi.advanceTimersByTime(86_400_000);
  expect(() => batchApproval('ask_sensitive', request.origin, { planId: 'p_1', batchToken: token })).toThrow('BATCH_APPROVAL_REQUIRED');
});

it('bounds completed plan grants in a long-lived worker', async () => {
  page();
  const { token } = await approveBatch(request, {});
  for (let i = 0; i < 64; i++) await approveBatch({ ...request, planId: `p_other_${i}` }, {});
  expect(() => batchApproval('ask_sensitive', request.origin, { planId: request.planId, batchToken: token }))
    .toThrow('BATCH_APPROVAL_REQUIRED');
});

it('asks once per row in ask_all and names the row in the approval', async () => {
  page('ask_all');
  const first = await approveBatch({ ...request, row: 3 }, {});
  expect(await approveBatch({ ...request, row: 3 }, {})).toEqual(first);
  expect(batchApproval('ask_all', request.origin, { planId: 'p_1', row: 3, batchToken: first.token })).toBe('batch');
  expect(() => batchApproval('ask_all', request.origin, { planId: 'p_1', row: 4, batchToken: first.token })).toThrow('BATCH_APPROVAL_REQUIRED');
  await approveBatch({ ...request, row: 4 }, {});
  expect(handover).toHaveBeenCalledTimes(2);
  expect(vi.mocked(handover).mock.calls[0]?.[0].message).toContain('#3');
  await expect(approveBatch(request, {})).rejects.toThrow('INVALID_BATCH');
});

it('revokes approvals at read_only and panic, including an approval still waiting for the user', async () => {
  page();
  const { token } = await approveBatch(request, {});
  await updatePermission('read_only', true);
  await updatePermission('ask_sensitive', true);
  expect(() => batchApproval('ask_sensitive', request.origin, { planId: 'p_1', batchToken: token })).toThrow('BATCH_APPROVAL_REQUIRED');
  let finish: ((value: { status: 'done' }) => void) | undefined;
  vi.mocked(handover).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = approveBatch(request, {});
  await vi.waitFor(() => expect(finish).toBeDefined());
  clearBatchApprovals();
  finish!({ status: 'done' });
  await expect(pending).rejects.toThrow('BATCH_APPROVAL_REQUIRED');
});

it('requires no token in no_ask, rejects read_only and forces new-site secret approval in ask_sensitive', async () => {
  const { saved } = page('no_ask');
  expect(await approveBatch(request, {})).toEqual({});
  expect(handover).not.toHaveBeenCalled();
  expect(approvalSource('ask_sensitive', request.origin, true, 'batch')).toBe('batch');
  expect(approvalSource('ask_sensitive', request.origin, true, 'batch', true)).toBe('user');
  expect(approvalSource('no_ask', request.origin, true, 'batch', true)).toBe('batch');
  saved.permissionLevel = 'read_only';
  await expect(approveBatch(request, {})).rejects.toThrow('ACTION_NOT_ALLOWED');
});

it('does not let a plan-wide approval cover ask_all rows after tightening permissions', async () => {
  const { saved } = page();
  const { token } = await approveBatch(request, {});
  saved.permissionLevel = 'ask_all';
  expect(() => batchApproval('ask_all', request.origin, { planId: request.planId, row: 1, batchToken: token })).toThrow('BATCH_APPROVAL_REQUIRED');
});

it('does not widen an ask_all row token into a plan approval after changing to ask_sensitive', async () => {
  const { saved } = page('ask_all');
  const { token } = await approveBatch({ ...request, row: 1 }, {});
  saved.permissionLevel = 'ask_sensitive';
  expect(() => batchApproval('ask_sensitive', request.origin, { planId: request.planId, row: 2, batchToken: token })).toThrow('BATCH_APPROVAL_REQUIRED');
  const plan = await approveBatch(request, {});
  expect(plan.token).not.toBe(token);
  expect(handover).toHaveBeenCalledTimes(2);
});

it('blocks missing tokens before opening tabs or executing steps, even with continueOnError', async () => {
  const { session, sendCommand } = page('ask_all');
  await expect(executeLiveAction('tabs.open', { url: request.origin, __daemon: { planId: 'p_1', row: 1 } }, { attachedTabs: new Set(), auth: async () => {} }))
    .rejects.toThrow('BATCH_APPROVAL_REQUIRED');
  const result = await runSteps(session, { snapshot: false, continueOnError: true, steps: [click, click], __daemon: { planId: 'p_1', row: 1 } });
  expect(result).toMatchObject({ ok: false, results: [{ error: 'BATCH_APPROVAL_REQUIRED' }] });
  expect(sendCommand.mock.calls.some(([, method]) => method.startsWith('Input.'))).toBe(false);
});

it('checks the token again after a same-run navigation to another origin', async () => {
  const setup = page();
  const { token } = await approveBatch(request, {});
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    const result = await original(target, method, params);
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') setup.navigate('https://other.test');
    return result;
  });
  const result = await runSteps(setup.session, { snapshot: false, steps: [click, click], __daemon: { planId: 'p_1', batchToken: token, evidence: false } });
  expect(result).toMatchObject({ ok: false, results: [{ ok: true, approvedBy: 'batch' }, { error: 'BATCH_APPROVAL_REQUIRED' }] });
  expect(captureTabScreenshot).not.toHaveBeenCalled();
  expect(setup.listeners.size).toBe(0);
});

it('probes safe steps without prompts and escapes before a delicate menu item, without page output', async () => {
  const { session, sendCommand } = page('ask_all');
  const result = await runSteps(session, { steps: [{ do: 'click', ref: 'e1' }, click], __daemon: { probe: true, planId: 'p_1' } });
  expect(result).toEqual({ ok: true, probe: 'stopped_before_delicate', stoppedBefore: 1 });
  expect(handover).not.toHaveBeenCalled();
  expect(sendCommand.mock.calls.filter(([, method, p]) => method === 'Input.dispatchMouseEvent' && p?.type === 'mouseReleased')).toHaveLength(1);
  expect(sendCommand.mock.calls.some(([, method, p]) => method === 'Input.dispatchKeyEvent' && p?.key === 'Escape')).toBe(true);
  expect(captureTabScreenshot).not.toHaveBeenCalled();
});

it('stops a probe before an ordinary-looking native submit button', async () => {
  const setup = page('ask_all');
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('input?.form')) return { result: { value: true } };
    return original(target, method, params);
  });
  expect(await runSteps(setup.session, { steps: [{ do: 'click', ref: 'e1' }], __daemon: { probe: true } }))
    .toEqual({ ok: true, probe: 'stopped_before_delicate', stoppedBefore: 0 });
  expect(setup.sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchMouseEvent')).toBe(false);
  expect(handover).not.toHaveBeenCalled();
});

it('only captures masked evidence when the daemon selects the row', async () => {
  vi.useFakeTimers();
  const setup = page('no_ask');
  const pending = runSteps(setup.session, { snapshot: false, steps: [click], __daemon: { planId: 'p_1', evidence: true } });
  await vi.advanceTimersByTimeAsync(1100);
  expect(await pending).toMatchObject({ ok: true, results: [{ evidence: { before: { data: 'image' }, after: { data: 'image' } } }] });
  expect(captureTabScreenshot).toHaveBeenCalledTimes(2);
  expect(captureTabScreenshot).toHaveBeenCalledWith(setup.session, expect.objectContaining({ maskSensitive: true }));
});

it.each([{ dialog: 'accept' }, { fromEnv: 'KEY' }, { saveSecret: { key: 'KEY' } }, { __daemon: { secret: 'KEY' } }, { newPassword: { username: 'name' } }])(
  'stops probes before secret or dialog policies %j', async extra => {
    const { session, sendCommand } = page('no_ask');
    expect(await runSteps(session, { snapshot: false, steps: [{ do: 'fill', ref: 'e1', value: 'secret', ...extra }], __daemon: { probe: true } }))
      .toEqual({ ok: true, probe: 'stopped_before_delicate', stoppedBefore: 0 });
    expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.insertText')).toBe(false);
  });

it.each([false, true])('escapes after a completed probe only if its origin remains unchanged (changed: %s)', async changed => {
  const setup = page('ask_all');
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    const result = await original(target, method, params);
    if (changed && method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') setup.navigate('https://other.test');
    return result;
  });
  expect(await runSteps(setup.session, { steps: [{ do: 'click', ref: 'e1' }], __daemon: { probe: true } })).toEqual({ ok: true, probe: 'completed' });
  expect(setup.sendCommand.mock.calls.some(([, method, p]) => method === 'Input.dispatchKeyEvent' && p?.key === 'Escape')).toBe(!changed);
});

it.each([429, 200])('reports rate limits after the last successful action (HTTP %s)', async status => {
  const setup = page('no_ask');
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') setup.emit(status, { 'x-rate-limit-remaining': '0', 'retry-after': '60' });
    return original(target, method, params);
  });
  expect(await runSteps(setup.session, { snapshot: false, steps: [click], __daemon: { planId: 'p_1', evidence: false } }))
    .toMatchObject({ ok: status !== 429, rateLimit: { status, remaining: 0, retryAfter: 60 }, ...(status === 429 && { error: 'RATE_LIMIT' }) });
});

it('stops additional actions after a successful response exhausts the quota', async () => {
  const setup = page('no_ask');
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') setup.emit(200, { 'x-rate-limit-remaining': '0' });
    return original(target, method, params);
  });
  const result = await runSteps(setup.session, { snapshot: false, steps: [click, click], __daemon: { planId: 'p_1', evidence: false } });
  expect(result).toMatchObject({ ok: false, error: 'RATE_LIMIT', results: [{ ok: true }] });
  expect(setup.sendCommand.mock.calls.filter(([, method, p]) => method === 'Input.dispatchMouseEvent' && p?.type === 'mouseReleased')).toHaveLength(1);
});

it('stops before the first action when the navigation already returned HTTP 429', async () => {
  const setup = page('no_ask');
  const original = setup.sendCommand.getMockImplementation()!;
  setup.sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.evaluate' && String(params?.expression).includes('responseStatus===429')) return { result: { value: true } };
    return original(target, method, params);
  });
  expect(await runSteps(setup.session, { snapshot: false, steps: [click], __daemon: { planId: 'p_1', evidence: false } }))
    .toMatchObject({ ok: false, error: 'RATE_LIMIT', results: [], rateLimit: { status: 429 } });
  expect(setup.sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchMouseEvent')).toBe(false);
});

// Found by the final tester on 2026-12-18: Cancel on a schedule prompt still saved the schedule, and two prompts for the
// same recipe looked the same.
it.each([['cancelled', { approved: false, denied: true }], ['timeout', { approved: false }], ['done', { approved: true }]] as const)(
  'tells the daemon a schedule prompt was %s and names when it runs', async (status, reply) => {
    page();
    vi.mocked(handover).mockClear().mockResolvedValueOnce({ status });
    await expect(executeLiveAction('permissions.schedule', { recipeId: 'report', summary: 'daily 10:15 · query=x' },
      { attachedTabs: new Set(), auth: async () => {} })).resolves.toEqual(reply);
    expect(vi.mocked(handover).mock.calls[0]?.[0].message).toMatch(/delicados\. Daily 10:15 · query=x$/);
  });
