import { runInNewContext } from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';

type Target = TabSession['root'];
type Params = Record<string, unknown>;
type FrameTree = { frame: { id: string; url: string; urlFragment?: string; loaderId?: string }; childFrames?: FrameTree[] };

const ax = (nodeId: string, role: string, name?: string, extra: Params = {}) =>
  ({ nodeId, role: { value: role }, ...(name === undefined ? {} : { name: { value: name } }), ...extra });
const root = (name?: string, ...childIds: string[]) => ax('root', 'RootWebArea', name, { childIds });
const button = (id: number, name = `Button ${id}`) => ax(`b${id}`, 'button', name, { backendDOMNodeId: id });

const MAIN = { id: 'main', url: 'https://main.test/' };
const SAME = { id: 'same', url: 'https://main.test/menu' };
const CROSS = { id: 'cross', url: 'https://cross.test/' };
const CROSS_NESTED = { id: 'cross-nested', url: 'https://cross.test/nested' };

function setUp(options: {
  nodes?: Record<string, unknown[]>;
  children?: boolean;
  crossInRoot?: boolean;
  evaluate?: (expression: string) => unknown;
} = {}) {
  const nodes = { main: [root('Main title')], ...options.nodes } as Record<string, unknown[]>;
  const frameTrees: Record<string, FrameTree> = { '': { frame: MAIN } };
  const children: TabSession['children'] = new Map();
  if (options.children) {
    frameTrees[''] = { frame: MAIN, childFrames: [{ frame: SAME }, ...(options.crossInRoot ? [{ frame: CROSS }] : [])] };
    frameTrees.cross = { frame: CROSS, childFrames: [{ frame: CROSS_NESTED }] };
    children.set('cross', { sessionId: 'cross', targetId: 'cross', url: CROSS.url });
  }
  const target: Target = { tabId: 7 };
  const checkTarget = vi.fn((frameKey: string): Target => ({ ...target, sessionId: children.get(frameKey)!.sessionId }));
  const session: TabSession = {
    tabId: 7, root: target, children, target: checkTarget,
    check: vi.fn(), remaining: () => Infinity, inflight: new Map(), networkTracked: false, loading: false,
  };
  const sendCommand = vi.fn(async (target: Target, method: string, params?: Params) => {
    if (method === 'Page.getFrameTree') return { frameTree: frameTrees[target.sessionId ?? ''] };
    if (method === 'Accessibility.getFullAXTree') return { nodes: nodes[String(params?.frameId)] ?? [] };
    if (method === 'Runtime.evaluate') return options.evaluate?.(String(params?.expression));
    throw new Error(`Unexpected CDP method ${method}`);
  });
  const getTab = vi.fn(async () => ({ url: MAIN.url }));
  const onRemoved = vi.fn();
  const onCommitted = vi.fn();
  vi.stubGlobal('chrome', {
    debugger: { sendCommand }, tabs: { get: getTab, onRemoved: { addListener: onRemoved } },
    webNavigation: { onCommitted: { addListener: onCommitted } },
  });
  const axCalls = () => sendCommand.mock.calls.filter(([, method]) => method === 'Accessibility.getFullAXTree')
    .map(([target, , params]) => [target.sessionId ?? '', params?.frameId]);
  const evaluations = () => sendCommand.mock.calls.filter(([, method]) => method === 'Runtime.evaluate').map(([, , params]) => params);
  return { session, nodes, frameTrees, sendCommand, getTab, checkTarget, onRemoved, onCommitted, axCalls, evaluations };
}

function canvasEvaluation(rects: { width: number; height: number }[], width = 1000, height = 800) {
  return (expression: string) => {
    if (expression === 'document.title') return undefined;
    const document = {
      documentElement: { clientWidth: 1000, clientHeight: 800 },
      querySelectorAll: vi.fn(() => rects.map(rect => ({ getBoundingClientRect: () => rect }))),
    };
    const value = runInNewContext(expression, { document, innerWidth: width, innerHeight: height });
    expect(document.querySelectorAll).toHaveBeenCalledExactlyOnceWith('canvas');
    return { result: { value } };
  };
}

let api: typeof import('../src/mv3/page-tree.js');
beforeEach(async () => {
  vi.resetModules();
  api = await import('../src/mv3/page-tree.js');
});
afterEach(() => vi.unstubAllGlobals());

