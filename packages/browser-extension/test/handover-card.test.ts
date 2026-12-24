import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';

type Listener = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => void;

function setUp(attachError?: Error) {
  const listeners = new Set<Listener>();
  const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
  const attach = vi.fn(async () => { if (attachError) throw attachError; });
  const detach = vi.fn(async () => {});
  const sendCommand = vi.fn(async (_target: chrome.debugger.DebuggerSession, method: string, _params?: object): Promise<unknown> => {
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'S1' };
    if (method === 'DOM.resolveNode') return { object: { objectId: 'O1' } };
    return {};
  });
  vi.stubGlobal('fetch', async () => new Response('.card { position: fixed; }'));
  vi.stubGlobal('chrome', { runtime: { getURL: (path: string) => path }, debugger: {
    attach, detach, sendCommand,
    onEvent: { addListener: (l: Listener) => listeners.add(l), removeListener: (l: Listener) => listeners.delete(l) },
    onDetach: event(),
  } });
  const emit = (source: chrome.debugger.DebuggerSession, params: object) => {
    for (const listener of [...listeners]) listener(source, 'Runtime.bindingCalled', params);
  };
  return { attach, detach, sendCommand, emit, listeners };
}

const text = { title: 'T', text: 'Sign in', origin: 'https://a.test', done: 'Done', cancel: 'Cancel' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('installs the card in an isolated world, reports only its own buttons and cleans up', async () => {
  const { attach, detach, sendCommand, emit, listeners } = setUp();
  const { showHandoverCard } = await import('../src/mv3/handover-card.js');
  const onAction = vi.fn();
  const card = await showHandoverCard(3, text, onAction, { backendNodeId: 9 });
  expect(attach).toHaveBeenCalledExactlyOnceWith({ tabId: 3 }, '1.3');
  const methods = sendCommand.mock.calls.map(call => call[1]);
  expect(methods).toEqual(['Runtime.enable', 'Page.enable', 'Runtime.addBinding', 'DOM.resolveNode', 'Runtime.callFunctionOn', 'Page.addScriptToEvaluateOnNewDocument']);
  const binding = (sendCommand.mock.calls[2]![2] as { name: string; executionContextName: string });
  expect(binding.executionContextName).toBe('browsen-handover');
  const script = sendCommand.mock.calls[5]![2] as { source: string; worldName: string; runImmediately: boolean };
  expect(script).toMatchObject({ worldName: 'browsen-handover', runImmediately: true });
  const token = binding.name.replace('__browsenHandover', '');
  expect(script.source).toContain(JSON.stringify(token));
  const clicks: ((event: { isTrusted: boolean }) => void)[] = [];
  const element = () => ({
    append() {}, setAttribute() {}, addEventListener(type: string, handler: typeof clicks[number]) {
      if (type === 'click') clicks.push(handler);
    }, attachShadow: () => ({ append() {} }), isConnected: true, style: {}, getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
  });
  const report = vi.fn();
  // A fake IntersectionObserver v2: the test decides what the browser guarantees about each button.
  let observerCallback: ((entries: object[]) => void) | undefined;
  const observed: object[] = [];
  class FakeObserver {
    constructor(callback: (entries: object[]) => void, options: { trackVisibility?: boolean }) {
      expect(options.trackVisibility).toBe(true);
      observerCallback = callback;
    }
    disconnect() {}
    observe(target: object) { observed.push(target); }
  }
  let now = 1_000;
  const FakeDate = { now: () => now };
  const host = element();
  runInNewContext(script.source, { innerWidth: 800, innerHeight: 600, MutationObserver: class { observe() {} }, [binding.name]: report, IntersectionObserver: FakeObserver, Date: FakeDate, document: {
    querySelector: () => null, addEventListener() {}, elementFromPoint: () => host, createElement: (tag: string) => tag === 'browsen-handover' ? host : element(), body: element(), readyState: 'complete',
  } });
  const doneButton = observed[1]!;
  const visible = [observed[0], doneButton].map(target => ({ target, isIntersecting: true, intersectionRatio: 1, isVisible: true }));
  clicks[0]!({ isTrusted: true });
  expect(report).not.toHaveBeenCalled();
  // Transparent, transformed or covered: the browser does not vouch for it.
  observerCallback!([{ target: doneButton, isIntersecting: true, isVisible: false }]);
  now += 2_000;
  clicks[0]!({ isTrusted: true });
  expect(report).not.toHaveBeenCalled();
  observerCallback!(visible);
  now += 100;
  clicks[0]!({ isTrusted: true });
  expect(report).not.toHaveBeenCalled();
  now += 500;
  clicks[0]!({ isTrusted: false });
  expect(report).not.toHaveBeenCalled();
  clicks[0]!({ isTrusted: true });
  expect(report).not.toHaveBeenCalled();
  observerCallback!(visible);
  expect(report).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ token, action: 'done' }));
  expect(sendCommand.mock.calls[4]![2]).toMatchObject({ objectId: 'O1', arguments: [{ value: 'data-browsen-handover' }, { value: token }] });

  emit({ tabId: 3 }, { name: 'other', payload: JSON.stringify({ token, action: 'done' }) });
  emit({ tabId: 3 }, { name: binding.name, payload: JSON.stringify({ token: 'forged', action: 'done' }) });
  emit({ tabId: 3, sessionId: 'X' }, { name: binding.name, payload: JSON.stringify({ token, action: 'done' }) });
  emit({ tabId: 3 }, { name: binding.name, payload: 'not json' });
  expect(onAction).not.toHaveBeenCalled();
  emit({ tabId: 3 }, { name: binding.name, payload: JSON.stringify({ token, action: 'cancel' }) });
  expect(onAction).toHaveBeenCalledExactlyOnceWith('cancel');

  await card.close();
  await card.close();
  // Only the session module's own global listener stays.
  expect(listeners.size).toBe(1);
  const cleanup = sendCommand.mock.calls.slice(6).map(call => call[1]);
  expect(cleanup.sort()).toEqual(['Page.removeScriptToEvaluateOnNewDocument', 'Runtime.evaluate', 'Runtime.removeBinding']);
  expect(detach).toHaveBeenCalledExactlyOnceWith({ tabId: 3 });
});

