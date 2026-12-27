import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';

const html = readFileSync(new URL('../src/popup/popup.html', import.meta.url), 'utf8');

class ElementStub extends EventTarget {
  readonly dataset: Record<string, string> = {};
  readonly style = { setProperty: vi.fn<(name: string, value: string) => void>() };
  readonly attributes = new Map<string, string>();
  private nodes: (ElementStub | string)[] = [];
  private parent: ElementStub | undefined;
  className = '';
  dir = '';
  lang = '';
  type = '';
  hidden = false;
  disabled = false;
  onclick: (() => void) | null = null;

  constructor(readonly tag: string, private readonly owner?: DocumentStub) {
    super();
  }

  get children(): ElementStub[] {
    return this.nodes.filter(node => node instanceof ElementStub);
  }

  get textContent(): string {
    return this.nodes.map(node => typeof node === 'string' ? node : node.textContent).join('');
  }

  set textContent(value: string) {
    this.replaceChildren(value);
  }

  append(...nodes: (ElementStub | string)[]): void {
    for (const node of nodes) {
      if (typeof node !== 'string') {
        node.remove();
        node.parent = this;
      }
    }
    this.nodes.push(...nodes);
  }

  replaceChildren(...nodes: (ElementStub | string)[]): void {
    for (const child of this.children) child.remove();
    this.nodes = [];
    this.append(...nodes);
  }

  after(...nodes: ElementStub[]): void {
    for (const node of nodes) node.remove();
    if (!this.parent) return;
    const at = this.parent.nodes.indexOf(this) + 1;
    for (const node of nodes) node.parent = this.parent;
    this.parent.nodes.splice(at, 0, ...nodes);
  }

  remove(): void {
    if (!this.parent) return;
    this.clearFocus();
    this.parent.nodes = this.parent.nodes.filter(node => node !== this);
    this.parent = undefined;
  }

  private clearFocus(): void {
    if (this.owner?.activeElement === this) this.owner.activeElement = undefined;
    for (const child of this.children) child.clearFocus();
  }

  focus(): void {
    if (this.owner) this.owner.activeElement = this;
  }

  querySelector(tag: string): ElementStub | null {
    return this.children.find(node => node.tag === tag) ?? null;
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  click(): void {
    if (!this.disabled) this.onclick?.();
  }
}

class DialogStub extends ElementStub {
  open = false;
  showModal = vi.fn(() => { this.open = true; });
  close = vi.fn(() => { this.open = false; });
}

class DocumentStub {
  addEventListener() {}
  readonly documentElement = new ElementStub('html');
  activeElement: ElementStub | undefined;
  private readonly elements = new Map<string, ElementStub>();

  constructor() {
    for (const [openingTag, tag, id] of html.matchAll(/<(\w+)\b[^<>]*?\bid="([^"]+)"[^<>]*>/g)) {
      const node = tag === 'dialog' ? new DialogStub(tag, this) : this.createElement(tag!);
      node.hidden = /\bhidden\b/.test(openingTag);
      this.elements.set(id!, node);
    }
    this.node('spaces').append(this.node('spaces-heading'), this.node('spaces-list'));
    this.node('panic-key').append(this.createElement('kbd'));
    const dialog = html.match(/<dialog id="close-space"[^>]*>([\s\S]*?)<\/dialog>/);
    for (const [, child] of dialog?.[1]?.matchAll(/\bid="([^"]+)"/g) ?? []) this.node('close-space').append(this.node(child!));
  }

  createElement(tag: string): ElementStub {
    return new ElementStub(tag, this);
  }

  getElementById(id: string): ElementStub | null {
    return this.elements.get(id) ?? null;
  }

  node(id: string): ElementStub {
    const node = this.getElementById(id);
    if (!node) throw new Error('Missing popup element: ' + id);
    return node;
  }
}

type Message = { type: string; host?: string; id?: string; answer?: string };
type Sender = { id?: string; tab?: { id: number } };

const status = (fields: object = {}) => ({ connected: true, shortcuts: {}, ...fields });
type StatusResponse = ReturnType<typeof status> | false;

