import { afterEach, expect, it, vi, beforeEach } from 'vitest';

function setUp() {
  const listeners = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
  const attach = vi.fn(async () => {});
  const detach = vi.fn(async () => {});
  type Listener = Parameters<typeof chrome.debugger.onEvent.addListener>[0];
  const addListener = vi.fn<(handler: Listener) => void>();
  const sendCommand = vi.fn(async (
    _target: chrome.debugger.DebuggerSession, _method: string, _params?: Record<string, unknown>,
  ): Promise<unknown> => ({}));
  vi.stubGlobal('chrome', {
    debugger: { attach, detach, sendCommand, onEvent: { addListener }, onDetach: listeners() },
    tabs: { onRemoved: listeners() },
  });
  const emit = (...args: Parameters<Listener>) => addListener.mock.calls[0]![0](...args);
  return { attach, detach, sendCommand, emit };
}

// These tests check the cleanup after each action, so the debugger is let go right away.
beforeEach(async () => { (await import('../src/mv3/cdp-session.js')).setDebuggerLinger(0); });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { open, opened };
}

it('runs one request at a time per tab, while other tabs go in parallel', async () => {
  const { attach } = setUp();
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  const log: string[] = [];
  const first = gate();
  const other = gate();
  const ctx = () => ({ attachedTabs: new Set<number>() });

  const a = withTabSession(7, ctx(), async () => { log.push('a start'); await first.opened; log.push('a end'); });
  const b = withTabSession(7, ctx(), async () => { log.push('b start'); });
  const c = withTabSession(8, ctx(), async () => { log.push('c start'); await other.opened; log.push('c end'); });
  await vi.waitFor(() => expect(log).toEqual(expect.arrayContaining(['a start', 'c start'])));
  expect(log).not.toContain('b start');

  other.open();
  await c;
  expect(log).not.toContain('b start');
  first.open();
  await Promise.all([a, b]);
  expect(log.indexOf('b start')).toBeGreaterThan(log.indexOf('a end'));
  expect(attach).toHaveBeenCalledTimes(3);
});

it('drops a queued request that was cancelled or ran out of time before its turn, without attaching', async () => {
  const { attach } = setUp();
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  const first = gate();
  const running = withTabSession(7, { attachedTabs: new Set() }, () => first.opened);
  await vi.waitFor(() => expect(attach).toHaveBeenCalledTimes(1));

  const controller = new AbortController();
  const cancelled = withTabSession(7, { attachedTabs: new Set(), signal: controller.signal }, async () => 'ran');
  const late = withTabSession(7, { attachedTabs: new Set(), deadline: Date.now() + 20 }, async () => 'ran');
  const cancelledCheck = expect(cancelled).rejects.toThrow('CANCELLED');
  const lateCheck = expect(late).rejects.toThrow('RUN_DEADLINE');
  const next = vi.fn(async () => 'ran next');
  const successor = withTabSession(7, { attachedTabs: new Set() }, next);
  controller.abort();
  await Promise.all([cancelledCheck, lateCheck]);
  expect(next).not.toHaveBeenCalled();
  first.open();
  await running;
  await expect(successor).resolves.toBe('ran next');
  expect(attach).toHaveBeenCalledTimes(2);
});

it('checks current authorization only after a queued request acquires the tab lock', async () => {
  const { attach } = setUp();
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  const held = gate();
  const entered = gate();
  const attachedTabs = new Set<number>();
  const active = withTabSession(7, { attachedTabs }, async () => { entered.open(); await held.opened; });
  await entered.opened;
  const auth = vi.fn(async () => { throw new Error('TAB_NOT_AUTHORIZED'); });
  const run = vi.fn(async () => {});
  const queued = withTabSession(7, { attachedTabs, auth }, run, { access: 'write' });
  const rejected = expect(queued).rejects.toThrow('TAB_NOT_AUTHORIZED');
  expect(auth).not.toHaveBeenCalled();
  held.open();
  await active;
  await rejected;
  expect(auth).toHaveBeenCalledExactlyOnceWith(7, 'write');
  expect(attach).toHaveBeenCalledTimes(1);
  expect(run).not.toHaveBeenCalled();
});

