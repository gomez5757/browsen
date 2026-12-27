import { createContext, runInContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { readPageArticle } from '../src/mv3/page-read.js';
import { listTabRefs, readPageTree } from '../src/mv3/page-tree.js';
import * as urls from '../src/mv3/urls.js';
import { searchLines } from '../../relay-bridge/src/data/page-search.js';

// The daemon searches what the extension read.
const searched = async (session: Parameters<typeof readPageArticle>[0], opts: { search: string }) => {
  const page = await readPageArticle(session, opts);
  return { ...page, ...searchLines(page.text, opts.search) };
};

const URL = 'https://reader.test/guide';
const LONG = 'The guide describes a repeatable process for preparing shipments and checking their status from the dispatch screen.';
let nextTab = 100;

type TextNode = { nodeType: 3; nodeValue: string; parentElement: TestElement };

class TestElement {
  readonly nodeType = 1;
  parentElement: TestElement | null = null;
  ownerDocument?: TestDocument;
  isConnected = true;
  readonly childNodes: (TestElement | TextNode)[];
  style: Record<string, string> = { display: 'block', visibility: 'visible' };
  getBoundingClientRect() { return { width: Number(this.attrs.width ?? 100), height: Number(this.attrs.height ?? 100) }; }
  labels: TestElement[] = [];

  constructor(readonly tagName: string, readonly attrs: Record<string, string>, children: (string | TestElement)[]) {
    this.childNodes = children.map(child => {
      if (typeof child === 'string') return { nodeType: 3, nodeValue: child, parentElement: this };
      child.parentElement = this;
      return child;
    });
  }

  get children(): TestElement[] { return this.childNodes.filter(child => child.nodeType === 1) as TestElement[]; }
  get textContent(): string { return this.childNodes.map(child => 'nodeValue' in child ? child.nodeValue : child.textContent).join(''); }
  get value(): string { return this.attrs.value ?? ''; }
  get href(): string { return new globalThis.URL(this.attrs.href!, this.ownerDocument?.url ?? URL).href; }
  getRootNode() { return this.ownerDocument; }
  getAttribute(name: string) { return this.attrs[name] ?? null; }

  matches(selectors: string): boolean {
    return selectors.split(',').some(selector => {
      const [, tag, attribute, value, insensitive] = /^([a-z]*)(?:\[([a-z-]+)(?:="([^"]*)"( i)?)?\])?$/.exec(selector)!;
      if (tag && this.tagName !== tag.toUpperCase()) return false;
      if (!attribute) return true;
      const actual = this.attrs[attribute];
      return actual !== undefined && (value === undefined || (insensitive ? actual.toLowerCase() : actual) === value);
    });
  }
}

function el(tag: string, ...children: (TestElement | string)[]) { return attr(tag, {}, ...children); }
function attr(tag: string, attrs: Record<string, string>, ...children: (TestElement | string)[]) {
  return new TestElement(tag.toUpperCase(), attrs, children);
}

class TestDocument {
  constructor(readonly body: TestElement, readonly url = URL, readonly title = 'Shipping guide') {
    const attach = (element: TestElement) => {
      element.ownerDocument = this;
      element.children.forEach(attach);
    };
    attach(body);
  }

  querySelectorAll(selector: string): TestElement[] {
    return this.descendants().filter(node => node.matches(selector));
  }

  getElementById(id: string) { return this.descendants().find(node => node.attrs.id === id); }

  private descendants(root = this.body): TestElement[] {
    return [root, ...root.children.flatMap(child => this.descendants(child))];
  }
}

type Page = { id: string; loaderId?: string; document: TestDocument; refs?: Record<number, TestElement>; hidden?: boolean; children?: Page[] };
type FrameTree = { frame: { id: string; url: string; loaderId?: string }; childFrames?: FrameTree[] };

it('omits text hidden by zero opacity, tiny boxes, fonts, clipping or transparent colors', async () => {
  const styles = [{ opacity: '0' }, { fontSize: '0px' }, { clipPath: 'inset(100%)' },
    { color: 'transparent' }, { color: 'rgba(0, 0, 0, 0)' }, { overflow: 'hidden' }];
  const invisible = styles.map((style, index) => {
    const paragraph = attr('p', { width: '1', height: '1' }, `Hidden ${index}`);
    Object.assign(paragraph.style, style);
    return paragraph;
  });
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('p', 'Visible'), ...invisible)) });
  expect((await readPageArticle(session)).text).toBe('Visible');
});