const firstSpace = { space: 'بحث <draft>', count: 2 };
const spaces = [firstSpace, { space: 'Review', count: 1 }];
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function openPopup(initial = status(), messages: Record<string, string> = {}, storage?: object,
  grants: { host: string; expiresAt: number | null }[] = [], approvals: { id: string; text: string; origin: string; tab?: number }[] = []) {
  vi.resetModules();
  const document = new DocumentStub();
  let state: StatusResponse = initial;
  const setStatus = (next: StatusResponse) => { state = next; };
  const id = 'browsen-extension';
  const sendMessage = vi.fn(async (message: Message) => {
    if (message.type === 'browsen:status') return state;
    if (message.type === 'browsen:site-permissions') return grants;
    if (message.type === 'browsen:approvals') return approvals;
    if (message.type === 'browsen:approval-answer') approvals = approvals.filter(item => item.id !== message.id);
    if (message.type === 'browsen:site-permission-remove') grants = grants.filter(grant => grant.host !== message.host);
    return true as const;
  });
  const addListener = vi.fn<(listener: (message: Message | null, sender: Sender) => void) => void>();
  const createTab = vi.fn(async (_args: { url: string }) => {});
  const notify = (message: Message | null = { type: 'browsen:refresh' }, sender: Sender = { id }) =>
    addListener.mock.calls[0]![0](message, sender);
  const refresh = async (next: StatusResponse) => {
    setStatus(next);
    notify();
    await flush();
  };

  vi.stubGlobal('document', document);
  vi.stubGlobal('chrome', {
    runtime: { id, sendMessage, onMessage: { addListener }, getManifest: () => ({ version: '0.13.0.1' }), getURL: (path: string) => `chrome-extension://${id}/${path}` },
    tabs: { create: createTab },
    ...(storage && { storage }),
    i18n: { getMessage: (key: string, substitutions?: string[]) =>
      messages[key]?.replace(/\$(\d+)/g, (placeholder, index: string) => substitutions?.[Number(index) - 1] ?? placeholder) ?? '' },
  });
  await import('../src/popup/popup.js');
  await flush();

  return {
    document, node: document.node.bind(document),
    id, sendMessage, notify, refresh, setStatus, createTab,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it('lists host permissions with their expiry and only removes a host on a trusted click', async () => {
  const expiry = new Date('2030-01-02T10:00:00Z').valueOf();
  const { node, sendMessage } = await openPopup(status(), {}, undefined, [
    { host: 'always.test', expiresAt: null }, { host: 'today.test:8443', expiresAt: expiry },
  ]);
  expect(node('site-permissions').hidden).toBe(false);
  const list = node('site-permissions-list');
  expect(list.children[0]?.textContent).toContain('always.test · Sin caducidad');
  expect(list.children[1]?.textContent).toContain('today.test:8443 · hasta ' +
    new Intl.DateTimeFormat('en', { dateStyle: 'short', timeStyle: 'short' }).format(expiry));
  const button = list.children[0]!.children[1]!;
  button.dispatchEvent(new Event('click'));
  expect(sendMessage).not.toHaveBeenCalledWith({ type: 'browsen:site-permission-remove', host: 'always.test' });
  const click = new Event('click');
  Object.defineProperty(click, 'isTrusted', { value: true });
  button.dispatchEvent(click);
  await flush();
  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:site-permission-remove', host: 'always.test' });
  expect(list.children).toHaveLength(1);
  expect(list.textContent).toContain('today.test:8443');
});

it('shows pending permission prompts and answers one only on a trusted click', async () => {
  const { node, sendMessage } = await openPopup(status(), {}, undefined, [], [
    { id: 'abcdefghijklmnop', text: 'El agente quiere abrir ejemplo.test.', origin: '' },
  ]);
  expect(node('approvals').hidden).toBe(false);
  const list = node('approvals-list');
  expect(list.children[0]?.textContent).toContain('El agente quiere abrir ejemplo.test.');
  const allow = list.children[0]!.children[1]!;
  const now = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 1000);
  allow.dispatchEvent(new Event('click'));
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'browsen:approval-answer' }));
  const click = new Event('click');
  Object.defineProperty(click, 'isTrusted', { value: true });
  allow.dispatchEvent(click);
  await flush();
  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:approval-answer', id: 'abcdefghijklmnop', answer: 'done' });
  expect(node('approvals').hidden).toBe(true);
  now.mockRestore();
});

