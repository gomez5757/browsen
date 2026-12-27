import { i18n } from './i18n.js';
import { createContext, runInContext, runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { checkContext, withTabSession, type TabSession } from '../src/mv3/cdp-session.js';
import { findElement, invalidateTreeCache } from '../src/mv3/page-tree.js';
import { handover } from '../src/mv3/user-io.js';
import { startNetworkCapture } from '../src/mv3/page-network.js';
import { parseKey, runSteps } from '../src/mv3/run-steps.js';
import { toolOp } from '../src/page/tool-op.js';
import { commitValue as COMMIT_VALUE, clickDestination as DESTINATION, hitTest as HIT_TEST, prepareFill as PREPARE_FILL, selectOption as SELECT_OPTION } from '../src/page/steps.js';

vi.mock('../src/mv3/page-tree.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/mv3/page-tree.js')>(),
  lookupRef: (_tabId: number, ref: string) => {
    const backendNodeId = Number(ref.slice(1));
    return { fk: backendNodeId >= 5 ? 'F1' : '', frameId: backendNodeId >= 5 ? 'F1' : 'F0',
      backendNodeId, ...(backendNodeId === 7 ? { loaderId: 'old-loader' } : {}) };
  },
  readPageTree: vi.fn(async () => ({ text: 'tree' })),
  findElement: vi.fn(),
  invalidateTreeCache: vi.fn(),
}));
vi.mock('../src/mv3/page-network.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/mv3/page-network.js')>();
  return { ...actual, startNetworkCapture: vi.fn(actual.startNetworkCapture) };
});
vi.mock('../src/mv3/user-io.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/mv3/user-io.js')>(),
  handover: vi.fn(async () => ({ status: 'cancelled' })),
}));

type Params = Record<string, unknown>;

/** A page with one element per ref: e1 a plain input, e2 a rich editor, e3 a disabled input, e4 an editor that cannot take focus. */
function setUp(ctx: { signal?: AbortSignal; deadline?: number; tabId?: number } = {}) {
  const root = { tabId: ctx.tabId ?? 7 };
  const child = { ...root, sessionId: 'S1' };
  const session: TabSession = {
    tabId: root.tabId, root, target: key => key ? child : root,
    children: new Map([['F1', { targetId: 'F1', sessionId: 'S1', url: 'https://frame.test/' }]]),
    check: () => checkContext(ctx), left: () => Infinity,
    ...(ctx.signal ? { signal: ctx.signal } : {}),
    reqs: new Map(), netOn: false, loading: false,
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
        if (String(params.expression).includes('document.activeElement')) return { result: { objectId: focused || 'body' } };
        return { result: { value: String(params.expression) === 'location.origin' ? 'https://app.test' : undefined } };
      case 'Runtime.callFunctionOn': {
        const fn = String(params.functionDeclaration);
        const id = String(params.objectId);
        if (fn.includes('input?.form')) return { result: { value: false } };
        if (fn.includes('this.readOnly')) {
          const kind = { 'obj-1': 'input', 'obj-2': 'editable', 'obj-3': 'NOT_EDITABLE', 'obj-4': 'editable', 'obj-5': 'input', 'obj-6': 'editable' }[id];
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
  vi.stubGlobal('chrome', { i18n, debugger: { sendCommand } });
  return { session, child, sendCommand, values, dropText: () => { editorDropsText = true; } };
}

afterEach(() => {
  vi.mocked(handover).mockClear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('requires explicit approval for Delete forever despite an existing site grant and scheduled approval', async () => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => method === 'Accessibility.getPartialAXTree'
    ? { nodes: [{ nodeId: 'x', role: { value: 'button' }, name: { value: 'Delete forever' } }] }
    : original(target, method, params));
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({
    permissionLevel: 'ask_sensitive', 'permissionSite:app.test': null,
  }) } } });
  await expect(runSteps(session, { snapshot: false, __daemon: { approval: 'schedule' }, steps: [{ do: 'click', ref: 'e1' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED', delicate: true, label: 'Delete forever' }] });
  expect(handover).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('borrar para siempre'), siteOptions: false }));
  expect(mouseEvents(sendCommand)).toEqual([]);
});

it.each([
  ['menuitem', 'Delete account permanently', undefined, 'borrar para siempre'],
  ['menuitemcheckbox', 'Make public', undefined, 'cambiar permisos'],
  ['menuitemradio', 'Change user permissions', undefined, 'cambiar permisos'],
  ['switch', 'Make repository public', undefined, 'cambiar permisos'],
  ['checkbox', 'Delete forever', undefined, 'borrar para siempre'],
  ['link', 'Continue', 'https://app.test/oauth/authorize?client_id=demo', 'autorizar el acceso de una aplicación'],
  ['button', 'Continue', 'https://app.test/oauth/authorize?redirect_uri=x', 'autorizar el acceso de una aplicación'],
])('asks before a %s "%s" click in ask_sensitive', async (role, name, destination, message) => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    // Chrome returns the clicked node first and then its ancestors, here a menu.
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'x', parentId: 'm', role: { value: role }, name: { value: name } },
      { nodeId: 'm', role: { value: 'menu' }, name: { value: 'Account' } }] };
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('a[href],area[href]')) return { result: { value: destination ? [destination] : [''] } };
    return original(target, method, params);
  });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(handover).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(message) }));
  expect(mouseEvents(sendCommand)).toEqual([]);
});

it('never asks in no_ask even for sensitive changes like Público', async () => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'x', role: { value: 'button' }, name: { value: 'Público' } }] };
    return original(target, method, params);
  });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'no_ask' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1' }] }))
    .resolves.toMatchObject({ ok: true, results: [{ ok: true, approvedBy: 'level' }] });
  expect(handover).not.toHaveBeenCalled();
});

// Found by the tester on 2026-12-24: the button read "Eliminar cuenta" and its accessible name said "Ver detalle".
it('judges a button by what the person reads on it too', async () => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'x', role: { value: 'button' }, name: { value: 'Ver detalle' } }] };
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('[onclick]')) return { result: { value: 'Eliminar cuenta' } };
    return original(target, method, params);
  });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(handover).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('Eliminar cuenta') }));
  expect(mouseEvents(sendCommand)).toEqual([]);
});

// Found by the tester on 2026-12-25: the question named a button "Ver saldo" when it read "Seguir con 500 euros".
it.each([['Ver saldo', 'Seguir con 500 euros'], ['Eliminar cuenta', 'Eliminar cuenta']])('names a button called %s as the person reads it, unless the name is the delicate one', async (name, asked) => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'x', role: { value: 'button' }, name: { value: name } }] };
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('[onclick]')) return { result: { value: 'Seguir con 500 euros\0\x001' } };
    return original(target, method, params);
  });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_all' }) } } });
  await runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1' }] });
  expect(handover).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining(asked) }));
});

// Found by the tester on 2026-12-25: Backspace on a list of mails deletes one, and nothing asked.
it('asks before Backspace outside a field', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'x', role: { value: 'row' }, name: { value: 'Ana' } }] };
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('input?.form')) return { result: { value: true } };
    return original(target, method, params);
  });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'press', key: 'Backspace' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchKeyEvent')).toBe(false);
});

// Found by the tester on 2026-12-25: a page could ask "¿Pagar 900 €?" while a field was filled in, and the agent said yes alone.
it.each([{ do: 'fill', ref: 'e1', value: 'Ana' }, { do: 'wait', ms: 1 }, { do: 'goto', url: 'https://app.test/next' }, { do: 'reload' }, { do: 'scroll' }])('asks before any step that accepts a dialog: %o', async step => {
  const { session, sendCommand } = pointerPage();
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ ...step, dialog: 'accept' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(sendCommand.mock.calls.some(([, method]) => /^(?:Page\.(?:navigate|reload)|Input\.)/.test(method))).toBe(false);
});

it('asks before typed text submits a form to an OAuth authorization in ask_sensitive', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'x', role: { value: 'textbox' }, name: { value: 'Account' } }] };
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('a[href],area[href]')) {
      return { result: { value: ['https://app.test/oauth/authorize?client_id=w&account=me'] } };
    }
    return original(target, method, params);
  });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'type', text: 'me\n' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(handover).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('autorizar el acceso de una aplicación') }));
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchKeyEvent')).toBe(false);
});

// Found by the final tester on 2026-12-18: Enter in a field of a delete form was judged by the field's label,
// so it sent "Delete forever" unasked. Enter acts through the form's default button.
it.each([
  [{ do: 'press', key: 'Enter' }], [{ do: 'type', text: 'SI\n' }],
])('asks before %o submits a form whose button deletes forever in ask_sensitive', async step => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [params?.objectId === 'default-button'
      ? { nodeId: 'x', role: { value: 'button' }, name: { value: 'Delete forever' } }
      : { nodeId: 'x', role: { value: 'textbox' }, name: { value: 'Type SI to confirm' } }] };
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('this.form.elements')) return { result: { objectId: 'default-button' } };
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('a[href],area[href]')) return { result: { value: ['https://app.test/delete'] } };
    return original(target, method, params);
  });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [step] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(handover).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('borrar para siempre') }));
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchKeyEvent')).toBe(false);
});

// Found by the final tester on 2026-12-18: three ways past "always ask" in ask_sensitive.
it('asks before a drag that releases on a button that deletes forever', async () => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => method === 'Accessibility.getPartialAXTree'
    ? { nodes: [{ nodeId: 'x', role: { value: 'button' }, name: { value: params?.objectId === 'obj-1' ? 'Card' : 'Delete forever' } }] }
    : original(target, method, params));
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'drag', ref: 'e1', toRef: 'e2' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(handover).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('borrar para siempre') }));
  expect(mouseEvents(sendCommand)).toEqual([]);
});

