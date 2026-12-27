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
const SAME = { id: 'same', parentId: 'main', url: 'https://main.test/menu' };
const CROSS = { id: 'cross', url: 'https://cross.test/' };
const CROSS_NESTED = { id: 'cross-nested', parentId: 'cross', url: 'https://cross.test/nested' };

// How many elements the page has, asked before reading it whole.
const isSize = (params?: { expression?: unknown }) => String(params?.expression).startsWith("document.getElementsByTagName('*')");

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
  const checkTarget = vi.fn((fk: string): Target => ({ ...target, sessionId: children.get(fk)!.sessionId }));
  const session: TabSession = {
    tabId: 7, root: target, children, target: checkTarget,
    check: vi.fn(), left: () => Infinity, reqs: new Map(), netOn: false, loading: false,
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
  const evaluations = () => sendCommand.mock.calls.filter(([, method, params]) => method === 'Runtime.evaluate' && !isSize(params)).map(([, , params]) => params);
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

describe('normalizeName', () => {
  it.each([
    '', '  Confirmar   envío rápido Nº 12  ', "Löschen / Supprimer l'élément #9", '\t \u00a0 ÀÉÎÖÜ Ñ\r\n',
    ' Ångström Æsir ß Ø ÷ ', ' İSTANBUL Ÿ ', ' ΟΣ  ΚΟΣΜΟΣ ', 'e\u0301\u2003\u2003日本語\u3000 👩🏽‍💻 ',
    Array.from({ length: 256 }, (_, i) => String.fromCharCode(i)).join(' x '),
  ])('normalizes Latin-1 runs and preserves Unicode folding (%j)', input => {
    expect(api.normalizeName(input)).toBe(input.replace(/\s+/g, ' ').trim().normalize('NFD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase());
  });
});

describe('readPageTree', () => {
  it('omits unexposed background frames while retaining the cart in three CDP commands', async () => {
    const { session, frameTrees, sendCommand } = setUp({ nodes: {
      main: [root('Checkout', 'b1', 'b2', 'b3', 'b4', 'b5'), ...[1, 2, 3, 4, 5].map(id => button(id))],
      same: [button(6, 'Cart')],
    } });
    frameTrees['']!.childFrames = [SAME,
      { id: 'ad1', url: 'https://googleads.g.doubleclick.net/pagead/ads?client=x' },
      { id: 'ad2', url: 'https://tpc.googlesyndication.com/safeframe/1/html/container.html' },
      { id: 'tracker1', url: 'https://www.googletagmanager.com/ns.html?id=x' },
      { id: 'tracker2', url: 'https://connect.facebook.net/en_US/sdk.html' },
      { id: 'blank1', url: 'about:blank' }, { id: 'blank2', url: 'about:blank' },
    ].map(frame => ({ frame }));
    const tree = await api.readPageTree(session);
    expect(tree).toMatchObject({ frames: 8, truncated: false });
    expect(tree.text).toContain('[e6] button "Cart"');
    expect(sendCommand.mock.calls.map(([, method]) => method)).toEqual([
      'Page.getFrameTree', 'Runtime.evaluate', 'Accessibility.getFullAXTree', 'Accessibility.getFullAXTree',
    ]);
  });

  it.each(['Iframe', 'IframePresentational'])('retains about:blank content and exposed ad controls with a %s owner', async role => {
    const { session, frameTrees, axCalls } = setUp({ nodes: {
      main: [root('Checkout', 'owner'), ax('owner', role, undefined, { parentId: 'root', ignored: true, childIds: [] })],
      blank: [button(1, 'Continue payment')], ad: [button(2, 'Ad options')],
    } });
    frameTrees['']!.childFrames = [
      { frame: { id: 'blank', url: 'about:blank' } },
      { frame: { id: 'ad', url: 'https://googleads.g.doubleclick.net/pagead/ads?client=x' } },
    ];
    const tree = await api.readPageTree(session);
    expect(tree.text).toContain('Continue payment');
    expect(tree.text).toContain('Ad options');
    expect(axCalls()).toHaveLength(3);
  });

  it.each([
    'https://payments.example.test/checkout', 'https://accounts.google.com/o/oauth2/auth',
    'https://connect.facebook.net/en_US/oauth.html', 'https://googleads.g.doubleclick.net/payment',
    'https://www.googletagmanager.com/widget', 'https://googleads.g.doubleclick.net.evil.test/pagead/ads',
    'https://unknown.test/widget', 'about:srcdoc',
  ])('retains a useful frame with an unrecognised URL (%s)', async url => {
    const { session, frameTrees } = setUp({ nodes: {
      main: [root('Checkout')], useful: [button(1, 'Authorize payment')],
    } });
    frameTrees['']!.childFrames = [{ frame: { id: 'useful', url } }];
    expect((await api.readPageTree(session)).text).toContain('[e1] button "Authorize payment"');
  });

  it.each([
    [ax('only', 'generic')],
    [root('Checkout', 'missing-owner')],
    [root('Checkout'), ax('detached', 'generic', undefined, { parentId: 'missing-parent' })],
    [root('Checkout'), ax('unlisted', 'generic', undefined, { parentId: 'root' })],
    [root('Checkout'), ax('a', 'generic', undefined, { parentId: 'b', childIds: ['b'] }),
      ax('b', 'generic', undefined, { parentId: 'a', childIds: ['a'] })],
  ].map(main => ({ main })))('does not infer an empty background frame from an incomplete parent AX tree (%j)', async ({ main }) => {
    const { session, frameTrees } = setUp({ nodes: { main, blank: [button(1, 'Continue')] } });
    frameTrees['']!.childFrames = [{ frame: { id: 'blank', url: 'about:blank' } }];
    expect((await api.readPageTree(session)).text).toContain('Continue');
  });

  it('keeps background frames searchable and includes them in debug reads', async () => {
    const { session, frameTrees, axCalls } = setUp({ nodes: {
      main: [root('Checkout')], blank: [button(1, 'Continue')], ad: [button(2, 'Close ad')],
    } });
    frameTrees['']!.childFrames = [
      { frame: { id: 'blank', url: 'about:blank' } },
      { frame: { id: 'ad', url: 'https://googleads.g.doubleclick.net/pagead/ads?client=x' } },
    ];
    expect(await api.findElement(session, { name: 'Continue' })).toBe('e1');
    const tree = await api.readPageTree(session, { debug: true });
    expect(tree.text).toContain('[e1] button "Continue"');
    expect(tree.text).toContain('Close ad');
    expect(tree.frameStats).toHaveLength(3);
    expect(axCalls()).toHaveLength(6);
  });

  it('reads background frames after the parent AX request fails', async () => {
    const { session, frameTrees, sendCommand } = setUp({ nodes: { blank: [button(1, 'Continue')] } });
    frameTrees['']!.childFrames = [{ frame: { id: 'blank', url: 'about:blank' } }];
    const dispatch = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation((target, method, params) => method === 'Accessibility.getFullAXTree' && params?.frameId === 'main'
      ? Promise.reject(new Error('AX unavailable')) : dispatch(target, method, params));
    expect((await api.readPageTree(session)).text).toContain('Continue');
  });

  it('does not use the main AX tree to omit nested frames or targets with an unknown parent', async () => {
    const { session, frameTrees } = setUp({ children: true, nodes: {
      main: [root('Checkout')], nested: [button(1, 'Nested payment')],
      cross: [button(2, 'Detached payment')], 'cross-nested': [button(3, 'Cross-site payment')],
    } });
    frameTrees['']!.childFrames![0]!.childFrames = [{ frame: { id: 'nested', url: 'about:blank' } }];
    frameTrees.cross!.frame = { ...CROSS, url: 'about:blank' };
    frameTrees.cross!.childFrames![0]!.frame = { ...CROSS_NESTED, url: 'about:blank' };
    session.children.get('cross')!.url = 'about:blank';
    const tree = await api.readPageTree(session);
    expect(tree.text).toContain('Nested payment');
    expect(tree.text).toContain('Detached payment');
    expect(tree.text).toContain('Cross-site payment');
  });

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
    expect(await api.readPageTree(session)).toMatchObject({ hasLargeCanvas: true, hint: expect.stringContaining('CANVAS') });
    expect(evaluations()).toHaveLength(1);
    expect(sendCommand).toHaveBeenCalledWith(session.root, 'Runtime.evaluate', expect.objectContaining({ returnByValue: true }));
  });

  // Found by the final tester on 2026-12-18: past ten hidden file inputs in a frame the rest vanished, even for a filter.
  it('says when a frame has more hidden file inputs and lets a filter look through them', async () => {
    const { session, sendCommand } = setUp({ nodes: { main: [root('Title')] } });
    const base = sendCommand.getMockImplementation()!;
    const limits: string[] = [];
    let count = 0;
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 5 };
      if (method === 'Runtime.evaluate' && params?.contextId === 5) {
        const limit = /(?:slice\(0,|\)\()(\d+)\)/.exec(String(params.expression))![1]!;
        limits.push(limit);
        count = Math.min(14, Number(limit));
        return { result: { objectId: 'list' } };
      }
      if (method === 'Runtime.getProperties') return { result: Array.from({ length: count }, (_, i) => ({ name: String(i), value: { objectId: `f${i}` } })) };
      if (method === 'Runtime.callFunctionOn') return { result: { value: Array.from({ length: count }, (_, i) => `Anexo ${i + 1}`) } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 100 + Number(String(params?.objectId).slice(1)) } };
      if (method === 'Runtime.releaseObjectGroup') return {};
      return base(target, method, params);
    });
    const lines = (await api.readPageTree(session, {})).text.split('\n');
    expect(lines.filter(line => line.includes('file input (hidden)'))).toHaveLength(5);
    expect(lines.at(-1)).toBe('... more hidden file inputs: filter by label');
    expect((await api.readPageTree(session, { filter: 'anexo 14' })).text).toMatch(/^\[e\d+\] file input \(hidden\) "Anexo 14"$/);
    expect(limits).toEqual(['6', '50']);
  });

  // Found by the tester on 2026-12-17: a display:none file input behind a styled label had no ref, so nothing could be uploaded.
  it('lists hidden file inputs with a ref for uploads', async () => {
    const { session, sendCommand } = setUp({ nodes: { main: [root('Title')] } });
    const base = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 5 };
      if (method === 'Runtime.evaluate' && params?.contextId === 5) return { result: { objectId: 'list' } };
      if (method === 'Runtime.getProperties') return { result: [{ name: '0', value: { objectId: 'f0' } }, { name: 'length', value: {} }] };
      if (method === 'Runtime.callFunctionOn') return { result: { value: ['Subir  DNI\n'] } };
      if (method === 'DOM.describeNode') return { node: { backendNodeId: 42 } };
      if (method === 'Runtime.releaseObjectGroup') return {};
      return base(target, method, params);
    });
    const tree = await api.readPageTree(session, {});
    const ref = /\[(e\d+)\] file input \(hidden\) "Subir DNI"$/.exec(tree.text)?.[1];
    expect(ref).toBeDefined();
    expect(api.lookupRef(7, ref!)).toMatchObject({ fk: '', backendNodeId: 42 });
    expect(sendCommand).toHaveBeenCalledWith(session.root, 'Runtime.releaseObjectGroup', { objectGroup: expect.stringMatching(/^browsen-files-/) });
    // The upload error tells the agent to look for "file input (hidden)", so a filter must keep the ones it matches.
    for (const filter of ['file input', 'hidden', 'subir dni']) {
      expect((await api.readPageTree(session, { filter })).text).toMatch(/^\[e\d+\] file input \(hidden\) "Subir DNI"$/);
    }
    expect((await api.readPageTree(session, { filter: 'factura' })).text).toBe('');
    // Found by the final tester on 2026-12-18: an input named only by aria-label was listed by its id.
    const naming = sendCommand.mock.calls.map(([, , params]) => String(params?.functionDeclaration ?? '')).find(source => source.includes('labels'))!;
    const names = new Function(`return (${naming})`)() as (this: object[]) => string[];
    // ...and one named by aria-labelledby, inside a shadow root too, fell back to its id.
    const shadow = { getElementById: (id: string) => ({ a: { textContent: 'Anexo' }, b: { textContent: ' firmado ' } })[id] ?? null };
    const input = (labels: object[], attributes: Record<string, string>, id = 'file-7') =>
      ({ labels, id, title: '', name: '', getAttribute: (key: string) => attributes[key] ?? null, getRootNode: () => shadow });
    expect(names.call([
      input([], { 'aria-label': ' Adjuntar contrato ' }), input([{ innerText: 'Subir DNI' }], { 'aria-label': 'otro' }), input([], {}),
      input([], { 'aria-labelledby': 'a  b' }), input([], { 'aria-labelledby': 'missing' }),
    ])).toEqual(['Adjuntar contrato', 'Subir DNI', 'file-7', 'Anexo  firmado', 'file-7']);
  });

  it('lists hidden file inputs under their own frame, including frames without other lines', async () => {
    const { session, sendCommand } = setUp({ children: true, nodes: { main: [root('Title'), button(1)], same: [], cross: [button(4)] } });
    const base = sendCommand.getMockImplementation()!;
    const lists: Record<string, string> = {};
    const released = new Set<string>();
    let world = 0;
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 100 + world++ };
      const where = target.sessionId ?? 'root';
      if (method === 'Runtime.evaluate' && Number(params?.contextId) >= 100) {
        const key = `${where}:${String(params?.contextId)}`;
        lists[key] = `${where}/${String(params?.objectGroup)}`;
        return { result: { objectId: key } };
      }
      const alive = () => {
        // Releasing a group drops its objects on that target only.
        if (released.has(lists[String(params?.objectId).split('/')[0]!]!)) throw new Error('Could not find object with given id');
      };
      if (method === 'Runtime.getProperties') { alive(); if (String(params?.objectId) === Object.keys(lists)[0]) await new Promise(done => setTimeout(done, 5)); return { result: [{ name: '0', value: { objectId: `${String(params?.objectId)}/0` } }] }; }
      if (method === 'Runtime.callFunctionOn') return { result: { value: [`Subir ${String(params?.objectId)}`] } };
      if (method === 'DOM.describeNode') { alive(); return { node: { backendNodeId: 900 + Object.keys(lists).indexOf(String(params?.objectId).split('/')[0]!) } }; }
      if (method === 'Runtime.releaseObjectGroup') { released.add(`${where}/${String(params?.objectGroup)}`); return {}; }
      return base(target, method, params);
    });
    const lines = (await api.readPageTree(session, {})).text.split('\n').map(line => line.replace(/:\d+"$/, '"').replace(/^\[e\d+\] file/, '[e] file'));
    expect(lines).toEqual([
      '[e1] button "Button 1"',
      '[e] file input (hidden) "Subir root"',
      '--- frame https://main.test/menu',
      '[e] file input (hidden) "Subir root"',
      '--- frame https://cross.test/',
      '[e2] button "Button 4"',
      '[e] file input (hidden) "Subir cross"',
      '--- frame https://cross.test/nested',
      '[e] file input (hidden) "Subir cross"',
    ]);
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
    expect(tree.hint).toBe('EMPTY');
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
    expect(tree).toMatchObject({ title: '', text: '', hint: 'EMPTY' });
    expect(tree).not.toHaveProperty('hasLargeCanvas');
  });

  it('keeps the empty-tree and frame-error details when a canvas is detected', async () => {
    const { session, sendCommand } = setUp({ evaluate: canvasEvaluation([{ width: 800, height: 400 }]) });
    expect(await api.readPageTree(session)).toMatchObject({ hint: 'EMPTY CANVAS' });
    sendCommand.mockImplementationOnce(async () => ({ frameTree: { frame: MAIN } })).mockResolvedValueOnce({}).mockRejectedValueOnce('AX unavailable');
    expect(await api.readPageTree(session)).toMatchObject({
      hasLargeCanvas: true, hint: 'FRAMES CANVAS',
      frameStats: [{ url: MAIN.url, nodes: 0, lines: 0, error: 'AX unavailable' }],
    });
  });

  it('reports an unreadable child target in debug stats even without a canvas', async () => {
    const { session, checkTarget } = setUp({ children: true });
    checkTarget.mockImplementationOnce(() => { throw new Error('FRAME_GONE'); });
    expect(await api.readPageTree(session, { debug: true })).toMatchObject({
      frames: 3, hint: 'FRAMES',
      frameStats: expect.arrayContaining([{ url: CROSS.url, nodes: 0, lines: 0, error: 'FRAME_GONE' }]),
    });
  });

  it.each([true, false])('counts known frames with the main budget full (cross in root: %s)', async crossInRoot => {
    const main = [root('Title'), ...Array.from({ length: 5_001 }, (_, i) => button(i + 1))];
    const { session, sendCommand, axCalls, checkTarget } = setUp({ children: true, crossInRoot, nodes: { main } });
    const tree = await api.readPageTree(session);
    expect(tree).toMatchObject({ title: 'Title', frames: 3, truncated: true });
    expect(tree.text).toContain('... (truncated)');
    expect(axCalls()).toEqual([['', 'main']]);
    expect(checkTarget).not.toHaveBeenCalled();
    expect(sendCommand).toHaveBeenCalledTimes(3);
  });

  it('reads all frames for debug stats even after the text reaches the budget', async () => {
    const { session, axCalls } = setUp({ children: true, crossInRoot: true, nodes: {
      main: [root('Title'), button(1)], same: [button(2)], cross: [button(3)], 'cross-nested': [button(4)],
    } });
    const tree = await api.readPageTree(session, { maxChars: 1, debug: true });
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
      '  options: "Hidden option", "Hidden option", "Hidden option"',
      '[e2] checkbox "States" checked selected expanded disabled required focused', '[e3] button "Button 4"',
    ]);
  });

  // Found by the final tester on 2026-12-17: date, time and color inputs were missing; only their inner spin
  // buttons showed, and filling those refs failed with NOT_FILLABLE.
  it('shows native date, time and color inputs as one text box without their inner parts', async () => {
    const { session } = setUp({ nodes: { main: [
      root('Title', 'date', 'time', 'color'),
      ax('date', 'Date', 'Fecha factura', { backendDOMNodeId: 1, value: { value: '2026-01-15' }, childIds: ['day', 'pick'] }),
      ax('day', 'spinbutton', 'Día', { backendDOMNodeId: 11 }), ax('pick', 'button', 'Mostrar selector', { backendDOMNodeId: 12 }),
      ax('time', 'InputTime', 'Hora cita', { backendDOMNodeId: 2 }), ax('color', 'ColorWell', 'Color marca', { backendDOMNodeId: 3 }),
    ] } });
    const tree = await api.readPageTree(session);
    expect(tree.text.split('\n')).toEqual(['[e1] textbox "Fecha factura" = "2026-01-15"', '[e2] textbox "Hora cita"', '[e3] textbox "Color marca"']);
  });

  // Found by the tester on 2026-12-24: Chrome rounds the number to a float, and 1234.56005859375 was hidden as a phone.
  it('shows the exact amount of a number field', async () => {
    const number = (id: string, value: number, ...childIds: string[]) => ax(id, 'spinbutton', id, { backendDOMNodeId: Number(id.slice(1)), value: { type: 'number', value }, childIds });
    const { session } = setUp({ nodes: { main: [
      root('Title', 'n1', 'n2', 'n3'),
      number('n1', 123456.78125, 'box'), { ...ax('box', 'none', ''), ignored: true, childIds: ['text'] }, ax('text', 'StaticText', '123456.78'),
      number('n2', 1234.56005859375), number('n3', 12),
    ] } });
    const { text } = await api.readPageTree(session);
    for (const shown of ['"n1" = "123456.78"', '"n2" = "1234.56"', '"n3" = "12"']) expect(text).toContain(shown);
  });

  // Found by the tester on 2026-12-17: a long paragraph was cut mid-word without any sign.
  it('says how much of a long text the tree leaves out and where to read it', async () => {
    const long = 'Párrafo de relleno '.repeat(30);
    const { session } = setUp({ nodes: { main: [root('Title', 'p'), ax('p', 'StaticText', long)] } });
    const tree = await api.readPageTree(session);
    const kept = long.trim().slice(0, 180);
    expect(tree.text).toBe(`${kept}… (+${long.trim().length - 180} chars: browsen_read)`);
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
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({
      title: 'Title', text: '[e1] button "Button 1"\n[e2] checkbox "States" checked focused', diff: false,
    });
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({ diff: true, unchanged: true });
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
    expect(api.listTabRefs(7)).toEqual([{ ref: 'e1', fk: '', frameId: MAIN.id, backendNodeId: 2 }]);
    expect(api.listTabRefs(8)).toEqual([]);
    expect(() => api.lookupRef(7, 'e2')).toThrow('REF_UNKNOWN');
    expect((await api.readPageTree(session, { interactiveOnly: true, filter: 'revision' })).text)
      .toBe(`[e1] button "Revisión"\n--- frame ${CROSS.url}\n## Revisión completa`);
    expect((await api.readPageTree(session, { filter: '  ' })).text)
      .toContain('[e2] button "Skipped"');
  });

  // Fase Real, 2026-12-18: an email in a code file replaced the whole GitHub file with [REDACTED].
  it('masks only the email inside a value of several lines', async () => {
    const { session } = setUp({ nodes: { main: [
      ax('code', 'textbox', 'file content', { backendDOMNodeId: 1, value: { value: '{\n  "author": "dev@example.test",\n  "name": "express"' } }),
    ] } });
    const { text } = await api.readPageTree(session, {});
    expect(text).toContain('"name');
    expect(text).not.toContain('dev@example.test');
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
  ] as const)('reads just a scoped subtree in frame %j', async (frame, fk, header) => {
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
    expect(axCalls()).toEqual([[fk, frame.id]]);
    expect(sendCommand.mock.calls.map(([target, method]) => [target.sessionId ?? '', method])).toEqual([
      [fk, 'Page.getFrameTree'], ...(fk || frame.id !== 'main' ? [] : [['', 'Runtime.evaluate']]), [fk, 'Accessibility.getFullAXTree'],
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
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({ diff: true, text: '- Before\n+ After' });
    onCommitted.mock.calls[0]![0]({ tabId: 7, frameId: 0 });
    expect(await api.readPageTree(session, { filter: 'save', diff: true })).toMatchObject({ diff: false });
    expect(await api.readPageTree(session, { interactiveOnly: true, diff: true })).toMatchObject({ diff: false });
  });
  it('returns a full tree on the first read and reports identical lines on the next read', async () => {
    const { session } = setUp({ nodes: { main: [root('Title'), button(1), button(2), button(3)] } });
    const first = await api.readPageTree(session, { diff: true });
    expect(first).toMatchObject({ diff: false, text: '[e1] button "Button 1"\n[e2] button "Button 2"\n[e3] button "Button 3"' });

    expect(await api.readPageTree(session, { diff: true })).toEqual({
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
    const changed = await api.readPageTree(session, { debug: true, diff: true });
    expect(changed).toMatchObject({
      url: MAIN.url, title: 'Title', frames: 4, truncated: false, diff: true, unchanged: false, unchangedLines: 10,
      text: `--- frame ${SAME.url}\n- [e6] button "Antes"\n+ [e10] button "Después"\n+ [e11] button "Nuevo"`,
      frameStats: expect.arrayContaining([expect.objectContaining({ url: SAME.url, lines: 4 })]),
    });
    expect(api.lookupRef(session.tabId, 'e10')).toEqual({ fk: '', frameId: 'same', backendNodeId: 9 });
    expect(api.lookupRef(session.tabId, 'e11')).toEqual({ fk: '', frameId: 'same', backendNodeId: 11 });
    const full = await api.readPageTree(session);
    expect(changed.savedChars).toBe(full.text.length - changed.text.length);
  });

  it('returns a full tree when maxChars changes even if both reads are complete', async () => {
    const { session } = setUp({ nodes: { main: [button(1)] } });
    const first = await api.readPageTree(session, { maxChars: 100 });
    expect(await api.readPageTree(session, { maxChars: 200, diff: true })).toEqual({ ...first, diff: false });
    expect(await api.readPageTree(session, { maxChars: 200, diff: true })).toMatchObject({ diff: true, unchanged: true });
  });

  it('returns full trees when either read was truncated at the same maxChars', async () => {
    const { session, nodes } = setUp({ nodes: { main: [button(1, 'Open')] } });
    await api.readPageTree(session, { maxChars: 23 });
    nodes.main = [button(1, 'Open'), button(2)];
    expect(await api.readPageTree(session, { maxChars: 23, diff: true })).toMatchObject({
      diff: false, truncated: true,
      text: '[e1] button "Open"\n... (truncated)',
    });
    nodes.main = [button(1, 'Open')];
    expect(await api.readPageTree(session, { maxChars: 23, diff: true })).toMatchObject({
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
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({
      diff: false, truncated: false, text: '[e1] button "Button 1"',
    });
    unavailable = false;
    expect(await api.readPageTree(session, { diff: true })).toEqual({ ...full, diff: false });
  });

  it('only emits already redacted lines when an editable field changes', async () => {
    const field = (name: string, value: string) => ax('field', 'textbox', name, { backendDOMNodeId: 1, value: { value } });
    const { session, nodes } = setUp({ nodes: { main: [field('Password', 'sample-before')] } });
    await api.readPageTree(session);
    nodes.main = [field('New password', 'sample-after')];
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({
      diff: true, text: '- [e1] textbox "Password" = "[REDACTED]"\n+ [e1] textbox "New password" = "[REDACTED]"',
    });
  });

  it('groups a diff by its redacted URL and resets when the visible address changes', async () => {
    const { session, frameTrees } = setUp({ nodes: { main: [button(1)] } });
    frameTrees[''] = { frame: { ...MAIN, url: MAIN.url + '?code=sample' } };
    await api.readPageTree(session);
    frameTrees[''] = { frame: { ...MAIN, url: MAIN.url + '?code=other' } };
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({
      url: MAIN.url + '?code=REDACTED', diff: true, unchanged: true, savedChars: 0,
    });
    frameTrees[''] = { frame: { ...MAIN, url: MAIN.url + 'new' } };
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({ url: MAIN.url + 'new', diff: false });
  });

  it('clears the baseline when the main frame commits or the tab is closed', async () => {
    const { session, onRemoved, onCommitted } = setUp({ nodes: { main: [button(1)] } });
    await api.readPageTree(session);
    const committed = onCommitted.mock.calls[0]![0];
    committed({ tabId: 7, frameId: 2 });
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({ diff: true, unchanged: true });
    committed({ tabId: 7, frameId: 0 });
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({ diff: false, text: '[e2] button "Button 1"' });
    onRemoved.mock.calls[0]![0](7);
    expect(await api.readPageTree(session, { diff: true })).toMatchObject({ diff: false });
  });

  it('evicts the least recently read baseline beyond 32 tabs', async () => {
    const { session } = setUp();
    const read = (tabId: number) => api.readPageTree({ ...session, tabId }, { diff: true });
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
    expect(tree.text).toContain('(+7 in navigation)');
    expect(tree.text).not.toContain('Nav 2');
    expect(tree.text).toContain('searchbox "Search site"');
    expect(tree.text).toContain('Extra 1');
    expect(tree.text).toContain('(+5 links)');
    expect(tree.text).not.toContain('Extra 6');
    expect(tree.text).toContain('(+5 rows)');
    expect(tree.text).toContain('R0A | R0B');
    expect(tree.text).toContain('R1A | R1B');
    expect(tree.text).not.toContain('R2A');
    expect(tree.text).toContain('(+9 links)');
    expect(tree.text).not.toContain('ItemLink 2');
    expect(tree.text).toContain('(+8 items)');
    expect(tree.text).not.toContain('Card 2');

    const filtered = await api.readPageTree(session, { filter: 'Card 8' });
    expect(filtered.text).toContain('## Card 8');
    expect(filtered.text).not.toContain('items)');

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

  // Found by the tester on 2026-12-24: a filter and a change showed the password of a row, without its header.
  it('hides the cells of a password column in filters, changes and rows with buttons', async () => {
    const rows: Record<string, string> = { h: 'h', a: 'r1', b: 'r2', c: 'o1' };
    const cell = (id: string, value: string, role = 'cell') => [ax(id, role, undefined, { parentId: rows[id[0]!]!, childIds: [`${id}t`] }), ax(`${id}t`, 'StaticText', value, { parentId: id })];
    const nodes = (state: string) => [
      root('Title', 'tbl', 'other'),
      ax('tbl', 'table', undefined, { parentId: 'root', childIds: ['h', 'r1', 'r2'] }),
      ax('h', 'row', undefined, { parentId: 'tbl', childIds: ['h1', 'h2', 'h3'] }), ...cell('h1', 'Usuario', 'columnheader'), ...cell('h2', 'Contraseña', 'columnheader'), ...cell('h3', 'Estado', 'columnheader'),
      ax('r1', 'row', undefined, { parentId: 'tbl', childIds: ['a1', 'a2', 'a3'] }), ...cell('a1', 'lucia'), ...cell('a2', 'mangoverde'), ...cell('a3', state),
      ax('r2', 'row', undefined, { parentId: 'tbl', childIds: ['b1', 'b2', 'b3'] }), ...cell('b1', 'pepe'), ...cell('b2', 'perroazul'), ax('b3', 'cell', undefined, { parentId: 'r2', childIds: ['n1'] }), ax('n1', 'button', 'Editar', { parentId: 'b3', backendDOMNodeId: 1 }),
      ax('other', 'table', undefined, { parentId: 'root', childIds: ['o1'] }),
      ax('o1', 'row', undefined, { parentId: 'other', childIds: ['c1', 'c2'] }), ...cell('c1', 'Total'), ...cell('c2', 'visible'),
    ];
    const main = nodes('Pendiente');
    const { session } = setUp({ nodes: { main } });
    expect((await api.readPageTree(session)).text).toBe('Usuario | Contraseña | Estado\nlucia | [REDACTED] | Pendiente\npepe\n"[REDACTED]"\n[e1] button "Editar"\nTotal | visible');
    expect((await api.readPageTree(session, { filter: 'lucia' })).text).toBe('lucia | [REDACTED] | Pendiente');
  });

  // Found by the tester on 2026-12-24: the messages of a mailbox had no ref and could not be found by role.
  it('gives a ref to a row that takes the focus and finds it by its words', async () => {
    const focusable = { properties: [{ name: 'focusable', value: { value: true } }] };
    const { session } = setUp({ nodes: { main: [
      root('Title', 'r1', 'r2', 'r3'),
      ax('r1', 'row', undefined, { ...focusable, backendDOMNodeId: 21, childIds: ['t1', 't2'] }),
      ax('t1', 'StaticText', 'Marta Ruiz', { parentId: 'r1', backendDOMNodeId: 31 }), ax('t2', 'StaticText', 'Reunión del jueves', { parentId: 'r1', backendDOMNodeId: 32 }),
      ax('r2', 'row', undefined, { ...focusable, backendDOMNodeId: 22, childIds: ['t3', 'b1'] }),
      ax('t3', 'StaticText', 'Luis', { parentId: 'r2', backendDOMNodeId: 33 }), button(1, 'Borrar'),
      ax('r3', 'row', undefined, { backendDOMNodeId: 23, childIds: ['t4'] }), ax('t4', 'StaticText', 'Sin foco', { backendDOMNodeId: 34 }),
    ] } });
    expect((await api.readPageTree(session)).text).toBe('[e1] row Marta Ruiz | Reunión del jueves\n[e2] row\nLuis\n[e3] button "Borrar"\nSin foco');
    expect(api.lookupRef(7, 'e1').backendNodeId).toBe(21);
    const ref = await api.findElement(session, { role: 'row', name: 'Marta Ruiz' });
    expect(api.lookupRef(7, ref).backendNodeId).toBe(21);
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
  it.each([{ role: 'button', name: 'enviar', exact: true, nth: 1 }, { name: 'enviar' }, { name: 'envi', nth: 0 }])(
    'returns a winning main-frame match without querying any other frame (%j)', async query => {
      const { session, axCalls, sendCommand, checkTarget } = setUp({ children: true, nodes: {
        main: [ax('heading', 'heading', 'Enviar', { backendDOMNodeId: 10 }), button(1, 'Enviár'), button(2, 'Enviar')],
      } });
      const ref = await api.findElement(session, query);
      expect(api.lookupRef(session.tabId, ref)).toEqual({ fk: '', frameId: 'main', backendNodeId: query.nth === 1 ? 2 : 1 });
      expect(axCalls()).toEqual([['', 'main']]);
      expect(sendCommand.mock.calls.filter(([, method]) => !/^(?:DOM\.getDocument|Page\.getFrameTree|Page\.createIsolatedWorld|Runtime\.evaluate)$/.test(method))).toHaveLength(1);
      expect(checkTarget).not.toHaveBeenCalled();
    },
  );

  // Found by the tester on 2026-12-23: "Eliminar" pressed "Eliminar todos", which came first.
  it('prefers the control with exactly that name over an earlier one that contains it', async () => {
    const { session } = setUp({ children: true, crossInRoot: true, nodes: { main: [root('T'), button(1, 'Eliminar todos'), button(2, 'Eliminar'), button(3, 'Pulsado en marco')], cross: [button(4, 'En marco')] } });
    const found = async (query: Parameters<typeof api.findElement>[1]) => api.lookupRef(session.tabId, await api.findElement(session, query)).backendNodeId;
    expect(await found({ name: 'Eliminar' })).toBe(2);
    expect(await found({ name: 'Eliminar', role: 'button' })).toBe(2);
    expect(await found({ name: 'Eliminar', nth: 0 })).toBe(1);
    expect(await found({ name: 'en marco' })).toBe(4);
    expect(await found({ name: 'elimi' })).toBe(1);
  });

  // Found by the tester on 2026-12-24: filling "Buscar" reached the button, not the field "Buscar producto".
  it('prefers a field over a button with exactly that name when the step writes a value', async () => {
    const { session } = setUp({ nodes: { main: [root('T'), button(1, 'Buscar'), ax('f', 'textbox', 'Buscar producto', { backendDOMNodeId: 2 }), button(3, 'Pagar')] } });
    const found = async (query: Parameters<typeof api.findElement>[1]) => api.lookupRef(session.tabId, await api.findElement(session, query)).backendNodeId;
    expect(await found({ name: 'Buscar', field: true })).toBe(2);
    expect(await found({ name: 'Buscar' })).toBe(1);
    expect(await found({ name: 'Pagar', field: true })).toBe(3);
  });

  it('searches cross-site frames for a control before returning a heading in the main frame', async () => {
    const { session, axCalls } = setUp({ children: true, crossInRoot: true, nodes: {
      main: [root('Submit'), ax('h', 'heading', 'Submit', { backendDOMNodeId: 1 })], cross: [button(1, 'Submit')],
    } });
    const ref = await api.findElement(session, { name: 'submit' });
    expect(api.lookupRef(session.tabId, ref)).toEqual({ fk: 'cross', frameId: 'cross', backendNodeId: 1 });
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

  // Found by the tester on 2026-12-17: a drop zone with only text was unreachable for drag toFind.
  it('falls back to the block around a visible text, but never for unique or role finds', async () => {
    const { session } = setUp({ nodes: { main: [
      root('Page'), ax('zone', 'generic', undefined, { backendDOMNodeId: 7 }),
      ax('static', 'StaticText', 'Soltar aquí', { backendDOMNodeId: 8, parentId: 'zone' }),
    ] } });
    const ref = await api.findElement(session, { name: 'soltar aqui' });
    expect(api.lookupRef(session.tabId, ref).backendNodeId).toBe(7);
    await expect(api.findElement(session, { name: 'Soltar aquí', unique: () => {} })).rejects.toThrow('FIND_NO_MATCH');
    await expect(api.findElement(session, { name: 'Soltar aquí', role: 'button' })).rejects.toThrow('FIND_NO_MATCH');
  });

  it('reuses main and child frame trees and AX reads with cache enabled, and reloads after invalidation', async () => {
    const { session, sendCommand, axCalls, nodes } = setUp({ children: true, nodes: { main: [button(1)], cross: [button(2)] } });
    const query = { name: 'Button 2', role: 'button' };
    const ref = await api.findElement(session, query, true);
    expect(await api.findElement(session, query, true)).toBe(ref);
    expect(axCalls()).toHaveLength(4);
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.getFrameTree')).toHaveLength(3);
    api.invalidateTreeCache(session);
    nodes.cross = [button(3, 'Button 2')];
    const fresh = await api.findElement(session, query, true);
    expect(api.lookupRef(session.tabId, fresh).backendNodeId).toBe(3);
    expect(axCalls()).toHaveLength(8);
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.getFrameTree')).toHaveLength(6);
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
    session.navs = 1;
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

  // Found by the tester on 2026-12-24: reading a table of 20,000 rows whole took Chrome down.
  it('opens only the first items of each list on a very large page and refuses to search it whole', async () => {
    const kids: Record<string, unknown[]> = {
      root: Array.from({ length: 9000 }, (_, i) => ax('w' + i, 'generic', undefined, { parentId: 'root', childIds: ['b' + i] })),
    };
    for (let i = 0; i < 40; i++) kids['w' + i] = [ax('b' + i, 'button', 'Buy ' + i, { parentId: 'w' + i, backendDOMNodeId: 100 + i })];
    const top = root('Shop', ...kids.root!.map((_, i) => 'w' + i));
    const { session, sendCommand, axCalls } = setUp({ evaluate: () => ({ result: { value: 90_000 } }) });
    const answer = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation(async (target, method, params) => method === 'Accessibility.getRootAXNode' ? { node: top }
      : method === 'Accessibility.getChildAXNodes' ? { nodes: kids[String(params?.id)] ?? [] }
      : /^Accessibility\.(?:en|dis)able$/.test(method) ? {} : answer(target, method, params));
    const tree = await api.readPageTree(session);
    expect(tree).toMatchObject({ title: 'Shop', hint: 'BIG' });
    expect(tree.text).toContain('button "Buy 0"');
    expect(axCalls()).toEqual([]);
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Accessibility.getChildAXNodes')).toHaveLength(41);
    expect(sendCommand.mock.calls.at(-1)![1]).not.toBe('Accessibility.enable');
    expect(await api.readPageTree(session, { filter: 'Buy' })).toMatchObject({ hint: 'FRAMES', frameStats: [{ error: 'PAGE_TOO_LARGE' }] });
    expect(axCalls()).toEqual([]);
  });

  it('uses sampledAX and keeps diff working on 10,000-node pages', async () => {
    const kids: Record<string, unknown[]> = {
      root: [ax('w0', 'generic', undefined, { parentId: 'root', childIds: ['b0'] })],
      w0: [ax('b0', 'button', 'Action', { parentId: 'w0', backendDOMNodeId: 100 })],
    };
    const top = root('Big', 'w0');
    const { session, sendCommand, axCalls } = setUp({ evaluate: () => ({ result: { value: 10_000 } }) });
    const answer = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation(async (target, method, params) => method === 'Accessibility.getRootAXNode' ? { node: top }
      : method === 'Accessibility.getChildAXNodes' ? { nodes: kids[String(params?.id)] ?? [] }
      : /^Accessibility\.(?:en|dis)able$/.test(method) ? {} : answer(target, method, params));
    const first = await api.readPageTree(session, { diff: true });
    expect(first).toMatchObject({ title: 'Big', hint: 'BIG', diff: false });
    expect(axCalls()).toEqual([]);
    const second = await api.readPageTree(session, { diff: true });
    expect(second).toMatchObject({ diff: true, unchanged: true });
    expect(axCalls()).toEqual([]);
  });

  it('bounds sampledAX CDP round-trips on 2,000-card 10k-node pages by skipping leaf roles and capping width', async () => {
    let statusText = 'inicial';
    const cards = Array.from({ length: 2000 }, (_, i) => ax(`c${i}`, 'generic', undefined, { parentId: 'list', childIds: [`h${i}`, `p${i}`, `s${i}`, `b${i}`] }));
    const kids: Record<string, unknown[]> = {
      root: [
        ax('h1', 'heading', 'Big 10k DOM', { parentId: 'root', childIds: ['h1t'] }),
        ax('status', 'generic', undefined, { parentId: 'root', childIds: ['st'] }),
        ax('toggle', 'button', 'Cambiar estado', { parentId: 'root', backendDOMNodeId: 10, childIds: ['tt'] }),
        ax('list', 'generic', undefined, { parentId: 'root', childIds: cards.map(c => c.nodeId) }),
      ],
      list: cards,
    };
    for (let i = 0; i < 40; i++) {
      kids[`c${i}`] = [
        ax(`h${i}`, 'heading', `Item ${i + 1}`, { parentId: `c${i}`, childIds: [`ht${i}`] }),
        ax(`p${i}`, 'paragraph', undefined, { parentId: `c${i}`, childIds: [`pt${i}`] }),
        ax(`s${i}`, 'generic', undefined, { parentId: `c${i}`, childIds: [`sp${i}`] }),
        ax(`b${i}`, 'button', `Ver ${i + 1}`, { parentId: `c${i}`, backendDOMNodeId: 100 + i, childIds: [`bt${i}`] }),
      ];
      kids[`p${i}`] = [ax(`pt${i}`, 'StaticText', `Descripcion ${i + 1}`, { parentId: `p${i}` })];
      kids[`s${i}`] = [ax(`sp${i}`, 'StaticText', `${(i + 1) * 10} EUR`, { parentId: `s${i}` })];
    }
    const top = root('Big 10k', 'h1', 'status', 'toggle', 'list');
    const { session, sendCommand } = setUp({ evaluate: () => ({ result: { value: 10_008 } }) });
    const answer = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation(async (target, method, params) => method === 'Accessibility.getRootAXNode' ? { node: top }
      : method === 'Accessibility.getChildAXNodes' ? { nodes: params?.id === 'status' ? [ax('st', 'StaticText', statusText, { parentId: 'status' })] : kids[String(params?.id)] ?? [] }
      : /^Accessibility\.(?:en|dis)able$/.test(method) ? {} : answer(target, method, params));
    const first = await api.readPageTree(session, { diff: true });
    const childCalls = sendCommand.mock.calls.filter(([, method]) => method === 'Accessibility.getChildAXNodes').length;
    expect(childCalls).toBeLessThanOrEqual(40);
    expect(first.text).toContain('button "Cambiar estado"');
    expect(first.text).toContain('button "Ver 1"');
    statusText = 'estado-1';
    const second = await api.readPageTree(session, { diff: true });
    expect(second).toMatchObject({ diff: true, unchanged: false });
    expect(second.text).toContain('- inicial');
    expect(second.text).toContain('+ estado-1');
  });

  // Found by the tester on 2026-12-24: one click took 15 seconds on a page of 8000 items.
  it('takes an exact name from the quick search without reading the whole page', async () => {
    const { session, sendCommand, axCalls } = setUp({ nodes: { main: [button(1, 'Buy 5')] } });
    const answer = sendCommand.getMockImplementation()!;
    sendCommand.mockImplementation(async (target, method, params) => method === 'DOM.getDocument' ? { root: { nodeId: 1 } }
      : method === 'Accessibility.queryAXTree' ? { nodes: [button(5, 'Buy 5')] } : answer(target, method, params));
    expect(api.lookupRef(session.tabId, await api.findElement(session, { name: 'Buy 5' })).backendNodeId).toBe(5);
    expect(axCalls()).toHaveLength(0);
  });

  it('retries failed frame and AX requests on later cached lookups', async () => {
    const { session, sendCommand, axCalls } = setUp({ nodes: { main: [button(1)] } });
    const query = { name: 'Button 1' };
    const quick = () => sendCommand.mockRejectedValueOnce(new Error('no quick search'));
    quick().mockRejectedValueOnce(new Error('FRAME_GONE'));
    await expect(api.findElement(session, query, true)).rejects.toThrow('FRAME_GONE');
    quick().mockResolvedValueOnce({ frameTree: { frame: MAIN } }).mockRejectedValueOnce(new Error('no page search')).mockResolvedValueOnce({ frameTree: { frame: MAIN } }).mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('AX unavailable'));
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

  it('keeps the old and the current price of a card that is one long link', async () => {
    const { session } = setUp({ nodes: { main: [
      root('Title'), ax('a', 'link', `${'Monitor '.repeat(20)}-49% 449,00 € 449,00 € 227,00 € 227,00 €`, { backendDOMNodeId: 1 }),
    ] } });
    expect((await api.readPageTree(session)).text).toMatch(/\.\.\. 449,00 € 227,00 €"/);
  });

  it('cleans control, bidi and invisible characters in AX text before checking syntax or field labels', async () => {
    const { session } = setUp({ nodes: { main: [
      root('Title'), ax('text', 'StaticText', '\u2066\u200b\u0001[e8]\u202e   fake\u007f\ufeff'),
      ax('normal', 'StaticText', ' A\u009f\u200f B\u202c\u2069 '),
      ax('input', 'textbox', 'I\u200cB\u202dAN', { backendDOMNodeId: 1, value: { value: 'sample' } }),
    ] } });
    expect((await api.readPageTree(session)).text).toBe('"[e8] fake"\nA B\n[e1] textbox "IBAN" = "[REDACTED]"');
    expect(api.pageLine('a\u200db')).toBe('ab');
  });

  // Found by the final tester on 2026-12-17: a textarea with "uno\ndos" showed as "unodos".
  it('keeps line breaks in values as spaces', async () => {
    const { session } = setUp({ nodes: { main: [root('Title'),
      ax('input', 'textbox', 'Notas', { backendDOMNodeId: 1, value: { value: 'uno\ndos\r\ntres' } }),
    ] } });
    expect((await api.readPageTree(session)).text).toBe('[e1] textbox "Notas" = "uno dos tres"');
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
    const tree = await api.readPageTree(session, { maxChars: 300_000 });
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
    await api.readPageTree(session, { maxChars: 300_000 });
    expect(api.lookupRef(7, 'e5000').backendNodeId).toBe(5_000);
    api.invalidateTreeCache(session);
    const tree = await api.readPageTree(session, { maxChars: 300_000 });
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
    expect((await api.readPageTree(session, { maxChars: 5 })).truncated).toBe(true);
    expect(axCalls()).toHaveLength(10);
  });
});

describe('readPageTree fail-safe diff cache', () => {
  function makeProbeEnv(initialUrl = MAIN.url) {
    type FakeEl = {
      localName: string;
      value?: string;
      checked?: boolean;
      indeterminate?: boolean;
      selectedIndex?: number;
      disabled?: boolean;
      readOnly?: boolean;
      hidden?: boolean;
      multiple?: boolean;
      options?: { selected: boolean }[];
      files?: { length: number };
      textContent?: string;
      shadowRoot?: object | null;
      attrs?: Record<string, string>;
      hasAttribute?: (name: string) => boolean;
      getAttribute?: (name: string) => string | null;
    };
    const elements: FakeEl[] = [];
    const sheets: { disabled: boolean; href: string; media: { mediaText: string }; rules?: { cssText: string }[]; xorigin?: boolean }[] = [];
    const observers: { cb: () => void; disconnected: boolean }[] = [];
    const adoptedStyleSheets: object[] = [];
    const location = { href: initialUrl };
    const document: Record<string, unknown> = {
      documentElement: {},
      activeElement: null as FakeEl | null,
      adoptedStyleSheets,
      querySelector: (sel: string) => sel === 'iframe,frame' ? elements.find(e => e.localName === 'iframe' || e.localName === 'frame') ?? null : null,
      getElementsByTagName: (tag: string) => tag === '*' ? elements : [],
      get styleSheets() {
        return sheets.map(s => ({
          disabled: s.disabled,
          href: s.href,
          media: s.media,
          get cssRules() {
            if (s.xorigin) throw new Error('SecurityError');
            return s.rules;
          },
        }));
      },
    };
    class FakeMO {
      cb: () => void;
      constructor(cb: () => void) { this.cb = cb; observers.push({ cb, disconnected: false }); }
      observe() {}
      disconnect() { const entry = observers.find(o => o.cb === this.cb); if (entry) entry.disconnected = true; }
    }
    const Element = { prototype: { attachShadow: function (this: FakeEl, init: { mode: string }) { if (init.mode === 'open') this.shadowRoot = {}; return {}; } } };
    const sandbox = { document, location, MutationObserver: FakeMO, Element, Symbol, WeakMap, Math, Object, String };
    return {
      elements, sheets, observers, adoptedStyleSheets, location, document, Element,
      mutate: () => { for (const o of observers) if (!o.disconnected) o.cb(); },
      evaluate: (expr: string) => expr.includes('browsen.dp') ? { result: { value: runInNewContext(expr, sandbox) } } : undefined,
    };
  }

  it('serves unchanged:true from cache without re-reading AX only when probe confirms clean state', async () => {
    const env = makeProbeEnv();
    const input = { localName: 'input', value: 'hello', checked: false, selectedIndex: -1, disabled: false };
    env.elements.push(input);
    env.sheets.push({ disabled: false, href: '', media: { mediaText: '' }, rules: [{ cssText: 'body { color: black; }' }] });
    env.document.activeElement = input;
    const { session, axCalls } = setUp({ nodes: { main: [root('Title'), button(1)] }, evaluate: env.evaluate });
    expect((await api.readPageTree(session, { diff: true })).diff).toBe(false);
    expect(axCalls()).toHaveLength(1);
    const hit = await api.readPageTree(session, { diff: true });
    expect(hit).toMatchObject({ diff: true, unchanged: true, unchangedLines: 1, text: '(no changes since last read)' });
    expect(axCalls()).toHaveLength(1);
  });

  it.each([
    ['mutation observer dirty', (env: ReturnType<typeof makeProbeEnv>) => { env.mutate(); }],
    ['input.value changed', (env: ReturnType<typeof makeProbeEnv>) => { env.elements[0]!.value = 'changed'; }],
    ['checkbox.checked changed', (env: ReturnType<typeof makeProbeEnv>) => { env.elements[1]!.checked = true; }],
    ['select.selectedIndex changed', (env: ReturnType<typeof makeProbeEnv>) => { env.elements[2]!.selectedIndex = 1; }],
    ['select.multiple option changed', (env: ReturnType<typeof makeProbeEnv>) => { env.elements[3]!.options![1]!.selected = true; }],
    ['control disabled changed', (env: ReturnType<typeof makeProbeEnv>) => { env.elements[0]!.disabled = true; }],
    ['activeElement focus changed', (env: ReturnType<typeof makeProbeEnv>) => { env.document.activeElement = env.elements[1]!; }],
    ['iframe added', (env: ReturnType<typeof makeProbeEnv>) => { env.elements.push({ localName: 'iframe' }); }],
    ['frame added', (env: ReturnType<typeof makeProbeEnv>) => { env.elements.push({ localName: 'frame' }); }],
    ['open shadowRoot present', (env: ReturnType<typeof makeProbeEnv>) => { env.elements[0]!.shadowRoot = {}; }],
    ['attachShadow called (closed)', (env: ReturnType<typeof makeProbeEnv>) => { env.Element.prototype.attachShadow.call(env.elements[0]!, { mode: 'closed' }); }],
    ['web component present', (env: ReturnType<typeof makeProbeEnv>) => { env.elements.push({ localName: 'my-widget' }); }],
    ['declarative shadow template present', (env: ReturnType<typeof makeProbeEnv>) => { env.elements.push({ localName: 'template', hasAttribute: (n: string) => n === 'shadowrootmode' }); }],
    ['CSSOM insertRule', (env: ReturnType<typeof makeProbeEnv>) => { env.sheets[0]!.rules!.push({ cssText: '.hide { display: none; }' }); }],
    ['CSSOM rule mutated', (env: ReturnType<typeof makeProbeEnv>) => { env.sheets[0]!.rules![0]!.cssText = 'body { display: none; }'; }],
    ['CSSOM sheet disabled', (env: ReturnType<typeof makeProbeEnv>) => { env.sheets[0]!.disabled = true; }],
    ['CSSOM media changed', (env: ReturnType<typeof makeProbeEnv>) => { env.sheets[0]!.media = { mediaText: 'print' }; }],
    ['CSSOM cross-origin SecurityError', (env: ReturnType<typeof makeProbeEnv>) => { env.sheets.push({ disabled: false, href: 'https://cdn.other.test/a.css', media: { mediaText: '' }, xorigin: true }); }],
    ['CSSOM > 200 rules', (env: ReturnType<typeof makeProbeEnv>) => { env.sheets[0]!.rules = Array.from({ length: 201 }, (_, i) => ({ cssText: `.c${i}{}` })); }],
    ['adoptedStyleSheets present', (env: ReturnType<typeof makeProbeEnv>) => { env.adoptedStyleSheets.push({}); }],
    ['URL changed (SPA)', (env: ReturnType<typeof makeProbeEnv>) => { env.location.href = MAIN.url + 'next'; }],
  ])('invalidates diff cache on %s and performs a real AX read', async (_reason, trigger) => {
    const env = makeProbeEnv();
    const textInput = { localName: 'input', value: 'a', checked: false, selectedIndex: -1, disabled: false };
    const checkbox = { localName: 'input', value: 'on', checked: false, selectedIndex: -1, disabled: false };
    const select = { localName: 'select', value: 'x', selectedIndex: 0, disabled: false };
    const multi = { localName: 'select', value: 'x', selectedIndex: 0, disabled: false, multiple: true, options: [{ selected: true }, { selected: false }] };
    env.elements.push(textInput, checkbox, select, multi);
    env.sheets.push({ disabled: false, href: '', media: { mediaText: '' }, rules: [{ cssText: 'body { color: black; }' }] });
    env.document.activeElement = textInput;
    const { session, axCalls } = setUp({ nodes: { main: [root('Title'), button(1)] }, evaluate: env.evaluate });
    expect((await api.readPageTree(session, { diff: true })).diff).toBe(false);
    expect(axCalls()).toHaveLength(1);
    trigger(env);
    await api.readPageTree(session, { diff: true });
    expect(axCalls()).toHaveLength(2);
  });

  it('invalidates diff cache when the probe throws or returns invalid data or session.navs changes', async () => {
    const env = makeProbeEnv();
    env.elements.push({ localName: 'input', value: 'a', checked: false, selectedIndex: -1, disabled: false });
    let failProbe = false;
    const { session, axCalls } = setUp({
      nodes: { main: [root('Title'), button(1)] },
      evaluate: expr => failProbe ? (() => { throw new Error('Eval failed'); })() : env.evaluate(expr),
    });
    expect((await api.readPageTree(session, { diff: true })).diff).toBe(false);
    expect(axCalls()).toHaveLength(1);
    failProbe = true;
    await api.readPageTree(session, { diff: true });
    expect(axCalls()).toHaveLength(2);
    failProbe = false;
    await api.readPageTree(session, { diff: true });
    expect(axCalls()).toHaveLength(3);
    session.navs = 99;
    await api.readPageTree(session, { diff: true });
    expect(axCalls()).toHaveLength(4);
  });
});
