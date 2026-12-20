import { afterEach, expect, it, vi } from 'vitest';
import { evaluateIsolated, type TabSession } from '../src/mv3/cdp-session.js';
import { collectPage } from '../src/mv3/page-collect.js';
import { clearBatchApprovals, readLevel } from '../src/mv3/permissions.js';
import { runSteps } from '../src/mv3/run-steps.js';

vi.mock('../src/mv3/cdp-session.js', async original => ({
  ...await original<typeof import('../src/mv3/cdp-session.js')>(),
  evaluateIsolated: vi.fn(),
}));
vi.mock('../src/mv3/permissions.js', async original => ({
  ...await original<typeof import('../src/mv3/permissions.js')>(),
  readLevel: vi.fn(async () => 'no_ask'),
}));

vi.mock('../src/mv3/run-steps.js', async original => ({
  ...await original<typeof import('../src/mv3/run-steps.js')>(), runSteps: vi.fn(),
}));

const origin = 'https://list.test';
function setup(controller = new AbortController()) {
  const root = { tabId: 7 };
  const tab: TabSession = {
    tabId: 7, root, children: new Map(), target: () => root, signal: controller.signal,
    inflight: new Map(), networkTracked: false, loading: false, remaining: () => 10_000,
    check() { if (controller.signal.aborted) throw new Error('CANCELLED'); },
  };
  const sendCommand = vi.fn(async () => ({}));
  const removeListener = vi.fn();
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent: { addListener: vi.fn(), removeListener } } });
  vi.mocked(evaluateIsolated).mockResolvedValue({
    origin, path: '/', visible: 'hidden', scroll: 0, w: 200, h: 100, rows: [{ key: 'one', text: 'Item one' }],
  });
  const ctx = { attachedTabs: new Set<number>(), sendCollect: vi.fn(() => true) };
  return { tab, ctx, sendCommand, removeListener, controller };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('keeps painting and scrolls the background tab until the configured idle limit', async () => {
  const { tab, ctx, sendCommand, removeListener } = setup();
  const result = await collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', settleMs: 0, idle: 2 });
  expect(result).toEqual({ rounds: 2, endOfList: true });
  expect(ctx.sendCollect).toHaveBeenCalledWith({ visible: 'hidden' });
  expect(ctx.sendCollect.mock.calls).toHaveLength(4);
  expect(sendCommand).toHaveBeenCalledWith(tab.root, 'Page.startScreencast', expect.objectContaining({ maxWidth: 32, maxHeight: 32 }));
  expect(sendCommand.mock.calls.filter(call => (call as unknown[])[1] === 'Input.dispatchMouseEvent')).toHaveLength(2);
  expect(sendCommand).toHaveBeenCalledWith(tab.root, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: 100, y: 50, deltaX: 0, deltaY: 90 });
  expect(sendCommand).toHaveBeenCalledWith(tab.root, 'Page.stopScreencast', undefined);
  expect(removeListener).toHaveBeenCalledOnce();
});

it('stops painting and issuing wheel events when cancelled', async () => {
  const { tab, ctx, controller, sendCommand } = setup();
  const result = collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom' });
  const cancelled = expect(result).rejects.toThrow('CANCELLED');
  await vi.waitFor(() => expect(sendCommand).toHaveBeenCalledWith(tab.root, 'Input.dispatchMouseEvent', expect.anything()));
  controller.abort();
  await cancelled;
  expect(sendCommand).toHaveBeenLastCalledWith(tab.root, 'Page.stopScreencast', undefined);
});

it('rejects a delicate more control and read-only reloads before attaching capture', async () => {
  const { tab, ctx, sendCommand } = setup();
  await expect(collectPage(tab, ctx, { expectedOrigin: origin, more: { name: 'Delete' } })).rejects.toThrow('MORE_CONTROL_DELICATE');
  vi.mocked(readLevel).mockResolvedValueOnce('read_only');
  await expect(collectPage(tab, ctx, { expectedOrigin: origin, fresh: true })).rejects.toThrow('ACTION_NOT_ALLOWED');
  expect(sendCommand).not.toHaveBeenCalled();
});