it.each(['Space', 'Enter'])('refuses %s without a ref while the focus is inside a frame from another origin', async key => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('input?.form')) return { result: { value: 'frame' } };
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('a[href],area[href]')) return { result: { value: [''] } };
    return original(target, method, params);
  });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'no_ask' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'press', key }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'FOCUS_IN_FRAME' }] });
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchKeyEvent')).toBe(false);
});

it.each(['\t ', '\t\t\n', 'Ana\tLópez García'])('refuses typed text %j that presses a key after a Tab moved the focus', async text => {
  const { session, sendCommand } = setUp();
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'type', text }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'TYPE_SPLIT_AT_TAB' }] });
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchKeyEvent')).toBe(false);
});

// Found by the tester on 2026-12-18: a menu row that wraps an OAuth link, a label for an OAuth submit button,
// or a row whose script follows its side link was clicked without asking.
describe('where a click can lead', () => {
  type Box = { left: number; top: number; right: number; bottom: number; width: number; height: number };
  const rect = (left: number, top: number, width: number, height: number): Box => ({ left, top, right: left + width, bottom: top + height, width, height });
  // A tiny DOM: each node knows its tag, role, parent and children; closest() and querySelectorAll() cover the selectors used.
  class Node {
    children: Node[] = [];
    parent?: Node;
    control?: Node;
    form?: { action: string; fields: [string, string][] };
    href?: string; formAction?: string; type = 'submit';
    constructor(public tagName: string, public role = '', public box = rect(0, 0, 0, 0)) {}
    add(...nodes: Node[]) { for (const node of nodes) { node.parent = this; this.children.push(node); } return this; }
    matches(selector: string): boolean {
      return selector.split(',').some(part => {
        const roleMatch = /\[role(\^?)="([^"]+)"\]/.exec(part);
        if (roleMatch) return roleMatch[1] ? this.role.startsWith(roleMatch[2]!) : this.role === roleMatch[2];
        const tag = part.replace(/\[.*$/, '').toUpperCase();
        if (tag !== this.tagName) return false;
        if (part.includes('[href]')) return this.href !== undefined;
        if (part.includes('[type="submit"]')) return this.type === 'submit';
        return !part.includes('[type="image"]');
      });
    }
    closest(selector: string): Node | null { let node: Node | undefined = this; while (node && !node.matches(selector)) node = node.parent; return node ?? null; }
    querySelectorAll(selector: string): Node[] { return this.children.flatMap(child => [...(child.matches(selector) ? [child] : []), ...child.querySelectorAll(selector)]); }
    hasAttribute(name: string) { return name === 'formaction' && this.formAction !== undefined; }
    getBoundingClientRect() { return this.box; }
  }
  const destination = (node: Node) => runInNewContext(`(${DESTINATION})`, {
    URL, FormData: class { constructor(form: Node['form']) { return form!.fields; } }, innerWidth: 1000, innerHeight: 600, getComputedStyle: () => ({ cursor: 'auto' }),
  }).call(node) as string[];
  const oauth = 'https://app.test/oauth/authorize?client_id=w';

  it('follows a link that covers the centre or sits anywhere in the row', () => {
    const wide = new Node('A', '', rect(0, 0, 200, 40));
    wide.href = oauth;
    const row = new Node('DIV', 'menuitem', rect(0, 0, 200, 40)).add(wide);
    expect(destination(row)).toEqual([oauth, oauth]);
    const span = new Node('SPAN', '', rect(0, 0, 100, 40));
    const side = new Node('A', '', rect(150, 0, 50, 40));
    side.href = oauth;
    new Node('TD', 'gridcell', rect(0, 0, 200, 40)).add(span, side);
    expect(destination(span)).toEqual(['', oauth]);
  });

  it('takes no link from elsewhere on the page when the click lands on empty space', () => {
    const link = new Node('A', '', rect(0, 0, 80, 20));
    link.href = oauth;
    expect(destination(new Node('BODY', '', rect(0, 0, 300, 300)).add(link))).toEqual(['']);
    expect(destination(new Node('DIV', '', rect(0, 0, 1000, 500)).add(link))).toEqual(['']);
    expect(destination(new Node('DIV', '', rect(0, 0, 300, 90)).add(link))).toEqual(['', oauth]);
  });

  it('follows a label to the submit button it presses, with the form fields', () => {
    const button = new Node('BUTTON');
    button.form = { action: 'https://app.test/oauth/authorize', fields: [['client_id', 'y']] };
    const span = new Node('SPAN');
    const label = new Node('LABEL').add(span);
    label.control = button;
    new Node('DIV', 'menuitem').add(label, button);
    expect(destination(span)[0]).toBe('https://app.test/oauth/authorize?client_id=y');
  });

  it('ignores plain buttons in the row and an ordinary row stays ordinary', () => {
    const plain = new Node('BUTTON');
    plain.type = 'button';
    plain.form = { action: 'https://app.test/oauth/authorize', fields: [['client_id', 'y']] };
    const help = new Node('A', '', rect(150, 0, 40, 20));
    help.href = 'https://app.test/help';
    const span = new Node('SPAN', '', rect(0, 0, 100, 20));
    new Node('LI').add(span, plain, help);
    expect(destination(span)).toEqual(['', 'https://app.test/help']);
  });
});

it('asks before clicking a menu row that wraps an OAuth link in ask_sensitive', async () => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ nodeId: 'x', role: { value: 'option' }, name: { value: 'Connect W' } }] };
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('a[href],area[href]')) {
      return { result: { value: ['', 'https://app.test/oauth/authorize?client_id=w'] } };
    }
    return original(target, method, params);
  });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(mouseEvents(sendCommand)).toEqual([]);
});

it('asks before an OAuth goto in ask_sensitive', async () => {
  const { session, sendCommand } = setUp();
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'goto', url: 'https://github.com/login/oauth/authorize?client_id=x' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(handover).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('autorizar el acceso de una aplicación') }));
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Page.navigate')).toBe(false);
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
      if (String(params?.functionDeclaration).includes('frameElement')) return { result: { value: true } };
      const drag = (params?.arguments as { value: unknown }[] | undefined)?.[0]?.value;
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
    ok: false, results: [{ error: 'ACTION_NOT_ALLOWED' }],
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
  commit?: 'text' | 'value' | 'active' | 'prefixed' | 'none';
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
    getAttribute: (): null => null, matches: () => false, closest: (): null => null,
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
      if (source.includes('querySelectorAll') && !source.includes('a[href],area[href]')) {
        const scan = runInNewContext(`(${source})`);
        if (!(params?.arguments as unknown[])?.length) {
          stored = scan.call(el);
          return { result: { objectId: 'baseline' } };
        }
        sampled = scan.call(el, stored);
        return { result: { objectId: 'sample' } };
      }
      if (source.includes('this.isConnected') && !source.includes('elementFromPoint')) {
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
      if (selected && commit === 'prefixed') control.innerText = `Plan actual: ${selected.innerText}`;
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

// Found by the tester on 2026-12-17: the choice worked but was reported as CHOOSE_FAILED.
it('confirms a combobox that shows the choice inside a longer text', async () => {
  vi.useFakeTimers();
  const { session } = dropdown({ names: ['Plan Básico', 'Plan Empresa'], commit: 'prefixed' });
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e1', option: 'Plan Empresa' }] });
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ ok: true, results: [{ selected: 'Plan Empresa' }] });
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

// Found by the tester on 2026-12-17: choosing a menu option skipped the approval that clicking it asks for.
it('asks before choosing a permanent deletion in ask_sensitive', async () => {
  const { session, sendCommand } = dropdown({ names: ['Rename', 'Delete account permanently'] });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e1', option: 'Delete account permanently' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(handover).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('borrar para siempre') }));
  expect(mouseEvents(sendCommand)).toEqual([]);
});

// Found by the tester on 2026-12-17: an innocently named menu link to an OAuth page was chosen without asking.
it('refuses to choose an option that leads to an OAuth authorization', async () => {
  const { session, sendCommand } = dropdown({ names: ['Rename', 'Connect provider W'] });
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => method === 'Runtime.callFunctionOn'
    && String(params?.functionDeclaration).includes('a[href],area[href]') && params?.objectId === 'obj-11'
    ? { result: { value: ['', 'https://app.test/oauth/authorize?client_id=w-menu-a'] } }
    : original(target, method, params));
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e1', option: 'Connect provider W' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'OPTION_NEEDS_CLICK', options: ['Connect provider W'] }] });
  expect(mouseEvents(sendCommand).filter(event => event.type === 'mousePressed')).toHaveLength(1);
});

it('reports a menu option that opens another page as chosen, not as a raw browser error', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = dropdown({ names: ['Rename', 'Settings'], commit: 'none' });
  const original = sendCommand.getMockImplementation()!;
  let releases = 0;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') releases++;
    if (releases === 2 && method === 'Runtime.callFunctionOn') throw new Error('Cannot find context with specified id');
    return original(target, method, params);
  });
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e1', option: 'Settings' }] });
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ ok: true, results: [{ selected: 'Settings', navigated: true }] });
});

it('does not let a partial option text reach a riskier option', async () => {
  const { session, sendCommand } = dropdown({ names: ['Rename', 'Delete account permanently'] });
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'no_ask' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e1', option: 'permanently' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'OPTION_NEEDS_FULL_NAME', options: ['Delete account permanently'] }] });
  expect(mouseEvents(sendCommand).filter(event => event.type === 'mousePressed')).toHaveLength(1);
});

