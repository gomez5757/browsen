import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { watchRequests, type TabSession } from '../src/mv3/cdp-session.js';
import { runSteps } from '../src/mv3/run-steps.js';

function node(nodeId: string, backendDOMNodeId: number, role: string, name: string) {
  return { nodeId, backendDOMNodeId, role: { value: role }, name: { value: name } };
}

function setUp(sample: () => string | null | Promise<never> = () => '1:0') {
  const url = 'https://example.test/';
  const securityOrigin = new URL(url).origin;
  const root = { tabId: 7 };
  const child = { ...root, sessionId: 'S1' };
  const session: TabSession = {
    tabId: 7, root,
    children: new Map([['F2', { targetId: 'F2', sessionId: 'S1', url }]]),
    target: key => key ? child : root,
    check: () => {}, left: () => Infinity, reqs: new Map(), netOn: false, loading: false,
  };
  const sendCommand = vi.fn(async (target: chrome.debugger.DebuggerSession, method: string, params?: Record<string, unknown>): Promise<unknown> => {
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: target.sessionId ? { frame: { id: 'F2', url, securityOrigin } } : {
          frame: { id: 'F0', url, securityOrigin },
          childFrames: [{ frame: { id: 'F1', url, securityOrigin } }, { frame: { id: 'F2', url, securityOrigin } }],
        } };
      case 'Accessibility.getFullAXTree':
        if (params?.frameId === 'F2') {
          expect(target).toEqual(child);
          return { nodes: [node('b2', 30, 'button', 'Confirmación')] };
        }
        return { nodes: params?.frameId === 'F1'
          ? [{ ...node('hidden', 19, 'button', 'Confirmación'), ignored: true }, node('b1', 20, 'button', 'Confirmación de pedido')]
          : [node('l0', 10, 'link', 'Confirmación')] };
      case 'DOM.resolveNode':
        return { object: { objectId: `obj-${params?.backendNodeId}` } };
      case 'Accessibility.getPartialAXTree':
        return { nodes: [] };
      case 'Runtime.callFunctionOn':
        return { result: { value: params?.objectId } };
      case 'Runtime.evaluate':
        return { result: { value: await sample() } };
      default:
        throw new Error(`Unexpected CDP command: ${method}`);
    }
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent: { addListener: vi.fn(), removeListener: vi.fn() } }, tabs: { onRemoved: { addListener: vi.fn() } } });
  return { session, sendCommand };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function axReads(sendCommand: ReturnType<typeof setUp>['sendCommand']) {
  return sendCommand.mock.calls.flatMap(([, method, params]) =>
    method === 'Accessibility.getFullAXTree' ? [params?.frameId] : []);
}

it.each([true, false])('scopes find to the nearest container of the first matching pathname link (match: %s)', async matched => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  const container = {};
  const first = { href: 'https://example.test/status/42?ignored=1', closest: vi.fn(() => container) };
  const second = { href: 'https://example.test/status/42', closest: vi.fn(() => ({})) };
  const doc = { baseURI: 'https://example.test/', querySelectorAll: vi.fn(() => [
    { href: 'https://example.test/other?next=/status/42', closest: vi.fn() }, first, second,
  ]) };
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 };
    if (method === 'Runtime.evaluate') {
      expect(params?.contextId).toBe(9);
      expect(runInNewContext(String(params?.expression), { document: doc, URL })).toBe(container);
      return { result: { objectId: 'scope' } };
    }
    if (method === 'Accessibility.queryAXTree') return { nodes: matched ? [node('scoped', 99, 'button', 'More')] : [] };
    if (method === 'Runtime.releaseObject') return {};
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'read', find: { role: 'button', name: 'More', within: { link: '/status/42' } } },
  ] });
  expect(result).toMatchObject({ ok: matched, results: [matched ? { text: 'obj-99' } : { error: 'FIND_NO_MATCH' }] });
  expect(first.closest).toHaveBeenCalledWith('article,[role=article],li,[role=listitem],[role=row],tr,[role=dialog]');
  expect(second.closest).not.toHaveBeenCalled();
  expect(axReads(sendCommand)).toEqual([]);
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Runtime.releaseObject', { objectId: 'scope' });
});

