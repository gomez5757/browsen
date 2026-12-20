import { blockedSiteOrigin, isId as validId, MIN_PROTOCOL_VERSION, parseHandshakeResponse, parseHostSitePolicy, parseSitePolicy, PROTOCOL_VERSION } from './protocol.js';
import type { SitePolicy } from '@browsen/core-protocol';
import { cancelPendingReload, executeLiveAction } from './live-exec.js';
import { clearBatchApprovals, ensurePermissionRules, listSitePermissions, readLevel, removeSitePermission, updatePermission } from './permissions.js';
import { abortAllSessions, all, checkContext, entries, fail, fromEntries, getTab, hasOwn, isFin, isNum, isRecord, isStr, min, mp, nonEmpty, nop as ignore, now, quiet, res, st, stopTimer, tabUrl, timer, toggleListeners, urlOrigin as originOf, uuid, watchRequests, type LiveExecContext } from './cdp-session.js';
import { guardForeignFrames } from './foreign-frames.js';
import { watchOpenedTabs } from './opened-tabs.js';
import { closeSpace, colorSpaces, forgetTab, IDLE_ALARM, isOwnedAgentTab, listOwnedTabIds, listSpaces, releaseSpaces, spaceName, touchSpaces } from './spaces.js';
import { answerApproval, clearStaleHandovers, pendingApprovals, popupRefresh as refresh, showBadge } from './user-io.js';
import { discardRecording, discardRecordings, recordingActive, recordingNavigation } from './recipe-recording.js';
import { configureViewer, emitViewerActivity, handleHostViewer, loadViewerAccess, setViewerAccess, stopViewer, viewerOnDetach } from './viewer.js';

const { debugger: cdp, runtime, tabs, webNavigation: webNav } = chrome;
const { local, session: journal } = chrome.storage;
const popupUrl = runtime.getURL('popup/popup.html'), logUrl = runtime.getURL('log/log.html');
const logRequests = mp<string, (r: unknown) => void>();
const blockedSiteKey = 'blockedSite:', reconnectAlarm = 'browsen-reconnect', BLANK = 'about:blank', E_PANIC = 'PANIC_ACTIVE', E_INV = 'INVALID_REQUEST', E_SITE = 'SITE_BLOCKED:', K_PANIC = 'panicId', K_PROF = 'profileName', K_POL = 'sitePolicy';

let port: chrome.runtime.Port | undefined, connected = false, connectionId = '', panicId = '';
let panicStorage: Promise<unknown> = res(), profile: string | undefined;
let storageFailed = false, retries = 0, reconnectTimer: ReturnType<typeof setTimeout> | undefined;
const running = mp<string, { c: AbortController; t: Set<number> }>(), blockedSites = mp<number, string>();
let sitePolicy: SitePolicy | null = { allow: [], block: [] };

const failRead = () => { storageFailed = true; return {} as Record<string, unknown>; };
const savePanic = (fn: () => Promise<unknown>) => { const p = panicStorage.then(fn); panicStorage = quiet(p); return p; };
const go = (p?: Promise<unknown>) => { void quiet(p); };

async function recover(): Promise<void> {
  try {
    const [saved, savedTabs] = await all([
      local.get([K_PANIC, K_PROF]).catch(failRead),
      journal.get(null).catch(failRead),
      quiet(loadViewerAccess()),
      quiet(ensurePermissionRules()),
      quiet(clearStaleHandovers()),
    ]);
    if (!panicId && isStr(saved[K_PANIC])) panicId = saved[K_PANIC];
    if (nonEmpty(saved[K_PROF])) profile = saved[K_PROF];
    if (hasOwn(savedTabs, K_POL)) sitePolicy = parseSitePolicy(savedTabs[K_POL]) ?? null;
    for (const [k, v] of entries(savedTabs)) if (k.startsWith(blockedSiteKey) && isStr(v)) blockedSites.set(+k.slice(12), v);
  } finally {
    configureViewer({
      post: payload => post('viewer', { payload }),
      isBlocked: url => !!blockedSiteOrigin(sitePolicy, url),
      isTabBusy: tabId => {
        for (const r of running.values()) if (r.t.has(tabId)) return true;
        return false;
      },
      cancelTab,
      getPermissionLevel: readLevel,
    });
    connect();
  }
}

