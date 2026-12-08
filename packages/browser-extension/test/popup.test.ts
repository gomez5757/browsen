import type { Action } from '@browsen/core-protocol';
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
  readonly documentElement = new ElementStub('html');
  activeElement: ElementStub | undefined;
  private readonly elements = new Map<string, ElementStub>();

  constructor() {
    for (const [openingTag, tag, id] of html.matchAll(/<(\w+)\b[^<>]*?\bid="([^"]+)"[^<>]*>/g)) {
      const node = tag === 'dialog' ? new DialogStub(tag, this) : this.createElement(tag!);
      node.hidden = /\bhidden\b/.test(openingTag);
      this.elements.set(id!, node);
    }
    this.node('offer').append(this.createElement('p'), this.node('grant'));
    this.node('handover').append(this.createElement('p'), this.node('continue'));
    this.node('spaces').append(this.node('spaces-heading'), this.node('spaces-list'));
    this.node('panic-key').append(this.createElement('kbd'));
    this.node('pin-key').append(this.createElement('kbd'));
    for (const id of ['approval', 'close-space']) {
      const sections = html.match(new RegExp(`<dialog id="${id}"[^>]*>([\\s\\S]*?)</dialog>`));
      for (const [, child] of sections?.[1]?.matchAll(/\bid="([^"]+)"/g) ?? []) {
        this.node(id).append(this.node(child!));
      }
    }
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

type Message = { type: string };
type Sender = { id?: string; tab?: { id: number } };

const status = (fields: object = {}) => ({ connected: true, revoked: false, shortcuts: {}, ...fields });
type StatusResponse = ReturnType<typeof status> | false;

const origin = 'https://example.test';
const offer = { origin, token: 'offer-1', mode: 'strict_read' };
const approval = (action: Action, token = 'approval-1') => ({ action, origin, token });
const element = {
  ref: '@e1',
  document: { profileId: 'profile-1', tabId: 1, frameId: 0, documentId: 'document-1', generation: 1 },
};
const firstSpace = { space: 'بحث <draft>', count: 2 };
const spaces = [firstSpace, { space: 'Review', count: 1 }];
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function openPopup(initial = status(), messages: Record<string, string> = {}) {
  vi.resetModules();
  const document = new DocumentStub();
  let state: StatusResponse = initial;
  const setStatus = (next: StatusResponse) => { state = next; };
  const id = 'browsen-extension';
  const sendMessage = vi.fn(async (message: Message): Promise<StatusResponse | true> =>
    message.type === 'browsen:status' ? state : true);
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
    runtime: { id, sendMessage, onMessage: { addListener }, getURL: (path: string) => `chrome-extension://${id}/${path}` },
    tabs: { create: createTab },
    i18n: { getMessage: (key: string, substitutions?: string[]) =>
      messages[key]?.replace(/\$(\d+)/g, (placeholder, index: string) => substitutions?.[Number(index) - 1] ?? placeholder) ?? '' },
  });
  await import('../src/popup/popup.js');
  await flush();

  return {
    document, node: document.node.bind(document), modal: document.node('approval') as DialogStub,
    id, sendMessage, notify, refresh, setStatus, createTab,
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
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
  for (const id of ['panic-key', 'pin-key']) {
    expect(html).toContain('<dd id="' + id + '"><kbd></kbd></dd>');
  }
});

it.each([
  ['idle', {}, 'No session in this tab'],
  ['active', { active: { color: '#123456' } }, 'Session active in this tab'],
  ['panicked', { panicked: true, active: { color: '#123456' } }, 'Stopped. Agents cannot act until you resume.'],
  ['revoked', { revoked: true }, 'Permission withdrawn. Your approval is needed to start again.'],
  ['disconnected', { connected: false }, 'Browsen is disconnected'],
] as const)('renders the %s status with a textual label', async (name, fields, label) => {
  const { node, document } = await openPopup(status(fields));
  expect(document.documentElement.dir).toBe('ltr');
  expect(node('status').dataset.state).toBe(name);
  expect(node('status').textContent).toBe(label);
  expect(node('resume').hidden).toBe(name !== 'panicked');
  expect(node('panel').style.setProperty).toHaveBeenCalledWith(
    '--agent', 'active' in fields ? fields.active.color : 'transparent',
  );
});