it('does not fall back to a global control when no link matches within', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 };
    if (method === 'Runtime.evaluate') return { result: { subtype: 'null', value: null } };
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'read', find: { name: 'Confirmación', within: { link: '/missing' } } },
  ] });
  expect(result).toMatchObject({ ok: false, results: [{ error: 'FIND_NO_MATCH' }] });
  expect(axReads(sendCommand)).toEqual([]);
});

it('matches role and accessible name across same-process and out-of-process frames', async () => {
  const { session, sendCommand } = setUp();
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'read', id: 'first', find: { role: 'button', name: 'CONFIRMACION' } },
    { do: 'read', id: 'second', find: { role: 'button', name: 'confirmacion', nth: 1 } },
    { do: 'read', id: 'exact', find: { role: 'button', name: 'confirmacion', exact: true } },
    { do: 'read', find: { name: 'confirmacion' } },
  ] });

  expect(result).toEqual({ ok: true, steps: [
    { index: 0, id: 'first', do: 'read', ok: true, value: 'obj-30' },
    { index: 1, id: 'second', do: 'read', ok: true, value: 'obj-30' },
    { index: 2, id: 'exact', do: 'read', ok: true, value: 'obj-30' },
    { index: 3, do: 'read', ok: true, value: 'obj-10' },
  ], results: [30, 30, 30, 10].map((id, step) => ({ step, do: 'read', ok: true, text: `obj-${id}` })) });
  expect(sendCommand).toHaveBeenCalledWith({ tabId: 7, sessionId: 'S1' }, 'DOM.resolveNode', {
    backendNodeId: 30, objectGroup: expect.any(String),
  });
});

it.each([
  ['Confirmacion de pedido', true],
  ['de pedído', true],
  ['Confirmacion', false],
] as const)('repairs a unique recipe match across frames for %s', async (name, unique) => {
  const { session, sendCommand } = setUp();
  const result = await runSteps(session, { snapshot: false, __daemon: { recipe: true }, steps: [
    { do: 'read', find: { role: 'textbox', name, exact: true } },
  ] });
  expect(result).toMatchObject({ ok: unique, results: [unique ? {
    ok: true, text: 'obj-20', repairedFind: { role: 'button', name: 'Confirmación de pedido', exact: true },
  } : { ok: false, error: 'FIND_NO_MATCH' }] });
  expect(sendCommand.mock.calls.some(([, method]) => method === 'DOM.resolveNode')).toBe(unique);
});

it('aborts a recipe before resolving elements on an HTTP 5xx page', async () => {
  const { session, sendCommand } = setUp(() => '1');
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate') return { result: { value: true } };
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, __daemon: { recipe: true }, steps: [
    { do: 'read', find: { role: 'link', name: 'Confirmación' } },
  ] });
  expect(result).toMatchObject({ ok: false, error: 'HTTP_5XX', results: [] });
  expect(axReads(sendCommand)).toEqual([]);
});