const ready = recover();
let tail: Promise<unknown> = quiet(ready);
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const res = tail.then(async () => { await ready; return work(); });
  tail = quiet(res);
  return res;
}
const schedule = (work: () => Promise<void>) => void serialize(work).catch(() => console.warn('browsen lifecycle'));

const hello = () => post('hello', { browser: detectBrowser(), ...(profile && { profile }), viewer: 1 });
function post(type: string, data?: object): boolean {
  if (!port || !connected) return false;
  try { port.postMessage({ type: `extension:${type}`, ...data, connectionId, panicId }); return true; } catch { return false; }
}

const workingTabs = st<number>();
let workingTimer: ReturnType<typeof setTimeout> | undefined;

function working(tabId?: number): void {
  stopTimer(workingTimer); workingTimer = undefined;
  go(showBadge({ working: true }));
  if (tabId !== undefined && !workingTabs.has(tabId)) { workingTabs.add(tabId); go(colorSpaces([tabId], true)); }
}

function idle(): void {
  if (running.size || workingTimer) return;
  workingTimer = timer(() => {
    workingTimer = undefined;
    if (running.size) return;
    go(showBadge({ working: false }));
    const list = [...workingTabs]; workingTabs.clear();
    go(colorSpaces(list, false));
  }, 3000);
}

function reconnect(): void {
  const delay = [250, 500, 1000, 2000, 4000, 8000, 15_000][retries] ?? 30_000;
  const delayInMinutes = retries < 7 ? 0.5 : retries < 9 ? 1 : retries < 11 ? 2 : 5;
  retries = min(retries + 1, 12);
  reconnectTimer = timer(connect, delay);
  go(chrome.alarms?.create?.(reconnectAlarm, { delayInMinutes }));
}

function detectBrowser(): string {
  const nav = globalThis.navigator as (Navigator & { brave?: { isBrave?: unknown } }) | undefined;
  if (typeof nav?.brave?.isBrave === 'function') return 'brave';
  const m = /\b(Edg|OPR|Vivaldi|Firefox)\//.exec(nav?.userAgent ?? '')?.[1];
  return m ? ({ Edg: 'edge', OPR: 'opera' }[m] ?? m.toLowerCase()) : 'chrome';
}

function connect(): void {
  if (port) return;
  stopTimer(reconnectTimer);
  let opened: chrome.runtime.Port;
  try { opened = runtime.connectNative('com.browsen.native_host'); } catch { reconnect(); return; }
  port = opened;
  go(chrome.alarms?.clear?.(reconnectAlarm));
  connectionId = uuid();
  const startedAt = now();
  function disconnected(): void {
    stopTimer(handshakeTimeout);
    if (port !== opened) return;
    if (connected && now() - startedAt >= 30_000) retries = 0;
    connected = false; port = undefined;
    stopRunning(); go(stopViewer());
    const cleanup = stopAll(); go(cleanup); schedule(() => cleanup);
    reconnect();
  }
  const disconnect = () => { opened.disconnect(); disconnected(); };
  const handshakeTimeout = timer(disconnect, 600_000);
  opened.onMessage.addListener(msg => {
    if (port !== opened) return;
    if (!connected) {
      const data = parseHandshakeResponse(msg);
      if (!data?.ok || data.version < MIN_PROTOCOL_VERSION || data.version > PROTOCOL_VERSION ||
          data.capabilities.features.length || data.capabilities.security.length) { disconnect(); return; }
      stopTimer(handshakeTimeout); connected = true;
      if (!hello()) disconnect();
      refresh(); return;
    }
    if (!isRecord(msg) || !isStr(msg.type) || !msg.type.startsWith('host:')) return;
    const cmd = msg.type.slice(5);
    if (cmd === 'exec' || cmd === 'cancel') go(ready.then(() => exec(msg, opened)));
    else if (cmd === 'log') { if (currentHost(msg) && isStr(msg.requestId)) logRequests.get(msg.requestId)?.(msg.ok === true ? msg.result : false); }
    else if (cmd === 'site-policy') {
      const data = parseHostSitePolicy(msg);
      if (data?.connectionId !== connectionId) return;
      sitePolicy = data.policy; go(journal.set({ sitePolicy }));
      if (hasSiteRules()) schedule(async () => { await all((await listOwnedTabIds()).map(async id => { const u = tabUrl(await getTab(id)); if (u) await guardSiteNavigation(id, u, false); })); });
    } else if (cmd === 'viewer' && msg.connectionId === connectionId) go(ready.then(() => handleHostViewer(msg)));
    else if (cmd === 'panic' && currentHost(msg)) go(panic());
  });
  opened.onDisconnect.addListener(() => { void runtime.lastError; disconnected(); });
  try { opened.postMessage({ minVersion: MIN_PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities: { features: [], security: [] } }); }
  catch { disconnect(); }
}

