import { isWeb } from './protocol.js';
import type { ActionKind } from '@browsen/core-protocol';
import type { SiteChoice } from './handover-card.js';
import { captureTabScreenshot } from './page-screenshot.js';
import { handover } from './user-io.js';
import { jStr, E_CHG, ch, E_CANCEL, E_DENIED, entries, fail, frameTree, isInt, isNum, isStr, min, mp, nonEmpty, now, parseUrl, quiet, res, st, storageCache, urlOrigin, uuid, type TabSession } from './cdp-session.js';
import { normalizeName } from './page-tree.js';
import { ensurePermissionRules, getPermissionRules } from './permission-rules.js';
import { redactSensitiveText } from './redact-sensitive.js';

export { ensurePermissionRules };

const local = () => chrome.storage.local, PK = 'permission', sitePrefix = PK + 'Site:', permissionKey = PK + 'Level', DAY = 86_400_000;
const levels = ['no_ask', 'ask_sensitive', 'ask_all', 'read_only'] as const;
const [NO_ASK, ASK_SENS, ASK_ALL, READ_ONLY] = levels;
export type Level = typeof levels[number];
const isLevel = (v: unknown): v is Level => levels.includes(v as Level);
const levelStore = storageCache<Level>('local', permissionKey, raw => isLevel(raw) ? raw : ASK_SENS);
export const readLevel = (): Promise<Level> => levelStore.read();

let updates: Promise<unknown> = res();
let transition: ((level: Level) => Promise<void>) | undefined;
export function onModeChange(fn: typeof transition) { transition = fn; }
export function updatePermission(level: unknown, fromPopup: boolean): Promise<Level> {
  if (!isLevel(level)) fail('INVALID_PERMISSION_LEVEL');
  const res = updates.then(async () => {
    const previous = await readLevel();
    if (level === previous) return level;
    if (!fromPopup && levels.indexOf(level) < levels.indexOf(previous)) fail('PERMISSION_LOWERING_REQUIRES_POPUP');
    clearBatchApprovals();
    if (transition) await transition(level);
    else await local().set({ [permissionKey]: level });
    levelStore.set(local(), level);
    return level;
  });
  updates = quiet(res);
  return res;
}

export function requireWrite(level: Level): void {
  if (level === READ_ONLY) fail(E_DENIED);
}

const delicateCache = new WeakMap<object, Map<string, boolean>>();
const classifyCache = new WeakMap<object, Map<string, ForcedAction | undefined>>();

function memoRule<T>(wm: WeakMap<object, Map<string, T>>, rules: object, key: string, compute: () => T): T {
  let c = wm.get(rules);
  if (!c) wm.set(rules, c = mp());
  if (c.has(key)) return c.get(key)!;
  const res = compute();
  if (c.size >= 512) c.clear();
  c.set(key, res);
  return res;
}

export function isDelicate(role = '', name = '', submits = false): boolean {
  if (submits) return true;
  if (role !== 'button' && role !== 'link') return false;
  const rules = getPermissionRules();
  return memoRule(delicateCache, rules, name, () => {
    const t = normalizeName(name);
    return rules.delicate.test(t);
  });
}

type ForcedAction = Extract<ActionKind, 'oauth' | 'sensitive_change' | 'permanent_delete'>;
const OAUTH_URL_HINT = /oauth|authorize|consent/i;
const OAUTH_PATH_RE = /(?:^|[/_.-])(?:oauth2?|authorize|consent)(?=$|[/_.-])/i;