it('refreshes frame and accessibility trees after filling and selecting', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  let value = '';
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'F0') {
      return { nodes: [node('t0', 40, 'textbox', 'Nombre')] };
    }
    if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'F2') {
      return { nodes: [node('s0', 50, 'combobox', 'Entrega')] };
    }
    if (method === 'Input.insertText') value = String(params?.text);
    if (method === 'Runtime.callFunctionOn') {
      const fn = String(params?.functionDeclaration);
      if (fn.includes('this.readOnly')) return { result: { value: { kind: 'input', focused: true } } };
      if (fn.includes('this.value')) {
        return { result: { value: params?.objectId === 'obj-50' ? { ok: true, selected: 'Estándar' } : value } };
      }
    }
    if (method === 'Page.enable' || method === 'Input.insertText') return {};
    return original(target, method, params);
  });
  const name = { role: 'textbox', name: 'nombre' };
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'fill', find: name, value: 'Ana' },
    { do: 'select', find: { role: 'combobox', name: 'entrega' }, value: 'standard' },
    { do: 'fill', find: name, value: 'Eva' },
    { do: 'read', find: name },
  ] });
  expect(result).toMatchObject({ ok: true, results: [
    { filled: true }, { selected: 'Estándar' }, { filled: true }, { text: 'obj-40' },
  ] });
  expect(value).toBe('Eva');
  expect(axReads(sendCommand)).toEqual(['F0', 'F0', 'F2', 'F1', 'F0', 'F0']);
  // Three of them ask which option each fill or select would pick before approving it.
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Runtime.callFunctionOn')).toHaveLength(9);
  expect(sendCommand.mock.calls.some(([, method, params]) => method === 'Runtime.evaluate' && !/^document.getElementsByTagName|toolOp|"(?:nombre|entrega)"/.test(String(params?.expression)))).toBe(false);
  // The page is asked for the control before reading it whole, so each search reads the frames of the root once more.
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.getFrameTree').map(([target]) => target))
    .toEqual([...Array(4).fill(session.root), session.target('F2'), ...Array(4).fill(session.root)]);
});

it.each([false, true])('refreshes find after a click (input error: %s)', async fails => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  let clicked = false;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'F0' && clicked) {
      return { nodes: [node('updated', 11, 'link', 'Confirmación')] };
    }
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('getBoundingClientRect')) {
      return { result: { value: { top: true } } };
    }
    if (method === 'DOM.getContentQuads') return { quads: [[0, 0, 20, 0, 20, 20, 0, 20]] };
    if (method === 'Input.dispatchMouseEvent') {
      if (params?.type === 'mouseReleased') {
        clicked = true;
        if (fails) throw new Error('INPUT_FAILED');
      }
      return {};
    }
    if (method === 'Page.enable') return {};
    return original(target, method, params);
  });
  const find = { role: 'link', name: 'confirmacion' };
  const result = await runSteps(session, { snapshot: false, continueOnError: true, steps: [
    { do: 'click', find }, { do: 'read', find },
  ] });
  expect(result).toMatchObject({ ok: !fails, steps: [
    fails ? { ok: false, error: 'INPUT_FAILED' } : { ok: true },
    { ok: true, value: 'obj-11' },
  ] });
  expect(axReads(sendCommand)).toEqual(['F0', 'F0']);
});

it.each([true, false])('retries a cached miss (element appears: %s)', async appears => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  let loaded = false;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn') loaded = true;
    if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'F0' && loaded && appears) {
      return { nodes: [node('new', 12, 'link', 'Detalles')] };
    }
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'read', find: { role: 'link', name: 'confirmacion' } },
    { do: 'read', find: { role: 'link', name: 'detalles' } },
  ] });
  expect(result).toMatchObject({ ok: appears, steps: [
    { ok: true, value: 'obj-10' },
    appears ? { ok: true, value: 'obj-12' } : { ok: false, error: 'FIND_NO_MATCH' },
  ] });
  // What the step before opened may still be drawing, so a miss is looked for again during a second.
  const reads = axReads(sendCommand).filter(frame => frame === 'F0').length;
  if (appears) expect(reads).toBe(2); else expect(reads).toBeGreaterThan(2);
});

it('waits for a fresh accessibility match and returns a usable ref', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  let visible = false;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'F2') {
      return { nodes: visible ? [node('ready', 98, 'button', 'Operación lista')] : [] };
    }
    return original(target, method, params);
  });
  const find = { role: 'button', name: 'operacion lista', exact: true };
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'wait', find }] });
  await vi.advanceTimersByTimeAsync(249);
  expect(axReads(sendCommand).filter(frame => frame === 'F2')).toHaveLength(1);
  visible = true;
  await vi.advanceTimersByTimeAsync(1);
  const result = await pending;
  expect(result).toEqual({ ok: true, steps: [{ index: 0, do: 'wait', ok: true }],
    results: [{ step: 0, do: 'wait', ok: true, matched: true, ref: expect.stringMatching(/^e\d+$/) }] });
  const [{ ref }] = result.results as [{ ref: string }];
  expect((await runSteps(session, { snapshot: false, steps: [{ do: 'read', ref }] })).results)
    .toEqual([{ step: 0, do: 'read', ok: true, text: 'obj-98' }]);
});

