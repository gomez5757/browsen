import { createContext, runInContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { checkContext, type TabSession } from '../src/mv3/cdp-session.js';
import { collectStateBlocks, extractTables, fetchInSession } from '../src/mv3/page-data.js';
import { readPageTree } from '../src/mv3/page-tree.js';

type Params = Record<string, unknown>;

const frame = (id: string, url: string) => ({ frame: { id, url } });
const main = frame('top', 'https://shop.test/orders;jsessionid=abc?private=1#anchor');
const cross = frame('cross', 'https://other.test/inventory?private=2');
const local = frame('local', 'https://shop.test/local#anchor');
const root = { tabId: 7 };
const child = { tabId: 7, sessionId: 'child' };
const session: TabSession = {
  tabId: 7, root,
  children: new Map([['cross', { sessionId: 'child', targetId: 'cross', url: cross.frame.url }]]),
  target: key => key ? child : root,
  check: () => {}, left: () => Infinity, reqs: new Map(), netOn: false, loading: false,
};

interface MockCell {
  innerText: string;
  childNodes?: unknown[];
  tagName: string;
  rowSpan?: number;
  colSpan?: number;
  getAttribute?: (name: string) => string | null;
  querySelectorAll: () => unknown[];
}

function cell(innerText: string, tagName = 'TD', controls: unknown[] = []): MockCell {
  return { innerText, tagName, childNodes: [{ nodeType: 3, nodeValue: innerText }], querySelectorAll: () => controls };
}

function table(caption: string, cells: MockCell[][], headRows = 0, nested = false, groups: unknown[] = []) {
  const rows = cells.map((cells, index) => ({ cells, parentElement: groups[index] }));
  return {
    tagName: 'TABLE', caption: { innerText: caption }, rows,
    tHead: headRows ? { rows: rows.slice(0, headRows) } : null,
    querySelector: () => nested ? {} : null,
  };
}

function grid(caption: string, rows: MockCell[][], rowCount = rows.length) {
  const attributes: Record<string, string> = { 'aria-label': caption, 'aria-rowcount': String(rowCount) };
  const element = {
    tagName: 'DIV',
    getAttribute: (name: string) => attributes[name] ?? null,
    querySelectorAll: () => rows.map(cells => ({ closest: (): unknown => element, querySelectorAll: () => cells })),
  };
  return element;
}

function ariaCell(text: string, role = 'gridcell', attributes: Record<string, string> = {}): MockCell {
  return { ...cell(text, 'DIV'), getAttribute: name => name === 'role' ? role : attributes[name] ?? null };
}

function setUp(options: {
  scripts?: Record<string, { textContent: string }>;
  jsonLd?: { textContent: string }[];
  window?: Record<string, unknown>;
  fetch?: ReturnType<typeof vi.fn>;
  DOMParser?: new () => { parseFromString: (html: string, type: string) => unknown };
  tables?: ReturnType<typeof table>[];
  grids?: ReturnType<typeof grid>[];
  beforeEvaluate?: (contextId: number) => void | Promise<void>;
  refHasTable?: boolean;
} = {}) {
  const password = { type: 'password', get value() { throw new Error('Password value was read'); } };
  const orders = table(' Order  list ', [
    [{ ...cell('Grouped', 'TH'), colSpan: 2 }],
    [cell(' Item\n name ', 'TH'), cell('Access', 'TH')],
    [cell('  Blue   pen ', 'TD', [{ type: 'text', value: ' B123 ' }]), cell('', 'TD', [password])],
    [cell('x'.repeat(501)), cell('None')],
  ], 2);
  const stock = table('Stock', [[cell('SKU', 'TH'), cell('Qty', 'TD')], [cell('123'), cell('4')]]);
  const localTable = table('Local', [[cell('Title')], [cell('Body')]]);
  const documents = [
    {
      querySelector: (selector: string) => options.scripts?.[selector] ?? null,
      querySelectorAll: (selector: string) => selector === 'table'
        ? options.tables ?? [table('Short', [[cell('Only row')]]), table('Wrapper', [[cell('a')], [cell('b')]], 0, true), orders]
        : selector.startsWith('[role=grid]') ? options.grids ?? [] : options.jsonLd ?? [],
    },
    { querySelectorAll: () => [stock] },
    { querySelectorAll: () => [localTable] },
  ];
  const node = {
    ownerDocument: documents[1], nodeType: 1,
    closest: () => options.refHasTable === false ? null : stock,
  };
  const contexts = documents.map((document, index) => createContext({
    URL, document, location: new URL([main, cross, local][index]!.frame.url),
    window: options.window ?? {}, fetch: options.fetch, TextEncoder, TextDecoder, AbortSignal, AbortController, DOMParser: options.DOMParser,
  }));
  const sendCommand = vi.fn(async (target: TabSession['root'], method: string, params: Params = {}) => {
    const contextIndex = Number(params.contextId ?? (target.sessionId ? 2 : 1)) - 1;
    const context = contexts[contextIndex]!;
    switch (method) {
      case 'Page.getFrameTree':
        return { frameTree: target.sessionId ? cross : { ...main, childFrames: [cross, local] } };
      case 'Page.createIsolatedWorld':
        return { executionContextId: ['top', 'cross', 'local'].indexOf(String(params.frameId)) + 1 };
      case 'DOM.resolveNode':
        return { object: { objectId: params.backendNodeId === 30 ? 'stock-node' : undefined } };
      case 'Runtime.releaseObject':
        return {};
      case 'Accessibility.getFullAXTree':
        return { nodes: target.sessionId ? [{ nodeId: '1', role: { value: 'button' }, backendDOMNodeId: 30 }] : [] };
      case 'Runtime.evaluate':
        if (options.beforeEvaluate) await options.beforeEvaluate(contextIndex + 1);
        return { result: { value: await runInContext(String(params.expression), context) } };
      case 'Runtime.callFunctionOn': {
        const fn = runInContext(`(${params.functionDeclaration})`, context);
        return { result: { value: fn.call(node, ...(params.arguments as { value: unknown }[]).map(arg => arg.value)) } };
      }
      default:
        throw new Error(`Unexpected CDP method: ${method}`);
    }
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand }, tabs: { onRemoved: { addListener: vi.fn() } } });
  return sendCommand;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('lists eligible tables in frame order through isolated worlds, including cross-site frames', async () => {
  const sendCommand = setUp();
  await expect(extractTables(session, {})).resolves.toEqual({ tables: [
    { index: 0, frameUrl: 'https://shop.test/orders', caption: 'Order list', headers: ['Grouped / Item name', 'Grouped / Access'], rowCount: 2 },
    { index: 1, frameUrl: 'https://other.test/inventory', caption: 'Stock', headers: ['SKU', 'Qty'], rowCount: 1 },
    { index: 2, frameUrl: 'https://shop.test/local', caption: 'Local', headers: ['col_1'], rowCount: 2 },
  ] });
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.createIsolatedWorld')).toEqual([
    [root, 'Page.createIsolatedWorld', { frameId: 'top', worldName: 'browsen-data' }],
    [child, 'Page.createIsolatedWorld', { frameId: 'cross', worldName: 'browsen-data' }],
    [root, 'Page.createIsolatedWorld', { frameId: 'local', worldName: 'browsen-data' }],
  ]);
});

