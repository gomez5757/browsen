import { E_CLOSED, E_VIS, ICON_128, INP_DRAG, PG_DL, all, assign, callPage, clampNumber, DOM_QUAD, DOM_SCR, E_CANCEL, evaluate, fail, isStr, keys, max, mp, nop, now, offDebugger, onAbort, onDebugger, pageCall, parseUrl, pr, quiet, race, send, sendNode, sendQ, setHandedOver, st, stopTimer, timer, toggleListeners, urlOrigin, type TabSession } from './cdp-session.js';
import { showHandoverCard, type CardHandle, type SiteChoice } from './handover-card.js';
import { pageScript } from './page-scripts.js';
import { lookupRef, stale } from './page-tree.js';
import { INVISIBLE_TEXT } from './redact-sensitive.js';
import { redactUrl } from './urls.js';
import { datedFileStem, safeFilePart } from './protocol.js';

export const HANDOVER_REASONS = ['sign_in', 'confirmation', 'browser_prompt', 'manual_step'] as const;
type HandoverReason = typeof HANDOVER_REASONS[number];
const H_PFX = 'handover', P_PFX = 'permission';
const handoverKeys: Record<HandoverReason, string> = { sign_in: 'SignIn', confirmation: 'Confirmation', browser_prompt: 'BrowserPrompt', manual_step: 'ManualStep' };

// Chrome falls back to English by itself when a language lacks a text.
const tr = (key: string, pfx = H_PFX) => chrome.i18n.getMessage(pfx + key);
const S_CANC = 'cancelled', S_TO = 'timeout', S_DONE = 'done', S_WAIT = 'waiting', E_HUNK = 'HANDOVER_UNKNOWN';
let pendingHandovers = 0;
const badgeState = { handover: false, working: false };

export async function showBadge(change: Partial<typeof badgeState>): Promise<void> {
  assign(badgeState, change);
  const text = badgeState.handover ? '!' : badgeState.working ? '●' : '';
  if (text) await chrome.action.setBadgeBackgroundColor({ color: text === '!' ? '#d93025' : '#16a34a' });
  await chrome.action.setBadgeText({ text });
}

export async function clearStaleHandovers(): Promise<void> {
  // An open card keeps its tab attached, and a stop waits for every tab to be let go.
  for (const h of handovers.values()) h.r(S_CANC);
  const open = await chrome.notifications.getAll?.() ?? {};
  await all(keys(open).filter(id => id.startsWith('browsen-handover-')).map(id => chrome.notifications.clear(id)));
}

type HandoverStatus = 'done' | 'cancelled' | 'timeout' | 'ended' | SiteChoice;
interface ActiveHandover {
  t?: number; l?: string; a?: boolean; p?: { text: string; origin: string; tabId?: number | undefined; tab?: number | undefined; allow24h?: boolean }; u?: boolean;
  s: Promise<HandoverStatus>; r: (status: HandoverStatus) => void;
}
export type HandoverResult = { status: HandoverStatus | 'waiting'; tabId?: number; handoverId?: string; link?: string; auto?: true };

const AUTH_HOST = /^(?:auth|login|signin|sso|accounts?|id|idp)\./i;
const AUTH_PATH = /(?:^|[/_.=-])(?:log-?in|sign-?in|logon|auth|oauth2?|sso|saml|2fa|mfa|otp|totp|verify|verification|challenge|password|captcha)(?:$|[/_.?=&-])/i;
const isAuthUrl = (raw: string) => { const u = parseUrl(raw); return !!u && (AUTH_HOST.test(u.hostname) || AUTH_PATH.test(u.pathname + u.search)); };

export const HANDOVER_TTL_MS = 15 * 60_000;
const LINK_MARK = '#browsen-handover=';
const handovers = mp<string, ActiveHandover>(), finished = mp<string, { s: HandoverStatus; t?: number; u?: boolean; at: number }>();
export const popupRefresh = () => void quiet(chrome.runtime?.sendMessage?.({ type: 'browsen:refresh' }));

export const pendingApprovals = () => [...handovers].flatMap(([id, h]) => h.p ? [{ id, ...h.p }] : []);