it('invalidates load-more approvals when the user stops execution', async () => {
  const { tab, ctx } = setup();
  const approvals: (string | undefined)[] = [];
  vi.mocked(runSteps).mockImplementation(async (_tab, _args, _pdf, approval) => {
    approvals.push(approval?.approvedLabel);
    if (approval) approval.approvedLabel = 'More';
    return { ok: true, results: [] };
  });
  const args = { expectedOrigin: origin, source: 'dom', settleMs: 0, idle: 3, jobId: 'c_test', more: { name: 'More' } };
  await collectPage(tab, ctx, args);
  clearBatchApprovals();
  await collectPage(tab, ctx, args);
  expect(approvals).toEqual([undefined, 'More', undefined, 'More']);
});

// Found by the final tester on 2026-12-17: pressing "more" jumped to the button and skipped 13 of 45 rows.
it('presses more only once scrolling reaches the bottom so no row is skipped', async () => {
  const { tab, ctx } = setup();
  const scrolls = [0, 90, 180, 180, 270];
  const order: string[] = [];
  vi.mocked(evaluateIsolated).mockImplementation(async () => {
    const scroll = scrolls.shift() ?? 270;
    order.push(`read ${scroll}`);
    return { origin, path: '/', visible: 'hidden', scroll, w: 200, h: 100, rows: [] };
  });
  vi.mocked(runSteps).mockImplementation(async () => { order.push('more'); return { ok: true, results: [] }; });
  await collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', settleMs: 0, idle: 2, more: { name: 'More' } });
  expect(order.slice(0, 6)).toEqual(['read 0', 'read 90', 'read 180', 'read 180', 'more', 'read 270']);
});

it('does not press more again while the last round showed new rows', async () => {
  const { tab, ctx } = setup();
  const keys = ['a', 'a'];
  const order: string[] = [];
  vi.mocked(evaluateIsolated).mockImplementation(async () => {
    const key = keys.shift() ?? 'b';
    order.push(`read ${key}`);
    return { origin, path: '/', visible: 'hidden', scroll: 0, w: 200, h: 100, rows: [{ key, text: 'Item' }] };
  });
  vi.mocked(runSteps).mockImplementation(async () => { order.push('more'); return { ok: true, results: [] }; });
  await collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', settleMs: 0, idle: 4, more: { name: 'More' } });
  expect(order.slice(0, 7)).toEqual(['read a', 'read a', 'more', 'read b', 'read b', 'more', 'read b']);
});

// Found by the final tester on 2026-12-17: numbered pages that replace their rows (longer, shorter, with fixed
// headers, footers or sidebars) lost the rows above the button. The page now says when the last row read is gone.
it('goes back to the top when the last row read before "more" left the list', async () => {
  const { tab, ctx, sendCommand } = setup();
  const reads = [{ key: 'a1' }, { key: 'a1' }, { key: 'b9', gone: true }];
  const expressions: string[] = [];
  vi.mocked(evaluateIsolated).mockImplementation(async (_tab, expression) => {
    expressions.push(expression);
    const { key, gone = false } = reads.shift() ?? { key: 'b1' };
    return { origin, path: '/', visible: 'hidden', scroll: 0, w: 200, h: 100, rows: [{ key, text: key }], gone };
  });
  vi.mocked(runSteps).mockResolvedValue({ ok: true, results: [] });
  await collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', settleMs: 0, idle: 3, more: { name: 'Next' } });
  const wheel = (sendCommand.mock.calls as unknown[][]).filter(call => call[1] === 'Input.dispatchMouseEvent')
    .map(call => (call[2] as { deltaY: number }).deltaY);
  expect(wheel.slice(0, 3)).toEqual([90, 90, -1e6]);
  // Only the read right after pressing asks about the last row.
  expect(expressions.slice(0, 4).map(expression => expression.endsWith('(true,"a1")'))).toEqual([false, false, true, false]);
});