export function classifyAction(url: string, role = '', name = ''): ForcedAction | undefined {
  if (url.includes('?') && OAUTH_URL_HINT.test(url)) {
    const p = parseUrl(url);
    if (p && /^https?:$/.test(p.protocol) && OAUTH_PATH_RE.test(p.pathname) &&
        ['client_id', 'redirect_uri', 'response_type'].some(k => p.searchParams.has(k))) return 'oauth';
  }
  if (!/^(?:button|link|tool)$|^menuitem/.test(role)) return;
  const rules = getPermissionRules();
  return memoRule(classifyCache, rules, (role === 'tool' ? 't:' : 'b:') + name, () => {
    const label = normalizeName(role === 'tool' ? name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ') : name);
    return (role === 'tool' && rules.oauthTool.test(label)) ? 'oauth'
      : rules.permanentDelete.test(label) ? 'permanent_delete'
      : rules.sensitiveChange.test(label) ? 'sensitive_change' : undefined;
  });
}

const validGrant = (exp: unknown): exp is number | null => exp === null || (isNum(exp) && exp > now());
const siteHost = (url: string) => isWeb(url) ? parseUrl(url)?.host ?? '' : '';

export async function listSitePermissions(): Promise<{ host: string; expiresAt: number | null }[]> {
  return entries(await local().get(null))
    .flatMap(([k, exp]) => k.startsWith(sitePrefix) && validGrant(exp) ? [{ host: k.slice(15), expiresAt: exp }] : [])
    .sort((a, b) => a.host.localeCompare(b.host));
}

export async function removeSitePermission(host: unknown): Promise<true> {
  if (!nonEmpty(host) || (siteHost('https://' + host) !== host && siteHost('http://' + host) !== host)) fail('INVALID_SITE_HOST');
  await local().remove(sitePrefix + host);
  return true;
}

type ApprovedBy = 'user' | 'level' | 'schedule' | 'batch' | 'loopback' | 'site';
export function approvalSource(level: Level, url: string, delicate: boolean, scheduled: boolean | 'batch', force = false, siteExpiry?: number | null): ApprovedBy {
  requireWrite(level);
  if (force) return 'user';
  if (scheduled) return scheduled === 'batch' ? 'batch' : 'schedule';
  if (level !== NO_ASK && siteHost(url) && validGrant(siteExpiry)) return 'site';
  if (level === ASK_SENS && /^(?:127\.0\.0\.1|\[::1\]|(?:.*\.)?localhost)$/.test(parseUrl(url)?.hostname ?? '')) return 'loopback';
  return level === ASK_ALL || (delicate && level === ASK_SENS) ? 'user' : 'level';
}

const tr = (key: string, values?: string[]) => chrome.i18n.getMessage(PK + key, values);

export async function askApproval(args: {
  message: string; timeoutMs: number; signal?: AbortSignal | undefined; tabId?: number; point?: { backendNodeId: number }; siteOptions?: boolean;
}): Promise<SiteChoice | undefined> {
  const { status } = await handover({ reason: 'confirmation', ...args, approval: true, timeoutMs: min(args.timeoutMs, 100_000) });
  if (args.signal?.aborted) fail(E_CANCEL);
  if (status === 'site24h' || status === 'siteAlways') return status;
  if (status !== 'done') fail(status === 'cancelled' ? 'APPROVAL_DENIED' : 'APPROVAL_TIMEOUT');
}

export async function approveAction(
  level: Level, action: string, { url, delicate, label, point, force, kind }: {
    url: string; delicate?: boolean; label?: string | undefined; point?: { backendNodeId: number } | undefined; force?: boolean; kind?: ForcedAction | undefined;
  }, tab?: TabSession, scheduled: boolean | 'batch' = false, validate?: () => Promise<void>,
): Promise<ApprovedBy> {
  requireWrite(level);
  const host = siteHost(url), key = sitePrefix + host, siteOk = action !== 'webmcp' && !!host && !scheduled && !force && !kind;
  const saved = siteOk && level !== NO_ASK ? (await ch()?.storage?.local.get(key))?.[key] : undefined;
  const by = approvalSource(level, url, !!delicate, scheduled, force || !!kind, validGrant(saved) ? saved : undefined);
  if (by === 'site') { requireWrite(await readLevel()); tab?.check(); }
  if (by === 'user') {
    const verb = tr('Action_' + (kind ?? action)), short = label && label.length > 60 && action !== 'uploads' ? label.slice(0, 59) + '…' : label;
    const quoted = short ? kind ? ` («${short}»)` : ` «${short}»` : '';
    const message = tr('Request', [verb, quoted, host]);
    const nav = tab?.navs;
    const documentKey = async () => {
      if (!tab) return;
      const { id, loaderId, url, securityOrigin } = (await frameTree(tab.root)).frame;
      return jStr([id, loaderId, url, securityOrigin]);
    };
    const before = await documentKey();
    const choice = await askApproval({ message, timeoutMs: (tab?.left() ?? 100_000) - 200, siteOptions: siteOk,
      signal: tab?.signal, ...(tab && { tabId: tab.tabId }), ...(point && { point }) });
    tab?.check();
    requireWrite(await readLevel());
    await validate?.();
    if (before !== await documentKey() || nav !== tab?.navs) fail(E_CHG);
    if (choice && siteOk) await local().set({ [key]: choice === 'site24h' ? now() + DAY : null });
    else if (action === 'goto' && !kind) approvedHosts.add(host);
  }
  return by;
}

const approvedHosts = st<string>();
export const carriesData = (url: URL) => url.search.length > 1 || url.hash.length > 1 || url.pathname.split('/').some(p => p.length >= 32)
  || url.hostname.length >= 64 || url.hostname.split('.').some(p => p.length >= 32);

export async function approveNavigation(level: Level, url: string, fromUrl: string | undefined, tab?: TabSession, scheduled: boolean | 'batch' = false) {
  await ensurePermissionRules();
  const target = new URL(url), from = fromUrl ? parseUrl(fromUrl)?.host ?? '' : '', label = target.pathname + target.search + target.hash;
  // A request without a page of its own (fetch) comes from its own address: what that address does is all there is to ask about.
  const delicate = fromUrl === url ? getPermissionRules().actionUrl.test(label.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase())
    : target.host !== from && !approvedHosts.has(target.host) && carriesData(target);
  const kind = classifyAction(url);
  return approveAction(level, 'goto', { url, delicate, label: label.replace(/^\/$/, ''), kind, force: !!kind }, tab, scheduled);
}

export const scheduleApprovalMessage = (recipeId: string, summary = ''): string =>
  `${tr('Schedule', [recipeId])}${summary ? ` · ${summary.slice(0, 200)}` : ''}`;

type BatchGrant = { o: string; p: string; r?: number; e: number };
const batchGrants = mp<string, BatchGrant>();
let batchEpoch = 0;
export function clearBatchApprovals(): void { batchEpoch++; batchGrants.clear(); }
export const batchApprovalEpoch = () => batchEpoch;
const matchGrant = (g: BatchGrant, level: Level, origin: string | undefined, planId: unknown, row: unknown) =>
  g.o === origin && g.p === planId && (level === ASK_ALL ? g.r !== undefined && g.r === row : g.r === undefined);
const needBatch = (): never => fail('BATCH_APPROVAL_REQUIRED');

export function batchApproval(level: Level, url: string, daemon: Record<string, unknown>): 'batch' {
  requireWrite(level);
  if (level === NO_ASK) return 'batch';
  const token = isStr(daemon.batchToken) ? daemon.batchToken : '', grant = batchGrants.get(token);
  if (grant && grant.e <= now()) batchGrants.delete(token);
  if (!grant || grant.e <= now() || !matchGrant(grant, level, urlOrigin(url), daemon.planId, daemon.row)) needBatch();
  batchGrants.delete(token);
  batchGrants.set(token, grant!);
  return 'batch';
}

export async function approveBatch(args: Record<string, unknown>, context: { deadline?: number; signal?: AbortSignal }): Promise<{ token?: string }> {
  const { origin, planId, row, summary } = args, bad = (): never => fail('INVALID_BATCH');
  if (!isStr(origin) || !isWeb(origin) || urlOrigin(origin) !== origin ||
      !nonEmpty(planId) || planId.length > 200 || !nonEmpty(summary) || summary.length > 4000 ||
      (row !== undefined && (!isInt(row) || row < 1))) return bad();
  const level = await readLevel();
  requireWrite(level);
  if (level === NO_ASK) return {};
  if (level === ASK_ALL && row === undefined) bad();
  for (const [token, g] of batchGrants) {
    if (g.e <= now()) batchGrants.delete(token);
    else if (matchGrant(g, level, origin, planId, row)) return { token };
  }
  const epoch = batchEpoch, host = new URL(origin).host, label = `${level === ASK_ALL ? `#${row} · ` : ''}${redactSensitiveText(summary)}`;
  await askApproval({ message: tr('Batch', [host, label]),
    timeoutMs: (context.deadline ?? Infinity) - now() - 200, signal: context.signal });
  const cur = await readLevel();
  requireWrite(cur);
  if (epoch !== batchEpoch || (cur === ASK_ALL && level !== ASK_ALL)) needBatch();
  for (const [t, g] of batchGrants) if (g.p === planId && g.o === origin) batchGrants.delete(t);
  const token = uuid();
  if (batchGrants.size >= 64) batchGrants.delete(batchGrants.keys().next().value!);
  batchGrants.set(token, { o: origin, p: planId, ...(level === ASK_ALL && { r: row as number }), e: now() + DAY });
  return { token };
}

export async function approvalImage(tab: TabSession) {
  try {
    const { mimeType, data } = await captureTabScreenshot(tab, { format: 'webp', maskSensitive: true, maxWidth: 800, quality: 50, trim: false });
    if (mimeType === 'image/webp' && data.length <= 160_000) return { mimeType, data };
  } catch { /* Evidence is best effort. */ }
}