it('validates find queries and stops polling after the wait timeout', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp();
  // The daemon checks the rest of the fields against the schema of the step.
  const invalid = [null, [], { name: '' }];
  const pending = runSteps(session, { snapshot: false, continueOnError: true, steps: [
    ...invalid.map(find => ({ do: 'wait', find })),
    { do: 'wait', find: { name: 'missing' }, timeoutMs: 260 },
  ] });
  await vi.advanceTimersByTimeAsync(260);
  expect((await pending).results).toEqual([...invalid.map((_, step) => ({ step, do: 'wait', ok: false, error: 'INVALID_FIND' })),
    { step: invalid.length, do: 'wait', ok: false, error: 'WAIT_TIMEOUT' }]);
  expect(axReads(sendCommand).filter(frame => frame === 'F2')).toHaveLength(2);
});

it('waits for the value of an element found by name, then for its removal', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  let present = true;
  const control = {
    isConnected: true, value: 'Waiting', checkVisibility: () => true,
    getClientRects: () => [{ width: 10, height: 10 }],
  };
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'F2') {
      return { nodes: present ? [node('status', 97, 'textbox', 'Status')] : [] };
    }
    if (method === 'Runtime.callFunctionOn') {
      expect(target.sessionId).toBe('S1');
      const value = runInNewContext(`(${String(params?.functionDeclaration)})`).apply(
        control, (params?.arguments as { value: unknown }[]).map(arg => arg.value),
      );
      return { result: { value } };
    }
    return original(target, method, params);
  });
  const find = { role: 'textbox', name: 'Status' };
  const pending = runSteps(session, { snapshot: false, steps: [
    { do: 'wait', find, state: 'visible', valueContains: 'Ready' },
    { do: 'wait', find, state: 'hidden' },
  ] });
  await vi.advanceTimersByTimeAsync(249);
  expect(axReads(sendCommand).filter(frame => frame === 'F2')).toHaveLength(1);
  control.value = 'Ready now';
  await vi.advanceTimersByTimeAsync(1);
  present = false;
  await vi.advanceTimersByTimeAsync(250);
  await expect(pending).resolves.toMatchObject({ ok: true, results: [
    { matched: true, ref: expect.stringMatching(/^e\d+$/) }, { matched: true },
  ] });
});

it('times out when a disappeared target cannot satisfy valueContains', async () => {
  vi.useFakeTimers();
  const { session } = setUp();
  const pending = runSteps(session, { snapshot: false, steps: [
    { do: 'wait', find: { name: 'Missing' }, state: 'hidden', valueContains: 'Ready', timeoutMs: 260 },
  ] });
  await vi.advanceTimersByTimeAsync(260);
  await expect(pending).resolves.toMatchObject({ ok: false, results: [{ error: 'WAIT_TIMEOUT' }] });
});

