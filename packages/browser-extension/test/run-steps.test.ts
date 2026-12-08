import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { checkContext, withTabSession, type TabSession } from '../src/mv3/cdp-session.js';
import { findElement, invalidateTreeCache } from '../src/mv3/page-tree.js';
import { parseKey, runSteps } from '../src/mv3/run-steps.js';

vi.mock('../src/mv3/page-tree.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/mv3/page-tree.js')>(),
  lookupRef: (_tabId: number, ref: string) => {
    const backendNodeId = Number(ref.slice(1));
    return { frameKey: backendNodeId >= 5 ? 'F1' : '', frameId: backendNodeId >= 5 ? 'F1' : 'F0',
      backendNodeId, ...(backendNodeId === 7 ? { loaderId: 'old-loader' } : {}) };
  },
  readPageTree: vi.fn(async () => ({ text: 'tree' })),
  findElement: vi.fn(),
  invalidateTreeCache: vi.fn(),
}));

type Params = Record<string, unknown>;

/** A page with one element per ref: e1 a plain input, e2 a rich editor, e3 a disabled input, e4 an editor that cannot take focus. */
function setUp(ctx: { signal?: AbortSignal; deadline?: number; tabId?: number } = {}) {
  const root = { tabId: ctx.tabId ?? 7 };
  const child = { ...root, sessionId: 'S1' };
  const session: TabSession = {
    tabId: root.tabId, root, target: key => key ? child : root,
    children: new Map([['F1', { targetId: 'F1', sessionId: 'S1', url: 'https://frame.test/' }]]),
    check: () => checkContext(ctx), remaining: () => Infinity,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    inflight: new Map(), networkTracked: false, loading: false,
  };
  const values = new Map<string, string>([['obj-1', ''], ['obj-2', 'old text'], ['obj-4', '']]);
  let focused = '';
  let editorDropsText = false;
  const sendCommand = vi.fn(async (target: unknown, method: string, params: Params = {}): Promise<unknown> => {
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: { frame: target === child
          ? { id: 'F1', securityOrigin: 'https://frame.test' }
          : { id: 'F0', securityOrigin: 'https://app.test' } } };
      case 'DOM.resolveNode':
        return { object: { objectId: `obj-${params.backendNodeId}` } };
      case 'Runtime.evaluate':
        if (String(params.expression).includes('a=document.activeElement')) return { result: { objectId: focused || 'body' } };
        return { result: { value: String(params.expression) === 'location.origin' ? 'https://app.test' : undefined } };
      case 'Runtime.callFunctionOn': {
        const fn = String(params.functionDeclaration);
        const id = String(params.objectId);
        if (fn.includes('input?.form')) return { result: { value: false } };
        if (fn.includes('this.readOnly')) {
          const kind = { 'obj-1': 'input', 'obj-2': 'editable', 'obj-3': 'locked', 'obj-4': 'editable', 'obj-5': 'input', 'obj-6': 'editable' }[id];
          if (id !== 'obj-4') focused = id;
          return { result: { value: { kind, focused: id === focused } } };
        }
        if (fn.includes('this.isContentEditable ? this.innerText : this.value')) return { result: { value: values.get(id) } };
        if (/execCommand\(['"]delete['"]\)/.test(fn)) { values.set(id, ''); return { result: { value: true } }; }
        if (fn.includes('setter.call')) throw new Error('A rich editor must never be written by hand');
        return { result: { value: true } };
      }
      case 'Input.insertText':
        // A real editor replaces the selected text with what is typed.
        if (!editorDropsText) values.set(focused, String(params.text));
        return {};
      default:
        return {};
    }
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand } });
  return { session, child, sendCommand, values, dropText: () => { editorDropsText = true; } };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('rejects a ref from an earlier loader before resolving its reused backend ID', async () => {
  const { session, sendCommand } = setUp();
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'press', key: 'Enter', ref: 'e7' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'REF_STALE' }] });
  expect(sendCommand.mock.calls.some(([, method]) => method === 'DOM.resolveNode')).toBe(false);
});

it('rechecks cancellation after focusing and before typing', async () => {
  const controller = new AbortController();
  const { session, sendCommand } = setUp({ signal: controller.signal });
  const dispatch = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    const result = await dispatch(target, method, params);
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('this.readOnly')) controller.abort();
    return result;
  });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'fill', value: 'sample', ref: 'e1' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'CANCELLED' }] });
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.insertText')).toBe(false);
});

const keyEvents = (sendCommand: ReturnType<typeof vi.fn>) =>
  sendCommand.mock.calls.filter(([, method]) => method === 'Input.dispatchKeyEvent').map(([, , params]) => params);

function pointerPage(ctx?: Parameters<typeof setUp>[0]) {
  const setup = setUp(ctx);
  const { sendCommand } = setup;
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    const isSource = params?.objectId === 'obj-1';
    const [x, y] = isSource ? [10, 20] : [70, 50];
    if (method === 'Runtime.callFunctionOn') {
      const drag = (params?.arguments as { value: unknown }[])[0]?.value;
      return { result: { value: drag === 'scroll' ? undefined : { x, y, top: true } } };
    }
    if (method === 'DOM.getContentQuads') return { quads: [[x - 5, y - 5, x + 5, y - 5, x + 5, y + 5, x - 5, y + 5]] };
    return original(target, method, params);
  });
  return setup;
}

const mouseEvents = (sendCommand: ReturnType<typeof pointerPage>['sendCommand']) =>
  sendCommand.mock.calls.flatMap(([, method, params]) => method === 'Input.dispatchMouseEvent' ? [params!] : []);

it('marks a scheduled form click as delicate and blocks it in read-only mode', async () => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('input?.form')) {
      return { result: { value: true } };
    }
    return original(target, method, params);
  });
  let level = 'ask_all';
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: level }) } } });
  const args = { steps: [{ do: 'click', ref: 'e1' }], snapshot: false, __daemon: { approval: 'schedule' } };
  await expect(runSteps(session, args)).resolves.toMatchObject({
    ok: true, results: [{ delicate: true, approvedBy: 'schedule' }],
  });
  sendCommand.mockClear();
  level = 'read_only';
  await expect(runSteps(session, args)).resolves.toMatchObject({
    ok: false, results: [{ error: 'ACTION_NOT_ALLOWED', hint: expect.any(String) }],
  });
  expect(mouseEvents(sendCommand)).toEqual([]);
});