it('immediately detaches every temporary session even while commands or detach are hung', async () => {
  vi.useFakeTimers();
  const { detach } = setUp();
  const { abortAllSessions, withTabSession } = await import('../src/mv3/cdp-session.js');
  const held = gate();
  const run = vi.fn(() => held.opened);
  const pending = [7, 8, 9].map(id => withTabSession(id, { attachedTabs: new Set([9]) }, run));
  await vi.advanceTimersByTimeAsync(0);
  expect(run).toHaveBeenCalledTimes(3);

  const delayedDetach = gate();
  detach.mockImplementationOnce(() => delayedDetach.opened);
  const stopped = abortAllSessions();
  expect(detach.mock.calls).toEqual([[{ tabId: 7 }], [{ tabId: 8 }]]);
  await vi.advanceTimersByTimeAsync(1500);
  await stopped;
  delayedDetach.open();
  held.open();
  await Promise.all(pending);
  await abortAllSessions();
  expect(detach).toHaveBeenCalledTimes(2);
});

it('times out a hung dialog cleanup, forces temporary detach, and releases the lock', async () => {
  vi.useFakeTimers();
  const { detach, emit, sendCommand } = setUp();
  const { trackDialogs, withTabSession } = await import('../src/mv3/cdp-session.js');
  const hung = gate();
  const root = { tabId: 7 };
  sendCommand.mockImplementation(async (_target, method) => {
    if (method === 'Page.handleJavaScriptDialog') await hung.opened;
    return {};
  });
  detach.mockImplementationOnce(() => hung.opened);
  const pending = withTabSession(7, { attachedTabs: new Set() }, async session => {
    await trackDialogs(session);
    emit(root, 'Page.javascriptDialogOpening', { type: 'alert' });
    return 'ran';
  });
  const next = vi.fn(async () => 'next');
  const successor = withTabSession(7, { attachedTabs: new Set() }, next);
  await vi.advanceTimersByTimeAsync(1000);
  expect(detach).toHaveBeenCalledWith(root);
  expect(next).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  await expect(pending).resolves.toBe('ran');
  await expect(successor).resolves.toBe('next');
  hung.open();
});

it('purges only reqs requests belonging to a detached child target', async () => {
  const { emit } = setUp();
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  const root = { tabId: 7 };
  await withTabSession(7, { attachedTabs: new Set() }, async session => {
    emit(root, 'Target.attachedToTarget', { sessionId: 'S1', targetInfo: { type: 'iframe', targetId: 'F1' } });
    emit({ ...root, sessionId: 'S1' }, 'Network.requestWillBeSent', { requestId: 'r' });
    emit(root, 'Network.requestWillBeSent', { requestId: 'r' });
    expect([...session.reqs.keys()]).toEqual(['S1:r', ':r']);
    emit(root, 'Target.detachedFromTarget', { sessionId: 'S1' });
    expect(session.children.has('F1')).toBe(false);
    expect([...session.reqs.keys()]).toEqual([':r']);
  });
});

it('only emulates focus for actions, never for reads', async () => {
  setUp();
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  await withTabSession(7, { attachedTabs: new Set() }, async () => undefined, { focus: false });
  await withTabSession(7, { attachedTabs: new Set() }, async () => undefined);
  const focusCalls = vi.mocked(chrome.debugger.sendCommand).mock.calls.filter(([, method]) => method === 'Emulation.setFocusEmulationEnabled');
  expect(focusCalls).toHaveLength(1);
});