it('reads only the chosen option of a list', async () => {
  const select = Object.assign(el('select', el('option', 'abierto'), el('option', 'cerrado')), { selectedOptions: [{ label: 'cerrado' }] });
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('p', 'Estado: ', select, ' hoy'))) });
  expect((await readPageArticle(session)).text).toBe('Estado: cerrado hoy');
});

it.each([
  [{ fontSize: '0px' }, { fontSize: '16px' }],
  [{ color: 'rgba(255, 0, 0, 0)' }, { color: 'rgb(255, 0, 0)' }],
  [{ color: 'color(srgb 1 0 0 / 0)' }, { color: 'rgb(255, 0, 0)' }],
])('reads visible descendants of a wrapper with hidden text (%j)', async (hidden, visible) => {
  const child = el('span', 'Visible descendant');
  Object.assign(child.style, visible);
  const wrapper = el('div', 'Hidden text', child);
  Object.assign(wrapper.style, hidden);
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', wrapper)) });
  expect((await readPageArticle(session)).text).toBe('Visible descendant');
});

function setUp(main: Page, cross: Page[] = []) {
  const tabId = nextTab++;
  const root = { tabId };
  const children: TabSession['children'] = new Map(cross.map(page => [page.id, {
    targetId: page.id, sessionId: `session-${page.id}`, url: page.document.url,
  }]));
  const session: TabSession = {
    tabId, root, children, target(fk) {
      if (!fk) return root;
      const child = children.get(fk);
      if (!child) throw new Error('FRAME_GONE');
      return { tabId, sessionId: child.sessionId };
    },
    check() {}, left: () => Infinity, reqs: new Map(), netOn: false, loading: false,
  };
  const pages = new Map<string, { page: Page; id: number; context: ReturnType<typeof createContext> }>();
  const register = (page: Page) => {
    if (pages.has(page.id)) return;
    const { document } = page;
    pages.set(page.id, { page, id: pages.size + 1, context: createContext({
      document, location: { href: document.url }, getComputedStyle: (node: TestElement) => node.style,
      window: { top: page.id }, innerWidth: page.hidden ? 0 : 800, innerHeight: 600,
    }) });
    page.children?.forEach(register);
  };
  register(main);
  cross.forEach(register);
  const tree = (page: Page): FrameTree => ({
    frame: { id: page.id, url: page.document.url, ...(page.loaderId ? { loaderId: page.loaderId } : {}) },
    ...(page.children ? { childFrames: page.children.map(tree) } : {}),
  });
  const sendCommand = vi.fn(async (target: TabSession['root'], method: string, params: Record<string, unknown> = {}) => {
    const frame = target.sessionId ? cross.find(page => `session-${page.id}` === target.sessionId)! : main;
    const fromContext = (id: unknown) => [...pages.values()].find(entry => entry.id === id)!;
    switch (method) {
      case 'Page.getFrameTree': return { frameTree: tree(frame) };
      case 'Page.createIsolatedWorld': return { executionContextId: pages.get(String(params.frameId))?.id };
      case 'Accessibility.getFullAXTree': return { nodes: Object.keys(pages.get(String(params.frameId))?.page.refs ?? {}).map(id => ({
        nodeId: id, backendDOMNodeId: Number(id), role: { value: 'link' }, name: { value: 'Open' },
      })) };
      case 'Runtime.evaluate': {
        if (params.contextId === undefined) return { result: { value: undefined } };
        return { result: { value: runInContext(String(params.expression), fromContext(params.contextId).context) } };
      }
      case 'DOM.resolveNode': {
        const { page, id } = fromContext(params.executionContextId);
        const node = page.refs?.[Number(params.backendNodeId)];
        return { object: node ? { objectId: `${id}:${params.backendNodeId}` } : {} };
      }
      case 'Runtime.callFunctionOn': {
        const [id, backendNodeId] = String(params.objectId).split(':').map(Number);
        const { page, context } = fromContext(id);
        const fn = runInContext(`(${params.functionDeclaration})`, context);
        const args = params.arguments as { value: unknown }[];
        return { result: { value: fn.call(page.refs?.[backendNodeId!], ...args.map(({ value }) => value)) } };
      }
      case 'Runtime.releaseObject': return {};
      default: throw new Error(`Unexpected CDP method ${method}`);
    }
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand }, tabs: { onRemoved: { addListener: vi.fn() } } });
  return { session, calls: (method: string) => sendCommand.mock.calls.filter(([, name]) => method === name), sendCommand };
}

