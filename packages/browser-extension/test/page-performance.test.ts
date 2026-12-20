import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { auditPageAccessibility, readPerformance } from '../src/mv3/page-performance.js';
import { auditAccessibility, readVitals } from '../src/page/performance.js';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function timeline(values: number[], shifts: object[] = []) {
  const [lcp, inp, fcp, ttfb] = values;
  const entries: Record<string, object[]> = {
    'largest-contentful-paint': [{ startTime: lcp, element: { localName: 'h1', innerText: 'Contact user@example.test for help' } }],
    'layout-shift': shifts,
    event: [{ startTime: 9, interactionId: 1, duration: 999 }, { startTime: 20, interactionId: 0, duration: 999 },
      { startTime: 20, interactionId: 2, duration: inp }],
  };
  const disconnect = vi.fn();
  const observe = vi.fn();
  class Observer {
    static supportedEntryTypes = Object.keys(entries);
    type = '';
    observe(options: { type: string }) { this.type = options.type; observe(options); }
    takeRecords() { return entries[this.type]; }
    disconnect() { disconnect(); }
  }
  return {
    observe, disconnect,
    globals: {
      PerformanceObserver: Observer, setTimeout,
      performance: {
        now: () => 10,
        getEntriesByName: () => [{ startTime: fcp }],
        getEntriesByType: () => [{ startTime: 0, responseStart: ttfb }],
      },
    },
  };
}

it.each([
  [[2500, 200, 1800, 800], 0.1, 'good'],
  [[4000, 500, 3000, 1800], 0.25, 'needs-improvement'],
  [[4001, 501, 3001, 1801], 0.251, 'poor'],
] as const)('uses inclusive web.dev thresholds for %j', async (values, cls, rating) => {
  const { globals, observe, disconnect } = timeline([...values], [{ startTime: 1, value: cls }]);
  const result = await runInNewContext(`(${readVitals.toString()})(0)`, globals);
  expect(result).toMatchObject({
    lcp: { value: values[0], rating }, inp: { value: values[1], rating }, cls: { value: cls, rating },
    fcp: { value: values[2], rating }, ttfb: { value: values[3], rating },
  });
  expect(result.lcpElement).toEqual({ tag: 'h1', text: 'Contact user@example.test for help' });
  expect(observe).toHaveBeenCalledWith({ type: 'event', buffered: true, durationThreshold: 16 });
  expect(disconnect).toHaveBeenCalledTimes(3);
});

it('keeps the largest CLS session, splitting at a one-second gap and at five seconds', async () => {
  const shifts = [0, 900, 1800, 2700, 3600, 4500, 5000, 6000].map(startTime => ({ startTime, value: 0.04 }));
  const { globals } = timeline([1, 1, 1, 1], [...shifts, { startTime: 6200, value: 1, hadRecentInput: true }]);
  const result = await runInNewContext(`(${readVitals.toString()})(0)`, globals);
  expect(result.cls).toEqual({ value: 0.24, rating: 'needs-improvement' });
});

class FixtureElement {
  id: string;
  tabIndex: number;
  firstChild: { nodeType: number; textContent: string } | null;
  parentElement?: FixtureElement;
  children: FixtureElement[] = [];
  shadowRoot?: { children: FixtureElement[] };
  root: object | undefined;
  labels?: FixtureElement[];
  constructor(readonly localName: string, readonly innerText = '', readonly attrs: Record<string, string> = {}) {
    this.id = attrs.id ?? '';
    this.tabIndex = Number(attrs.tabindex ?? (['button', 'input'].includes(localName) ? 0 : -1));
    this.firstChild = innerText ? { nodeType: 3, textContent: innerText } : null;
  }
  get classList() { return { item: () => this.attrs.class ?? null }; }
  get textContent() { return this.innerText; }
  getAttribute(name: string) { return this.attrs[name] ?? null; }
  hasAttribute(name: string) { return Object.hasOwn(this.attrs, name); }
  getRootNode() { return this.root; }
  getClientRects() { return this.hasAttribute('hidden') ? [] : [1]; }
  matches(selector: string) { return selector === ':disabled' && this.hasAttribute('disabled'); }
  append(...children: FixtureElement[]) {
    this.children.push(...children);
    for (const child of children) child.parentElement = this;
    return this;
  }
}

