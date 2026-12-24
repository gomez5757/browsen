import { i18n } from './i18n.js';
import { afterEach, expect, it, vi } from 'vitest';
import { checkContext, gateFrames, type TabSession } from '../src/mv3/cdp-session.js';
import { runSteps } from '../src/mv3/run-steps.js';

const handover = vi.hoisted(() => vi.fn(async () => ({ status: 'done' })));
vi.mock('../src/mv3/user-io.js', async original => ({ ...await original<typeof import('../src/mv3/user-io.js')>(), handover }));
vi.mock('../src/mv3/permissions.js', async original => ({
  ...await original<typeof import('../src/mv3/permissions.js')>(),
  approvalImage: vi.fn(async () => ({ mimeType: 'image/webp', data: 'masked' })),
}));
vi.mock('../src/mv3/page-tree.js', async original => ({
  ...await original<typeof import('../src/mv3/page-tree.js')>(),
  readPageTree: vi.fn(async () => ({ text: 'tree' })),
  invalidateTreeCache: vi.fn(),
}));

type Params = Record<string, unknown>;
type Hit = { name: string; label?: string; frame?: { x: number; y: number } };

/** A 800x600 page; `at` decides what sits under each point, in the main page or in the cross-site frame F1. */
function setUp(level: string, at: (x: number, y: number, inFrame: boolean) => Hit, scroll = { main: [0, 0], frame: [0, 0] }) {
  const root = { tabId: 7 };
  const child = { tabId: 7, sessionId: 'S1' };
  const session: TabSession = {
    tabId: 7, root, target: key => key ? child : root,
    children: new Map([['F1', { targetId: 'F1', sessionId: 'S1', url: 'https://frame.test/' }]]),
    check: () => checkContext({}), left: () => Infinity,
    reqs: new Map(), netOn: false, loading: false,
  };
  const nodes = new Map<number, Hit>();
  const sendCommand = vi.fn(async (target: { sessionId?: string }, method: string, params: Params = {}): Promise<unknown> => {
    switch (method) {
      case 'Runtime.evaluate':
        if (String(params.expression).includes('document.activeElement')) return { result: { objectId: 'focus' } };
        if (params.expression === '[innerWidth,innerHeight]') return { result: { value: [800, 600] } };
        if (params.expression === '[scrollX,scrollY]') return { result: { value: target.sessionId ? scroll.frame : scroll.main } };
        return { result: { value: String(params.expression) === 'location.origin' ? 'https://app.test' : undefined } };
      case 'Page.getFrameTree':
        return { frameTree: { frame: target.sessionId ? { id: 'F1', url: 'https://frame.test/', securityOrigin: 'https://frame.test' } : { id: 'F0', url: 'https://app.test/', securityOrigin: 'https://app.test' } } };
      case 'DOM.getNodeForLocation': {
        const id = Math.round(Number(params.x) * 10000 + Number(params.y)) + 1;
        nodes.set(id, at(Number(params.x), Number(params.y), !!target.sessionId));
        return { backendNodeId: id, frameId: target.sessionId ? 'F1' : 'F0' };
      }
      case 'DOM.describeNode': {
        const hit = nodes.get(Number(params.backendNodeId))!;
        return { node: { nodeName: hit.name, ...(hit.frame ? { frameId: 'F1' } : {}) } };
      }
      case 'DOM.getBoxModel': {
        const { x, y } = nodes.get(Number(params.backendNodeId))!.frame!;
        return { model: { content: [x, y, x + 300, y, x + 300, y + 200, x, y + 200] } };
      }
      case 'DOM.resolveNode':
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      case 'Accessibility.getPartialAXTree': {
        const hit = nodes.get(Number(String(params.objectId).slice(4)))!;
        return { nodes: [{ nodeId: '1', role: { value: hit.label ? 'button' : 'generic' }, name: { value: hit.label ?? '' } }] };
      }
      case 'Runtime.callFunctionOn':
        return { result: { value: String(params.functionDeclaration).includes('frameElement') } };
      default:
        return {};
    }
  });
  vi.stubGlobal('chrome', {
    i18n,
    debugger: { sendCommand, onEvent: { addListener: vi.fn(), removeListener: vi.fn() } },
    storage: { local: { get: async () => ({ permissionLevel: level }) } },
  });
  const mouse = () => sendCommand.mock.calls.flatMap(([target, method, params]) =>
    method === 'Input.dispatchMouseEvent' ? [{ type: params!.type, x: params!.x, y: params!.y, frame: !!target.sessionId }] : []);
  const keys = () => sendCommand.mock.calls.flatMap(([, method, params]) =>
    method === 'Input.dispatchKeyEvent' && params!.type !== 'keyUp' ? [params!.key] : []);
  return { session, sendCommand, mouse, keys };
}

