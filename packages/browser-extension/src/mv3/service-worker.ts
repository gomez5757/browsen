import { def, abortAllSessions, all, BLANK, checkContext, E_AUTH, E_CLOSED, E_INV, E_SITE, entries, errMsg, fail, fromEntries, gateFrames, getTab, hasOwn, isBool, isFin, isHandedOver, isInt, isNum, isRecord, isStr, keys, min, mp, nonEmpty, now, quiet, race, res, S_ACT, S_WR, setOwnedTabChecker, sleep, st, stopTimer, tabUrl, timer, toggleListeners, urlOrigin as originOf, uuid, watchRequests, type LiveExecContext } from './cdp-session.js';
import { ensureSwRules } from './sw-rules.js';
import { batchApprovalEpoch, clearBatchApprovals, ensurePermissionRules, listSitePermissions, onModeChange, readLevel, removeSitePermission, updatePermission } from './permissions.js';
import type { PanicAck } from './protocol.js';
import { checkDocument, clearSharedTabs, committed, enforceOwnership, isSharedTab, ownership, owns, revoke, revokeAll, sharedOrigin, sharedTabsSnapshot, shareTab, showPrevious, unshareTab } from './ownership.js';
import { isWeb, blockedSiteOrigin, isId as validId, MIN_PROTOCOL_VERSION, parseHandshakeResponse, parseHostSitePolicy, parseSitePolicy, PROTOCOL_VERSION } from './protocol.js';
import type { SitePolicy } from '@browsen/core-protocol';
import { cancelPendingReload, executeLiveAction } from './live-exec.js';
import { evalSteps } from './free-js.js';
import { actionGuards } from './run-steps.js';
import { guardNewFrame } from './foreign-frames.js';
import { reopened, watchOpenedTabs } from './opened-tabs.js';
import { closeSpace, colorSpaces, forgetTab, IDLE_ALARM, isOwnedAgentTab, listOwnedTabIds, listPopupSpaces, releaseSpaces, spaceName, touchSpaces } from './spaces.js';
import { answerApproval, clearStaleHandovers, pendingApprovals, popupRefresh as refresh, showBadge } from './user-io.js';
import { activeRecording, discardRecording, discardRecordings, finishRecording, recordingActive, recordingNavigation } from './recipe-recording.js';
import { configureViewer, emitViewerActivity, handleHostViewer, loadViewerAccess, recheckViewer, setViewerAccess, stopViewer, viewerOnDetach } from './viewer.js';

const { alarms, debugger: cdp, runtime, tabs, webNavigation: webNav } = chrome;
const { local, session: journal } = chrome.storage;
const popupUrl = runtime.getURL('popup/popup.html'), logUrl = runtime.getURL('log/log.html');
const logRequests = mp<string, (r: unknown) => void>();
const blockedSiteKey = 'blockedSite:', reconnectAlarm = 'browsen-reconnect', E_PANIC = 'PANIC_ACTIVE', K_INST = 'installId', K_PANIC = 'panicId', K_RESUMED = 'resumedPanicId', K_PROF = 'profileName', K_POL = 'sitePolicy', K_SHARED = 'sharedTabs';
const bsKey = (id: number) => blockedSiteKey + id;
const siteBlocked = (url: string) => blockedSiteOrigin(sitePolicy, url);
const releaseAll = () => go(releaseSpaces(undefined, true));
const dropShare = () => { saveShared(); refresh(); };
const saveShared = () => go(persistShared()), runs = () => running.values();
const persistShared = () => {
  const snap = sharedTabsSnapshot();
  return keys(snap).length ? journal.set({ [K_SHARED]: snap }) : journal.remove?.(K_SHARED);
};

let port: chrome.runtime.Port | undefined, connected = false, connectionId = '', panicId = '', install: unknown;
let panicStorage: Promise<unknown> = res(), profile: string | undefined;
let storageFailed = false, retries = 0, reconnectTimer: ReturnType<typeof setTimeout> | undefined;
const running = mp<string, { c: AbortController; t: Set<number>; epoch: number }>(), blockedSites = mp<number, string>();
let sitePolicy: SitePolicy | null = { allow: [], block: [] };