it('reads frames concurrently and keeps indexes in frame order when a child disappears', async () => {
  let releaseTop = () => {};
  const top = new Promise<void>(resolve => { releaseTop = resolve; });
  const readOrder: number[] = [];
  setUp({ beforeEvaluate: async contextId => {
    if (contextId === 1) await top;
    if (contextId === 2) throw new Error('FRAME_GONE');
    if (contextId === 3) releaseTop();
    readOrder.push(contextId);
  } });
  await expect(extractTables(session, {})).resolves.toMatchObject({ tables: [
    { index: 0, caption: 'Order list' }, { index: 1, caption: 'Local' },
  ] });
  expect(readOrder).toEqual([3, 1]);
});

it('propagates a failure reading the main frame', async () => {
  setUp({ beforeEvaluate: contextId => {
    if (contextId === 1) throw new Error('MAIN_FRAME_GONE');
  } });
  await expect(extractTables(session, {})).rejects.toThrow('MAIN_FRAME_GONE');
});

it('extracts table rows, joining multi-row thead headers and redacting password inputs', async () => {
  setUp();
  await expect(extractTables(session, { index: 0, maxRows: 1 })).resolves.toEqual({ table: {
    index: 0, frameUrl: 'https://shop.test/orders', caption: 'Order list', headers: ['Grouped / Item name', 'Grouped / Access'],
    rows: [['Blue pen B123', '[REDACTED]']], totalRows: 2, truncated: true,
  } });
  await expect(extractTables(session, { index: 0 })).resolves.toMatchObject({ table: {
    rows: [['Blue pen B123', '[REDACTED]'], ['x'.repeat(500), 'None']],
    // A cell was cut.
    truncated: true,
  } });
  await expect(extractTables(session, { index: 2, maxRows: 0 })).resolves.toMatchObject({ table: {
    headers: ['col_1'], rows: [['Title']], totalRows: 2, truncated: true,
  } });
});

