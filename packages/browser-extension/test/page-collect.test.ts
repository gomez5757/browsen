import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { evaluateIsolated, type TabSession } from '../src/mv3/cdp-session.js';
import { collectPage } from '../src/mv3/page-collect.js';
import { clearBatchApprovals, readLevel } from '../src/mv3/permissions.js';
import { reload, runSteps } from '../src/mv3/run-steps.js';

vi.mock('../src/mv3/cdp-session.js', async original => ({
  ...await original<typeof import('../src/mv3/cdp-session.js')>(),
  evaluateIsolated: vi.fn(),
}));
vi.mock('../src/mv3/permissions.js', async original => ({
  ...await original<typeof import('../src/mv3/permissions.js')>(),
  readLevel: vi.fn(async () => 'no_ask'),
}));

vi.mock('../src/mv3/run-steps.js', async original => ({
  ...await original<typeof import('../src/mv3/run-steps.js')>(), reload: vi.fn(async () => {}), runSteps: vi.fn(),
}));

const origin = 'https://list.test';
function setup(controller = new AbortController()) {
  const root = { tabId: 7 };
  const tab: TabSession = {
    tabId: 7, root, children: new Map(), target: () => root, signal: controller.signal,
    reqs: new Map(), netOn: false, loading: false, left: () => 10_000,
    check() { if (controller.signal.aborted) throw new Error('CANCELLED'); },
  };
  const sendCommand = vi.fn(async () => ({}));
  const removeListener = vi.fn();
  vi.stubGlobal('chrome', { debugger: { sendCommand, onEvent: { addListener: vi.fn(), removeListener } } });
  vi.mocked(evaluateIsolated).mockResolvedValue({
    origin, path: '/', visible: 'hidden', scroll: 0, x: 100, y: 50, by: 90, rows: [{ key: 'one', text: 'Item one' }],
  });
  const ctx = { attachedTabs: new Set<number>(), sendCollect: vi.fn(() => true) };
  return { tab, ctx, sendCommand, removeListener, controller };
}

beforeEach(() => { vi.stubGlobal('HTMLElement', class {}); });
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
  expect(ctx.sendCollect.mock.calls).toHaveLength(2);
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
    return { origin, path: '/', visible: 'hidden', scroll, x: 100, y: 50, by: 90, rows: [] };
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
    return { origin, path: '/', visible: 'hidden', scroll: 0, x: 100, y: 50, by: 90, rows: [{ key, text: 'Item' }] };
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
    return { origin, path: '/', visible: 'hidden', scroll: 0, x: 100, y: 50, by: 90, rows: [{ key, text: key }], gone };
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
    tagName: tag, innerText: text, contains: (other: { innerText: string }) => other.innerText === text, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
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
    tagName: 'LI', innerText: text, textContent: ` ${text} `, contains: () => false, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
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
    contains: () => false, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }), closest: () => null, getAttribute: () => null,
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
    tagName: 'TR', innerText: text, textContent: text, cells, contains: () => false, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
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
    return { origin, path: '/', visible: 'hidden', scroll: 0, x: 100, y: 50, by: 90, rows: [{ key: `p${page}`, text: `p${page}` }], gone };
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
    tagName: 'LI', innerText: 'Pedido ' + href.slice(-1), contains: () => false, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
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

it('moves by the height of the list that scrolls, not of the window, so no row is skipped', async () => {
  const { readList } = await import('../src/page/collect.js');
  const list = { nodeType: 1, scrollHeight: 14_000, clientHeight: 400, scrollTop: 360, parentElement: null };
  const main = { querySelectorAll: () => [] };
  vi.stubGlobal('HTMLElement', class { static [Symbol.hasInstance](e: unknown) { return e === list; } });
  vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'auto' }));
  vi.stubGlobal('document', { elementFromPoint: () => list, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 200);
  vi.stubGlobal('innerHeight', 900);
  vi.stubGlobal('scrollY', 0);
  expect(readList(false)).toMatchObject({ scroll: 360, x: 100, y: 450, by: 360 });
});