const failRead = () => { storageFailed = true; return {} as Record<string, unknown>; };
const savePanic = (fn: () => Promise<unknown>) => { const p = panicStorage.then(fn); panicStorage = quiet(p); return p; };
const go = (p?: Promise<unknown>) => { void quiet(p); };
let modeEpoch = 0, closing = 0;
let revoking: Set<number> | undefined, panicAck: PanicAck | undefined;
const restored = local.get(['modeEpoch', 'panicAck']).then(({ modeEpoch: n, panicAck: ack }) => {
  if (isInt(n) && n >= 0) modeEpoch = n;
  else if (def(n)) failRead();
  if (isRecord(ack) && ack.latched === true && isNum(ack.epoch) && isNum(ack.revokedAt))
    panicAck = { epoch: ack.epoch, latched: true, revokedAt: ack.revokedAt };
}, failRead);
const blocked = (m: Record<string, unknown>) => closing || (def(m.modeEpoch) && m.modeEpoch !== modeEpoch)
  || [...runs()].some(r => r.epoch !== modeEpoch);

async function recover(): Promise<void> {
  try {
    const [saved, savedTabs] = await all([
      local.get([K_PANIC, K_PROF, K_RESUMED, K_INST]).catch(failRead),
      journal.get(null).catch(failRead),
      restored,
      quiet(loadViewerAccess()),
      quiet(ensurePermissionRules()),
      quiet(ensureSwRules()),
      quiet(clearStaleHandovers()),
    ]);
    if (!panicId) { if (isStr(saved[K_PANIC])) panicId = saved[K_PANIC]; else if (isStr(saved[K_RESUMED])) resumedId = saved[K_RESUMED]; }
    install = saved[K_INST] || uuid();
    if (install !== saved[K_INST]) await quiet(local.set({ [K_INST]: install }));
    if (nonEmpty(saved[K_PROF])) profile = saved[K_PROF];
    if (hasOwn(savedTabs, K_POL)) sitePolicy = parseSitePolicy(savedTabs[K_POL]) ?? null;
    for (const [k, v] of entries(savedTabs)) if (k.startsWith(blockedSiteKey) && isStr(v)) blockedSites.set(+k.slice(12), v);
    if (!panicId && isRecord(savedTabs[K_SHARED])) {
      let pruned = false;
      for (const [rawId, origin] of entries(savedTabs[K_SHARED])) {
        const id = +rawId;
        if (!isInt(id) || id < 0 || !nonEmpty(origin)) { pruned = true; continue; }
        const tab = await getTab(id);
        if (panicId) break;
        if (tab && originOf(tabUrl(tab)) === origin) shareTab(id, origin);
        else pruned = true;
      }
      if (pruned) saveShared();
    }
  } finally {
    configureViewer({
      post: payload => post('viewer', { payload }),
      isBlocked: url => !!siteBlocked(url),
      isTabBusy: tabId => {
        for (const r of runs()) if (r.t.has(tabId)) return true;
        return false;
      },
      cancelTab,
      getPermissionLevel: readLevel,
    });
    connect();
  }
}

setOwnedTabChecker(owns);
let leftGroup = false;
enforceOwnership(id => { revoking?.add(id); const stop = () => cancelTab(id, E_AUTH); if (leftGroup) timer(stop, 50); else stop(); go(discardRecording(id)); go(forgetTab(id)); go(recheckViewer(id)); });
const ready = recover();
let tail: Promise<unknown> = quiet(ready);
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const res = tail.then(async () => { await ready; return work(); });
  // A job that never ends must not leave the popup and every later change waiting for it.
  tail = quiet(race([res, sleep(9000)]));
  return res;
}
const schedule = (work: () => Promise<void>) => void serialize(work).catch(() => console.warn('browsen lifecycle'));

let resumedId = '';
const hello = () => {
  const sent = post('hello', { browser: detectBrowser(), install, ...(profile && { profile }), viewer: 1, ...(resumedId && !panicId && { resumedPanicId: resumedId }) });
  if (sent && resumedId) { resumedId = ''; go(local.remove(K_RESUMED)); }
  return sent;
};
function post(type: string, data?: object): boolean {
  if (!port || !connected) return false;
  try { port.postMessage({ type: `extension:${type}`, ...data, connectionId, panicId }); return true; } catch { return false; }
}

const workingTabs = st<number>();
let workingTimer: ReturnType<typeof setTimeout> | undefined;