afterEach(() => vi.unstubAllGlobals());

it.each(['article', 'main', 'role'])('reads the useful %s with headings, paragraphs, lists, tables and links', async landmark => {
  const children = [el('h1', 'Dispatch guide'), el('h3', 'Preparation'), el('p', LONG),
    el('p', 'Read the ', attr('a', { href: '/details' }, 'checklist'), ' before starting.'),
    el('ul', el('li', 'Prepare labels'), el('li', 'Check weights')),
    el('table', el('tr', el('th', 'Step'), el('th', 'Owner')), el('tr', el('td', 'Review'), el('td', 'Dispatch')))];
  const article = landmark === 'role' ? attr('section', { role: 'main' }, ...children) : el(landmark, ...children);
  const { session, calls, sendCommand } = setUp({ id: 'main', document: new TestDocument(el('body',
    el('main', 'Short decoy'), el('header', 'Global toolbar'), article, el('p', 'Outside the article'))),
  });
  expect(await readPageArticle(session)).toEqual({
    title: 'Shipping guide', url: URL,
    text: `# Dispatch guide\n\n### Preparation\n\n${LONG}\n\nRead the checklist before starting.\n\n- Prepare labels\n\n- Check weights\n\nStep | Owner\n\nReview | Dispatch`,
    wordCount: 33, truncated: false, links: [{ text: 'checklist', href: 'https://reader.test/details' }],
  });
  expect(calls('Page.createIsolatedWorld')).toEqual([[session.root, 'Page.createIsolatedWorld', { frameId: 'main', worldName: 'browsen-read' }]]);
  expect(sendCommand.mock.calls.map(([, method]) => method)).toEqual(['Page.getFrameTree', 'Page.createIsolatedWorld', 'Runtime.evaluate']);
});

it('falls back to the body and skips structural boilerplate, consent notices and hidden subtrees', async () => {
  const cssHidden = el('div', attr('a', { href: '/hidden' }, 'CSS hidden'));
  cssHidden.style.display = 'none';
  const invisible = el('div', el('main', LONG));
  invisible.style.visibility = 'hidden';
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('main', 'Short intro'),
    el('p', 'Visible text', el('br'), 'Next line'), attr('input', { value: 'ORD123' }),
    ...['nav', 'footer', 'aside', 'script', 'style', 'noscript', 'template', 'svg'].map(tag => el(tag, 'Noise')),
    attr('div', { hidden: '' }, 'Hidden attribute'), attr('div', { 'aria-hidden': 'true' }, 'Hidden aria'),
    attr('div', { id: 'cookieConsent' }, 'Accept cookies'), cssHidden, invisible)),
  });
  expect(await readPageArticle(session)).toMatchObject({ text: 'Short intro\n\nVisible text\nNext line\n\nORD123', links: [] });
});