function cancelTab(tabId: number, reason?: string): void {
  for (const r of running.values()) if (r.t.has(tabId)) r.c.abort(reason);
  void abortAllSessions(tabId);
}

const hasSiteRules = () => !sitePolicy || !!(sitePolicy.allow.length || sitePolicy.block.length);
function checkSite(url: string): void {
  const origin = blockedSiteOrigin(sitePolicy, url);
  if (origin) fail(E_SITE + origin);
}

async function guardSiteNavigation(tabId: number, url: string, committed: boolean): Promise<void> {
  if (url === BLANK) return;
  const origin = blockedSiteOrigin(sitePolicy, url);
  if ((!origin && (!committed || !blockedSites.has(tabId))) || !(await isOwnedAgentTab(tabId))) return;
  const key = blockedSiteKey + tabId;
  if (origin) {
    const err = E_SITE + origin;
    blockedSites.set(tabId, err); cancelTab(tabId, err);
    await all([journal.set({ [key]: err }), tabs.update(tabId, { url: BLANK })]);
  } else if (/^https?:\/\//i.test(url)) { blockedSites.delete(tabId); await journal.remove(key); }
}

function release(tabId: number): void { cancelTab(tabId); go(discardRecording(tabId)); refresh(); }
async function stopAll(): Promise<void> { try { await discardRecordings(); } finally { refresh(); } }

async function panic(): Promise<void> {
  const id = panicId = uuid();
  clearBatchApprovals(); stopRunning();
  post('panic');
  const saved = savePanic(() => local.set({ panicId: id }));
  const cleanup = async () => { try { await stopAll(); } finally { await quiet(clearStaleHandovers()); } };
  for (const r of await Promise.allSettled([saved, cleanup()])) if (r.status === 'rejected') throw r.reason;
}

const stopRunning = () => { cancelPendingReload(); for (const { c } of running.values()) c.abort(); void abortAllSessions(); };
const currentHost = (m: Record<string, unknown>) => m.connectionId === connectionId && m.panicId === panicId;

async function exec(msg: Record<string, unknown>, execPort: chrome.runtime.Port): Promise<void> {
  const livePort = () => port === execPort && connected;
  if (!livePort() || !currentHost(msg) || !validId(msg.requestId)) return;
  const { requestId } = msg;
  let logOrigin: string | undefined;
  const respond = (data: object) => { if (livePort()) post('exec-result', { requestId, ...data, ...(logOrigin && { logOrigin }) }); };
  const execError = (error: string) => respond({ ok: false, error });
  if (msg.type === 'host:cancel') { running.get(requestId)?.c.abort(); return; }
  const { action, deadlineAt } = msg;
  const log = isRecord(msg.__daemon) && msg.__daemon.log === true;
  if (storageFailed) return execError('STORAGE_UNAVAILABLE');
  if (!isStr(action)) return execError(E_INV);
  if (panicId) return execError(E_PANIC);
  const deadline = isNum(deadlineAt) && isFin(deadlineAt) ? deadlineAt : undefined;
  const c = new AbortController(), request = { c, t: st<number>() };
  const ctx: LiveExecContext = {
    signal: c.signal, ...(deadline !== undefined && { deadline }),
    trackTab: tabId => { request.t.add(tabId); working(tabId); emitViewerActivity(tabId, action, 'start'); },
    sendPdf: (step, pdf) => livePort() && post('pdf', { requestId, step, ...pdf }),
    ...(action === 'tab.collect' && { sendCollect: chunk => livePort() && post('collect', { requestId, ...chunk }) }),
    checkSite,
    get guardNewTabs() { return hasSiteRules(); },
    async authorizeTab(tabId, access, target) {
      request.t.add(tabId);
      checkContext(ctx);
      const owned = await isOwnedAgentTab(tabId);
      if (!owned || target?.documentId !== undefined || target?.generation !== undefined) fail(owned ? 'STALE_REF' : 'TAB_NOT_AUTHORIZED');
      if (hasSiteRules() || blockedSites.has(tabId)) {
        const blocked = blockedSites.get(tabId);
        if (blocked) fail(blocked);
        const tab = await getTab(tabId);
        for (const u of [tab?.pendingUrl, tab?.url]) if (u && u !== BLANK) checkSite(u);
      }
      go(touchSpaces([tabId]));
      if (log && !logOrigin) logOrigin = originOf((await getTab(tabId))?.url);
      checkContext(ctx);
      if ((access === 'write' || action === 'tab.collect') && action !== 'tab.recipe_record' && recordingActive(tabId)) fail('RECORDING_ACTIVE');
    },
    async filterAllowedTabs(list) {
      const ownedIds = st(await listOwnedTabIds());
      checkContext(ctx);
      return list.filter(t => t.id !== undefined && ownedIds.has(t.id));
    },
  };
  if (running.has(requestId)) return execError(E_INV);
  running.set(requestId, request);
  working();
  refresh();
  try {
    const result = await executeLiveAction(action, msg.args, ctx);
    checkContext(ctx);
    respond({ ok: true, result });
  } catch (e) {
    const reason = e instanceof Error ? e.message : 'EXEC_FAILED', aborted = c.signal.reason;
    execError(c.signal.aborted && panicId ? E_PANIC : isStr(aborted) ? aborted : reason);
  } finally {
    if (running.get(requestId) === request) running.delete(requestId);
    for (const tabId of request.t) emitViewerActivity(tabId, action, 'end');
    go(touchSpaces(request.t));
    idle();
    refresh();
  }
}

async function resume(): Promise<boolean> {
  if (panicId) {
    const id = panicId;
    await savePanic(() => local.remove(K_PANIC));
    if (panicId !== id) return false;
    panicId = '';
    post('resume');
  }
  refresh();
  return true;
}

let uiHandlers: Record<string, (m: Record<string, unknown>) => unknown> | undefined;
function getUiHandlers() {
  return uiHandlers ??= {
    approvals: pendingApprovals,
    'approval-answer': m => answerApproval(m.id, m.answer),
    'site-permissions': listSitePermissions,
    'site-permission-remove': m => removeSitePermission(m.host),
    panic: async () => (await panic(), true),
    resume,
    'close-space': async m => isStr(m.space) && m.space.trim() ? (await closeSpace(spaceName(m.space)), refresh(), true) : false,
    profile: async m => {
      const name = isStr(m.name) ? m.name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 40) : '';
      profile = name || undefined;
      await (name ? local.set({ [K_PROF]: name }) : local.remove(K_PROF));
      hello(); return true;
    },
    status: async () => {
      const [cmds, list] = await all([chrome.commands.getAll(), listSpaces().catch(() => [])]);
      return {
        connected, panicked: !!panicId, runningCount: running.size,
        spaces: list.map(({ space, tabs: ts }) => ({ space, count: ts.length })),
        shortcuts: fromEntries(cmds.map(({ name, shortcut }) => [name, shortcut])),
      };
    },
  };
}