it.each(['stable', 'main changed', 'frame changed'])('rechecks the origins after moving to a drag destination found in another frame (%s)', async state => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  const expectedOrigin = 'https://example.test';
  let dragged = false;
  let moves = 0;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.enable') return {};
    if (method === 'Page.getFrameTree') {
      const { frameTree } = await original(target, method, params) as { frameTree: { frame: { securityOrigin: string } } };
      // One move rests on the source first, then the gesture: the change lands on the last move to the destination.
      if (moves === 8 && (target.sessionId ? state === 'frame changed' : state === 'main changed')) {
        frameTree.frame.securityOrigin = 'https://other.test';
      }
      return { frameTree };
    }
    if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'F0' && dragged) {
      return { nodes: [node('updated', 11, 'link', 'Confirmación')] };
    }
    if (method === 'Runtime.callFunctionOn') {
      const fn = String(params?.functionDeclaration);
      if (fn.includes('elementFromPoint')) {
        const drag = (params?.arguments as { value: unknown }[])[0]?.value;
        const value = drag === 'scroll' ? undefined : target.sessionId
          ? { top: false, x: 20, y: 30 } : { top: true, x: 10, y: 20 };
        return { result: { value } };
      }
    }
    if (method === 'DOM.getContentQuads') return { quads: [[10, 20, 30, 20, 30, 40, 10, 40]] };
    if (method === 'DOM.getFrameOwner') return { backendNodeId: 99 };
    if (method === 'DOM.getBoxModel') return { model: { content: [100, 200] } };
    if (method === 'DOM.getNodeForLocation') return { backendNodeId: 30, frameId: 'F2' };
    if (method === 'Input.dispatchMouseEvent') {
      expect(target).toEqual(session.root);
      if (params?.type === 'mouseMoved') moves++;
      if (params?.type === 'mouseReleased' && params.x === 120 && params.y === 230) dragged = true;
      return {};
    }
    if (method === 'Input.cancelDragging') return {};
    return original(target, method, params);
  });
  const find = { role: 'link', name: 'confirmacion' };
  const result = await runSteps(session, { snapshot: false, expectedOrigin, steps: [
    { do: 'drag', find, toFind: { role: 'button', name: 'confirmacion', exact: true } },
    { do: 'read', find },
  ] });
  if (state === 'stable') {
    expect(result).toMatchObject({ ok: true, results: [{ via: 'input' }, { text: 'obj-11' }] });
    expect(axReads(sendCommand)).toEqual(['F0', 'F2', 'F1', 'F0']);
    expect(sendCommand).toHaveBeenCalledWith(session.root, 'Input.dispatchMouseEvent',
      { type: 'mouseReleased', x: 120, y: 230, button: 'left', buttons: 0, clickCount: 1 });
    expect(moves).toBe(8);
  } else {
    expect(result).toMatchObject({ ok: false, results: [{ do: 'drag', error: 'ORIGIN_CHANGED' }] });
    expect(moves).toBe(8);
    expect(sendCommand).toHaveBeenCalledWith(session.root, 'Input.cancelDragging', undefined);
    expect(dragged).toBe(false);
  }
});

it('blocks a find in a same-process sandboxed iframe with an opaque origin', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.enable') return {};
    if (method === 'Page.getFrameTree' && !target.sessionId) {
      const { frameTree } = await original(target, method, params) as {
        frameTree: { childFrames: { frame: { securityOrigin: string } }[] };
      };
      frameTree.childFrames[0]!.frame.securityOrigin = 'null';
      return { frameTree };
    }
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, expectedOrigin: 'https://example.test', steps: [
    { do: 'click', find: { role: 'button', name: 'Confirmación de pedido' } },
  ] });
  expect(result).toMatchObject({ ok: false, steps: [{ do: 'click', error: 'ORIGIN_CHANGED' }] });
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'DOM.resolveNode', {
    backendNodeId: 20, objectGroup: expect.any(String),
  });
  expect(sendCommand.mock.calls.some(([, method]) => method.startsWith('Input.') || method === 'Runtime.callFunctionOn')).toBe(false);
});

it('retries toFind after a cached miss and rechecks the source after scrolling the destination', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  let rootReads = 0;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.enable') return {};
    if (method === 'Accessibility.getFullAXTree' && params?.frameId === 'F0' && ++rootReads === 2) {
      return { nodes: [node('drop', 25, 'button', 'Drop area')] };
    }
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('elementFromPoint')) {
      const verify = (params?.arguments as { value: unknown }[])[0]?.value === 'verify';
      return { result: { value: verify ? { top: true, hidden: true } : { top: true, x: 20, y: 30 } } };
    }
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'drag', find: { role: 'link', name: 'confirmacion' }, toFind: { role: 'button', name: 'Drop area' } },
  ] });
  expect(result.results).toEqual([{ step: 0, do: 'drag', ok: false, error: 'NOT_VISIBLE' }]);
  expect(rootReads).toBe(2);
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchMouseEvent')).toBe(false);
});