// Found by the final tester on 2026-12-17: <li data-id><article><a></article></li> gave every item twice.
it('keeps one row for a list item that only wraps an article', async () => {
  const { readList } = await import('../src/page/collect.js');
  const card = (tag: string, text: string, attrs: Record<string, string> = {}) => ({
    tagName: tag, innerText: text, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
    closest: () => null, getAttribute: (name: string) => attrs[name] ?? null,
    querySelector: (selector: string) => selector.startsWith('a[') ? { pathname: '/art/' + text } : null, querySelectorAll: () => [],
  });
  const items = [card('LI', 'Uno', { 'data-id': 'ART-1' }), card('ARTICLE', 'Uno'), card('LI', 'Dos', { 'data-id': 'ART-2' }), card('ARTICLE', 'Dos')];
  const main = { querySelectorAll: () => items };
  vi.stubGlobal('document', { elementFromPoint: () => null, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 200);
  vi.stubGlobal('innerHeight', 100);
  vi.stubGlobal('scrollY', 0);
  expect(readList(true).rows.map(row => row.key)).toEqual(['ART-1', 'ART-2']);
});

// Found in the real phase on 2026-12-18: Open Library's search tabs (one bare link each) filled the collection.
it('skips items made of one bare link when most of the list has fuller items', async () => {
  const { readList } = await import('../src/page/collect.js');
  // children: elements inside the link (a PyPI result holds a heading and a summary).
  const item = (text: string, href: string, linkText: string, links = 1, children = 0) => ({
    tagName: 'LI', innerText: text, textContent: ` ${text} `, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
    closest: () => null, getAttribute: () => null, querySelector: () => ({ pathname: href, href: origin + href }),
    querySelectorAll: () => Array.from({ length: links }, () => ({ textContent: linkText, children: { length: children } })),
  });
  const tabs = [item('Books', '/search', 'Books'), item('Authors', '/search/authors', 'Authors')];
  const results = [item('Don Quijote\nby Cervantes\n1605', '/works/OL1W', 'Don Quijote', 2),
    item('Novelas ejemplares\nby Cervantes', '/works/OL2W', 'Novelas ejemplares'), item('La Galatea\nby Cervantes', '/works/OL3W', 'La Galatea')];
  let items = [...tabs, ...results];
  const main = { querySelectorAll: () => items };
  vi.stubGlobal('document', { elementFromPoint: () => null, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/search' });
  vi.stubGlobal('innerWidth', 200);
  vi.stubGlobal('innerHeight', 100);
  vi.stubGlobal('scrollY', 0);
  const texts = () => readList(true).rows.map(row => row.text);
  expect(texts()).toEqual(results.map(result => result.innerText));
  // A list made mostly of plain links (a directory, a Wikipedia list) keeps them all.
  items = [...tabs, item('Madrid', '/wiki/Madrid', 'Madrid'), results[1]!];
  expect(texts()).toEqual(['Books', 'Authors', 'Madrid', 'Novelas ejemplares\nby Cervantes']);
  // Found in the real phase on 2026-12-19: PyPI results are one link each with a heading and a summary inside;
  // taking them for bare links left the collection empty next to a sidebar of fuller items.
  const packages = ['httpx 0.28.1 The next generation HTTP client', 'httpx-auth 0.23 Authentication for HTTPX', 'httpx-sse 0.4 SSE for HTTPX']
    .map((text, i) => item(text, '/project/p' + i, text, 1, 2));
  const filters = ['Python 3', 'MIT', 'Stable', 'Web'].map(name => item(name + '\n(120)', '/search/?c=' + name, name));
  items = [...packages, ...filters];
  expect(texts()).toEqual([...packages, ...filters].map(entry => entry.innerText));
});

// Found in the real phase on 2026-12-19: pkg.go.dev's only <li> in main are its tabs inside <nav>, so the repeated
// result blocks were never tried and the collection came back empty.
it('looks for repeated blocks when every list item sits in a nav', async () => {
  const { readList } = await import('../src/page/collect.js');
  const tab = { tagName: 'LI', innerText: 'Packages', closest: (selector: string) => selector.includes('nav') ? {} : null };
  const snippet = (name: string) => ({
    tagName: 'DIV', className: 'SearchSnippet', innerText: `${name}\nA Commander for modern Go CLI interactions`,
    getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }), closest: () => null, getAttribute: () => null,
    querySelector: () => ({ pathname: '/github.com/' + name, href: origin + '/github.com/' + name }), querySelectorAll: () => [],
  });
  const snippets = ['spf13/cobra', 'muesli/coral', 'cobra-shell/cobra'].map(snippet);
  const container = { children: snippets, firstElementChild: snippets[0] };
  const main = { querySelectorAll: (selector: string) => selector === 'div,section' ? [container] : [tab, tab] };
  vi.stubGlobal('document', { elementFromPoint: () => null, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/search' });
  vi.stubGlobal('innerWidth', 200);
  vi.stubGlobal('innerHeight', 100);
  vi.stubGlobal('scrollY', 0);
  expect(readList(true).rows.map(row => row.key)).toEqual(snippets.map(item => item.querySelector().href));
});

// Found by the final tester on 2026-12-17: a fixed <thead> row was the "first row", so a longer swapped page was
// not noticed, and the header itself came back as an item.
it('leaves table header rows out of the list', async () => {
  const { readList } = await import('../src/page/collect.js');
  const row = (text: string, cells: boolean) => ({
    tagName: 'TR', innerText: text, cells, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
    closest: () => null, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [],
  });
  const rows = [row('Codigo\tImporte', false), row('R1\t10', true), row('R2\t20', true)];
  // Like the browser: a selector with tr:has(td) skips rows without data cells, a bare tr keeps them.
  const main = { querySelectorAll: (selector: string) => rows.filter(r => r.cells || !/(?:^|,)tr:has\(td\)/.test(selector)) };
  vi.stubGlobal('document', { elementFromPoint: () => null, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 200);
  vi.stubGlobal('innerHeight', 100);
  vi.stubGlobal('scrollY', 0);
  expect(readList(true).rows.map(r => r.key)).toEqual(['R1\t10', 'R2\t20']);
  expect(readList(true, 'R2\t20').gone).toBe(false);
  expect(readList(true, 'R0\t0').gone).toBe(true);
});

// Found by the final tester on 2026-12-17: a short list paged by a button, with no scrollbar, stopped after a few
// pages because rounds that showed new rows without scrolling still counted as idle.
it('keeps pressing "more" while each page shows new rows without scrolling', async () => {
  const { tab, ctx } = setup();
  let page = 1;
  let pressed = false;
  const seen = new Set<string>();
  vi.mocked(evaluateIsolated).mockImplementation(async () => {
    const gone = pressed;
    pressed = false;
    seen.add(`p${page}`);
    return { origin, path: '/', visible: 'hidden', scroll: 0, w: 200, h: 100, rows: [{ key: `p${page}`, text: `p${page}` }], gone };
  });
  vi.mocked(runSteps).mockImplementation(async () => {
    if (page === 7) return { ok: false, results: [{ error: 'FIND_NO_MATCH' }] };
    page++;
    pressed = true;
    return { ok: true, results: [] };
  });
  await collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', settleMs: 0, idle: 3, more: { name: 'Siguiente' } });
  expect([...seen]).toEqual(['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7']);
});

// Found by the final tester on 2026-12-17: rows told apart only by ?id=N or #item-N collapsed into one.
it('tells rows apart by the query and fragment of their link', async () => {
  const { readList } = await import('../src/page/collect.js');
  const card = (href: string) => ({
    tagName: 'LI', innerText: 'Pedido ' + href.slice(-1), getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
    closest: () => null, getAttribute: () => null,
    querySelector: (selector: string) => selector.startsWith('a[') ? { pathname: '/pedido', href } : null, querySelectorAll: () => [],
  });
  const items = ['https://list.test/pedido?id=1', 'https://list.test/pedido?id=2', 'https://list.test/pedido#item-3'].map(card);
  const main = { querySelectorAll: () => items };
  vi.stubGlobal('document', { elementFromPoint: () => null, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 200);
  vi.stubGlobal('innerHeight', 100);
  vi.stubGlobal('scrollY', 0);
  expect(readList(true).rows.map(row => row.key)).toEqual(items.map(item => item.querySelector('a[href]')!.href));
});

// Found by the final tester on 2026-12-17: a "next" button disabled on the last page failed the whole collection.
it('ends the list when the "more" button is disabled', async () => {
  const { tab, ctx } = setup();
  vi.mocked(runSteps).mockResolvedValue({ ok: false, results: [{ error: 'ELEMENT_DISABLED' }] });
  await expect(collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', settleMs: 0, idle: 2, more: { name: 'Siguiente' } }))
    .resolves.toMatchObject({ endOfList: true });
});
