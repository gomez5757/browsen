import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from '@browsen/core-protocol';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

const extension = new URL('../', import.meta.url);
let fixture: string;
let script: string;
let manifest: Record<string, unknown>;

beforeAll(() => {
  fixture = mkdtempSync(join(tmpdir(), 'browsen-firefox-popup-'));
  const root = join(fixture, 'packages', 'browser-extension');
  mkdirSync(root, { recursive: true });
  for (const path of ['scripts/build-firefox.mjs', 'manifest.firefox.json', 'icons', '_locales']) {
    cpSync(new URL(path, extension), join(root, path), { recursive: true });
  }
  for (const notice of ['LICENSE', 'NOTICE-UPSTREAM-MIT.txt']) {
    cpSync(new URL(`../../${notice}`, extension), join(fixture, notice));
  }
  symlinkSync(fileURLToPath(new URL('../../node_modules', extension)), join(fixture, 'node_modules'), 'junction');
  execFileSync(process.execPath, [join(root, 'scripts', 'build-firefox.mjs')], { cwd: root });
  script = readFileSync(join(root, 'dist', 'firefox', 'popup.js'), 'utf8');
  manifest = JSON.parse(readFileSync(join(root, 'dist', 'firefox', 'manifest.json'), 'utf8'));
});

afterAll(() => {
  if (fixture) rmSync(fixture, { recursive: true, force: true });
});

afterEach(() => vi.useRealTimers());

const url = 'https://example.test/';
const tab = { id: 1, url, incognito: false, groupId: 8 };
const consent = { data_collection: ['websiteContent', 'technicalAndInteraction'] };
const capabilities = { features: [], security: [] };
const handshake = { ok: true, version: PROTOCOL_VERSION, capabilities };

function openPopup() {
  let click: () => Promise<void>;
  let disconnect: () => void;
  let receive: (message: unknown) => Promise<void>;
  const button = {
    disabled: false,
    addEventListener: (_event: string, handler: typeof click) => { click = handler; },
  };
  const output = { textContent: '' };
  const port = {
    postMessage: vi.fn(),
    disconnect: vi.fn(),
    onDisconnect: { addListener: (handler: typeof disconnect) => { disconnect = handler; } },
    onMessage: { addListener: (handler: typeof receive) => { receive = handler; } },
  };
  const browser = {
    permissions: { request: vi.fn(async () => true), contains: vi.fn(async () => true) },
    tabs: { query: vi.fn(async () => [tab]) },
    storage: { session: { get: vi.fn(async () => ({ agentSpaces: { tabs: [1, 2], groups: [8] } })) } },
    scripting: {
      executeScript: vi.fn(async ({ func, args }: { func: (url: string) => unknown; args: [string] }) =>
        [{ result: func(...args) }]),
    },
    runtime: { connectNative: vi.fn(() => port) },
  };
  runInNewContext(script, {
    browser, clearTimeout, setTimeout, location: { href: url },
    document: {
      documentElement: {},
      visibilityState: 'visible',
      querySelector: (tag: string) => ({ button, output, p: { textContent: '' } })[tag as 'button' | 'output' | 'p'],
      querySelectorAll: (selector: string) => ({ length: selector === 'main' ? 1 : 2 }),
    },
  });
  return {
    browser, button, output, port,
    click: () => click(),
    disconnect: () => disconnect(),
    receive: (message: unknown) => receive(message),
  };
}

async function negotiate(popup: ReturnType<typeof openPopup>): Promise<{ complete: Promise<void> }> {
  const complete = popup.click();
  await vi.waitFor(() => expect(popup.port.postMessage).toHaveBeenCalledWith({
    minVersion: MIN_PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities,
  }));
  return { complete };
}

it('disallows private browsing in the generated Firefox manifest', () => {
  expect(manifest.incognito).toBe('not_allowed');
});

it('stops before capturing if the user denies permission', async () => {
  const popup = openPopup();
  popup.browser.permissions.request.mockResolvedValueOnce(false);
  await popup.click();
  expect(popup.browser.permissions.request).toHaveBeenCalledWith(consent);
  expect(popup.browser.scripting.executeScript).not.toHaveBeenCalled();
  expect(popup.browser.runtime.connectNative).not.toHaveBeenCalled();
  expect(popup.output.textContent).toContain('allow access');
  expect(popup.button.disabled).toBe(false);
});