it('propagates frame tree failures without retrying', async () => {
  const { session, sendCommand } = setUp();
  sendCommand.mockRejectedValue(new Error('FRAME_TREE_FAILED'));
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'read', find: { name: 'confirmacion' } }] });
  expect(result).toMatchObject({ ok: false, steps: [{ ok: false, error: 'FRAME_TREE_FAILED' }] });
  expect(sendCommand.mock.calls.filter(([, method]) => method !== 'DOM.getDocument')).toEqual([[session.root, 'Page.getFrameTree', undefined]]);
});

it('rechecks the origin before input even when find hits the cache', async () => {
  const { session, sendCommand } = setUp();
  const expectedOrigin = 'https://example.test';
  let origin = expectedOrigin;
  const get = vi.fn(async () => {
    origin = 'https://other.test';
    return { url: `${expectedOrigin}/` };
  });
  vi.stubGlobal('chrome', { ...chrome, tabs: { ...chrome.tabs, get } });
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.getFrameTree' && !target.sessionId) {
      const { frameTree } = await original(target, method, params) as { frameTree: { frame: { securityOrigin: string } } };
      frameTree.frame.securityOrigin = origin;
      return { frameTree };
    }
    if (method === 'Page.enable') return {};
    return original(target, method, params);
  });
  const find = { role: 'link', name: 'confirmacion' };
  const result = await runSteps(session, { snapshot: false, expectedOrigin, steps: [
    { do: 'read', find }, { do: 'click', find },
  ] });
  expect(result).toMatchObject({ ok: false, steps: [{ ok: true }, { ok: false, error: 'ORIGIN_CHANGED' }] });
  expect(get).toHaveBeenCalledExactlyOnceWith(session.tabId);
  expect(axReads(sendCommand)).toEqual(['F0']);
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'DOM.resolveNode')).toHaveLength(1);
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchMouseEvent')).toBe(false);
});

it('records missing locators and only continues when requested', async () => {
  const { session } = setUp();
  const args = { snapshot: false, steps: [
    { do: 'read', id: 'missing', find: { role: 'button', name: 'confirmacion', nth: 2 } },
    { do: 'read', id: 'present', find: { role: 'link', name: 'confirmacion' } },
  ] };
  const failure = { index: 0, id: 'missing', do: 'read', ok: false, error: 'FIND_NO_MATCH' };
  expect(await runSteps(session, args)).toMatchObject({ ok: false, steps: [failure] });
  expect(await runSteps(session, { ...args, continueOnError: true })).toMatchObject({
    ok: false,
    steps: [failure, { index: 1, id: 'present', do: 'read', ok: true, value: 'obj-10' }],
  });
});

it('hit-tests through nested open shadow roots and clicks the first non-degenerate content quad', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  const view = { innerWidth: 100, innerHeight: 100, get top() { return this; } };
  const document = { defaultView: view, elementFromPoint: vi.fn() };
  const host = {
    isConnected: true,
    matches: () => false, closest: () => null,
    ownerDocument: document,
    getRootNode: () => document,
    getBoundingClientRect: () => ({ top: 10, left: 10, bottom: 30, right: 30, width: 20, height: 20 }),
    shadowRoot: { get host() { return host; }, elementFromPoint: vi.fn() },
  };
  const nestedHost = {
    parentNode: host.shadowRoot,
    shadowRoot: { get host() { return nestedHost; }, elementFromPoint: vi.fn() },
  };
  document.elementFromPoint.mockReturnValue(host);
  host.shadowRoot.elementFromPoint.mockReturnValue(nestedHost);
  nestedHost.shadowRoot.elementFromPoint.mockReturnValue({ parentNode: nestedHost.shadowRoot });

  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn') {
      const prepare = runInNewContext(`(${String(params?.functionDeclaration)})`);
      return { result: { value: /input\?\.form|a\[href\],area\[href\]/.test(String(params?.functionDeclaration)) ? false : prepare.call(host) } };
    }
    if (method === 'DOM.getContentQuads') return { quads: [
      [0, 0, 1, 1, 2, 2, 3, 3], [40, 50, 60, 50, 60, 70, 40, 70], [0, 0, 10, 0, 10, 10, 0, 10],
    ] };
    if (method === 'Input.dispatchMouseEvent') return {};
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'click', find: { role: 'link', name: 'Confirmación' } }] });
  expect(result).toMatchObject({ ok: true, results: [{ via: 'input' }] });
  expect(host.shadowRoot.elementFromPoint).toHaveBeenCalledWith(20, 20);
  expect(nestedHost.shadowRoot.elementFromPoint).toHaveBeenCalledWith(20, 20);
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Input.dispatchMouseEvent', expect.objectContaining({ type: 'mousePressed', x: 50, y: 60 }));
});