it('shows the saved profile name and sends a new one to the worker on a user change', async () => {
  const storage = { local: { get: vi.fn(async () => ({ profileName: 'Browser 2' })) }, onChanged: { addListener: vi.fn() } };
  const { node, sendMessage } = await openPopup(status(), {}, storage);
  const input = node('profile-name') as unknown as ElementStub & { value: string };
  const settings = new ElementStub('details');
  settings.append(node('profile'));
  expect(node('profile').hidden).toBe(false);
  expect(input.value).toBe('Browser 2');
  input.value = 'Expertis';
  input.dispatchEvent(new Event('change'));
  await flush();
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'browsen:profile' }));
  const change = new Event('change');
  Object.defineProperty(change, 'isTrusted', { value: true });
  input.dispatchEvent(change);
  await flush();
  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:profile', name: 'Expertis' });
  expect(node('feedback').textContent).toBe('Perfil guardado.');
  // Found by the tester on 2026-12-25: it came out at the end of the menu, out of sight.
  expect(settings.children).toEqual([node('profile'), node('feedback')]);
  // Found by the tester on 2026-12-24: closing the menu while typing lost the name.
  input.value = 'Trabajo';
  const typed = new Event('input');
  Object.defineProperty(typed, 'isTrusted', { value: true });
  input.dispatchEvent(typed);
  await new Promise(resolve => { setTimeout(resolve, 350); });
  expect(sendMessage).toHaveBeenLastCalledWith({ type: 'browsen:profile', name: 'Trabajo' });
});

it('opens the activity log only when the user clicks its button', async () => {
  const { node, createTab } = await openPopup();
  expect(createTab).not.toHaveBeenCalled();
  const log = node('open-log');
  expect(log.hidden).toBe(false);
  expect(log.textContent).toBe('Ver registro');
  log.onclick?.();
  expect(createTab).toHaveBeenCalledExactlyOnceWith({ url: 'chrome-extension://browsen-extension/log/log.html' });
});

it('declares live status, the agent spaces section and semantic keyboard shortcuts', () => {
  expect(html).toContain('<script type="module" src="popup.js"></script>');
  expect(html).toMatch(/<p id="status" role="status"><\/p>\s*<p id="activity" role="status" hidden><\/p>/);
  expect(html).toContain('<p id="feedback" role="status"></p>');
  expect(html).toContain('<section id="spaces" aria-labelledby="spaces-heading" hidden>');
  expect(html).toContain('<dd id="panic-key"><kbd></kbd></dd>');
  expect(html).not.toContain('pin-key');
});

it.each([
  ['idle', {}, 'No session in this tab'],
  ['active', { runningCount: 1 }, 'Connected · working in background'],
  ['panicked', { panicked: true }, 'Stopped. Agents cannot act until you resume.'],
  ['disconnected', { connected: false }, 'Browsen is disconnected'],
] as const)('renders the %s status with a textual label', async (name, fields, label) => {
  const { node, document } = await openPopup(status(fields));
  expect(document.documentElement.dir).toBe('ltr');
  expect(node('status').dataset.state).toBe(name);
  expect(node('status').textContent).toBe(label);
  expect(node('resume').hidden).toBe(name !== 'panicked');
});

it.each(['rejects', 'returns false'])('clears stale controls when a status request %s', async failure => {
  const { node, notify, sendMessage } = await openPopup(status({ spaces, runningCount: 2 }));
  for (const id of ['spaces', 'activity']) expect(node(id).hidden).toBe(false);

  if (failure === 'rejects') sendMessage.mockRejectedValueOnce(new Error('Worker unavailable'));
  else sendMessage.mockResolvedValueOnce(false);
  notify();
  await flush();

  expect(node('status').dataset.state).toBe('error');
  expect(node('status').textContent).toBe('Could not check the status');
  for (const id of ['spaces', 'activity']) expect(node(id).hidden).toBe(true);
  expect(node('spaces-list').children).toHaveLength(0);
  expect(node('activity').textContent).toBe('');
});

it.each(['resolves', 'rejects'])('ignores a superseded refresh that %s', async outcome => {
  const { node, notify, refresh, sendMessage } = await openPopup();
  let complete!: () => void;
  sendMessage.mockReturnValueOnce(new Promise((resolve, reject) => {
    complete = outcome === 'resolves'
      ? () => resolve(status({ panicked: true }))
      : () => reject(new Error('Old request'));
  }));
  notify();
  await refresh(status({ spaces, runningCount: 1 }));
  complete();
  await flush();

  expect(node('status').dataset.state).toBe('active');
  expect(node('spaces-list').children).toHaveLength(2);
});

