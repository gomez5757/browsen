import { enc, evaluate, fail, frameTree, fromEntries, isolatedWorld, pageCall, parseUrl, send, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { approveAction, readLevel, requireWrite } from './permissions.js';
import { isSecretName, REDACTED, redactSensitiveText } from './redact-sensitive.js';
import { getSwRules } from './sw-rules.js';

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

const LIMIT = 200, E_OM = 'SESSION_ORIGIN_MISMATCH';
const pickCookie = (c: Record<string, unknown>, keys: string[]) => fromEntries(keys.map(k => [k, c[k]]));

async function topPage(s: TabSession) {
  s.check();
  const { frame } = await frameTree(s.root), url = parseUrl(frame.url);
  if (!url || !/^https?:$/.test(url.protocol)) fail('SESSION_INVALID_ORIGIN');
  return { frame, url };
}

const matchesDomain = (host: string, domain: string) => {
  const b = domain.toLowerCase().replace(/^\./, '');
  return b && (host === b || host.endsWith('.' + b));
};

async function snapshot(s: TabSession, storageLimit: number | null) {
  const { root } = s, { frame, url } = await topPage(s), { origin } = url, ctx = await isolatedWorld(root, frame.id);
  const storage = await evaluate(root, pageCall(await pageScript(16), 16, origin, storageLimit), ctx) as Record<keyof WebStorage, { entries: StorageEntry[]; truncated: boolean }> | null;
  if (!storage) fail(E_OM);
  const { cookies } = await send<{ cookies: NetworkCookie[] }>(root, 'Network.getCookies', { urls: [url.href] });
  if ((await topPage(s)).url.origin !== origin) fail(E_OM);
  return { origin, cookies: cookies.filter(c => matchesDomain(url.hostname, c.domain)), ...storage };
}

const describeStorage = ({ entries, truncated }: { entries: StorageEntry[]; truncated: boolean }) => ({
  entries: entries.map(([key, value]) => ({
    key, size: enc.encode(value).length, value: isSecretName(key) ? REDACTED : redactSensitiveText(value).slice(0, 200),
  })),
  truncated,
});

export async function readSiteStorage(s: TabSession) {
  const { origin, cookies, localStorage, sessionStorage } = await snapshot(s, LIMIT);
  const keys = [...getSwRules().cookieKeys.slice(0, 6), 'expires', 'size'];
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
      ...(pickCookie(c, getSwRules().cookieKeys) as Cookie),
      ...(!c.session && c.expires !== undefined && c.expires >= 0 && { expires: c.expires }),
    })),
    localStorage: localStorage.entries, sessionStorage: sessionStorage.entries,
  };
}

export async function importSiteSession(s: TabSession, data: SiteSession) {
  const level = await readLevel();
  requireWrite(level);
  const { root } = s, { url: { origin, hostname, href } } = await topPage(s);
  if (data.origin !== origin) fail(E_OM);
  await approveAction(level, 'session_restore', { url: href, delicate: true, label: origin, force: true }, s);
  const cur = await topPage(s);
  if (cur.url.origin !== origin) fail(E_OM);
  const ctx = await isolatedWorld(root, cur.frame.id);
  const keys = [...getSwRules().cookieKeys, 'expires'];
  const cookies = data.cookies.filter(c => matchesDomain(hostname, c.domain)).map(c => {
    const out = pickCookie(c, keys);
    out.url = origin;
    if (c.domain.toLowerCase() === hostname) delete out.domain;
    return out;
  });
  const counts = await evaluate(root, pageCall(await pageScript(16), 16, origin, data.localStorage, data.sessionStorage), ctx) as { localStorage: number; sessionStorage: number } | null;
  if (!counts || (await topPage(s)).url.origin !== origin) fail(E_OM);
  if (cookies.length) await send(root, 'Network.setCookies', { cookies });
  return { cookies: cookies.length, ...counts };
}