function dropdown({
  names = ['Nueva York', 'York'],
  link,
  commit = 'text',
  revealAfter = 0,
}: {
  names?: string[];
  link?: 'aria-controls' | 'aria-owns';
  commit?: 'text' | 'value' | 'active' | 'none';
  revealAfter?: number;
} = {}) {
  const setup = pointerPage();
  const { sendCommand } = setup;
  const original = sendCommand.getMockImplementation()!;
  const popup = { checkVisibility: () => opened && ++samples > revealAfter };
  const unrelated = { checkVisibility: () => true };
  const children = names.map((name, i) => ({
    id: `option-${i}`, innerText: name, isConnected: true,
    checkVisibility: () => true, getClientRects: () => [{ width: 10, height: 10 }],
    getAttribute: (): null => null,
  }));
  const doc = {
    querySelectorAll: () => link ? [unrelated] : [unrelated, popup],
    getElementById: (id: string) => id === 'portal' ? popup : null,
  };
  const control = {
    id: 'control', innerText: 'Old choice', value: '', isConnected: true, ownerDocument: doc,
    getRootNode: () => doc,
    getAttribute: (key: string): string | null => key === link ? 'portal' : key === 'aria-activedescendant' ? active : null,
  };
  let active: string | null = null;
  let opened = false;
  let samples = 0;
  let stored: unknown;
  let sampled: unknown[] = [];
  let selected: typeof children[number] | undefined;
  sendCommand.mockImplementation(async (target, method, params) => {
    const id = String(params?.objectId);
    const optionEl = children[Number(id.replace('obj-', '')) - 10];
    const el = optionEl ?? control;
    if (method === 'DOM.getFrameOwner') return { backendNodeId: 99 };
    if (method === 'DOM.getBoxModel') return { model: { content: [0, 0] } };
    if (method === 'Runtime.callFunctionOn') {
      const source = String(params?.functionDeclaration);
      if (source.includes('querySelectorAll')) {
        const scan = runInNewContext(`(${source})`);
        if (!(params?.arguments as unknown[])?.length) {
          stored = scan.call(el);
          return { result: { objectId: 'baseline' } };
        }
        sampled = scan.call(el, stored);
        return { result: { objectId: 'sample' } };
      }
      if (source.includes('this.isConnected')) {
        const result = runInNewContext(`(${source})`).apply(el, (params?.arguments as { value: unknown }[]).map(arg => arg.value));
        return { result: { value: result } };
      }
      if (source.includes('elementFromPoint') && optionEl) selected = optionEl;
    }
    if (method === 'Runtime.getProperties') {
      return { result: sampled.map((el, i) => ({ name: String(i), value: { objectId: el === popup ? 'portal' : 'unrelated' } })) };
    }
    if (method === 'Accessibility.queryAXTree') {
      expect(id).toBe('portal');
      return { nodes: children.map((child, i) => ({
        backendDOMNodeId: 10 + i, role: { value: ['option', 'menuitem', 'menuitemradio', 'gridcell', 'treeitem'][i % 5] },
        name: { value: child.innerText },
      })) };
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      opened = true;
      if (selected && commit === 'text') control.innerText = selected.innerText;
      if (selected && commit === 'value') control.value = selected.innerText;
      if (selected && commit === 'active') active = selected.id;
    }
    return original(target, method, params);
  });
  return setup;
}

it.each([
  [undefined, 'text', 'york', 'York', 'e1'],
  ['aria-controls', 'value', 'nueva', 'Nueva York', 'e1'],
  ['aria-owns', 'active', 'york', 'York', 'e5'],
] as const)('chooses by accessible name via %s and verifies %s', async (link, commit, option, selected, ref) => {
  vi.useFakeTimers();
  const { session, sendCommand, child } = dropdown({ ...(link && { link }), commit, revealAfter: 1 });
  const find = { role: 'combobox', name: 'City' };
  if (!link) vi.mocked(findElement).mockResolvedValueOnce(ref);
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'choose', ...(link ? { ref } : { find }), option }] });
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ ok: true, results: [{ selected }] });
  expect(mouseEvents(sendCommand).map(event => event.type)).toEqual([
    'mouseMoved', 'mousePressed', 'mouseReleased', 'mouseMoved', 'mousePressed', 'mouseReleased',
  ]);
  if (ref === 'e5') {
    expect(sendCommand).toHaveBeenCalledWith(child, 'Accessibility.queryAXTree', { objectId: 'portal' });
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Input.dispatchMouseEvent').every(([target]) => target === child)).toBe(true);
  }
});

it('rechecks expectedOrigin before clicking a dropdown option', async () => {
  const { session, sendCommand } = dropdown();
  const original = sendCommand.getMockImplementation()!;
  let opened = false;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.getFrameTree' && opened) {
      return { frameTree: { frame: { id: 'F0', securityOrigin: 'https://other.test' } } };
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') opened = true;
    return original(target, method, params);
  });
  await expect(runSteps(session, { snapshot: false, expectedOrigin: 'https://app.test', steps: [
    { do: 'choose', ref: 'e1', option: 'York' },
  ] })).resolves.toMatchObject({ ok: false, results: [{ error: 'ORIGIN_CHANGED' }] });
  expect(mouseEvents(sendCommand).filter(event => event.type === 'mousePressed')).toHaveLength(1);
});

it.each([
  ['york', 'OPTION_AMBIGUOUS'],
  ['london', 'OPTION_NOT_FOUND'],
])('returns at most 20 visible names for an unsuccessful choice of %s', async (option, error) => {
  const names = Array.from({ length: 22 }, (_, i) => `York ${i}`);
  const { session, sendCommand } = dropdown({ names });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e1', option }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error, options: names.slice(0, 20) }] });
  expect(mouseEvents(sendCommand).filter(event => event.type === 'mousePressed')).toHaveLength(1);
});

it.each([
  [{ revealAfter: Infinity }, 'OPTION_NOT_FOUND', 3000],
  [{ commit: 'none' } as const, 'CHOOSE_FAILED', 1000],
] as const)('fails an unconfirmed choose with %j at its deadline', async (settings, error, duration) => {
  vi.useFakeTimers();
  const { session } = dropdown(settings);
  const start = Date.now();
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e1', option: 'York' }] });
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ ok: false, results: [{ error }] });
  expect(Date.now() - start).toBe(duration);
});

it.each([
  ['visible', {}, undefined],
  ['hidden', { isConnected: false }, undefined],
  ['hidden', { checkVisibility: () => false }, 'Pend'],
  ['enabled', {}, undefined],
  ['disabled', { closest: () => ({}) }, undefined],
  ['checked', { getAttribute: (): string => 'true' }, undefined],
  ['unchecked', { getAttribute: (): string => 'false' }, undefined],
] as const)('waits for a ref to be %s', async (state, overrides, valueContains) => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  const el = {
    isConnected: true, value: 'Pending', checkVisibility: () => true,
    getClientRects: () => [{ width: 10, height: 10 }], matches: () => false,
    closest: () => null, getAttribute: () => null, ...overrides,
  };
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method !== 'Runtime.callFunctionOn') return original(target, method, params);
    const value = runInNewContext(`(${String(params?.functionDeclaration)})`).apply(
      el, (params?.arguments as { value: unknown }[]).map(arg => arg.value),
    );
    return { result: { value } };
  });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'wait', ref: 'e1', state, valueContains }] }))
    .resolves.toMatchObject({ ok: true, results: [{ matched: true, ref: 'e1' }] });
});

it.each([
  [{ do: 'press', key: 'Enter' }, 'Input.dispatchKeyEvent', 'keyDown', 'keyUp'],
  [{ do: 'click', ref: 'e1', double: true }, 'Input.dispatchMouseEvent', 'mousePressed', 'mouseReleased'],
] as const)('releases the input when cancelled immediately after %j starts', async (step, method, down, up) => {
  const controller = new AbortController();
  const { session, sendCommand } = pointerPage({ signal: controller.signal });
  const dispatch = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, command, params) => {
    if (command === method && params?.type === down) controller.abort();
    return dispatch(target, command, params);
  });
  await expect(runSteps(session, { snapshot: false, steps: [step] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'CANCELLED' }] });
  const events = sendCommand.mock.calls.flatMap(([, command, params]) =>
    command === method && params?.type !== 'mouseMoved' ? [params?.type] : []);
  expect(events).toEqual([down, up]);
});

it.each([
  ['https://cdn.test/report.pdf', undefined, 'https://cdn.test/report.pdf'],
  ['blob:https://app.test/report-id', undefined, 'blob:https://app.test/report-id'],
  ['https://app.test/start', 'https://cdn.test', 'https://cdn.test/report.pdf'],
])('watches the download from %s with origin override %s', async (href, origin, url) => {
  const { session, sendCommand } = pointerPage();
  const dispatch = sendCommand.getMockImplementation()!;
  const { created, determined, debuggerEvent } = mockDownloadEvents(sendCommand);
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('closest("a[href]')) {
      return { result: { value: href } };
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      debuggerEvent(session.root, 'Page.downloadWillBegin', { frameId: 'F0', url });
      const item = { id: 124, url, filename: 'report.pdf', state: 'complete' } as const;
      created(item);
      determined(item, vi.fn());
    }
    return dispatch(target, method, params);
  });
  await expect(runSteps(session, {
    expectedOrigin: 'https://app.test', snapshot: false, steps: [{ do: 'download', ref: 'e1', origin, timeoutMs: 1000 }],
  })).resolves.toMatchObject({ ok: true, results: [{ download: { id: 124, state: 'complete' } }] });
});

