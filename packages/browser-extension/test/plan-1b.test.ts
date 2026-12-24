import { i18n } from './i18n.js';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { runSteps, optionRisk } from '../src/mv3/run-steps.js';
import { callWebmcpTool } from '../src/mv3/page-webmcp.js';
import { approveAction } from '../src/mv3/permissions.js';
import { cardScript } from '../src/page/card.js';
import { selectOption, submission } from '../src/page/steps.js';
import { toolOp } from '../src/page/tool-op.js';

const handover = vi.hoisted(() => vi.fn(async () => ({ status: 'done' })));
vi.mock('../src/mv3/user-io.js', () => ({ handover }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

const url = 'https://app.test/', origin = new URL(url).origin;
function setup(send: (method: string, p: Record<string, unknown>) => unknown, level = 'ask_sensitive') {
  const root = { tabId: 7 }, frame = { id: 'main', url, securityOrigin: origin, loaderId: 'one' };
  const tab: TabSession = {
    ...root, root, children: new Map(), target: () => root, check() {}, left: () => Infinity,
    reqs: new Map(), netOn: false, loading: false,
  };
  vi.stubGlobal('chrome', {
    i18n,
    storage: { local: { get: async () => ({ permissionLevel: level }) } },
    debugger: { sendCommand: async (_: unknown, m: string, p: Record<string, unknown>) =>
      m === 'Page.getFrameTree' ? { frameTree: { frame } } : send(m, p) },
  });
  return { tab, frame };
}

function keys(start: string, after: string) {
  const events: string[] = [];
  const doc = { defaultView: { top: {} }, activeElement: {} };
  doc.defaultView.top = doc.defaultView;
  const nodes = [start, after].map(tagName => ({ tagName, isConnected: true, ownerDocument: doc, matches: () => tagName === 'INPUT' }));
  let index = 0, left = false;
  doc.activeElement = nodes[0]!;
  const { tab } = setup((m, p) => {
    if (m === 'Runtime.evaluate') return { result: { objectId: String(index) } };
    if (m === 'Runtime.callFunctionOn') {
      const fn = String(p.functionDeclaration);
      if (left && events.length) throw new Error('{"code":-32000,"message":"Cannot find context with specified id"}');
      if (fn.includes('document.activeElement')) return { result: { objectId: String(index) } };
      const value = fn.includes('frameElement') ? runInNewContext('(' + fn + ')').call(nodes[Number(p.objectId)], false) : [];
      return { result: { value } };
    }
    if (m === 'Input.dispatchKeyEvent') {
      events.push(String(p.type) + '-' + String(p.key));
      doc.activeElement = nodes[index = 1]!;
    }
    return {};
  });
  return { events, leave: () => { left = true; }, run: (step: object) => runSteps(tab, { snapshot: false, steps: [step] }) };
}

it.each(['ArrowDown', 'a', 'Enter'])('refuses %s at a cross-origin frame boundary', async key => {
  const { events, run } = keys('IFRAME', 'INPUT');
  await expect(run({ do: 'press', key })).resolves.toMatchObject({ ok: false, results: [{ error: 'FOCUS_IN_FRAME' }] });
  expect(events).toEqual([]);
});

it('checks the receiver after Tab before release and the following letter', async () => {
  const { events, run } = keys('INPUT', 'IFRAME');
  await expect(run({ do: 'type', text: '\tx' })).resolves.toMatchObject({ ok: false, results: [{ error: 'FOCUS_IN_FRAME' }] });
  expect(events).toEqual(['rawKeyDown-Tab']);
});

it('sends the next letter only after checking a same-document Tab destination', async () => {
  const { events, run } = keys('INPUT', 'INPUT');
  await expect(run({ do: 'type', text: '\tx' })).resolves.toMatchObject({ ok: true });
  expect(events).toEqual(['rawKeyDown-Tab', 'keyUp-Tab', 'keyDown-x', 'keyUp-x']);
});

it('reports the moved focus without sending keyUp to the replacement input', async () => {
  const { events, run } = keys('INPUT', 'INPUT');
  await expect(run({ do: 'press', key: 'a' })).resolves.toMatchObject({ ok: true, results: [{ pressed: 'a', focusMoved: true }] });
  expect(events).toEqual(['keyDown-a']);
});

// Found by the tester on 2026-12-24: one Enter in 84 opened its page before the check and came back as PAGE_CHANGED.
it('counts a key as pressed when its page is gone before the release', async () => {
  const { events, run, leave } = keys('INPUT', 'INPUT');
  leave();
  await expect(run({ do: 'press', key: 'Enter' })).resolves.toMatchObject({ ok: true, results: [{ pressed: 'Enter', focusMoved: true }] });
  expect(events).toEqual(['keyDown-Enter']);
});

it('classifies Spanish visibility controls and choices', () => {
  const options = ['Público', 'Privado', 'Oculto', 'Solo yo'].map(label => ({ label }));
  const native = { tagName: 'SELECT', isConnected: true, getAttribute: () => 'Visibilidad', matches: () => false,
    options: [{ label: 'Todos', value: 'all', matches: () => false }] };
  expect(selectOption.call(native as unknown as HTMLSelectElement, 'all', true)).toMatchObject({ labels: ['Visibilidad', undefined] });
  const labels = toolOp.call({ tagName: 'SELECT', getAttribute: () => 'Visibilidad', options }, 18) as string[];
  for (const label of ['Visibilidad', ...options.map(o => o.label)]) {
    expect(labels).toContain(label);
    expect(optionRisk(label)).toBe('sensitive_change');
  }
});

it.each([
  ['get', '', false], ['get', 'secret', true], ['post', '', true],
] as const)('checks Enter with method %s and extra field "%s"', (method, value, sensitive) => {
  const form = { method, elements: [] as object[] };
  const input = { form, type: 'search', name: 'q', tagName: 'INPUT', value: 'paper', closest: () => input };
  form.elements.push(input, { type: 'hidden', value });
  expect(submission.call(input as unknown as HTMLInputElement, true, false)).toBe(sensitive);
});

it.each(['none', 'inputSchema', 'description'])('requires write approval and binds the full tool descriptor (%s)', async change => {
  const executeTool = vi.fn(async () => 'ok'), authorize = vi.fn();
  const tool = { name: 'lookup', annotations: { readOnlyHint: true }, description: 'd'.repeat(501), inputSchema: 's'.repeat(4001) };
  const world = { document: { modelContext: { getTools: () => [tool], executeTool } }, navigator: {},
    location: new URL(url), performance: { timeOrigin: 1 }, setTimeout, clearTimeout, AbortController };
  const { tab } = setup(async (m, p) => {
    expect(m).toBe('Runtime.evaluate');
    return { result: { value: await runInNewContext(String(p.expression), world) } };
  });
  handover.mockImplementationOnce(async () => {
    if (change === 'inputSchema' || change === 'description') tool[change] += '!';
    return { status: 'done' };
  });
  const result = callWebmcpTool(tab, { name: tool.name }, authorize);
  if (change === 'none') await expect(result).resolves.toMatchObject({ status: 'ok' });
  else await expect(result).rejects.toThrow('WEBMCP_TOOL_CHANGED');
  expect(authorize).toHaveBeenCalledWith(7, 'write', { origin });
  expect(handover).toHaveBeenCalledOnce();
  expect(executeTool).toHaveBeenCalledTimes(change === 'none' ? 1 : 0);
});

it('rejects a different node under the same point during approval', async () => {
  let id = 1;
  const { tab } = setup((m, p) => {
    if (m === 'Runtime.evaluate') return { result: { value: p.expression === '[innerWidth,innerHeight]' ? [800, 600] : [0, 0] } };
    if (m === 'DOM.getNodeForLocation') return { backendNodeId: id, frameId: 'main' };
    if (m === 'DOM.describeNode') return { node: { nodeName: 'BUTTON' } };
    if (m === 'DOM.resolveNode') return { object: { objectId: String(id) } };
    if (m === 'Runtime.callFunctionOn') return { result: { value: false } };
    if (m === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'n', role: { value: 'button' }, name: { value: 'Next' } }] };
    return {};
  }, 'ask_all');
  handover.mockImplementationOnce(async () => { id++; return { status: 'done' }; });
  await expect(runSteps(tab, { snapshot: false, steps: [{ do: 'click', at: { x: 10, y: 10 } }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_TARGET_CHANGED' }] });
});

it('invalidates an approval after a reload at the same URL', async () => {
  const { tab, frame } = setup(() => ({}));
  handover.mockImplementationOnce(async () => { frame.loaderId = 'two'; return { status: 'done' }; });
  await expect(approveAction('ask_all', 'click', { url }, tab)).rejects.toThrow('APPROVAL_TARGET_CHANGED');
});

it('requires a new visibility sample for both card and button after a trusted click', () => {
  const report = vi.fn(), observed: object[] = [];
  let click: () => void, sample: (entries: object[]) => void;
  class Observer {
    constructor(cb: typeof sample) { sample = cb; }
    observe(el: object) { observed.push(el); }
    disconnect() {}
  }
  const element = () => ({
    style: {}, isConnected: true, append() {}, setAttribute() {}, attachShadow: element,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    addEventListener(type: string, cb: (e: object) => void) {
      if (type === 'click') click ??= () => cb({ isTrusted: true });
    },
  });
  const host = element();
  const doc = { createElement: (tag: string) => tag === 'browsen-handover' ? host : element(),
    body: element(), querySelector: () => null, addEventListener() {}, elementFromPoint: () => host };
  runInNewContext('(' + cardScript.toString() + ')', { document: doc, report, innerWidth: 800, innerHeight: 600,
    MutationObserver: class { observe() {} }, IntersectionObserver: Observer })('report', 'token', { title: 'T', text: 'X', done: 'Allow', cancel: 'Cancel' }, '', 0);
  const visible = observed.slice(0, 2).map(target => ({ target, isVisible: true, isIntersecting: true, intersectionRatio: 1 }));
  sample!(visible);
  click!();
  expect(observed).toHaveLength(5);
  sample!([{ ...visible[0], isVisible: false }, visible[1]!]);
  expect(report).not.toHaveBeenCalled();
});

// Found by the tester on 2026-12-24: the search box of a shop has an id and no name, and Enter asked for permission.
it('knows a search box by its id when it has no name', () => {
  const form = { method: 'get', elements: [] as object[] };
  const input = { form, type: 'text', name: '', id: 'search', tagName: 'INPUT', value: 'paper', closest: () => input };
  form.elements.push(input);
  expect(submission.call(input as unknown as HTMLInputElement, true, false)).toBe(false);
});