function working(tabId?: number): void {
  stopTimer(workingTimer); workingTimer = undefined;
  go(showBadge({ working: true }));
  if (def(tabId) && !workingTabs.has(tabId)) { workingTabs.add(tabId); go(colorSpaces([tabId], true)); }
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
  const delay = [250, 500, 1000, 1000, 2000, 2000, 4000, 8000, 15_000][retries] ?? 30_000;
  const delayInMinutes = retries < 7 ? 0.5 : retries < 9 ? 1 : retries < 11 ? 2 : 5;
  retries = min(retries + 1, 12);
  reconnectTimer = timer(connect, delay);
  go(alarms?.create?.(reconnectAlarm, { delayInMinutes }));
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
  // Kept while connected: if Chrome kills this worker, only an event can bring it back.
  go(alarms?.create?.(reconnectAlarm, { periodInMinutes: 0.5 }));
  connectionId = uuid();
  const startedAt = now();
  function disconnected(): void {
    stopTimer(handshakeTimeout);
    if (port !== opened) return;
    if (now() - startedAt >= 30_000) retries = 0;
    else if (connected) retries = min(retries, 3);
    connected = false; port = undefined;
    revokeAll(); stopRunning(); go(stopViewer());
    // Nobody owns these tabs any more: loosen them now instead of leaving groups the popup cannot list.
    releaseAll();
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
    } else if (cmd === 'viewer' && msg.connectionId === connectionId && !storageFailed && !panicId && !blocked(msg)) go(handleHostViewer(msg));
    else if (cmd === 'panic' && currentHost(msg)) go(panic());
  });
  opened.onDisconnect.addListener(() => { void runtime.lastError; disconnected(); });
  try { opened.postMessage({ minVersion: MIN_PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities: { features: [], security: [] } }); }
  catch { disconnect(); }
}

function cancelTab(tabId: number, reason?: string): void {
  for (const r of runs()) if (r.t.has(tabId)) r.c.abort(reason);
  void abortAllSessions(tabId);
}

const hasSiteRules = () => !sitePolicy || !!(sitePolicy.allow.length || sitePolicy.block.length);
// Only what the user blocked by name: an allowed page keeps its payment or captcha frame.
gateFrames(url => blockedSiteOrigin({ allow: [], block: sitePolicy?.block ?? [] }, url));
function okSite(url: string): void {
  const origin = siteBlocked(url);
  if (origin) fail(E_SITE + origin);
}

async function guardSiteNavigation(tabId: number, url: string, committed: boolean): Promise<void> {
  if (url === BLANK) return;
  const origin = siteBlocked(url);
  if ((!origin && (!committed || !blockedSites.has(tabId))) || !(await isOwnedAgentTab(tabId))) return;
  const key = bsKey(tabId);
  if (origin) {
    const err = E_SITE + origin;
    blockedSites.set(tabId, err); cancelTab(tabId, err);
    await all([journal.set({ [key]: err }), tabs.update(tabId, { url: BLANK })]);
  } else if (isWeb(url)) { blockedSites.delete(tabId); await journal.remove(key); }
}

function release(tabId: number): void { cancelTab(tabId); go(discardRecording(tabId)); refresh(); }
async function stopAll(): Promise<void> { try { await discardRecordings(); } finally { refresh(); } }

function invalidate(unshare = false) {
  ++closing;
  const ids = revoking = st<number>();
  if (unshare) clearSharedTabs();
  revokeAll();
  revoking = undefined;
  go(all([stopRunning(), stopViewer(), stopAll(), quiet(clearStaleHandovers())]).then(async () => {
    // abortAllSessions has a timeout. Do not treat it as proof of detachment.
    while (ids.size && (await cdp.getTargets()).some(t => t.attached && ids.has(t.tabId!))) await sleep(500);
    --closing;
    refresh();
  }));
  return ++modeEpoch;
}

onModeChange(async permissionLevel => {
  await restored;
  ++closing;
  await local.set({ permissionLevel, modeEpoch: invalidate() });
  releaseAll();
  --closing;
});

async function panic(): Promise<void> {
  const id = panicId = uuid();
  clearBatchApprovals();
  if (!port) await restored;
  panicAck = { epoch: invalidate(true), latched: true, revokedAt: now() };
  saveShared();
  releaseAll();
  post('panic', { panicAck });
  await all([savePanic(() => local.set({ panicId: id })), local.set({ modeEpoch, panicAck })]);
}