describe('readPageTree', () => {
  it('uses the first non-empty main RootWebArea title among the roots', async () => {
    const { session, evaluations } = setUp({ nodes: { main: [
      root(' \u200b '), ax('other', 'RootWebArea', '  Title\u202e   from AX  '), ax('third', 'RootWebArea', 'Later title'),
    ] }, children: true });
    expect((await api.readPageTree(session)).title).toBe('Title from AX');
    expect(evaluations().map(params => params?.expression)).not.toContain('document.title');
  });

  it('falls back to the literal document.title when the main RootWebArea has no name', async () => {
    const { session, evaluations } = setUp({ nodes: { main: [root()], same: [root('Subframe title')] }, children: true,
      evaluate: expression => expression === 'document.title' ? { result: { value: 'Fallback title' } } : undefined,
    });
    expect((await api.readPageTree(session)).title).toBe('Fallback title');
    expect(evaluations().filter(params => params?.expression === 'document.title'))
      .toEqual([{ expression: 'document.title', returnByValue: true }]);
  });

  it('flags a large canvas when fewer than five accessible controls were emitted', async () => {
    const { session, sendCommand, evaluations } = setUp({
      nodes: { main: [root('Title'), button(1), button(2), button(3), button(4)] },
      evaluate: canvasEvaluation([{ width: 140, height: 100 }, { width: 700, height: 400 }], 0, 0),
    });
    expect(await api.readPageTree(session)).toMatchObject({ hasLargeCanvas: true, hint: expect.stringContaining('<canvas>') });
    expect(evaluations()).toHaveLength(1);
    expect(sendCommand).toHaveBeenCalledWith(session.root, 'Runtime.evaluate', expect.objectContaining({ returnByValue: true }));
  });

  it('skips the canvas probe at five controls across all frames', async () => {
    const { session, evaluations } = setUp({ children: true, nodes: {
      main: [root('Title'), button(1), button(2)], same: [button(3)], cross: [button(4), button(5)],
    } });
    expect(await api.readPageTree(session)).not.toHaveProperty('hasLargeCanvas');
    expect(evaluations()).toEqual([]);
  });

  it('ignores canvases that miss a minimum dimension or the viewport-area threshold', async () => {
    const { session } = setUp({ evaluate: canvasEvaluation([
      { width: 199, height: 1600 }, { width: 2000, height: 149 }, { width: 700, height: 399 },
    ]) });
    const tree = await api.readPageTree(session);
    expect(tree).not.toHaveProperty('hasLargeCanvas');
    expect(tree.hint).toMatch(/^No text or controls/);
  });

  it('fails the whole read when Chrome drops the debugger during the canvas probe', async () => {
    const { session } = setUp({ nodes: { main: [root('Title')] }, evaluate: () => { throw new Error('Debugger is not attached to the tab with id: 7.'); } });
    await expect(api.readPageTree(session)).rejects.toThrow('Debugger is not attached');
  });

  it.each([undefined, {}])('tolerates an empty Runtime.evaluate response (%j)', async response => {
    const { session } = setUp({ nodes: { main: [root()] }, evaluate: () => response });
    expect(await api.readPageTree(session)).toMatchObject({ title: '', text: '' });
    expect(await api.readPageTree(session)).not.toHaveProperty('hasLargeCanvas');
  });

  it('tolerates Runtime.evaluate errors', async () => {
    const { session } = setUp({ nodes: { main: [root()] }, evaluate: () => { throw new Error('Evaluation failed'); } });
    const tree = await api.readPageTree(session);
    expect(tree).toMatchObject({ title: '', text: '', hint: expect.stringContaining('No text or controls') });
    expect(tree).not.toHaveProperty('hasLargeCanvas');
  });

  it('keeps the empty-tree and frame-error details when a canvas is detected', async () => {
    const { session, sendCommand } = setUp({ evaluate: canvasEvaluation([{ width: 800, height: 400 }]) });
    expect(await api.readPageTree(session)).toMatchObject({ hint: expect.stringMatching(/^No text or controls.*<canvas>/) });
    sendCommand.mockImplementationOnce(async () => ({ frameTree: { frame: MAIN } })).mockRejectedValueOnce('AX unavailable');
    expect(await api.readPageTree(session)).toMatchObject({
      hasLargeCanvas: true, hint: expect.stringMatching(/^Some frames.*<canvas>/),
      frameStats: [{ url: MAIN.url, nodes: 0, lines: 0, error: 'AX unavailable' }],
    });
  });

  it('reports an unreadable child target in debug stats even without a canvas', async () => {
    const { session, checkTarget } = setUp({ children: true });
    checkTarget.mockImplementationOnce(() => { throw new Error('FRAME_GONE'); });
    expect(await api.readPageTree(session, 15_000, true)).toMatchObject({
      frames: 3, hint: 'Some frames could not be read; see frameStats.',
      frameStats: expect.arrayContaining([{ url: CROSS.url, nodes: 0, lines: 0, error: 'FRAME_GONE' }]),
    });
  });

  it.each([true, false])('counts known frames with the main budget full (cross in root: %s)', async crossInRoot => {
    const main = [root('Title'), ...Array.from({ length: 5_001 }, (_, i) => button(i + 1))];
    const { session, sendCommand, axCalls, checkTarget } = setUp({ children: true, crossInRoot, nodes: { main } });
    const tree = await api.readPageTree(session);
    expect(tree).toMatchObject({ title: 'Title', frames: 3, truncated: true });
    expect(tree.text).toContain('... (truncated:');
    expect(axCalls()).toEqual([['', 'main']]);
    expect(checkTarget).not.toHaveBeenCalled();
    expect(sendCommand).toHaveBeenCalledTimes(2);
  });

  it('reads all frames for debug stats even after the text reaches the budget', async () => {
    const { session, axCalls } = setUp({ children: true, crossInRoot: true, nodes: {
      main: [root('Title'), button(1)], same: [button(2)], cross: [button(3)], 'cross-nested': [button(4)],
    } });
    const tree = await api.readPageTree(session, 1, true);
    expect(tree).toMatchObject({ truncated: true, frames: 4, frameStats: [
      { url: MAIN.url, nodes: 2, lines: 0 }, { url: SAME.url, nodes: 1, lines: 0 },
      { url: CROSS.url, nodes: 1, lines: 0 }, { url: CROSS_NESTED.url, nodes: 1, lines: 0 },
    ] });
    expect(axCalls()).toEqual([['', 'main'], ['', 'same'], ['cross', 'cross'], ['cross', 'cross-nested']]);
  });

  it('requests the remaining frames in parallel and renders them in document order', async () => {
    const { session, sendCommand, axCalls } = setUp({ children: true, nodes: { cross: [button(3)] } });
    const dispatch = sendCommand.getMockImplementation()!;
    let resolveSame!: (value: { nodes: unknown[] }) => void;
    const same = new Promise<{ nodes: unknown[] }>(resolve => { resolveSame = resolve; });
    sendCommand.mockImplementation(async (target, method, params) => {
      return params?.frameId === SAME.id ? same : dispatch(target, method, params);
    });
    const pending = api.readPageTree(session);
    try {
      await vi.waitFor(() => expect(axCalls()).toContainEqual(['cross', CROSS.id]));
    } finally {
      resolveSame({ nodes: [button(2)] });
    }
    const tree = await pending;
    expect(tree.text).toContain(`--- frame ${SAME.url}\n[e1] button "Button 2"\n--- frame ${CROSS.url}\n[e2] button "Button 3"`);
  });

  it('counts only emitted controls and preserves the rendering of labels, images, and control state', async () => {
    const properties = ['checked', 'selected', 'expanded', 'disabled', 'required', 'focused']
      .map(name => ({ name, value: { value: name === 'checked' ? 'true' : true } }));
    const { session } = setUp({ evaluate: canvasEvaluation([{ width: 800, height: 400 }]), nodes: { main: [
      root('Title', 'label', 'image', 'img', 'combo', 'dup', 'b2', 'missing', 'ignored', 'no-ref', 'unnamed-image', 'unnamed-text'),
      ax('label', 'LabelText', 'Label', { childIds: ['label-text'] }), ax('label-text', 'StaticText', 'Hidden label'),
      ax('image', 'image', 'Photo'), ax('img', 'img', 'Icon'), ax('unnamed-image', 'image'), ax('unnamed-text', 'StaticText'),
      ax('combo', 'combobox', 'Choices', { backendDOMNodeId: 1, childIds: ['option1', 'option2', 'option3'] }),
      ...[1, 2, 3].map(id => ax(`option${id}`, 'option', 'Hidden option', { backendDOMNodeId: id + 10 })),
      ax('dup', 'combobox', 'Duplicate', { backendDOMNodeId: 1 }), ax('b2', 'checkbox', 'States', { backendDOMNodeId: 2, properties }),
      ax('ignored', 'button', 'Ignored', { backendDOMNodeId: 3, ignored: true, childIds: ['b4'] }), button(4), ax('no-ref', 'button', 'No ref'),
    ] } });
    const tree = await api.readPageTree(session);
    expect(tree.hasLargeCanvas).toBe(true);
    expect(tree.text.split('\n')).toEqual([
      'img "Photo"', 'img "Icon"', '[e1] combobox "Choices"',
      '[e2] checkbox "States" checked selected expanded disabled required focused', '[e3] button "Button 4"',
    ]);
  });

  it('limits concurrent AX reads across root and child targets to four', async () => {
    vi.useFakeTimers();
    const { session, frameTrees, sendCommand } = setUp({ children: true });
    for (let i = 0; i < 10; i++) frameTrees['']!.childFrames!.push({ frame: { ...SAME, id: `extra${i}` } });
    const original = sendCommand.getMockImplementation()!;
    let active = 0;
    let peak = 0;
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method !== 'Accessibility.getFullAXTree') return original(target, method, params);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active--;
      return original(target, method, params);
    });
    try {
      const read = api.readPageTree(session, { debug: true });
      await vi.runAllTimersAsync();
      expect((await read).frameStats).toHaveLength(14);
      expect(peak).toBe(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses parent IDs for roots and visits children without reading ignored roles or properties', async () => {
    const ignored = ax('ignored', 'StaticText', 'Not rendered', {
      parentId: 'root', ignored: true, childIds: ['b1'], backendDOMNodeId: 3,
    });
    const role = vi.fn(() => ({ value: 'StaticText' }));
    const properties = vi.fn(() => [{ name: 'editable', value: { value: true } }]);
    Object.defineProperties(ignored, { role: { get: role }, properties: { get: properties } });
    const { session } = setUp({ nodes: { main: [
      { ...button(1), parentId: 'ignored', role: { value: 'button\u200b\n' } },
      ax('unlisted', 'StaticText', 'Not a root', { parentId: 'root' }),
      root('Title', 'ignored', 'b2'), ignored,
      ax('b2', 'checkbox', 'States', { parentId: 'root', backendDOMNodeId: 2, properties: [
        { name: 'focused', value: { value: true } }, { name: 'selected' },
        { name: 'checked', value: { value: 'true' } }, { name: 'selected', value: { value: true } },
      ] }),
    ] } });
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({
      title: 'Title', text: '[e1] button "Button 1"\n[e2] checkbox "States" checked focused', diff: false,
    });
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({ diff: true, unchanged: true });
    expect(role).not.toHaveBeenCalled();
    expect(properties).not.toHaveBeenCalled();
  });
});

