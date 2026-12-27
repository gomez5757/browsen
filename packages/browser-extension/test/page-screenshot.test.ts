import { createContext, runInContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { captureTabScreenshot, contentBounds, type ScreenshotOptions } from '../src/mv3/page-screenshot.js';
import { findElement, listTabRefs, readPageTree } from '../src/mv3/page-tree.js';

const URL = 'https://user:pass@example.test/page?token=private&view=1#access_token=secret';
const SAFE_URL = 'https://example.test/page?token=REDACTED&view=1';
const DATA = 'YQ==';
const LARGE = 'A'.repeat(700_004);
const MAIN = { id: 'main', url: URL };
const CROSS = { id: 'cross', url: 'https://other.test/' };
const BORDER = [10, 20, 50, 20, 50, 60, 10, 60];
let nextTab = 1;

function node(tag: string, attrs: Record<string, string> = {}, text = '', value = '', rect = { left: 0, top: 0, width: 0, height: 0 }) {
  const attributes = new Map(Object.entries(attrs));
  const inline = new Map<string, { value: string; priority: string }>();
  return {
    attributes, textContent: text, value, isConnected: true, childElementCount: 0, nodeType: 1, childNodes: [{ nodeType: 3, nodeValue: text }], children: [] as object[],
    ownerDocument: undefined as object | undefined, parentElement: null as object | null,
    getRootNode: () => ({}),
    matches(selectors: string) {
      return selectors.split(',').some(selector => {
        const [type, field, expected] = /^([a-z]*)(?:\[([a-z-]+)="([^"]*)"(?: i)?\])?$/.exec(selector)!.slice(1);
        const actual = field && attributes.get(field);
        return (!type || type === tag) && (!field || (selector.endsWith(' i]') ? actual?.toLowerCase() : actual) === expected);
      });
    },
    getAttribute: (name: string) => attributes.get(name) ?? null,
    getAttributeNames: () => [...attributes.keys()],
    hasAttribute: (name: string) => attributes.has(name),
    getBoundingClientRect: () => rect,
    removeAttribute: (name: string) => attributes.delete(name),
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    style: {
      get length() { return inline.size; },
      getPropertyValue: (name: string) => inline.get(name)?.value ?? '',
      getPropertyPriority: (name: string) => inline.get(name)?.priority ?? '',
      removeProperty: (name: string) => inline.delete(name),
      setProperty(name: string, value: string, priority: string) {
        inline.set(name, { value, priority });
        attributes.set('style', '');
      },
    },
  };
}

function page(elements: ReturnType<typeof node>[] = []) {
  const styles = new Set<{ textContent: string }>();
  interface Overlay {
    textContent: string;
    children: Overlay[];
    style: { cssText: string };
    attachShadow(options: { mode: string }): { append(child: Overlay): void };
    remove(): void;
    getBoundingClientRect(): { left: number; top: number };
  }
  const overlays = new Set<Overlay>();
  function overlayNode(): Overlay {
    const children: Overlay[] = [];
    return {
      ...node('div'), children, style: { cssText: '' },
      attachShadow({ mode }) {
        expect(mode).toBe('closed');
        return { append: child => children.push(child) };
      },
      remove() { overlays.delete(this); },
      getBoundingClientRect: () => ({ left: -100, top: -200 }),
    };
  }
  const document = {
    title: '', location: { href: URL }, head: { append: (style: { textContent: string }) => styles.add(style) },
    documentElement: { append: (overlay: Overlay) => overlays.add(overlay) },
    querySelectorAll: (selector: string) => selector === '*' ? elements : [],
    getElementById: (id: string) => elements.find(el => el.getAttribute('id') === id),
    createRange: () => ({ selectNodeContents() {}, getClientRects: () => [] }),
    createElement(tag: string) {
      if (tag === 'div' || tag === 'span') return overlayNode();
      expect(tag).toBe('style');
      const style = { textContent: '', remove: () => styles.delete(style) };
      return style;
    },
  };
  for (const element of elements) {
    element.ownerDocument = document;
    element.getRootNode = () => document;
  }
  return { document, styles, overlays };
}

function markers(element: ReturnType<typeof node>): string[] {
  return [...element.attributes.keys()].filter(name => name.startsWith('data-browsen-mask-'));
}

function setUp(options: {
  main?: ReturnType<typeof page>;
  frames?: ReturnType<typeof page>[];
  cssBlocked?: boolean;
  cross?: boolean;
  border?: number[];
  devicePixelRatio?: number;
  refs?: Map<number, ReturnType<typeof node> | undefined>;
  closedHost?: number;
  documentRoot?: object;
  layout?: { width: number; height: number };
  onMasked?: () => void;
  capture?: (attempt: number) => string | Promise<string>;
    subframe?: { id: string; url: string; loaderId: string };
    beforeLayout?: () => void;
    restore?: () => Promise<unknown>;
} = {}) {
  const tabId = nextTab++;
  const root = { tabId };
  const controller = new AbortController();
  const session: TabSession = {
    tabId, root, children: new Map(options.cross ? [['cross', { sessionId: 'cross', targetId: 'cross', url: CROSS.url }]] : []),
    target: key => key ? { tabId, sessionId: key } : root,
    check: () => { if (controller.signal.aborted) throw new Error('CANCELLED'); },
    left: () => Infinity, signal: controller.signal, reqs: new Map(), netOn: false, loading: false,
  };
  const main = options.main ?? page();
  const events = new EventTarget();
  const location = { href: URL };
  const getComputedStyle = (element: ReturnType<typeof node>) => ({
    visibility: 'visible', opacity: element.style.getPropertyValue('opacity') || '1',
    getPropertyValue: (name: string) => {
      const targets = [main, ...(options.frames ?? [])];
      const rules = targets.flatMap(target => [...target.styles]);
      const hidden = !options.cssBlocked && markers(element).some(attribute =>
        rules.some(rule => rule.textContent.startsWith(`[${attribute}]`) && rule.textContent.includes('opacity:0!important')));
      return element.style.getPropertyValue(name) || (name === 'opacity' ? (hidden ? '0' : '1') : '');
    },
  });
  const world = createContext({
    document: main.document, scrollX: 100, scrollY: 200, innerWidth: 800, innerHeight: 1080,
    ...(options.devicePixelRatio !== undefined ? { devicePixelRatio: options.devicePixelRatio } : {}),
    location, getComputedStyle, setTimeout, clearTimeout,
    addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  let captures = 0;
  let contextId = 6;
  const sendCommand = vi.fn(async (target: TabSession['root'], method: string, params?: Record<string, unknown>) => {
    switch (method) {
        case 'Page.getFrameTree': return { frameTree: {
          frame: target.sessionId ? CROSS : MAIN,
          childFrames: options.subframe && [{ frame: options.subframe }],
        } };
      case 'Page.enable': return {};
      case 'Page.createIsolatedWorld': return { executionContextId: ++contextId };
      case 'Runtime.evaluate': {
        if (String(params?.expression).includes('url: location.href')) {
          const { clientWidth: vw, clientHeight: vh } = main.document.documentElement as { clientWidth?: number; clientHeight?: number };
          return { result: { value: { url: location.href, vw, vh, sx: 100, sy: 200, dpr: options.devicePixelRatio ?? 1 } } };
        }
        if (params?.contextId === undefined) return { result: { value: undefined } };
        expect(params?.contextId).toBe(contextId);
          if (String(params?.expression).startsWith('globalThis[') && options.restore) return await options.restore();
          return { result: { value: runInContext(String(params?.expression), world) } };
      }
      case 'Accessibility.getFullAXTree': return { nodes: (options.cross ? !!target.sessionId : !target.sessionId)
        ? [...(options.refs?.keys() ?? [42])].map(id => ({
          nodeId: `${id}`, role: { value: 'button' }, name: { value: 'Save' }, backendDOMNodeId: id,
        })) : [] };
      case 'DOM.resolveNode': {
        expect(params?.executionContextId).toBe(contextId);
        expect(params?.objectGroup).toMatch(/^data-browsen-mask-/);
        const backendNodeId = params?.backendNodeId;
        return options.refs?.get(Number(backendNodeId)) ? { object: { objectId: `${backendNodeId}` } } : {};
      }
      case 'DOM.getDocument': return options.documentRoot ? { root: options.documentRoot } : options.closedHost === undefined ? {} : {
        root: { children: [{ backendNodeId: options.closedHost, shadowRoots: [{ shadowRootType: 'closed' }] }] },
      };
      case 'Runtime.callFunctionOn': {
        expect(params?.executionContextId).toBe(contextId);
        const [config, ...remote] = params?.arguments as { value?: unknown; objectId?: string }[];
        const fn = runInContext(`(${params?.functionDeclaration})`, world);
        const value: unknown = fn(config?.value, ...remote.map(({ objectId }) => options.refs?.get(Number(objectId))));
        options.onMasked?.();
        return { result: { value } };
      }
      case 'Runtime.releaseObjectGroup': return {};
      case 'DOM.scrollIntoViewIfNeeded': return {};
      case 'DOM.getBoxModel': return { model: { border: options.border ?? BORDER } };
        case 'Page.getLayoutMetrics':
          options.beforeLayout?.();
          return { cssVisualViewport: { pageX: 100, pageY: 200 },
            cssContentSize: { x: 0, y: 0, ...(options.layout ?? { width: 900, height: 1900 }) } };
      case 'Page.captureScreenshot': return { data: await options.capture?.(captures++) ?? DATA };
      case 'Page.startScreencast': case 'Page.stopScreencast': case 'Page.screencastFrameAck': return {};
      default: throw new Error(`Unexpected CDP method ${method}`);
    }
  });
  const cdpListeners = new Set<(source: { tabId?: number; sessionId?: string }, method: string, params?: object) => void>();
  vi.stubGlobal('chrome', {
    debugger: { sendCommand, onEvent: { addListener: (fn: never) => cdpListeners.add(fn), removeListener: (fn: never) => cdpListeners.delete(fn) } },
    tabs: { onRemoved: { addListener: vi.fn() } },
  });
  const calls = (method: string) => sendCommand.mock.calls.filter(([, name]) => name === method);
  return { session, calls, sendCommand, controller, events, location, getComputedStyle, cdpListeners };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('captureTabScreenshot', () => {
  it.each<{ options: ScreenshotOptions; format: string; quality?: number }>([
    { options: {}, format: 'webp', quality: 75 },
    { options: { format: 'webp', quality: 120 }, format: 'webp', quality: 100 },
    { options: { format: 'png', quality: 50 }, format: 'png' },
    { options: { format: 'jpeg', quality: 0 }, format: 'jpeg', quality: 10 },
  ])('captures $format from the surface, redacting the page URL and counting decoded bytes', async ({ options, format, quality }) => {
    const { session, calls, sendCommand } = setUp();
    expect(await captureTabScreenshot(session, options)).toEqual({
      url: SAFE_URL, mimeType: `image/${format}`, data: DATA, bytes: 1, maskedCount: 0,
    });
    expect(calls('Page.captureScreenshot')).toEqual([[session.root, 'Page.captureScreenshot', {
      format, fromSurface: true, ...(quality === undefined ? {} : { quality }),
    }]]);
    expect(sendCommand.mock.calls.map(([, method]) => method)).toEqual([
        'Page.getFrameTree', 'Page.enable', 'Page.getFrameTree', 'Page.createIsolatedWorld', 'DOM.getDocument', 'Runtime.callFunctionOn',
        'Page.startScreencast', 'Page.getFrameTree', 'Page.captureScreenshot', 'Page.getFrameTree', 'Page.stopScreencast',
        'Runtime.evaluate',
    ]);
  });

  it('masks closed shadow hosts, visible canvases and labelled images and restores them', async () => {
    const host = node('div');
    const canvas = node('canvas', {}, '', '', { left: 0, top: 0, width: 100, height: 100 });
    const picture = node('img', { alt: 'password' });
    const { session, calls } = setUp({
      main: page([host, canvas, picture]), closedHost: 42, refs: new Map([[42, host]]),
      onMasked: () => [host, canvas, picture].forEach(el => expect(markers(el)).toHaveLength(1)),
    });
    await expect(captureTabScreenshot(session)).resolves.toMatchObject({ maskedCount: 3 });
    expect(calls('DOM.getDocument')[0]?.[2]).toEqual({ depth: -1, pierce: true });
    expect([host, canvas, picture].flatMap(markers)).toEqual([]);
  });

  // Seen in agent chats on Google Sheets and Remote Desktop: SCREENSHOT_MASK_FAILED on parts that paint nothing.
  it.each([[0, 'resolves'], [1, 'rejects']] as const)('masks around an unpainted secret field (boxes: %i) instead of failing', async (boxes, outcome) => {
    const stubborn = node('input', { type: 'password' }, '', 'x');
    Object.assign(stubborn, { getClientRects: () => Array.from({ length: boxes }, () => ({})) });
    stubborn.style.setProperty = () => {};
    const { session, calls } = setUp({ main: page([stubborn]), cssBlocked: true });
    if (outcome === 'resolves') await expect(captureTabScreenshot(session)).resolves.toMatchObject({ maskedCount: 1 });
    else await expect(captureTabScreenshot(session)).rejects.toThrow('SCREENSHOT_MASK_FAILED');
    expect(calls('Page.captureScreenshot')).toHaveLength(boxes ? 0 : 1);
  });

  // Found on Chrome Remote Desktop on 2026-12-16: a frame of another origin on the same site shares the page's process,
  // so DOM.getDocument listed its closed shadow roots, which the main world cannot resolve. Such frames are masked whole.
  it('skips closed shadow hosts in frames of another origin and still captures', async () => {
    const host = node('div');
    const closed = (backendNodeId: number) => ({ backendNodeId, shadowRoots: [{ shadowRootType: 'closed' }] });
    const { session, calls } = setUp({ main: page([host]), refs: new Map([[43, host]]), documentRoot: {
      documentURL: 'https://a.test/page', children: [
        { backendNodeId: 5, contentDocument: { documentURL: 'https://widgets.a.test/', children: [closed(42)] } },
        { backendNodeId: 6, contentDocument: { documentURL: 'about:srcdoc', children: [closed(43)] } },
      ] } });
    await expect(captureTabScreenshot(session)).resolves.toMatchObject({ maskedCount: 1 });
    expect(calls('DOM.resolveNode').map(([, , params]) => params?.backendNodeId)).toEqual([43]);
  });

  it('fails without capturing if a closed shadow host cannot be resolved', async () => {
    const { session, calls } = setUp({ closedHost: 42 });
    await expect(captureTabScreenshot(session)).rejects.toThrow('SCREENSHOT_MASK_FAILED');
    expect(calls('Page.captureScreenshot')).toHaveLength(0);
  });

  it('recovers from a transient DOM.getDocument failure and fails closed on persistent failure or navigation', async () => {
    const host = node('div');
    const recovered = setUp({ main: page([host]), closedHost: 42, refs: new Map([[42, host]]) });
    const baseRec = recovered.sendCommand.getMockImplementation()!;
    let docCalls = 0;
    recovered.sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'DOM.getDocument' && ++docCalls === 1) throw new Error('DOM_REBUILDING');
      return baseRec(target, method, params);
    });
    await expect(captureTabScreenshot(recovered.session)).resolves.toMatchObject({ maskedCount: 1 });
    expect(docCalls).toBe(2);
    expect(recovered.calls('Page.captureScreenshot')).toHaveLength(1);

    const persistent = setUp({ closedHost: 42 });
    const basePers = persistent.sendCommand.getMockImplementation()!;
    persistent.sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'DOM.getDocument') throw new Error('DOM_UNAVAILABLE');
      return basePers(target, method, params);
    });
    await expect(captureTabScreenshot(persistent.session)).rejects.toThrow('SCREENSHOT_MASK_FAILED');
    expect(persistent.calls('DOM.getDocument')).toHaveLength(2);
    expect(persistent.calls('Page.captureScreenshot')).toHaveLength(0);

    const navigated = setUp();
    const baseNav = navigated.sendCommand.getMockImplementation()!;
    navigated.sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'DOM.getDocument') { navigated.session.navs = 1; throw new Error('CONTEXT_GONE'); }
      return baseNav(target, method, params);
    });
    await expect(captureTabScreenshot(navigated.session)).rejects.toThrow('DOCUMENT_CHANGED');
    expect(navigated.calls('DOM.getDocument')).toHaveLength(1);
    expect(navigated.calls('Page.captureScreenshot')).toHaveLength(0);
  });

  it('fails closed with SCREENSHOT_MASK_FAILED and cleans up when the mask script throws or returns malformed data', async () => {
    for (const mode of ['throw', 'empty'] as const) {
      const host = node('div');
      const { session, calls, sendCommand } = setUp({ main: page([host]), closedHost: 42, refs: new Map([[42, host]]) });
      const base = sendCommand.getMockImplementation()!;
      sendCommand.mockImplementation(async (target, method, params) => {
        if (method === 'Runtime.callFunctionOn') {
          if (mode === 'throw') throw new Error('SCRIPT_CRASH');
          return { result: { value: undefined } };
        }
        return base(target, method, params);
      });
      await expect(captureTabScreenshot(session)).rejects.toThrow('SCREENSHOT_MASK_FAILED');
      expect(calls('Page.captureScreenshot')).toHaveLength(0);
      expect(calls('Runtime.releaseObjectGroup')).toHaveLength(1);
      expect(calls('Runtime.evaluate')).toHaveLength(1);
    }
  });

  it('limits the first full-page capture to sixteen million CSS pixels', async () => {
    const { session, calls } = setUp({ layout: { width: 4000, height: 20_000 }, capture: attempt => attempt ? DATA : LARGE });
    await expect(captureTabScreenshot(session, { fullPage: true })).resolves.toMatchObject({ clipped: true });
    expect(calls('Page.captureScreenshot').map(([, , params]) => params?.clip)).toEqual(
      Array.from({ length: 2 }, () => ({ x: 0, y: 0, width: 4000, height: 4000, scale: 1 })),
    );
  });

  it('masks sensitive fields and text in the main document and accessible frames, then restores them', async () => {
    const password = node('input', { type: 'PASSWORD', 'data-other': 'keep' });
    const sensitive = [
      password, node('input', { name: 'currentPwd' }), node('textarea', { id: 'billing_iban' }),
      node('input', { autocomplete: 'cc-number' }), node('input', { 'aria-label': 'Código TOTP' }),
      node('div', { contenteditable: 'plaintext-only', placeholder: 'DNI' }),
      node('p', {}, 'Contacto: person@example.test'), node('input', {}, '', 'eyJabc.def.ghi'),
      node('td', {}, '41111-111111-11111'), node('th', {}, '1234 5678-9012 3456'),
      node('p', {}, 'ES12 1234-5678 9012 3456 7890'), node('span', {}, '12345678-Z'),
    ];
    const nie = node('span', {}, 'X 1234567-L');
    const nested = page([nie]);
    const sameOrigin = page([Object.assign(node('iframe'), { contentDocument: nested.document })]);
    const iframe = Object.assign(node('iframe'), { contentDocument: sameOrigin.document });
    const readDetachedFrame = vi.fn(() => null);
    const gone = Object.defineProperty({ ...node('iframe'), isConnected: false }, 'contentDocument', { get: readDetachedFrame });
    const ordinary = [node('input', { id: 'shipping', placeholder: 'Discard' }), node('p', {}, '4111111111111112')];
    const main = page([...sensitive, ...ordinary, iframe, gone]);
    const { session } = setUp({ main, frames: [sameOrigin, nested], capture: () => {
      const attribute = markers(password)[0]!;
      expect(attribute).toMatch(/^data-browsen-mask-[\da-f-]{36}$/);
      for (const element of [...sensitive, nie]) expect(markers(element)).toEqual([attribute]);
      for (const element of ordinary) expect(markers(element)).toEqual([]);
      expect(main.styles.size).toBe(1);
      expect(nested.styles.size).toBe(1);
      return DATA;
    } });
    expect(await captureTabScreenshot(session)).toMatchObject({ maskedCount: sensitive.length + 1 });
    expect(readDetachedFrame).not.toHaveBeenCalled();
    for (const element of [...sensitive, nie]) expect(markers(element)).toEqual([]);
    expect(password.attributes).toEqual(new Map([['type', 'PASSWORD'], ['data-other', 'keep']]));
    expect(main.styles.size + nested.styles.size).toBe(0);
  });

  it('covers inaccessible iframes and frames, then restores their visibility', async () => {
    const throwing = Object.defineProperty(node('iframe'), 'contentDocument', {
      get: () => { throw new Error('Cross-origin'); },
    });
    const sourced = Object.assign(node('frame', { src: CROSS.url }), { contentDocument: null });
    const visible = Object.assign(node('iframe'), { contentDocument: null, getBoundingClientRect: () => ({ width: 10, height: 10 }) });
    const inaccessible = [throwing, sourced, visible];
    const empty = Object.assign(node('iframe'), { contentDocument: null });
    const main = page([...inaccessible, empty]);
    const { session, getComputedStyle } = setUp({ main, capture: () => {
      for (const element of inaccessible) {
        expect(markers(element)).toHaveLength(1);
        expect(getComputedStyle(element).getPropertyValue('opacity')).toBe('0');
      }
      expect(markers(empty)).toEqual([]);
      return DATA;
    } });
    expect(await captureTabScreenshot(session)).toMatchObject({ maskedCount: 3 });
    expect(main.styles.size).toBe(0);
    for (const element of inaccessible) {
      expect(markers(element)).toEqual([]);
      expect(getComputedStyle(element).getPropertyValue('opacity')).toBe('1');
    }
  });

  it.each(['navigation sequence', 'pagehide', 'URL'])('discards the screenshot if the %s changes during capture', async change => {
    const { session, events, location } = setUp({ capture: () => {
      if (change === 'navigation sequence') session.navs = 1;
      else if (change === 'pagehide') events.dispatchEvent(new Event('pagehide'));
      else location.href = 'https://example.test/other';
      return DATA;
    } });
    await expect(captureTabScreenshot(session)).rejects.toThrow('DOCUMENT_CHANGED');
  });

  it.each(['document', 'URL', 'connection'])('rejects a change in a masked subframe’s %s', async change => {
    const secret = node('input', { type: 'password' });
    const frame = page([secret]);
    const iframe = Object.assign(node('iframe'), { contentDocument: frame.document });
    const { session } = setUp({ main: page([iframe]), frames: [frame], capture: () => {
      expect(markers(secret)).toHaveLength(1);
      if (change === 'document') iframe.contentDocument = page().document;
      else if (change === 'URL') frame.document.location.href += '#other';
      else iframe.isConnected = false;
      return DATA;
    } });
    await expect(captureTabScreenshot(session)).rejects.toThrow('DOCUMENT_CHANGED');
    expect(markers(secret)).toEqual([]);
  });

  it.each(['before', 'during'])('rejects a new subframe loader %s capture', async when => {
    const subframe = { ...CROSS, loaderId: 'original' };
    const navigate = () => { subframe.loaderId = 'new-document'; };
    const { session, calls } = setUp({ subframe, ...(when === 'before' ? { onMasked: navigate } : {}),
      capture: () => { navigate(); return DATA; } });
    await expect(captureTabScreenshot(session)).rejects.toThrow('DOCUMENT_CHANGED');
    expect(calls('Page.captureScreenshot')).toHaveLength(when === 'before' ? 0 : 1);
  });

  it('discards a clip if the main frame navigates while measuring', async () => {
    const { session, calls } = setUp({ beforeLayout: () => { session.navs = 1; } });
    await expect(captureTabScreenshot(session, { fullPage: true })).rejects.toThrow('DOCUMENT_CHANGED');
    expect(calls('Page.createIsolatedWorld')).toHaveLength(0);
    expect(calls('Page.captureScreenshot')).toHaveLength(0);
  });

  it('gives restoration two seconds before discarding the capture', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      expect(ms).toBe(2_000);
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const { session } = setUp({ restore: () => new Promise(() => {}) });
    try {
      const result = expect(captureTabScreenshot(session)).rejects.toThrow('DOCUMENT_CHANGED');
      await vi.advanceTimersByTimeAsync(2_000);
      await result;
    } finally { timeout.mockRestore(); }
  });

  it('restores in the same execution context and clears the backup timer', async () => {
    vi.useFakeTimers();
    const { session, calls } = setUp({ capture: () => {
      expect(vi.getTimerCount()).toBe(1);
      return DATA;
    } });
    await captureTabScreenshot(session);
    expect(calls('Page.createIsolatedWorld')).toEqual([[session.root, 'Page.createIsolatedWorld', {
      frameId: MAIN.id, worldName: 'browsen-read',
    }]]);
    expect(calls('Runtime.callFunctionOn')[0]?.[2]?.executionContextId).toBe(7);
    expect(calls('Runtime.evaluate')[0]?.[2]?.contextId).toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restores the mask after 60 seconds and discards a capture still in progress', async () => {
    vi.useFakeTimers();
    const password = node('input', { type: 'password' });
    const { session } = setUp({ main: page([password]), capture: () => {
      vi.advanceTimersByTime(59_999);
      expect(markers(password)).toHaveLength(1);
      vi.advanceTimersByTime(1);
      expect(markers(password)).toEqual([]);
      return DATA;
    } });
    await expect(captureTabScreenshot(session)).rejects.toThrow('DOCUMENT_CHANGED');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('restores a CSSOM fallback when screenshot capture fails', async () => {
    const password = node('input', { type: 'password' });
    password.style.setProperty('filter', 'blur(1px)', 'important');
    password.style.setProperty('transition-property', 'opacity', '');
    const other = node('input', { type: 'password' });
    const main = page([password, other]);
    const { session } = setUp({ main, cssBlocked: true, capture: () => {
      for (const field of [password, other]) {
        expect(field.style.getPropertyValue('filter')).toBe('contrast(0)');
        expect(field.style.getPropertyValue('background-color')).toBe('rgb(154, 160, 166)');
      }
      throw new Error('CAPTURE_FAILED');
    } });
    await expect(captureTabScreenshot(session)).rejects.toThrow('CAPTURE_FAILED');
    expect(markers(password)).toEqual([]);
    expect(main.styles.size).toBe(0);
    expect(password.style.getPropertyValue('filter')).toBe('blur(1px)');
    expect(password.style.getPropertyPriority('filter')).toBe('important');
    expect(password.style.getPropertyValue('transition-property')).toBe('opacity');
    expect(password.style.getPropertyPriority('transition-property')).toBe('');
    expect(other.attributes).toEqual(new Map([['type', 'password']]));
    expect(other.style.length).toBe(0);
  });

  it('restores the mask when the request is cancelled after masking', async () => {
    const password = node('input', { type: 'password' });
    const main = page([password]);
    const { session, controller, calls } = setUp({ main, onMasked: () => controller.abort() });
    await expect(captureTabScreenshot(session)).rejects.toThrow('CANCELLED');
    expect(calls('Page.captureScreenshot')).toHaveLength(0);
    expect(markers(password)).toEqual([]);
    expect(main.styles.size).toBe(0);
  });

  it('honours the explicit masking opt-out', async () => {
    const main = page([node('input', { type: 'password' })]);
    const { session, calls } = setUp({ main });
    expect(await captureTabScreenshot(session, { maskSensitive: false })).toMatchObject({ maskedCount: 0 });
    expect(calls('Page.createIsolatedWorld')).toHaveLength(0);
  });

  it('captures the full scrollable area at scale 1', async () => {
    const { session, calls } = setUp();
    expect(await captureTabScreenshot(session, { fullPage: true })).not.toHaveProperty('clipped');
    expect(calls('Page.captureScreenshot')[0]?.[2]).toMatchObject({
      clip: { x: 0, y: 0, width: 900, height: 1900, scale: 1 }, captureBeyondViewport: true,
    });
  });

  it.each([false, true])('positions opaque labels in document coordinates with fullPage=%s', async fullPage => {
    const button = node('button', {}, 'Visible button', '', { left: 21, top: fullPage ? 850 : 34, width: 20, height: 15 });
    const main = page([button]);
    const { session, calls } = setUp({ main, refs: new Map([[42, button]]), capture: () => {
      expect(main.overlays.size).toBe(1);
      const [overlay] = main.overlays;
      expect(overlay?.style.cssText).toContain('pointer-events:none!important');
      expect(overlay?.style.cssText).toContain('z-index:2147483647!important');
      expect(overlay?.children.map(child => child.textContent)).toEqual([listTabRefs(session.tabId)[0]?.ref]);
      expect(overlay?.children[0]?.style.cssText).toContain(`left:121px!important;top:${fullPage ? 1050 : 234}px!important`);
      return DATA;
    } });
    if (fullPage) await readPageTree(session);
    else expect(listTabRefs(session.tabId)).toEqual([]);
    const treeReads = calls('Accessibility.getFullAXTree').length;
    expect(await captureTabScreenshot(session, { annotate: true, fullPage })).toMatchObject({ annotatedCount: 1 });
    expect(calls('Accessibility.getFullAXTree')).toHaveLength(treeReads + Number(!fullPage));
    expect(calls('Page.captureScreenshot')[0]?.[2]?.captureBeyondViewport).toBe(fullPage ? true : undefined);
    expect(main.overlays.size).toBe(0);
    expect(calls('Runtime.releaseObjectGroup')).toHaveLength(1);
  });

  it('applies the mask first and suppresses refs for sensitive fields, text and masked ancestors', async () => {
    const box = { left: 10, top: 10, width: 10, height: 10 };
    const password = node('input', { type: 'password' }, '', 'example', box);
    const credential = node('input', { name: 'billingApiKey' }, '', 'example', box);
    const contact = node('p', {}, 'Contacto: person@example.test', '', box);
    const editable = node('div', { contenteditable: 'true' }, 'person@example.test', '', box);
    const child = node('button', {}, 'Open', '', box);
    child.parentElement = editable;
    editable.childElementCount = 1;
    const sensitiveText = node('button', {}, 'Referencia 12345678-Z', '', box);
    const sensitiveName = node('button', { 'aria-label': 'Pasaporte' }, 'Show details', '', box);
    const masked = node('button', { 'data-browsen-mask-existing': '' }, 'Already marked', '', box);
    const ordinary = node('button', {}, 'Continue', '', box);
    const empty = node('button');
    const detached = { ...node('button', {}, '', '', box), isConnected: false };
    const label = node('label', { id: 'secret-label' }, 'Clave de acceso');
    const labelled = Object.assign(node('input', {}, '', 'opaque sample', box), { labels: [label] });
    const ariaLabelled = node('div', { contenteditable: 'true', 'aria-labelledby': 'secret-label' }, 'opaque sample', '', box);
    const elements = [password, credential, contact, editable, child, sensitiveText, sensitiveName,
      masked, ordinary, empty, detached, label, labelled, ariaLabelled];
    const main = page(elements);
    const refs = new Map<number, ReturnType<typeof node> | undefined>(elements.map((element, index) => [index + 1, element]));
    refs.set(42, undefined);
    const { session } = setUp({ main, refs, capture: () => {
        for (const element of [password, credential, contact, editable, sensitiveText, labelled, ariaLabelled]) {
          expect(markers(element)).toHaveLength(1);
        }
      expect(markers(child)).toEqual([]);
      // Found by the tester on 2026-12-24: covered fields had no number, so the agent could not tell which was which.
      expect([...main.overlays][0]?.children.map(badge => badge.textContent)).toEqual([1, 2, 9, 13]
        .map(id => listTabRefs(session.tabId).find(ref => ref.backendNodeId === id)?.ref));
      return DATA;
    } });
    expect(await captureTabScreenshot(session, { annotate: true })).toMatchObject({ maskedCount: 7, annotatedCount: 4 });
    expect(main.overlays.size).toBe(0);
    expect(markers(masked)).toEqual(['data-browsen-mask-existing']);
  });

  // Found by the tester on 2026-12-24: the screenshot showed what the text hides, and blanked whole invoice rows.
  it('masks what a sentence tells and keeps invoices, dates and ordinary words', async () => {
    const box = { left: 10, top: 10, width: 10, height: 10 };
    const make = (texts: string[]) => texts.map(text => node('p', {}, text, '', box));
    const secrets = make(['2100 0418 45 0200051332', '91 234 56 78', 'Fijo (91) 234 56 78', 'Tu contraseña temporal: Xy7#kLp9qW', 'Clave: Verano2026!', 'tu código es 493817', 'Tu PIN es 4821', 'https://a.test/reset/9f8e7d6c5b4a39281706',
      '-----BEGIN PRIVATE KEY----- MIIE', 'Recovery codes: 8f3k-29dl, x7pq-mm41', 'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY']);
    const plain = make(['F-11 2026-11-12 143,00 €', 'La contraseña es obligatoria', 'Código de producto 493817', 'Expediente 2026/000045678', '1.234.567,89 €', '192.168.1.20', 'Años 2023 2024 2025 2026']);
    const { session } = setUp({ main: page([...secrets, ...plain]), capture: () => {
      expect(secrets.map(item => markers(item).length)).toEqual(secrets.map(() => 1));
      expect(plain.map(item => markers(item).length)).toEqual(plain.map(() => 0));
      return DATA;
    } });
    expect(await captureTabScreenshot(session, {})).toMatchObject({ maskedCount: secrets.length });
  });

  // Found by the tester on 2026-12-24: the table after the "Contraseña" field went missing, taken for its value.
  it('covers what follows a secret label only when the label has no field of its own', async () => {
    const box = { left: 10, top: 10, width: 10, height: 10 };
    const after = (field: object | null, text: string) => Object.assign(node('p', {}, text, '', box),
      { querySelector: () => null, previousElementSibling: Object.assign(node('label', {}, 'Contraseña', '', box), { querySelector: () => field }) });
    const value = after(null, 'girasoles'), table = after({}, 'Red Casa');
    const { session } = setUp({ main: page([value, table]), capture: () => {
      expect(markers(value)).toHaveLength(1);
      expect(markers(table)).toEqual([]);
      return DATA;
    } });
    expect(await captureTabScreenshot(session, {})).toMatchObject({ maskedCount: 1 });
  });

  // Found by the tester on 2026-12-24: a social security number stayed readable in screenshots.
  it('masks a social security number and leaves dates and order numbers alone', async () => {
    const box = { left: 10, top: 10, width: 10, height: 10 };
    const social = node('p', {}, 'Seguridad Social: 28 12345678 40', '', box);
    const others = ['Seguridad Social: 281234567840', 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'Cuenta 21000418450200051332'].map(text => node('p', {}, text, '', box));
    const plain = ['Entrega 24/12/2026', 'Pedido 2026-0042', 'Seguimiento 00340434161094015902', '83669f1a9c0b4d2e8f7a6b5c4d3e2f1a0b9c8d7e'].map(text => node('p', {}, text, '', box));
    const { session } = setUp({ main: page([social, ...others, ...plain]), capture: () => {
      for (const secret of [social, ...others]) expect(markers(secret)).toHaveLength(1);
      expect(plain.flatMap(markers)).toEqual([]);
      return DATA;
    } });
    expect(await captureTabScreenshot(session, {})).toMatchObject({ maskedCount: 4 });
  });

  // Found by the tester on 2026-12-17: a button inside a box labelled like a card had no badge.
  it('annotates a control inside a container whose name only sounds sensitive', async () => {
    const box = { left: 10, top: 10, width: 10, height: 10 };
    const card = node('div', { 'aria-label': 'Tarjeta de crédito' }, 'Tarjeta Azul', '', box);
    const button = node('button', {}, 'Acción visual', '', box);
    button.parentElement = card;
    card.childElementCount = 1;
    const main = page([card, button]);
    const refs = new Map<number, ReturnType<typeof node> | undefined>([[1, button]]);
    const { session } = setUp({ main, refs });
    expect(await captureTabScreenshot(session, { annotate: true })).toMatchObject({ annotatedCount: 1 });
  });

  it('limits annotations to 60 refs and skips out-of-process frames', async () => {
    const buttons = Array.from({ length: 64 }, () => node('button', {}, 'Open', '', { left: 0, top: 0, width: 15, height: 15 }));
    const main = page(buttons);
    const refs = new Map(buttons.map((button, index) => [index + 1, button]));
    const { session, calls } = setUp({ main, refs });
    expect(await captureTabScreenshot(session, { annotate: true })).toMatchObject({ annotatedCount: 60 });
    expect(calls('DOM.resolveNode')).toHaveLength(60);

    const cross = setUp({ main, cross: true, refs });
    expect(await captureTabScreenshot(cross.session, { annotate: true })).toMatchObject({ annotatedCount: 0 });
    expect(cross.calls('DOM.resolveNode')).toHaveLength(0);
  });

  it.each(['error', 'abort', 'timer', 'pagehide', 'navigation'])('cleans annotation-only captures on %s', async reason => {
    vi.useFakeTimers();
    const button = node('button', {}, 'Continue', '', { left: 1, top: 2, width: 20, height: 10 });
    const password = node('input', { type: 'password' }, '', 'example', { left: 1, top: 2, width: 20, height: 10 });
    const main = page([button, password]);
    const { session, calls, controller, events } = setUp({ main, refs: new Map([[1, button], [2, password]]), capture: () => {
      expect([...main.overlays][0]?.children).toHaveLength(2);
      expect(markers(password)).toEqual([]);
      if (reason === 'error') throw new Error('CAPTURE_FAILED');
      if (reason === 'abort') {
        controller.abort();
        return new Promise<string>(() => {});
      }
      if (reason === 'timer') {
        vi.advanceTimersByTime(59_999);
        expect(main.overlays.size).toBe(1);
        vi.advanceTimersByTime(1);
        expect(main.overlays.size).toBe(0);
      }
      if (reason === 'pagehide') events.dispatchEvent(new Event('pagehide'));
      if (reason === 'navigation') session.navs = 1;
      return DATA;
    } });
    const error = reason === 'error' ? 'CAPTURE_FAILED' : reason === 'abort' ? 'CANCELLED' : 'DOCUMENT_CHANGED';
    await expect(captureTabScreenshot(session, { annotate: true, maskSensitive: false })).rejects.toThrow(error);
    expect(main.overlays.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(calls('Page.createIsolatedWorld')).toHaveLength(2);
  });

  it.each(['ref', 'find'])('scrolls and crops the element resolved by %s', async mode => {
    const { session, calls, sendCommand } = setUp();
    const find = { role: 'button', name: 'Save', exact: true };
    const options = mode === 'ref' ? { ref: await findElement(session, find) } : { find };
    expect(await captureTabScreenshot(session, { ...options, fullPage: true })).toMatchObject({ clipped: true });
    expect(sendCommand.mock.calls.filter(([, method, params]) => method.startsWith('DOM.') && params?.depth !== 0)).toEqual([
      [session.root, 'DOM.scrollIntoViewIfNeeded', { backendNodeId: 42 }],
      [session.root, 'DOM.getBoxModel', { backendNodeId: 42 }],
      [session.root, 'DOM.getDocument', { depth: -1, pierce: true }],
    ]);
    expect(calls('Page.captureScreenshot')[0]?.[2]).toMatchObject({
      clip: { x: 110, y: 220, width: 40, height: 40, scale: 1 }, captureBeyondViewport: true,
    });
  });

  it('rejects a cross-origin element before scrolling or capturing', async () => {
    const { session, calls } = setUp({ cross: true });
    await expect(captureTabScreenshot(session, { find: { name: 'Save' } })).rejects.toThrow('CROSS_ORIGIN_CLIP_UNSUPPORTED');
    expect(calls('DOM.scrollIntoViewIfNeeded')).toHaveLength(0);
    expect(calls('Page.captureScreenshot')).toHaveLength(0);
  });

  it('rejects a box without positive area', async () => {
    const { session, calls } = setUp({ border: [10, 20, 10, 20, 10, 55, 10, 55] });
    await expect(captureTabScreenshot(session, { find: { name: 'Save' } })).rejects.toThrow('ELEMENT_NOT_VISIBLE');
    expect(calls('Page.captureScreenshot')).toHaveLength(0);
  });

  it.each([1, 2])('fits the base64 budget after %i WebP retries and keeps the mask in place', async retries => {
    const password = node('input', { type: 'password' });
    const main = page([password]);
    const limit = LARGE.slice(0, 700_000);
    const { session, calls } = setUp({ main, capture: attempt => {
      expect(markers(password)).toHaveLength(1);
      return attempt < retries ? LARGE : limit;
    } });
    expect(await captureTabScreenshot(session, { format: 'png' })).toMatchObject({
      mimeType: 'image/webp', data: limit, bytes: 525_000, downgraded: true, maskedCount: 1,
    });
    expect(calls('Page.captureScreenshot').map(([, , params]) => [params?.format, params?.quality]))
      .toEqual([['png', undefined], ['webp', 55], ['webp', 30]].slice(0, retries + 1));
    expect(markers(password)).toEqual([]);
  });

  it('throws SCREENSHOT_TOO_LARGE after its retries and restores the mask', async () => {
    const password = node('input', { type: 'password' });
    const main = page([password]);
    const { session, calls } = setUp({ main, capture: () => LARGE });
    await expect(captureTabScreenshot(session)).rejects.toThrow('SCREENSHOT_TOO_LARGE');
    expect(calls('Page.captureScreenshot').map(([, , params]) => [params?.format, params?.quality]))
      .toEqual([['webp', 75], ['webp', 55], ['webp', 30], ['webp', 30], ['webp', 30]]);
    expect(markers(password)).toEqual([]);
    expect(main.styles.size).toBe(0);
  });

  // Found by the tester on 2026-12-24: the whole page of a long table always failed.
  it('makes a whole page smaller when it is still too big at the lowest quality', async () => {
    const { session, calls } = setUp({ capture: attempt => attempt < 3 ? LARGE : DATA });
    expect(await captureTabScreenshot(session, { fullPage: true })).toMatchObject({ downgraded: true, scale: 0.5 });
    expect(calls('Page.captureScreenshot')).toHaveLength(4);
  });

  it('zooms into a viewport region at full size and says how image pixels map back to the viewport', async () => {
    const main = page([]);
    Object.assign(main.document.documentElement, { clientWidth: 1920, clientHeight: 869 });
    const { session, calls } = setUp({ main });
    const shrunk = await captureTabScreenshot(session, { maskSensitive: false });
    expect(shrunk).toMatchObject({ scale: Number((800 / 1920).toFixed(4)) });
    const zoom = await captureTabScreenshot(session, { region: { x: 1800, y: 40, width: 400, height: 100 } });
    expect(calls('Page.captureScreenshot')[1]?.[2]).toMatchObject({ clip: { x: 1900, y: 240, width: 120, height: 100, scale: 1 } });
    expect(zoom).toMatchObject({ offset: { x: 1800, y: 40 } });
    expect(zoom).not.toHaveProperty('scale');
    expect(zoom).not.toHaveProperty('trimmed');
    await expect(captureTabScreenshot(session, { region: { x: 1, y: 1, width: 1, height: 1 }, fullPage: true })).rejects.toThrow('INVALID_REGION');
    // A region wholly outside the viewport is an error, not a silent 1x1 crop at the edge.
    await expect(captureTabScreenshot(session, { region: { x: 99_999, y: 10, width: 50, height: 50 } })).rejects.toThrow('REGION_OUTSIDE_VIEWPORT');
  });

  it('downscales wide viewports to maxWidth 800 by default and allows native width with maxWidth 0', async () => {
    const button = node('button', {}, 'Export', '', { left: 10, top: 20, width: 60, height: 24 });
    const main = page([button]);
    Object.assign(main.document.documentElement, { clientWidth: 1920, clientHeight: 869 });
    const { session, calls } = setUp({ main, refs: new Map([[42, button]]) });
    await expect(captureTabScreenshot(session, { annotate: true })).resolves.toMatchObject({ annotatedCount: 1 });
    expect(calls('Page.captureScreenshot')[0]?.[2]).toMatchObject({
      clip: { x: 100, y: 200, width: 1920, height: 869, scale: 800 / 1920 },
    });
    expect(calls('Page.captureScreenshot')[0]?.[2]?.captureBeyondViewport).toBeUndefined();

    await expect(captureTabScreenshot(session, { maxWidth: 0 })).resolves.toMatchObject({ maskedCount: 0 });
    expect(calls('Page.captureScreenshot')[1]?.[2]?.clip).toBeUndefined();

    await captureTabScreenshot(session, { maskSensitive: false });
    expect(calls('Page.captureScreenshot')[2]?.[2]).toMatchObject({
      clip: { x: 100, y: 200, width: 1920, height: 869, scale: 800 / 1920 },
    });

    const hiDpiMain = page([node('button', {}, 'Export', '', { left: 10, top: 20, width: 60, height: 24 })]);
    Object.assign(hiDpiMain.document.documentElement, { clientWidth: 1280, clientHeight: 520 });
    const hiDpi = setUp({ main: hiDpiMain, devicePixelRatio: 1.25 });
    await captureTabScreenshot(hiDpi.session);
    expect(hiDpi.calls('Page.captureScreenshot')[0]?.[2]).toMatchObject({
      clip: { x: 100, y: 200, width: 1280, height: 520, scale: 800 / (1280 * 1.25) },
    });
  });
});

function canvasPixels(width: number, height: number, box?: { x: number; y: number; width: number; height: number }) {
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  if (box) for (let y = box.y; y < box.y + box.height; y++) {
    for (let x = box.x; x < box.x + box.width; x++) rgba.set([20, 60, 156], (y * width + x) * 4);
  }
  return rgba;
}

describe('captureTabScreenshot in a covered or minimized window', () => {
  it('keeps the tab painting with a tiny screencast during the capture, acks its frames and stops it', async () => {
    const { session, calls, cdpListeners, sendCommand } = setUp({
      capture: () => {
        expect(cdpListeners.size).toBe(1);
        for (const listener of cdpListeners) {
          listener({ tabId: session.tabId }, 'Page.screencastFrame', { sessionId: 7 });
          listener({ tabId: session.tabId, sessionId: 'child' }, 'Page.screencastFrame', { sessionId: 8 });
          listener({ tabId: session.tabId + 1000 }, 'Page.screencastFrame', { sessionId: 9 });
        }
        return DATA;
      },
    });
    await captureTabScreenshot(session);
    expect(calls('Page.startScreencast')).toEqual([[session.root, 'Page.startScreencast', { format: 'jpeg', quality: 10, maxWidth: 32, maxHeight: 32 }]]);
    expect(calls('Page.screencastFrameAck')).toEqual([[session.root, 'Page.screencastFrameAck', { sessionId: 7 }]]);
    expect(calls('Page.stopScreencast')).toHaveLength(1);
    expect(cdpListeners.size).toBe(0);
    const methods = sendCommand.mock.calls.map(([, method]) => method);
    expect(methods.indexOf('Page.stopScreencast')).toBeLessThan(methods.lastIndexOf('Runtime.evaluate'));
  });

  it('stops the screencast when the capture fails', async () => {
    const { session, calls, cdpListeners } = setUp({ capture: () => { throw new Error('boom'); } });
    await expect(captureTabScreenshot(session)).rejects.toThrow('boom');
    expect(calls('Page.stopScreencast')).toHaveLength(1);
    expect(cdpListeners.size).toBe(0);
  });
});

describe('contentBounds', () => {
  it('pads the box around content that differs from the background', () => {
    expect(contentBounds(canvasPixels(200, 100, { x: 50, y: 30, width: 20, height: 10 }), 200, 100))
      .toEqual({ x: 42, y: 22, width: 36, height: 26 });
  });

  it('ignores compression noise within the tolerance and keeps uniform or mostly full images', () => {
    const noisy = canvasPixels(100, 100);
    noisy.set([240, 236, 250], 0);
    noisy.set([235, 255, 240], (50 * 100 + 50) * 4);
    expect(contentBounds(noisy, 100, 100)).toBeUndefined();
    expect(contentBounds(canvasPixels(100, 100, { x: 5, y: 5, width: 90, height: 90 }), 100, 100)).toBeUndefined();
    expect(contentBounds(new Uint8ClampedArray(8), 2, 2)).toBeUndefined();
  });
});

describe('captureTabScreenshot trimming', () => {
  function stubCodec(width: number, height: number, box?: { x: number; y: number; width: number; height: number }, type?: string) {
    const close = vi.fn();
    const drawn: number[][] = [];
    const encoded: { type: string; quality?: number }[] = [];
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width, height, close })));
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() {
        return {
          drawImage: (_: unknown, ...args: number[]) => { drawn.push(args); },
          getImageData: () => ({ data: canvasPixels(width, height, box) }),
        };
      }
      async convertToBlob(options: { type: string; quality?: number }) {
        encoded.push(options);
        return new Blob([new Uint8Array([1, 2, 3])], { type: type ?? options.type });
      }
    });
    return { close, drawn, encoded };
  }

  it('crops blank margins from the single capture and re-encodes near-losslessly', async () => {
    const { session, calls } = setUp();
    const codec = stubCodec(800, 325, { x: 100, y: 20, width: 400, height: 50 });
    await expect(captureTabScreenshot(session, { quality: 60 })).resolves.toMatchObject({
      data: 'AQID', bytes: 3, mimeType: 'image/webp', trimmed: true,
    });
    expect(calls('Page.captureScreenshot')).toHaveLength(1);
    expect(codec.drawn.at(-1)).toEqual([92, 12, 416, 66, 0, 0, 416, 66]);
    expect(codec.encoded).toEqual([{ type: 'image/webp', quality: 0.9 }]);
    expect(codec.close).toHaveBeenCalledOnce();
  });

  it('keeps the capture for full pages, pages without margins and unsupported encoders', async () => {
    const { session } = setUp();
    stubCodec(800, 325);
    await expect(captureTabScreenshot(session)).resolves.not.toHaveProperty('trimmed');
    stubCodec(800, 325, { x: 100, y: 20, width: 400, height: 50 }, 'image/png');
    await expect(captureTabScreenshot(session)).resolves.toMatchObject({ data: DATA, mimeType: 'image/webp' });
    const codec = stubCodec(800, 325, { x: 100, y: 20, width: 400, height: 50 });
    await expect(captureTabScreenshot(session, { fullPage: true })).resolves.not.toHaveProperty('trimmed');
    expect(codec.encoded).toHaveLength(0);
  });
});