it('shows the Korean words it found in a long line', async () => {
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('main', el('p', `${'가나다라 '.repeat(200)}배송완료 ${'마바사아 '.repeat(200)}`)))) });
  expect(await searched(session, { search: '배송완료' })).toMatchObject({ matches: 1, text: expect.stringContaining('배송완료') });
});

it('searches the whole page, sidebars included, and returns only matching lines with one line of context', async () => {
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body',
    el('main', el('p', LONG), el('p', 'Line before'), el('p', 'Envío programado para el lunes'), el('p', 'Line after'), el('p', 'Far away')),
    el('aside', el('p', 'Released: Jul 1, 2024'), attr('a', { href: '/history' }, 'Release history')),
  )) });
  // Accents and case are ignored; the sidebar is read although the article reader skips it.
  expect(await searched(session, { search: 'ENVIO' })).toMatchObject({
    text: 'Line before\nEnvío programado para el lunes\nLine after', matches: 1, links: [],
  });
  expect(await searched(session, { search: 'released' })).toMatchObject({ text: expect.stringContaining('Released: Jul 1, 2024'), matches: 1 });
  // No exact phrase: lines holding all the words still match, and matching links are kept.
  expect(await searched(session, { search: 'history release' })).toMatchObject({
    matches: 1, links: [{ href: 'https://reader.test/history', text: 'Release history' }],
  });
  expect(await searched(session, { search: 'nothing like this' })).toMatchObject({ text: '', matches: 0 });
});

it('cuts a very long matching line down to the text around each match', async () => {
  const filler = 'x'.repeat(400);
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('main', el('p', `${filler} 244 points by ollin ${filler}`)))) });
  const { text } = await searched(session, { search: 'points' });
  // 120 characters either side of the match, marked as cut on both ends.
  expect(text).toBe(`…${'x'.repeat(115)} 244 points by ollin ${'x'.repeat(110)}…`);
});

it('combines same-process and cross-origin frames of a frameset once, in frame order', async () => {
  const local: Page = { id: 'local', document: new TestDocument(el('body', el('p', 'Local dispatch'), attr('a', { href: '/local' }, 'Local'))) };
  const nested: Page = { id: 'nested', document: new TestDocument(el('body', el('p', 'Nested stock'))) };
  const remote: Page = { id: 'cross', document: new TestDocument(el('body', el('p', 'Cross-origin inventory'),
    attr('a', { href: '/orders' }, 'Orders')), 'https://inventory.test/frame'), children: [nested] };
  const unlisted: Page = { id: 'extra', document: new TestDocument(el('body', el('p', 'Detached tree entry')), 'https://other.test/frame') };
  const { session, calls } = setUp({ id: 'main', document: new TestDocument(el('frameset', el('frame'), el('frame'))),
    children: [local, remote] }, [remote, unlisted]);
  expect(await readPageArticle(session)).toMatchObject({ url: URL, text: 'Local dispatch\n\nLocal\n\nCross-origin inventory\n\nOrders\n\nNested stock\n\nDetached tree entry', links: [
    { href: 'https://reader.test/local', text: 'Local' }, { href: 'https://inventory.test/orders', text: 'Orders' },
  ] });
  expect(calls('Page.createIsolatedWorld').map(([target, , params]) => [target.sessionId, params?.frameId])).toEqual([
    [undefined, 'main'], [undefined, 'local'], ['session-cross', 'cross'], ['session-cross', 'nested'], ['session-extra', 'extra'],
  ]);
});

it('reads the frames of a page with only a title of its own, and not those of a page with text', async () => {
  const child = () => ({ id: 'inner', document: new TestDocument(el('body', el('p', 'Pedido 7 listo'))) });
  const short = setUp({ id: 'main', document: new TestDocument(el('body', el('p', 'Portal'))), children: [child(),
    { id: 'unseen', hidden: true, document: new TestDocument(el('body', el('p', 'Cargando datos'))) }] });
  expect((await readPageArticle(short.session)).text).toBe('Portal\n\nPedido 7 listo');
  const long = setUp({ id: 'main', document: new TestDocument(el('body', el('p', 'texto '.repeat(50)))), children: [child()] });
  expect((await readPageArticle(long.session)).text).not.toContain('Pedido');
});