it('counts all declared rows in a headerless virtualized ARIA grid', async () => {
  const rows = Array.from({ length: 25 }, (_, index) => [ariaCell(`Row ${index + 1}`)]);
  setUp({ tables: [], grids: [grid('Virtual grid', rows, 10_000)] });
  await expect(extractTables(session, {})).resolves.toMatchObject({ tables: [
    { index: 0, caption: 'Virtual grid', headers: ['col_1'], rowCount: 10_000 },
    { index: 1, caption: 'Stock', rowCount: 1 },
    { index: 2, caption: 'Local', rowCount: 2 },
  ] });
  await expect(extractTables(session, { index: 0 })).resolves.toMatchObject({ table: {
    rows: rows.map(([first]) => [first!.innerText]), totalRows: 10_000, virtualized: true, truncated: true,
  } });
});

it('keeps later frame indices aligned after truncating a frame listing', async () => {
  const tables = Array.from({ length: 5 }, (_, i) =>
    table(`Top ${i}`, [[cell('x'.repeat(500), 'TH')], [cell('Value')]]));
  const sendCommand = setUp({ tables });
  const dispatch = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation((target, method, params) => dispatch(target, method,
    method === 'Runtime.evaluate' && params?.contextId === 1
      ? { ...params, expression: String(params.expression).replace(',8388608,', ',1024,') }
      : params));

  const result = await extractTables(session, {});
  expect(result).toMatchObject({ truncated: true, tables: [
    { index: 0, caption: 'Top 0' }, { index: 5, caption: 'Stock' }, { index: 6, caption: 'Local' },
  ] });
  await expect(extractTables(session, { index: 5 })).resolves.toMatchObject({ table: { index: 5, caption: 'Stock' } });
});

it('spans only to the end of the HTML row group and reads selected and edited form values', async () => {
  const firstGroup = {};
  const html = table('Forms', [
    [cell('Group', 'TH'), cell('Value', 'TH')],
    // innerText of the cell lists every option.
    [{ ...cell('First'), rowSpan: 0 }, { ...cell('Ref. 41230 Other\n1 (hoy)', 'TD', [{ tagName: 'SELECT' }]), childNodes: [{ nodeType: 3, nodeValue: 'Ref. 41230 ' }, { nodeType: 1, tagName: 'SELECT', innerText: 'Other\n1', selectedOptions: [{ text: '1' }], value: 'select-id' }, { nodeType: 3, nodeValue: ' (hoy)' }] }],
    [cell('', 'TD', [{ tagName: 'TEXTAREA', value: 'Edited\nvalue' }])],
    [cell('Second'), { ...cell('', 'TD', [{ tagName: 'SELECT' }]), childNodes: [{ nodeType: 1, tagName: 'SELECT', value: 'Fallback value' }] }],
  ], 1, false, [{}, firstGroup, firstGroup, {}]);
  setUp({ tables: [html] });
  await expect(extractTables(session, { index: 0 })).resolves.toMatchObject({ table: {
    headers: ['Group', 'Value'], rows: [['First', 'Ref. 41230 1 (hoy)'], ['First', 'Edited value'], ['Second', 'Fallback value']],
  } });
});

it('honours ARIA column and row spans on non-HTML cells', async () => {
  setUp({ tables: [], grids: [grid('Spans', [
    [ariaCell('Group', 'columnheader', { 'aria-colspan': '2' }), ariaCell('Note', 'columnheader')],
    [ariaCell('Both', 'gridcell', { 'aria-colspan': '2', 'aria-rowspan': '2' }), ariaCell('Above')],
    [ariaCell('Below')],
  ])] });
  await expect(extractTables(session, { index: 0 })).resolves.toMatchObject({ table: {
    headers: ['Group', 'Group', 'Note'], rows: [['Both', '', 'Above'], ['Both', '', 'Below']],
  } });
});