it('runs a background read with only root setup and cleanup when no child attaches', async () => {
  const { sendCommand, attach, detach } = setUp();
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  await withTabSession(7, { attachedTabs: new Set([7]) }, async session => {
    expect(session.children.size).toBe(0);
    expect(sendCommand).toHaveBeenCalledTimes(2);
  }, { focus: false });
  expect(sendCommand.mock.calls).toEqual([
    [{ tabId: 7 }, 'Page.setWebLifecycleState', { state: 'active' }],
    [{ tabId: 7 }, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true }],
    [{ tabId: 7 }, 'Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }],
  ]);
  expect(attach).not.toHaveBeenCalled();
  expect(detach).not.toHaveBeenCalled();
});

it.each([true, false])('sets attachedExternally to %s from the existing attachment', async attached => {
  setUp();
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  await expect(withTabSession(7, { attachedTabs: new Set(attached ? [7] : [8]) }, async session =>
    session.attachedExternally)).resolves.toBe(attached);
});

it('starts setup commands in parallel and waits for iframe attachment before running', async () => {
  const { emit, sendCommand } = setUp();
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  const setup = gate();
  const childAttach = gate();
  const root = { tabId: 7 };
  const child = { ...root, sessionId: 'S1' };
  sendCommand.mockImplementation(async (target, method) => {
    if (target.sessionId) await childAttach.opened;
    else {
      await setup.opened;
      if (method === 'Emulation.setFocusEmulationEnabled') throw new Error('Unsupported focus emulation');
    }
    return {};
  });
  const run = vi.fn(async () => 'ran');
  const pending = withTabSession(root.tabId, { attachedTabs: new Set() }, run);
  await vi.waitFor(() => {
    expect(sendCommand).toHaveBeenCalledWith(root, 'Emulation.setFocusEmulationEnabled', { enabled: true });
    expect(sendCommand).toHaveBeenCalledWith(root, 'Page.setWebLifecycleState', { state: 'active' });
    expect(sendCommand).toHaveBeenCalledWith(root, 'Target.setAutoAttach', expect.objectContaining({ autoAttach: true }));
  });
  expect(run).not.toHaveBeenCalled();
  emit(root, 'Target.attachedToTarget', { sessionId: child.sessionId, targetInfo: { type: 'iframe', targetId: 'F1' } });
  expect(sendCommand).toHaveBeenCalledWith(child, 'Target.setAutoAttach', expect.objectContaining({ autoAttach: true }));
  setup.open();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(run).not.toHaveBeenCalled();
  childAttach.open();
  await expect(pending).resolves.toBe('ran');
});

it('sends cleanup commands in parallel for an existing debugger attachment', async () => {
  const { attach, detach, sendCommand } = setUp();
  const { trackDialogs, trackNetwork, withTabSession } = await import('../src/mv3/cdp-session.js');
  const cleanup = gate();
  const root = { tabId: 7 };
  sendCommand.mockImplementation(async (_target, method, params) => {
    if (params?.autoAttach === false || params?.enabled === false || method === 'Network.disable' || method === 'Page.disable') {
      await cleanup.opened;
    }
    return {};
  });
  const pending = withTabSession(root.tabId, { attachedTabs: new Set([root.tabId]) }, async session => {
    await trackNetwork(session);
    await trackDialogs(session);
    return 'ran';
  });
  const finished = vi.fn();
  void pending.then(finished);
  await vi.waitFor(() => {
    expect(sendCommand).toHaveBeenCalledWith(root, 'Target.setAutoAttach', expect.objectContaining({ autoAttach: false }));
    expect(sendCommand).toHaveBeenCalledWith(root, 'Emulation.setFocusEmulationEnabled', { enabled: false });
    expect(sendCommand).toHaveBeenCalledWith(root, 'Network.disable', undefined);
    expect(sendCommand).toHaveBeenCalledWith(root, 'Page.disable', undefined);
  });
  expect(finished).not.toHaveBeenCalled();
  cleanup.open();
  await expect(pending).resolves.toBe('ran');
  expect(attach).not.toHaveBeenCalled();
  expect(detach).not.toHaveBeenCalled();
});