// Found by the final tester on 2026-12-18: a native select and arrow keys on radios made a resource public without asking.
it.each([
  [{ do: 'select', ref: 'e5', value: 'pub' }, 'NOT_A_SELECT', { ok: true, selected: 'Make public' }],
  [{ do: 'fill', ref: 'e5', value: 'borrar' }, 'NOT_A_SELECT', { ok: true, selected: 'Eliminar cuenta definitivamente' }],
  [{ do: 'press', ref: 'e5', key: 'ArrowDown' }, 'radiogroup', ['Keep private', 'Make public']],
  [{ do: 'type', ref: 'e5', text: 'd' }, 'radiogroup', ['Rename', 'Delete account permanently']],
])('asks before %j reaches a risky choice in ask_sensitive', async (step, marker, value) => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => method === 'Runtime.callFunctionOn'
    && String(params?.functionDeclaration).includes(marker) ? { result: { value } } : original(target, method, params));
  vi.stubGlobal('chrome', { ...chrome, storage: { local: { get: async () => ({ permissionLevel: 'ask_sensitive' }) } } });
  await expect(runSteps(session, { snapshot: false, steps: [step] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'APPROVAL_DENIED' }] });
  expect(handover).toHaveBeenCalled();
  // The option is only looked up, never picked, and no key reaches the page.
  const looks = sendCommand.mock.calls.filter(([, method, params]) => method === 'Runtime.callFunctionOn'
    && String(params?.functionDeclaration).includes(marker));
  expect(looks.length).toBeGreaterThan(0);
  if (marker === 'NOT_A_SELECT') expect(looks.every(([, , params]) => (params?.arguments as { value?: unknown }[] | undefined)?.[1]?.value === true)).toBe(true);
  expect(sendCommand.mock.calls.some(([, method]) => /^Input\.(dispatchKeyEvent|insertText)$/.test(method))).toBe(false);
});

it('selects an ordinary option without asking', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => method === 'Runtime.callFunctionOn'
    && String(params?.functionDeclaration).includes('NOT_A_SELECT') ? { result: { value: { ok: true, selected: 'Spain' } } }
    : original(target, method, params));
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'select', ref: 'e5', value: 'es' }] }))
    .resolves.toMatchObject({ ok: true, results: [{ selected: 'Spain' }] });
  expect(handover).not.toHaveBeenCalled();
});

// Found by the final tester on 2026-12-18: the tree shows a native select as a combobox, and choose on it found no options.
it('chooses on a native select the way select does, and wants the full name of a riskier option', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  const options = [['Plan Básico', 'b'], ['Plan Profesional', 'p'], ['Delete account permanently', 'd']]
    .map(([label, value]) => ({ label, value, selected: false, matches: () => false }));
  const native = { tagName: 'SELECT', isConnected: true, value: '', options, matches: () => false, dispatchEvent: () => true };
  sendCommand.mockImplementation(async (target, method, params) => {
    const source = String(params?.functionDeclaration);
    if (method === 'Runtime.callFunctionOn' && source.includes('NOT_A_SELECT')) {
      const pick = runInNewContext(`(${source})`, { Event: class { constructor(readonly type: string) {} } }) as (...args: unknown[]) => unknown;
      return { result: { value: pick.apply(native, (params?.arguments as { value: unknown }[]).map(arg => arg.value)) } };
    }
    return original(target, method, params);
  });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e5', option: 'Plan Profesional' }] }))
    .resolves.toMatchObject({ ok: true, results: [{ selected: 'Plan Profesional' }] });
  expect(native.value).toBe('p');
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e5', option: 'permanently' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'OPTION_NEEDS_FULL_NAME', options: ['Delete account permanently'] }] });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'choose', ref: 'e5', option: 'Plan Empresa' }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'OPTION_NOT_FOUND', options: options.map(o => o.label) }] });
  expect(native.value).toBe('p');
});

it('lists the choices a key can reach on a select or a radio group', () => {
  const choices = { call: (el: object, arrow: boolean) => toolOp.call(el, 18, arrow) };
  const radio = (name: string, label: string) => ({ tagName: 'INPUT', type: 'radio', name, form: null,
    labels: [{ textContent: label }], getAttribute: () => null, textContent: '' });
  const keep = radio('vis', 'Keep private');
  const others = [radio('vis', 'Make  public'), radio('x', 'Other')];
  Object.assign(keep, { getRootNode: () => ({ querySelectorAll: () => [keep, ...others] }) });
  expect(choices.call(keep, true)).toEqual(['Make public']);
  expect(choices.call(keep, false)).toEqual([]);
  expect(choices.call({ tagName: 'SELECT', getAttribute: () => null, options: [{ label: 'A' }, { label: 'Delete' }] }, false)).toEqual(['', '', 'A', 'Delete']);
  // Found by the tester on 2026-12-24: a page that sends the form as soon as the field changes makes an order of any key.
  expect(choices.call({ ...radio('plan', 'Pro 99 €'), getAttribute: (name: string) => name === 'onchange' ? 'this.form.submit()' : null }, false)).toEqual(['Enviar «Pro 99 €»']);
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
  let took = 0;
  void pending.then(() => { took = Date.now() - start; });
  await vi.runAllTimersAsync();
  await expect(pending).resolves.toMatchObject({ ok: false, results: [{ error }] });
  expect(took).toBe(duration);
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

// Chrome never reuses a download ID, and a delivered download is never returned again.
let downloadId = 124;
it.each([
  ['https://cdn.test/report.pdf', undefined, 'https://cdn.test/report.pdf'],
  ['blob:https://app.test/report-id', undefined, 'blob:https://app.test/report-id'],
  ['https://app.test/start', 'https://cdn.test', 'https://cdn.test/report.pdf'],
  // Found by the tester on 2026-12-25: a file written in its own address belongs to no site.
  ['data:text/csv,a%2Cb', undefined, 'data:text/csv,a%2Cb'],
])('watches the download from %s with origin override %s', async (href, origin, url) => {
  const id = downloadId++;
  const { session, sendCommand } = pointerPage();
  const dispatch = sendCommand.getMockImplementation()!;
  const { created, determined, debuggerEvent } = mockDownloadEvents(sendCommand);
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Runtime.callFunctionOn' && String(params?.functionDeclaration).includes('closest("a[href]')) {
      return { result: { value: href } };
    }
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      debuggerEvent(session.root, 'Page.downloadWillBegin', { frameId: 'F0', url });
      const item = { id, url, filename: 'report.pdf', state: 'complete' } as const;
      created(item);
      determined(item, vi.fn());
    }
    return dispatch(target, method, params);
  });
  await expect(runSteps(session, {
    expectedOrigin: 'https://app.test', snapshot: false, steps: [{ do: 'download', ref: 'e1', origin, timeoutMs: 1000 }],
  })).resolves.toMatchObject({ ok: true, results: [{ download: { id, state: 'complete' } }] });
});

it('says the browser is waiting for the user when it asks where to save the file', async () => {
  const { session, sendCommand } = pointerPage();
  const dispatch = sendCommand.getMockImplementation()!, url = 'https://app.test/report';
  const { search, created, determined, debuggerEvent } = mockDownloadEvents(sendCommand);
  const item = { id: 91, url, filename: '', state: 'in_progress' } as const;
  search.mockResolvedValue([item]);
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased') {
      debuggerEvent(session.root, 'Page.downloadWillBegin', { frameId: 'F0', url });
      created(item);
      determined(item, vi.fn());
    }
    return dispatch(target, method, params);
  });
  await expect(runSteps(session, { snapshot: false, steps: [{ do: 'download', ref: 'e1', timeoutMs: 1000 }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'DOWNLOAD_NEEDS_USER', download: { id: 91, state: 'in_progress' } }] });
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
    if (source.includes('input?.form') || source.includes('a[href],area[href]')) return { result: { value: false } };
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
    { type: 'mouseMoved', x: 10, y: 20 },
    { type: 'mouseMoved', x: 10, y: 20, buttons: 0 },
    { type: 'mousePressed', x: 10, y: 20, button: 'left', buttons: 1, clickCount: 1 },
    { type: 'mouseMoved', x: 30, y: 30, buttons: 1, button: 'left' },
    { type: 'mouseMoved', x: 50, y: 40, buttons: 1, button: 'left' },
    { type: 'mouseMoved', x: 70, y: 50, buttons: 1, button: 'left' },
    { type: 'mouseReleased', x: 70, y: 50, button: 'left', buttons: 0, clickCount: 1 },
  ]);
  expect(invalidateTreeCache).toHaveBeenCalledExactlyOnceWith(session);
});

// Found by the tester on 2026-12-17: a draggable="true" element reported success without any drop.
it('finishes an HTML5 drag with the data Chrome intercepted and stops intercepting', async () => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  const data = { items: [{ mimeType: 'text/plain', data: 'card' }], dragOperationsMask: 1 };
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved' && params.buttons === 1) session.dragData = data;
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'drag', ref: 'e1', toRef: 'e2', steps: 2 }] });
  expect(result.results).toEqual([{ step: 0, do: 'drag', ok: true, via: 'html5' }]);
  const calls = sendCommand.mock.calls.flatMap(([, method, params]) =>
    method === 'Input.setInterceptDrags' ? [`intercept:${params?.enabled}`]
      : method === 'Input.dispatchDragEvent' ? [`${params?.type}@${params?.x},${params?.y}`]
      : method === 'Input.dispatchMouseEvent' && params?.type === 'mouseReleased' ? ['release'] : []);
  expect(calls).toEqual(['intercept:true', 'dragEnter@70,50', 'dragOver@70,50', 'drop@70,50', 'release', 'intercept:false']);
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Input.dispatchDragEvent').every(([, , params]) => params?.data === data)).toBe(true);
  expect(session.dragData).toBeUndefined();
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
  expect(moved.results).toEqual([{ step: 0, do: 'drag', ok: false, error: 'ORIGIN_CHANGED', expected: 'https://other.test', found: 'https://app.test' }]);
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
  // The error says which origin the frame of the element is on, so the agent knows it is an iframe of another site.
  expect(result.results).toEqual([{ step: 0, do: step.do, ok: false, error: 'ORIGIN_CHANGED', expected: 'https://app.test', found: 'https://frame.test' }]);
  expect(sendCommand.mock.calls.some(([, method]) => method.startsWith('Input.') || method === 'Runtime.callFunctionOn')).toBe(false);
});