function mockDownloadEvents(sendCommand: ReturnType<typeof setUp>['sendCommand']) {
  const event = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
  const onEvent = event();
  const onCreated = event();
  const onChanged = event();
  const onDeterminingFilename = event();
  const search = vi.fn(async (_query?: object): Promise<unknown[]> => []);
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent },
    downloads: { search, onCreated, onChanged, onDeterminingFilename } });
  return {
    search, onDeterminingFilename, onCreated, onChanged,
    debuggerEvent: (...args: unknown[]) => onEvent.addListener.mock.calls.at(-1)?.[0](...args),
    created: (item: object) => onCreated.addListener.mock.calls.at(-1)?.[0](item),
    determined: (item: object, suggest: ReturnType<typeof vi.fn>) => onDeterminingFilename.addListener.mock.calls.at(-1)?.[0](item, suggest),
    changed: (delta: object) => onChanged.addListener.mock.calls.at(-1)?.[0](delta),
  };
}

it('renames only the clicked download and matches its original name', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 8, 12));
  const { session, sendCommand } = pointerPage();
  const dispatch = sendCommand.getMockImplementation()!;
  const { created, determined, debuggerEvent, changed, search, onDeterminingFilename } = mockDownloadEvents(sendCommand);
  const url = 'https://app.test/reports';
  const emit = (id: number, filename: string, tabId?: number) => {
    if (tabId !== undefined) debuggerEvent({ tabId }, 'Page.downloadWillBegin', { frameId: 'F0', url });
    const item = { id, url, filename, state: 'in_progress' };
    const suggest = vi.fn();
    created(item);
    determined(item, suggest);
    return { item, suggest };
  };
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('closest("a[href]')) {
      return { result: { value: url } };
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      expect(emit(1, 'user-report.pdf', 8).suggest).toHaveBeenCalledExactlyOnceWith();
      expect(emit(2, 'user-report.pdf').suggest).toHaveBeenCalledExactlyOnceWith();
      expect(emit(3, 'other.csv', session.tabId).suggest).toHaveBeenCalledExactlyOnceWith();
      const { item, suggest } = emit(4, 'report.pdf', session.tabId);
      expect(suggest).toHaveBeenCalledExactlyOnceWith({
        filename: 'Browsen/recipe/2026-12-08-invoice.pdf', conflictAction: 'uniquify',
      });
      search.mockResolvedValue([{ ...item, state: 'complete', filename: 'C:/Downloads/Browsen/recipe/2026-12-08-invoice (1).pdf' }]);
      await changed({ id: 4, state: { current: 'complete' } });
    }
    return dispatch(target, method, params);
  });
  await expect(runSteps(session, { snapshot: false, __daemon: { folder: 'recipe' },
    steps: [{ do: 'download', ref: 'e1', saveAs: 'invoice.pdf', nameContains: 'report' }],
  })).resolves.toMatchObject({ ok: true, results: [{ ignored: ['other.csv'], download: {
    id: 4, filename: '2026-12-08-invoice (1).pdf', path: 'Browsen/recipe/2026-12-08-invoice (1).pdf',
  } }] });
  expect(onDeterminingFilename.removeListener).toHaveBeenCalledOnce();
});

it.each([
  ['pdf-data', undefined],
  ['not-supported', 'PDF_UNSUPPORTED'],
  ['A'.repeat(16_000_004), 'PDF_TOO_LARGE'],
])('prints a background PDF or reports the browser or size limit (case %#)', async (data, error) => {
  const { session, sendCommand } = setUp();
  sendCommand.mockImplementation(async (_target, method) => {
    if (method === 'Runtime.evaluate') return { result: { value: { title: 'Report', url: 'https://app.test/report' } } };
    if (method === 'Page.printToPDF' && data === 'not-supported') throw new Error('Printing is not available');
    return { data };
  });
  const sendPdf = vi.fn(() => true);
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'pdf' }] }, sendPdf);
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Page.printToPDF', {
    printBackground: true, paperWidth: 210 / 25.4, paperHeight: 297 / 25.4, preferCSSPageSize: true,
  });
  if (error) {
    expect(result).toMatchObject({ ok: false, results: [{ error }] });
    expect(sendPdf).not.toHaveBeenCalled();
  } else {
    expect(result).toEqual({ ok: true, results: [{ step: 0, do: 'pdf', ok: true }] });
    expect(sendPdf).toHaveBeenCalledExactlyOnceWith(0, { name: 'Report', folder: 'Browsen/app.test', data });
  }
});

it.each([
  [{ button: 'right' }, 'right', 2, 1],
  [{ button: 'middle' }, 'middle', 4, 1],
  [{ double: true }, 'left', 1, 2],
  [{ button: 'right', clickCount: 2, double: true }, 'right', 2, 2],
  [{ clickCount: 2 }, 'left', 1, 2],
])('sends click options %j through CDP', async (options, button, buttons, count) => {
  const { session, sendCommand } = pointerPage();
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1', ...options }] });
  expect(result.results).toEqual([{ step: 0, do: 'click', ok: true, via: 'input' }]);
  const xy = { x: 10, y: 20 };
  expect(mouseEvents(sendCommand)).toEqual([
    { type: 'mouseMoved', ...xy },
    ...Array.from({ length: count }, (_, i) => [
      { type: 'mousePressed', ...xy, button, buttons, clickCount: i + 1 },
      { type: 'mouseReleased', ...xy, button, buttons: 0, clickCount: i + 1 },
    ]).flat(),
  ]);
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Runtime.evaluate')).toBe(false);
});

it.each([
  [{ button: 'right' }, [['contextmenu', 2, 1]]],
  [{ button: 'middle' }, [['auxclick', 1, 1]]],
  [{ double: true, clickCount: 2 }, [['click', 0, 1], ['click', 0, 2], ['dblclick', 0, 2]]],
])('dispatches forced DOM click options %j on the covered element', async (options, expected) => {
  vi.useFakeTimers();
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  class MouseInput {
    constructor(readonly type: string, readonly options: Params) {}
  }
  vi.stubGlobal('MouseEvent', MouseInput);
  vi.stubGlobal('PointerEvent', MouseInput);
  const dispatchEvent = vi.fn<(event: MouseInput) => void>();
  const element = { dispatchEvent, getBoundingClientRect: () => ({ top: 10, left: 10, width: 20, height: 20 }) };
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method !== 'Runtime.callFunctionOn') return original(target, method, params);
    const source = String(params?.functionDeclaration);
    if (source.includes('input?.form')) return { result: { value: false } };
    const value = source.includes('elementFromPoint') ? { top: true, covered: 'div#overlay' }
      : runInNewContext(`(${source})`, { MouseEvent, PointerEvent }).apply(element, (params?.arguments as { value: unknown }[]).map(arg => arg.value));
    return { result: { value } };
  });
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1', force: true, ...options }] });
  await vi.runAllTimersAsync();
  expect((await pending).results).toEqual([{ step: 0, do: 'click', ok: true, via: 'dom' }]);
  expect(dispatchEvent.mock.calls.flatMap(([event]) => /^(pointer|mouse)/.test(event.type) ? []
    : [[event.type, event.options.button, event.options.detail]])).toEqual(expected);
  expect(mouseEvents(sendCommand).map(event => event.type)).toEqual(['mouseMoved']);
});