it.each(['rejects', 'returns false'])('clears stale controls when a status request %s', async failure => {
  const { node, modal, notify, sendMessage } = await openPopup(status({
    offer, handover: 'handover-1', spaces, runningCount: 2, approval: approval({ kind: 'snapshot' }),
  }));
  for (const id of ['offer', 'handover', 'spaces', 'activity']) expect(node(id).hidden).toBe(false);
  expect(modal.open).toBe(true);

  if (failure === 'rejects') sendMessage.mockRejectedValueOnce(new Error('Worker unavailable'));
  else sendMessage.mockResolvedValueOnce(false);
  notify();
  await flush();

  expect(node('status').dataset.state).toBe('error');
  expect(node('status').textContent).toBe('Could not check the status');
  for (const id of ['offer', 'handover', 'spaces', 'activity']) expect(node(id).hidden).toBe(true);
  expect(node('spaces-list').children).toHaveLength(0);
  expect(node('activity').textContent).toBe('');
  expect(node('details').children).toHaveLength(0);
  expect(modal.open).toBe(false);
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
  await refresh(status({ active: { color: '#123456' }, spaces }));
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
  expect(node('confirm-close-space').textContent).toBe('Close the tabs in this space');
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

it('shows read-only and interactive offers and grants the current token', async () => {
  const { node, refresh, setStatus, sendMessage } = await openPopup(status({ offer }));
  const description = node('offer').querySelector('p')!;
  expect(node('offer').hidden).toBe(false);
  expect(description.textContent).toBe('Read only · ' + origin);
  expect(description.children[0]).toMatchObject({ tag: 'bdi', dir: 'ltr', textContent: origin });

  await refresh(status({ offer: { ...offer, mode: 'interactive', token: 'offer-2' } }));
  expect(description.textContent).toBe('Interactive assistance · ' + origin);
  expect(description.children[0]?.dir).toBe('ltr');
  setStatus(status());
  node('grant').click();
  await flush();

  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:grant', token: 'offer-2' });
  expect(node('offer').hidden).toBe(true);
  expect(node('grant').dataset.token).toBe('');
  expect(description.textContent).toBe('');
});

it('renders handover instructions and clears the banner after continuing with its token', async () => {
  const { node, sendMessage, setStatus } = await openPopup(status({ handover: 'handover-1' }));
  expect(node('handover').hidden).toBe(false);
  expect(node('handover').querySelector('p')?.textContent).toBe('Your turn: finish this step and click Continue.');
  expect(node('continue').textContent).toBe('Continue');
  expect(node('continue').dataset.token).toBe('handover-1');
  setStatus(status());
  node('continue').click();
  await flush();

  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:continue', token: 'handover-1' });
  expect(node('handover').hidden).toBe(true);
  expect(node('continue').dataset.token).toBe('');
});

it.each([
  ['7', 2, '0.07 EUR'],
  ['-7', 2, '-0.07 EUR'],
  ['42', 0, '42 EUR'],
] as const)('formats payment value %s at scale %s and shows the recipient', async (value, scale, formatted) => {
  const { node, modal } = await openPopup(status({
    approval: approval({
      kind: 'payment', element, recipient: 'merchant',
      amount: { type: 'money', raw: formatted, value, scale, currency: 'EUR' },
    }),
  }));
  expect(modal.open).toBe(true);
  const details = node('details').children;
  expect(details.map(detail => detail.textContent)).toEqual([
    'Site', origin, 'Action', 'Make a payment', 'Recipient', 'merchant', 'Amount', formatted,
  ]);
  expect(details[1]?.dir).toBe('ltr');
  expect(details[5]?.dir).toBe('auto');
  expect(details[7]?.dir).toBe('ltr');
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

it.each([false, true])('reports a failed approval inside the active dialog (rejects: %s)', async rejects => {
  const { modal, node, sendMessage } = await openPopup(status({ approval: approval({ kind: 'snapshot' }) }));
  if (rejects) sendMessage.mockRejectedValueOnce(new Error('Worker unavailable'));
  else sendMessage.mockResolvedValueOnce(false);
  node('approve').click();
  await flush();
  expect(modal.open).toBe(true);
  expect(modal.children).toContain(node('approval-feedback'));
  expect(node('approval-feedback').textContent).toContain(rejects ? 'Reopen this popup' : 'Check the current status');
  expect(node('feedback').textContent).toBe('');
});

it('localises counts and preserves exact payment precision beyond Number.MAX_SAFE_INTEGER', async () => {
  const languageTag = 'de';
  const count = 12345;
  const { node } = await openPopup(status({
    spaces: [{ ...firstSpace, count }],
    runningCount: count,
    approval: approval({
      kind: 'payment', element, recipient: 'merchant',
      amount: { type: 'money', raw: '9007199254740993.0700 EUR', value: '90071992547409930700', scale: 4, currency: 'EUR' },
    }),
  }), { languageTag, closeSpaceLabel: 'Bereich $1 schließen' });
  const [, countLabel, button] = node('spaces-list').children[0]!.children;
  expect(countLabel!.textContent).toBe('12.345');
  expect(node('activity').textContent).toContain('12.345');
  expect(button!.attributes.get('aria-label')).toBe(`Bereich \u2068${firstSpace.space}\u2069 schließen`);
  expect(node('details').children.at(-1)?.textContent).toBe('9.007.199.254.740.993,0700 EUR');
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

it('reuses the modal for a new approval, deduplicates a token and closes when approval disappears', async () => {
  const url = origin + '/next';
  const { node, modal, refresh } = await openPopup(status({ approval: approval({ kind: 'navigate', url }) }));
  const details = node('details');
  const firstRows = details.children;
  expect(firstRows.map(row => row.textContent)).toEqual(['Site', origin, 'Action', 'Open an address', 'Address', url]);
  expect(firstRows[5]?.dir).toBe('ltr');

  await refresh(status({ approval: approval({ kind: 'navigate', url }) }));
  expect(details.children[0]).toBe(firstRows[0]);
  await refresh(status({ approval: approval({ kind: 'sensitive_change', element, change: 'account' }, 'approval-2') }));
  expect(modal.showModal).toHaveBeenCalledTimes(1);
  expect(details.children.slice(-2).map(row => row.textContent)).toEqual(['Change', 'account']);

  await refresh(status());
  expect(modal.open).toBe(false);
  expect(modal.close).toHaveBeenCalledTimes(1);
  expect(details.children).toHaveLength(0);
});

it('sends one approval decision even if the click handler runs twice', async () => {
  const { node, sendMessage, refresh, setStatus } = await openPopup();
  node('approve').click();
  expect(sendMessage).toHaveBeenCalledTimes(1);

  await refresh(status({ approval: approval({ kind: 'snapshot' }) }));
  let confirm!: (ok: true) => void;
  sendMessage.mockReturnValueOnce(new Promise(resolve => { confirm = resolve; }));
  node('approve').click();
  expect(node('approve').disabled).toBe(true);
  expect(node('deny').disabled).toBe(true);
  node('approve').onclick?.();
  expect(sendMessage.mock.calls.filter(([message]) => message.type === 'browsen:decision')).toEqual([
    [{ type: 'browsen:decision', token: 'approval-1', approved: true }],
  ]);

  setStatus(status());
  confirm(true);
  await flush();
  expect(node('approve').disabled).toBe(false);
  expect(node('deny').disabled).toBe(false);
});

it.each(['Deny', 'Cancel'])('rejects an approval from %s', async control => {
  const { node, modal, sendMessage, setStatus } = await openPopup(status({ approval: approval({ kind: 'snapshot' }) }));
  setStatus(status());
  if (control === 'Deny') {
    node('deny').click();
  } else {
    const event = new Event('cancel', { cancelable: true });
    modal.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  }
  await flush();

  expect(sendMessage).toHaveBeenCalledWith({ type: 'browsen:decision', token: 'approval-1', approved: false });
  expect(modal.open).toBe(false);
});

it('stops sessions from either stop button and resumes Browsen', async () => {
  const { node, sendMessage, setStatus } = await openPopup();
  setStatus(status({ panicked: true }));
  for (const id of ['panic', 'modal-panic']) {
    node(id).click();
    await flush();
    expect(node('feedback').textContent).toBe('Sessions stopped');
  }
  expect(sendMessage.mock.calls.filter(([message]) => message.type === 'browsen:panic')).toHaveLength(2);
  expect(node('status').dataset.state).toBe('panicked');
  setStatus(status());
  node('resume').click();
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
  expect(node('pin-key').children).toHaveLength(0);
  expect(node('pin-key').textContent).toBe('No shortcut assigned');

  await refresh(status({ shortcuts: { 'pin-to-prompt': 'Alt+Shift+P' } }));
  expect(node('panic-key').children).toHaveLength(0);
  expect(node('panic-key').textContent).toBe('No shortcut assigned');
  expect(node('pin-key').children[0]).toMatchObject({ tag: 'kbd', dir: 'ltr', textContent: 'Alt+Shift+P' });
});

it('refreshes only for the extension message sent outside a tab', async () => {
  const { id, notify, sendMessage, setStatus, node } = await openPopup();
  setStatus(status({ connected: false }));

  notify({ type: 'browsen:refresh' }, { id: 'outside-extension' });
  notify({ type: 'browsen:refresh' }, { id, tab: { id: 8 } });
  notify({ type: 'another-message' });
  notify(null);
  await flush();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  expect(node('status').dataset.state).toBe('idle');

  notify();
  await flush();
  expect(sendMessage).toHaveBeenCalledTimes(2);
  expect(node('status').dataset.state).toBe('disconnected');
});