it('shows activity and space controls, then confirms and refreshes after closing a space', async () => {
  const { node, refresh, sendMessage, setStatus } = await openPopup();
  expect(node('spaces-heading').textContent).toBe('Agent spaces');
  expect(node('spaces').hidden).toBe(true);
  expect(node('activity').hidden).toBe(true);
  expect(node('activity').textContent).toBe('');

  await refresh(status({ spaces, runningCount: 3 }));
  expect(node('activity').hidden).toBe(false);
  expect(node('activity').textContent).toBe('Running actions: 3');
  expect(node('spaces').hidden).toBe(false);
  const rows = node('spaces-list').children;
  expect(rows).toHaveLength(2);
  const first = rows[0]!;
  const second = rows[1]!;
  expect(first).toMatchObject({ tag: 'li', className: 'space-row' });
  const [name, count, close] = first.children;
  expect(name).toMatchObject({ tag: 'bdi', dir: 'auto', textContent: firstSpace.space });
  expect(count).toMatchObject({ tag: 'span', textContent: '2' });
  expect(close).toMatchObject({ tag: 'button', type: 'button', textContent: 'Close' });
  expect(close?.attributes.get('aria-label')).toBe(`Close the tabs in space \u2068${firstSpace.space}\u2069`);
  expect(second.children.map(child => child.textContent)).toEqual(['Review', '1', 'Close']);

  close!.click();
  expect(node('close-space')).toMatchObject({ open: true });
  expect(node('close-space-details').textContent).toBe(`Space: \u2068${firstSpace.space}\u2069. Tabs to close: 2.`);
  expect(node('confirm-close-space').textContent).toBe('Close');
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'browsen:close-space' }));
  node('cancel-close-space').click();
  expect(node('close-space')).toMatchObject({ open: false });
  close!.click();
  await refresh(status({ spaces: [{ ...firstSpace, count: 4 }], runningCount: 3 }));
  expect(node('close-space-details').textContent).toContain('Tabs to close: 4.');
  setStatus(status({ spaces: [], runningCount: 0 }));
  node('confirm-close-space').click();
  await flush();
  expect(node('close-space')).toMatchObject({ open: false });
  expect(sendMessage.mock.calls.slice(-2)).toEqual([
    [{ type: 'browsen:close-space', space: firstSpace.space }],
    [{ type: 'browsen:status' }],
  ]);
  expect(node('feedback').textContent).toBe('Space closed');
  expect(node('spaces').hidden).toBe(true);
  expect(node('spaces-list').children).toHaveLength(0);
  expect(node('activity').hidden).toBe(true);
  expect(node('activity').textContent).toBe('');
});

it.each([
  ['returns false', 'Check the current status'],
  ['rejects', 'Reopen this popup'],
])('reports a close request that %s', async (outcome, feedback) => {
  const { node, sendMessage } = await openPopup(status({ spaces }));
  if (outcome === 'rejects') sendMessage.mockRejectedValueOnce(new Error('Worker unavailable'));
  else sendMessage.mockResolvedValueOnce(false);
  node('spaces-list').children[0]!.children[2]!.click();
  node('confirm-close-space').click();
  await flush();

  expect(node('feedback').textContent).toBe('');
  expect(node('close-space')).toMatchObject({ open: true });
  expect(node('close-space').children).toContain(node('close-space-feedback'));
  expect(node('close-space-feedback').textContent).toContain(feedback);
  expect(node('spaces-list').children).toHaveLength(2);
  expect(sendMessage).toHaveBeenLastCalledWith({ type: 'browsen:status' });
});

it('keeps focus and reuses a space row when counts and other spaces change', async () => {
  const { document, node, refresh } = await openPopup(status({ spaces }));
  const list = node('spaces-list');
  const [first, second] = list.children;
  const button = second!.children[2]!;
  button.focus();
  await refresh(status({ spaces: [{ space: 'New', count: 1 }, { space: 'Review', count: 4 }] }));
  expect(list.children).toContain(second);
  expect(list.children).not.toContain(first);
  expect(second!.children[1]!.textContent).toBe('4');
  expect(document.activeElement).toBe(button);
});