it('draws the card only in the top document, never inside a frame of the page', async () => {
  const { sendCommand } = setUp();
  const { showHandoverCard } = await import('../src/mv3/handover-card.js');
  await showHandoverCard(3, text, vi.fn());
  const script = sendCommand.mock.calls.find(call => call[1] === 'Page.addScriptToEvaluateOnNewDocument')![2] as { source: string };
  const binding = (sendCommand.mock.calls.find(call => call[1] === 'Runtime.addBinding')![2] as { name: string }).name;
  const createElement = vi.fn(() => { throw new Error('drew inside a frame'); });
  // Closing the card cleans the top document only, so a copy in a frame would be left behind.
  runInNewContext(script.source, { [binding]: vi.fn(), top: {}, document: {
    querySelector: () => null, createElement, body: {}, readyState: 'complete',
  } });
  expect(createElement).not.toHaveBeenCalled();
});

it('reuses an attachment the extension already has and leaves it attached', async () => {
  const { detach } = setUp(new Error('Another debugger is already attached to the tab with id: 3.'));
  const { showHandoverCard } = await import('../src/mv3/handover-card.js');
  const card = await showHandoverCard(3, text, vi.fn());
  await card.close();
  expect(detach).not.toHaveBeenCalled();
});

it('shows a permission card inside the run that holds the tab without waiting for it', async () => {
  const { attach, detach, sendCommand } = setUp();
  const { withTabLock } = await import('../src/mv3/cdp-session.js');
  const { showHandoverCard } = await import('../src/mv3/handover-card.js');
  let release!: () => void;
  const run = withTabLock(3, {}, () => new Promise<void>(done => { release = done; }));
  const card = await showHandoverCard(3, text, vi.fn(), undefined, true);
  expect(sendCommand.mock.calls.map(call => call[1])).toContain('Page.addScriptToEvaluateOnNewDocument');
  await card.close();
  expect(attach).not.toHaveBeenCalled();
  expect(detach).not.toHaveBeenCalled();
  release();
  await run;
});

it('detaches and rethrows when the card cannot be installed', async () => {
  const { sendCommand, detach, listeners } = setUp();
  sendCommand.mockRejectedValueOnce(new Error('Cannot access a chrome:// URL'));
  const { showHandoverCard } = await import('../src/mv3/handover-card.js');
  await expect(showHandoverCard(3, text, vi.fn())).rejects.toThrow('chrome://');
  expect(detach).toHaveBeenCalledOnce();
  // Only the session module's own global listener stays.
  expect(listeners.size).toBe(1);
  // The tab is free again for a later handover.
  await expect(showHandoverCard(3, text, vi.fn())).resolves.toHaveProperty('close');
});
