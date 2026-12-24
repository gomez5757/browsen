import { readFileSync } from 'node:fs';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import type { BridgePeer } from '@browsen/native-host';
import { afterEach, expect, it, vi } from 'vitest';
import { ViewerHub } from '../../relay-bridge/src/viewer-hub.js';
import { maskHosts } from '../src/mv3/page-screenshot.js';
import { acquireScreencast } from '../src/mv3/screencast-mux.js';
import { handleHostViewer, loadViewerAccess, stopViewer } from '../src/mv3/viewer.js';

const read = (file: string) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('marks canvas, video, opaque and cross-origin frames without reading their content', () => {
  const children = ['canvas', 'video', 'iframe', 'frame'].map((localName, backendNodeId) =>
    ({ localName, backendNodeId, nodeValue: 'PRIVATE_MARKER' }));
  const root = { backendNodeId: 99, documentURL: 'https://a.test/', children: [
    ...children, { backendNodeId: 4, localName: 'iframe', contentDocument: {
      backendNodeId: 5, documentURL: 'https://b.test/', children,
    } },
  ] };
  expect(maskHosts(root).sort()).toEqual([0, 1, 2, 3, 4]);
});

function debuggerStub() {
  let dispatch!: (root: object, event: string, params: object) => void;
  const sendCommand = vi.fn(async (_root: object, _method: string, _params?: object): Promise<unknown> => ({}));
  const onEvent = { addListener: (fn: typeof dispatch) => { dispatch = fn; }, removeListener: vi.fn() };
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent } });
  return { sendCommand, emit: (sessionId: number) =>
    dispatch({ tabId: 9 }, 'Page.screencastFrame', { sessionId, data: 'PRIVATE_MARKER' }) };
}

const params = { maxWidth: 800, maxHeight: 600, quality: 60 };
it('acks repeated CDP session ids and keeps only the last pending frame', async () => {
  vi.useFakeTimers();
  const { sendCommand, emit } = debuggerStub();
  const seen: number[] = [];
  let resume!: () => void;
  const blocked = new Promise<void>(resolve => { resume = resolve; });
  const release = await acquireScreencast({ tabId: 9 }, {
    ...params, id: 'viewer', autoAck: false,
    async onFrame(f) { seen.push(f.sessionId); await blocked; },
  });
  for (const id of [1, 1, 2, 3, 4]) emit(id);
  expect(seen).toEqual([1]);
  await vi.advanceTimersByTimeAsync(300);
  const acks = () => sendCommand.mock.calls.filter(([, method]) => method === 'Page.screencastFrameAck');
  expect(acks()).toHaveLength(5);
  resume();
  await vi.advanceTimersByTimeAsync(0);
  expect(seen).toEqual([1, 4]);
  emit(5);
  await release();
  expect(acks()).toHaveLength(6);
  expect(sendCommand).toHaveBeenLastCalledWith({ tabId: 9 }, 'Page.stopScreencast', undefined);
});

it.each(['canvas', 'iframe', 'video'])('drops the encoded recording frame containing a %s', async localName => {
  const { sendCommand, emit } = debuggerStub();
  const onFrame = vi.fn();
  let surface = '', checked = 0;
  const context = createContext({
    document: { querySelectorAll: () => [{ localName: surface }] },
    MutationObserver: class { observe() {} disconnect() {} },
  });
  sendCommand.mockImplementation(async (_, method, args) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
    if (method === 'Runtime.callFunctionOn') {
      const { functionDeclaration, arguments: values } = args as { functionDeclaration: string; arguments: { value: unknown }[] };
      const value = runInContext('(' + functionDeclaration + ')', context)(...values.map(v => v.value));
      checked++;
      return { result: { value } };
    }
    return {};
  });
  const release = await acquireScreencast({ tabId: 9 }, { ...params, id: 'recorder', autoAck: true, onFrame });
  emit(1);
  await vi.waitFor(() => expect(onFrame).toHaveBeenCalledOnce());
  surface = localName;
  emit(2);
  await vi.waitFor(() => expect(checked).toBe(3));
  expect(onFrame).toHaveBeenCalledOnce();
  await release();
});