it('keeps duplicate space display names separate by key and sends key when closing', async () => {
  const { node, sendMessage } = await openPopup(status({
    spaces: [{ key: '12', space: 'comun', count: 1 }, { key: '13', space: 'comun', count: 2 }],
    runningCount: 0,
  }));
  expect(node('status').dataset.state).toBe('idle');
  expect(node('spaces-list').children).toHaveLength(2);
  node('spaces-list').children[1]!.children[2]!.click();
  expect(node('close-space-details').textContent).toContain('2');
  node('confirm-close-space').click();
  await flush();
  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:close-space', space: 'comun', key: '13' });
});

it('localises counts', async () => {
  const languageTag = 'de';
  const count = 12345;
  const { node } = await openPopup(status({
    spaces: [{ ...firstSpace, count }],
    runningCount: count,
  }), { languageTag, closeSpaceLabel: 'Bereich $1 schließen' });
  const [, countLabel, button] = node('spaces-list').children[0]!.children;
  expect(countLabel!.textContent).toBe('12.345');
  expect(node('activity').textContent).toContain('12.345');
  expect(button!.attributes.get('aria-label')).toBe(`Bereich \u2068${firstSpace.space}\u2069 schließen`);
});

it('keeps identical message keys and complete substitutions in all 25 locales', () => {
  const directory = new URL('../_locales/', import.meta.url);
  const locales = readdirSync(directory);
  const readCatalog = (locale: string): Record<string, { message: string; placeholders?: Record<string, { content: string }> }> =>
    JSON.parse(readFileSync(new URL(`${locale}/messages.json`, directory), 'utf8'));
  const keys = Object.keys(readCatalog('en')).sort();
  expect(locales).toHaveLength(25);
  for (const locale of locales) {
    const catalog = readCatalog(locale);
    expect(Object.keys(catalog).sort(), locale).toEqual(keys);
    expect(catalog.closeSpaceLabel!.message, locale).toContain('$SPACE$');
    expect(catalog.closeSpaceLabel!.placeholders?.space?.content, locale).toBe('$1');
    expect(catalog.closeSpaceConfirm!.message, locale).toContain('$SPACE$');
    expect(catalog.closeSpaceConfirm!.message, locale).toContain('$COUNT$');
    expect(catalog.closeSpaceConfirm!.placeholders, locale).toEqual({ space: { content: '$1' }, count: { content: '$2' } });
  }
});

it('stops sessions from the stop button and resumes Browsen only on a trusted click', async () => {
  const { node, sendMessage, setStatus } = await openPopup();
  setStatus(status({ panicked: true }));
  node('panic').click();
  await flush();
  expect(node('feedback').textContent).toBe('');
  expect(sendMessage.mock.calls.filter(([message]) => message.type === 'browsen:panic')).toHaveLength(1);
  expect(node('status').dataset.state).toBe('panicked');
  setStatus(status());
  node('resume').dispatchEvent(new Event('click'));
  await flush();
  expect(sendMessage).not.toHaveBeenCalledWith({ type: 'browsen:resume' });
  const click = new Event('click');
  Object.defineProperty(click, 'isTrusted', { value: true });
  node('resume').dispatchEvent(click);
  await flush();

  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:resume' });
  expect(node('resume').hidden).toBe(true);
  expect(node('feedback').textContent).toBe('');
});

it.each(['ar', 'he'])('sets RTL for %s and isolates shortcuts in LTR keyboard elements', async languageTag => {
  const shortcuts = { 'panic-stop': 'Alt+Shift+X' };
  const { document, node, refresh } = await openPopup(status({ shortcuts }), { languageTag });
  expect(document.documentElement).toMatchObject({ dir: 'rtl', lang: languageTag });
  expect(node('panic-key').children[0]).toMatchObject({ tag: 'kbd', dir: 'ltr', textContent: 'Alt+Shift+X' });

  await refresh(status({ shortcuts: {} }));
  // Without a shortcut the line offers to set one.
  expect([node('panic-key').hidden, node('panic-none').hidden]).toEqual([true, false]);
});

it('refreshes only for the extension message sent outside a tab', async () => {
  const { id, notify, sendMessage, setStatus, node } = await openPopup();
  setStatus(status({ connected: false }));

  notify({ type: 'browsen:refresh' }, { id: 'outside-extension' });
  notify({ type: 'browsen:refresh' }, { id, tab: { id: 8 } });
  notify({ type: 'another-message' });
  notify(null);
  await flush();
  expect(sendMessage.mock.calls.filter(([message]) => message.type === 'browsen:status')).toHaveLength(1);
  expect(node('status').dataset.state).toBe('idle');

  notify();
  await flush();
  expect(sendMessage.mock.calls.filter(([message]) => message.type === 'browsen:status')).toHaveLength(2);
  expect(node('status').dataset.state).toBe('disconnected');
});