const stopRunning = () => { cancelPendingReload(); for (const { c } of runs()) c.abort(); return abortAllSessions(); };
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
  const stale = () => isRecord(msg.args) && evalSteps(action, msg.args).length ? 'MODE_EPOCH_STALE' : undefined;
  if (blocked(msg)) return execError(stale() ?? 'MODE_REVOKED');
  const deadline = isNum(deadlineAt) && isFin(deadlineAt) ? deadlineAt : undefined;
  const c = new AbortController(), request = { c, t: st<number>(), epoch: modeEpoch };
  if (def(msg.ownerId) && !validId(msg.ownerId)) return execError(E_INV);
  const args = isRecord(msg.args) ? msg.args : {};
  // v2 tab commands omit the space. Resolve it only inside this connection.
  const doc = isRecord(args.target) && isRecord(args.target.document) ? args.target.document : args;
  const implicit = isNum(doc.tabId) ? ownership(doc.tabId)?.space : undefined;
  const listAll = !def(msg.ownerId) && (action === 'tabs.list' || action === 'spaces.list');
  const ownerId = listAll ? undefined : !def(msg.ownerId) ? ':' + connectionId + ':' + spaceName(args.space ?? implicit) : '/' + msg.ownerId;
  const sendChunk = (type: string, data: object) => !c.signal.aborted && livePort() && post(type, { requestId, ...data });
  const viewerEv = (tabId: number, state: 'start' | 'end') => emitViewerActivity(tabId, action, state);
  const ctx: LiveExecContext = {
    ...(def(ownerId) && { ownerId }),
    signal: c.signal, ...(def(deadline) && { deadline }),
    onTab: (tabId, on = true) => { if (!on) { request.t.delete(tabId); viewerEv(tabId, 'end'); return; } request.t.add(tabId); working(tabId); viewerEv(tabId, 'start'); },
    sendPdf: (step, pdf) => sendChunk('pdf', { step, ...pdf }),
    ...(action === 'tab.collect' && { sendCollect: chunk => sendChunk('collect', chunk) }),
    okSite,
    get noNew() { return hasSiteRules(); },
    async auth(tabId, access, target) {
      checkContext(ctx);
      if (!owns(tabId, ownerId)) fail(E_AUTH);
      request.t.add(tabId);
      if (isSharedTab(tabId)) {
        const expected = sharedOrigin(tabId);
        if (expected) {
          const curOrigin = originOf(tabUrl(await getTab(tabId)));
          if (curOrigin && curOrigin !== expected) {
            unshareTab(tabId);
            dropShare();
            fail(E_AUTH);
          }
        }
      } else if (!await isOwnedAgentTab(tabId)) fail(E_AUTH);
      await checkDocument(tabId, target);
      checkContext(ctx);
      if (hasSiteRules() || blockedSites.has(tabId)) {
        const blocked = blockedSites.get(tabId);
        if (blocked) fail(blocked);
        const tab = await getTab(tabId);
        for (const u of [tab?.pendingUrl, tab?.url]) if (u && u !== BLANK) okSite(u);
      }
      go(touchSpaces([tabId]));
      if (log && !logOrigin) logOrigin = originOf((await getTab(tabId))?.url);
      checkContext(ctx);
      if ((access === S_WR || action === 'tab.collect') && action !== 'tab.recipe_record' && recordingActive(tabId)) fail('RECORDING_ACTIVE');
    },
    async onlyMine(list) {
      const ownedIds = st(await listOwnedTabIds(ownerId));
      checkContext(ctx);
      return list.filter(t => def(t.id) && (isSharedTab(t.id) || (ownedIds.has(t.id) && (!def(ownerId) || owns(t.id, ownerId)))));
    },
  };
  if (running.has(requestId)) return execError(E_INV);
  running.set(requestId, request);
  const revision = sitePolicy, epoch = batchApprovalEpoch();
  actionGuards.set(c.signal, async id => {
    await ctx.auth!(id, S_WR);
    if (!livePort() || !currentHost(msg) || running.get(requestId) !== request || revision !== sitePolicy || epoch !== batchApprovalEpoch()) c.abort();
  });
  working();
  refresh();
  try {
    const result = await executeLiveAction(action, msg.args, ctx);
    if (action !== 'permissions.raise' || panicId) checkContext(ctx);
    respond({ ok: true, result });
  } catch (e) {
    const reason = errMsg(e) || 'EXEC_FAILED', aborted = c.signal.reason;
    execError(c.signal.aborted && panicId ? E_PANIC : ((request.epoch !== modeEpoch && stale()) || (isStr(aborted) ? aborted : reason)));
  } finally {
    if (running.get(requestId) === request) running.delete(requestId);
    for (const tabId of request.t) viewerEv(tabId, 'end');
    go(touchSpaces(request.t));
    idle();
    refresh();
  }
}