it('reads at most twelve child frames', async () => {
  const frames = Array.from({ length: 14 }, (_, index) => ({ id: `frame-${index}`, document: new TestDocument(el('body', `Frame ${index + 1}`)) }));
  const { session, calls } = setUp({ id: 'main', document: new TestDocument(el('frameset')), children: frames });
  const result = await readPageArticle(session);
  expect(result.text.split('\n\n')).toEqual(frames.slice(0, 12).map((_, index) => `Frame ${index + 1}`));
  expect(calls('Page.createIsolatedWorld')).toHaveLength(13);
});

it.each([false, true])('reads only the scoped node and its links with cross-origin=%s', async crossOrigin => {
  const subtree = attr('div', { id: 'cookie-banner' }, el('h2', 'Cookie settings'), attr('a', { href: '/choices' }, 'Choices'));
  const host = { id: crossOrigin ? 'cross' : 'main', refs: { 42: subtree }, document: new TestDocument(el('body',
    el('p', 'Outside'), subtree, attr('a', { href: '/outside' }, 'Outside link')), crossOrigin ? 'https://other.test/frame' : URL) };
  const main = crossOrigin ? { id: 'main', document: new TestDocument(el('body', 'Main document')) } : host;
  const { session, calls } = setUp(main, crossOrigin ? [host] : []);
  await readPageTree(session);
  const scope = listTabRefs(session.tabId).find(ref => ref.backendNodeId === 42)!.ref;
  expect(await readPageArticle(session, { scope })).toMatchObject({ url: host.document.url, text: '## Cookie settings\n\nChoices',
    links: [{ href: `${new globalThis.URL(host.document.url).origin}/choices`, text: 'Choices' }],
  });
  expect(calls('DOM.resolveNode')).toEqual([[session.target(crossOrigin ? 'cross' : ''), 'DOM.resolveNode', {
    backendNodeId: 42, executionContextId: crossOrigin ? 2 : 1,
  }]]);
  expect(calls('Runtime.releaseObject')).toHaveLength(1);
});

it('reports unknown refs, missing backend nodes, detached nodes and a gone child target', async () => {
  const subtree = el('div', 'Scoped text');
  const host = { id: 'cross', refs: { 42: subtree } as Record<number, TestElement>, document: new TestDocument(el('body', subtree)) };
  const { session, calls } = setUp({ id: 'main', document: new TestDocument(el('body', 'Main')) }, [host]);
  await expect(readPageArticle(session, { scope: 'e999' })).rejects.toThrow('REF_UNKNOWN');
  expect(calls('Page.createIsolatedWorld')).toHaveLength(0);
  await readPageTree(session);
  const scope = listTabRefs(session.tabId)[0]!.ref;
  subtree.isConnected = false;
  await expect(readPageArticle(session, { scope })).rejects.toThrow('REF_STALE');
  expect(calls('Runtime.releaseObject')).toHaveLength(1);
  delete host.refs[42];
  await expect(readPageArticle(session, { scope })).rejects.toThrow('REF_STALE');
  session.children.clear();
  await expect(readPageArticle(session, { scope })).rejects.toThrow('REF_STALE');
});

it('rejects scoped refs from an earlier document loader even if the node id repeats', async () => {
  const subtree = el('div', 'Scoped text');
  const host: Page = { id: 'main', loaderId: 'loader-1', refs: { 42: subtree }, document: new TestDocument(el('body', subtree)) };
  const { session, calls } = setUp(host);
  await readPageTree(session);
  const scope = listTabRefs(session.tabId)[0]!.ref;
  host.loaderId = 'loader-2';
  await expect(readPageArticle(session, { scope })).rejects.toThrow('REF_STALE');
  expect(calls('DOM.resolveNode')).toHaveLength(0);
});