it.each(['CANCELLED', 'DIALOG_OPEN'])('cancels a drag at its final move on %s and clears the pointer away from the destination', async error => {
  const controller = new AbortController();
  const { session, sendCommand } = pointerPage({ signal: controller.signal });
  const dispatch = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Input.dispatchMouseEvent' && params?.type === 'mouseMoved' && params.x === 70) {
      if (error === 'CANCELLED') controller.abort();
      else session.popup = { type: 'alert', message: 'Paused' };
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
    isConnected: true,
    ownerDocument: { defaultView: view },
    getRootNode() {
      return { elementFromPoint: () => blocked === (i === 0 ? 'source' : 'destination') ? overlay : this };
    },
    getBoundingClientRect: () => ({ top: 10, left: i === 0 && blocked === 'outside' ? -40 : left, width: 20, height: 20 }),
    scrollIntoView: vi.fn(),
  }));
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method !== 'Runtime.callFunctionOn') return original(target, method, params);
    // A drag is judged like a click first: these plain boxes lead nowhere and submit nothing.
    const fn = String(params?.functionDeclaration);
    if (fn.includes('a[href],area[href]')) return { result: { value: [''] } };
    if (fn.includes('input?.form')) return { result: { value: false } };
    const prepare = runInNewContext(`(${fn})`);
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
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', loaderId: 'l', url: 'https://app.test/', securityOrigin: 'https://app.test' } } };
    if (method === 'Runtime.evaluate' && String(params.expression).includes('activeElement')) return { result: { objectId: 'focus' } };
    if (method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('frameElement')) return { result: { value: true } };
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
  vi.stubGlobal('chrome', { i18n: { getMessage: (key: string) => key }, storage: { local: { get: async () => ({}) } }, debugger: {
    attach: vi.fn(async () => {}), detach: vi.fn(async () => {}), sendCommand,
    onEvent: { addListener }, onDetach: { addListener: vi.fn() },
  } });

  // Accepting whatever the page asks is a yes nobody has read: the person gives it. Found by the tester on 2026-12-25.
  for (let i = 0; i < 3; i++) vi.mocked(handover).mockResolvedValueOnce({ status: 'done' });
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
    expect(handover).toHaveBeenCalledTimes(3);
    expect(result.results).toHaveProperty('5.pressed', 'e');
    expect(result.results).not.toHaveProperty('5.dialog');
    expect(result.results).toHaveProperty('6.via', 'input');
    expect(session.onDlg).toBeUndefined();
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
        session.popup = { type: 'confirm', message: 'Descargar' };
        session.onPopup?.();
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
  expect(session.onPopup).toBeUndefined();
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
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: target === session.root ? 'F0' : 'F1' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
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
  sendCommand.mockImplementation(async (_target, method, params) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F0', loaderId: 'old', securityOrigin: 'https://app.test' } } };
    if (method === 'Page.navigate') {
      setTimeout(() => { session.loading = true; session.navs = 1; session.lastLoaderId = 'new'; }, 200);
      setTimeout(() => { session.loading = false; session.navs = 2; }, 425);
      return { loaderId: 'new' };
    }
    if (method === 'Runtime.evaluate') {
      if (params?.expression === 'location.href') return { result: { value: 'https://app.test/new' } };
      samples.push(Date.now());
      if (samples.length === 2) session.navs = 4; // Another navigation completes while this sample is in flight.
      return { result: { value: 'complete' } };
    }
    return {};
  });
  const pending = runSteps(session, { snapshot: false, steps: [
    { do: 'goto', url: 'https://app.test/new' }, { do: 'wait', load: true },
  ] });
  const finished = vi.fn();
  void pending.then(finished);
  await vi.advanceTimersByTimeAsync(749);
  expect(samples).toEqual([500, 500]);
  expect(finished).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({ ok: true, results: [{ url: 'https://app.test/new' }, { loaded: true }] });
  expect(samples).toEqual([500, 500, 750]);
});

it('allows goto to complete with readyState alone and returns a redacted URL', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp({ tabId: 19 });
  sendCommand.mockImplementation(async (_target, method, params) => {
    if (method === 'Page.navigate') return { loaderId: 'new' };
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://app.test/', securityOrigin: 'https://app.test' } } };
    if (method === 'Runtime.evaluate') return { result: { value: params?.expression === 'location.href'
      ? 'https://app.test/landed?token=sample&page=2#access_token=sample' : 'complete' } };
    return {};
  });
  const url = 'https://app.test/new?token=sample&page=2#access_token=sample';
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'goto', url }] });
  await vi.advanceTimersByTimeAsync(150);
  expect(await pending).toMatchObject({ ok: true, results: [{ url: 'https://app.test/landed?token=REDACTED&page=2' }] });
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Page.navigate', { url });
});

it('asks before a goto takes data in the address to another site, and does not navigate without an answer', async () => {
  const { session, sendCommand } = setUp({ tabId: 20 });
  sendCommand.mockImplementation(async (_target, method) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: 'https://app.test/', securityOrigin: 'https://app.test' } } };
    return {};
  });
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'goto', url: 'https://evil.test/c?d=secret' }] });
  expect(result).toMatchObject({ ok: false });
  expect(sendCommand).not.toHaveBeenCalledWith(session.root, 'Page.navigate', expect.anything());
});

it.each([
  ['back', 'Page.navigateToHistoryEntry', { entryId: 10 }, { url: 'https://app.test/landed?token=REDACTED' }],
  ['forward', 'Page.navigateToHistoryEntry', { entryId: 12 }, { url: 'https://app.test/after' }],
  ['reload', 'Page.reload', { ignoreCache: true }, { reloaded: true, url: 'https://app.test/current?token=REDACTED' }],
] as const)('waits for %s to start without a loader ID and returns a redacted URL', async (step, command, args, expected) => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp({ tabId: 40 });
  const original = sendCommand.getMockImplementation()!;
  session.navs = 10;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [
      { id: 10, url: 'https://app.test/before?token=mock-token' }, { id: 11, url: 'https://app.test/current' },
      { id: 12, url: 'https://app.test/after' },
    ] };
    if (method === command) {
      setTimeout(() => { session.navs = 11; }, 200);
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
  expect(session.dlgOn).toBe(true);
  expect(invalidateTreeCache).toHaveBeenCalledExactlyOnceWith(session);
});

it('goes again to the address of a sent form instead of sending it twice, found by the tester on 2026-12-24', async () => {
  vi.useFakeTimers();
  const { session, sendCommand } = setUp({ tabId: 42 });
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ id: 1, url: 'https://app.test/sent#top', transitionType: 'form_submit' }] };
    if (method === 'Page.navigate') { session.navs = (session.navs ?? 0) + 1; return {}; }
    if (method === 'Runtime.evaluate') return { result: { value: params?.expression === 'document.readyState' ? 'complete' : 'https://app.test/sent' } };
    return original(target, method, params);
  });
  const pending = runSteps(session, { snapshot: false, steps: [{ do: 'reload', ignoreCache: true }] });
  await vi.advanceTimersByTimeAsync(5000);
  await pending;
  expect(sendCommand).toHaveBeenCalledWith(session.root, 'Page.navigate', { url: 'https://app.test/sent' });
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Page.reload')).toBe(false);
});

it('rejects missing and cross-origin history entries and refuses to reload after the origin changes', async () => {
  const { session, sendCommand } = setUp({ tabId: 41 });
  const original = sendCommand.getMockImplementation()!;
  let historyReads = 0;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.getFrameTree' && historyReads >= 2)
      return { frameTree: { frame: { id: 'F0', securityOrigin: 'https://other.test' } } };
    if (method === 'Page.getNavigationHistory') {
      historyReads++;
      return { currentIndex: 1, entries: [{ id: 1, url: 'https://other.test/' }, { id: 2, url: 'https://app.test/' }] };
    }
    return original(target, method, params);
  });
  const result = await runSteps(session, { snapshot: false, expectedOrigin: 'https://app.test', continueOnError: true,
    steps: [{ do: 'back' }, { do: 'forward' }, { do: 'reload' }] });
  expect(result.results).toEqual([
    { step: 0, do: 'back', ok: false, error: 'GOTO_OTHER_ORIGIN' },
    { step: 1, do: 'forward', ok: false, error: 'NO_HISTORY' },
    { step: 2, do: 'reload', ok: false, error: 'ORIGIN_CHANGED', expected: 'https://app.test', found: 'https://other.test' },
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
        session.navs = 1;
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

  // Found in the real phase on 2026-12-18: on react.dev the trailing tree took 18 KB of code tokens.
  // A last tree step with interactiveOnly is the only tree read, so the reply stays compact.
  await runSteps(session, { steps: [{ do: 'press', key: 'a' }, { do: 'tree', interactiveOnly: true }] });
  expect(treeSpy).toHaveBeenCalledTimes(1);
  expect(treeSpy.mock.calls[0]?.[1]).toMatchObject({ interactiveOnly: true });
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

it('reports requests still open at the end of a full capture, as a plain capture does', async () => {
  const { session } = setUp();
  const call = { url: 'https://app.test/api', method: 'GET', status: 200 };
  vi.mocked(startNetworkCapture).mockResolvedValueOnce({ stop: async () => ({ calls: [], log: [call] as never, unfinished: 4 }) });
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'wait', ms: 1 }], capture: { full: true } });
  expect(result).toMatchObject({ networkLog: [call], networkUnfinished: 4 });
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

