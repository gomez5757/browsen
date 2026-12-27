import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import { checkContext, type TabSession } from '../src/mv3/cdp-session.js';
import { handover } from '../src/mv3/user-io.js';
import { runSteps } from '../src/mv3/run-steps.js';
import { captureCopy as CAPTURE_COPY } from '../src/page/steps.js';

vi.mock('../src/mv3/page-tree.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/mv3/page-tree.js')>(),
  lookupRef: (_tabId: number, ref: string) => ({ fk: '', frameId: 'F0', backendNodeId: Number(ref.slice(1)) }),
  readPageTree: vi.fn(async () => ({ text: 'tree' })),
  invalidateTreeCache: vi.fn(),
}));
vi.mock('../src/mv3/user-io.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/mv3/user-io.js')>(),
  handover: vi.fn(async () => ({ status: 'done' })),
}));

type Params = Record<string, unknown>;
const KEY = 'sk-proj-COPIED0123';

/** A page on https://app.test where e1 is a "Copiar" button and e2 a read-only key box. */
function page(level: string, copied = KEY) {
  const root = { tabId: 7 };
  const session: TabSession = {
    tabId: 7, root, target: () => root, children: new Map(),
    check: () => checkContext({}), left: () => 60_000,
    reqs: new Map(), netOn: false, loading: false,
  };
  const sendCommand = vi.fn(async (_target: unknown, method: string, params: Params = {}): Promise<unknown> => {
    switch (method) {
      case 'Page.getFrameTree': return { frameTree: { frame: { id: 'F0', securityOrigin: 'https://app.test' } } };
      case 'DOM.resolveNode': return { object: { objectId: `obj-${params.backendNodeId}` } };
      case 'DOM.getContentQuads': return { quads: [[5, 15, 15, 15, 15, 25, 5, 25]] };
      case 'Accessibility.getPartialAXTree': return { nodes: [{ nodeId: '1', role: { value: 'button' }, name: { value: 'Copiar' } }] };
      case 'Runtime.callFunctionOn': {
        const fn = String(params.functionDeclaration);
        const args = (params.arguments as { value: unknown }[] | undefined) ?? [];
        if (fn.includes('clipboard')) return { result: { value: copied } };
        if (fn.includes('setter')) return { result: { value: args[0]?.value } };
        if (fn.includes('this.readOnly')) return { result: { value: { kind: 'input', focused: true } } };
        if (fn.includes('selectedOptions')) return { result: { value: args[0]?.value ?? 'page text' } };
        if (fn.includes('TEXTAREA')) return { result: { value: 'own-value-from-input' } };
        if (fn.includes('input?.form')) return { result: { value: false } };
        return { result: { value: { x: 10, y: 20, top: true } } };
      }
      default: return {};
    }
  });
  vi.stubGlobal('chrome', {
    debugger: { sendCommand },
    storage: { local: { get: async () => ({ permissionLevel: level }) } },
    i18n: { getMessage: (key: string, values?: string[]) => key === 'permissionQuotes' ? '«»' : [key, ...(values ?? [])].join('|') },
  });
  const methods = () => sendCommand.mock.calls.map(([, method, params]) =>
    method === 'Runtime.callFunctionOn' && String((params as Params).functionDeclaration).includes('clipboard') ? 'capture' : method);
  return { session, methods };
}

const copyStep = { do: 'click', ref: 'e1', __daemon: { secret: 'OPENAI_API_KEY -> proyecto\\.env' } };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(handover).mockClear();
});

it('captures a copy-button click before clicking, with no evidence image, at no_ask', async () => {
  const { session, methods } = page('no_ask');
  const result = await runSteps(session, { snapshot: false, steps: [copyStep] });
  expect(result).toMatchObject({ ok: true, results: [{ step: 0, do: 'click', ok: true, text: KEY, delicate: true, approvedBy: 'level' }] });
  expect(JSON.stringify(result)).not.toContain('evidence');
  const calls = methods();
  expect(calls.indexOf('capture')).toBeGreaterThan(-1);
  expect(calls.indexOf('capture')).toBeLessThan(calls.indexOf('Input.dispatchMouseEvent'));
});