it('shares and unshares the current web tab only on a trusted click', async () => {
  const { node, sendMessage, setStatus } = await openPopup(status({ currentTab: { id: 42, shared: false, shareable: true, origin: 'https://app.test' } }));
  const share = node('share-tab');
  expect(share.hidden).toBe(false);
  expect(share.textContent).toBe('Share this tab with the agent');
  share.dispatchEvent(new Event('click'));
  expect(sendMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'browsen:share-tab' }));
  // The extension counts a shared tab as the agent's too: the user must still be able to stop sharing it.
  setStatus(status({ currentTab: { id: 42, own: true, shared: true, shareable: true } }));
  const click = new Event('click');
  Object.defineProperty(click, 'isTrusted', { value: true });
  share.dispatchEvent(click);
  await flush();
  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:share-tab', tabId: 42, share: true, origin: 'https://app.test' });
  expect(share.className).toBe('shared');
  expect(share.textContent).toBe('Stop sharing this tab');
  expect(node('status').dataset.state).toBe('active');
  expect(node('status').textContent).toBe('This tab is shared with the agent');
});

it('says which agent asks when two do, and leads to the tab, found by the tester on 2026-12-25', async () => {
  const ask = (id: string, tab: number) => ({ id: id.repeat(16), text: 'El agente quiere borrar.', origin: '', tab });
  const pending = [ask('a', 1), ask('b', 2)];
  const { node, notify } = await openPopup(status(), {}, undefined, [], pending);
  const update = vi.fn(async () => ({ windowId: 7 })), focus = vi.fn(async () => ({}));
  Object.assign(chrome, {
    tabs: { get: async (id: number) => ({ groupId: id * 10 }), update }, windows: { update: focus },
    tabGroups: { get: async (id: number) => ({ title: id === 10 ? 'Browsen · agente' : 'Browsen · agente 2' }) },
  });
  pending.splice(0, 2, ask('c', 1));
  notify();
  await flush();
  const list = node('approvals-list'), who = (row: number) => list.children[row]!.children[0]!.children[0]!;
  expect([who(0).textContent, who(0).hidden]).toEqual(['agent', true]);
  pending.push(ask('d', 2));
  notify();
  await flush();
  expect(node('approvals-list').children[0]!.children.filter(({ tag }) => tag === 'button').map(({ className }) => className).slice(0, 2)).toEqual(['done', 'cancelled']);
  expect([who(0), who(1)].map(({ textContent, hidden }) => [textContent, hidden])).toEqual([['agent', false], ['agent 2', false]]);
  const go = list.children[1]!.children[3]!;
  expect(go.textContent).toBe('Ir a la pestaña');
  go.dispatchEvent(new Event('click'));
  await flush();
  expect(update).toHaveBeenCalledWith(2, { active: true });
  expect(focus).toHaveBeenCalledWith(7, { focused: true });
});

it('keeps pending rows in place and ignores a click on one that just moved', async () => {
  const pending = ['aaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbb'].map(id => ({ id, text: id, origin: '' }));
  const { node, notify, sendMessage } = await openPopup(status(), {}, undefined, [], pending);
  let time = performance.now() + 1000;
  const now = vi.spyOn(performance, 'now').mockImplementation(() => time);
  const press = async (target: { dispatchEvent(event: Event): unknown }) => {
    const click = new Event('click');
    Object.defineProperty(click, 'isTrusted', { value: true });
    target.dispatchEvent(click);
    await flush();
  };
  const list = node('approvals-list');
  const second = list.children[1]!;
  notify();
  await flush();
  expect(list.children[1]).toBe(second);
  expect(node('approvals-status').textContent).toContain('bbbbbbbbbbbbbbbb');
  await press(list.children[0]!.children[1]!);
  expect(list.children).toHaveLength(1);
  const answer = { type: 'browsen:approval-answer', id: 'bbbbbbbbbbbbbbbb', answer: 'done' };
  await press(second.children[1]!);
  expect(sendMessage).not.toHaveBeenCalledWith(answer);
  expect(second.children[1]!.attributes.get('aria-disabled')).toBe('true');
  time += 501;
  await press(second.children[1]!);
  expect(sendMessage).not.toHaveBeenCalledWith(answer);
  time += 600;
  await press(second.children[1]!);
  expect(sendMessage).toHaveBeenCalledWith(answer);
  now.mockRestore();
});