describe('readPageTree views', () => {
  it.each([
    ['StaticText', 'Contact nobody@example.test', 'nobody@example.test', 'Contact [REDACTED]'],
    ['heading', 'api_key=heading-canary', 'heading-canary', 'api_key=[REDACTED]'],
    ['button', 'Authorization=control-canary', 'control-canary', 'Authorization=[REDACTED]'],
    ['img', 'Account ES12 1234 5678 9012 3456 7890', 'ES12 1234 5678 9012 3456 7890', 'Account [REDACTED]'],
  ])('redacts %s before filtering or finding it by name', async (role, name, secret, safe) => {
    const { session } = setUp({ nodes: { main: [root('token=title-canary'),
      ax('sensitive', role, name, { backendDOMNodeId: 1 }),
    ] } });
    const full = await api.readPageTree(session);
    expect(full.title).toBe('token=[REDACTED]');
    expect(full.text).toContain(safe);
    expect(full.text).not.toContain(secret);
    expect((await api.readPageTree(session, { filter: secret })).text).toBe('');
    expect((await api.readPageTree(session, { filter: safe })).text).toContain(safe);
    await expect(api.findElement(session, { role, name: secret })).rejects.toThrow(/^FIND_NO_MATCH$/);
    await expect(api.findElement(session, { role, name, exact: true })).rejects.toThrow(/^FIND_NO_MATCH$/);
    await expect(api.findElement(session, { role, name: safe, exact: true })).resolves.toMatch(/^e\d+$/);
  });

  it('redacts the title returned by the document fallback', async () => {
    const { session } = setUp({ nodes: { main: [root()] }, evaluate: expression =>
      expression === 'document.title' ? { result: { value: 'Contact nobody@example.test' } } : undefined,
    });
    expect((await api.readPageTree(session)).title).toBe('Contact [REDACTED]');
  });

  it('keeps focusable contenteditable nodes interactive without promoting their text runs', async () => {
    const editable = [{ name: 'focusable', value: { value: true } }, { name: 'editable', value: { value: 'richtext' } }];
    const { session } = setUp({ nodes: { main: [
      ax('editor', 'generic', 'Editor', { backendDOMNodeId: 1, properties: editable, childIds: ['inner'] }),
      ax('inner', 'StaticText', 'Inner text', { backendDOMNodeId: 2, properties: editable }),
    ] } });
    expect((await api.readPageTree(session, { interactiveOnly: true })).text).toBe('[e1] textbox "Editor"');
  });

  it('keeps controls and headings in interactive mode and only labels nonempty frames', async () => {
    const { session } = setUp({ children: true, nodes: {
      main: [root('Title'), ax('text', 'StaticText', 'Hidden text'), ax('image', 'img', 'Hidden image'), button(1)],
      same: [ax('text', 'StaticText', 'Hidden frame text')],
      cross: [ax('heading', 'heading', 'Orders')],
    } });
    expect((await api.readPageTree(session, { interactiveOnly: true })).text)
      .toBe(`[e1] button "Button 1"\n--- frame ${CROSS.url}\n## Orders`);
  });

  it('matches emitted lines by case and accent and registers only matching controls', async () => {
    const { session } = setUp({ children: true, nodes: {
      main: [button(1, 'Skipped'), ax('text', 'StaticText', 'REVISIÓN pendiente'), button(2, 'Revisión')],
      same: [button(3, 'Skipped frame')],
      cross: [ax('heading', 'heading', 'Revisión completa')],
    } });
    expect((await api.readPageTree(session, { filter: '  revision ' })).text)
      .toBe(`REVISIÓN pendiente\n[e1] button "Revisión"\n--- frame ${CROSS.url}\n## Revisión completa`);
    expect(api.listTabRefs(7)).toEqual([{ ref: 'e1', frameKey: '', frameId: MAIN.id, backendNodeId: 2 }]);
    expect(api.listTabRefs(8)).toEqual([]);
    expect(() => api.lookupRef(7, 'e2')).toThrow('REF_UNKNOWN');
    expect((await api.readPageTree(session, { interactiveOnly: true, filter: 'revision' })).text)
      .toBe(`[e1] button "Revisión"\n--- frame ${CROSS.url}\n## Revisión completa`);
    expect((await api.readPageTree(session, { filter: '  ' })).text)
      .toContain('[e2] button "Skipped"');
  });

  it('does not use redacted values to match a control', async () => {
    const { session } = setUp({ nodes: { main: [
      ax('input', 'textbox', 'Password', { backendDOMNodeId: 1, value: { value: 'sample-search-value' } }),
    ] } });
    expect((await api.readPageTree(session, { filter: 'sample-search-value' })).text).toBe('');
    expect(api.listTabRefs(7)).toEqual([]);
    expect((await api.readPageTree(session, { filter: 'redacted' })).text)
      .toBe('[e1] textbox "Password" = "[REDACTED]"');
  });

  it.each([
    [MAIN, '', ''],
    [SAME, '', `--- frame ${SAME.url}\n`],
    [CROSS_NESTED, CROSS.id, `--- frame ${CROSS_NESTED.url}\n`],
  ] as const)('reads just a scoped subtree in frame %j', async (frame, frameKey, header) => {
    const { session, axCalls, sendCommand } = setUp({ children: true, nodes: {
      [frame.id]: [
        root('Title', 'text', 'b1', 'b2'), ax('text', 'StaticText', 'Outside'),
        { ...button(1, 'Scoped'), childIds: ['b3'] }, button(2, 'Sibling'), button(3, 'Descendant'),
      ],
    } });
    const scope = await api.findElement(session, { name: 'Scoped' });
    sendCommand.mockClear();
    expect(await api.readPageTree(session, { scope })).toMatchObject({
      frames: 1, title: 'Title', url: frame.url, text: `${header}[e1] button "Scoped"\n[e2] button "Descendant"`,
    });
    expect(axCalls()).toEqual([[frameKey, frame.id]]);
    expect(sendCommand.mock.calls.map(([target, method]) => [target.sessionId ?? '', method])).toEqual([
      [frameKey, 'Page.getFrameTree'], [frameKey, 'Accessibility.getFullAXTree'],
    ]);
  });

  it('rejects unknown scopes and scopes that are stale in their original frame', async () => {
    const { session, nodes, axCalls, sendCommand } = setUp({ children: true, nodes: { cross: [button(1, 'Scoped')] } });
    await expect(api.readPageTree(session, { scope: 'e404' })).rejects.toThrow('REF_UNKNOWN');
    expect(sendCommand).not.toHaveBeenCalled();
    const scope = await api.findElement(session, { name: 'Scoped' });
    nodes.cross = [];
    nodes.same = [button(1, 'Same number in a different frame')];
    sendCommand.mockClear();
    await expect(api.readPageTree(session, { scope })).rejects.toThrow('REF_STALE');
    expect(axCalls()).toEqual([[CROSS.id, CROSS.id]]);
  });

  it('rejects a scope from a previous iframe loader even when the backend node ID is reused', async () => {
    const { session, frameTrees, axCalls } = setUp({ children: true, nodes: { same: [button(1, 'Open')] } });
    const same = frameTrees['']!.childFrames![0]!;
    same.frame = { ...SAME, loaderId: 'old-document' };
    const ref = await api.findElement(session, { role: 'button', name: 'Open' });
    expect(api.lookupRef(session.tabId, ref)).toMatchObject({ loaderId: 'old-document' });
    expect((await api.readPageTree(session, { scope: ref })).text).toContain(`[${ref}] button "Open"`);

    same.frame.loaderId = 'new-document';
    const reads = axCalls().length;
    await expect(api.readPageTree(session, { scope: ref })).rejects.toThrow(/^REF_STALE$/);
    expect(axCalls()).toHaveLength(reads);
    const current = await api.findElement(session, { role: 'button', name: 'Open' });
    expect(current).not.toBe(ref);
    expect((await api.readPageTree(session, { scope: current })).text).toContain(`[${current}] button "Open"`);
  });
});

