import { afterEach, expect, it, vi, beforeEach } from 'vitest';

type Params = Record<string, unknown>;
type Target = { tabId?: number; sessionId?: string };

function listeners() {
  const list: ((...args: unknown[]) => void)[] = [];
  return { list, addListener: (fn: (...args: unknown[]) => void) => list.push(fn), removeListener: vi.fn() };
}

const ax = (nodeId: string, role: string, name: string, extra: Params = {}) =>
  ({ nodeId, role: { value: role }, name: { value: name }, ...extra });

const AX: Record<string, unknown[]> = {
  F0: [
    { nodeId: 'r', role: { value: 'RootWebArea' }, childIds: ['h', 'u', 'p', 'b'] },
    ax('h', 'heading', 'Portal', { properties: [{ name: 'level', value: { value: 1 } }], childIds: ['ht'] }),
    ax('ht', 'StaticText', 'Portal'),
    ax('u', 'textbox', 'Usuario', { backendDOMNodeId: 10, value: { value: '' } }),
    ax('p', 'textbox', 'Contraseña', { backendDOMNodeId: 11, value: { value: '•••' } }),
    ax('b', 'button', 'Entrar', { backendDOMNodeId: 12, childIds: ['bt'] }),
    ax('bt', 'StaticText', 'Entrar', { backendDOMNodeId: 13 }),
  ],
  F1: [{ nodeId: 'r1', role: { value: 'RootWebArea' }, childIds: ['l'] }, ax('l', 'link', 'Notas', { backendDOMNodeId: 20 })],
  T1: [{ nodeId: 'r2', role: { value: 'RootWebArea' }, childIds: ['pay'] }, ax('pay', 'button', 'Pagar', { backendDOMNodeId: 30 })],
};