it('does not share the tab with a click aimed at the row that was there, found by the tester on 2026-12-25', async () => {
  const pending = [{ id: 'aaaaaaaaaaaaaaaa', text: 'a', origin: '' }];
  const { node, sendMessage } = await openPopup(status({ currentTab: { id: 4, shared: false, shareable: true } }), {}, undefined, [], pending);
  let time = performance.now() + 2000;
  const now = vi.spyOn(performance, 'now').mockImplementation(() => time);
  const press = async (target: { dispatchEvent(event: Event): unknown }) => {
    const click = new Event('click');
    Object.defineProperty(click, 'isTrusted', { value: true });
    target.dispatchEvent(click);
    await flush();
  };
  await press(node('approvals-list').children[0]!.children[1]!);
  expect(node('approvals').hidden).toBe(true);
  const share = expect.objectContaining({ type: 'browsen:share-tab' });
  time += 1000;
  await press(node('share-tab'));
  expect(sendMessage).not.toHaveBeenCalledWith(share);
  time += 200;
  await press(node('share-tab'));
  expect(sendMessage).toHaveBeenCalledWith(share);
  now.mockRestore();
});

it.each([['0.13.0.2', true], ['0.13.0.1', false]])('says that another build waits on disk when it finds %s', async (version, waits) => {
  vi.stubGlobal('fetch', async () => ({ json: async () => ({ version }) }));
  const { node } = await openPopup();
  expect(node('status').textContent.includes('Browsen was updated')).toBe(waits);
});

it('does not disable approval buttons on first open, shows count when >1, and hides runningCount while waiting', async () => {
  const pending = [
    { id: 'aaaaaaaaaaaaaaaa', text: 'Ask 1', origin: '' },
    { id: 'bbbbbbbbbbbbbbbb', text: 'Ask 2', origin: '' },
  ];
  const { node } = await openPopup(status({ runningCount: 1 }), {}, undefined, [], pending);
  expect(node('approvals-heading').textContent).toBe('Permisos pendientes (2)');
  const firstAllow = node('approvals-list').children[0]!.children[1]!;
  expect(firstAllow.attributes.get('aria-disabled')).toBeUndefined();
  expect(node('activity').hidden).toBe(true);
});

it('shows sharedTabs list with per-row unshare, unshare-all, and red panic button', async () => {
  const sharedTabs = [
    { id: 10, title: 'Mail', origin: 'https://mail.test' },
    { id: 11, title: 'Docs', origin: 'https://docs.test' },
  ];
  const { node, sendMessage } = await openPopup(status({ sharedTabs }));
  expect(node('shared-tabs').hidden).toBe(false);
  expect(node('panic').className).toBe('panic');
  const rows = node('shared-tabs-list').children;
  expect(rows).toHaveLength(2);
  expect(rows[0]!.children[0]!.textContent).toBe('Mail · mail.test');
  const click = new Event('click');
  Object.defineProperty(click, 'isTrusted', { value: true });
  rows[0]!.children[1]!.dispatchEvent(click);
  await flush();
  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:unshare-tab', tabId: 10 });
  const clickAll = new Event('click');
  Object.defineProperty(clickAll, 'isTrusted', { value: true });
  node('unshare-all').dispatchEvent(clickAll);
  await flush();
  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:unshare-all' });
});

it('groups initial storage.local.get into a single call', async () => {
  const get = vi.fn(async () => ({ permissionLevel: 'ask_all', viewerAccess: 'agent', profileName: 'Work' }));
  const storage = { local: { get }, onChanged: { addListener: vi.fn() } };
  await openPopup(status(), {}, storage);
  expect(get).toHaveBeenCalledTimes(1);
  expect(get).toHaveBeenCalledWith(['permissionLevel', 'viewerAccess', 'profileName']);
});

it('says that it got no answer instead of staying blank', async () => {
  const { node, notify, sendMessage } = await openPopup();
  vi.useFakeTimers();
  try {
    sendMessage.mockImplementation(() => new Promise<never>(() => {}));
    notify();
    await vi.advanceTimersByTimeAsync(5000);
    expect(node('status').textContent).toBe('Could not check the status');
  } finally { vi.useRealTimers(); }
});