let resumingPanicId = '';
async function resume(): Promise<boolean> {
  if (panicId) {
    const id = panicId;
    if (resumingPanicId === id) return false;
    resumingPanicId = id;
    try {
      await savePanic(() => local.remove(K_PANIC));
      if (panicId !== id) return false;
      panicId = '';
      // With the local process away, the next connection tells it which stop the user ended.
      if (!post('resume')) { resumedId = id; await quiet(local.set({ [K_RESUMED]: id })); }
    } finally {
      if (resumingPanicId === id) resumingPanicId = '';
    }
  }
  refresh();
  return true;
}

const syncShared = async () => (await quiet(persistShared()), refresh(), true);
let uiHandlers: Record<string, (m: Record<string, unknown>) => unknown> | undefined;
function getUiHandlers() {
  return uiHandlers ??= {
    approvals: pendingApprovals,
    'approval-answer': m => answerApproval(m.id, m.answer, m.scope),
    'stop-recording': async m => isNum(m.tabId) && await finishRecording(m.tabId) ? (refresh(), true) : false,
    'site-permissions': listSitePermissions,
    'site-permission-remove': m => removeSitePermission(m.host),
    panic: async () => (await panic(), true),
    resume,
    'close-space': async m => {
      if (!isStr(m.space) || !m.space.trim()) return false;
      const gid = isStr(m.key) && /^\d+$/.test(m.key) ? Number(m.key) : undefined;
      await closeSpace(spaceName(m.space), def(gid) ? { groupId: gid } : undefined);
      return refresh(), true;
    },
    profile: async m => {
      const name = isStr(m.name) ? m.name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim().slice(0, 40) : '';
      profile = name || undefined;
      await (name ? local.set({ [K_PROF]: name }) : local.remove(K_PROF));
      return hello(), true;
    },
    'share-tab': async m => {
      if (!isNum(m.tabId) || !isBool(m.share)) return false;
      const tab = await getTab(m.tabId), url = tabUrl(tab), origin = originOf(url);
      if (!tab || !isWeb(url) || !origin || (m.share && m.origin !== origin)) return false;
      if (m.share) shareTab(m.tabId, origin); else unshareTab(m.tabId);
      return syncShared();
    },
    'unshare-tab': async m => isNum(m.tabId) && unshareTab(m.tabId) ? syncShared() : false,
    'unshare-all': () => (clearSharedTabs(), syncShared()),
    status: async () => {
      await ready;
      const [cmds, list, active, sharedTabs] = await all([
        chrome.commands.getAll(),
        listPopupSpaces().catch(() => []),
        quiet(tabs.query?.({ active: true, lastFocusedWindow: true })),
        all(keys(sharedTabsSnapshot()).map(async raw => {
          const tabId = +raw, t = await getTab(tabId);
          return t ? { tabId, title: t.title ?? '', url: tabUrl(t) } : undefined;
        })).then(a => a.filter((t): t is { tabId: number; title: string; url: string } => !!t)),
      ]);
      const cur = active?.[0], cid = cur?.id;
      const curUrl = tabUrl(cur);
      const currentTab = def(cid)
        ? { id: cid, own: owns(cid), shared: isSharedTab(cid), shareable: isWeb(curUrl), origin: originOf(curUrl) }
        : undefined;
      const panicked = !!panicId;
      return {
        connected, panicked, panicLatched: panicked, panicAck: panicked ? panicAck : undefined, modeEpoch, runningCount: running.size,
        ...(currentTab && { currentTab }),
        sharedTabs,
        recording: activeRecording(),
        spaces: list,
        shortcuts: fromEntries(cmds.map(({ name, shortcut }) => [name, shortcut])),
      };
    },
  };
}

function dropTab(tabId: number): void {
  if (unshareTab(tabId)) saveShared();
  revoke(tabId); release(tabId);
}