function tabClosed(tabId: number): void {
  release(tabId);
  schedule(async () => {
    if (blockedSites.delete(tabId)) await quiet(journal.remove(blockedSiteKey + tabId));
    await quiet(forgetTab(tabId));
  });
}

const sameDoc = ({ tabId, frameId, documentLifecycle, url }: chrome.webNavigation.WebNavigationFramedCallbackDetails) => {
  if (documentLifecycle === 'active' && frameId === 0) recordingNavigation(tabId, url);
};
const dropSpaces = () => go(releaseSpaces());

toggleListeners([
  [chrome.alarms?.onAlarm, ({ name }: chrome.alarms.Alarm) => {
    if (name === reconnectAlarm) go(ready.then(connect));
    else if (name.startsWith(IDLE_ALARM)) go(releaseSpaces(+name.slice(IDLE_ALARM.length)));
  }],
  [runtime.onMessage, (msg: unknown, sender: chrome.runtime.MessageSender, reply: (r: unknown) => void) => {
    if (sender.id !== runtime.id || !isRecord(msg) || !isStr(msg.type) || !msg.type.startsWith('browsen:')) return;
    const cmd = msg.type.slice(8);
    if (sender.url === logUrl && cmd === 'log') {
      const id = uuid();
      const finish = (r: unknown) => { stopTimer(t); logRequests.delete(id); reply(r); };
      const t = timer(() => finish(false), 5000);
      logRequests.set(id, finish);
      const { day, offset, image } = msg;
      if (!post('log', { requestId: id, day, offset, image })) finish(false);
      return true;
    }
    if (sender.url !== popupUrl || sender.tab) return;
    const handler = getUiHandlers()[cmd];
    void (async () => {
      try {
        reply(cmd === 'permission' ? await updatePermission(msg.level, true)
          : cmd === 'viewer-access' ? await setViewerAccess(msg.access, true)
          : !handler ? false
          : await (/^(?:panic|approvals|approval-answer)$/.test(cmd) ? handler(msg) : serialize(() => res(handler(msg)))));
      } catch { reply(false); }
    })();
    return true;
  }],
  [cdp.onDetach, ({ tabId }: chrome.debugger.Debuggee, reason: string) => {
    if (tabId !== undefined) { viewerOnDetach(tabId, reason); if (recordingActive(tabId)) go(discardRecording(tabId)); }
  }],
  [tabs.onRemoved, tabClosed],
  [tabs.onReplaced, (_a: number, r: number) => tabClosed(r)],
  [tabs.onUpdated, (tabId: number, ch: { discarded?: boolean }) => { if (ch.discarded) release(tabId); }],
  [tabs.onActivated, refresh],
  [runtime.onStartup, dropSpaces],
  [runtime.onInstalled, dropSpaces],
  [webNav.onBeforeNavigate, ({ tabId, frameId, url }: { tabId: number; frameId: number; url: string }) => {
    if (frameId === 0 && blockedSiteOrigin(sitePolicy, url)) schedule(() => guardSiteNavigation(tabId, url, false));
  }],
  [webNav.onCommitted, ({ tabId, frameId, url, documentLifecycle }: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
    if (documentLifecycle !== 'active') return;
    if (frameId === 0) {
      recordingNavigation(tabId, url);
      if (hasSiteRules() || blockedSites.has(tabId)) schedule(() => guardSiteNavigation(tabId, url, true));
    }
    if (/^https?:/.test(url)) go(isOwnedAgentTab(tabId).then(owned => owned ? guardForeignFrames(tabId, frameId) : 0));
  }],
  [webNav.onHistoryStateUpdated, sameDoc],
  [webNav.onReferenceFragmentUpdated, sameDoc],
  [chrome.commands.onCommand, (cmd: string) => { if (cmd === 'panic-stop') go(panic()); }],
], true);

watchOpenedTabs();
watchRequests();

// Page scripts serialized with toString keep their names as exports, so the store audit can run them from the minified worker.
export { hasLargeCanvas, LARGE_CANVAS_EXPRESSION } from './page-tree.js';
export { collectPageText, idleSample, IDLE_SAMPLE, PAGE_TEXT } from './run-steps.js';