it.each([
  [{ button: '' }, 'INVALID_BUTTON'],
  [{ button: null }, 'INVALID_BUTTON'],
  [{ button: 'LEFT' }, 'INVALID_BUTTON'],
  [{ clickCount: '2' }, 'INVALID_CLICK_COUNT'],
  [{ clickCount: 0 }, 'INVALID_CLICK_COUNT'],
  [{ clickCount: 3 }, 'INVALID_CLICK_COUNT'],
  [{ double: 1 }, 'INVALID_CLICK_COUNT'],
  [{ double: true, clickCount: 1 }, 'INVALID_CLICK_COUNT'],
  [{ double: false, clickCount: 2 }, 'INVALID_CLICK_COUNT'],
])('rejects invalid click options %j before input', async (options, error) => {
  const { session, sendCommand } = pointerPage();
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1', ...options }] });
  expect(result.results).toEqual([{ step: 0, do: 'click', ok: false, error }]);
  expect(mouseEvents(sendCommand)).toEqual([]);
});

it('drags between refs through interpolated pointer movements and invalidates the tree', async () => {
  const { session, sendCommand } = pointerPage();
  vi.mocked(invalidateTreeCache).mockClear();
  const result = await runSteps(session, { snapshot: false, expectedOrigin: 'https://app.test/', steps: [
    { do: 'drag', ref: 'e1', toRef: 'e2', steps: 3.8 },
  ] });
  expect(result.results).toEqual([{ step: 0, do: 'drag', ok: true, via: 'input' }]);
  expect(mouseEvents(sendCommand)).toEqual([
    { type: 'mouseMoved', x: 10, y: 20, buttons: 0 },
    { type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1 },
    { type: 'mouseMoved', x: 30, y: 30, buttons: 1 },
    { type: 'mouseMoved', x: 50, y: 40, buttons: 1 },
    { type: 'mouseMoved', x: 70, y: 50, buttons: 1 },
    { type: 'mouseReleased', x: 70, y: 50, button: 'left', buttons: 0, clickCount: 1 },
  ]);
  expect(invalidateTreeCache).toHaveBeenCalledExactlyOnceWith(session);
});

it.each([[undefined, 6], [1, 2], [40, 20]])('uses %d as the requested drag move count and sends %d moves', async (steps, count) => {
  const { session, sendCommand } = pointerPage();
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'drag', ref: 'e1', toRef: 'e2', steps }] });
  expect(result.ok).toBe(true);
  expect(mouseEvents(sendCommand).filter(event => event.type === 'mouseMoved' && event.buttons === 1)).toHaveLength(count);
});

it('refuses to resolve a drag without a destination or on a different origin', async () => {
  const { session, sendCommand } = pointerPage();
  const missing = await runSteps(session, { snapshot: false, steps: [{ do: 'drag', ref: 'e1' }] });
  expect(missing.results).toEqual([{ step: 0, do: 'drag', ok: false, error: 'MISSING_TARGET' }]);
  const moved = await runSteps(session, { snapshot: false, expectedOrigin: 'https://other.test', steps: [
    { do: 'drag', ref: 'e1', toRef: 'e2' },
  ] });
  expect(moved.results).toEqual([{ step: 0, do: 'drag', ok: false, error: 'ORIGIN_CHANGED' }]);
  expect(sendCommand.mock.calls.some(([, method]) => method === 'DOM.resolveNode')).toBe(false);
  expect(mouseEvents(sendCommand)).toEqual([]);
});

it.each([
  { do: 'fill', ref: 'e5', value: 'sample' },
  { do: 'select', ref: 'e5', value: 'sample' },
  { do: 'press', ref: 'e5', key: 'Enter' },
  { do: 'click', ref: 'e5', force: true },
  { do: 'check', ref: 'e5', checked: true },
  { do: 'drag', ref: 'e5', toRef: 'e1' },
  { do: 'drag', ref: 'e1', toRef: 'e5' },
])('blocks a cross-origin ref before running $do ($ref)', async step => {
  const { session, sendCommand } = setUp();
  const result = await runSteps(session, { snapshot: false, expectedOrigin: 'https://app.test', steps: [step] });
  expect(result.results).toEqual([{ step: 0, do: step.do, ok: false, error: 'ORIGIN_CHANGED' }]);
  expect(sendCommand.mock.calls.some(([, method]) => method.startsWith('Input.') || method === 'Runtime.callFunctionOn')).toBe(false);
});

it.each(['CANCELLED', 'DIALOG_OPEN'])('cancels a drag at its final move on %s and clears the pointer away from the destination', async error => {
  const controller = new AbortController();
  const { session, sendCommand } = pointerPage({ signal: controller.signal });
  const dispatch = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved' && params.x === 70) {
      if (error === 'CANCELLED') controller.abort();
      else session.unexpectedDialog = { type: 'alert', message: 'Paused' };
    }
    if (method === 'Input.cancelDragging') throw new Error('Best-effort cancellation unavailable');
    return dispatch(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'drag', ref: 'e1', toRef: 'e2' }] });
  expect(result.results).toMatchObject([{ do: 'drag', ok: false, error }]);
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Input.cancelDragging', undefined);
  expect(mouseEvents(sendCommand).filter(event => event.type === 'mouseReleased')).toEqual([
    expect.objectContaining({ x: -1, y: -1, buttons: 0 }),
  ]);
});

it.each([
  ['source', false, 'NOT_CLICKABLE'],
  ['destination', true, 'NOT_CLICKABLE'],
  ['outside', true, 'NOT_VISIBLE'],
])('checks visibility at both ends of a drag (%s)', async (blocked, force, error) => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  const view = { innerWidth: 100, innerHeight: 100, get top() { return this; } };
  const overlay = { tagName: 'DIV', id: 'overlay', getAttribute: () => null };
  const elements = [0, 60].map((left, i) => ({
    ownerDocument: { defaultView: view },
    getRootNode() {
      return { elementFromPoint: () => blocked === (i === 0 ? 'source' : 'destination') ? overlay : this };
    },
    getBoundingClientRect: () => ({ top: 10, left: i === 0 && blocked === 'outside' ? -40 : left, width: 20, height: 20 }),
    scrollIntoView: vi.fn(),
  }));
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method !== 'Runtime.callFunctionOn') return original(target, method, params);
    const prepare = runInNewContext(`(${String(params?.functionDeclaration)})`);
    const args = (params?.arguments as { value: unknown }[]).map(arg => arg.value);
    return { result: { value: prepare.apply(elements[params?.objectId === 'obj-1' ? 0 : 1], args) } };
  });
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'drag', ref: 'e1', toRef: 'e2', force }] });
  expect(result.results).toEqual([{ step: 0, do: 'drag', ok: false, error,
    ...(error === 'NOT_CLICKABLE' ? { coveredBy: 'div#overlay' } : {}),
  }]);
  expect(elements.map(element => element.scrollIntoView.mock.calls.length)).toEqual([1, 1]);
  expect(mouseEvents(sendCommand)).toEqual([]);
});

it('sends keys with modifiers as shortcuts and plain characters as text', async () => {
  const { session, sendCommand } = setUp();
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'press', key: 'Shift+Enter' }, { do: 'press', key: 'Control+a' }, { do: 'press', key: 'x' }, { do: 'press', key: '+' },
  ] });
  expect(result.ok).toBe(true);
  expect(keyEvents(sendCommand)).toEqual([
    { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8, text: '\r' },
    { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 8 },
    { type: 'rawKeyDown', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 },
    { type: 'keyUp', key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65, nativeVirtualKeyCode: 65, modifiers: 2 },
    { type: 'keyDown', key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88, nativeVirtualKeyCode: 88, modifiers: 0, text: 'x' },
    { type: 'keyUp', key: 'x', code: 'KeyX', windowsVirtualKeyCode: 88, nativeVirtualKeyCode: 88, modifiers: 0 },
    { type: 'keyDown', key: '+', code: '', windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0, modifiers: 0, text: '+' },
    { type: 'keyUp', key: '+', code: '', windowsVirtualKeyCode: 0, nativeVirtualKeyCode: 0, modifiers: 0 },
  ]);
});