function tabClosed(tabId: number): void {
  // Before losing its owner, so the agent hears that the tab closed and not that it was never its own.
  cancelTab(tabId, E_CLOSED);
  dropTab(tabId);
  schedule(async () => {
    if (blockedSites.delete(tabId)) await quiet(journal.remove(bsKey(tabId)));
    await quiet(forgetTab(tabId));
  });
}

const sameDoc = ({ tabId, frameId, documentLifecycle, url, transitionType, transitionQualifiers }: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
  if (documentLifecycle === S_ACT && frameId === 0) recordingNavigation(tabId, url, transitionType + transitionQualifiers, true);
};
const dropSpaces = () => go(releaseSpaces());

toggleListeners([
  [alarms?.onAlarm, ({ name }: chrome.alarms.Alarm) => {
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
          : await (/^(?:status|panic|approvals|approval-answer)$/.test(cmd) ? handler(msg) : serialize(() => res(handler(msg)))));
      } catch { reply(false); }
    })();
    return true;
  }],
  [cdp.onDetach, ({ tabId = -1 }: chrome.debugger.Debuggee, reason: string) => {
    viewerOnDetach(tabId, reason); if (recordingActive(tabId)) go(discardRecording(tabId));
  }],
  [tabs.onRemoved, tabClosed],
  [tabs.onReplaced, (_a: number, r: number) => tabClosed(r)],
  [tabs.onDetached, revoke],
  [tabs.onUpdated, (id: number, ch: { discarded?: boolean; groupId?: number }) => {
    const r = ownership(id);
    if (ch.discarded) dropTab(id);
    else if (r && def(ch.groupId) && (ch.groupId < 0 || (def(r.groupId) && ch.groupId !== r.groupId))) {
      // A tab that closes itself leaves its group first. The right to it ends now; the reason waits a moment, so the agent hears that it closed.
      leftGroup = true; revoke(id); leftGroup = false;
    }
  }],
  [tabs.onActivated, ({ tabId, windowId }: chrome.tabs.OnActivatedInfo) => {
    const r = ownership(tabId);
    if (r?.cdpSession?.leaving || reopened(tabId)) go(showPrevious(tabId, windowId));
    // The agent asked the user to come in, or they came to show a task: the tab stays the agent's until they come in on their own.
    else if (r && (isHandedOver(tabId) || recordingActive(tabId))) r.guest = true;
    else revoke(tabId);
    refresh();
  }],
  [runtime.onStartup, dropSpaces],
  [runtime.onInstalled, dropSpaces],
  [webNav.onBeforeNavigate, ({ tabId, frameId, url }: { tabId: number; frameId: number; url: string }) => {
    if (frameId === 0 && siteBlocked(url)) schedule(() => guardSiteNavigation(tabId, url, false));
  }],
  [webNav.onCommitted, ({ tabId, frameId, url, documentLifecycle, documentId, transitionType, transitionQualifiers }: chrome.webNavigation.WebNavigationTransitionCallbackDetails) => {
    if (documentLifecycle !== S_ACT) return;
    if (url !== BLANK || ownership(tabId)?.frames.has(frameId) || isSharedTab(tabId)) committed(tabId, frameId, documentId);
    if (frameId === 0) {
      const expected = sharedOrigin(tabId);
      if (expected && originOf(url) !== expected && unshareTab(tabId)) dropShare();
      recordingNavigation(tabId, url, transitionType + transitionQualifiers);
      if (hasSiteRules() || blockedSites.has(tabId)) schedule(() => guardSiteNavigation(tabId, url, true));
    }
    if (isWeb(url)) go(isOwnedAgentTab(tabId).then(owned => owned && guardNewFrame(tabId, frameId)));
  }],
  [webNav.onHistoryStateUpdated, sameDoc],
  [webNav.onReferenceFragmentUpdated, sameDoc],
  [chrome.notifications.onClicked, (id: string) => { if (id.startsWith('browsen-recipe')) { const t = +id.split('#')[1]!; go(t ? chrome.tabs.update(t, { active: true }) : chrome.tabs.create({ url: 'log/log.html' })); void chrome.notifications.clear(id); } }],
  [chrome.commands.onCommand, (cmd: string) => { if (cmd === 'panic-stop') go(panic()); }],
], true);

watchOpenedTabs();
watchRequests();
