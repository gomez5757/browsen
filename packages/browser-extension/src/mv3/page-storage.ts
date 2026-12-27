import { enc, evaluate, fail, frameTree, fromEntries, isolatedWorld, pageCall, parseUrl, send, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { approveAction, readLevel, requireWrite } from './permissions.js';
import { isSecretName, REDACTED, redactSensitiveText } from './redact-sensitive.js';

type StorageEntry = [key: string, value: string];
type WebStorage = { localStorage: StorageEntry[]; sessionStorage: StorageEntry[] };
type Cookie = {
  name: string; value: string; domain: string; path: string; expires?: number; httpOnly: boolean; secure: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None' | undefined; priority?: 'Low' | 'Medium' | 'High' | undefined;
  sameParty?: boolean | undefined; sourceScheme?: 'Unset' | 'NonSecure' | 'Secure' | undefined;
  sourcePort?: number | undefined; partitionKey?: { topLevelSite: string; hasCrossSiteAncestor: boolean } | undefined;
};
type NetworkCookie = Cookie & { size: number; session: boolean; partitionKeyOpaque?: boolean };
export type SiteSession = WebStorage & { origin: string; cookies: Cookie[] };

const LIMIT = 200, E_OM = 'SESSION_ORIGIN_MISMATCH', BASE_COOKIE = 'name,domain,path,httpOnly,secure,sameSite'.split(',');
const COOKIE_KEYS = [...BASE_COOKIE, ...'value,priority,sameParty,sourceScheme,sourcePort,partitionKey'.split(',')];
const pickCookie = (c: Record<string, unknown>, keys: string[]) => fromEntries(keys.map(k => [k, c[k]]));

async function topPage(s: TabSession) {
  s.check();
  const { frame } = await frameTree(s.root), url = parseUrl(frame.url);
  if (!url || (url.protocol !== 'https:' && url.protocol !== 'http:')) fail('SESSION_INVALID_ORIGIN');
  return { frame, url };
}

const matchesDomain = (host: string, domain: string) => {
  const b = domain.toLowerCase().replace(/^\./, '');
  return b !== '' && (host === b || host.endsWith('.' + b));
};

async function snapshot(s: TabSession, storageLimit: number | null) {
  const { frame, url } = await topPage(s), ctx = await isolatedWorld(s.root, frame.id);
  const storage = await evaluate(s.root, pageCall(await pageScript(16), 16, url.origin, storageLimit), ctx) as Record<keyof WebStorage, { entries: StorageEntry[]; truncated: boolean }> | null;
  if (!storage) fail(E_OM);
  const { cookies } = await send<{ cookies: NetworkCookie[] }>(s.root, 'Network.getCookies', { urls: [url.href] });
  if ((await topPage(s)).url.origin !== url.origin) fail(E_OM);
  return { origin: url.origin, cookies: cookies.filter(c => matchesDomain(url.hostname, c.domain)), ...storage };
}

const describeStorage = ({ entries, truncated }: { entries: StorageEntry[]; truncated: boolean }) => ({
  entries: entries.map(([key, value]) => ({
    key, size: enc.encode(value).length, value: isSecretName(key) ? REDACTED : redactSensitiveText(value).slice(0, 200),
  })),
  truncated,
});

export async function readSiteStorage(s: TabSession) {
  const { origin, cookies, localStorage, sessionStorage } = await snapshot(s, LIMIT);
  const keys = [...BASE_COOKIE, 'expires', 'size'];
  return {
    origin,
    cookies: { entries: cookies.slice(0, LIMIT).map(c => pickCookie(c, keys)), truncated: cookies.length > LIMIT },
    localStorage: describeStorage(localStorage), sessionStorage: describeStorage(sessionStorage),
  };
}

export async function exportSiteSession(s: TabSession): Promise<SiteSession> {
  requireWrite(await readLevel());
  const { origin, cookies, localStorage, sessionStorage } = await snapshot(s, null);
  return {
    origin,
    cookies: cookies.filter(c => !c.partitionKeyOpaque).map(c => ({
      ...(pickCookie(c, COOKIE_KEYS) as Cookie),
      ...(!c.session && c.expires !== undefined && c.expires >= 0 && { expires: c.expires }),
    })),
    localStorage: localStorage.entries, sessionStorage: sessionStorage.entries,
  };
}

export async function importSiteSession(s: TabSession, data: SiteSession) {
  const level = await readLevel();
  requireWrite(level);
  const { url } = await topPage(s);
  if (data.origin !== url.origin) fail(E_OM);
  await approveAction(level, 'session_restore', { url: url.href, delicate: true, label: url.origin, force: true }, s);
  const cur = await topPage(s);
  if (cur.url.origin !== url.origin) fail(E_OM);
  const ctx = await isolatedWorld(s.root, cur.frame.id);
  const keys = [...COOKIE_KEYS, 'expires'];
  const cookies = data.cookies.filter(c => matchesDomain(url.hostname, c.domain)).map(c => {
    const out: Record<string, unknown> = { ...pickCookie(c, keys), url: url.origin };
    if (c.domain.toLowerCase() === url.hostname) delete out.domain;
    return out;
  });
  const counts = await evaluate(s.root, pageCall(await pageScript(16), 16, url.origin, data.localStorage, data.sessionStorage), ctx) as { localStorage: number; sessionStorage: number } | null;
  if (!counts || (await topPage(s)).url.origin !== url.origin) fail(E_OM);
  if (cookies.length) await send(s.root, 'Network.setCookies', { cookies });
  return { cookies: cookies.length, ...counts };
}