it('rejects unknown keys and modifiers', async () => {
  const { session } = setUp();
  for (const key of ['Hyper+a', 'F13', 'Shift+', 'ab']) {
    const result = await runSteps(session, { snapshot: false, steps: [{ do: 'press', key }] });
    expect(result.results).toEqual([{ step: 0, do: 'press', ok: false, error: 'UNSUPPORTED_KEY' }]);
  }
});

it.each([
  ['Shift+q', { key: 'Q', code: 'KeyQ', keyCode: 81, text: 'Q', modifiers: 8 }],
  ['Alt+Meta+9', { key: '9', code: 'Digit9', keyCode: 57, text: '9', modifiers: 5 }],
  ['Shift++', { key: '+', code: '', keyCode: 0, text: '+', modifiers: 8 }],
  ['😊', { key: '😊', code: '', keyCode: 0, text: '😊', modifiers: 0 }],
])('parses %s into a CDP key', (spec, expected) => {
  expect(parseKey(spec)).toEqual(expected);
});

it('sends F1 through F12, Insert and keypad Enter with their CDP key codes', async () => {
  const { session, sendCommand } = setUp();
  const keys = [...Array.from({ length: 12 }, (_, i) => [`F${i + 1}`, 112 + i] as const), ['Insert', 45] as const];
  const result = await runSteps(session, { snapshot: false, steps: [...keys.map(([key]) => ({ do: 'press', key })),
    { do: 'press', key: 'NumpadEnter' }] });
  expect(result.ok).toBe(true);
  expect(keyEvents(sendCommand)).toEqual([
    ...keys.flatMap(([key, code]) => ['rawKeyDown', 'keyUp'].map(type => ({
      type, key, code: key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: 0,
    }))),
    { type: 'keyDown', key: 'Enter', code: 'NumpadEnter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 0, isKeypad: true, text: '\r' },
    { type: 'keyUp', key: 'Enter', code: 'NumpadEnter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, modifiers: 0, isKeypad: true },
  ]);
});

it('focuses and sends text and keys to the cross-site frame, with ref-less keys sent to the root', async () => {
  const { session, child, sendCommand, values } = setUp();
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'fill', ref: 'e5', value: 'input' }, { do: 'fill', ref: 'e6', value: 'editor' },
    { do: 'press', ref: 'e5', key: 'Enter' }, { do: 'press', key: 'Escape' },
  ] });
  expect(result.ok).toBe(true);
  expect(values.get('obj-5')).toBe('input');
  expect(values.get('obj-6')).toBe('editor');
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Input.insertText')).toEqual([
    [child, 'Input.insertText', { text: 'input' }], [child, 'Input.insertText', { text: 'editor' }],
  ]);
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Input.dispatchKeyEvent').map(([target]) => target))
    .toEqual([child, child, session.root, session.root]);
  expect(sendCommand).toHaveBeenCalledWith(child, 'Runtime.callFunctionOn', expect.objectContaining({
    objectId: 'obj-5', functionDeclaration: expect.stringContaining('this.focus()'),
  }));
});

it('types into rich editors without touching their DOM, and checks the result', async () => {
  const { session, values, sendCommand, dropText } = setUp();
  const filled = await runSteps(session, { snapshot: false, steps: [
    { do: 'fill', ref: 'e2', value: 'Hola  mundo' }, { do: 'fill', ref: 'e1', value: 'alex' },
  ] });
  expect(filled.results).toEqual([
    { step: 0, do: 'fill', ok: true, filled: true, sensitive: false },
    { step: 1, do: 'fill', ok: true, filled: true, sensitive: false },
  ]);
  expect(values.get('obj-2')).toBe('Hola  mundo');
  expect(values.get('obj-1')).toBe('alex');

  const cleared = await runSteps(session, { snapshot: false, steps: [{ do: 'fill', ref: 'e2', value: '' }] });
  expect(cleared.ok).toBe(true);
  expect(values.get('obj-2')).toBe('');
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Input.insertText')).toHaveLength(2);

  dropText();
  const ignored = await runSteps(session, { snapshot: false, steps: [{ do: 'fill', ref: 'e2', value: 'perdido' }] });
  expect(ignored.results).toEqual([{ step: 0, do: 'fill', ok: false, error: 'FILL_MISMATCH' }]);
});

it('does not press a key when the element cannot take the focus', async () => {
  const { session, sendCommand } = setUp();
  const dispatch = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params = {}) =>
    method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('activeElement') && params.objectId === 'obj-4'
      ? { result: { value: false } } : dispatch(target, method, params));
  const result = await runSteps(session, { snapshot: false, continueOnError: true, steps: [
    { do: 'press', ref: 'e4', key: 'Enter' }, { do: 'press', ref: 'e1', key: 'Enter' },
  ] });
  expect(result.results).toMatchObject([
    { step: 0, do: 'press', ok: false, error: 'NOT_FOCUSABLE' }, { step: 1, do: 'press', ok: true },
  ]);
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Input.dispatchKeyEvent')).toHaveLength(2);
});

it('refuses to fill locked fields and editors that cannot take focus', async () => {
  const { session } = setUp();
  const locked = await runSteps(session, { snapshot: false, continueOnError: true, steps: [
    { do: 'fill', ref: 'e3', value: 'x' }, { do: 'fill', ref: 'e4', value: 'x' },
  ] });
  expect(locked.results).toEqual([
    { step: 0, do: 'fill', ok: false, error: 'NOT_EDITABLE' },
    { step: 1, do: 'fill', ok: false, error: 'NOT_FOCUSABLE' },
  ]);
});

it('stops at once when cancelled or out of time, even with continueOnError, and skips the final tree', async () => {
  const controller = new AbortController();
  controller.abort();
  const { session, sendCommand } = setUp({ signal: controller.signal });
  const cancelled = await runSteps(session, { continueOnError: true, steps: [{ do: 'press', key: 'x' }, { do: 'press', key: 'y' }] });
  expect(cancelled).toMatchObject({ ok: false, results: [{ step: 0, do: 'press', ok: false, error: 'CANCELLED' }] });
  expect(cancelled.tree).toBeUndefined();
  expect(keyEvents(sendCommand)).toEqual([]);

  const late = setUp({ deadline: Date.now() - 1 });
  const expired = await runSteps(late.session, { steps: [{ do: 'press', key: 'x' }] });
  expect(expired.results).toEqual([{ step: 0, do: 'press', ok: false, error: 'RUN_DEADLINE' }]);
});

it('with expectedOrigin, refuses a goto to another site and rejects a malformed origin', async () => {
  const { session, sendCommand } = setUp();
  const away = await runSteps(session, { snapshot: false, expectedOrigin: 'https://app.test/any/path', steps: [
    { do: 'goto', url: 'https://evil.test/' },
  ] });
  expect(away.results).toEqual([{ step: 0, do: 'goto', ok: false, error: 'GOTO_OTHER_ORIGIN' }]);
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Page.navigate')).toBe(false);
  await expect(runSteps(session, { expectedOrigin: 'app.test', steps: [{ do: 'press', key: 'x' }] })).rejects.toThrow('INVALID_ORIGIN');
});