const canvas = () => ({ name: 'CANVAS' });

afterEach(() => {
  handover.mockClear();
  vi.unstubAllGlobals();
});

it('clicks a point inside a canvas unasked at ask_sensitive and keeps a masked capture for the log', async () => {
  const { session, mouse } = setUp('ask_sensitive', canvas);
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'click', at: { x: 30.5, y: 40 } }] });
  expect(result).toMatchObject({ ok: true, results: [{ ok: true, via: 'input', evidence: { before: { data: 'masked' }, after: { data: 'masked' } } }] });
  expect(result.results).not.toContainEqual(expect.objectContaining({ delicate: true }));
  expect(handover).not.toHaveBeenCalled();
  expect(mouse().filter(event => event.type !== 'mouseMoved')).toEqual([
    { type: 'mousePressed', x: 30.5, y: 40, frame: false }, { type: 'mouseReleased', x: 30.5, y: 40, frame: false },
  ]);
});

it('asks before a canvas click at ask_all and refuses it at read_only', async () => {
  const asked = setUp('ask_all', canvas);
  await expect(runSteps(asked.session, { snapshot: false, steps: [{ do: 'click', at: { x: 30, y: 40 } }] })).resolves.toMatchObject({ ok: true });
  expect(handover).toHaveBeenCalledTimes(1);
  const blocked = setUp('read_only', canvas);
  await expect(runSteps(blocked.session, { snapshot: false, steps: [{ do: 'click', at: { x: 30, y: 40 } }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'ACTION_NOT_ALLOWED' }] });
  expect(blocked.mouse()).toEqual([]);
});

// Found by the tester on 2026-12-17: the element lookup used viewport coordinates where Chrome expects document ones.
it('adds each frame scroll before looking up what sits under a viewport point', async () => {
  const { session, mouse } = setUp('ask_sensitive', (x, y, inFrame) =>
    inFrame ? (x === 20 && y === 70 ? { name: 'BUTTON', label: 'Pagar ahora' } : { name: 'DIV' })
      : x === 120 && y === 680 ? { name: 'IFRAME', frame: { x: 100, y: 50 } } : { name: 'DIV' },
  { main: [0, 600], frame: [0, 40] });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'click', at: { x: 120, y: 80 } }] }))
    .resolves.toMatchObject({ ok: true, results: [{ delicate: true, approvedBy: 'user' }] });
  expect(mouse().some(event => event.type === 'mousePressed' && event.x === 120 && event.y === 80)).toBe(true);
});

it('judges a named control under the point like a ref, also inside a cross-site frame', async () => {
  const { session, mouse } = setUp('ask_sensitive', (x, y, inFrame) =>
    inFrame ? (x === 20 && y === 30 ? { name: 'BUTTON', label: 'Pagar ahora' } : { name: 'DIV' }) : { name: 'IFRAME', frame: { x: 100, y: 50 } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'click', at: { x: 120, y: 80 } }] }))
    .resolves.toMatchObject({ ok: true, results: [{ delicate: true, approvedBy: 'user' }] });
  expect(handover).toHaveBeenCalledTimes(1);
  expect(mouse().some(event => event.type === 'mousePressed' && event.x === 120 && event.y === 80)).toBe(true);
});

it('refuses a point outside the viewport or a bad point without touching the page', async () => {
  const { session, mouse } = setUp('no_ask', canvas);
  await expect(runSteps(session, { snapshot: false, continueOnError: true, steps: [
    { do: 'click', at: { x: 800, y: 10 } }, { do: 'hover', at: { x: -1, y: 10 } },
  ] })).resolves.toMatchObject({ ok: false, results: [
    { error: 'POINT_OUTSIDE_VIEWPORT', width: 800, height: 600 }, { error: 'INVALID_POINT' },
  ] });
  expect(mouse()).toEqual([]);
});

it('types key by key after clicking the point, with Enter for a new line', async () => {
  const { session, mouse, keys } = setUp('no_ask', canvas);
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'type', text: 'Hi ñ\n', at: { x: 5, y: 6 } }] }))
    .resolves.toMatchObject({ ok: true, results: [{ typed: 5 }] });
  expect(mouse().find(event => event.type === 'mousePressed')).toMatchObject({ x: 5, y: 6 });
  expect(keys()).toEqual(['H', 'i', ' ', 'ñ', 'Enter']);
});