it('asks the user with the marker as the label at ask_sensitive, and refuses in read_only', async () => {
  const asked = page('ask_sensitive');
  await expect(runSteps(asked.session, { snapshot: false, steps: [copyStep] }))
    .resolves.toMatchObject({ ok: true, results: [{ text: KEY, approvedBy: 'user' }] });
  expect(vi.mocked(handover).mock.calls[0]![0]).toMatchObject({
    message: 'permissionRequest|permissionAction_click| «OPENAI_API_KEY -> proyecto\\.env»|app.test',
  });
  const readOnly = page('read_only');
  await expect(runSteps(readOnly.session, { snapshot: false, steps: [{ do: 'read', ref: 'e2', __daemon: { secret: 'K -> p\\.env' } }] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'ACTION_NOT_ALLOWED' }] });
  expect(readOnly.methods()).not.toContain('Runtime.callFunctionOn');
});

it('fails SECRET_NOT_COPIED when the page copies nothing', async () => {
  const { session } = page('no_ask', '');
  await expect(runSteps(session, { snapshot: false, steps: [copyStep] }))
    .resolves.toMatchObject({ ok: false, results: [{ error: 'SECRET_NOT_COPIED' }] });
});

it('reads the own value of a marked read step and names the site for fromEnv and fill origins', async () => {
  const { session } = page('ask_all');
  const result = await runSteps(session, { snapshot: false, steps: [
    { do: 'read', ref: 'e2', __daemon: { secret: 'K -> p\\.env' } },
    { do: 'fill', ref: 'e3', value: 'typed-secret', __daemon: { secret: 'STRIPE_KEY -> ', host: true } },
    { do: 'fill', ref: 'e4', value: 'new-password', __daemon: { password: true } },
    { do: 'read', ref: 'e2' },
  ] });
  expect(result).toMatchObject({ ok: true, results: [
    { text: 'own-value-from-input', delicate: true }, { filled: true, origin: 'https://app.test', delicate: true },
    { filled: true, origin: 'https://app.test' }, { text: 'page text' },
  ] });
  expect(vi.mocked(handover).mock.calls.map(([args]) => args.message)).toEqual([
    'permissionRequest|permissionAction_read| «K -> p\\.env»|app.test',
    'permissionRequest|permissionAction_fill| «STRIPE_KEY -> app.test»|app.test',
    'permissionRequest|permissionAction_fill| «Copiar»|app.test',
  ]);
});

it('shows what goes into a field before asking, but not a value that looks like a key', async () => {
  const { session } = page('ask_all');
  await runSteps(session, { snapshot: false, steps: [{ do: 'fill', ref: 'e3', value: 'Ana García' }, { do: 'fill', ref: 'e3', value: KEY }] });
  const [first, second] = vi.mocked(handover).mock.calls.map(([args]) => args.message);
  expect(first).toBe('permissionRequest|permissionAction_fill| «Copiar: Ana García»|app.test');
  expect(second).not.toContain(KEY);
});

it('takes clipboard writes and copy commands without touching the real clipboard, then restores both', async () => {
  const writeText = vi.fn(async (_text: string) => undefined);
  const execCommand = vi.fn((_command: string) => true);
  const input = { value: 'xx sk-selected yy', selectionStart: 3, selectionEnd: 14 };
  const doc = { execCommand, activeElement: null as unknown };
  const win = { document: doc, navigator: { clipboard: { writeText } }, getSelection: () => 'selected text' };
  const capture = runInNewContext(`(${CAPTURE_COPY})`, { setTimeout, clearTimeout }) as (this: unknown) => Promise<string>;
  const element = { ownerDocument: { defaultView: win } };

  const first = capture.call(element);
  await win.navigator.clipboard.writeText('sk-from-writeText');
  await expect(first).resolves.toBe('sk-from-writeText');
  expect(writeText).not.toHaveBeenCalled();
  expect(win.navigator.clipboard.writeText).toBe(writeText);
  expect(doc.execCommand).toBe(execCommand);

  const second = capture.call(element);
  expect(doc.execCommand('bold')).toBe(true);
  expect(execCommand).toHaveBeenCalledWith('bold');
  doc.activeElement = input;
  expect(doc.execCommand('copy')).toBe(true);
  await expect(second).resolves.toBe('sk-selected');
  expect(execCommand).toHaveBeenCalledTimes(1);

  const third = capture.call(element);
  doc.activeElement = null;
  doc.execCommand('Copy');
  await expect(third).resolves.toBe('selected text');

  vi.useFakeTimers();
  try {
    const quiet = runInNewContext(`(${CAPTURE_COPY})`, { setTimeout, clearTimeout }) as typeof capture;
    const nothing = quiet.call(element);
    await vi.advanceTimersByTimeAsync(3000);
    await expect(nothing).resolves.toBe('');
    expect(win.navigator.clipboard.writeText).toBe(writeText);
  } finally {
    vi.useRealTimers();
  }
});