it('turns the wheel over the box that holds the rows when it is not in the middle', async () => {
  const { readList } = await import('../src/page/collect.js');
  const box = { nodeType: 1, scrollHeight: 14_000, clientHeight: 300, scrollTop: 0, parentElement: null, contains: () => false, getBoundingClientRect: () => ({ top: 0, bottom: 300, left: 0, right: 120 }) };
  const item = { tagName: 'ARTICLE', innerText: 'Factura 1', parentElement: box, contains: () => false, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
    closest: () => null, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [] };
  const main = { querySelectorAll: () => [item] };
  vi.stubGlobal('HTMLElement', class { static [Symbol.hasInstance](e: unknown) { return e === box; } });
  vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'auto' }));
  vi.stubGlobal('document', { elementFromPoint: () => null, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 200);
  vi.stubGlobal('innerHeight', 900);
  vi.stubGlobal('scrollY', 0);
  expect(readList(true)).toMatchObject({ x: 60, y: 150, by: 270, rows: [{ text: 'Factura 1' }] });
});

it('reads the mailbox, not the open thread with fewer and taller rows', async () => {
  const { readList } = await import('../src/page/collect.js');
  const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const pane = (left: number, width: number) => ({ nodeType: 1, scrollHeight: 9000, clientHeight: 800, scrollTop: 0, parentElement: null, contains: () => false, getBoundingClientRect: () => rect(left, 0, width, 800) });
  const mail = pane(0, 300), thread = pane(300, 900);
  const row = (text: string, box: object, r: object) => ({ tagName: 'ARTICLE', innerText: text, parentElement: box, contains: () => false, getBoundingClientRect: () => r,
    closest: () => null, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [] });
  const rows = [...Array.from({ length: 120 }, (_, i) => row(`Correo ${i}`, mail, rect(0, i * 80, 300, 80))), ...[0, 1, 2].map(i => row(`Mensaje ${i}`, thread, rect(300, i * 700, 900, 700)))];
  const main = { querySelectorAll: () => rows };
  vi.stubGlobal('HTMLElement', class { static [Symbol.hasInstance](e: unknown) { return e === mail || e === thread; } });
  vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'auto' }));
  vi.stubGlobal('document', { elementFromPoint: (x: number) => x < 300 ? mail : thread, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 1200);
  vi.stubGlobal('innerHeight', 800);
  vi.stubGlobal('scrollY', 0);
  expect(readList(true)).toMatchObject({ x: 150, y: 400 });
});

it('reads the rows of its box that fall below the window, which the wheel will move past', async () => {
  const { readList } = await import('../src/page/collect.js');
  const rect = (top: number, height: number) => ({ left: 0, top, width: 300, height, right: 300, bottom: top + height });
  const box = { nodeType: 1, scrollHeight: 9000, clientHeight: 700, scrollTop: 0, parentElement: null, contains: () => false, getBoundingClientRect: () => rect(300, 700) };
  const row = (text: string, top: number) => ({ tagName: 'ARTICLE', innerText: text, parentElement: box, contains: () => false, getBoundingClientRect: () => rect(top, 80),
    closest: () => null, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [] });
  const rows = [row('Dentro', 320), row('Asoma', 900), row('Lejos', 1100)], main = { querySelectorAll: () => rows };
  vi.stubGlobal('HTMLElement', class { static [Symbol.hasInstance](e: unknown) { return e === box; } });
  vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'auto' }));
  vi.stubGlobal('document', { elementFromPoint: () => box, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 300);
  vi.stubGlobal('innerHeight', 800);
  vi.stubGlobal('scrollY', 0);
  expect(readList(true).rows.map(r => r.text)).toEqual(['Dentro', 'Asoma']);
  // Rows already past are not read again: a hundred of them would hide the rest.
  rows.unshift(...Array.from({ length: 120 }, (_, i) => row(`Pasada ${i}`, -900)));
  expect(readList(true).rows.map(r => r.text)).toEqual(['Dentro', 'Asoma']);
});