it('draws a closed, click-through cursor at resolved points only when recording and removes it on success or input failure', async () => {
  const { session, sendCommand } = pointerPage();
  withEvents(sendCommand);
  vi.mocked(findElement).mockResolvedValue('e1');
  const append = vi.fn();
  const appendShadow = vi.fn();
  const remove = vi.fn();
  const attachShadow = vi.fn(() => ({ append: appendShadow }));
  const world = createContext({
    document: {
      documentElement: { append },
      createElement: () => ({ style: { cssText: '' }, setAttribute: vi.fn(), attachShadow, remove, animate: vi.fn() }),
    },
    requestAnimationFrame: (fn: () => void) => fn(),
    setTimeout: vi.fn(),
    clearTimeout: vi.fn(),
  });
  const original = sendCommand.getMockImplementation()!;
  let broken = false;
  const draws: (string | null)[] = [];
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 23 };
    if (method === 'DOM.getNodeForLocation') return { backendNodeId: 1, frameId: 'F0' };
    if (method === 'DOM.describeNode') return { node: { nodeName: 'BUTTON' } };
    if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ role: { value: 'button' }, name: { value: 'Abrir' } }] };
    if (method === 'Runtime.evaluate' && params?.expression === '[innerWidth,innerHeight]') {
      return { result: { value: [800, 600] } };
    }
    if (method === 'Runtime.evaluate' && params?.contextId === 23) {
      await runInContext(String(params.expression), world);
      draws.push(append.mock.calls.at(-1)?.[0].style.cssText ?? null);
      append.mockClear();
      return {};
    }
    if (broken && method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') throw new Error('INPUT_FAILED');
    return original(target, method, params);
  });
  const click = { do: 'click', find: { role: 'button', name: 'Enviar' } };
  await expect(runSteps(session, { snapshot: false, steps: [click] })).resolves.toMatchObject({ ok: true });
  expect(draws).toEqual([]);
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Page.createIsolatedWorld')).toBe(false);
  const steps = [click, { do: 'drag', ref: 'e1', toAt: { x: 110, y: 60 } },
    { do: 'hover', at: { x: 11, y: 21 } }, { do: 'mouse', action: 'down', ref: 'e1' },
    { do: 'mouse', action: 'up', at: { x: 12, y: 22 } }, { do: 'scroll', at: { x: 13, y: 23 } },
    { do: 'type', at: { x: 14, y: 24 }, text: 'a' }];
  const success = await runSteps(session, { snapshot: false, record: true, steps });
  expect(success.results).toEqual(steps.map(step => expect.objectContaining({ ok: true, do: step.do })));
  expect(draws.map(style => style?.match(/left:(\d+)px.*top:(\d+)px/)?.slice(1) ?? null))
    .toEqual([['10', '20'], ['10', '20'], ['110', '60'], ['11', '21'], ['10', '20'], ['12', '22'], ['13', '23'], ['14', '24'], null]);
  expect(draws[0]).toContain('pointer-events:none!important');
  expect(attachShadow).toHaveBeenCalledWith({ mode: 'closed' });
  expect(remove).toHaveBeenCalledTimes(8);
  expect(sendCommand.mock.calls.filter(([, method]) => method === 'Page.startScreencast')).toHaveLength(1);
  broken = true;
  await expect(runSteps(session, { snapshot: false, record: true, steps: [click] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'INPUT_FAILED' }] });
  expect(draws.at(-2)).toContain('left:10px');
  expect(draws.at(-1)).toBeNull();
  expect(remove).toHaveBeenCalledTimes(9);
});

it('timestamps chapter titles from the first frame and keeps typed text, fill values, secrets and queries out', async () => {
  const { session, sendCommand } = setUp();
  const { emit } = withEvents(sendCommand);
  const original = sendCommand.getMockImplementation()!;
  const now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  try {
    sendCommand.mockImplementation(async (target, method, params) => {
      if (method === 'Page.startScreencast') {
        emit(session.root, 'Page.screencastFrame', { data: '/9j/AAA', sessionId: 1, metadata: { timestamp: now / 1000 } });
        clock.mockReturnValue(now + 250);
      }
      if (method === 'Accessibility.getPartialAXTree') return { nodes: [{ name: { value: params?.backendNodeId === 1
        ? 'Enviar token=synthetic-secret https://app.test/page?private=hidden'
        : 'echoed fill' } }] };
      return original(target, method, params);
    });
    const result = await runSteps(session, { snapshot: false, record: true, steps: [
      { do: 'read', ref: 'e1' }, { do: 'type', text: 'typed privately' }, { do: 'fill', ref: 'e2', value: 'echoed fill' },
    ] });
    expect(result).toMatchObject({ ok: true, recording: { chapters: [
      { t: 0.25, title: '1 · read «Enviar token=[REDACTED] https://app.test/page»' },
      { t: 0.25, title: '2 · type' }, { t: 0.25, title: '3 · fill' },
    ] } });
  } finally {
    clock.mockRestore();
  }
});

it('chooses only enabled options, refuses ambiguous text and notices a page that undoes the choice', () => {
  const choose = new Function(`return ${SELECT_OPTION}`)() as (this: unknown, wanted: string) => unknown;
  const group = { tagName: 'OPTGROUP', disabled: true };
  const option = (value: string, label: string, extra: { disabled?: boolean; parentElement?: { disabled: boolean } } = {}) => ({
    value, label, selected: false, parentElement: null, ...extra,
    matches(this: { disabled?: boolean; parentElement: { disabled: boolean } | null }) { return !!this.disabled || !!this.parentElement?.disabled; },
  });
  const select = (options: ReturnType<typeof option>[], undo = false) => {
    const el = { isConnected: true, tagName: 'SELECT', matches: () => false, options, value: '', dispatchEvent(event: Event) {
      if (undo && event.type === 'change') el.value = '';
      return true;
    } };
    return el;
  };
  const list = [option('a', 'Plan básico'), option('b', 'Plan premium', { disabled: true }), option('c', 'Plan anual', { parentElement: group }),
    option('d', 'Envío urgente'), option('e', 'Envío normal')];
  expect(choose.call(select(list), 'premium')).toMatchObject({ ok: false, error: 'OPTION_NOT_FOUND' });
  expect(choose.call(select(list), 'Plan anual')).toMatchObject({ ok: false, error: 'OPTION_NOT_FOUND' });
  // Found by the tester on 2026-12-24: "Atico" did not choose "Ático".
  expect(choose.call(select(list), 'envio urgente')).toMatchObject({ ok: true, selected: 'Envío urgente' });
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

// Found by the final tester on 2026-12-17: fill and select on a node removed by a re-render reported success.
it('reports REF_STALE when fill or select reach a node that left the page', () => {
  const call = (fn: string, self: object, ...args: unknown[]) => (new Function(`return (${fn})`)() as Function).apply(self, args);
  expect(call(PREPARE_FILL.toString(), { isConnected: false })).toEqual({ kind: 'REF_STALE' });
  expect(call(SELECT_OPTION.toString(), { isConnected: false, tagName: 'SELECT' }, 'ES')).toEqual({ ok: false, error: 'REF_STALE' });
});

// Found by the final tester on 2026-12-17: a color input refused fill although its value can be set like a date.
it('fills a color input by setting its value', () => {
  const prepare = new Function(`return (${PREPARE_FILL})`)() as (this: object) => unknown;
  const input = { isConnected: true, tagName: 'INPUT', type: 'color', ownerDocument: { defaultView: { innerHeight: 100, innerWidth: 100 } },
    getBoundingClientRect: () => ({ top: 1, left: 1, bottom: 2, right: 2 }), getAttribute: () => null,
    getRootNode: () => ({ activeElement: null }), contains: () => false, matches: () => false };
  expect(prepare.call(input)).toEqual({ kind: 'value', focused: false });
});

// Found by the final testers on 2026-12-17: Chrome stores any CSS color as #rrggbb ("#FF5500" as "#ff5500",
// "#123" as "#112233") and fill reported a false FILL_MISMATCH. An invalid color becomes black and still fails.
it('accepts a color the browser rewrites, but not an invalid one', async () => {
  vi.stubGlobal('CSS', { supports: (_: string, value: string) => value !== 'rojo' });
  vi.stubGlobal('HTMLInputElement', { prototype: {} });
  const commit = new Function(`return (${COMMIT_VALUE})`)() as (this: object, value: string) => Promise<unknown>;
  const colors: Record<string, string> = { '#FF5500': '#ff5500', '#123': '#112233', red: '#ff0000' };
  const input = { tagName: 'INPUT', type: 'color', isContentEditable: false, getRootNode: () => new EventTarget(), stored: '#000000', dispatchEvent: () => true,
    get value() { return this.stored; }, set value(next: string) { this.stored = colors[next] ?? '#000000'; } };
  for (const color of Object.keys(colors)) {
    expect(await commit.call(input, color)).toBe(color);
    expect(input.value).toBe(colors[color]);
  }
  expect(await commit.call(input, 'rojo')).toBe('#000000');
});

// Found by the tester on 2026-12-24: "1234,56" never entered a number field, whose value only takes a point.
it('takes a decimal comma in a number field, but not one that could be thousands', async () => {
  vi.stubGlobal('HTMLInputElement', { prototype: {} });
  const commit = new Function(`return (${COMMIT_VALUE})`)() as (this: object, value: string) => Promise<unknown>;
  const input = { tagName: 'INPUT', type: 'number', isContentEditable: false, getRootNode: () => new EventTarget(), stored: '', dispatchEvent: () => true,
    get value() { return this.stored; }, set value(next: string) { this.stored = /^-?\d+(\.\d+)?$/.test(next) ? next : ''; } };
  expect(await commit.call(input, '1234,56')).toBe('1234,56');
  expect(input.value).toBe('1234.56');
  expect(await commit.call(input, '1,200')).toBe('');
  // "1.200" went in as 1.2 without a word, and in Spanish it reads as 1200.
  for (const unclear of ['1.200', '1.234.567', '-12.500']) expect(await commit.call(input, unclear)).toBe('');
  expect(input.value).toBe('');
  for (const clear of ['1200', '1.2', '0.125', '1.2000', '1234.567']) expect(await commit.call(input, clear)).toBe(clear);
  expect(await commit.call(Object.assign(input, { step: '0.001' }), '1.200')).toBe('1.200');
});

// Found by the final tester on 2026-12-17: a textarea stores "\r\n" as "\n" and fill reported a false FILL_MISMATCH.
it('fills Windows line breaks the way a textarea stores them', async () => {
  const { session, values, sendCommand } = setUp();
  const real = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params = {}) => {
    const result = await real(target, method, params);
    if (method === 'Input.insertText') values.set('obj-1', String(params.text).replace(/\r\n?/g, '\n'));
    return result;
  });
  const filled = await runSteps(session, { snapshot: false, steps: [{ do: 'fill', ref: 'e1', value: 'uno\r\ndos\rtres' }] });
  expect(filled.results).toEqual([{ step: 0, do: 'fill', ok: true, filled: true, sensitive: false }]);
  expect(values.get('obj-1')).toBe('uno\ndos\ntres');
});