describe('readPageTree diff', () => {
  it.each([{ maxChars: 2000 }, { debug: true }])('preserves the original diff baseline across a %j read', async options => {
    const { session } = setUp({ nodes: { main: [root('Title'), button(1)] } });
    const original = { maxChars: 1000, debug: false, diff: true };
    expect((await api.readPageTree(session, original)).diff).toBe(false);
    expect((await api.readPageTree(session, { ...original, ...options })).diff).toBe(false);
    expect(await api.readPageTree(session, original)).toMatchObject({ diff: true, unchanged: true });
  });

  it('isolates full, filtered, interactive and scoped baselines, including after navigation', async () => {
    const main = [
      ax('text', 'StaticText', 'Before'), button(1, 'Save'), button(2, 'Cancel'),
    ];
    const { session, onCommitted } = setUp({ nodes: { main } });
    await api.readPageTree(session);
    for (const options of [{ interactiveOnly: true }, { filter: 'save' }, { filter: 'cancel' }, { scope: 'e1' }, { scope: 'e2' }]) {
      expect(await api.readPageTree(session, { ...options, diff: true })).toMatchObject({ diff: false });
      expect(await api.readPageTree(session, { ...options, diff: true })).toMatchObject({ diff: true, unchanged: true });
    }
    main[0] = ax('text', 'StaticText', 'After');
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({ diff: true, text: '- Before\n+ After' });
    onCommitted.mock.calls[0]![0]({ tabId: 7, frameId: 0 });
    expect(await api.readPageTree(session, { filter: 'save', diff: true })).toMatchObject({ diff: false });
    expect(await api.readPageTree(session, { interactiveOnly: true, diff: true })).toMatchObject({ diff: false });
  });
  it('returns a full tree on the first read and reports identical lines on the next read', async () => {
    const { session } = setUp({ nodes: { main: [root('Title'), button(1), button(2), button(3)] } });
    const first = await api.readPageTree(session, 15_000, false, true);
    expect(first).toMatchObject({ diff: false, text: '[e1] button "Button 1"\n[e2] button "Button 2"\n[e3] button "Button 3"' });

    expect(await api.readPageTree(session, 15_000, false, true)).toEqual({
      ...first, diff: true, text: '(no changes since last read)', unchanged: true, unchangedLines: 3,
      savedChars: first.text.length - '(no changes since last read)'.length,
    });
  });

  it('compares against full reads, keeps frame context and shows newly assigned refs', async () => {
    const main = [root('Title'), ...Array.from({ length: 5 }, (_, i) => button(i + 1))];
    const { session, nodes } = setUp({ children: true, nodes: {
      main, same: [button(6, 'Antes'), button(7, 'Igual'), button(8, 'Final')],
      cross: [button(10, 'Otro marco')],
    } });
    await api.readPageTree(session, { debug: true });
    nodes.same = [button(9, 'Después'), button(7, 'Igual'), button(11, 'Nuevo'), button(8, 'Final')];
    const changed = await api.readPageTree(session, 15_000, true, true);
    expect(changed).toMatchObject({
      url: MAIN.url, title: 'Title', frames: 4, truncated: false, diff: true, unchanged: false, unchangedLines: 10,
      text: `--- frame ${SAME.url}\n- [e6] button "Antes"\n+ [e10] button "Después"\n+ [e11] button "Nuevo"`,
      frameStats: expect.arrayContaining([expect.objectContaining({ url: SAME.url, lines: 4 })]),
    });
    expect(api.lookupRef(session.tabId, 'e10')).toEqual({ frameKey: '', frameId: 'same', backendNodeId: 9 });
    expect(api.lookupRef(session.tabId, 'e11')).toEqual({ frameKey: '', frameId: 'same', backendNodeId: 11 });
    const full = await api.readPageTree(session);
    expect(changed.savedChars).toBe(full.text.length - changed.text.length);
  });

  it('returns a full tree when maxChars changes even if both reads are complete', async () => {
    const { session } = setUp({ nodes: { main: [button(1)] } });
    const first = await api.readPageTree(session, 100);
    expect(await api.readPageTree(session, 200, false, true)).toEqual({ ...first, diff: false });
    expect(await api.readPageTree(session, 200, false, true)).toMatchObject({ diff: true, unchanged: true });
  });

  it('returns full trees when either read was truncated at the same maxChars', async () => {
    const { session, nodes } = setUp({ nodes: { main: [button(1, 'Open')] } });
    await api.readPageTree(session, 23);
    nodes.main = [button(1, 'Open'), button(2)];
    expect(await api.readPageTree(session, 23, false, true)).toMatchObject({
      diff: false, truncated: true,
      text: '[e1] button "Open"\n... (truncated: raise maxChars or use read on a ref)',
    });
    nodes.main = [button(1, 'Open')];
    expect(await api.readPageTree(session, 23, false, true)).toMatchObject({
      diff: false, truncated: false, text: '[e1] button "Open"',
    });
  });

  it('returns full trees when a frame fails and when it recovers', async () => {
    const { session, sendCommand } = setUp({ children: true, nodes: { main: [button(1)], same: [button(2)] } });
    const dispatch = sendCommand.getMockImplementation()!;
    let unavailable = false;
    sendCommand.mockImplementation(async (target, method, params) => {
      if (unavailable && method === 'Accessibility.getFullAXTree' && params?.frameId === SAME.id) throw new Error('FRAME_GONE');
      return dispatch(target, method, params);
    });
    const full = await api.readPageTree(session);
    unavailable = true;
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({
      diff: false, truncated: false, text: '[e1] button "Button 1"',
    });
    unavailable = false;
    expect(await api.readPageTree(session, 15_000, false, true)).toEqual({ ...full, diff: false });
  });

  it('only emits already redacted lines when an editable field changes', async () => {
    const field = (name: string, value: string) => ax('field', 'textbox', name, { backendDOMNodeId: 1, value: { value } });
    const { session, nodes } = setUp({ nodes: { main: [field('Password', 'sample-before')] } });
    await api.readPageTree(session);
    nodes.main = [field('New password', 'sample-after')];
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({
      diff: true, text: '- [e1] textbox "Password" = "[REDACTED]"\n+ [e1] textbox "New password" = "[REDACTED]"',
    });
  });

  it('groups a diff by its redacted URL and resets when the visible address changes', async () => {
    const { session, frameTrees } = setUp({ nodes: { main: [button(1)] } });
    frameTrees[''] = { frame: { ...MAIN, url: MAIN.url + '?code=sample' } };
    await api.readPageTree(session);
    frameTrees[''] = { frame: { ...MAIN, url: MAIN.url + '?code=other' } };
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({
      url: MAIN.url + '?code=REDACTED', diff: true, unchanged: true, savedChars: 0,
    });
    frameTrees[''] = { frame: { ...MAIN, url: MAIN.url + 'new' } };
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({ url: MAIN.url + 'new', diff: false });
  });

  it('clears the baseline when the main frame commits or the tab is closed', async () => {
    const { session, onRemoved, onCommitted } = setUp({ nodes: { main: [button(1)] } });
    await api.readPageTree(session);
    const committed = onCommitted.mock.calls[0]![0];
    committed({ tabId: 7, frameId: 2 });
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({ diff: true, unchanged: true });
    committed({ tabId: 7, frameId: 0 });
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({ diff: false, text: '[e2] button "Button 1"' });
    onRemoved.mock.calls[0]![0](7);
    expect(await api.readPageTree(session, 15_000, false, true)).toMatchObject({ diff: false });
  });

  it('evicts the least recently read baseline beyond 32 tabs', async () => {
    const { session } = setUp();
    const read = (tabId: number) => api.readPageTree({ ...session, tabId }, 15_000, false, true);
    for (let tabId = 1; tabId <= 32; tabId++) await read(tabId);
    expect(await read(1)).toMatchObject({ diff: true, unchanged: true });
    await read(33);
    expect(await read(1)).toMatchObject({ diff: true, unchanged: true });
    expect(await read(2)).toMatchObject({ diff: false });
  });

  it('collapses large landmarks, tables, link runs, and repeated cards when unfiltered, while preserving filter/scope and form inputs', async () => {
    const linkNode = (id: string, bid: number, label: string) => ax(id, 'link', label, { backendDOMNodeId: bid });
    const textNode = (id: string, value: string) => ax(id, 'StaticText', value);
    const navLinks = Array.from({ length: 8 }, (_, i) => linkNode(`nl${i}`, 100 + i, `Nav ${i + 1}`));
    const navWithInput = [linkNode('ni1', 120, 'Home'), ax('search', 'searchbox', 'Search site', { backendDOMNodeId: 121 }),
      ...Array.from({ length: 6 }, (_, i) => linkNode(`nlx${i}`, 130 + i, `Extra ${i + 1}`))];
    const tableRows = Array.from({ length: 7 }, (_, i) => {
      const cells = [textNode(`tc${i}a`, `R${i}A`), textNode(`tc${i}b`, `R${i}B`)];
      return ax(`tr${i}`, 'row', undefined, { childIds: cells.map(c => c.nodeId) });
    });
    const tableCells = Array.from({ length: 7 }, (_, i) => [textNode(`tc${i}a`, `R${i}A`), textNode(`tc${i}b`, `R${i}B`)]).flat();
    const linkRun = Array.from({ length: 10 }, (_, i) => linkNode(`lr${i}`, 200 + i, `ItemLink ${i + 1}`));
    const cards = Array.from({ length: 9 }, (_, i) => [
      ax(`card${i}`, 'generic', undefined, { childIds: [`ch${i}`, `cp${i}`, `b${300 + i}`] }),
      ax(`ch${i}`, 'heading', `Card ${i + 1}`),
      ax(`cp${i}`, 'StaticText', `Body ${i + 1}`),
      button(300 + i, `Choose ${i + 1}`),
    ]).flat();

    const { session } = setUp({ nodes: { main: [
      root('Title', 'nav1', 'nav2', 'tbl', 'linksWrap', 'cardsWrap'),
      ax('nav1', 'navigation', undefined, { childIds: navLinks.map(n => n.nodeId) }),
      ...navLinks,
      ax('nav2', 'navigation', undefined, { childIds: navWithInput.map(n => n.nodeId) }),
      ...navWithInput,
      ax('tbl', 'table', undefined, { childIds: tableRows.map(r => r.nodeId) }),
      ...tableRows, ...tableCells,
      ax('linksWrap', 'generic', undefined, { childIds: linkRun.map(l => l.nodeId) }),
      ...linkRun,
      ax('cardsWrap', 'generic', undefined, { childIds: Array.from({ length: 9 }, (_, i) => `card${i}`) }),
      ...cards,
    ] } });

    const tree = await api.readPageTree(session);
    expect(tree.text).toContain('(+7 more in navigation)');
    expect(tree.text).not.toContain('Nav 2');
    expect(tree.text).toContain('searchbox "Search site"');
    expect(tree.text).toContain('Extra 6');
    expect(tree.text).toContain('(+5 more rows)');
    expect(tree.text).toContain('R0A | R0B');
    expect(tree.text).toContain('R1A | R1B');
    expect(tree.text).not.toContain('R2A');
    expect(tree.text).toContain('(+9 more links)');
    expect(tree.text).not.toContain('ItemLink 2');
    expect(tree.text).toContain('(+8 similar items)');
    expect(tree.text).not.toContain('Card 2');

    const filtered = await api.readPageTree(session, { filter: 'Card 8' });
    expect(filtered.text).toContain('## Card 8');
    expect(filtered.text).not.toContain('similar items');

    const filteredRow = await api.readPageTree(session, { filter: 'R5A' });
    expect(filteredRow.text).toBe('R5A | R5B');
  });

  it('keeps interactive table rows uncollapsed on cell lines', async () => {
    const { session } = setUp({ nodes: { main: [
      root('Title', 'tbl'),
      ax('tbl', 'table', undefined, { childIds: ['r1', 'r2'] }),
      ax('r1', 'row', undefined, { childIds: ['c1', 'c2'] }),
      ax('c1', 'cell', undefined, { childIds: ['t1'] }),
      ax('t1', 'StaticText', 'Row A'),
      ax('c2', 'cell', undefined, { childIds: ['b1'] }),
      button(1, 'Edit A'),
      ax('r2', 'row', undefined, { childIds: ['c3', 'c4'] }),
      ax('c3', 'cell', undefined, { childIds: ['t2'] }),
      ax('t2', 'StaticText', 'Row B'),
      ax('c4', 'cell', undefined, { childIds: ['t3'] }),
      ax('t3', 'StaticText', 'OK'),
    ] } });
    const tree = await api.readPageTree(session);
    expect(tree.text).toBe('Row A\n[e1] button "Edit A"\nRow B | OK');
  });

  it('groups unified diff hunks, suppresses in-place control churn, and preserves name/ref changes', async () => {
    const { session, nodes } = setUp({ nodes: { main: [
      root('Title', 'f1', 'o1', 'o2', 'o3', 'o4', 'tail'),
      ax('f1', 'textbox', 'Name', { backendDOMNodeId: 1, value: { value: '' } }),
      ax('o1', 'StaticText', 'Removed 1'),
      ax('o2', 'StaticText', 'Removed 2'),
      ax('o3', 'StaticText', 'Removed 3'),
      ax('o4', 'StaticText', 'Removed 4'),
      ax('tail', 'StaticText', 'Anchor'),
    ] } });
    await api.readPageTree(session);
    nodes.main = [
      root('Title', 'f1', 'n1', 'n2', 'tail'),
      ax('f1', 'textbox', 'Name', { backendDOMNodeId: 1, value: { value: 'Ada' } }),
      ax('n1', 'StaticText', 'Added 1'),
      ax('n2', 'StaticText', 'Added 2'),
      ax('tail', 'StaticText', 'Anchor'),
    ];
    const diff = await api.readPageTree(session, { diff: true });
    expect(diff.text).toBe('- ... (4 lines removed)\n+ [e1] textbox "Name" = "Ada"\n+ Added 1\n+ Added 2');
  });

  it('collapses runs of four or more removed lines in diff while preserving additions verbatim', async () => {
    const oldLines = Array.from({ length: 6 }, (_, i) => ax(`t${i}`, 'StaticText', `Old line ${i + 1}`));
    const { session, nodes } = setUp({ nodes: { main: [
      root('Title', ...oldLines.map(n => n.nodeId), 'keep'), ...oldLines, ax('keep', 'StaticText', 'Keep me'),
    ] } });
    await api.readPageTree(session);
    nodes.main = [root('Title', 'keep', 'fresh'), ax('keep', 'StaticText', 'Keep me'), ax('fresh', 'StaticText', 'Fresh line')];
    const diff = await api.readPageTree(session, { diff: true });
    expect(diff).toMatchObject({ diff: true, text: '- ... (6 lines removed)\n+ Fresh line' });
  });
});