it('rejects a private tab before capturing', async () => {
  const popup = openPopup();
  popup.browser.tabs.query.mockResolvedValueOnce([{ ...tab, incognito: true }]);
  await popup.click();
  expect(popup.browser.scripting.executeScript).not.toHaveBeenCalled();
  expect(popup.browser.runtime.connectNative).not.toHaveBeenCalled();
  expect(popup.output.textContent).toContain('regular web tab');
});

it('denies a personal tab even if it is in an owned group', async () => {
  const popup = openPopup();
  popup.browser.tabs.query.mockResolvedValueOnce([{ ...tab, id: 99 }]);
  await popup.click();
  expect(popup.browser.scripting.executeScript).not.toHaveBeenCalled();
  expect(popup.browser.runtime.connectNative).not.toHaveBeenCalled();
});

it('does not send if the tab leaves its agent group during negotiation', async () => {
  const popup = openPopup();
  const { complete } = await negotiate(popup);
  popup.browser.tabs.query.mockResolvedValueOnce([{ ...tab, groupId: 42 }]);
  await popup.receive(handshake);
  await complete;
  expect(popup.port.postMessage).toHaveBeenCalledOnce();
  expect(popup.port.disconnect).toHaveBeenCalledOnce();
});

it('drops the capture if the selected tab changed during capture', async () => {
  const popup = openPopup();
  popup.browser.tabs.query.mockResolvedValueOnce([tab]).mockResolvedValueOnce([{ ...tab, id: 2 }]);
  await popup.click();
  expect(popup.browser.scripting.executeScript).toHaveBeenCalledOnce();
  expect(popup.browser.runtime.connectNative).not.toHaveBeenCalled();
  expect(popup.output.textContent).toContain('keep it open');
});

it('closes the native port without sending when permission is revoked during negotiation', async () => {
  const popup = openPopup();
  const { complete } = await negotiate(popup);
  popup.browser.permissions.contains.mockResolvedValueOnce(false);
  await popup.receive(handshake);
  await complete;
  expect(popup.browser.permissions.contains.mock.calls).toEqual([[consent], [consent]]);
  expect(popup.port.postMessage).toHaveBeenCalledOnce();
  expect(popup.port.disconnect).toHaveBeenCalledOnce();
  expect(popup.output.textContent).toContain('allow access');
});

it('reports a disconnection without claiming delivery', async () => {
  const popup = openPopup();
  const { complete } = await negotiate(popup);
  await popup.receive(handshake);
  popup.disconnect();
  await complete;
  expect(popup.port.disconnect).toHaveBeenCalledOnce();
  expect(popup.output.textContent).toContain('installed and running');
});

it('times out while rechecking consent and does not send after the port closes', async () => {
  vi.useFakeTimers();
  const popup = openPopup();
  const { complete } = await negotiate(popup);
  let settle!: (allowed: boolean) => void;
  popup.browser.permissions.contains.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
  const verification = popup.receive(handshake);
  await vi.advanceTimersByTimeAsync(5000);
  await complete;
  settle(true);
  await verification;
  expect(popup.port.postMessage).toHaveBeenCalledOnce();
  expect(popup.port.disconnect).toHaveBeenCalledOnce();
  expect(popup.output.textContent).toContain('installed and running');
  expect(popup.button.disabled).toBe(false);
});

it('sends the generated capture after rechecking consent and waits for receipt', async () => {
  const popup = openPopup();
  const { complete } = await negotiate(popup);
  await popup.receive(handshake);
  expect(popup.browser.permissions.contains.mock.invocationCallOrder[1]!)
    .toBeLessThan(popup.port.postMessage.mock.invocationCallOrder[1]!);
  expect(popup.port.postMessage).toHaveBeenLastCalledWith({
    type: 'extension:firefox-structure',
    snapshot: { role: 'document', children: [
      { role: 'main', text: '1' }, { role: 'heading', text: '2' }, { role: 'table', text: '2' }, { role: 'list', text: '2' },
    ] },
  });
  expect(popup.output.textContent).toBe('');
  expect(popup.button.disabled).toBe(true);
  await popup.receive({ type: 'host:firefox-structure-received' });
  await complete;
  expect(popup.output.textContent).toContain('received the summary');
  expect(popup.port.disconnect).toHaveBeenCalledOnce();
  expect(popup.button.disabled).toBe(false);
});