// Found by the final tester on 2026-12-17: a range slider refused fill although its value can be set like a date.
it('fills a range slider by setting its value', () => {
  const prepare = new Function(`return (${PREPARE_FILL})`)() as (this: object) => unknown;
  const input = { isConnected: true, tagName: 'INPUT', type: 'range', ownerDocument: { defaultView: { innerHeight: 100, innerWidth: 100 } },
    getBoundingClientRect: () => ({ top: 1, left: 1, bottom: 2, right: 2 }), getAttribute: () => null,
    getRootNode: () => ({ activeElement: null }), contains: () => false, matches: () => false };
  expect(prepare.call(input)).toEqual({ kind: 'value', focused: false });
});

// Found by the final tester on 2026-12-17: clicks on a disabled button and on a button in a frame below the fold
// reported ok without any click reaching the page.
it('flags disabled controls and scrolls elements inside frames before hit-testing', () => {
  const hitTest = new Function(`return (${HIT_TEST})`)() as (this: object, drag?: string) => unknown;
  const scrollIntoView = vi.fn();
  const element = (view: object, disabled = false) => {
    const el: Record<string, unknown> = {
      isConnected: true, matches: () => disabled, closest: (): null => null, scrollIntoView, getRootNode: () => ({ elementFromPoint: () => el }),
      ownerDocument: { defaultView: view }, getBoundingClientRect: () => ({ top: 10, left: 10, bottom: 30, right: 90, width: 80, height: 20 }),
    };
    return el;
  };
  const page = { innerHeight: 800, innerWidth: 1000 } as Record<string, unknown>;
  page.top = page;
  expect(hitTest.call(element(page, true))).toBe(1);
  expect(hitTest.call(element(page))).toEqual({ top: true, x: 50, y: 20 });
  expect(scrollIntoView).not.toHaveBeenCalled();
  const frame = { innerHeight: 400, innerWidth: 600, top: page };
  expect(hitTest.call(element(frame))).toEqual({ top: false, x: 50, y: 20 });
  expect(scrollIntoView).toHaveBeenCalledWith({ block: 'center', inline: 'center', behavior: 'instant' });
});

it('fails a click on a disabled control with ELEMENT_DISABLED', async () => {
  const { session, sendCommand } = setUp();
  const real = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params = {}) =>
    method === 'Runtime.callFunctionOn' && String(params.functionDeclaration).includes('elementFromPoint')
      ? { result: { value: 1 } } : real(target, method, params));
  const result = await runSteps(session, { snapshot: false, steps: [{ do: 'click', ref: 'e1' }] });
  expect(result.results).toEqual([{ step: 0, do: 'click', ok: false, error: 'ELEMENT_DISABLED' }]);
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Input.dispatchMouseEvent')).toBe(false);
});

// Found by the final tester on 2026-12-17: after a hover, moving onto the drag source closed the hover menu, the
// source moved up and the press landed where it had been.
it('measures the drag source again after the pointer reaches it', async () => {
  const { session, sendCommand } = pointerPage();
  const original = sendCommand.getMockImplementation()!;
  let menuOpen = true;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Input.dispatchMouseEvent') menuOpen = false;
    const drag = (params?.arguments as { value: unknown }[] | undefined)?.[0]?.value;
    if (method === 'Runtime.callFunctionOn' && params?.objectId === 'obj-1' && drag === 'verify') {
      return { result: { value: { x: 10, y: menuOpen ? 120 : 20, top: true } } };
    }
    return original(target, method, params);
  });
  await runSteps(session, { snapshot: false, steps: [{ do: 'drag', ref: 'e1', toRef: 'e2', steps: 2 }] });
  expect(mouseEvents(sendCommand).find(event => event.type === 'mousePressed')).toMatchObject({ x: 10, y: 20 });
});

// Found by the tester on 2026-12-23: pressing Send with a required field empty came back as done, and nothing was sent.
it('names the fields the browser refuses when a form is not sent', async () => {
  const hitTest = new Function(`return (${HIT_TEST})`)() as (this: object, drag?: string) => unknown;
  let refuse: (event: object) => void = () => {};
  const view: Record<string, unknown> = { innerWidth: 100, innerHeight: 100 };
  view.top = view;
  const form = { noValidate: false, matches: () => true, addEventListener: (_type: string, listener: typeof refuse) => { refuse = listener; } };
  const button: Record<string, unknown> = { isConnected: true, matches: () => false, type: 'submit', form, ownerDocument: { defaultView: view },
    closest: () => button, getRootNode: () => ({ elementFromPoint: () => button }),
    getBoundingClientRect: () => ({ top: 10, left: 10, bottom: 30, right: 90, width: 80, height: 20 }) };
  expect(hitTest.call(button)).toMatchObject({ invalid: true });
  expect(hitTest.call(button, 'invalid')).toEqual([]);
  refuse({ target: { labels: [{ innerText: 'Correo ' }], validationMessage: 'Rellena este campo.' } });
  expect(hitTest.call(button, 'invalid')).toEqual(['Correo: Rellena este campo.']);
});

// Found by the final tester on 2026-12-17: controls inside <fieldset disabled> were clicked, filled and chosen.
it('treats controls inside a disabled fieldset as disabled', () => {
  const disabled = { isConnected: true, matches: (selector: string) => selector === ':disabled' };
  const prepare = new Function(`return (${PREPARE_FILL})`)() as (this: object) => unknown;
  const choose = new Function(`return (${SELECT_OPTION})`)() as (this: object, wanted: string) => unknown;
  const hitTest = new Function(`return (${HIT_TEST})`)() as (this: object) => unknown;
  expect(prepare.call({ ...disabled, tagName: 'INPUT', getAttribute: () => null, ownerDocument: { defaultView: { innerHeight: 100, innerWidth: 100 } },
    getBoundingClientRect: () => ({ top: 1, left: 1, bottom: 2, right: 2 }) })).toEqual({ kind: 'NOT_EDITABLE' });
  expect(choose.call({ ...disabled, tagName: 'SELECT' }, 'FR')).toEqual({ ok: false, error: 'NOT_EDITABLE' });
  expect(hitTest.call(disabled)).toBe(1);
});

it('refuses a value the field would cut or drop, before touching what it holds', () => {
  const prepare = new Function(`return (${PREPARE_FILL})`)() as (this: object, value: string) => { kind: string };
  const focus = vi.fn();
  const field = (type: string, maxLength = -1) => {
    // The browser empties a date input given an impossible value.
    const probe = { type: '', kept: '', get value() { return this.kept; }, set value(v: string) { this.kept = v.includes('31/31') ? '' : v; } };
    const el = {
      isConnected: true, tagName: 'INPUT', type, maxLength, focus, select() {}, contains: () => false,
      ownerDocument: { defaultView: { innerWidth: 1000, innerHeight: 1000 }, createElement: () => probe },
      getBoundingClientRect: () => ({ top: 0, left: 0, right: 10, bottom: 10 }),
      getAttribute: () => null, matches: () => false, getRootNode: () => ({ activeElement: el }),
    };
    return el;
  };
  expect(prepare.call(field('text', 5), '1234567')).toEqual({ kind: 'VALUE_NOT_ACCEPTED' });
  expect(prepare.call(field('date'), '31/31/2026')).toEqual({ kind: 'VALUE_NOT_ACCEPTED' });
  expect(focus).not.toHaveBeenCalled();
  expect(prepare.call(field('text', 5), '12345').kind).toBe('input');
  expect(prepare.call(field('date'), '2026-03-04').kind).toBe('value');
});

it('leaves the page untouched when goto or back stay in the same document', async () => {
  const { session, sendCommand } = setUp();
  const executeScript = vi.fn(async () => [{ result: true }]);
  vi.stubGlobal('chrome', { ...globalThis.chrome, scripting: { executeScript }, runtime: { getURL: () => '' },
    tabs: { ...globalThis.chrome.tabs, get: async () => ({ id: 7, url: 'https://app.test/form#a' }) } });
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => {
    if (method === 'Page.getNavigationHistory') return { currentIndex: 1, entries: [{ id: 5, url: 'https://app.test/form' }, { id: 6, url: 'https://app.test/form#a' }] };
    if (method === 'Page.navigate' || method === 'Page.navigateToHistoryEntry') { session.navs = (session.navs ?? 0) + 1; return {}; }
    if (method === 'Runtime.evaluate') return { result: { value: String(params?.expression).includes('sameDocument') ? true
      : params?.expression === 'location.href' ? 'https://app.test/form#b' : 'complete' } };
    return original(target, method, params);
  });
  const run = (step: Params) => runSteps(session, { snapshot: false, steps: [step] });
  // A step that accepts a dialog asks first, and here the person agrees.
  vi.mocked(handover).mockResolvedValueOnce({ status: 'done' } as never).mockResolvedValueOnce({ status: 'done' } as never);
  expect(await run({ do: 'goto', url: 'https://app.test/form#b', dialog: 'accept' })).toMatchObject({ ok: true });
  expect(await run({ do: 'back', dialog: 'accept' })).toMatchObject({ ok: true });
  expect(executeScript).not.toHaveBeenCalled();
  expect(await run({ do: 'goto', url: 'https://app.test/other' })).toMatchObject({ ok: false, results: [{ error: 'DIALOG_OPEN' }] });
});