it('answers native dialogs while input is pending, reports unexpected dialogs, and resets policy between steps', async () => {
  type Listener = Parameters<typeof chrome.debugger.onEvent.addListener>[0];
  const addListener = vi.fn<(handler: Listener) => void>();
  let releaseDialog: (() => void) | undefined;
  const dialogs: Record<string, Params> = {
    a: { type: 'alert', message: 'Aviso' },
    b: { type: 'confirm', message: '¿Continuar?' },
    c: { type: 'prompt', message: 'Nombre' },
    d: { type: 'confirm', message: 'Sin autorización' },
  };
  const sendCommand = vi.fn(async (target: chrome.debugger.DebuggerSession, method: string, params: Params = {}) => {
    if (method === 'Page.handleJavaScriptDialog') releaseDialog?.();
    if (method === 'DOM.resolveNode') return { object: { objectId: `obj-${params.backendNodeId}` } };
    if (method === 'Runtime.callFunctionOn') return { result: { value: { x: 10, y: 20, top: true } } };
    const navigating = method === 'Page.navigate';
    const dragging = method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased';
    const dialog = navigating ? { type: 'beforeunload', message: 'Salir' } : dragging ? dialogs.b : dialogs[String(params.key)];
    if (dialog && (navigating || dragging || (method === 'Input.dispatchKeyEvent' && params.type === 'keyDown'))) {
      await new Promise<void>(resolve => {
        releaseDialog = resolve;
        addListener.mock.calls[0]![0](target, 'Page.javascriptDialogOpening', dialog);
      });
      releaseDialog = undefined;
      if (navigating) return { errorText: 'net::ERR_ABORTED' };
    }
    return {};
  });
  vi.stubGlobal('chrome', { debugger: {
    attach: vi.fn(async () => {}), detach: vi.fn(async () => {}), sendCommand,
    onEvent: { addListener }, onDetach: { addListener: vi.fn() },
  } });

  await withTabSession(17, { attachedTabs: new Set() }, async session => {
    const result = await runSteps(session, { snapshot: false, continueOnError: true, steps: [
      { do: 'press', key: 'a', dialog: 'accept' },
      { do: 'press', key: 'b', dialog: 'dismiss' },
      { do: 'press', key: 'c', dialog: { action: 'accept', promptText: 'Respuesta' } },
      { do: 'press', key: 'd' },
      { do: 'goto', url: 'https://app.test/new' },
      { do: 'press', key: 'e' },
      { do: 'drag', ref: 'e1', toRef: 'e2', dialog: 'accept' },
      { do: 'drag', ref: 'e1', toRef: 'e2' },
    ] });
    const expected = [
      { ok: true, dialog: { ...dialogs.a, handled: 'accept' } },
      { ok: true, dialog: { ...dialogs.b, handled: 'dismiss' } },
      { ok: true, dialog: { ...dialogs.c, handled: 'accept' } },
      { ok: false, error: 'DIALOG_OPEN', dialogType: 'confirm', dialogMessage: 'Sin autorización' },
      { ok: false, error: 'DIALOG_OPEN', dialogType: 'beforeunload', dialogMessage: 'Salir' },
      { ok: true },
      { ok: true, dialog: { ...dialogs.b, handled: 'accept' } },
      { ok: false, error: 'DIALOG_OPEN', dialogType: 'confirm', dialogMessage: '¿Continuar?' },
    ];
    expect(result).toMatchObject({ ok: false, results: expected, steps: expected });
    expect(result.results).toHaveProperty('5.pressed', 'e');
    expect(result.results).not.toHaveProperty('5.dialog');
    expect(result.results).toHaveProperty('6.via', 'input');
    expect(session.dialogPolicy).toBeUndefined();
    expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.handleJavaScriptDialog').map(([, , params]) => params))
      .toEqual([
        { accept: true }, { accept: false }, { accept: true, promptText: 'Respuesta' }, { accept: false },
        { accept: false }, { accept: true }, { accept: false },
      ]);
  });
});

it('ends a download wait and releases its listeners when a dialog arrives after the click', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  const { onCreated, onChanged } = mockDownloadEvents(sendCommand);
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn') return { result: { value: { top: true } } };
    if (method === 'DOM.getContentQuads') return { quads: [[0, 0, 20, 0, 20, 20, 0, 20]] };
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      setTimeout(() => {
        session.unexpectedDialog = { type: 'confirm', message: 'Descargar' };
        session.onUnexpectedDialog?.();
      }, 50);
    }
    return original(target, method, params);
  });
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'download', ref: 'e1' }] });
  const finished = vi.fn();
  void pending.then(finished);
  await vi.advanceTimersByTimeAsync(50);
  expect(finished).toHaveBeenCalledWith(expect.objectContaining({ ok: false, results: [
    { step: 0, do: 'download', ok: false, error: 'DIALOG_OPEN', dialogType: 'confirm', dialogMessage: 'Descargar' },
  ] }));
  expect(onCreated.removeListener).toHaveBeenCalledWith(onCreated.addListener.mock.calls[0]![0]);
  expect(onChanged.removeListener).toHaveBeenCalledWith(onChanged.addListener.mock.calls[0]![0]);
  expect(session.onUnexpectedDialog).toBeUndefined();
});

it('rejects invalid dialog policies before sending input', async () => {
  const { session, sendCommand } = setUp();
  const invalid = [null, true, 'ignore', [], {}, { action: 'ignore' }, { action: 'accept', promptText: 4 }];
  const result = await runSteps(session, { snapshot: false, continueOnError: true,
    steps: invalid.map(dialog => ({ do: 'press', key: 'a', dialog })) });
  expect(result.results).toEqual(invalid.map((_, step) => ({ step, do: 'press', ok: false, error: 'INVALID_DIALOG' })));
  expect(keyEvents(sendCommand)).toEqual([]);
});

it('waits the requested milliseconds and retries visible text after an unreadable page', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { session, sendCommand } = setUp();
  const samples: number[] = [];
  sendCommand.mockImplementation(async (target, method) => {
    expect(method).toBe('Runtime.evaluate');
    if (target === session.root) {
      samples.push(Date.now());
      if (samples.length === 1) throw new Error('No execution context');
    }
    return { result: { value: target === session.root ? '' : ' Pedido   LISTO ' } };
  });
  const pending = runSteps(session, { snapshot: false, steps: [
    { do: 'wait', ms: 25 }, { do: 'wait', text: 'pedido listo' },
  ] });
  await vi.advanceTimersByTimeAsync(325);
  expect(await pending).toMatchObject({ ok: true, results: [{ waited: 25 }, { matched: true }] });
  expect(samples).toEqual([25, 325]);
});

it('waits for the new document during goto and a stable readyState in a subsequent load wait', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const { session, sendCommand } = setUp({ tabId: 18 });
  const samples: number[] = [];
  sendCommand.mockImplementation(async (_target, method) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F0', loaderId: 'old' } } };
    if (method === 'Page.navigate') {
      setTimeout(() => { session.loading = true; session.navSeq = 1; session.lastLoaderId = 'new'; }, 200);
      setTimeout(() => { session.loading = false; session.navSeq = 2; }, 425);
      return { loaderId: 'new' };
    }
    if (method === 'Runtime.evaluate') {
      samples.push(Date.now());
      if (Date.now() === 800) session.navSeq = 4; // Another navigation completes while this sample is in flight.
      return { result: { value: 'complete' } };
    }
    return {};
  });
  const pending = runSteps(session, { snapshot: false, steps: [
    { do: 'goto', url: 'https://app.test/new' }, { do: 'wait', load: true },
  ] });
  const finished = vi.fn();
  void pending.then(finished);
  await vi.advanceTimersByTimeAsync(1049);
  expect(samples).toEqual([650, 800]);
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({ ok: true, results: [{ url: 'https://app.test/new' }, { loaded: true }] });
  expect(samples).toEqual([650, 800, 1050]);
});

it('allows goto to complete with readyState alone and returns a redacted URL', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp({ tabId: 19 });
  sendCommand.mockImplementation(async (_target, method) => {
    if (method === 'Page.navigate') return { loaderId: 'new' };
    if (method === 'Runtime.evaluate') return { result: { value: 'complete' } };
    return {};
  });
  const url = 'https://app.test/new?token=sample&page=2#access_token=sample';
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'goto', url }] });
  await vi.advanceTimersByTimeAsync(150);
  expect(await pending).toMatchObject({ ok: true, results: [{ url: 'https://app.test/new?token=REDACTED&page=2' }] });
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Page.navigate', { url });
});