export function answerApproval(id: unknown, answer: unknown, scope?: unknown): boolean {
  const active = isStr(id) ? handovers.get(id) : undefined;
  if (!active || (answer !== S_DONE && answer !== S_CANC)) return false;
  const allow24h = !!active.p?.allow24h;
  delete active.p;
  active.r(answer === S_DONE && scope === '24h' && allow24h ? 'site24h' : answer);
  return true;
}

const letters = (len: number) => Array.from(crypto.getRandomValues(new Uint8Array(len)), b => String.fromCharCode(97 + (b % 26))).join('');
const mkRes = (status: HandoverResult['status'], t?: number, extra?: Partial<HandoverResult>): HandoverResult =>
  ({ status, ...(t !== undefined && { tabId: t }), ...extra });

export async function handover(args: {
  tabId?: number; reason?: HandoverReason; message?: string; timeoutMs?: number; handoverId?: string;
  point?: { backendNodeId: number }; signal?: AbortSignal | undefined; approval?: boolean; siteOptions?: boolean; end?: boolean;
}): Promise<HandoverResult> {
  const started = now(), timeoutMs = clampNumber(args.timeoutMs ?? 110_000, 0, 110_000);
  let id = args.handoverId, active = id === undefined ? undefined : handovers.get(id);
  if (id !== undefined && !active) {
    for (const [k, e] of finished) if (now() - e.at > HANDOVER_TTL_MS) finished.delete(k);
    const ans = finished.get(id);
    if (!ans) fail(E_HUNK);
    finished.delete(id);
    return mkRes(ans.s, ans.t, ans.u ? { auto: true } : undefined);
  }
  if (args.end) {
    if (!active || active.a) fail(E_HUNK);
    active.r('ended');
  }
  if (!active) {
    if (!args.reason) fail('INVALID_REASON');
    id = letters(16);
    active = await openHandover(id, { ...args, reason: args.reason });
  }
  let t: ReturnType<typeof setTimeout> | undefined, off: () => void = nop;
  const status = await race([
    active.s,
    pr<'waiting' | 'timeout'>(res => {
      t = timer(() => res(args.approval ? S_TO : S_WAIT),
        args.approval ? max(0, timeoutMs - (now() - started)) : timeoutMs);
    }),
    pr<'cancelled'>(res => { off = onAbort(args.signal, () => res(S_CANC)); }),
  ]).finally(() => { stopTimer(t); off(); });
  if (status !== S_WAIT) { active.r(status); await active.s; finished.delete(id!); }
  return status === S_WAIT
    ? mkRes(status, active.t, { handoverId: id!, ...(active.l && { link: active.l }) })
    : mkRes(status, active.t, status === S_DONE && active.u ? { auto: true } : undefined);
}