// Found by the tester on 2026-12-17: clicking the ref of a replaced button said NOT_VISIBLE.
it('reports REF_STALE, not NOT_VISIBLE, for a ref whose node the page removed', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  const removed = { isConnected: false, getBoundingClientRect: () => ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 }) };
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('elementFromPoint')) {
      return { result: { value: runInNewContext(`(${String(params?.functionDeclaration)})`).call(removed) } };
    }
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1' }] });
  expect(result).toMatchObject({ ok: false, results: [{ error: 'REF_STALE' }] });
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchMouseEvent')).toBe(false);
});

it('checks only when the state changes, selects, waits for text to disappear, and scrolls', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  let checked = false;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn') {
      const fn = String(params?.functionDeclaration);
      if (fn.includes('aria-checked')) return { result: { value: checked } };
      if (fn.includes('OPTION_NOT_FOUND')) return { result: { value: { ok: true, selected: 'Estándar' } } };
      if (fn.includes('getBoundingClientRect')) return { result: { value: { top: true } } };
    }
    // While a frame cannot be read, nobody knows whether the text is gone from it.
    if (method === 'Page.createIsolatedWorld') { if (target.sessionId && Date.now() < 500) throw new Error('No frame'); return { executionContextId: 9 }; }
    if (method === 'DOM.getContentQuads') return { quads: [[0, 0, 20, 0, 20, 20, 0, 20]] };
    if (method === 'Input.dispatchMouseEvent') {
      if (params?.type === 'mouseReleased') checked = true;
      return {};
    }
    if (method === 'Runtime.evaluate') {
      return { result: { value: params?.expression === '[innerWidth, innerHeight]' ? [200, 300]
        : !target.sessionId && Date.now() < 300 ? ' Procesando  pedido ' : '' } };
    }
    return original(target, method, params);
  });
  const link = { role: 'link', name: 'confirmacion' };
  const crossSiteButton = { role: 'button', name: 'confirmacion', exact: true };
  const pending = runSteps(session, { snapshot: false, steps: [
    { do: 'check', find: link }, { do: 'check', find: link }, { do: 'select', find: crossSiteButton, value: 'standard' },
    { do: 'wait', gone: 'procesando pedido' }, { do: 'scroll', find: crossSiteButton }, { do: 'scroll', dx: 10, dy: 60 },
  ] });
  const finished = vi.fn();
  void pending.then(finished);
  await vi.advanceTimersByTimeAsync(400);
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(400);
  expect(await pending).toMatchObject({ ok: true, results: [
    { checked: true, changed: true }, { checked: true, changed: false }, { selected: 'Estándar' },
    { matched: true }, { scrolled: expect.any(String) }, { scrolled: 60, scrolledX: 10 },
  ] });
  expect(sendCommand.mock.calls.filter(([, method, params]) => method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed'))
    .toHaveLength(1);
  const child = { tabId: 7, sessionId: 'S1' };
  expect(sendCommand).toHaveBeenCalledWith(child, 'Runtime.callFunctionOn', expect.objectContaining({
    objectId: 'obj-30', arguments: [{ value: 'standard' }],
  }));
  expect(sendCommand).toHaveBeenCalledWith(child, 'Runtime.callFunctionOn', expect.objectContaining({
    objectId: 'obj-30', functionDeclaration: expect.stringContaining('scrollIntoView'),
  }));
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Input.dispatchMouseEvent', {
    type: 'mouseWheel', x: 100, y: 150, deltaX: 10, deltaY: 60,
  });
});