it('tracks dialogs in existing and newly attached iframe sessions and handles them on the emitting target', async () => {
  const { emit, sendCommand } = setUp();
  sendCommand.mockImplementation(async (target, method) => {
    if (method === 'Page.enable' && target.sessionId === 'S1') throw new Error('Unsupported Page domain');
    return {};
  });
  const { trackDialogs, withTabSession } = await import('../src/mv3/cdp-session.js');
  await withTabSession(7, { attachedTabs: new Set() }, async session => {
    const first = { tabId: 7, sessionId: 'S1' };
    const nested = { tabId: 7, sessionId: 'S2' };
    emit(session.root, 'Target.attachedToTarget', { sessionId: 'S1', targetInfo: { type: 'iframe', targetId: 'F1' } });
    await trackDialogs(session);
    emit(first, 'Target.attachedToTarget', { sessionId: 'S2', targetInfo: { type: 'iframe', targetId: 'F2' } });
    await trackDialogs(session);
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.enable').map(([target]) => target))
      .toEqual([session.root, first, nested]);

    session.onDlg = { action: 'accept', promptText: '' };
    emit(nested, 'Page.javascriptDialogOpening', { type: 'prompt', message: 'Nombre' });
    expect(sendCommand).toHaveBeenLastCalledWith(nested, 'Page.handleJavaScriptDialog', { accept: true, promptText: '' });
    expect(session.dlg).toEqual({ type: 'prompt', message: 'Nombre', handled: 'accept' });

    delete session.onDlg;
    emit(session.root, 'Page.javascriptDialogOpening', {});
    expect(sendCommand).toHaveBeenLastCalledWith(session.root, 'Page.handleJavaScriptDialog', { accept: false });
    expect(session.popup).toEqual({ type: 'alert', message: '' });
  });
});