it.each([
  ['back', 'Page.navigateToHistoryEntry', { entryId: 10 }, { url: 'https://app.test/landed?token=REDACTED' }],
  ['forward', 'Page.navigateToHistoryEntry', { entryId: 12 }, { url: 'https://app.test/after' }],
  ['reload', 'Page.reload', { ignoreCache: true }, { reloaded: true, url: 'https://app.test/current?token=REDACTED' }],
] as const)('waits for %s to start without a loader ID and returns a redacted URL', async (step, command, args, expected) => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp({ tabId: 40 });
  const original = sendCommand.getMockImplementation()!;
  session.navSeq = 10;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [
      { id: 10, url: 'https://app.test/before?token=mock-token' }, { id: 11, url: 'https://app.test/current' },
      { id: 12, url: 'https://app.test/after' },
    ] };
    if (method === command) {
      setTimeout(() => { session.navSeq = 11; }, 200);
      return {};
    }
    if (method === 'Runtime.evaluate') {
      const actual = { back: 'https://app.test/landed?token=mock-token', forward: undefined,
        reload: 'https://app.test/current?token=mock-token' }[step];
      return { result: { value: params?.expression === 'document.readyState' ? 'complete' : actual } };
    }
    return original(target, method, params);
  });
  vi.mocked(invalidateTreeCache).mockClear();
  const finished = vi.fn();
  const pending = runSteps(session, { snapshot: false, expectedOrigin: 'https://app.test',
    steps: [{ do: step, ...(step === 'reload' ? { ignoreCache: true } : {}) }] });
  void pending.then(finished);
  await vi.advanceTimersByTimeAsync(199);
  expect(sendCommand).toHaveBeenCalledWith(session.root, command, args);
  expect(sendCommand).not.toHaveBeenCalledWith(session.root, 'Runtime.evaluate', expect.objectContaining({ expression: 'document.readyState' }));
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(201);
  expect((await pending).results).toEqual([{ step: 0, do: step, ok: true, ...expected }]);
  expect(session.dialogsTracked).toBe(true);
  expect(invalidateTreeCache).toHaveBeenCalledExactlyOnceWith(session);
});

it('rejects missing and cross-origin history entries and refuses to reload after the origin changes', async () => {
  const { session, sendCommand } = setUp({ tabId: 41 });
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [
      { id: 1, url: 'https://other.test/' }, { id: 2, url: 'https://app.test/' },
    ] };
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, expectedOrigin: 'https://different.test', continueOnError: true,
    steps: [{ do: 'back' }, { do: 'forward' }, { do: 'reload' }] });
  expect(result.results).toEqual([
    { step: 0, do: 'back', ok: false, error: 'GOTO_OTHER_ORIGIN' },
    { step: 1, do: 'forward', ok: false, error: 'NO_HISTORY' },
    { step: 2, do: 'reload', ok: false, error: 'ORIGIN_CHANGED' },
  ]);
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Page.navigateToHistoryEntry' || method === 'Page.reload')).toBe(false);
});

it('checks only the redacted main-frame URL and retries when the address changes', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  let url = 'https://app.test/loading?token=query-canary#access_token=fragment-canary';
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.evaluate') {
      expect(target).toEqual(session.root);
      expect(params?.expression).toBe('location.href');
      return { result: { value: url } };
    }
    return original(target, method, params);
  });
  const pending = runSteps(session, { snapshot: false, continueOnError: true, steps: [
    { do: 'wait', urlContains: 'query-canary', timeoutMs: 100 },
    { do: 'wait', urlContains: 'fragment-canary', timeoutMs: 100 },
    { do: 'wait', urlContains: 'FINISHED' },
  ] });
  await vi.advanceTimersByTimeAsync(200);
  url = 'https://app.test/finished?token=query-canary#access_token=fragment-canary';
  await vi.advanceTimersByTimeAsync(250);
  expect((await pending).results).toEqual([
    { step: 0, do: 'wait', ok: false, error: 'WAIT_TIMEOUT' },
    { step: 1, do: 'wait', ok: false, error: 'WAIT_TIMEOUT' },
    { step: 2, do: 'wait', ok: true, matched: true, url: 'https://app.test/finished?token=REDACTED' },
  ]);
  expect(await runSteps(session, { snapshot: false, steps: [{ do: 'wait', urlContains: '' }] })).toEqual({ ok: false,
    results: [{ step: 0, do: 'wait', ok: false, error: 'MISSING_URLCONTAINS' }],
    steps: [{ index: 0, do: 'wait', ok: false, error: 'MISSING_URLCONTAINS' }],
  });
});

it.each([['secret123', 'secret123'], ['a%3Db', 'a%3Db']])('ignores the URL fragment #%s for matching and output', async (fragment, needle) => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp();
  sendCommand.mockResolvedValue({ result: { value: `https://app.test/visible#${fragment}` } });
  const pending = runSteps(session, { readOnly: true, snapshot: false, continueOnError: true, steps: [
    { do: 'wait', urlContains: needle, timeoutMs: 20 }, { do: 'wait', urlContains: '/visible' },
  ] });
  await vi.advanceTimersByTimeAsync(20);
  expect((await pending).results).toEqual([
    { step: 0, do: 'wait', ok: false, error: 'WAIT_TIMEOUT' },
    { step: 1, do: 'wait', ok: true, matched: true, url: 'https://app.test/visible' },
  ]);
  expect(sendCommand.mock.calls.every(([, method]) => method === 'Runtime.evaluate')).toBe(true);
});

it.each([['reload', 'Page.reload'], ['back', 'Page.navigateToHistoryEntry']])(
  'rechecks the origin after a cross-origin redirect during %s', async (step, command) => {
    vi.useFakeTimers();
    const { session, sendCommand } = setUp();
    let securityOrigin = 'https://app.test';
    sendCommand.mockImplementation(async (_target, method) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F0', securityOrigin } } };
      if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ id: 5, url: 'https://app.test/from' }] };
      if (method === command) {
        securityOrigin = 'https://other.test';
        session.navSeq = 1;
      }
      if (method === 'Runtime.evaluate') return { result: { value: 'complete' } };
      return {};
    });
    const pending = runSteps(session, { snapshot: false, expectedOrigin: 'https://app.test', steps: [{ do: step }] });
    await vi.advanceTimersByTimeAsync(150);
    expect(await pending).toMatchObject({ ok: false, results: [{ error: 'ORIGIN_CHANGED' }] });
  },
);

it.each([['reload', 'Page.reload'], ['back', 'Page.navigateToHistoryEntry']])(
  'rechecks cancellation just before issuing %s', async (step, command) => {
    const controller = new AbortController();
    const { session, sendCommand } = setUp({ signal: controller.signal });
    sendCommand.mockImplementation(async (_target, method) => {
      if (method === 'Page.getFrameTree') {
        if (step === 'reload' && session.pageTracked) controller.abort();
        return { frameTree: { frame: { id: 'F0', securityOrigin: 'https://app.test' } } };
      }
      if (method === 'Page.getNavigationHistory') {
        controller.abort();
        return { currentIndex: 1, entries: [{ id: 5, url: 'https://app.test/from' }] };
      }
      return {};
    });
    const result = await runSteps(session, { snapshot: false, expectedOrigin: 'https://app.test', steps: [{ do: step }] });
    expect(result).toMatchObject({ ok: false, results: [{ error: 'CANCELLED' }] });
    expect(sendCommand.mock.calls.some(([, method]) => method === command)).toBe(false);
  },
);

it.each([{ find: { name: 'Visible' } }, { urlContains: '/visible' }, { text: 'Visible' }])(
  'checks for cancellation after the awaited match for %j', async condition => {
    const controller = new AbortController();
    const { session, sendCommand } = setUp({ signal: controller.signal });
    vi.mocked(findElement).mockImplementationOnce(async () => {
      controller.abort();
      return 'e1';
    });
    sendCommand.mockImplementation(async () => {
      controller.abort();
      return { result: { value: 'https://app.test/visible' } };
    });
    try {
      expect(await runSteps(session, { readOnly: true, snapshot: false, steps: [{ do: 'wait', ...condition }] }))
        .toMatchObject({ ok: false, results: [{ error: 'CANCELLED' }] });
    } finally {
      vi.mocked(findElement).mockReset();
    }
  },
);