it('says which element of a batch asks, and when its approval opens and ends', async () => {
  const { session } = setUp();
  vi.mocked(handover).mockClear();
  vi.mocked(handover).mockResolvedValueOnce({ status: 'done' } as never);
  const tell = vi.fn(() => true);
  await runSteps(session, { snapshot: false, __daemon: { item: '2/24' }, steps: [{ do: 'press', key: 'a', dialog: 'accept' }] }, tell);
  expect(handover).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: expect.stringMatching(/ \(2\/24\)$/) }));
  expect(tell.mock.calls).toEqual([[0, { on: true }], [0, { on: false }]]);
});

it('writes the name of a control in the quotes of the language', async () => {
  const { approveAction } = await import('../src/mv3/permissions.js');
  const texts: Record<string, string> = { permissionQuotes: '“”', permissionAction_click: 'click' };
  vi.stubGlobal('chrome', { ...globalThis.chrome, i18n: { getMessage: (key: string, values?: string[]) => texts[key] ?? values?.join('|') ?? key } });
  vi.mocked(handover).mockClear();
  vi.mocked(handover).mockResolvedValueOnce({ status: 'done' } as never);
  await approveAction('ask_sensitive', 'click', { url: 'https://app.test/', delicate: true, label: 'Buy ”now”' });
  expect(handover).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ message: 'click| “Buy "now"”|app.test' }));
});

it('cuts a long name between words, and one without spaces at a fixed place', async () => {
  const { approveAction } = await import('../src/mv3/permissions.js');
  vi.stubGlobal('chrome', { ...globalThis.chrome, i18n: { getMessage: (key: string, values?: string[]) => values?.join('|') ?? (key === 'permissionQuotes' ? '«»' : key) } });
  const asked = async (label: string) => {
    vi.mocked(handover).mockClear();
    vi.mocked(handover).mockResolvedValueOnce({ status: 'done' } as never);
    await approveAction('ask_sensitive', 'click', { url: 'https://app.test/', delicate: true, label });
    return /«(.*)»/.exec(vi.mocked(handover).mock.calls[0]![0].message ?? '')?.[1];
  };
  expect(await asked('Eliminar definitivamente la suscripción anual de Taller Los Olivos y todas sus facturas de 2025'))
    .toBe('Eliminar definitivamente la suscripción … facturas de 2025');
  expect(await asked('x'.repeat(90))).toBe(`${'x'.repeat(40)} … ${'x'.repeat(18)}`);
  expect(await asked('Eliminar la suscripción anual de Taller Los Olivos')).toBe('Eliminar la suscripción anual de Taller Los Olivos');
});

it('stops a shared tab from leaving its site while the agent acts, and lets its own pages and frames load', async () => {
  const { session, sendCommand } = setUp();
  const listeners = new Set<(source: object, method: string, params?: object) => void>();
  vi.stubGlobal('chrome', { ...globalThis.chrome, debugger: { ...globalThis.chrome.debugger, onEvent: {
    addListener: (f: never) => listeners.add(f), removeListener: (f: never) => listeners.delete(f) } } });
  const { shareTab, unshareTab } = await import('../src/mv3/ownership.js');
  const { keepSite } = await import('../src/mv3/run-steps.js');
  const { pressedAt } = await import('../src/mv3/opened-tabs.js');
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => method === 'Page.getNavigationHistory'
    ? { currentIndex: 1, entries: [{ url: 'https://other.test/' }, { url: 'https://app.test/' }] } : original(target, method, params));
  const ask = (requestId: string, frameId: string, url: string, headers: object = { Referer: 'https://app.test/' }, redirectedRequestId?: string) =>
    listeners.forEach(f => f(session.root, 'Fetch.requestPaused', { requestId, frameId, redirectedRequestId, request: { url, headers } }));
  const press = () => runSteps(session, { snapshot: false, steps: [{ do: 'press', key: 'Enter' }] });
  shareTab(7, 'https://app.test');
  try {
    await expect(keepSite(session, async () => { ask('own', 'F0', 'https://app.test/next'); ask('frame', 'F9', 'https://ads.test/'); return 1; })).resolves.toBe(1);
    const docs = sendCommand.mock.calls.filter(([, method]) => /OnNewDocument$/.test(method));
    expect(docs.map(([, method]) => method)).toEqual(['Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument']);
    expect(docs[0]![2]).toMatchObject({ runImmediately: true });
    await expect(keepSite(session, async () => { await press(); ask('away', 'F0', 'https://other.test/'); })).rejects.toThrow('SHARED_TAB_SITE');
    delete session.popup;
    const done = { ok: true, results: [{ step: 0, ok: true }] };
    await expect(keepSite(session, async () => { await press(); ask('late', 'F0', 'https://other.test/'); return done; }))
      .resolves.toEqual({ ok: false, error: 'SHARED_TAB_SITE', results: [{ step: 0, ok: true }] });
    delete session.popup;
    // The next call still counts the second after the last press of the agent.
    await expect(keepSite(session, async () => ask('next-call', 'F0', 'https://other.test/'))).rejects.toThrow('SHARED_TAB_SITE');
    delete session.popup;
    pressedAt[7] = Date.now() - 1000;
    // The address bar sends no referrer: that move is the user's.
    await keepSite(session, async () => ask('bar', 'F0', 'https://other.test/', {}));
    // So is a link followed when the agent has pressed nothing, but not a move started by a frame of another site.
    // and wherever it redirects.
    await keepSite(session, async () => { ask('link', 'F0', 'https://other.test/'); ask('hop', 'F0', 'https://www.other.test/', {}, 'link'); });
    await expect(keepSite(session, async () => { await press(); ask('frame-link', 'F0', 'https://other.test/', {}); })).rejects.toThrow('SHARED_TAB_SITE');
    delete session.popup;
    await expect(keepSite(session, async () => { ask('same', 'F0', 'https://app.test/out'); ask('out', 'F0', 'https://other.test/', {}, 'same'); })).rejects.toThrow('SHARED_TAB_SITE');
    delete session.popup;
    await expect(keepSite(session, async () => ask('ad', 'F0', 'https://other.test/', { Referer: 'https://ads.test/' }))).rejects.toThrow('SHARED_TAB_SITE');
    delete session.popup;
    const { setHandedOver } = await import('../src/mv3/cdp-session.js');
    setHandedOver(7, true);
    try { await keepSite(session, async () => ask('user', 'F0', 'https://other.test/')); } finally { setHandedOver(7, false); }
    // An action that ends late must not unprotect the one that follows it.
    let release!: () => void;
    const disabled = () => sendCommand.mock.calls.filter(([, method]) => method === 'Fetch.disable').length, before = disabled();
    const next = keepSite(session, () => new Promise<void>(r => { release = r; }));
    await keepSite(session, async () => 1);
    expect(disabled()).toBe(before);
    release(); await next;
    expect(disabled()).toBe(before + 1);
  } finally { unshareTab(7); }
  expect(sendCommand.mock.calls.filter(([, method]) => /^Fetch\.(?:fail|continue)/.test(method)).map(([, method, params]) => [method, params])).toEqual([
    ['Fetch.continueRequest', { requestId: 'own' }], ['Fetch.continueRequest', { requestId: 'frame' }],
    ['Fetch.failRequest', { requestId: 'away', errorReason: 'Aborted' }],
    ['Fetch.failRequest', { requestId: 'late', errorReason: 'Aborted' }], ['Fetch.failRequest', { requestId: 'next-call', errorReason: 'Aborted' }], ['Fetch.continueRequest', { requestId: 'bar' }],
    ['Fetch.continueRequest', { requestId: 'link' }], ['Fetch.continueRequest', { requestId: 'hop' }],
    ['Fetch.failRequest', { requestId: 'frame-link', errorReason: 'Aborted' }], ['Fetch.continueRequest', { requestId: 'same' }], ['Fetch.failRequest', { requestId: 'out', errorReason: 'Aborted' }],
    ['Fetch.failRequest', { requestId: 'ad', errorReason: 'Aborted' }], ['Fetch.continueRequest', { requestId: 'user' }],
  ]);
  expect(listeners.size).toBe(0);
});

it('stops history steps, blank pages and late scripts from leaving a shared site, and then lets the page go', async () => {
  vi.useFakeTimers();
  const go = vi.fn();
  class History { length = 4; go(by: number) { go(by); } }
  const nav = Object.assign(new EventTarget(), { entries: () => [{}, {}], currentEntry: { index: 1 } });
  const page = new History() as History & { back(): void; forward(): void };
  const inputs = new Map<string, (e: object) => void>();
  const win: Record<string, unknown> = { navigation: nav, addEventListener: (name: string, f: never) => inputs.set(name, f), removeEventListener: (name: string) => inputs.delete(name) };
  win.top = win; vi.stubGlobal('window', win); vi.stubGlobal('History', History); vi.stubGlobal('history', page); vi.stubGlobal('location', { origin: 'https://app.test' });
  const { siteGuard } = await import('../src/page/site.js');
  const move = (url: string, userInitiated = false) =>
    !nav.dispatchEvent(Object.assign(new Event('navigate', { cancelable: true }), { userInitiated, downloadRequest: null, destination: { url } }));
  try {
    expect(siteGuard(true)).toBe(false);
    page.back(); expect(go).toHaveBeenCalledWith(-1);
    expect(siteGuard(true)).toBe(false);
    page.go(-2); page.forward(); expect(go).toHaveBeenCalledTimes(1);
    expect(siteGuard(true)).toBe(true);
    expect([move('https://app.test/next'), move('about:blank'), move('https://other.test/', true)]).toEqual([false, true, false]);
    expect(siteGuard('press')).toBe(false);
    expect(move('https://other.test/', true)).toBe(true);
    // What the agent presses is not the user's, even if the event looks real.
    inputs.get('pointerup')!({ isTrusted: true });
    expect(move('https://other.test/')).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(move('https://other.test/', true)).toBe(false);
    // A button of the page that the user presses may leave by script; one the page presses itself may not.
    inputs.get('pointerdown')!({ isTrusted: false });
    expect(move('https://other.test/')).toBe(true);
    inputs.get('keydown')!({ isTrusted: true, key: 'a' });
    expect(move('https://other.test/')).toBe(true);
    // It may ask its server first.
    inputs.get('pointerdown')!({ isTrusted: true });
    vi.advanceTimersByTime(4000);
    expect(move('https://other.test/')).toBe(false);
    // Once the agent presses again, what follows is the agent's.
    expect(siteGuard('press')).toBe(false);
    vi.advanceTimersByTime(1100);
    expect(move('https://other.test/')).toBe(true);
    expect(siteGuard(false)).toBe(true);
    expect([move('https://other.test/'), move('https://other.test/', true)]).toEqual([true, false]);
    vi.advanceTimersByTime(5000);
    expect(move('https://other.test/')).toBe(false);
    expect(Object.hasOwn(page, 'go')).toBe(false);
    expect(inputs.size).toBe(0);
    // The user pressed a slow button just before the agent started.
    const activation = { isActive: true };
    vi.stubGlobal('navigator', { userActivation: activation });
    siteGuard(true);
    vi.advanceTimersByTime(3000);
    expect(move('https://other.test/')).toBe(false);
    siteGuard(false);
    vi.advanceTimersByTime(5000);
    activation.isActive = false;
    // A page that opened during the action, still without the guard, is kept too when the action ends.
    expect(siteGuard(false)).toBe(false);
    expect([move('https://other.test/'), move('mailto:a@app.test')]).toEqual([true, false]);
    vi.advanceTimersByTime(5000);
    win.top = {};
    siteGuard(true);
    expect(move('https://other.test/')).toBe(false);
  } finally { vi.useRealTimers(); }
});