describe('findElement', () => {
  it.each([{ role: 'button', name: 'enviar', exact: true, nth: 1 }, { name: 'envi' }])(
    'returns a winning main-frame match without querying any other frame (%j)', async query => {
      const { session, axCalls, sendCommand, checkTarget } = setUp({ children: true, nodes: {
        main: [ax('heading', 'heading', 'Enviar', { backendDOMNodeId: 10 }), button(1, 'Enviár'), button(2, 'Enviar')],
      } });
      const ref = await api.findElement(session, query);
      expect(api.lookupRef(session.tabId, ref)).toEqual({ frameKey: '', frameId: 'main', backendNodeId: query.nth === 1 ? 2 : 1 });
      expect(axCalls()).toEqual([['', 'main']]);
      expect(sendCommand).toHaveBeenCalledTimes(2);
      expect(checkTarget).not.toHaveBeenCalled();
    },
  );

  it('searches cross-site frames for a control before returning a heading in the main frame', async () => {
    const { session, axCalls } = setUp({ children: true, crossInRoot: true, nodes: {
      main: [root('Submit'), ax('h', 'heading', 'Submit', { backendDOMNodeId: 1 })], cross: [button(1, 'Submit')],
    } });
    const ref = await api.findElement(session, { name: 'submit' });
    expect(api.lookupRef(session.tabId, ref)).toEqual({ frameKey: 'cross', frameId: 'cross', backendNodeId: 1 });
    expect(axCalls()).toEqual([['', 'main'], ['', 'same'], ['cross', 'cross'], ['cross', 'cross-nested']]);
  });

  it('accepts a named non-control when no controls match and rejects a missing nth control', async () => {
    const { session } = setUp({ nodes: { main: [
      root('Title'), ax('h', 'heading', 'Info', { backendDOMNodeId: 1 }), button(2, 'Save'), button(2, 'Save'),
      ax('ignored', 'button', 'Save', { ignored: true, backendDOMNodeId: 3 }), ax('static', 'StaticText', 'Info', { backendDOMNodeId: 4 }),
    ] } });
    const ref = await api.findElement(session, { name: 'info' });
    expect(api.lookupRef(session.tabId, ref).backendNodeId).toBe(1);
    await expect(api.findElement(session, { name: 'Save', nth: 1 })).rejects.toThrow('FIND_NO_MATCH');
    await expect(api.findElement(session, { name: 'Title' })).rejects.toThrow('FIND_NO_MATCH');
  });

  it('reuses main and child frame trees and AX reads with cache enabled, and reloads after invalidation', async () => {
    const { session, sendCommand, axCalls, nodes } = setUp({ children: true, nodes: { main: [button(1)], cross: [button(2)] } });
    const query = { name: 'Button 2', role: 'button' };
    const ref = await api.findElement(session, query, true);
    expect(await api.findElement(session, query, true)).toBe(ref);
    expect(axCalls()).toHaveLength(4);
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.getFrameTree')).toHaveLength(2);
    api.invalidateTreeCache(session);
    nodes.cross = [button(3, 'Button 2')];
    const fresh = await api.findElement(session, query, true);
    expect(api.lookupRef(session.tabId, fresh).backendNodeId).toBe(3);
    expect(axCalls()).toHaveLength(8);
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.getFrameTree')).toHaveLength(4);
  });

  it('reloads a cache after a URL change or a new document at the same URL', async () => {
    const { session, frameTrees, getTab, axCalls, nodes } = setUp({ nodes: { main: [button(1, 'Open')] } });
    const query = { name: 'Open' };
    await api.findElement(session, query, true);
    const url = `${MAIN.url}next`;
    getTab.mockResolvedValue({ url: `${url}#details` });
    frameTrees[''] = { frame: { id: MAIN.id, url, urlFragment: '#details' } };
    nodes.main = [button(2, 'Open')];
    const ref = await api.findElement(session, query, true);
    expect(api.lookupRef(session.tabId, ref).backendNodeId).toBe(2);
    expect(await api.findElement(session, query, true)).toBe(ref);
    session.navSeq = 1;
    expect(await api.findElement(session, query, true)).toBe(ref);
    expect(axCalls()).toHaveLength(3);
  });

  it('does not reuse cached results by default', async () => {
    const { session, nodes, axCalls } = setUp({ nodes: { main: [button(1, 'Open')] } });
    const query = { name: 'Open' };
    await api.findElement(session, query, true);
    nodes.main = [button(2, 'Open')];
    expect(api.lookupRef(session.tabId, await api.findElement(session, query)).backendNodeId).toBe(2);
    expect(axCalls()).toHaveLength(2);
  });

  it('retries failed frame and AX requests on later cached lookups', async () => {
    const { session, sendCommand, axCalls } = setUp({ nodes: { main: [button(1)] } });
    const query = { name: 'Button 1' };
    sendCommand.mockRejectedValueOnce(new Error('FRAME_GONE'));
    await expect(api.findElement(session, query, true)).rejects.toThrow('FRAME_GONE');
    sendCommand.mockResolvedValueOnce({ frameTree: { frame: MAIN } }).mockRejectedValueOnce(new Error('AX unavailable'));
    await expect(api.findElement(session, query, true)).rejects.toThrow('FIND_NO_MATCH');
    expect(await api.findElement(session, query, true)).toBe('e1');
    expect(axCalls()).toHaveLength(2);
  });
});