const el = (tag: string, text?: string, attrs?: Record<string, string>) => new FixtureElement(tag, text, attrs);
function dom(html: FixtureElement) {
  function* walk(root: { children: FixtureElement[] }): Generator<FixtureElement> {
    for (const child of root.children) {
      child.root = root === document || 'host' in root ? root : child.parentElement?.root;
      yield child;
      yield* walk(child);
    }
  }
  const document = {
    documentElement: html, children: [html],
    createTreeWalker(root: { children: FixtureElement[] }) {
      const iterator = walk(root);
      return { nextNode: () => iterator.next().value ?? null };
    },
  };
  return {
    document, CSS: { escape: (value: string) => value },
    getComputedStyle: (node: FixtureElement) => ({
      color: node.attrs.color ?? 'rgb(0, 0, 0)', backgroundColor: node.attrs.bg ?? 'rgba(0, 0, 0, 0)',
      backgroundImage: node.attrs.image ?? 'none', fontSize: node.attrs.size ?? '16px',
      fontWeight: node.attrs.weight ?? '400', opacity: '1', visibility: 'visible',
      display: node.hasAttribute('hidden') ? 'none' : 'block',
    }),
  };
}

it('checks names, headings, focus and references, including open shadow roots', () => {
  const label = el('label', 'Full name', { for: 'name' });
  const named = el('input', '', { id: 'name' });
  named.labels = [label];
  const host = el('div');
  host.shadowRoot = Object.assign({ children: [el('img'), el('span', '', { id: 'same' })] }, { host });
  const root = el('html').append(
    label, named, el('input', '', { placeholder: 'Type here' }),
    el('input', '', { 'aria-labelledby': 'label' }), el('span', 'Age', { id: 'label' }),
    el('button', '', { tabindex: '2' }), el('button', '', { 'aria-label': 'Save' }),
    el('button').append(el('img', '', { alt: 'Close' })), el('a', '', { href: '/' }), el('a', 'Home', { href: '/' }),
    el('img', '', { alt: '' }), el('img', '', { hidden: '' }), el('span', 'A', { id: 'same' }),
    el('span', 'B', { id: 'same' }), el('div', '', { 'aria-describedby': 'same' }),
    el('span', '', { id: 'unused' }), el('span', '', { id: 'unused' }),
    el('h1', 'Start'), el('h3'), el('h2', 'Next'), el('iframe'), el('iframe', '', { title: 'Preview' }),
    el('div', '', { 'aria-hidden': 'true' }).append(el('button', 'Hidden'), el('button', '', { disabled: '' })), host,
  );
  const result = runInNewContext(`(${auditAccessibility.toString()})(5000)`, dom(root)) as ReturnType<typeof auditAccessibility>;
  expect(Object.fromEntries(result.rules.map(rule => [rule.id, rule.count]))).toEqual({
    'html-has-lang': 1, label: 1, tabindex: 1, 'button-name': 1, 'link-name': 1, 'duplicate-id-aria': 1,
    'empty-heading': 1, 'heading-order': 1, 'frame-title': 1, 'aria-hidden-focus': 1, 'image-alt': 1,
  });
  expect(result.rules.find(rule => rule.id === 'duplicate-id-aria')?.examples).toEqual([{ selector: 'span#same', text: 'B' }]);
});

it('uses computed AA ratios for normal, large and bold text and skips image backgrounds', () => {
  const gray = 'rgb(135, 135, 135)';
  const root = el('html', '', { lang: 'en' }).append(
    el('p', 'Normal', { color: gray }), el('p', 'Large', { size: '24px', color: gray }),
    el('p', 'Bold', { size: '19px', weight: '700', color: gray }),
    el('p', 'Readable', { color: 'rgb(100, 100, 100)' }),
    el('p', 'Transparent ink', { color: 'rgba(0, 0, 0, 0.3)' }),
    el('div', '', { bg: 'rgb(0, 0, 0)' }).append(el('p', 'Black on black')),
    el('div', '', { image: 'linear-gradient(white, black)' }).append(el('p', 'Image', { color: gray })),
  );
  const result = runInNewContext(`(${auditAccessibility.toString()})(5000)`, dom(root));
  expect(result.rules).toEqual([{ id: 'color-contrast', impact: 'serious', count: 3, examples: [
    { selector: 'p', text: 'Normal' }, { selector: 'p', text: 'Transparent ink' }, { selector: 'p', text: 'Black on black' },
  ] }]);
});

it('caps DOM visits at 5000 and keeps at most five examples per rule', () => {
  const root = el('html', '', { lang: 'en' }).append(...Array.from({ length: 5000 }, () => el('img')));
  const result = runInNewContext(`(${auditAccessibility.toString()})(7000)`, dom(root));
  expect(result).toMatchObject({ scanned: 5000, truncated: true, rules: [{ id: 'image-alt', count: 4999 }] });
  expect(result.rules[0].examples).toHaveLength(5);
  expect(runInNewContext(`(${auditAccessibility.toString()})(1)`, dom(el('html')))).toMatchObject({ scanned: 1, truncated: false });
});