it('redacts private text, credentials, PII in links and labelled inputs', async () => {
  const personal = ['person@example.test', 'ES76 2077 0024 0031 0257 5766', '12345678-Z', '4111111111111111',
    'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature'];
  const pass = attr('input', { type: 'password' });
  const labelled = attr('textarea', { 'aria-labelledby': 'api-label' });
  for (const control of [pass, labelled]) Object.defineProperty(control, 'value', { get() { throw new Error('Read a secret input'); } });
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', ...personal.map(value => el('p', value)),
    el('p', 'token=opaque-fixture'), pass, attr('label', { id: 'api-label' }, 'API key'), labelled,
    attr('a', { href: `/go/${personal[2]}?token=private&email=person%40example.test&bank=${personal[1]!.replace(/ /g, '+')}` }, personal.join('; ')),
    attr('a', { href: `https://reader.test/jwt/${personal[4]}?card=${personal[3]}` }, 'password=other-value'),
    attr('a', { href: `mailto:${personal[0]}` }, 'Email'), attr('a', { href: 'javascript:void(0)' }, 'Unsafe link')),
  'https://name:private@reader.test/guide?token=private#access_token=hidden', 'Contact person@example.test') });
  const result = await readPageArticle(session);
  for (const value of [...personal, 'opaque-fixture', 'other-value', 'person%40example.test', 'private', 'hidden']) {
    expect(JSON.stringify(result)).not.toContain(value);
  }
  expect(result.url).toBe('https://reader.test/guide?token=REDACTED');
  expect(result.title).toBe('Contact [REDACTED]');
  expect(result.links).toEqual([
    { href: 'https://reader.test/go/%5BREDACTED%5D?token=REDACTED&email=%5BREDACTED%5D&bank=%5BREDACTED%5D', text: personal.map(() => '[REDACTED]').join('; ') },
    { href: 'https://reader.test/jwt/REDACTED?card=%5BREDACTED%5D', text: 'password=[REDACTED]' },
    { href: 'mailto:', text: 'Email' },
  ]);
  expect(result.text).toContain('[REDACTED]\n\n[REDACTED]');
});

it('drops relative and malformed URL strings even if they survive URL redaction', async () => {
  const articleUrl = '/guide?token=article-secret';
  const linkUrl = '//[bad-host]?password=link-secret';
  const link = attr('a', { href: linkUrl }, 'Details');
  Object.defineProperty(link, 'href', { value: linkUrl });
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', link), articleUrl) });
  expect(await readPageArticle(session)).toMatchObject({ url: '', links: [] });

  // Verify that the reader checks the URL even if the URL redactor returns the input.
  const redact = urls.redactUrl;
  const spy = vi.spyOn(urls, 'redactUrl').mockImplementation(value =>
    value === articleUrl || value === linkUrl ? value : redact(value));
  try {
    expect(await readPageArticle(session)).toMatchObject({ url: '', links: [] });
  } finally {
    spy.mockRestore();
  }
});

// Fase Real, 2026-12-18: GitHub's code view keeps the file in a read-only textarea with transparent text, so nothing was read.
it('reads a read-only textarea with transparent text, but not an editable one', async () => {
  const code = attr('textarea', { 'aria-label': 'file content' });
  const github = attr('textarea', { 'aria-label': 'file content', 'aria-readonly': 'true' });
  const editable = attr('textarea', {});
  for (const [area, value, readOnly] of [[code, 'const express = require("express");', true], [github, '{\n  "name": "express",\n  "version": "5.1.0"\n}', false], [editable, 'Hidden note', false]] as const) {
    Object.assign(area.style, { color: 'transparent' });
    Object.assign(area, { readOnly });
    Object.defineProperty(area, 'value', { value });
  }
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('p', 'package.json'), code, github, editable)) });
  const { text } = await readPageArticle(session);
  expect(text).toContain('const express = require("express");');
  expect(text).toContain('"name": "express",\n"version": "5.1.0"');
  expect(text).not.toContain('Hidden note');
});