it('scrolls what shows most of the rows, not a box beside them', async () => {
  const { readList } = await import('../src/page/collect.js');
  const rect = (left: number, top: number, width: number, height: number) => ({ left, top, width, height, right: left + width, bottom: top + height });
  const boxAt = (r: ReturnType<typeof rect>) => ({ nodeType: 1, scrollHeight: 9000, clientHeight: r.height, scrollTop: 0, parentElement: null, contains: () => false, getBoundingClientRect: () => r });
  const row = (text: string, parentElement: unknown, r: ReturnType<typeof rect>) => ({ tagName: 'ARTICLE', innerText: text, parentElement, contains: () => false, getBoundingClientRect: () => r,
    closest: () => null, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [] });
  const list = boxAt(rect(0, 0, 300, 800)), pane = boxAt(rect(300, 0, 900, 800)), filters = boxAt(rect(0, 100, 250, 200));
  const read = (rows: unknown[], hit: (x: number, y: number) => unknown) => {
    const main = { querySelectorAll: () => rows };
    vi.stubGlobal('document', { elementFromPoint: hit, querySelector: () => main, body: main, visibilityState: 'hidden' });
    return readList(true);
  };
  vi.stubGlobal('HTMLElement', class { static [Symbol.hasInstance](e: unknown) { return [list, pane, filters].includes(e as typeof list); } });
  vi.stubGlobal('getComputedStyle', () => ({ overflowY: 'auto' }));
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 1200);
  vi.stubGlobal('innerHeight', 800);
  vi.stubGlobal('scrollY', 0);
  // Mail: rows on the left, a reading pane with its own bar in the middle.
  expect(read([row('Correo 1', list, rect(0, 0, 300, 80))], x => x < 300 ? list : pane)).toMatchObject({ x: 150, y: 400, by: 720 });
  // Shop: more filters than products on screen, but the products fill the page.
  const shop = [...Array(6)].map((_, i) => row(`Marca ${i}`, filters, rect(0, 100 + i * 30, 250, 30)));
  expect(read([...shop, row('Producto', null, rect(300, 0, 800, 600))], (x, y) => x < 250 && y > 100 && y < 300 ? filters : null)).toMatchObject({ x: 600, y: 400, by: 720 });
});