type Listener = (source: TabSession['root'], method: string, params?: object) => void;
function setup(globals: object = {}, trace: 'ok' | 'reject' | 'silent' | 'large' | 'tab' | 'tab-two' = 'ok') {
  const root = { tabId: 7 };
  const controller = new AbortController();
  const listeners = new Set<Listener>();
  const emit = (method: string, params?: object, source = root) => {
    for (const listener of listeners) listener(source, method, params);
  };
  const sendCommand = vi.fn(async (_target: TabSession['root'], method: string, params?: Record<string, unknown>) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F0' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 3 };
    if (method === 'Runtime.evaluate') return { result: { value: await runInNewContext(String(params?.expression), globals) } };
    if (method === 'Performance.getMetrics') return { metrics: [
      { name: 'JSHeapUsedSize', value: 300 }, { name: 'TaskDuration', value: 0.2 }, { name: 'Unwanted', value: 5 },
    ] };
    if (method === 'Tracing.start' && trace === 'reject') throw Error('Tracing not supported');
    if (method === 'Tracing.end' && trace !== 'reject' && trace !== 'silent') {
      const event = (name: string, ts: number, dur: number, pid = 5, url?: string) =>
        ({ ph: 'X', name, ts, dur, pid, tid: 2, args: { data: { url } } });
      emit('Tracing.tracingComplete', {}, { tabId: 8 });
      emit('Tracing.dataCollected', { value: [
        // chrome.debugger traces a tab without TracingStartedInBrowser (seen in Chrome 159).
        ...(trace.startsWith('tab') ? [] : [{ name: 'TracingStartedInBrowser', args: { data: { frames: [{ frame: 'F0', processId: 5 }] } } }]),
        { name: 'thread_name', pid: 5, tid: 2, args: { name: 'CrRendererMain' } },
        ...(trace === 'tab-two' ? [{ name: 'thread_name', pid: 42, tid: 2, args: { name: 'CrRendererMain' } },
          { ph: 'I', name: 'EventDispatch', ts: 0, pid: 5, tid: 2, args: { data: { frame: 'F0' } } }] : []),
        // Chrome 159 nests RunTask in ThreadControllerImpl::RunTask for the same task (tester, 2026-12-17).
        event('ThreadControllerImpl::RunTask', 0, 80_000), event('RunTask', 0, 80_000), event('FunctionCall', 0, 40_000, 5, 'https://app.test/a.js?private=1#b'),
        event('Layout', 10_000, 10_000), event('Paint', 25_000, 5000), event('RunTask', 100_000, 50_000),
        event('RunTask', 0, 999_000, 42),
        ...(trace === 'large' ? Array.from({ length: 5100 }, (_, i) => event('RunTask', 150_000 + i * 90_000, 60_000)) : []),
      ] });
      queueMicrotask(() => emit('Tracing.tracingComplete', { dataLossOccurred: false }));
    }
    return {};
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent: {
    addListener: (listener: Listener) => listeners.add(listener),
    removeListener: (listener: Listener) => listeners.delete(listener),
  } } });
  const session: TabSession = {
    root, tabId: root.tabId, target: () => root, children: new Map(), inflight: new Map(), networkTracked: false,
    loading: false, signal: controller.signal, remaining: () => Infinity,
    check() { if (controller.signal.aborted) throw new Error('CANCELLED'); },
  };
  return { session, sendCommand, listeners, controller };
}

it('reads vitals and metrics by default and redacts LCP text', async () => {
  const { session, sendCommand } = setup(timeline([10, 20, 30, 40]).globals);
  const result = await readPerformance(session, { listenMs: 0 });
  expect(result).toMatchObject({ vitals: { lcpElement: { tag: 'h1', text: 'Contact [REDACTED] for help' } },
    metrics: { JSHeapUsedSize: 300, TaskDuration: 0.2 } });
  expect(result.metrics).not.toHaveProperty('Unwanted');
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Runtime.evaluate', expect.objectContaining({ contextId: 3, awaitPromise: true }));
  expect(sendCommand.mock.calls.map(call => call[1]).slice(-3)).toEqual([
    'Performance.enable', 'Performance.getMetrics', 'Performance.disable',
  ]);
});

it('redacts audit examples', async () => {
  const { session } = setup(dom(el('html', '', { lang: 'en' }).append(el('h1', 'user@example.test', { tabindex: '1' }))));
  const result = await auditPageAccessibility(session, { limit: 2 });
  expect(result.rules[0]?.examples).toEqual([{ selector: 'h1', text: '[REDACTED]' }]);
});