it('resolves a ref through the owning target and assigns its global table index', async () => {
  const sendCommand = setUp();
  const tree = await readPageTree(session);
  expect(tree.text).toContain('[e1]');
  await expect(extractTables(session, { ref: 'e1' })).resolves.toEqual({ table: {
    index: 1, frameUrl: 'https://other.test/inventory', caption: 'Stock', headers: ['SKU', 'Qty'],
    rows: [['123', '4']], totalRows: 1, truncated: false,
  } });
  expect(sendCommand).toHaveBeenCalledWith(child, 'DOM.resolveNode', { backendNodeId: 30, executionContextId: 2 });
  expect(sendCommand).toHaveBeenCalledWith(child, 'Runtime.releaseObject', { objectId: 'stock-node' });
});

it('reports TABLE_NOT_FOUND for a missing index, unknown ref or ref outside any table', async () => {
  setUp({ refHasTable: false });
  await readPageTree(session);
  for (const opts of [{ index: 3 }, { ref: 'e999' }, { ref: 'e1' }]) {
    await expect(extractTables(session, opts)).rejects.toThrow('TABLE_NOT_FOUND');
  }
});

it('collects top-frame state and skips oversized and unserialisable blocks', async () => {
  const boundary = ' '.repeat(999_998) + '{}';
  const circular: { self?: unknown } = {};
  circular.self = circular;
  const sendCommand = setUp({
    scripts: { 'script#__NEXT_DATA__': { textContent: boundary } },
    jsonLd: [{ textContent: '{"one":1}' }, { textContent: boundary + ' ' }, { textContent: '{"two":2}' }],
    window: { __NUXT__: circular, __APOLLO_STATE__: 'x'.repeat(999_999), __REACT_QUERY_STATE__: { ready: true } },
  });
  const blocks = await collectStateBlocks(session);
  expect(blocks.map(({ source, text }) => [source, text.length])).toEqual([
    ['next', 2], ['json_ld', 9], ['json_ld', 9], ['react_query', 14],
  ]);
  expect(blocks.slice(1).map(block => block.text)).toEqual(['{"one":1}', '{"two":2}', '{"ready":true}']);
  const evaluations = sendCommand.mock.calls.filter(([, method]) => method === 'Runtime.evaluate');
  expect(evaluations).toHaveLength(2);
  expect(evaluations[0]?.[2]).toMatchObject({ contextId: 1, returnByValue: true });
  expect(evaluations[1]?.[2]).not.toHaveProperty('contextId');
  expect(evaluations.every(([target]) => target === root)).toBe(true);
});

it('bounds state by aggregate UTF-8 bytes and block count', async () => {
  const textContent = JSON.stringify('漢'.repeat(800_000));
  setUp({ jsonLd: Array.from({ length: 10 }, () => ({ textContent })) });
  const blocks = await collectStateBlocks(session);
  expect(blocks).toHaveLength(1);
  expect(Buffer.byteLength(JSON.stringify(blocks))).toBeLessThanOrEqual(4 * 1024 * 1024);
  setUp({ jsonLd: Array.from({ length: 40 }, () => ({ textContent: '{}' })) });
  await expect(collectStateBlocks(session)).resolves.toHaveLength(32);
});

it('truncates the serialized rows in the renderer before transferring them over CDP', async () => {
  const row = Array.from({ length: 12 }, () => cell('漢'.repeat(500)));
  setUp({ tables: [table('Wide', [[cell('Header', 'TH')], ...Array.from({ length: 500 }, () => row)])] });
  const result = await extractTables(session, { index: 0 });
  expect(result).toMatchObject({ table: { totalRows: 500, truncated: true } });
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8 * 1024 * 1024);
});

