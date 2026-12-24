import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { extractTables } from '../src/mv3/page-data.js';
import { readPageArticle } from '../src/mv3/page-read.js';
import { listTabRefs, readPageTree } from '../src/mv3/page-tree.js';

let id = 200;
const navigation = new Map<string, (event: { tabId: number; frameId: number }) => void>();
const button = (n: number) => ({
  nodeId: String(n), backendDOMNodeId: n, role: { value: 'button' }, name: { value: 'Abrir ' + n },
});
function fixture(remote = false) {
  const tabId = ++id, root = { tabId }, frame = { id: 'main', url: 'https://test.example/', loaderId: 'first' };
  const child = { targetId: 'other', sessionId: 'one', url: 'https://other.example/' };
  const nodes = [button(1)], children: TabSession['children'] = new Map(remote ? [['other', child] as const] : []);
  const session: TabSession = {
    tabId, root, children, target: key => key ? { tabId, sessionId: child.sessionId } : root,
    navs: 0, check() {}, left: () => Infinity, reqs: new Map(), netOn: false, loading: false,
  };
  const world: Record<string, unknown> = { TextEncoder };
  const sendCommand = async (target: TabSession['root'], method: string, params: Record<string, unknown>) => {
    switch (method) {
      case 'Page.getFrameTree': return { frameTree: { frame: target.sessionId ? { ...child, id: 'other' } : frame } };
      case 'Accessibility.getFullAXTree': return { nodes: !!target.sessionId === remote ? nodes : [] };
      case 'Page.createIsolatedWorld': return { executionContextId: 1 };
      case 'DOM.getDocument': return world.dom;
      case 'Runtime.evaluate': return params.contextId && world.document
        ? { result: { value: runInNewContext(String(params.expression), world) } } : {};
      default: throw Error(method);
    }
  };
  const event = (name: string) => ({ addListener: (fn: (e: { tabId: number; frameId: number }) => void) => navigation.set(name, fn) });
  vi.stubGlobal('chrome', { debugger: { sendCommand }, tabs: { onRemoved: event('removed') },
    webNavigation: { onCommitted: event('commit'), onHistoryStateUpdated: event('history') } });
  return { session, frame, child, nodes, world };
}
afterEach(() => { vi.unstubAllGlobals(); });

it('rejects a same-name SPA replacement, changed state, role, name and ambiguous receivers', async () => {
  const { session, nodes } = fixture();
  await readPageTree(session);
  for (const change of [{ backendDOMNodeId: 2 }, { name: { value: 'Otro' } }, { role: { value: 'link' } },
    { properties: [{ name: 'disabled', value: { value: true } }] }]) {
    nodes[0] = { ...button(1), ...change };
    await expect(readPageTree(session, { scope: 'e1' })).rejects.toThrow('STALE_REF');
  }
  nodes.splice(0, 1, button(1), button(1));
  await expect(readPageTree(session, { scope: 'e1' })).rejects.toThrow('STALE_REF');
});

it.each([true, false])('expires observations on OOPIF replacement or history traversal (remote=%s)', async remote => {
  const { session, child } = fixture(remote);
  await readPageTree(session);
  if (remote) child.sessionId = 'two';
  else session.navs = 2;
  await expect(readPageTree(session, { scope: 'e1' })).rejects.toThrow('STALE_REF');
  await expect(readPageArticle(session, { scope: 'e1' })).rejects.toThrow('STALE_REF');
  expect((await readPageTree(session, { diff: true })).diff).toBe(false);
});

it.each(['commit', 'history'])('invalidates previous observations across %s events even at the same URL', async name => {
  const { session } = fixture();
  await readPageTree(session);
  navigation.get(name)!({ tabId: session.tabId, frameId: 0 });
  await expect(readPageArticle(session, { scope: 'e1' })).rejects.toThrow('STALE_REF');
  expect(await readPageTree(session, { diff: true })).toMatchObject({ diff: false, text: '[e2] button "Abrir 1"' });
});

it('rebuilds missing and replaced document baselines within budget', async () => {
  const { session, frame } = fixture();
  const read = () => readPageTree(session, { diff: true, maxChars: 80 });
  expect(await read()).toMatchObject({ diff: false, text: '[e1] button "Abrir 1"' });
  expect(await read()).toMatchObject({ diff: true, unchanged: true });
  frame.loaderId = 'second';
  expect(await read()).toMatchObject({ diff: false, truncated: false });
  expect(await read()).toMatchObject({ diff: true, unchanged: true });
});

it('omits empty frame payloads in debug statistics', async () => {
  const { session, child, nodes } = fixture(true);
  nodes.length = 0;
  child.url = 'data:text/html,' + 'x'.repeat(5000);
  expect((await readPageTree(session, { debug: true })).frameStats?.at(-1)?.url).toBe('');
});

it('reads open shadow tables and reports closed roots without rows through the packaged reader', async () => {
  const { session, world } = fixture();
  const cell = (innerText: string, tagName: string) => ({ innerText, tagName, rowSpan: 1, colSpan: 1, querySelectorAll: () => [] });
  const table = { tagName: 'TABLE', rows: [{ cells: [cell('Artículo', 'TH')] }, { cells: [cell('Pan', 'TD')] }],
    getAttribute: () => '', querySelector: () => null };
  const shadowRoot = { mode: 'open', querySelectorAll: (s: string) => s === 'table' ? [table] : [] };
  class Host { shadowRoot: typeof shadowRoot | null = null; }
  const closed = new Host(), open = Object.assign(new Host(), { shadowRoot });
  world.HTMLElement = Host;
  world.chrome = { dom: { openOrClosedShadowRoot: (el: Host) => el === closed ? { mode: 'closed' } : el.shadowRoot } };
  world.document = { querySelectorAll: (s: string) => s === '*' ? [open, closed] : [] };
  expect(await extractTables(session, {})).toMatchObject({ closedShadow: true, tables: [{ headers: ['Artículo'], rowCount: 1 }] });
  expect(await extractTables(session, { index: 0 })).toMatchObject({ table: { rows: [['Pan']] } });
  delete world.chrome;
  world.document = { querySelectorAll: (s: string) => s === '*' ? [closed] : [] };
  expect(await extractTables(session, {})).toEqual({ tables: [] });
  world.dom = { root: { children: [{ shadowRoots: [{ shadowRootType: 'closed' }] }] } };
  expect(await extractTables(session, {})).toEqual({ tables: [], closedShadow: true });
});

it('keeps reference order across bounded and full reads of 5000 controls', async () => {
  const { session, nodes } = fixture();
  for (let n = 2; n <= 5000; n++) nodes.push(button(n));
  const times = [];
  for (let i = 0; i < 21; i++) {
    const start = performance.now();
    await readPageTree(session);
    times.push(performance.now() - start);
  }
  console.info('5000 AX nodes p50 ms', times.sort((a, b) => a - b)[10]);
  const full = await readPageTree(session, { maxChars: 200_000 });
  expect(full.truncated).toBe(false);
  expect(listTabRefs(session.tabId).map(r => [r.ref, r.backendNodeId])).toEqual(nodes.map((_, i) => ['e' + (i + 1), i + 1]));
  expect((await readPageTree(session, { maxChars: 200_000 })).text).toBe(full.text);
});