it('drags between two points and hovers and scrolls at a point', async () => {
  const { session, mouse } = setUp('no_ask', canvas);
  await expect(runSteps(session, { snapshot: false, steps: [
    { do: 'drag', at: { x: 10, y: 10 }, toAt: { x: 110, y: 60 }, steps: 2 },
    { do: 'hover', at: { x: 300, y: 200 } },
    { do: 'scroll', at: { x: 400, y: 300 }, dy: 200 },
  ] })).resolves.toMatchObject({ ok: true });
  const events = mouse();
  expect(events.find(event => event.type === 'mousePressed')).toMatchObject({ x: 10, y: 10 });
  expect(events.find(event => event.type === 'mouseReleased')).toMatchObject({ x: 110, y: 60 });
  expect(events).toContainEqual({ type: 'mouseMoved', x: 300, y: 200, frame: false });
  expect(events).toContainEqual({ type: 'mouseWheel', x: 400, y: 300, frame: false });
});

it('triple-clicks with modifiers, holds a key, and presses and releases a mouse button in separate steps', async () => {
  const { session, sendCommand } = setUp('no_ask', canvas);
  const started = Date.now();
  await expect(runSteps(session, { snapshot: false, steps: [
    { do: 'click', at: { x: 50, y: 60 }, clickCount: 3, modifiers: ['Shift', 'Control'] },
    { do: 'press', key: 'a', holdMs: 40 },
    { do: 'mouse', action: 'down', at: { x: 10, y: 10 }, button: 'right' },
    { do: 'hover', at: { x: 20, y: 20 } },
    { do: 'mouse', action: 'up', at: { x: 30, y: 30 }, button: 'right' },
  ] })).resolves.toMatchObject({ ok: true });
  expect(Date.now() - started).toBeGreaterThanOrEqual(35);
  const events = sendCommand.mock.calls.flatMap(([, method, params]) => method === 'Input.dispatchMouseEvent' && params!.type !== 'mouseMoved'
    || (method === 'Input.dispatchMouseEvent' && params!.x === 20) ? [params] : []);
  expect(events).toEqual([
    { type: 'mousePressed', button: 'left', clickCount: 1, modifiers: 10, buttons: 1, x: 50, y: 60 },
    { type: 'mouseReleased', button: 'left', clickCount: 1, modifiers: 10, buttons: 0, x: 50, y: 60 },
    { type: 'mousePressed', button: 'left', clickCount: 2, modifiers: 10, buttons: 1, x: 50, y: 60 },
    { type: 'mouseReleased', button: 'left', clickCount: 2, modifiers: 10, buttons: 0, x: 50, y: 60 },
    { type: 'mousePressed', button: 'left', clickCount: 3, modifiers: 10, buttons: 1, x: 50, y: 60 },
    { type: 'mouseReleased', button: 'left', clickCount: 3, modifiers: 10, buttons: 0, x: 50, y: 60 },
    { type: 'mousePressed', button: 'right', clickCount: 1, buttons: 2, modifiers: 0, x: 10, y: 10 },
    // A move while the button is down carries it, as in a real drag.
    { type: 'mouseMoved', buttons: 2, button: 'right', x: 20, y: 20 },
    { type: 'mouseReleased', button: 'right', clickCount: 1, buttons: 0, modifiers: 0, x: 30, y: 30 },
  ]);
});

it('never leaves a mouse button held when the run ends', async () => {
  const { session, sendCommand } = setUp('no_ask', canvas);
  await runSteps(session, { snapshot: false, steps: [{ do: 'mouse', action: 'down', at: { x: 10, y: 10 } }] });
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Input.dispatchMouseEvent').at(-1)?.[2])
    .toEqual({ type: 'mouseReleased', x: -1, y: -1, button: 'left', buttons: 0 });
  expect(session.heldButtons).toBeUndefined();
});

// Found by the tester on 2026-12-24: a click by coordinates reached the button of a blocked site inside another page.
it.each(['click', 'hover', 'scroll', 'type'])('refuses to %s at a point inside the frame of a blocked site', async act => {
  const { session, mouse, keys } = setUp('no_ask', (_x, _y, inFrame) => inFrame ? { name: 'BUTTON', label: 'Siguiente' } : { name: 'IFRAME', frame: { x: 100, y: 50 } });
  gateFrames(url => url.startsWith('https://frame.test') && 'https://frame.test');
  try {
    await expect(runSteps(session, { snapshot: false, steps: [{ do: act, at: { x: 120, y: 80 }, ...(act === 'type' && { text: 'a' }), ...(act === 'scroll' && { dy: 50 }) }] }))
      .resolves.toMatchObject({ ok: false, results: [{ error: 'SITE_BLOCKED:https://frame.test' }] });
    expect(mouse()).toEqual([]);
    expect(keys()).toEqual([]);
  } finally { gateFrames(() => undefined); }
});