it('releases one object group on each used target after a failed batch', async () => {
  const { session, child, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'DOM.resolveNode' && target === child) throw new Error('Node is gone');
    if (method === 'Runtime.releaseObjectGroup') throw new Error('Target is gone');
    return original(target, method, params);
  });
  const run = () => runSteps(session, { snapshot: false, steps: [
    { do: 'read', ref: 'e1' }, { do: 'read', ref: 'e2' }, { do: 'read', ref: 'e5' },
  ] });
  expect(await run()).toMatchObject({ ok: false, results: [{ ok: true }, { ok: true }, { error: 'REF_STALE' }] });
  const reads = sendCommand.mock.calls.filter(([, method]) => method === 'DOM.resolveNode');
  const objectGroup = reads[0]![2]!.objectGroup;
  expect(objectGroup).toEqual(expect.any(String));
  expect(reads.map(([, , params]) => params?.objectGroup)).toEqual([objectGroup, objectGroup, objectGroup]);
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Runtime.releaseObjectGroup')).toEqual([
    [session.root, 'Runtime.releaseObjectGroup', { objectGroup }], [child, 'Runtime.releaseObjectGroup', { objectGroup }],
  ]);
  sendCommand.mockClear();
  await Promise.all(['e1', 'e2'].map(ref => runSteps(session, { snapshot: false, steps: [{ do: 'read', ref }] })));
  const groups = sendCommand.mock.calls.filter(([, method]) => method === 'DOM.resolveNode')
    .map(([, , params]) => params?.objectGroup);
  expect(new Set([objectGroup, ...groups]).size).toBe(3);
  const released = sendCommand.mock.calls.filter(([, method]) => method === 'Runtime.releaseObjectGroup')
    .map(([, , params]) => params?.objectGroup);
  expect(released).toHaveLength(2);
  expect(new Set(released)).toEqual(new Set(groups));
});

it('defaults to diff snapshots after successful runs and full snapshots on failure or explicit request', async () => {
  const { session } = setUp();
  const { readPageTree } = await import('../src/mv3/page-tree.js');
  const treeSpy = vi.mocked(readPageTree);
  treeSpy.mockClear();

  await runSteps(session, { steps: [{ do: 'press', key: 'a' }] });
  expect(treeSpy).toHaveBeenLastCalledWith(session, { maxChars: 15_000, diff: true });

  await runSteps(session, { snapshot: 'full', steps: [{ do: 'press', key: 'a' }] });
  expect(treeSpy).toHaveBeenLastCalledWith(session, { maxChars: 15_000, diff: false });

  await runSteps(session, { steps: [{ do: 'press', key: 'InvalidKeyName' }] });
  expect(treeSpy).toHaveBeenLastCalledWith(session, { maxChars: 15_000, diff: false });

  treeSpy.mockClear();
  await runSteps(session, { snapshot: 'none', steps: [{ do: 'press', key: 'a' }] });
  expect(treeSpy).not.toHaveBeenCalled();
});

function withEvents(sendCommand: ReturnType<typeof vi.fn>) {
  type Listener = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => void;
  const listeners = new Set<Listener>();
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent: {
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener),
  } } });
  return { listeners, emit: (source: chrome.debugger.DebuggerSession, method: string, params: object) => {
    for (const listener of [...listeners]) listener(source, method, params);
  } };
}

it('rejects malformed capture and record options, and both in read-only runs', async () => {
  const { session } = setUp();
  const steps = [{ do: 'wait', ms: 1 }];
  await expect(runSteps(session, { snapshot: false, steps, capture: 5 })).rejects.toThrow('INVALID_CAPTURE');
  await expect(runSteps(session, { snapshot: false, steps, capture: { urlContains: '' } })).rejects.toThrow('INVALID_CAPTURE');
  await expect(runSteps(session, { snapshot: false, steps, record: 'yes' })).rejects.toThrow('INVALID_RECORD');
  await expect(runSteps(session, { snapshot: false, steps, readOnly: true, capture: true })).rejects.toThrow('ACTION_NOT_ALLOWED');
  await expect(runSteps(session, { snapshot: false, steps, readOnly: true, record: true })).rejects.toThrow('ACTION_NOT_ALLOWED');
});

it('records main-frame screencast frames for the run, acknowledges each and stops the screencast', async () => {
  const { session, sendCommand } = setUp();
  const { emit, listeners } = withEvents(sendCommand);
  const dispatch = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.startScreencast') {
      queueMicrotask(() => {
        emit(session.root, 'Page.screencastFrame', { data: '/9j/AAA', sessionId: 1, metadata: { timestamp: 50 } });
        emit({ tabId: 7, sessionId: 'S1' }, 'Page.screencastFrame', { data: 'frame', sessionId: 2, metadata: {} });
        emit({ tabId: 8 }, 'Page.screencastFrame', { data: 'other', sessionId: 3, metadata: {} });
      });
    }
    return dispatch(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, record: true, steps: [{ do: 'wait', ms: 5 }] });
  expect(result).toMatchObject({ ok: true, recording: { frames: [['/9j/AAA', 50]], end: expect.any(Number) } });
  const methods = sendCommand.mock.calls.map(([, method]) => method);
  expect(methods).toContain('Page.stopScreencast');
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Page.screencastFrameAck', { sessionId: 1 });
  expect(listeners.size).toBe(0);
});

it('chooses only enabled options, refuses ambiguous text and notices a page that undoes the choice', async () => {
  const { SELECT_OPTION } = await import('../src/mv3/run-steps.js');
  const choose = new Function(`return ${SELECT_OPTION}`)() as (this: unknown, wanted: string) => unknown;
  const group = { tagName: 'OPTGROUP', disabled: true };
  const option = (value: string, label: string, extra: object = {}) => ({ value, label, selected: false, parentElement: null, ...extra });
  const select = (options: ReturnType<typeof option>[], undo = false) => {
    const el = { tagName: 'SELECT', disabled: false, options, value: '', dispatchEvent(event: Event) {
      if (undo && event.type === 'change') el.value = '';
      return true;
    } };
    return el;
  };
  const list = [option('a', 'Plan básico'), option('b', 'Plan premium', { disabled: true }), option('c', 'Plan anual', { parentElement: group }),
    option('d', 'Envío urgente'), option('e', 'Envío normal')];
  expect(choose.call(select(list), 'premium')).toMatchObject({ ok: false, error: 'OPTION_NOT_FOUND' });
  expect(choose.call(select(list), 'Plan anual')).toMatchObject({ ok: false, error: 'OPTION_NOT_FOUND' });
  expect(choose.call(select(list), 'plan')).toEqual({ ok: true, selected: 'Plan básico' });
  expect(choose.call(select(list), 'envío')).toEqual({ ok: false, error: 'OPTION_AMBIGUOUS', options: ['Envío urgente', 'Envío normal'] });
  expect(choose.call(select(list), 'urgente')).toEqual({ ok: true, selected: 'Envío urgente' });
  expect(choose.call(select(list, true), 'urgente')).toEqual({ ok: false, error: 'SELECT_REVERTED' });
});

it('stops the run and asks to check the page when Chrome drops the debugger mid-step', async () => {
  const { session, sendCommand } = setUp();
  const dispatch = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params = {}) => {
    if (method === 'Input.dispatchKeyEvent') throw new Error('Detached while handling command.');
    return dispatch(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, continueOnError: true, steps: [
    { do: 'press', ref: 'e1', key: 'Enter' }, { do: 'press', ref: 'e1', key: 'Enter' },
  ] });
  expect(result.results).toEqual([{ step: 0, do: 'press', ok: false, error: 'TAB_DISCONNECTED' }]);
});