async function openHandover(id: string, args: {
  tabId?: number; reason: HandoverReason; message?: string; point?: { backendNodeId: number }; approval?: boolean; siteOptions?: boolean;
}): Promise<ActiveHandover> {
  const { tabId, reason, message, point, approval } = args, { notifications, tabs, webNavigation: wn } = chrome;
  if (await notifications.getPermissionLevel?.() === 'denied') fail('NOTIFICATIONS_BLOCKED');
  const hasTab = tabId !== undefined;
  if (hasTab && [...handovers.values()].some(o => o.t === tabId)) fail('HANDOVER_ACTIVE');
  const nid = 'browsen-handover-' + id, token = letters(24);
  let resolve!: (s: HandoverStatus) => void;
  const promise = pr<HandoverStatus>(r => { resolve = r; });
  let origin = '', link: string | undefined, startPath = '', tab: chrome.tabs.Tab | undefined;
  if (hasTab) {
    tab = await tabs.get(tabId).catch(() => fail(E_CLOSED));
    const u = parseUrl(tab.url ?? '') ?? fail(E_CLOSED);
    origin = u.origin; startPath = u.pathname + u.search;
    if (!approval && /^https?:$/.test(u.protocol)) link = `${origin}${u.pathname}${LINK_MARK}${token}`;
  }
  // Found by the tester on 2026-12-24: the notification stayed over the card, and closing it there refused the permission.
  const focusTab = () => { if (hasTab) { void quiet(tabs.update(tabId, { active: true })); if (card) void notifications.clear(nid); } };
  const onClicked = (cid: string) => { if (cid === nid) focusTab(); };
  const onButton = (cid: string, btn: number) => { if (cid === nid) resolve(btn === 0 ? S_DONE : S_CANC); };
  const onRemoved = (rid: number) => { if (rid === tabId) resolve(S_CANC); };
  const onBeforeNav = (d: { tabId: number; frameId: number; url: string }) => {
    if (d.frameId === 0 && d.tabId !== tabId && d.url.endsWith(LINK_MARK + token)) {
      // A tab that already showed a page is the user's: it stays.
      void quiet(tabs.get(d.tabId).then(t => /^http/.test(t.url ?? '') ? undefined : tabs.remove(d.tabId))); focusTab();
    }
  };
  let sawAuth = false;
  const onPage = (d: { tabId: number; frameId: number; url: string }) => {
    if (d.tabId !== tabId || d.frameId !== 0) return;
    if (isAuthUrl(d.url)) sawAuth = true;
    else if (sawAuth && d.url.startsWith('http')) { active.u = true; resolve(S_DONE); }
  };
  const onUpdated = (uid: number, info: { status?: string }) => {
    if (uid === tabId && info.status === 'complete' && !ended && cardText) void mountCard();
  };
  const watchSignIn = reason === 'sign_in' && !approval && hasTab;
  const pairs: readonly (readonly [{ addListener?: Function; removeListener?: Function } | undefined, Function])[] = [
    [notifications.onClicked, onClicked], [notifications.onButtonClicked, onButton],
    [tabs.onRemoved, onRemoved],
    ...(hasTab && !approval ? [[tabs.onUpdated, onUpdated] as const] : []),
    ...(link ? [[wn?.onBeforeNavigate, onBeforeNav] as const] : []),
    ...(watchSignIn ? [[wn?.onCommitted, onPage] as const, [wn?.onHistoryStateUpdated, onPage] as const] : []),
  ];

  pendingHandovers++;
  const ttl = timer(() => resolve(S_TO), HANDOVER_TTL_MS);
  let card: CardHandle | undefined, cardText: Parameters<typeof showHandoverCard>[1] | undefined, ended = false;
  const mountCard = async (pt?: { backendNodeId: number }) => {
    if (!hasTab || !cardText || ended) return;
    const prev = card; card = undefined;
    await prev?.close();
    if (ended) return;
    const next = await quiet(showHandoverCard(tabId, cardText, choice => resolve(choice === 'cancel' ? S_CANC : choice), pt, approval));
    if (ended) await next?.close(); else card = next;
  };
  const cleanup = async () => {
    ended = true;
    try {
      stopTimer(ttl);
      handovers.delete(id);
      popupRefresh();
      if (hasTab) setHandedOver(tabId, false);
      toggleListeners(pairs, false);
      await all([notifications.clear(nid), card?.close()]);
    } finally { if (--pendingHandovers === 0) await showBadge({ handover: false }); }
  };
  const settled = promise.then(async status => {
    const t = now();
    for (const [k, e] of finished) if (t - e.at > HANDOVER_TTL_MS) finished.delete(k);
    if (finished.size >= 64) finished.delete(finished.keys().next().value!);
    finished.set(id, { s: status, ...(hasTab && { t: tabId }), ...(active.u && { u: true }), at: t });
    await quiet(cleanup());
    return status;
  });
  const active: ActiveHandover = { ...(hasTab && { t: tabId }), ...(link && { l: link }), ...(approval && { a: true }), s: settled, r: resolve };
  handovers.set(id, active);
  if (hasTab) setHandedOver(tabId, true);
  try {
    if (watchSignIn) sawAuth = isAuthUrl(origin + startPath);
    toggleListeners(pairs, true);
    await showBadge({ handover: true });
    const cleanMsg = message?.replace(INVISIBLE_TEXT, '');
    const agent = !approval && cleanMsg ? `${tr('AgentSays')}: ${cleanMsg}` : '';
    const pfx = approval ? P_PFX : undefined, title = tr('Title', pfx);
    const text = approval ? cleanMsg ?? '' : tr(handoverKeys[reason]);
    const done = tr(approval ? 'Allow' : 'Done', pfx), cancel = tr('Cancel', pfx);
    active.p = { text: (approval ? text : `${text} ${agent}`), origin, tab: tabId, ...(!approval && { tabId }), ...(approval && args.siteOptions && { allow24h: true }) }; popupRefresh();
    const focusedTab = approval && tab?.active && tab.windowId !== undefined && (await quiet(chrome.windows?.get?.(tab.windowId)))?.focused === true;
    if (!focusedTab) {
      await notifications.create(nid, {
        type: 'basic', title, message: [text, agent].filter(Boolean).join(' ').slice(0, 200),
        ...(origin && { contextMessage: origin }), iconUrl: ICON_128, requireInteraction: true,
        buttons: [{ title: done }, { title: cancel }],
      });
    }
    if (hasTab && /^https?:/.test(origin)) {
      cardText = {
        title, text, ...(agent && { agent }), origin: origin.replace(/^https?:\/\//, ''), done, cancel,
        blocked: tr('UseNotification'),
        ...(approval && args.siteOptions && {
          site24h: tr('Site24h', P_PFX),
          siteAlways: tr('SiteAlways', P_PFX),
        }),
      };
      await mountCard(point);
    }
  } catch (e) { resolve(S_CANC); await settled; throw e; }
  return active;
}

const cleanDownloadUrl = (url: string) => /^data:/i.test(url) ? 'data:'
  : /^blob:/i.test(url) ? `blob:${url.slice(5).replace(/^(https?:\/\/[^/]+).*$/i, '$1')}`
  : redactUrl(url.replace(/[?#].*$/, ''));
const baseName = (s?: string) => s?.split(/[\\/]/).pop() ?? '';
const addCapped = (set: Set<number>, id: number) => { set.add(id); if (set.size > 500) set.delete(set.values().next().value!); };

const NEEDS_USER = st('file,url,content,uncommon,host,unwanted,promptForScanning,promptForLocalPasswordScanning,passwordProtected'.split(','));
const activeDl = st<number>(), authDl = st<number>(), doneDl = st<number>();

function downloadResult(item: chrome.downloads.DownloadItem, folder?: string) {
  const fn = item.filename?.replace(/\\/g, '/') ?? '', root = folder ? fn.lastIndexOf('/' + folder + '/') : -1;
  return {
    id: item.id, state: item.state, filename: baseName(fn),
    ...(root >= 0 && { path: fn.slice(root + 1) }), bytes: item.bytesReceived, mime: item.mime,
    url: cleanDownloadUrl(item.finalUrl || item.url),
    ...(item.error !== undefined && { error: item.error }), ...(item.danger !== undefined && { danger: item.danger }),
  };
}

type Naming = { tabId: number; frameId: string; folder: string; saveAs: unknown; nameContains: unknown; armed(): boolean; ignored: string[] };
type Determiner = Parameters<typeof chrome.downloads.onDeterminingFilename.addListener>[0];
const determiners = st<(item: chrome.downloads.DownloadItem) => string | undefined>();
const determineFilename: Determiner = (item, suggest) => {
  for (const d of determiners) { const f = d(item); if (f) { suggest({ filename: f, conflictAction: 'uniquify' }); return; } }
  suggest();
};

export async function watchDownload(args: {
  downloadId?: number; urlContains?: string; origin?: string; timeoutMs?: number;
  since?: 'new' | 'recent'; onlyAuthorized?: boolean; signal?: AbortSignal; naming?: Naming;
}): Promise<ReturnType<typeof downloadResult>> {
  const { downloadId, urlContains, origin, signal, naming } = args;
  if (args.onlyAuthorized && downloadId !== undefined && !authDl.has(downloadId)) fail('DOWNLOAD_NOT_AUTHORIZED');
  const onlyNew = args.since === 'new', started = now(), earliest = started - 60_000;
  const timeoutMs = clampNumber(args.timeoutMs ?? 60_000, 1_000, 110_000);
  const downloads = chrome.downloads, unassigned = downloadId === undefined;
  let selectedId = downloadId;

  const matchesUrl = (item: chrome.downloads.DownloadItem) =>
    (!origin || naming && /^data:/i.test(item.url) || urlOrigin(item.url) === origin) && (!urlContains || item.url.includes(urlContains) ||
      !!item.finalUrl?.includes(urlContains) || baseName(item.filename).includes(urlContains));

  const eligible = (item: chrome.downloads.DownloadItem) => {
    if (naming || activeDl.has(item.id) || doneDl.has(item.id)) return false;
    const start = Date.parse(item.startTime);
    return matchesUrl(item) && (onlyNew ? start >= started : start >= earliest && authDl.has(item.id));
  };

  return pr((resolve, reject) => {
    let done = false, final = false, latest: chrome.downloads.DownloadItem | undefined, pendingUrl: string | undefined, off: () => void = nop;
    const startedHere = st<number>();

    const onDbg = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => {
      if (method !== PG_DL || !naming) return;
      const ev = params as { frameId?: string; url?: string } | undefined;
      pendingUrl = source.tabId === naming.tabId && ev?.frameId === naming.frameId && naming.armed() ? ev.url : undefined;
    };

    const determine = (item: chrome.downloads.DownloadItem): string | undefined => {
      if (!naming || !startedHere.delete(item.id)) return;
      const orig = baseName(item.filename) || 'download';
      if (selectedId !== undefined || !matchesUrl(item) || (isStr(naming.nameContains) && !orig.includes(naming.nameContains))) {
        if (naming.ignored.length < 20) naming.ignored.push(orig);
        return;
      }
      const dot = orig.lastIndexOf('.'), ext = dot > 0 ? '.' + safeFilePart(orig.slice(dot + 1), 'file', 90) : '';
      const req = (isStr(naming.saveAs) && naming.saveAs.trim()) || orig;
      const stem = ext && req.toLowerCase().endsWith(ext.toLowerCase()) ? req.slice(0, -ext.length) : req;
      observe(item);
      return naming.folder + '/' + datedFileStem(stem, ext) + ext;
    };

    const onCreated = (item: chrome.downloads.DownloadItem) => {
      if (naming) {
        if (pendingUrl && (pendingUrl === item.finalUrl || pendingUrl === item.url)) startedHere.add(item.id);
        pendingUrl = undefined;
        return;
      }
      try { if (selectedId === undefined ? eligible(item) : selectedId === item.id) observe(item); } catch (e) { stop(e); }
    };
    const onChanged = async (delta: chrome.downloads.DownloadDelta) => {
      try {
        if (done) return;
        const redir = selectedId === undefined && urlContains &&
          (delta.finalUrl?.current?.includes(urlContains) || delta.filename?.current?.includes(urlContains));
        if (selectedId !== delta.id && !redir) return;
        const [item] = await downloads.search({ id: delta.id });
        if (!done && item && (selectedId === delta.id || eligible(item))) observe(item);
      } catch (e) { stop(e); }
    };
    const pairs: readonly (readonly [{ addListener?: Function; removeListener?: Function } | undefined, Function])[] = [[downloads.onCreated, onCreated], [downloads.onChanged, onChanged]];

    const cleanup = () => {
      done = true;
      if (unassigned && selectedId !== undefined) { activeDl.delete(selectedId); if (final) addCapped(doneDl, selectedId); }
      stopTimer(t); toggleListeners(pairs, false);
      if (naming) { offDebugger(onDbg); determiners.delete(determine); if (!determiners.size) downloads.onDeterminingFilename.removeListener(determineFilename); }
      off();
    };
    const stop = (err: unknown) => { if (!done) { cleanup(); reject(err); } };
    const stopErr = (code: string, detail?: object) => stop(detail ? assign(new Error(code), { detail }) : new Error(code));
    const dlRes = (item: chrome.downloads.DownloadItem) => downloadResult(item, naming?.folder);
    const finish = (item?: chrome.downloads.DownloadItem) => {
      if (!item) return stopErr('DOWNLOAD_NOT_FOUND');
      final = item.state !== 'in_progress';
      const res = dlRes(item);
      cleanup(); resolve(res);
    };
    const observe = (item: chrome.downloads.DownloadItem) => {
      if (done || (selectedId !== undefined && selectedId !== item.id)) return;
      if (selectedId === undefined) {
        if (activeDl.has(item.id) || doneDl.has(item.id)) return;
        activeDl.add(item.id);
        if (onlyNew && !authDl.has(item.id)) addCapped(authDl, item.id);
      }
      selectedId = item.id; latest = item;
      const prog = item.state === 'in_progress';
      if (prog && item.danger && NEEDS_USER.has(item.danger)) stopErr('DOWNLOAD_NEEDS_USER', dlRes(item));
      else if (!prog) finish(item);
    };
    const scan = async (atTimeout: boolean) => {
      const id = selectedId;
      try {
        const items = await downloads.search(id === undefined ? { startedAfter: new Date(earliest).toISOString(), orderBy: ['-startTime'], limit: 0 } : { id });
        if (done) return;
        const item = selectedId === undefined ? items.find(eligible) : items.find(c => c.id === selectedId);
        if (item) observe(item);
        if (atTimeout && !done) {
          if (selectedId !== undefined && selectedId !== id && !item) await scan(true);
          else finish(latest);
        }
      } catch (e) { stop(e); }
    };

    const t = timer(() => void scan(true), timeoutMs);
    try {
      off = onAbort(signal, () => stopErr(E_CANCEL));
      if (done) return;
      toggleListeners(pairs, true);
      if (naming) {
        onDebugger(onDbg);
        if (!determiners.size) downloads.onDeterminingFilename.addListener(determineFilename);
        determiners.add(determine);
      } else void scan(false);
    } catch (e) { stop(e); }
  });
}

export async function dropFilesAt(session: TabSession, at: { x: number; y: number }, paths: string[],
  target: Parameters<typeof send>[0] = session.root): Promise<{ files: number; dropped: true }> {
  const point = { x: at.x, y: at.y, data: { items: [], files: paths, dragOperationsMask: 1 } };
  session.check();
  const drag = (type: string) => send(target, INP_DRAG, { type, ...point });
  const taken = evaluate(target, pageCall(await pageScript('acceptsDrop')));
  await drag('dragEnter');
  await drag('dragOver');
  if (!await taken) { await drag('dragCancel'); fail('INVALID_DROP_TARGET'); }
  await drag('drop');
  return { files: paths.length, dropped: true };
}

async function checkFileInput(session: TabSession, ref: string, count: number) {
  const { fk, backendNodeId } = lookupRef(session.tabId, ref), target = session.target(fk);
  const { object } = await sendNode<{ object: { objectId: string } }>(target, 'DOM.resolveNode', backendNodeId).catch(stale);
  const err = (await callPage<string>(target, object, await pageScript(21), [{ value: 21 }, { value: count }]).catch(stale)).result?.value ?? '';
  return { target, backendNodeId, err };
}

export const fileInputError = async (session: TabSession, ref: string, count = 1): Promise<string> => (await checkFileInput(session, ref, count)).err;

export async function setFileInput(session: TabSession, ref: string, paths: string[], drop = false): Promise<{ files: number; dropped?: true }> {
  const { target, backendNodeId: id, err } = await checkFileInput(session, ref, paths.length);
  if (drop && err === 'NOT_FILE_INPUT') {
    await quiet(sendNode(target, DOM_SCR, id));
    const quad = (await sendNode<{ quads: number[][] }>(target, DOM_QUAD, id).catch(stale)).quads?.[0];
    if (!quad) fail(E_VIS);
    return dropFilesAt(session, { x: (quad[0]! + quad[4]!) / 2, y: (quad[1]! + quad[5]!) / 2 }, paths, target);
  }
  if (err) fail(err);
  session.check();
  await sendNode(target, 'DOM.setFileInputFiles', id, { files: paths });
  return { files: paths.length };
}