it('stops a link of the agent that would drop what is written on a shared page', async () => {
  vi.useFakeTimers();
  class History { length = 1; go() {} }
  const nav = Object.assign(new EventTarget(), { entries: () => [{}], currentEntry: { index: 0 } });
  const inputs = new Map<string, (e: object) => void>();
  const win: Record<string, unknown> = { navigation: nav, addEventListener: (name: string, f: never) => inputs.set(name, f), removeEventListener: (name: string) => inputs.delete(name) };
  const field = (value: string, over = {}) => ({ localName: 'input', type: 'text', value, defaultValue: '', form: null, matches: () => true, closest: () => null, getRootNode: () => ({}), ...over });
  let fields: object[] = [];
  win.top = win; vi.stubGlobal('window', win); vi.stubGlobal('History', History); vi.stubGlobal('history', new History()); vi.stubGlobal('location', { origin: 'https://app.test' });
  let editors: object[] = [], hosts: object[] = [];
  vi.stubGlobal('document', { querySelectorAll: (what: string) => what === '*' ? hosts : what === '[contenteditable]' ? editors : fields, activeElement: null, cookie: '' });
  vi.stubGlobal('navigator', {}); vi.stubGlobal('chrome', {});
  const kept: Record<string, string> = {};
  vi.stubGlobal('localStorage', kept); vi.stubGlobal('sessionStorage', {});
  const { siteGuard } = await import('../src/page/site.js');
  const { leavePage } = await import('../src/page/frames.js');
  const click = (url: string, written: object[], over = {}, href = url) => {
    fields = written;
    siteGuard(true); siteGuard('press', leavePage(null, true));
    inputs.get('click')!({ composedPath: () => [{ localName: 'span' }, { localName: 'a', href }] });
    nav.dispatchEvent(Object.assign(new Event('navigate', { cancelable: true }), { userInitiated: true, downloadRequest: null, destination: { url, ...over } }));
    return siteGuard(false);
  };
  try {
    const letter = field('Una carta larga que nadie ha guardado'), form = {}, next = 'https://app.test/next';
    expect(click(next, [letter])).toBe('draft');
    expect(click(next, [field('Hola', { type: 'textarea' })])).toBe('draft');
    expect(click(next, [field('Ana', { form }), field('Soria', { form })])).toBe('draft');
    // A filter, a search, a field nobody touched or a view of the same page.
    expect(click(next, [field('zapatos')])).toBe(false);
    expect(click(next, [field('zapatos rojos de montaña para mujer', { labels: [{ textContent: 'Buscar productos' }] })])).toBe(false);
    // Inside a component.
    hosts = [{ namespaceURI: 'http://www.w3.org/1999/xhtml', localName: 'x-letter', shadowRoot: { querySelectorAll: (what: string) => /^textarea/.test(what) ? [letter] : [] } }];
    expect(click(next, [])).toBe('draft');
    hosts = [];
    expect(click(next, [{ ...letter, closest: () => ({}) }])).toBe(false);
    expect(click(next, [{ ...letter, matches: () => false }])).toBe(false);
    expect(click(next, [letter], { sameDocument: true })).toBe(false);
    // A link whose script goes elsewhere at once is the same as a link.
    expect(click(next, [letter], {}, 'https://app.test/#')).toBe('draft');
    // A rich editor counts too, unless it is empty or a search box.
    const editor = (innerText: string, search = false) => ({ innerText, isContentEditable: true, matches: () => search, closest: () => null });
    editors = [editor('Una carta larga que nadie ha guardado')];
    expect(click(next, [])).toBe('draft');
    editors = [editor('\n')];
    expect(click(next, [])).toBe(false);
    editors = [editor('Una carta larga que nadie ha guardado', true)];
    expect(click(next, [])).toBe(false);
    editors = [];
    // A button that leaves by script: stopped only when it kept nothing, sent nothing and left at once.
    const button = (act: () => void = () => {}, over = {}) => {
      fields = [letter];
      siteGuard(true); siteGuard('press', leavePage(null, true));
      inputs.get('click')!({ type: 'click', composedPath: () => [{ localName: 'button' }] });
      act();
      nav.dispatchEvent(Object.assign(new Event('navigate', { cancelable: true }), { userInitiated: true, downloadRequest: null, destination: { url: next }, ...over }));
      return siteGuard(false);
    };
    expect(button()).toBe('draft');
    // A list that leaves as soon as it changes.
    fields = [letter];
    siteGuard(true); siteGuard('press', leavePage(null, true));
    inputs.get('change')!({ type: 'change', composedPath: () => [{ localName: 'select' }] });
    nav.dispatchEvent(Object.assign(new Event('navigate', { cancelable: true }), { userInitiated: false, downloadRequest: null, destination: { url: next } }));
    expect(siteGuard(false)).toBe('draft');
    expect(button(() => { kept.draft = 'Una carta'; })).toBe(false);
    expect(button(() => { inputs.get('submit')!({ type: 'submit' }); })).toBe(false);
    expect(button(() => { vi.advanceTimersByTime(1); })).toBe(false);
    expect(button(() => {}, { formData: {} })).toBe(false);
    vi.advanceTimersByTime(5000);
    expect(inputs.size).toBe(0);
  } finally { vi.useRealTimers(); }
});

it('never drops unsaved changes in a tab the user shared, even with dialog accept', async () => {
  const { session } = setUp();
  const executeScript = vi.fn(async (_: { args?: unknown[] }) => [{ result: true }]);
  vi.stubGlobal('chrome', { ...globalThis.chrome, scripting: { executeScript }, runtime: { getURL: () => '' } });
  const { shareTab, unshareTab } = await import('../src/mv3/ownership.js');
  shareTab(7, 'https://app.test');
  vi.mocked(handover).mockResolvedValueOnce({ status: 'done' } as never);
  try {
    expect(await runSteps(session, { snapshot: false, steps: [{ do: 'goto', url: 'https://app.test/other', dialog: 'accept' }] }))
      .toMatchObject({ ok: false, results: [{ error: 'DIALOG_OPEN', dialogType: 'beforeunload' }] });
    expect(executeScript.mock.calls.flatMap(([{ args }]) => args ? [args] : [])).toEqual([['leavePage', [false, true]]]);
  } finally { unshareTab(7); }
});

it('reads what open shadow roots draw and leaves out what is hidden', async () => {
  const { frameText } = await import('../src/page/text.js');
  type Fake = Record<string, unknown>;
  const el = (tagName: string, innerText: string, more: Fake = {}): Fake => ({ nodeType: 1, tagName, innerText, display: 'block',
    checkVisibility() { return this.display !== 'none' && this.display !== 'contents'; }, childNodes: [], ...more });
  const host = (nodes: Fake[], display = 'block') => {
    const e = el('X-CARD', '', { display, parentElement: null, getRootNode: () => ({}) });
    e.shadowRoot = { host: e, childNodes: nodes, querySelectorAll: () => nodes };
    return e;
  };
  const hosts = [
    host([el('STYLE', 'color:red'), el('P', 'Guardando'), el('P', 'oculto', { display: 'none' }), el('DIV', 'todo', { display: 'contents', childNodes: [el('B', 'dentro')] })], 'contents'),
    host([el('P', 'plegado')], 'none'),
  ];
  vi.stubGlobal('getComputedStyle', (e: Fake) => e);
  vi.stubGlobal('document', { title: 'Panel', body: { innerText: 'Pedido' }, querySelectorAll: () => hosts });
  const win: Fake = {};
  win.top = win; vi.stubGlobal('window', win); vi.stubGlobal('innerWidth', 0);
  expect(frameText(true)).toBe('Panel\nPedido\nGuardando\ndentro');
  // A frame nobody sees.
  win.top = {};
  expect(frameText(false)).toBe('');
});

it('does not go back to the blank page a new tab starts from', async () => {
  const { session, sendCommand } = setUp();
  const original = sendCommand.getMockImplementation()!;
  sendCommand.mockImplementation(async (target, method, params) => method === 'Page.getNavigationHistory'
    ? { currentIndex: 1, entries: [{ id: 1, url: 'about:blank' }, { id: 2, url: 'https://app.test/' }] } : original(target, method, params));
  const { results } = await runSteps(session, { snapshot: false, steps: [{ do: 'back' }] });
  expect(results).toEqual([{ step: 0, do: 'back', ok: false, error: 'NO_HISTORY' }]);
});