it('summarizes the inspected renderer, avoids double counting and strips URL query and fragment', async () => {
  vi.useFakeTimers();
  const { session, listeners } = setup();
  const pending = readPerformance(session, { vitals: false, metrics: false, traceMs: 500 });
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toEqual({ trace: {
    categoryMs: { scripting: 25, rendering: 10, painting: 5, other: 90 },
    longTasks: [{ durationMs: 80, scriptUrl: 'https://app.test/a.js' }], truncated: false,
  } });
  expect(listeners.size).toBe(0);
});

it('reports trace start failure while returning the metric snapshot', async () => {
  const { session, listeners, sendCommand } = setup({}, 'reject');
  expect(await readPerformance(session, { metrics: true, traceMs: 500 })).toEqual({
    metrics: { JSHeapUsedSize: 300, TaskDuration: 0.2 }, traceError: 'TRACE_START_FAILED',
  });
  expect(listeners.size).toBe(0);
  expect(sendCommand.mock.calls.map(call => call[1])).not.toContain('Tracing.end');
});

it.each(['tab', 'tab-two'] as const)('finds the renderer of a tab-scoped trace without TracingStartedInBrowser (%s)', async trace => {
  vi.useFakeTimers();
  const { session } = setup({}, trace);
  const pending = readPerformance(session, { traceMs: 500 });
  await vi.advanceTimersByTimeAsync(500);
  expect(await pending).toEqual({ trace: {
    categoryMs: { scripting: 25, rendering: 10, painting: 5, other: 90 },
    longTasks: [{ durationMs: 80, scriptUrl: 'https://app.test/a.js' }], truncated: false,
  } });
});

it('listens up to the documented 10 seconds', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = setup(timeline([10]).globals);
  const pending = readPerformance(session, { vitals: true, listenMs: 12_000 });
  await vi.advanceTimersByTimeAsync(10_000);
  await pending;
  const evaluate = sendCommand.mock.calls.find(call => call[1] === 'Runtime.evaluate');
  expect(String(evaluate?.[2]?.expression)).toMatch(/\)\(10000\)$/);
});

it('keeps metrics when the page does not answer the vitals in time', async () => {
  vi.useFakeTimers();
  const { session } = setup({ ...timeline([10]).globals, setTimeout: () => undefined });
  const pending = readPerformance(session, { listenMs: 0 });
  await vi.advanceTimersByTimeAsync(5000);
  expect(await pending).toEqual({ vitalsError: 'VITALS_TIMEOUT', metrics: { JSHeapUsedSize: 300, TaskDuration: 0.2 } });
});

it('returns only the requested parts', async () => {
  const { session, sendCommand } = setup(timeline([10, 20, 30, 40]).globals);
  expect(Object.keys(await readPerformance(session, { metrics: true }))).toEqual(['metrics']);
  expect(sendCommand.mock.calls.map(call => call[1])).not.toContain('Runtime.evaluate');
  sendCommand.mockClear();
  expect(Object.keys(await readPerformance(session, { vitals: true, listenMs: 0 }))).toEqual(['vitals']);
  expect(sendCommand.mock.calls.map(call => call[1])).not.toContain('Performance.getMetrics');
});

it('marks a capped trace and limits the long-task list to ten', async () => {
  vi.useFakeTimers();
  const { session } = setup({}, 'large');
  const pending = readPerformance(session, { vitals: false, metrics: false, traceMs: 500 });
  await vi.advanceTimersByTimeAsync(500);
  const result = await pending;
  expect(result.trace?.truncated).toBe(true);
  expect(result.trace?.longTasks).toHaveLength(10);
  // The 5000-event cap now holds the extra nested task, so one 60 ms task fewer is counted.
  expect(result.trace?.categoryMs.other).toBe(299_670);
});

it('cleans up a trace without a completion event and preserves cancellation', async () => {
  vi.useFakeTimers();
  const { session, listeners, sendCommand, controller } = setup({}, 'silent');
  const options = { vitals: false, metrics: false, traceMs: 500 };
  const timedOut = readPerformance(session, options);
  await vi.advanceTimersByTimeAsync(3500);
  expect(await timedOut).toEqual({ traceError: 'TRACE_TIMEOUT' });
  expect(listeners.size).toBe(0);
  const cancelled = expect(readPerformance(session, options)).rejects.toThrow('CANCELLED');
  await vi.advanceTimersByTimeAsync(10);
  controller.abort();
  await cancelled;
  expect(listeners.size).toBe(0);
  expect(sendCommand.mock.calls.filter(call => call[1] === 'Tracing.end')).toHaveLength(2);
});