it('rejects disallowed URLs before fetching', async () => {
  const fetch = vi.fn();
  setUp({ fetch });
  for (const url of ['/export', 'ftp://shop.test/export', 'https://other.test/export']) {
    await expect(fetchInSession(session, url, {})).rejects.toThrow('ORIGIN_MISMATCH');
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('checks an already cancelled session before issuing any CDP command', async () => {
  const sendCommand = setUp();
  const signal = AbortSignal.abort();
  await expect(fetchInSession({ ...session, signal, check: () => checkContext({ signal }) }, 'https://shop.test/export', {}))
    .rejects.toThrow('CANCELLED');
  expect(sendCommand).not.toHaveBeenCalled();
});

it.each(['CANCELLED', 'RUN_DEADLINE'])('aborts the browser request and rejects immediately with %s', async reason => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const deadline = reason === 'RUN_DEADLINE' ? Date.now() + 250 : undefined;
  const context = { signal: controller.signal, ...(deadline === undefined ? {} : { deadline }) };
  const activeSession: TabSession = {
    ...session, signal: controller.signal, check: () => checkContext(context),
    left: () => deadline === undefined ? Infinity : Math.max(0, deadline - Date.now()),
  };
  let reportSignal = (_signal: AbortSignal) => {};
  const started = new Promise<AbortSignal>(resolve => { reportSignal = resolve; });
  let finishFetch = () => {};
  const pending = new Promise<Response>(resolve => { finishFetch = () => resolve(response('Late response', 'text/plain')); });
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  setUp({ fetch: vi.fn((_url: string, init: RequestInit) => {
    reportSignal(init.signal!);
    return pending;
  }) });

  try {
    const result = expect(fetchInSession(activeSession, 'https://shop.test/export', {})).rejects.toThrow(reason);
    const browserSignal = await started;
    expect(browserSignal.aborted).toBe(false);
    expect(timeout).toHaveBeenCalledExactlyOnceWith(deadline === undefined ? 30_000 : 1000);
    if (deadline === undefined) controller.abort();
    else await vi.advanceTimersByTimeAsync(250);
    await result;
    expect(browserSignal.aborted).toBe(true);
  } finally {
    finishFetch();
    timeout.mockRestore();
  }
});

it('reports the run deadline if the browser fails before the host deadline timer runs', async () => {
  vi.useFakeTimers();
  const deadline = Date.now() + 1000;
  const activeSession: TabSession = {
    ...session, check: () => checkContext({ deadline }), left: () => Math.max(0, deadline - Date.now()),
  };
  setUp({ fetch: vi.fn(async () => {
    vi.setSystemTime(deadline);
    throw new Error('Browser timeout');
  }) });
  await expect(fetchInSession(activeSession, 'https://shop.test/export', {})).rejects.toThrow('RUN_DEADLINE');
});

it('blocks any redirect before reading the response body', async () => {
  const getReader = vi.fn();
  const fetch = vi.fn(async () => ({ type: 'opaqueredirect', status: 0, url: '', body: { getReader } }));
  const sendCommand = setUp({ fetch });
  await expect(fetchInSession(session, 'https://shop.test/export', {})).rejects.toThrow('REDIRECT_BLOCKED');
  expect(fetch).toHaveBeenCalledWith('https://shop.test/export', expect.objectContaining({ credentials: 'include', redirect: 'manual' }));
  expect(getReader).not.toHaveBeenCalled();
  expect(sendCommand).toHaveBeenCalledWith(root, 'Runtime.evaluate', expect.objectContaining({
    contextId: 1, awaitPromise: true, returnByValue: true,
  }));
});

it('returns same-origin response text with a clamped limit and a clean URL', async () => {
  setUp({ fetch: vi.fn(async () => response('x'.repeat(501), 'text/plain', 'https://shop.test/result;jsessionid=abc?private=1#anchor')) });
  await expect(fetchInSession(session, 'https://shop.test/export', { maxChars: 1 })).resolves.toEqual({
    url: 'https://shop.test/result', status: 200, ok: true, contentType: 'text/plain',
    text: 'x'.repeat(500), truncated: true,
  });
});

function response(body: string | null, contentType: string, url = 'https://shop.test/export', init: ResponseInit = {}) {
  const headers = new Headers(init.headers);
  headers.set('content-type', contentType);
  const res = new Response(body, { ...init, headers });
  Object.defineProperty(res, 'url', { value: url });
  return res;
}

it('reads the character set the site declares', async () => {
  for (const [type, bytes] of [['text/plain; charset=iso-8859-1', [0x61, 0xf1, 0x6f]], ['text/plain; charset=nope', [0x61, 0xc3, 0xb1, 0x6f]]] as const) {
    setUp({ fetch: vi.fn(async () => response(new Uint8Array(bytes) as never, type)) });
    await expect(fetchInSession(session, 'https://shop.test/export', {})).resolves.toMatchObject({ text: 'año' });
  }
});

it('returns empty text for a 204 response with no body', async () => {
  setUp({ fetch: vi.fn(async () => response(null, 'text/plain', undefined, { status: 204 })) });
  await expect(fetchInSession(session, 'https://shop.test/export', {})).resolves.toEqual({
    status: 204, ok: true, contentType: 'text/plain', url: 'https://shop.test/export', text: '', truncated: false,
  });
});

it('cleans HTML by dropping scripts, styles, noscript, template and SVG elements', async () => {
  const tags = ['script', 'style', 'noscript', 'template', 'svg'];
  const html = `<body><p>Visible content</p>${tags.map(tag => `<${tag}>${tag} content</${tag}>`).join('')}</body>`;
  const nodes = tags.map(tag => ({ tag, removed: false, remove() { this.removed = true; } }));
  const body = {
    querySelectorAll: (selector: string) => nodes.filter(node => selector.split(',').includes(node.tag)),
    get textContent() { return ['Visible content', ...nodes.filter(node => !node.removed).map(node => node.tag)].join(' '); },
  };
  const parseFromString = vi.fn(() => ({ body }));
  setUp({
    fetch: vi.fn(async () => response(html, 'text/html; charset=utf-8')),
    DOMParser: class { parseFromString = parseFromString; },
  });
  await expect(fetchInSession(session, 'https://shop.test/export', {})).resolves.toMatchObject({
    text: 'Visible content', truncated: false,
  });
  expect(parseFromString).toHaveBeenCalledWith(html, 'text/html');
});

it('handles HTML parsed without a body', async () => {
  setUp({
    fetch: vi.fn(async () => response('<svg/>', 'text/html')),
    DOMParser: class { parseFromString() { return { body: null }; } },
  });
  await expect(fetchInSession(session, 'https://shop.test/export', {})).resolves.toMatchObject({ text: '', truncated: false });
});

it('stops reading a huge body at the byte limit', async () => {
  setUp({ fetch: vi.fn(async () => response('y'.repeat(50_000), 'application/json')) });
  const result = await fetchInSession(session, 'https://shop.test/export', { maxChars: 500 });
  expect(result).toMatchObject({ contentType: 'application/json', truncated: true });
  expect(result.text).toHaveLength(500);
});

it('does not read binary bodies', async () => {
  const fetch = vi.fn(async () => response('PK', 'application/zip'));
  setUp({ fetch });
  await expect(fetchInSession(session, 'https://shop.test/export.zip', {})).resolves.toMatchObject({
    contentType: 'application/zip', text: '', binary: true, bytes: null, truncated: false,
  });
});

it('reports a zero content length for an empty binary response', async () => {
  setUp({ fetch: vi.fn(async () => response('', 'application/zip', undefined, { headers: { 'content-length': '0' } })) });
  await expect(fetchInSession(session, 'https://shop.test/export.zip', {})).resolves.toMatchObject({
    contentType: 'application/zip', text: '', binary: true, bytes: 0, truncated: false,
  });
});

const fakeJwt = `eyJ${'a'.repeat(8)}.eyJ${'b'.repeat(8)}.${'c'.repeat(8)}`;

it('masks sensitive camelCase keys, personal data and credential values in state blocks', async () => {
  const textContent = JSON.stringify({ props: {
    adminAccessToken: 'sample-token', user: { name: 'Ana', api_key: 'sample-key', clientSecret: 'sample-secret' },
    billingIban: 'sample-iban', DNI: 'sample-dni', contraseña: 'sample-password',
    credentials: [fakeJwt, 'Bearer sample-credential', 'public text'],
  } });
  setUp({ scripts: { 'script#__NEXT_DATA__': { textContent } } });
  const [block] = await collectStateBlocks(session);
  expect(JSON.parse(block!.text)).toEqual({ props: {
    adminAccessToken: '[REDACTED]', user: { name: 'Ana', api_key: '[REDACTED]', clientSecret: '[REDACTED]' },
    billingIban: '[REDACTED]', DNI: '[REDACTED]', contraseña: '[REDACTED]',
    credentials: ['[REDACTED]', '[REDACTED]', 'public text'],
  } });
});

it('masks sensitive strings in malformed JSON even when a value is cut off', async () => {
  const textContent = String.raw`{"label":"public text","user\u0044NI": "synthetic\"id","value":"${fakeJwt}","other":"Bearer sample-credential","billingIban":"cut off`;
  setUp({ scripts: { 'script#__NEXT_DATA__': { textContent } } });
  const [block] = await collectStateBlocks(session);
  expect(block!.text).toBe(String.raw`{"label":"public text","user\u0044NI": "[REDACTED]","value":"[REDACTED]","other":"[REDACTED]","billingIban":"[REDACTED]"`);
});

it('reports truncation when only the headers were dropped', async () => {
  setUp({ tables: [table('Wide', [Array.from({ length: 6000 }, (_, i) => cell(i + '漢'.repeat(490), 'TH')), [cell('one')]])] });
  await expect(extractTables(session, { index: 0 })).resolves.toMatchObject({ table: { headers: [], totalRows: 1, truncated: true } });
});