// Found by the tester on 2026-12-23: three equal coffees came back as one, so sums of bank movements were short.
it('keeps equal rows that have no id or link apart', async () => {
  const { readList } = await import('../src/page/collect.js');
  const row = (text: string) => ({
    tagName: 'LI', innerText: text, textContent: text, contains: () => false, getBoundingClientRect: () => ({ width: 100, top: 10, bottom: 50 }),
    closest: () => null, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [],
  });
  const main = { querySelectorAll: () => ['Cafe 1,50', 'Cafe 1,50', 'Pan 1,00', 'Cafe 1,50'].map(row) };
  vi.stubGlobal('document', { elementFromPoint: () => null, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 200);
  vi.stubGlobal('innerHeight', 100);
  vi.stubGlobal('scrollY', 0);
  expect(readList(true).rows.map(r => r.key)).toEqual(['Cafe 1,50', 'Cafe 1,50 #2', 'Pan 1,00', 'Cafe 1,50 #3']);
  expect(readList(true, 'Cafe 1,50 #3').gone).toBe(false);
});

it('runs multiple scroll rounds in one RPC even when cursor is provided', async () => {
  const { tab, ctx } = setup();
  const scrolls = [0, 90, 180, 180, 180];
  vi.mocked(evaluateIsolated).mockImplementation(async () => {
    const scroll = scrolls.shift() ?? 180;
    return { origin, path: '/', visible: 'hidden', scroll, x: 100, y: 50, by: 90, gone: false, rows: [{ key: `k${scroll}`, text: `Item ${scroll}` }] };
  });
  const result = await collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', settleMs: 0, idle: 2, cursor: {} });
  expect(result).toEqual({ rounds: 4, endOfList: true, cursor: { idle: 2, still: true, top: false } });
});

it('reads more than 100 already-rendered table rows in a single pass beyond the viewport', async () => {
  const { readList } = await import('../src/page/collect.js');
  const row = (i: number) => ({
    tagName: 'TR', innerText: `Row ${i}`, textContent: `Row ${i}`, contains: () => false,
    getBoundingClientRect: () => ({ width: 300, top: i * 40, bottom: i * 40 + 40 }),
    closest: () => null, getAttribute: () => null, querySelector: () => null, querySelectorAll: () => [],
  });
  const rows = Array.from({ length: 250 }, (_, i) => row(i));
  const main = { querySelectorAll: () => rows };
  vi.stubGlobal('document', { elementFromPoint: () => null, querySelector: () => main, body: main, visibilityState: 'hidden' });
  vi.stubGlobal('location', { origin, pathname: '/' });
  vi.stubGlobal('innerWidth', 800);
  vi.stubGlobal('innerHeight', 600);
  vi.stubGlobal('scrollY', 0);
  expect(readList(true).rows).toHaveLength(250);
});

it('checks origin lightly before reloading when fresh is true and only emits new rows per round', async () => {
  const { tab, ctx } = setup();
  const expressions: string[] = [];
  const rowSets = [
    [],
    [{ key: 'r1', text: 'Row 1' }, { key: 'r2', text: 'Row 2' }],
    [{ key: 'r1', text: 'Row 1' }, { key: 'r2', text: 'Row 2' }, { key: 'r3', text: 'Row 3' }],
    [{ key: 'r1', text: 'Row 1' }, { key: 'r2', text: 'Row 2' }, { key: 'r3', text: 'Row 3' }],
    [{ key: 'r1', text: 'Row 1' }, { key: 'r2', text: 'Row 2' }, { key: 'r3', text: 'Row 3' }],
  ];
  vi.mocked(evaluateIsolated).mockImplementation(async (_tab, expression) => {
    expressions.push(expression);
    const rows = rowSets.shift() ?? [{ key: 'r1', text: 'Row 1' }, { key: 'r2', text: 'Row 2' }, { key: 'r3', text: 'Row 3' }];
    return { origin, path: '/', visible: 'hidden', scroll: 0, x: 100, y: 50, by: 90, rows };
  });
  const result = await collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', fresh: true, settleMs: 0, idle: 2 });
  expect(result).toEqual({ rounds: 3, endOfList: true });
  expect(reload).toHaveBeenCalledOnce();
  expect(expressions[0]).toMatch(/\(false,\)$/);
  expect(expressions[1]).toMatch(/\(true,\)$/);
  const domChunks = ctx.sendCollect.mock.calls.map(c => (c as unknown[])[0]).filter((c): c is { dom: { key: string }[] } => typeof c === 'object' && c !== null && 'dom' in c);
  expect(domChunks).toEqual([
    { dom: [{ key: 'r1', text: 'Row 1' }, { key: 'r2', text: 'Row 2' }] },
    { dom: [{ key: 'r3', text: 'Row 3' }] },
  ]);
});

it('reloads before starting screencast and skips screencast when aborted right after initial publish', async () => {
  const { tab, ctx, sendCommand, controller } = setup();
  const order: string[] = [];
  vi.mocked(reload).mockImplementation(async () => { order.push('reload'); return { reloaded: true, url: origin }; });
  sendCommand.mockImplementation((async (_target?: unknown, method?: string) => {
    if (method === 'Page.startScreencast') order.push('screencast');
    return {};
  }) as unknown as typeof sendCommand);
  await collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', fresh: true, settleMs: 0, idle: 2 });
  expect(order).toEqual(['reload', 'screencast']);

  // When the daemon reaches until.count on the initial publish and aborts, screencast is never started.
  order.length = 0;
  ctx.sendCollect.mockImplementation(((chunk?: unknown) => {
    if (typeof chunk === 'object' && chunk !== null && 'dom' in chunk) controller.abort();
    return true;
  }) as unknown as typeof ctx.sendCollect);
  await expect(collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', fresh: true, settleMs: 0, idle: 2 })).rejects.toThrow('CANCELLED');
  expect(order).toEqual(['reload']);
});

it('propagates WAIT_TIMEOUT when fresh reload times out instead of swallowing it', async () => {
  const { tab, ctx } = setup();
  vi.mocked(reload).mockRejectedValueOnce(new Error('WAIT_TIMEOUT'));
  await expect(collectPage(tab, ctx, { expectedOrigin: origin, source: 'dom', fresh: true, settleMs: 0, idle: 2 }))
    .rejects.toThrow('WAIT_TIMEOUT');
});