it('coerces select labels to strings and strips unexpected fields from select errors', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  const attachment = { mimeType: 'image/png', data: 'sample' };
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.enable') return {};
    if (method === 'Runtime.callFunctionOn') return { result: { value: params?.objectId === 'obj-10'
      ? { ok: true, selected: attachment }
      : { ok: false, error: 'OPTION_NOT_FOUND', options: [attachment], ...attachment } } };
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'select', find: { role: 'link', name: 'Confirmación' }, value: 'sample' },
    { do: 'select', find: { role: 'button', name: 'Confirmación', exact: true }, value: 'sample' },
  ] });
  expect(result.results).toEqual([
    { step: 0, do: 'select', ok: true, selected: '[object Object]' },
    { step: 1, do: 'select', ok: false, error: 'OPTION_NOT_FOUND', options: ['[object Object]'] },
  ]);
});

it('waits for complete readiness and resets the idle window when resources change', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { session } = setUp(() => Date.now() < 100 ? null : Date.now() < 200 ? '1:2' : '1:3');
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'wait', idle: true, idleMs: 150 }] });
  const finished = vi.fn();
  void pending.then(finished);
  await vi.advanceTimersByTimeAsync(349);
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({ ok: true, results: [{ idle: true }], steps: [{ index: 0, do: 'wait', ok: true }] });
});

// Found by the tester on 2026-12-17: a fetch started by an earlier call (or by the page on load) was invisible to the
// debugger, which only reports requests from Network.enable on, so the wait said idle while it was still in flight.
it('counts requests that started before the wait as activity', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { session } = setUp();
  const listeners: Record<string, (details: Record<string, unknown>) => void> = {};
  const event = (name: string) => ({ addListener: (listener: (details: Record<string, unknown>) => void) => { listeners[name] = listener; } });
  vi.stubGlobal('chrome', { ...globalThis.chrome, webRequest: {
    onBeforeRequest: event('start'), onCompleted: event('done'), onErrorOccurred: event('error'),
  } });
  watchRequests();
  listeners.start!({ tabId: 7, requestId: 'r1', type: 'xmlhttprequest' });
  listeners.start!({ tabId: 8, requestId: 'r2', type: 'xmlhttprequest' });
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'wait', idle: true, idleMs: 150 }] });
  const finished = vi.fn();
  void pending.then(finished);
  await vi.advanceTimersByTimeAsync(2000);
  expect(finished).not.toHaveBeenCalled();
  listeners.done!({ tabId: 7, requestId: 'r1' });
  await vi.advanceTimersByTimeAsync(300);
  expect(await pending).toMatchObject({ ok: true, results: [{ idle: true }] });
});

it('times out when completed documents keep adding resources', async () => {
  vi.useFakeTimers();
  const { session } = setUp(() => `1:${Date.now()}`);
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'wait', idle: true, idleMs: 150, timeoutMs: 250 }] });
  await vi.advanceTimersByTimeAsync(250);
  expect(await pending).toMatchObject({ ok: false, steps: [{ index: 0, do: 'wait', ok: false, error: 'WAIT_TIMEOUT' }] });
});

it('times out when the renderer never returns a sample', async () => {
  vi.useFakeTimers();
  const { session } = setUp(() => new Promise<never>(() => {}));
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'wait', idle: true, timeoutMs: 250 }] });
  await vi.advanceTimersByTimeAsync(250);
  expect(await pending).toMatchObject({ ok: false, steps: [{ index: 0, do: 'wait', ok: false, error: 'WAIT_TIMEOUT' }] });
});