it('blocks late navigation and control after viewer stop, even with access to all tabs', async () => {
  const update = vi.fn(), get = vi.fn(async () => ({ id: 9, url: 'https://a.test/' }));
  vi.stubGlobal('chrome', { tabs: { update, get } });
  await loadViewerAccess('all');
  await handleHostViewer({ op: 'subscribe' });
  const nav = handleHostViewer({ op: 'nav', tabId: 9, navOp: 'goto', url: 'https://b.test/' });
  await stopViewer();
  await nav;
  await handleHostViewer({ op: 'tab', tabId: 9, tabOp: 'front' });
  expect(get).toHaveBeenCalledOnce();
  expect(update).not.toHaveBeenCalled();
  await loadViewerAccess('agent');
});

it('invalidates an outstanding watch when the direct viewer socket closes', async () => {
  let disconnect!: () => void;
  const get = vi.fn(async () => ({ id: 9, url: 'https://a.test/' }));
  vi.stubGlobal('chrome', { tabs: { get } });
  vi.stubGlobal('WebSocket', class {
    set onclose(fn: () => void) { disconnect = fn; }
    close() {}
  });
  await loadViewerAccess('all');
  await handleHostViewer({ op: 'subscribe' });
  const watching = handleHostViewer({ op: 'watch', tabId: 9, wsPort: 9000, wsToken: 'test' });
  await Promise.resolve();
  await Promise.resolve();
  disconnect();
  await watching;
  await handleHostViewer({ op: 'watch', tabId: 9 });
  expect(get).toHaveBeenCalledOnce();
  await loadViewerAccess('agent');
});

it('stops extensions on send failure and ignores subsequent control from that peer', async () => {
  const hub = new ViewerHub({ isPanicActive: () => false, activatePanic: vi.fn() });
  const sendViewer = vi.fn(async () => {});
  const peer: BridgePeer = {
    role: 'viewer', maxMode: 'interactive', messages: (async function* () {})(),
    send: vi.fn(async () => { throw new Error('closed'); }), close: vi.fn(),
  };
  hub.registerExtension({ peer: { ...peer, role: 'extension' }, browser: 'chrome', connectionId: 'x', panicId: 'y', viewerSupported: true, sendViewer });
  await hub.attachClient(peer);
  expect(hub.hasClient()).toBe(false);
  hub.handleClientMessage(peer, { type: 'viewer:control', browser: 'chrome', tabId: 9, take: true });
  expect(sendViewer.mock.calls).toEqual([[{ op: 'subscribe' }], [{ op: 'stop' }]]);
});

it('Firefox refuses a personal tab even in an agent group with consent', async () => {
  let click!: () => Promise<void>;
  const button = { addEventListener: (_: string, fn: typeof click) => { click = fn; } };
  const executeScript = vi.fn(), connectNative = vi.fn();
  const browser = {
    permissions: { request: async () => true },
    tabs: { query: async () => [{ id: 42, groupId: 8, url: 'https://private.test/' }] },
    storage: { session: { get: async () => ({ agentSpaces: { groups: [8], tabs: [43] } }) } },
    scripting: { executeScript }, runtime: { connectNative },
  };
  runInNewContext(read('dist/firefox/popup.js'), { browser, document: {
    documentElement: {}, querySelector: (tag: string) => tag === 'button' ? button : {},
  } });
  await click();
  expect(executeScript).not.toHaveBeenCalled();
  expect(connectNative).not.toHaveBeenCalled();
});

it('allows reflow at half width with the emergency button ahead of variable content', () => {
  const css = read('src/popup/popup.css'), html = read('src/popup/popup.html');
  expect(css).toContain('inline-size: 26rem;');
  expect(css).toContain('max-inline-size: 100%;');
  expect(css).not.toContain('100vw');
  expect(css).toMatch(/@media \(max-width: 20rem\)[\s\S]*#permissions[^{]*\{[^}]*minmax\(0, 1fr\)/);
  expect(css).not.toMatch(/(?:^|\s)(?:width|min-width):\s*\d+px/m);
  expect(html).toMatch(/id="panic"[\s\S]*id="approvals"[\s\S]*id="permission-level"/);
  expect(html).toContain('id="permission-selection"');
});