// Fase Real, 2026-12-18: on a news front page maxChars 4000 came back as 16 KB, three quarters of it links.
it('keeps links within the size asked for', async () => {
  const links = Array.from({ length: 50 }, (_, i) => attr('a', { href: `/noticias/${'seccion-larga/'.repeat(4)}${i}` }, `Titular largo número ${i} de la portada`));
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('p', 'x'.repeat(600)), ...links)) });
  const result = await readPageArticle(session, { maxChars: 500 });
  const size = result.links!.reduce((sum, link) => sum + link.href.length + link.text.length, 0);
  expect(result.links!.length).toBeGreaterThan(0);
  expect(size).toBeLessThanOrEqual(125);
});

it('deduplicates redacted link destinations, limits to 20 and omits the links key on request', async () => {
  const duplicate = ['First order', 'Second order'].map((text, index) =>
    attr('a', { href: `/orders?token=${index ? 'second' : 'first'}` }, text));
  const links = Array.from({ length: 51 }, (_, i) => attr('a', { href: `/orders/${i}` }, `Order ${i}`));
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', ...duplicate, ...links)) });
  const result = await readPageArticle(session);
  expect(result.links).toHaveLength(20);
  expect(result.links?.[0]).toEqual({ text: 'First order', href: 'https://reader.test/orders?token=REDACTED' });
  expect(result.links?.[19]?.href).toBe('https://reader.test/orders/18');
  expect(await readPageArticle(session, { includeLinks: false })).not.toHaveProperty('links');
});

it.each([true, false])('redacts URL secrets wherever repeated, with includeLinks=%s', async includeLinks => {
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body',
    el('p', 'topsecret99 paid using opaque-session-99 and encoded%20value.'),
    attr('a', { href: '/details?token=topsecret99&password=encoded%20value' }, 'Detail topsecret99'),
    el('p', 'sessionId=opaque-session-99')), URL + '#sessionId=opaque-session-99', 'Session opaque-session-99') });
  const result = await readPageArticle(session, { includeLinks });
  expect(result.title).toBe('Session [REDACTED]');
  expect(result.text).toBe('[REDACTED] paid using [REDACTED] and [REDACTED].\n\nDetail [REDACTED]\n\nsessionId=[REDACTED]');
  if (includeLinks) expect(result.links).toEqual([
    { href: 'https://reader.test/details?token=REDACTED&password=REDACTED', text: 'Detail [REDACTED]' },
  ]);
  else expect(result).not.toHaveProperty('links');
});

it('keeps allowlisted protocols only and redacts malformed percent escapes', async () => {
  const allowed = ['https://reader.test/%ZZ?q=raw%FF#bad%ZZ', 'http://reader.test/', 'file:///guide',
    'mailto:person@example.test', 'tel:+34612345678'];
  const denied = ['javascript:void(0)', 'data:text/plain,x', 'vbscript:alert(1)', 'blob:https://reader.test/type',
    'about:blank', 'ftp://reader.test/'];
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body',
    ...[...denied, ...allowed].map(href => attr('a', { href }, 'Open'))), 'about:blank') });
  expect(await readPageArticle(session)).toMatchObject({ url: '', links: [
    { text: 'Open', href: 'https://reader.test/%5BREDACTED%5D?q=%5BREDACTED%5D#%5BREDACTED%5D' },
    ...allowed.slice(1, 3).map(href => ({ text: 'Open', href })),
    { text: 'Open', href: 'mailto:' }, { text: 'Open', href: 'tel:' },
  ] });
});