describe('page text and refs', () => {
  it.each([' [e9] button', '--- frame example', ' # Fake heading', '"fake quote"', '(fake note)', '\u2066\u0000[e3]'])(
    'quotes a line that imitates tree syntax (%j)', value => {
      expect(api.pageLine(value)).toBe(JSON.stringify(value.replace(/[\u2066\u0000]/g, '')));
    },
  );

  it('cleans control, bidi and invisible characters in AX text before checking syntax or field labels', async () => {
    const { session } = setUp({ nodes: { main: [
      root('Title'), ax('text', 'StaticText', '\u2066\u200b\u0001[e8]\u202e   fake\u007f\ufeff'),
      ax('normal', 'StaticText', ' A\u009f\u200f B\u202c\u2069 '),
      ax('input', 'textbox', 'I\u200cB\u202dAN', { backendDOMNodeId: 1, value: { value: 'sample' } }),
    ] } });
    expect((await api.readPageTree(session)).text).toBe('"[e8] fake"\nA B\n[e1] textbox "IBAN" = "[REDACTED]"');
    expect(api.pageLine('a\u200db')).toBe('ab');
  });

  it.each(['IBAN', 'DNI', 'NIE', 'NIF', 'SSN', 'Card number', 'Tarjeta', 'Cuenta', 'Passport', 'Pasaporte', 'Routing', 'SWIFT', 'BIC', 'billingIban', 'userDNI', 'creditCard', 'API key', 'Authorization'])(
    'redacts a value based on the control name %s', async name => {
      const { session } = setUp({ nodes: { main: [root('Title'),
        ax('input', 'textbox', name, { backendDOMNodeId: 1, value: { value: 'sample' } }),
      ] } });
      expect((await api.readPageTree(session)).text).toBe(`[e1] textbox "${name}" = "[REDACTED]"`);
    },
  );

  it.each(['Field cVcaAa00aaAaA', 'Discard', 'Arabic'])('keeps non-secret control name %s unredacted', async name => {
    const { session } = setUp({ nodes: { main: [root('Title'),
      ax('input', 'textbox', name, { backendDOMNodeId: 1, value: { value: 'normal' } }),
    ] } });
    expect((await api.readPageTree(session)).text).toBe(`[e1] textbox "${name}" = "normal"`);
  });

  it.each([
    ['•*●', true], ['eyJabcdefgh.ABCDEFGH1.example', true], ['ES12 1234-5678 9012 3456 7890', true],
    ['12345678-Z', true], ['x 1234567-l', true], ['41111-111111-11111', true], ['1234 5678-9012 3456', true],
    ['4111111111111112', false], ['+34 612 345 678', false], ['Ana García', false], [42, false],
  ])('redacts only sensitive value patterns (%j)', async (value, redacted) => {
    const { session } = setUp({ nodes: { main: [root('Title'),
      ax('input', 'textbox', 'Value', { backendDOMNodeId: 1, value: { value } }),
    ] } });
    expect((await api.readPageTree(session)).text)
      .toBe(`[e1] textbox "Value" = ${JSON.stringify(redacted ? '[REDACTED]' : String(value))}`);
  });

  it('keeps the first 5000 refs and invalidates navigation and removed-tab refs', async () => {
    const { session, onRemoved, onCommitted } = setUp({ nodes: {
      main: [root('Title'), ...Array.from({ length: 5_001 }, (_, i) => button(i + 1))],
    } });
    const tree = await api.readPageTree(session, 300_000);
    expect(tree.truncated).toBe(true);
    expect(api.lookupRef(7, 'e1').backendNodeId).toBe(1);
    expect(() => api.lookupRef(7, 'e5001')).toThrow('REF_UNKNOWN');
    const committed = onCommitted.mock.calls[0]![0];
    committed({ tabId: 7, frameId: 4 });
    expect(api.lookupRef(7, 'e2').backendNodeId).toBe(2);
    committed({ tabId: 7, frameId: 0 });
    expect(() => api.lookupRef(7, 'e2')).toThrow('REF_UNKNOWN');
    const fresh = await api.findElement(session, { name: 'Button 2', exact: true });
    expect(fresh).toBe('e5001');
    onRemoved.mock.calls[0]![0](7);
    expect(() => api.lookupRef(7, fresh)).toThrow('REF_UNKNOWN');
  });

  it('renders all existing refs when the tab already holds 5000 refs', async () => {
    const main = [root('Title'), ...Array.from({ length: 5_000 }, (_, i) => button(i + 1))];
    const { session } = setUp({ nodes: { main } });
    await api.readPageTree(session, 300_000);
    expect(api.lookupRef(7, 'e5000').backendNodeId).toBe(5_000);
    api.invalidateTreeCache(session);
    const tree = await api.readPageTree(session, 300_000);
    expect(tree.truncated).toBeFalsy();
    expect(tree.text).toContain('[e5000] button "Button 5000"');
  });

  it('reserves refs in session storage before use and carries the counter past a restart', async () => {
    const { session, onCommitted } = setUp({ nodes: { main: [button(1)] } });
    let data: Record<string, unknown> = {};
    const storage = {
      get: vi.fn(async () => structuredClone(data)),
      set: vi.fn(async (value: Record<string, unknown>) => { data = structuredClone(value); }),
    };
    Object.assign(chrome, { storage: { session: storage } });
    expect((await api.readPageTree(session)).text).toContain('[e1]');
    expect(storage.set).toHaveBeenCalled();
    onCommitted.mock.calls[0]![0]({ tabId: 7, frameId: 0 });
    await vi.waitFor(() => expect(data).toMatchObject({ browsenRefCounters: { 7: { navigation: 1 } } }));
    const saved = data.browsenRefCounters as Record<number, { next: number }>;
    vi.resetModules();
    const fresh = await import('../src/mv3/page-tree.js');
    expect((await fresh.readPageTree(session)).text).toContain(`[e${saved[7]!.next}]`);
    expect(() => fresh.lookupRef(7, 'e1')).toThrow('REF_UNKNOWN');
  });

  it('stops issuing AX requests after the batch that fills the tree or finds a control', async () => {
    const frames = Array.from({ length: 9 }, (_, i) => ({ frame: { ...SAME, id: `frame-${i}` } }));
    const { session, frameTrees, axCalls } = setUp({ nodes: { 'frame-0': [button(7)] } });
    frameTrees['']!.childFrames = frames;
    expect(await api.findElement(session, { name: 'Button 7' })).toBe('e1');
    expect(axCalls()).toHaveLength(5);
    expect((await api.readPageTree(session, 5)).truncated).toBe(true);
    expect(axCalls()).toHaveLength(10);
  });
});
