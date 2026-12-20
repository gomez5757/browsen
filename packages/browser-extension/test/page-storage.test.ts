import { runInNewContext } from 'node:vm';
import { afterEach, expect, it, vi } from 'vitest';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { exportSiteSession, importSiteSession, readSiteStorage, type SiteSession } from '../src/mv3/page-storage.js';
import { approveAction } from '../src/mv3/permissions.js';

vi.mock('../src/mv3/permissions.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/mv3/permissions.js')>(),
  approveAction: vi.fn(),
}));

const origin = 'https://shop.example.test';
const session: TabSession = {
  tabId: 7, root: { tabId: 7 }, children: new Map(), target: () => ({ tabId: 7 }),
  check: () => {}, remaining: () => Infinity, inflight: new Map(), networkTracked: false, loading: false,
};
const cookie = {
  name: 'sid', value: 'sample-cookie-fixture', domain: 'shop.example.test', path: '/orders',
  expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const, size: 23, session: true,
};

function setup(level = 'no_ask', cookies = [cookie]) {
  const local = new Map([
    ['accessToken', 'sample-secret-fixture'], ['contact', 'Email help@example.test'],
    ['long', 'a'.repeat(250)],
  ]);
  const scoped = new Map([['theme', 'dark']]);
  const storage = (entries: Map<string, string>) => ({
    get length() { return entries.size; },
    key: (index: number) => [...entries.keys()][index] ?? null,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
  });
  const page = { url: origin + '/orders' };
  const send = vi.fn((_target: unknown, method: string, params: Record<string, unknown> = {}) => {
    switch (method) {
      case 'Page.getFrameTree': return { frameTree: { frame: { id: 'top', url: page.url } } };
      case 'Page.createIsolatedWorld': return { executionContextId: 5 };
      case 'Runtime.evaluate':
        expect(params.contextId).toBe(5);
        return { result: { value: runInNewContext(String(params.expression), {
          location: new URL(page.url), localStorage: storage(local), sessionStorage: storage(scoped),
        }) } };
      case 'Network.getCookies': return { cookies };
      case 'Network.setCookies': return {};
      default: throw new Error('Unexpected command ' + method);
    }
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand: send }, storage: { local: { get: async () => ({ permissionLevel: level }) } } });
  return { send, local, scoped, page };
}

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it('reads in read_only with metadata, redaction and a limit per list', async () => {
  const { send, local } = setup('read_only', Array.from({ length: 201 }, () => cookie));
  for (let i = 0; i < 198; i++) local.set('key-' + i, 'é');
  const result = await readSiteStorage(session);
  expect(result.origin).toBe(origin);
  expect(send).toHaveBeenCalledWith(session.root, 'Network.getCookies', { urls: [origin + '/orders'] });
  expect(result.cookies.truncated).toBe(true);
  expect(result.cookies.entries).toHaveLength(200);
  expect(result.cookies.entries[0]).toEqual({
    name: 'sid', domain: cookie.domain, path: '/orders', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax', size: 23,
  });
  expect(JSON.stringify(result)).not.toContain(cookie.value);
  expect(result.localStorage.truncated).toBe(true);
  expect(result.localStorage.entries).toHaveLength(200);
  expect(result.localStorage.entries.slice(0, 4)).toEqual([
    { key: 'accessToken', size: 21, value: '[REDACTED]' },
    { key: 'contact', size: 23, value: 'Email [REDACTED]' },
    { key: 'long', size: 250, value: 'a'.repeat(200) },
    { key: 'key-0', size: 2, value: 'é' },
  ]);
  expect(result.sessionStorage).toEqual({ entries: [{ key: 'theme', size: 4, value: 'dark' }], truncated: false });
});

it('exports raw values and restores only matching domains after forced approval', async () => {
  const { send, local, scoped, page } = setup();
  const saved = await exportSiteSession(session);
  expect(saved.cookies[0]).toMatchObject({ name: 'sid', value: cookie.value });
  expect(saved.cookies[0]).not.toHaveProperty('expires');
  expect(saved.localStorage).toContainEqual(['accessToken', 'sample-secret-fixture']);
  local.clear();
  scoped.clear();
  for (const domain of ['.example.test', 'evil-example.test', 'shop.example.test.other.test', 'sub.shop.example.test']) {
    saved.cookies.push({ ...cookie, domain });
  }
  await expect(importSiteSession(session, saved)).resolves.toEqual({ cookies: 2, localStorage: 3, sessionStorage: 1 });
  expect(approveAction).toHaveBeenCalledWith('no_ask', 'session_restore', {
    url: page.url, delicate: true, label: origin, force: true,
  }, session);
  const sent = send.mock.calls.find(([, method]) => method === 'Network.setCookies')?.[2];
  expect(sent?.cookies).toMatchObject([{ url: origin, name: 'sid' }, { url: origin, domain: '.example.test' }]);
  expect((sent?.cookies as object[])[0]).not.toHaveProperty('domain');
  expect([...local]).toEqual(saved.localStorage);
  expect([...scoped]).toEqual(saved.sessionStorage);
});

const emptySession: SiteSession = { origin, cookies: [], localStorage: [], sessionStorage: [] };

it('rejects export and restore in read_only before accessing the tab', async () => {
  const { send } = setup('read_only');
  await expect(exportSiteSession(session)).rejects.toThrow('ACTION_NOT_ALLOWED');
  await expect(importSiteSession(session, emptySession)).rejects.toThrow('ACTION_NOT_ALLOWED');
  expect(send).not.toHaveBeenCalled();
  expect(approveAction).not.toHaveBeenCalled();
});

it('rejects a different origin before asking for approval', async () => {
  setup();
  await expect(importSiteSession(session, { ...emptySession, origin: 'https://other.test' }))
    .rejects.toThrow('SESSION_ORIGIN_MISMATCH');
  expect(approveAction).not.toHaveBeenCalled();
});

it('rejects a navigation during approval before writing any data', async () => {
  const { send, page } = setup();
  vi.mocked(approveAction).mockImplementation(async () => {
    page.url = 'https://other.test/';
    return 'user';
  });
  await expect(importSiteSession(session, { ...emptySession, cookies: [cookie] }))
    .rejects.toThrow('SESSION_ORIGIN_MISMATCH');
  expect(send.mock.calls.map(([, method]) => method)).toEqual(['Page.getFrameTree', 'Page.getFrameTree']);
});