it('marks the tab while Chrome brings it to the front to ask about leaving', async () => {
  const { emit } = setUp();
  const { settleDialog, trackDialogs, withTabSession } = await import('../src/mv3/cdp-session.js');
  await withTabSession(7, { attachedTabs: new Set() }, async session => {
    await trackDialogs(session);
    emit(session.root, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
    expect(session.leaving).toBe(true);
    await settleDialog(session);
    expect(session.leaving).toBe(false);
    emit(session.root, 'Page.javascriptDialogOpening', { type: 'alert' });
    expect(session.leaving).toBe(false);
  });
});

it('keeps a draft in a shared tab when a click or key leaves the page, even with dialog accept', async () => {
  const { emit, sendCommand } = setUp();
  const { trackDialogs, withTabSession } = await import('../src/mv3/cdp-session.js');
  await withTabSession(7, { attachedTabs: new Set() }, async session => {
    await trackDialogs(session);
    session.onDlg = { action: 'accept' };
    session.keepsDraft = true;
    emit(session.root, 'Page.javascriptDialogOpening', { type: 'beforeunload' });
    expect(sendCommand).toHaveBeenLastCalledWith(session.root, 'Page.handleJavaScriptDialog', { accept: false });
    expect(session.popup).toMatchObject({ type: 'beforeunload' });
    emit(session.root, 'Page.javascriptDialogOpening', { type: 'confirm', message: '¿Seguir?' });
    expect(sendCommand).toHaveBeenLastCalledWith(session.root, 'Page.handleJavaScriptDialog', { accept: true });
  });
});

it('asks the page whether it would stay, and silences it only when told to', async () => {
  const listeners = new Set<(e: { returnValue: string }) => void>([e => { e.returnValue = 'x'; }]);
  vi.stubGlobal('window', { dispatchEvent: (e: { returnValue: string }) => { listeners.forEach(f => f(e)); } });
  vi.stubGlobal('document', { createEvent: () => ({ initEvent() {}, defaultPrevented: false, returnValue: '' }), open: () => listeners.clear() });
  vi.stubGlobal('chrome', { scripting: { executeScript: async ({ func, args }: { func?: (name: string, args: unknown[]) => unknown; args: [string, unknown[]] }) => {
    // The file takes a moment to load, and nothing may be asked before.
    if (!func) { await new Promise(resolve => setTimeout(resolve, 20)); vi.stubGlobal('__browsenFrames', await import('../src/page/frames.js')); }
    return [{ result: func?.(...args) }];
  } } });
  const { asksToStay } = await import('../src/mv3/foreign-frames.js');
  vi.stubGlobal('navigator', { userActivation: { hasBeenActive: false } });
  expect(await asksToStay(7, true)).toBe(false);
  expect(listeners.size).toBe(1);
  vi.stubGlobal('navigator', { userActivation: { hasBeenActive: true } });
  expect(await asksToStay(7, false)).toBe(true);
  expect(await asksToStay(7, true)).toBe(false);
  expect(listeners.size).toBe(0);
  expect(await asksToStay(7, false)).toBe(false);
});

it('tracks main-frame navigation and ignores page events from child frames', async () => {
  const { emit, sendCommand } = setUp();
  sendCommand.mockImplementation(async (_target, method) => method === 'Page.getFrameTree'
    ? { frameTree: { frame: { id: 'F0' } } }
    : {});
  const { trackLoading, withTabSession } = await import('../src/mv3/cdp-session.js');
  await withTabSession(7, { attachedTabs: new Set() }, async session => {
    await trackLoading(session);
    emit(session.root, 'Page.frameStartedLoading', { frameId: 'F0' });
    expect(session).toMatchObject({ loading: true, navs: 1 });

    emit({ tabId: 7, sessionId: 'S1' }, 'Page.loadEventFired', {});
    emit(session.root, 'Page.frameNavigated', { frame: { id: 'F1', loaderId: 'child-loader' } });
    expect(session).toMatchObject({ loading: true, navs: 1 });
    expect(session.lastLoaderId).toBeUndefined();

    emit(session.root, 'Page.frameNavigated', { frame: { id: 'F0', loaderId: 'main-loader' } });
    expect(session).toMatchObject({ loading: true, navs: 2, lastLoaderId: 'main-loader' });
    emit(session.root, 'Page.loadEventFired', { timestamp: 2 });
    expect(session).toMatchObject({ loading: false, navs: 3 });

    emit(session.root, 'Page.frameStartedLoading', { frameId: 'F0' });
    emit(session.root, 'Page.frameStoppedLoading', { frameId: 'F0' });
    expect(session).toMatchObject({ loading: false, navs: 4, lastLoaderId: 'main-loader' });

    emit(session.root, 'Page.frameStartedLoading', { frameId: 'F0' });
    emit(session.root, 'Page.navigatedWithinDocument', { frameId: 'F1' });
    emit({ tabId: 7, sessionId: 'S1' }, 'Page.navigatedWithinDocument', { frameId: 'F0' });
    expect(session).toMatchObject({ loading: true, navs: 5 });
    emit(session.root, 'Page.navigatedWithinDocument', { frameId: 'F0' });
    expect(session).toMatchObject({ loading: false, navs: 6, lastLoaderId: 'main-loader' });
  });
});

it('clears loading on BackForwardCacheRestore frameNavigated events', async () => {
  const { emit, sendCommand } = setUp();
  sendCommand.mockImplementation(async (_target, method) => method === 'Page.getFrameTree'
    ? { frameTree: { frame: { id: 'F0' } } }
    : {});
  const { trackLoading, withTabSession } = await import('../src/mv3/cdp-session.js');
  await withTabSession(7, { attachedTabs: new Set() }, async session => {
    await trackLoading(session);
    emit(session.root, 'Page.frameStartedLoading', { frameId: 'F0' });
    expect(session.loading).toBe(true);
    emit(session.root, 'Page.frameNavigated', {
      type: 'BackForwardCacheRestore',
      frame: { id: 'F0', loaderId: 'bf-loader' },
    });
    expect(session).toMatchObject({ loading: false, navs: 2, lastLoaderId: 'bf-loader' });
  });
});

it('waits for pending dialog handling before detaching the debugger', async () => {
  const { emit, detach, sendCommand } = setUp();
  const dialogDone = gate();
  sendCommand.mockImplementation(async (_target, method) => {
    if (method === 'Page.handleJavaScriptDialog') {
      await dialogDone.opened;
      return {};
    }
    return {};
  });
  const { trackDialogs, withTabSession } = await import('../src/mv3/cdp-session.js');
  const done = withTabSession(7, { attachedTabs: new Set() }, async session => {
    await trackDialogs(session);
    emit(session.root, 'Page.javascriptDialogOpening', { type: 'alert', message: 'Wait' });
  });
  await vi.waitFor(() => expect(sendCommand).toHaveBeenCalledWith(
    { tabId: 7 }, 'Page.handleJavaScriptDialog', { accept: false },
  ));
  expect(detach).not.toHaveBeenCalled();
  dialogDone.open();
  await done;
  expect(detach).toHaveBeenCalledTimes(1);
});

it('allows at most one second for a pending dialog before releasing the debugger', async () => {
  vi.useFakeTimers();
  const { detach } = setUp();
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  const done = withTabSession(7, { attachedTabs: new Set() }, async session => {
    session.pend = new Promise(() => {});
  });
  await vi.advanceTimersByTimeAsync(999);
  expect(detach).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await done;
  expect(detach).toHaveBeenCalledExactlyOnceWith({ tabId: 7 });
});

it('refuses agent actions that write to a tab the user has for a handover', async () => {
  const { setHandedOver, withTabSession: run } = await import('../src/mv3/cdp-session.js');
  const work = vi.fn(async () => 'ran');
  setHandedOver(41, true);
  try {
    await expect(run(41, { attachedTabs: new Set() }, work, { access: 'write' })).rejects.toThrow('HANDOVER_IN_PROGRESS');
    expect(work).not.toHaveBeenCalled();
    // Letting go of the viewer's control must not end a handover that is still open.
    setHandedOver(41, true, 2);
    setHandedOver(41, false, 2);
    await expect(run(41, { attachedTabs: new Set() }, work, { access: 'write' })).rejects.toThrow('HANDOVER_IN_PROGRESS');
  } finally {
    setHandedOver(41, false);
  }
});

it('lets go of a tab when the viewer closes during a handover', async () => {
  const { holdForViewer, holdTab, releaseTab, releaseViewer } = await import('../src/mv3/cdp-session.js');
  const attach = vi.fn(async () => {}), detach = vi.fn(async () => {});
  vi.stubGlobal('chrome', { ...globalThis.chrome, debugger: { ...globalThis.chrome?.debugger, attach, detach,
    onEvent: { addListener() {}, removeListener() {} }, onDetach: { addListener() {}, removeListener() {} } } });
  await holdForViewer(43);
  const owns = await holdTab(43);
  await releaseViewer(43);
  expect(detach).not.toHaveBeenCalled();
  await releaseTab(43, owns);
  expect(attach).toHaveBeenCalledOnce();
  expect(detach).toHaveBeenCalledOnce();
});

it('finds a frame that only shows up as a debug target naming the page origin, like a password manager bar', async () => {
  setUp();
  Object.assign(globalThis.chrome, {
    webNavigation: { getAllFrames: async () => [{ url: 'http://127.0.0.1:5000/form.html' }] },
    runtime: { getURL: () => 'chrome-extension://own/' },
    tabs: { onRemoved: { addListener: vi.fn(), removeListener: vi.fn() }, get: async () => ({ url: 'http://127.0.0.1:5000/next.html' }) },
    scripting: { executeScript: async () => [{ result: 0 }] },
  });
  Object.assign(globalThis.chrome.debugger, { getTargets: async () => [
    { url: 'chrome-extension://own/mv3/service-worker.js' },
    { url: 'chrome-extension://pqrspqrspqrspqrspqrspqrspqrspqrs/bar.html?parentOrigin=https%3A%2F%2Fother.example' },
    { url: 'chrome-extension://nngceckbapebfimnlniiiahkandclblb/notification/bar.html?parentOrigin=http%3A%2F%2F127.0.0.1%3A5000' },
  ] });
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  const lost = async () => { throw new Error('Debugger is not attached to the tab with id: 7.'); };
  await expect(withTabSession(7, { attachedTabs: new Set() }, lost)).rejects.toThrow('FOREIGN_EXTENSION_FRAME:nngceckbapebfimnlniiiahkandclblb');

  Object.assign(globalThis.chrome.debugger, { getTargets: async () => [] });
  await expect(withTabSession(7, { attachedTabs: new Set() }, lost)).rejects.toThrow('Debugger is not attached');
});

it('names the other extension whose frame keeps the debugger out of the tab', async () => {
  const { attach } = setUp();
  attach.mockRejectedValue(new Error('Cannot access a chrome-extension:// URL of different extension'));
  Object.assign(globalThis.chrome, {
    webNavigation: { getAllFrames: async () => [{ url: 'https://example.com/' }, { url: 'chrome-extension://own/card.html' },
      { url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/menu.html' }] },
    runtime: { getURL: () => 'chrome-extension://own/' },
    scripting: { executeScript: async () => [{ result: 0 }] },
  });
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  const work = vi.fn(async () => 'read');
  await expect(withTabSession(7, { attachedTabs: new Set() }, work))
    .rejects.toThrow('FOREIGN_EXTENSION_FRAME:abcdefghijklmnopabcdefghijklmnop');
  expect(work).not.toHaveBeenCalled();
});

it('removes the other extension’s frame and runs again, but never repeats a write that had started', async () => {
  const { attach } = setUp();
  const executeScript = vi.fn(async (call: { target: { tabId: number; allFrames: boolean }; files?: string[] }) =>
    call.files ? [{ result: null }] : [{ result: '__BROWSEN_NO_FRAMES__' }]);
  const fileInjects = () => executeScript.mock.calls.map(([call]) => call).filter(call => !!call.files);
  Object.assign(globalThis.chrome, {
    webNavigation: { getAllFrames: async () => [{ url: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/bar.html' }] },
    runtime: { getURL: () => 'chrome-extension://own/' },
    scripting: { executeScript },
  });
  attach.mockRejectedValueOnce(new Error('Cannot access a chrome-extension:// URL of different extension'));
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  const write = vi.fn(async () => 'done');
  await expect(withTabSession(7, { attachedTabs: new Set() }, write, { access: 'write' })).resolves.toBe('done');
  expect(write).toHaveBeenCalledTimes(1);
  expect(fileInjects()).toHaveLength(1);
  expect(fileInjects()[0]).toMatchObject({ target: { tabId: 7, allFrames: true }, files: ['page/frames.js'] });
  expect(executeScript.mock.calls.at(-1)![0]).toMatchObject({ target: { tabId: 7, allFrames: true }, args: ['guardFrames', ['chrome-extension://own/']] });

  const halfDone = vi.fn(async () => { throw new Error('Detached while handling command.'); });
  await expect(withTabSession(7, { attachedTabs: new Set() }, halfDone, { access: 'write' })).rejects.toThrow('TAB_DISCONNECTED');
  expect(halfDone).toHaveBeenCalledTimes(1);
  expect(fileInjects()).toHaveLength(2);
});

it('reads again after the debugger was dropped even if the frame is already gone', async () => {
  setUp();
  Object.assign(globalThis.chrome, {
    webNavigation: { getAllFrames: async () => [{ url: 'https://example.com/' }] },
    runtime: { getURL: () => 'chrome-extension://own/' },
    scripting: { executeScript: async () => [{ result: 0 }] },
  });
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  let calls = 0;
  const read = async () => {
    if (++calls === 1) throw new Error('Debugger is not attached to the tab with id: 7.');
    return 'tree';
  };
  await expect(withTabSession(7, { attachedTabs: new Set() }, read)).resolves.toBe('tree');
  expect(calls).toBe(2);
});

it('keeps the debugger between close actions so Chrome does not flash its debugging bar, and lets go when idle', async () => {
  vi.useFakeTimers();
  const { attach, detach, sendCommand } = setUp();
  const { setDebuggerLinger, withTabSession, holdTab, releaseTab } = await import('../src/mv3/cdp-session.js');
  setDebuggerLinger(20_000);
  const ctx = () => ({ attachedTabs: new Set<number>() });
  await withTabSession(7, ctx(), async () => {});
  await withTabSession(7, ctx(), async () => {});
  expect(attach).toHaveBeenCalledTimes(1);
  expect(detach).not.toHaveBeenCalled();
  // Each action still undoes its own settings.
  expect(sendCommand.mock.calls.filter(call => call[1] === 'Target.setAutoAttach' && call[2]?.autoAttach === false)).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(19_000);
  expect(detach).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(detach).toHaveBeenCalledExactlyOnceWith({ tabId: 7 });

  // A handover card takes over a lingering attachment and detaches it itself.
  await withTabSession(8, ctx(), async () => {});
  const owns = await holdTab(8);
  expect(owns).toBe(true);
  await vi.advanceTimersByTimeAsync(30_000);
  expect(detach).not.toHaveBeenCalledWith({ tabId: 8 });
  await releaseTab(8, owns);
  expect(detach).toHaveBeenCalledWith({ tabId: 8 });
  expect(attach).toHaveBeenCalledTimes(2);
});

// Found by the tester on 2026-12-24: a blocked site was read and clicked when another page embedded it.
it('leaves the frames of a blocked site out of the frame tree', async () => {
  const { frameTree, gateFrames } = await import('../src/mv3/cdp-session.js');
  const frame = (id: string, url: string, ...childFrames: object[]) => ({ frame: { id, url }, childFrames });
  let tree = frame('A', 'https://ok.test/', frame('B', 'https://bad.test/', frame('C', 'https://ok.test/in')), frame('D', 'https://ok.test/d'));
  vi.stubGlobal('chrome', { debugger: { sendCommand: async () => ({ frameTree: tree }) } });
  gateFrames(url => url.startsWith('https://bad.test') && 'https://bad.test');
  try {
    expect((await frameTree({ tabId: 7 })).childFrames?.map(f => f.frame.id)).toEqual(['D']);
    tree = frame('B', 'https://bad.test/');
    await expect(frameTree({ tabId: 7, sessionId: 'S' })).rejects.toThrow('SITE_BLOCKED:https://bad.test');
  } finally { gateFrames(() => undefined); }
});

it('stops a running step as soon as Chrome detaches the debugger', async () => {
  setUp();
  Object.assign(chrome, { runtime: { getURL: () => 'chrome-extension://own/' }, scripting: { executeScript: async () => [] } });
  const { withTabSession } = await import('../src/mv3/cdp-session.js');
  await expect(withTabSession(7, { attachedTabs: new Set() }, async tab => {
    tab.check();
    vi.mocked(chrome.debugger.onDetach.addListener).mock.calls.forEach(([gone]) => gone({ tabId: 7 }, 'canceled_by_user' as chrome.debugger.DetachReason));
    tab.check();
  }, { access: 'write' })).rejects.toThrow('TAB_DISCONNECTED');
});