it('caps DOM visits, depth and inspected links inside the isolated world', async () => {
  let deep = el('p', 'Deep sentinel');
  for (let depth = 0; depth < 66; depth++) deep = el('div', deep);
  let visits = 0;
  const rest = Array.from({ length: 25_100 }, () => {
    const node = el('span');
    const matches = node.matches.bind(node);
    node.matches = selector => {
      if (selector === '[hidden],[aria-hidden="true" i]') visits++;
      return matches(selector);
    };
    return node;
  });
  const links = Array.from({ length: 251 }, (_, index) => attr('a', { href: '/page/' + index }, ''));
  Object.defineProperty(links[250], 'href', { get() { throw new Error('Read beyond the link limit'); } });
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('p', 'Shallow'),
    deep, ...links, ...rest, el('p', 'Late sentinel'))) });
  const result = await readPageArticle(session);
  expect(result).toMatchObject({ text: 'Shallow', truncated: true });
  expect(result.links).toHaveLength(20);
  expect(visits).toBeGreaterThan(24_000);
  expect(visits).toBeLessThan(25_000);
});

it.each([[0, 500], [undefined, 15_000], [Infinity, 50_000], [NaN, 15_000]])('clamps maxChars=%s to %s after redaction', async (maxChars, size) => {
  const address = `${'a'.repeat(60)}@${'b'.repeat(32)}.test`;
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', `Contact ${address} ${'x'.repeat(51_000)}`)) });
  const result = await readPageArticle(session, maxChars === undefined ? {} : { maxChars });
  expect(result.text).toHaveLength(size!);
  expect(result.text).toMatch(/^Contact \[REDACTED\] x/);
  expect(result).toMatchObject({ truncated: true, wordCount: 3 });
});

// Found by the final tester on 2026-12-17: text inside an open shadow root was missing from browsen_read.
it('reads text inside open shadow roots and what their slots show', async () => {
  const slotted = el('span', 'Slotted name');
  const host = el('x-card', slotted);
  const slot = el('slot', 'Fallback never shown');
  const shadow = [el('p', 'Bloque Shadow visible'), el('p', 'Owner: ', slot)];
  Object.assign(slot, { assignedNodes: () => [slotted] });
  Object.assign(host, { shadowRoot: { childNodes: shadow } });
  const document = new TestDocument(el('body', el('main', el('p', 'Light intro'), host)));
  for (const node of [...shadow, slot]) node.ownerDocument = document;
  const { session } = setUp({ id: 'main', document });
  expect(await readPageArticle(session)).toMatchObject({ text: 'Light intro\n\nBloque Shadow visible\n\nOwner: Slotted name' });
  expect(await searched(session, { search: 'bloque shadow' })).toMatchObject({ matches: 1 });
});

it('prioritizes redacted token links, truncates long link text to 80 chars, and caps at 15 when text exceeds 8000 chars', async () => {
  const fillers = Array.from({ length: 25 }, (_, i) => attr('a', { href: `/item/${i}` }, `Item ${i}`));
  const tokenLink = attr('a', { href: '/auth?token=secret-value' }, 'L'.repeat(120));
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('p', 'a'.repeat(8500)), ...fillers, tokenLink)) });
  const result = await readPageArticle(session);
  expect(result.links).toHaveLength(15);
  expect(result.links?.[0]?.href).toBe('https://reader.test/auth?token=REDACTED');
  expect(result.links?.[0]?.text).toHaveLength(78);
  expect(result.links?.[0]?.text.endsWith('…')).toBe(true);
});

it.each([['कमरा खाली नहीं है ', 'रद्द'], ['مُحَمَّدٌ رَسُولٌ كَرِيمٌ ', 'شحنة']])('shows what it found in a long line of %s', async (filler, word) => {
  const { session } = setUp({ id: 'main', document: new TestDocument(el('body', el('main', el('p', `${filler.repeat(60)}${word} ${filler.repeat(60)}`)))) });
  const { matches, text } = await searched(session, { search: word });
  expect([matches, text.includes(word), text.length < 500]).toEqual([1, true, true]);
});