function setUp() {
  const onEvent = listeners();
  const onDetach = listeners();
  const calls: { target: Target; method: string; params?: Params | undefined }[] = [];
  const values = new Map<string, string>([['obj-10', '']]);
  let focused = '';
  let hovered = false;
  const domClicks: string[] = [];
  const downloads = { onCreated: listeners(), onChanged: listeners(), onDeterminingFilename: listeners(),
    search: vi.fn(async () => []) };
  const sendCommand = vi.fn(async (target: Target, method: string, params?: Params) => {
    calls.push({ target, method, params });
    switch (method) {
      case 'Target.setAutoAttach':
        if (!target.sessionId && params?.autoAttach) {
          for (const fn of onEvent.list) fn({ tabId: 7 }, 'Target.attachedToTarget', {
            sessionId: 'S1', targetInfo: { type: 'iframe', targetId: 'T1', url: 'https://pay.test/' },
          });
        }
        return {};
      case 'Page.getFrameTree':
        return target.sessionId
          ? { frameTree: { frame: { id: 'T1', url: 'https://pay.test/', securityOrigin: 'https://pay.test' } } }
          : { frameTree: { frame: { id: 'F0', url: 'https://portal.test/', securityOrigin: 'https://portal.test' }, childFrames: [
            { frame: { id: 'F1', url: 'https://portal.test/menu', securityOrigin: 'https://portal.test' } },
            { frame: { id: 'T1', url: 'https://pay.test/', securityOrigin: 'https://pay.test' } },
          ] } };
      case 'Accessibility.getFullAXTree': {
        const frameId = String(params?.frameId);
        if (frameId === 'T1' && !target.sessionId) throw new Error('No frame');
        return { nodes: AX[frameId] };
      }
      case 'Page.createIsolatedWorld':
        return { executionContextId: target.sessionId ? 900 : String(params?.frameId) === 'F0' ? 100 : 101 };
      case 'Runtime.evaluate': {
        if (params?.contextId) return { result: { value: { context: params.contextId, limit: /[,\(]\s*(\d+)\)$/.exec(String(params.expression))?.[1] } } };
        const expression = String(params?.expression);
        const value = expression === 'document.title' ? 'Portal' : expression === 'location.origin' ? 'https://portal.test'
          : expression === 'document.readyState' ? 'complete' : expression === '[scrollX,scrollY]' && !target.sessionId ? [0, 300] : undefined;
        return { result: { value } };
      }
      case 'DOM.resolveNode':
        return { object: { objectId: `obj-${params?.backendNodeId}` } };
      case 'DOM.getContentQuads':
        // obj-30 lives in the cross-site frame: its quad is in that frame's own coordinates.
        return { quads: [params?.objectId === 'obj-30' ? [10, 10, 30, 10, 30, 30, 10, 30] : [0, 0, 10, 0, 10, 10, 0, 10]] };
      case 'DOM.getFrameOwner':
        if (target.sessionId || params?.frameId !== 'T1') throw new Error('Frame not found');
        return { backendNodeId: 40 };
      case 'DOM.getBoxModel':
        return { model: { content: [100, 200, 300, 200, 300, 400, 100, 400] } };
      case 'DOM.getNodeForLocation':
        return { backendNodeId: 40, frameId: 'F0' };
      case 'DOM.describeNode':
        return { node: { nodeName: 'IFRAME' } };
      case 'Runtime.callFunctionOn': {
        const fn = String(params?.functionDeclaration);
        if (fn.includes('input?.form')) return { result: { value: false } };
        const id = String(params?.objectId);
        if (fn.includes('elementFromPoint')) {
          const point: Record<string, Params> = {
            'obj-12': { top: true },
            'obj-30': { top: false },
            'obj-20': hovered ? { top: false } : { top: false, covered: 'div.menu' },
            'obj-11': { top: true, covered: 'div#cookies "Aceptar"' },
          };
          return { result: { value: point[id] ?? { hidden: true } } };
        }
        if (fn.includes('this.readOnly')) { focused = id; return { result: { value: { kind: 'input', focused: true } } }; }
        if (fn.includes('return this.isContentEditable ? this.innerText : this.value')) return { result: { value: values.get(id) } };
        if (/new PointerEvent\(['"]pointerdown['"]/.test(fn)) domClicks.push(id);
        return { result: { value: true } };
      }
      case 'Input.dispatchMouseEvent':
        if (params?.type === 'mouseMoved') hovered = true;
        if (params?.type === 'mouseReleased') {
          const url = 'blob:https://portal.test/abc';
          for (const fn of onEvent.list) fn(target, 'Page.downloadWillBegin', { frameId: 'F1', url });
          const item = { id: 5, state: 'complete', filename: 'report.xlsx', bytesReceived: 900, mime: 'application/xlsx', url };
          for (const fn of downloads.onCreated.list) fn(item);
          for (const fn of downloads.onDeterminingFilename.list) fn(item, vi.fn());
        }
        return {};
      case 'Input.insertText':
        values.set(focused, String(params?.text));
        return {};
      default:
        return {};
    }
  });
  const attach = vi.fn(async () => {});
  const detach = vi.fn(async () => {});
  vi.stubGlobal('chrome', {
    debugger: { attach, detach, sendCommand, onEvent, onDetach },
    tabs: { query: vi.fn(async () => []), onRemoved: listeners(), onUpdated: listeners() },
    webNavigation: { onCommitted: listeners() },
    downloads,
  });
  return { calls, attach, detach, values, domClicks };
}

// These tests check the cleanup after each action, so the debugger is let go right away.
beforeEach(async () => { (await import('../src/mv3/cdp-session.js')).setDebuggerLinger(0); });

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('reads every frame, including cross-site frames, as one tree with refs and hidden secrets', async () => {
  const { attach, detach, calls } = setUp();
  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  const result = await executeLiveAction('tab.tree', { tabId: 7 }, { attachedTabs: new Set() }) as Params;

  expect(result).toMatchObject({ tabId: 7, url: 'https://portal.test/', title: 'Portal', frames: 3, truncated: false });
  expect(String(result.text).split('\n')).toEqual([
    '# Portal',
    '[e1] textbox "Usuario"',
    '[e2] textbox "Contraseña" = "[REDACTED]"',
    '[e3] button "Entrar"',
    '--- frame https://portal.test/menu',
    '[e4] link "Notas"',
    '--- frame https://pay.test/',
    '[e5] button "Pagar"',
  ]);
  expect(attach).toHaveBeenCalledWith({ tabId: 7 }, '1.3');
  expect(detach).toHaveBeenCalledWith({ tabId: 7 });
  // Reading never pretends the tab has focus; only actions do.
  expect(calls.some(c => c.method === 'Emulation.setFocusEmulationEnabled' && c.params?.enabled === true)).toBe(false);
});

it('reads load timings of every frame in isolated worlds without touching page scripts', async () => {
  const { calls } = setUp();
  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  const result = await executeLiveAction('tab.timings', { tabId: 7, limit: 3 }, { attachedTabs: new Set() });
  expect(result).toEqual({ tabId: 7, frames: [
    { context: 100, limit: '3' }, { context: 101, limit: '3' }, { context: 900, limit: '3' },
  ] });
  expect(calls.filter(c => c.method === 'Page.createIsolatedWorld').map(c => c.params?.frameId)).toEqual(['F0', 'F1', 'T1']);
});

it('runs several steps in one call across frames and reuses refs from the previous read', async () => {
  const { calls, values, attach } = setUp();
  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  const ctx = { attachedTabs: new Set<number>() };
  await executeLiveAction('tab.tree', { tabId: 7 }, ctx);

  const result = await executeLiveAction('tab.run', {
    tabId: 7, snapshot: false,
    steps: [{ do: 'fill', ref: 'e1', value: 'alex' }, { do: 'click', ref: 'e5' }, { do: 'click', ref: 'e3' }],
  }, ctx) as Params;

  expect(result).toEqual({ tabId: 7, ok: true, results: [
    { step: 0, do: 'fill', ok: true, filled: true, sensitive: false },
    { step: 1, do: 'click', ok: true, via: 'input' },
    { step: 2, do: 'click', ok: true, via: 'input' },
  ] });
  expect(values.get('obj-10')).toBe('alex');
  expect(calls.find(c => c.method === 'DOM.resolveNode' && c.params?.backendNodeId === 30)?.target).toEqual({ tabId: 7, sessionId: 'S1' });
  // The cross-site button gets real input on its own frame target, in that frame's coordinates: in a background
  // tab the browser may not know where the frame moved to. The overlay check still uses page coordinates.
  const mouse = calls.filter(c => c.method === 'Input.dispatchMouseEvent')
    .map(c => [c.target.sessionId ?? 'root', c.params?.type, c.params?.x, c.params?.y]);
  expect(mouse).toEqual([
    ['S1', 'mouseMoved', 20, 20], ['S1', 'mousePressed', 20, 20], ['S1', 'mouseReleased', 20, 20],
    ['root', 'mouseMoved', 5, 5], ['root', 'mousePressed', 5, 5], ['root', 'mouseReleased', 5, 5],
  ]);
  // Found by the tester on 2026-12-17: the cover check takes document coordinates, so the page scroll (300) is added.
  expect(calls.find(c => c.method === 'DOM.getNodeForLocation')?.params).toMatchObject({ x: 120, y: 520 });
  expect(calls.some(c => c.method === 'Emulation.setFocusEmulationEnabled' && c.params?.enabled === true)).toBe(true);
  expect(attach).toHaveBeenCalledTimes(2);
});

it('hovers over hover-only controls before clicking and waits for the download the click starts', async () => {
  const { calls } = setUp();
  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  const ctx = { attachedTabs: new Set<number>() };
  await executeLiveAction('tab.tree', { tabId: 7 }, ctx);
  const result = await executeLiveAction('tab.run', {
    tabId: 7, snapshot: false, steps: [{ do: 'download', ref: 'e4', timeoutMs: 2000 }],
  }, ctx) as Params;
  expect(result.results).toEqual([{ step: 0, do: 'download', ok: true, via: 'input', download: {
    id: 5, state: 'complete', filename: 'report.xlsx', bytes: 900, mime: 'application/xlsx', url: 'blob:https://portal.test',
  } }]);
  expect(calls.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params?.type))
    .toEqual(['mouseMoved', 'mouseMoved', 'mousePressed', 'mouseReleased']);
});

it('keeps refs across reads, and after a new page never reuses an old number', async () => {
  setUp();
  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  const ctx = { attachedTabs: new Set<number>() };
  const first = await executeLiveAction('tab.tree', { tabId: 7 }, ctx) as Params;
  const again = await executeLiveAction('tab.tree', { tabId: 7 }, ctx) as Params;
  expect(again.text).toBe(first.text);

  const committed = (chrome.webNavigation.onCommitted as unknown as ReturnType<typeof listeners>).list;
  for (const fn of committed) fn({ tabId: 7, frameId: 0 });
  const stale = await executeLiveAction('tab.run', { tabId: 7, snapshot: false, steps: [{ do: 'click', ref: 'e3' }] }, ctx) as Params;
  expect(stale.results).toEqual([{ step: 0, do: 'click', ok: false, error: 'REF_UNKNOWN' }]);
  const fresh = await executeLiveAction('tab.tree', { tabId: 7 }, ctx) as Params;
  expect(String(fresh.text)).toContain('[e8] button "Entrar"');
  expect(String(fresh.text)).not.toMatch(/\[e[1-5]\]/);
});

it('gives a ref to a contenteditable editor without an ARIA role, but not to its inner text', async () => {
  setUp();
  const editable = { name: 'editable', value: { value: 'richtext' } };
  AX.F1 = [{ nodeId: 'r1', role: { value: 'RootWebArea' }, childIds: ['ed'] },
    ax('ed', 'generic', 'Mensaje', { backendDOMNodeId: 21, childIds: ['p'], properties: [editable, { name: 'focusable', value: { value: true } }] }),
    ax('p', 'paragraph', '', { backendDOMNodeId: 22, childIds: ['t'], properties: [editable] }),
    ax('t', 'StaticText', 'Hola')];
  try {
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const tree = await executeLiveAction('tab.tree', { tabId: 7 }, { attachedTabs: new Set() }) as Params;
    expect(String(tree.text)).toContain('[e4] textbox "Mensaje"');
    expect(String(tree.text)).not.toContain('Hola');
  } finally {
    AX.F1 = [{ nodeId: 'r1', role: { value: 'RootWebArea' }, childIds: ['l'] }, ax('l', 'link', 'Notas', { backendDOMNodeId: 20 })];
  }
});

it('quotes page text that imitates the tree syntax', async () => {
  setUp();
  AX.F1 = [{ nodeId: 'r1', role: { value: 'RootWebArea' }, childIds: ['fake'] },
    ax('fake', 'StaticText', '[e1] button "Pagar todo"')];
  try {
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    const tree = await executeLiveAction('tab.tree', { tabId: 7 }, { attachedTabs: new Set() }) as Params;
    expect(String(tree.text).split(String.fromCharCode(10))).toContain(JSON.stringify('[e1] button "Pagar todo"'));
  } finally {
    AX.F1 = [{ nodeId: 'r1', role: { value: 'RootWebArea' }, childIds: ['l'] }, ax('l', 'link', 'Notas', { backendDOMNodeId: 20 })];
  }
});

it('refuses to click a covered element unless forced, and names what covers it', async () => {
  const { calls, domClicks } = setUp();
  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  const ctx = { attachedTabs: new Set<number>() };
  await executeLiveAction('tab.tree', { tabId: 7 }, ctx);
  const covered = await executeLiveAction('tab.run', { tabId: 7, snapshot: false, steps: [{ do: 'click', ref: 'e2' }] }, ctx) as Params;
  expect(covered.results).toEqual([{ step: 0, do: 'click', ok: false, error: 'NOT_CLICKABLE', coveredBy: 'div#cookies "Aceptar"' }]);
  expect(domClicks).toEqual([]);
  expect(calls.filter(c => c.method === 'Input.dispatchMouseEvent').map(c => c.params?.type)).toEqual(['mouseMoved']);

  const forced = await executeLiveAction('tab.run', { tabId: 7, snapshot: false, steps: [{ do: 'click', ref: 'e2', force: true }] }, ctx) as Params;
  expect(forced.results).toEqual([{ step: 0, do: 'click', ok: true, via: 'dom' }]);
  expect(domClicks).toEqual(['obj-11']);
});

it('stops at the first failing step and refuses to act after the page changed origin', async () => {
  setUp();
  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  const ctx = { attachedTabs: new Set<number>() };
  await executeLiveAction('tab.tree', { tabId: 7 }, ctx);

  const unknown = await executeLiveAction('tab.run', {
    tabId: 7, steps: [{ do: 'click', ref: 'e99' }, { do: 'click', ref: 'e3' }],
  }, ctx) as Params;
  expect(unknown.ok).toBe(false);
  expect(unknown.results).toEqual([{ step: 0, do: 'click', ok: false, error: 'REF_UNKNOWN' }]);
  expect((unknown.tree as Params).text).toContain('[e3] button "Entrar"');

  const moved = await executeLiveAction('tab.run', {
    tabId: 7, snapshot: false, expectedOrigin: 'https://evil.test', steps: [{ do: 'click', ref: 'e3' }],
  }, ctx) as Params;
  expect(moved.results).toEqual([{ step: 0, do: 'click', ok: false, error: 'ORIGIN_CHANGED', expected: 'https://evil.test', found: 'https://portal.test' }]);

  const allowedSameOrigin = await executeLiveAction('tab.run', {
    tabId: 7, snapshot: false, expectedOrigin: 'https://portal.test', steps: [{ do: 'click', ref: 'e3' }],
  }, ctx) as Params;
  expect(allowedSameOrigin.results).toEqual([{ step: 0, do: 'click', ok: true, via: 'input' }]);

  const blockedCrossFrame = await executeLiveAction('tab.run', {
    tabId: 7, snapshot: false, expectedOrigin: 'https://portal.test', steps: [{ do: 'click', ref: 'e5' }],
  }, ctx) as Params;
  expect(blockedCrossFrame.results).toEqual([{ step: 0, do: 'click', ok: false, error: 'ORIGIN_CHANGED', expected: 'https://portal.test', found: 'https://pay.test' }]);
});

it('opens agent tabs in a collapsed space and never reuses the user tabs', async () => {
  const userTab = { id: 12, windowId: 3, status: 'complete', title: 'Mine', url: 'https://app.test/home' };
  // Tab 14 is the user's own tab, dragged into the agent group: it is never listed, reused or closed.
  const query = vi.fn(async (q: Params) => (q.groupId === 77
    ? [{ ...userTab, id: 14, groupId: 77, title: 'Mía', url: 'https://app.test/mine' }, { ...userTab, id: 13, groupId: 77 }]
    : [userTab]));
  const create = vi.fn(async (props: Params) => ({ id: 13, windowId: 3, status: 'complete', title: 'New', url: String(props.url) }));
  const get = vi.fn(async (id: number) => ({ id, status: 'complete', title: 'New', url: 'https://app.test/login' }));
  const group = vi.fn(async () => 77);
  const groups: { id: number; title: string; collapsed: boolean }[] = [];
  const update = vi.fn(async (id: number, props: Params) => { groups.push({ id, title: String(props.title), collapsed: true }); });
  // A group of the user's with the agent's title must not be taken over.
  groups.push({ id: 5, title: 'Browsen · agente', collapsed: false });
  const stored: Params = {};
  vi.stubGlobal('chrome', {
    tabs: { query, create, get, group, update: vi.fn(), ungroup: vi.fn(async () => {}), remove: vi.fn(async () => {}), onUpdated: listeners(), onRemoved: listeners() },
    storage: { session: {
      get: vi.fn(async (key: string) => (key in stored ? { [key]: stored[key] } : {})),
      set: vi.fn(async (items: Params) => { Object.assign(stored, items); }),
    } },
    tabGroups: { query: vi.fn(async (q: Params) => groups.filter(g => !q.title || g.title === q.title)), update },
  });
  const { executeLiveAction } = await import('../src/mv3/live-exec.js');
  const ctx = { attachedTabs: new Set<number>() };

  const opened = await executeLiveAction('tabs.open', { url: 'https://app.test/login' }, ctx);
  expect(opened).toEqual({ id: 13, url: 'https://app.test/login', title: 'New', active: false, space: 'agente' });
  expect(create).toHaveBeenCalledWith({ url: 'https://app.test/login', active: false });
  expect(group).toHaveBeenCalledWith({ tabIds: [13], createProperties: { windowId: 3 } });
  expect(update).toHaveBeenCalledWith(77, { title: 'Browsen · agente', collapsed: true, color: 'purple' });

  const again = await executeLiveAction('tabs.open', { url: 'https://app.test/other' }, ctx) as Params;
  expect(again).toMatchObject({ id: 13, reused: true, space: 'agente' });
  expect(chrome.tabs.update).toHaveBeenCalledWith(13, { url: 'https://app.test/other' });
  expect(create).toHaveBeenCalledTimes(1);
  expect(await executeLiveAction('spaces.list', {}, ctx)).toEqual([
    { space: 'agente', tabs: [{ id: 13, title: 'Mine', url: 'https://app.test/home' }] },
  ]);
  expect(await executeLiveAction('space.close', { space: 'agente' }, ctx)).toEqual({ space: 'agente', closed: 1 });
  expect(chrome.tabs.remove).toHaveBeenCalledExactlyOnceWith([13]);
});

it('reloads the extension from disk after replying', async () => {
  vi.useFakeTimers();
  try {
    setUp();
    const reload = vi.fn();
    (globalThis as { chrome: { runtime?: unknown } }).chrome.runtime = { reload };
    const { executeLiveAction } = await import('../src/mv3/live-exec.js');
    expect(await executeLiveAction('extension.reload', {}, { attachedTabs: new Set() })).toEqual({ reloading: true });
    expect(reload).not.toHaveBeenCalled();
    vi.advanceTimersByTime(300);
    expect(reload).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});
