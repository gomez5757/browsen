import {
  ActionRequestSchema, blockedSiteOrigin, DocumentRefSchema, GrantSchema, HandshakeResponseSchema, HostSitePolicySchema, SitePolicySchema,
  MIN_PROTOCOL_VERSION, PROTOCOL_VERSION,
} from '@browsen/core-protocol/extension';
import type { SitePolicy } from '@browsen/core-protocol';
import type { ActionRequest, Grant } from '@browsen/core-protocol/extension';
import { Lifecycle } from './lifecycle.js';
import { cancelPendingReload, executeLiveAction } from './live-exec.js';
import { updatePermission } from './permissions.js';
import { abortAllSessions, checkContext, withTabLock, type LiveExecContext } from './cdp-session.js';
import { guardForeignFrames } from './foreign-frames.js';
import { watchOpenedTabs } from './opened-tabs.js';
import { closeSpace, forgetTab, IDLE_ALARM, isOwnedAgentTab, listOwnedTabIds, listSpaces, releaseSpaces, spaceName, touchSpaces } from './spaces.js';
import { clearStaleHandovers } from './user-io.js';
import { discardRecording, discardRecordings, recordingActive, recordingNavigation } from './recipe-recording.js';

const { debugger: cdp, runtime, tabs, webNavigation: webNav } = chrome;
const { local, session: journal } = chrome.storage;
const popupUrl = runtime.getURL('popup/popup.html');
const logUrl = runtime.getURL('log/log.html');
const logRequests = new Map<string, (result: unknown) => void>();
const journalKey = 'originalDiscard:';
const blockedSiteKey = 'blockedSite:';
const reconnectAlarm = 'browsen-reconnect';
const life = new Lifecycle({
  saveOriginal: (tabId, value) => journal.set({ [journalKey + tabId]: value }),
  forgetOriginal: tabId => journal.remove(journalKey + tabId),
  async setAutoDiscardable(tabId, value) { await tabs.update(tabId, { autoDiscardable: value }); },
});

let port: chrome.runtime.Port | undefined;
let connected = false;
let connectionId = '';
let panicId = '';
let panicStorage: Promise<unknown> = Promise.resolve();
let storageFailed = false;
let retries = 0;
let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
let offer: { grant: Grant; token: string; issuer: chrome.runtime.Port } | undefined;
let handover: { tabId: number; token: string; requestId: string } | undefined;
let approval: { request: ActionRequest; token: string; approvalId: string; expiresAt: number; issuer: chrome.runtime.Port } | undefined;
let approvalTimer: ReturnType<typeof setTimeout> | undefined;
const debugged = new Set<number>();
const detaching = new Map<number, Promise<unknown>>();
const starting = new Map<number, Grant>();
const seenGrants = new Set<string>();
const seenApprovals = new Set<string>();
const expiry = new Map<number, ReturnType<typeof setTimeout>>();
const binding = `browsen_${crypto.randomUUID().replaceAll('-', '')}`;
const contexts = new Map<number, { context: number; documentId: string }>();
const navigating = new Map<number, number>();
// Agent actions run outside the lifecycle queue, so a long wait never blocks the panic stop or the popup.
const running = new Map<string, { controller: AbortController; tabs: Set<number> }>();
const blockedSites = new Map<number, string>();
let sitePolicy: SitePolicy | null = { allow: [], block: [] };
const MAX_SEEN = 500;
const ignore = () => undefined;

function remember(seen: Set<string>, id: string): void {
  seen.add(id);
  if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value!);
}

async function recover(): Promise<void> {
  try {
    try {
      const saved = await local.get('panicId');
      if (!panicId && typeof saved.panicId === 'string') panicId = saved.panicId;
    } catch { storageFailed = true; }
    const savedTabs: Record<string, unknown> = await journal.get(null).catch(() => {
      storageFailed = true;
      return {};
    });
    if (Object.hasOwn(savedTabs, 'sitePolicy')) {
      sitePolicy = SitePolicySchema.safeParse(savedTabs.sitePolicy).data ?? null;
    }
    for (const [key, value] of Object.entries(savedTabs)) {
      if (key.startsWith(blockedSiteKey) && typeof value === 'string') {
        blockedSites.set(Number(key.slice(blockedSiteKey.length)), value);
      }
      if (!key.startsWith(journalKey) || typeof value !== 'boolean') continue;
      const tabId = Number(key.slice(journalKey.length));
      life.rememberOriginal(tabId, value);
      // One tab that cannot be restored (closed, being dragged) must not keep the extension offline.
      try {
        const tab = await getTab(tabId, true);
        if (tab) {
          try { await cdp.detach({ tabId }); } catch { /* No remaining attachment. */ }
        }
        await life.restore(tabId, !tab);
        if (tab) await badge(tabId).catch(ignore);
      } catch { /* Retain the journal entry for the next recovery. */ }
    }
    await clearStaleHandovers().catch(ignore);
  } finally {
    connect();
  }
}

// All changes to local authority and browser tab state share this queue.
const ready = recover();
let tail: Promise<unknown> = ready.catch(ignore);
function serialize<T>(work: () => Promise<T>): Promise<T> {
  const result = tail.then(async () => { await ready; return work(); });
  tail = result.catch(ignore);
  return result;
}

function schedule(work: () => Promise<void>): void {
  void serialize(work).catch(() => console.warn('Browsen could not complete a browser lifecycle update.'));
}

function scheduleNav(tabId: number, work: () => Promise<void>): void {
  navigating.set(tabId, (navigating.get(tabId) ?? 0) + 1);
  if (life.grantFor(tabId) || starting.has(tabId)) cancelTab(tabId);
  schedule(async () => {
    try { await work(); } finally {
      const remaining = (navigating.get(tabId) ?? 1) - 1;
      if (remaining) navigating.set(tabId, remaining);
      else navigating.delete(tabId);
    }
  });
}

function post(type: string, data?: object): boolean {
  if (!port || !connected) return false;
  try {
    port.postMessage({ type: `extension:${type}`, ...data, connectionId, panicId });
    return true;
  } catch {
    return false;
  }
}

function refresh(): void {
  void runtime.sendMessage({ type: 'browsen:refresh' }).catch(ignore);
}

function reconnect(): void {
  // The native host waits for the daemon itself, so quick retries only matter for a crashed host.
  const delays = [250, 500, 1000, 2000, 4000, 8000, 15_000];
  const delay = delays[retries] ?? 30_000;
  retries = Math.min(retries + 1, delays.length);
  reconnectTimer = setTimeout(connect, delay);
  void chrome.alarms?.create?.(reconnectAlarm, { delayInMinutes: 0.5 })?.catch(ignore);
}

function detectBrowser(): string {
  const nav = globalThis.navigator as (Navigator & { brave?: { isBrave?: unknown } }) | undefined;
  if (typeof nav?.brave?.isBrave === 'function') return 'brave';
  const ua = nav?.userAgent ?? '';
  if (/\bEdg\//.test(ua)) return 'edge';
  if (/\bOPR\//.test(ua)) return 'opera';
  if (/\bVivaldi\//.test(ua)) return 'vivaldi';
  if (/\bFirefox\//.test(ua)) return 'firefox';
  return 'chrome';
}

function connect(): void {
  if (port) return;
  clearTimeout(reconnectTimer);
  let opened: chrome.runtime.Port;
  try { opened = runtime.connectNative('com.browsen.native_host'); } catch { reconnect(); return; }
  port = opened;
  void chrome.alarms?.clear?.(reconnectAlarm)?.catch(ignore);
  connectionId = crypto.randomUUID();
  const startedAt = Date.now();
  function disconnected(): void {
    clearTimeout(handshakeTimeout);
    if (port !== opened) return;
    if (connected && Date.now() - startedAt >= 30_000) retries = 0;
    connected = false;
    port = undefined;
    cancelPendingReload();
    for (const { controller } of running.values()) controller.abort();
    void abortAllSessions();
    const cleanup = stopAll();
    void cleanup.catch(ignore);
    schedule(() => cleanup);
    reconnect();
  }
  function disconnect(): void {
    opened.disconnect();
    disconnected();
  }
  // The host answers once the daemon is up, which can take a while after a reboot.
  const handshakeTimeout = setTimeout(disconnect, 10 * 60_000);
  opened.onMessage.addListener(msg => {
    if (port !== opened) return;
    if (!connected) {
      const { success, data } = HandshakeResponseSchema.safeParse(msg);
      if (!success || !data.ok || data.version < MIN_PROTOCOL_VERSION || data.version > PROTOCOL_VERSION ||
          data.capabilities.features.length || data.capabilities.security.length) {
        disconnect();
        return;
      }
      clearTimeout(handshakeTimeout);
      connected = true;
      if (!post('hello', { browser: detectBrowser() })) disconnect();
      refresh();
      return;
    }
    if (isRecord(msg) && (msg.type === 'host:exec' || msg.type === 'host:cancel')) {
      void ready.then(() => exec(msg, opened)).catch(ignore);
      return;
    }
    if (isRecord(msg) && msg.type === 'host:log') {
      if (currentHost(msg) && typeof msg.requestId === 'string') {
        logRequests.get(msg.requestId)?.(msg.ok === true ? msg.result : false);
      }
      return;
    }
    if (isRecord(msg) && msg.type === 'host:site-policy') {
      const { data } = HostSitePolicySchema.safeParse(msg);
      if (data?.connectionId !== connectionId) return;
      sitePolicy = data.policy;
      void journal.set({ sitePolicy }).catch(ignore);
      if (hasSiteRules()) schedule(async () => {
        await Promise.all((await listOwnedTabIds()).map(async tabId => {
          const tab = await getTab(tabId);
          const url = tab?.pendingUrl ?? tab?.url;
          if (url) await guardSiteNavigation(tabId, url, false);
        }));
      });
      return;
    }
    if (isRecord(msg) && msg.type === 'host:panic') {
      if (currentHost(msg)) void panic().catch(ignore);
      return;
    }
    if (isRecord(msg) && (msg.type === 'host:release' || msg.type === 'host:handover')) {
      void receive(msg, opened).catch(ignore);
      return;
    }
    schedule(async () => { if (port === opened) await receive(msg, opened); });
  });
  opened.onDisconnect.addListener(() => {
    void runtime.lastError;
    disconnected();
  });
  try {
    opened.postMessage({ minVersion: MIN_PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION,
      capabilities: { features: [], security: [] } });
  } catch { disconnect(); }
}

chrome.alarms?.onAlarm?.addListener?.(({ name }) => {
  if (name === reconnectAlarm) void ready.then(connect).catch(ignore);
  else if (name.startsWith(IDLE_ALARM)) void releaseSpaces(Number(name.slice(IDLE_ALARM.length))).catch(ignore);
});

async function getTab(tabId: number, requireMissingError = false): Promise<chrome.tabs.Tab | undefined> {
  try { return await tabs.get(tabId); } catch (error) {
    if (requireMissingError && !(error instanceof Error && /^(No tab with id|Tab closed)/i.test(error.message))) throw error;
    return undefined;
  }
}

function originOf(url: string | undefined): string | undefined {
  try { return url ? new URL(url).origin : undefined; } catch { return undefined; }
}

function activeTab(tab: chrome.tabs.Tab | undefined, grant: Grant): boolean {
  return !!tab && !tab.pendingUrl && !tab.discarded && !tab.frozen &&
    Date.parse(grant.expiresAt) > Date.now() && originOf(tab.url) === grant.origin;
}

export function clientColor(clientId: string): string {
  let hue = 0;
  for (const char of clientId) hue = (31 * hue + char.codePointAt(0)!) % 360;
  return `hsl(${hue}, 55%, 35%)`;
}

async function badge(tabId: number, grant?: Grant): Promise<void> {
  if (!(await getTab(tabId))) return;
  if (grant) await chrome.action.setBadgeBackgroundColor({ tabId, color: clientColor(grant.clientId) });
  await chrome.action.setBadgeText({ tabId, text: grant ? '●' : '' });
}

function approvalFor(tabId: number | undefined) {
  return approval?.request.document.tabId === tabId ? approval : undefined;
}

function clearApproval(tabId?: number): void {
  if (tabId !== undefined && !approvalFor(tabId)) return;
  clearTimeout(approvalTimer);
  approvalTimer = approval = undefined;
}

type ReleaseReason = 'canceled_by_user' | 'target_closed' | 'release';

function cancelTab(tabId: number, reason?: string): void {
  for (const request of running.values()) {
    if (request.tabs.has(tabId)) request.controller.abort(reason);
  }
  void abortAllSessions(tabId);
}

function hasSiteRules(): boolean {
  return !sitePolicy || !!(sitePolicy.allow.length || sitePolicy.block.length);
}

function checkSite(url: string): void {
  const origin = blockedSiteOrigin(sitePolicy, url);
  if (origin) throw new Error(`SITE_BLOCKED:${origin}`);
}

async function guardSiteNavigation(tabId: number, url: string, committed: boolean): Promise<void> {
  // The fallback page must leave the tab blocked until a permitted site commits.
  if (url === 'about:blank') return;
  const origin = blockedSiteOrigin(sitePolicy, url);
  if ((!origin && (!committed || !blockedSites.has(tabId))) || !(await isOwnedAgentTab(tabId))) return;
  const key = blockedSiteKey + tabId;
  if (origin) {
    const error = `SITE_BLOCKED:${origin}`;
    blockedSites.set(tabId, error);
    cancelTab(tabId, error);
    await Promise.all([journal.set({ [key]: error }), tabs.update(tabId, { url: 'about:blank' })]);
  } else if (/^https?:\/\//i.test(url)) {
    blockedSites.delete(tabId);
    await journal.remove(key);
  }
}

async function release(tabId: number, reason: ReleaseReason = 'release'): Promise<void> {
  const issuer = port;
  const grant = life.grantFor(tabId);
  starting.delete(tabId);
  clearTimeout(expiry.get(tabId));
  expiry.delete(tabId);
  contexts.delete(tabId);
  clearApproval(tabId);
  if (handover?.tabId === tabId) handover = undefined;
  if (offer?.grant.tabId === tabId) offer = undefined;
  const wasAttached = debugged.delete(tabId);
  const recording = discardRecording(tabId);
  cancelTab(tabId);
  if (wasAttached && reason === 'release') {
    const pending = cdp.detach({ tabId }).catch(ignore).finally(() => detaching.delete(tabId));
    detaching.set(tabId, pending);
  }
  try {
    await Promise.all([life.release(tabId, reason), detaching.get(tabId), recording]);
  } finally {
    if (grant && port === issuer) post('grant-ended', { grantId: grant.id, reason });
    refresh();
  }
  if (reason !== 'target_closed') await badge(tabId);
}

function scheduleRelease(tabId: number, reason?: ReleaseReason): void {
  const cleanup = release(tabId, reason);
  void cleanup.catch(ignore);
  schedule(() => cleanup);
}

async function stopAll(): Promise<void> {
  offer = handover = undefined;
  clearApproval();
  try {
    const results = await Promise.allSettled([discardRecordings(), ...[...new Set([...life.grantedTabs(), ...starting.keys()])].map(tabId => release(tabId))]);
    if (results.some(result => result.status === 'rejected')) throw new Error('Tab cleanup failed');
  } finally { refresh(); }
}

async function panic(): Promise<void> {
  const id = panicId = crypto.randomUUID();
  cancelPendingReload();
  for (const { controller } of running.values()) controller.abort();
  void abortAllSessions();
  post('panic');
  const cleanup = async () => {
    try { await stopAll(); } finally { await clearStaleHandovers().catch(ignore); }
  };
  const saved = panicStorage.then(() => local.set({ panicId: id }));
  panicStorage = saved.catch(ignore);
  const results = await Promise.allSettled([saved, cleanup()]);
  for (const result of results) if (result.status === 'rejected') throw result.reason;
}

function announce(document: ReturnType<typeof life.current>): void {
  if (document) post('document-changed', { document });
  refresh();
}

function changed(tabId: number, frameId: number, documentId: string): void {
  clearApproval(tabId);
  announce(life.commit(tabId, frameId, documentId));
}

function command<T = unknown>(
  target: chrome.debugger.Debuggee, method: string, ...params: [Record<string, unknown>?]
): Promise<T> {
  return cdp.sendCommand(target, method, ...params) as Promise<T>;
}

export function watchPageShow(name: string): void {
  const page = globalThis as typeof globalThis & { browsenPageshow?: boolean; [key: string]: unknown };
  if (page.browsenPageshow) return;
  page.browsenPageshow = true;
  addEventListener('pageshow', event => {
    if (event.isTrusted && event.persisted) (page[name] as (value: string) => void)('persisted');
  });
}

async function observePageShow(tabId: number, documentId: string): Promise<void> {
  const target = { tabId };
  const { frameTree } = await command<{ frameTree: { frame: { id: string } } }>(target, 'Page.getFrameTree');
  const { executionContextId: contextId } = await command<{ executionContextId: number }>(target, 'Page.createIsolatedWorld', {
    frameId: frameTree.frame.id, worldName: binding,
  });
  contexts.set(tabId, { context: contextId, documentId });
  const result = await command<{ exceptionDetails?: unknown }>(target, 'Runtime.evaluate', {
    contextId, expression: `(${watchPageShow.toString()})(${JSON.stringify(binding)})`,
  });
  if (result.exceptionDetails) throw new Error('Could not observe page restoration');
}

async function startGrant(grant: Grant, issuer: chrome.runtime.Port): Promise<boolean> {
  const { tabId } = grant;
  const valid = () => connected && port === issuer && starting.get(tabId) === grant &&
    !panicId && !storageFailed && !navigating.has(tabId);
  if (life.grantFor(tabId) || starting.has(tabId)) return false;
  starting.set(tabId, grant);
  try {
    return await withTabLock(tabId, {}, () => prepareGrant(grant, valid));
  } finally {
    if (starting.get(tabId) === grant) starting.delete(tabId);
  }
}

async function prepareGrant(grant: Grant, valid: () => boolean): Promise<boolean> {
  const { tabId } = grant;
  await detaching.get(tabId);
  if (!(await life.restore(tabId)) || !valid()) return false;
  const tab = await getTab(tabId);
  const frame = await getFrame(tabId, 0);
  if (!valid() || !tab || !activeTab(tab, grant) || frame?.documentLifecycle !== 'active' ||
      originOf(frame.url) !== grant.origin || life.grantFor(tabId)) return false;
  const target = { tabId };
  try {
    if (!(await life.grant(grant, tab.autoDiscardable, true, valid))) { await release(tabId); return false; }
    const currentTab = await getTab(tabId);
    const currentFrame = await getFrame(tabId, 0);
    if (!valid() || !activeTab(currentTab, grant) || currentFrame?.documentLifecycle !== 'active' ||
        currentFrame.documentId !== frame.documentId || originOf(currentFrame.url) !== grant.origin) {
      await release(tabId);
      return false;
    }
    await cdp.attach(target, '1.3');
    debugged.add(tabId);
    if (!valid()) { await release(tabId); return false; }
    await command(target, 'Runtime.enable');
    await command(target, 'Runtime.addBinding', { name: binding, executionContextName: binding });
    const liveFrame = await getFrame(tabId, 0);
    if (!valid() || liveFrame?.documentId !== frame.documentId || liveFrame.documentLifecycle !== 'active') {
      await release(tabId);
      return false;
    }
    life.commit(tabId, 0, frame.documentId);
    await observePageShow(tabId, frame.documentId);
    await badge(tabId, grant);
    const delay = Math.min(2_147_483_647, Math.max(0, Date.parse(grant.expiresAt) - Date.now()));
    expiry.set(tabId, setTimeout(() => scheduleRelease(tabId), delay));
    if (valid() && debugged.has(tabId) && post('grant-started', {
      grantId: grant.id, document: life.current(tabId, 0),
    })) return true;
  } catch {
    // Fail closed if the tab, debugger or host changes during setup.
  }
  await release(tabId);
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && value.trim() === value;
}

function currentHost(msg: Record<string, unknown>): boolean {
  return msg.connectionId === connectionId && msg.panicId === panicId;
}

function attached(tabId: number): boolean {
  return !!port && debugged.has(tabId) && !navigating.has(tabId);
}

function getFrame(tabId: number, frameId: number) {
  return webNav.getFrame({ tabId, frameId });
}

async function checkDoc(ref: NonNullable<ReturnType<typeof life.current>>, origin: string): Promise<boolean> {
  const { tabId, frameId } = ref;
  const grant = life.grantFor(tabId);
  if (!grant || !attached(tabId) || grant.origin !== origin || handover?.tabId === tabId ||
      !activeTab(await getTab(tabId), grant) || life.checkReference(ref)) return false;
  const frame = await getFrame(tabId, frameId);
  return attached(tabId) && life.grantFor(tabId) === grant && handover?.tabId !== tabId && !life.checkReference(ref) &&
    Date.parse(grant.expiresAt) > Date.now() && frame?.documentLifecycle === 'active' &&
    frame.documentId === ref.documentId && originOf(frame.url) === origin;
}

async function exec(msg: Record<string, unknown>, execPort: chrome.runtime.Port): Promise<void> {
  const livePort = () => port === execPort && connected;
  if (!livePort() || !currentHost(msg) || !validId(msg.requestId)) return;
  const { requestId } = msg;
  let logOrigin: string | undefined;
  const respond = (data: object) => { if (livePort()) post('exec-result', { requestId, ...data, ...(logOrigin && { logOrigin }) }); };
  const execError = (error: string) => respond({ ok: false, error });
  if (msg.type === 'host:cancel') {
    running.get(requestId)?.controller.abort();
    return;
  }
  const { action, deadlineAt } = msg;
  const log = isRecord(msg.__daemon) && msg.__daemon.log === true;
  if (storageFailed) return execError('STORAGE_UNAVAILABLE');
  if (typeof action !== 'string') return execError('INVALID_REQUEST');
  if (panicId) return execError('PANIC_ACTIVE');
  const deadline = typeof deadlineAt === 'number' && Number.isFinite(deadlineAt) ? deadlineAt : undefined;
  const controller = new AbortController();
  const request = { controller, tabs: new Set<number>() };
  const ctx: LiveExecContext = {
    attachedTabs: debugged, signal: controller.signal, ...(deadline !== undefined ? { deadline } : {}),
    trackTab: tabId => { request.tabs.add(tabId); },
    sendPdf: (step, pdf) => livePort() && post('pdf', { requestId, step, ...pdf }),
    checkSite,
    get guardNewTabs() { return hasSiteRules(); },
    async authorizeTab(tabId, access, target) {
      request.tabs.add(tabId);
      checkContext(ctx);
      const checkAccess = () => {
        checkContext(ctx);
        if (access === 'write' && action !== 'tab.recipe_record' && recordingActive(tabId)) throw new Error('RECORDING_ACTIVE');
      };
      const owned = await isOwnedAgentTab(tabId);
      if ((owned || life.grantFor(tabId)) && (hasSiteRules() || blockedSites.has(tabId))) {
        const blocked = owned ? blockedSites.get(tabId) : undefined;
        if (blocked) throw new Error(blocked);
        const tab = await getTab(tabId);
        if (tab?.pendingUrl && tab.pendingUrl !== 'about:blank') checkSite(tab.pendingUrl);
        if (tab?.url && tab.url !== 'about:blank') checkSite(tab.url);
      }
      // Using the space restarts its idle clock, so it cannot end in the middle of this request.
      if (owned) void touchSpaces([tabId]).catch(ignore);
      const targeted = target?.documentId !== undefined || target?.generation !== undefined;
      if (owned && !targeted) {
        if (log && !logOrigin) logOrigin = originOf((await getTab(tabId))?.url);
        checkAccess();
        return;
      }
      const grant = life.grantFor(tabId);
      if (!grant) throw new Error(owned ? 'STALE_REF' : 'TAB_NOT_AUTHORIZED');
      const unmasked = action === 'tab.screenshot' && isRecord(msg.args) && msg.args.maskSensitive === false;
      if ((access === 'write' || unmasked) && grant.mode !== 'interactive') throw new Error('ACTION_NOT_ALLOWED');
      if (!activeTab(await getTab(tabId), grant) || !attached(tabId) || handover?.tabId === tabId) {
        throw new Error('TAB_NOT_AUTHORIZED');
      }
      const current = life.current(tabId, targeted ? target?.frameId ?? 0 : 0);
      if (!current || (targeted && ((target.documentId !== undefined && target.documentId !== current.documentId) ||
          (target.generation !== undefined && target.generation !== current.generation))) ||
          !(await checkDoc(current, target?.origin ?? grant.origin))) throw new Error('STALE_REF');
      checkAccess();
      if (log) logOrigin ??= grant.origin;
    },
    async filterAllowedTabs(list) {
      const ownedIds = new Set(await listOwnedTabIds());
      checkContext(ctx);
      return list.filter(tab => {
        if (tab.id === undefined) return false;
        const grant = life.grantFor(tab.id);
        return ownedIds.has(tab.id) || (!!grant && activeTab(tab, grant));
      });
    },
  };
  if (running.has(requestId)) return execError('INVALID_REQUEST');
  running.set(requestId, request);
  refresh();
  try {
    const result = await executeLiveAction(action, msg.args, ctx);
    checkContext(ctx);
    respond({ ok: true, result });
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'EXEC_FAILED';
    const { reason: aborted } = controller.signal;
    execError(controller.signal.aborted && panicId ? 'PANIC_ACTIVE' : typeof aborted === 'string' ? aborted : reason);
  } finally {
    if (running.get(requestId) === request) running.delete(requestId);
    void touchSpaces(request.tabs).catch(ignore);
    refresh();
  }
}

async function resume(): Promise<boolean> {
  if (panicId) {
    const id = panicId;
    const cleared = panicStorage.then(() => local.remove('panicId'));
    panicStorage = cleared.catch(ignore);
    await cleared;
    if (panicId !== id) return false;
    panicId = '';
    post('resume');
  }
  refresh();
  return true;
}

function matchesGrant(tabId: unknown, grantId: unknown): tabId is number {
  return Number.isSafeInteger(tabId) && life.grantFor(tabId as number)?.id === grantId;
}

async function receive(msg: unknown, issuer: chrome.runtime.Port): Promise<void> {
  if (!isRecord(msg) || !currentHost(msg)) return;
  const { type, tabId, requestId, grantId, approvalId } = msg;
  if (type === 'host:grant-offer') {
    const { success, data } = GrantSchema.safeParse(msg.grant);
    if (success && data.mode !== 'advanced_diagnostic' && !seenGrants.has(data.id) &&
        activeTab(await getTab(data.tabId), data) && port === issuer && currentHost(msg) && !panicId && !life.grantFor(data.tabId)) {
      remember(seenGrants, data.id);
      offer = { grant: data, token: crypto.randomUUID(), issuer };
    }
  } else if (type === 'host:release' && typeof tabId === 'number' && validId(grantId) &&
             (matchesGrant(tabId, grantId) || starting.get(tabId)?.id === grantId)) {
    scheduleRelease(tabId);
  } else if (type === 'host:handover' && !handover && validId(requestId) && matchesGrant(tabId, grantId)) {
    clearApproval();
    handover = { tabId, requestId, token: crypto.randomUUID() };
    cancelTab(tabId);
  } else if (type === 'host:approval' && !approval && validId(approvalId) &&
             !seenApprovals.has(approvalId) && typeof msg.expiresAt === 'string') {
    const parsed = ActionRequestSchema.safeParse(msg.request);
    const expiresAt = Date.parse(msg.expiresAt);
    if (!parsed.success || !(expiresAt > Date.now())) return;
    const request = parsed.data;
    const { document, principal } = request;
    const grant = life.grantFor(document.tabId);
    if (grant?.mode !== 'interactive' || grant.id !== request.grantId || grant.clientId !== principal.clientId ||
        grant.deviceId !== principal.deviceId || msg.policyVersion !== grant.policyVersion ||
        expiresAt > Date.parse(grant.expiresAt) || !(await checkDoc(document, request.origin)) ||
        port !== issuer || !currentHost(msg)) return;
    remember(seenApprovals, approvalId);
    approval = { request, approvalId, expiresAt, token: crypto.randomUUID(), issuer };
    approvalTimer = setTimeout(() => {
      if (approval && approval.expiresAt <= Date.now()) { clearApproval(); refresh(); }
    }, Math.min(2_147_483_647, expiresAt - Date.now()));
  } else if (type === 'host:check-reference' && validId(requestId)) {
    const parsed = DocumentRefSchema.safeParse(msg.document);
    const valid = parsed.success && typeof msg.origin === 'string' && await checkDoc(parsed.data, msg.origin);
    if (port === issuer && currentHost(msg)) {
      post('reference-status', { requestId, ...(valid ? { ok: true } : { ok: false, code: 'STALE_REF' }) });
    }
  }
  refresh();
}

async function ui(msg: Record<string, unknown>): Promise<unknown> {
  const { type, token, approved, space } = msg;
  if (type === 'browsen:panic') { await panic(); return true; }
  if (type === 'browsen:resume') return resume();
  if (type === 'browsen:close-space') {
    if (typeof space !== 'string' || !space.trim()) return false;
    await closeSpace(spaceName(space));
    refresh();
    return true;
  }
  const [tab] = await tabs.query({ active: true, currentWindow: true });
  const tabId = tab?.id;
  const grant = tabId === undefined ? undefined : life.grantFor(tabId);
  if (type === 'browsen:status') {
    const shortcuts = Object.fromEntries((await chrome.commands.getAll()).map(({ name, shortcut }) => [name, shortcut]));
    const entry = approvalFor(tabId);
    const pending = entry && entry.expiresAt > Date.now() ? entry : undefined;
    return {
      connected,
      panicked: !!panicId,
      runningCount: running.size,
      spaces: (await listSpaces().catch(() => [])).map(({ space, tabs }) => ({ space, count: tabs.length })),
      revoked: tabId !== undefined && life.requiresConsent(tabId),
      active: port && grant && activeTab(tab, grant) && debugged.has(grant.tabId) ? { color: clientColor(grant.clientId) } : undefined,
      offer: offer && offer.grant.tabId === tabId && activeTab(tab, offer.grant) ? {
        token: offer.token, origin: offer.grant.origin, mode: offer.grant.mode,
      } : undefined,
      approval: pending && pending.issuer === port
        ? { token: pending.token, origin: pending.request.origin, action: pending.request.action } : undefined,
      handover: handover?.tabId === tabId ? handover?.token : undefined,
      shortcuts,
    };
  }
  if (type === 'browsen:grant' && offer && offer.grant.tabId === tabId && token === offer.token) {
    const { grant: offered, issuer } = offer;
    offer = undefined;
    return startGrant(offered, issuer);
  }
  if (type === 'browsen:continue' && handover && handover.tabId === tabId && token === handover.token &&
      grant && debugged.has(grant.tabId) && activeTab(tab, grant)) {
    if (!post('handover-continued', { requestId: handover.requestId, grantId: grant.id })) return false;
    handover = undefined;
    refresh();
    return true;
  }
  const pending = type === 'browsen:decision' ? approvalFor(tabId) : undefined;
  if (pending && token === pending.token && typeof approved === 'boolean') {
    clearApproval();
    if (pending.expiresAt <= Date.now() || !(await checkDoc(pending.request.document, pending.request.origin)) ||
        port !== pending.issuer || pending.expiresAt <= Date.now()) return false;
    return post('approval-decision', { approvalId: pending.approvalId,
      approved, grantId: pending.request.grantId, document: pending.request.document });
  }
  return false;
}

runtime.onMessage.addListener((msg: unknown, sender, reply) => {
  if (sender.id !== runtime.id || !isRecord(msg)) return;
  if (sender.url === logUrl && msg.type === 'browsen:log') {
    const requestId = crypto.randomUUID();
    const finish = (result: unknown) => {
      clearTimeout(timer);
      logRequests.delete(requestId);
      reply(result);
    };
    const timer = setTimeout(() => finish(false), 5000);
    logRequests.set(requestId, finish);
    const { day, offset, image } = msg;
    if (!post('log', { requestId, day, offset, image })) finish(false);
    return true;
  }
  if (sender.url !== popupUrl || sender.tab) return;
  void (async () => {
    try {
      reply(msg.type === 'browsen:permission' ? await updatePermission(msg.level, true) :
        await (msg.type === 'browsen:panic' ? ui(msg) : serialize(() => ui(msg))));
    } catch { reply(false); }
  })();
  return true;
});

cdp.onDetach.addListener(({ tabId }, reason) => {
  if (tabId === undefined) return;
  if (recordingActive(tabId)) void discardRecording(tabId)?.catch(ignore);
  if (!debugged.has(tabId)) return;
  debugged.delete(tabId);
  scheduleRelease(tabId, reason);
});

cdp.onEvent.addListener(({ tabId }, method, params) => {
  if (tabId === undefined || method !== 'Runtime.bindingCalled' || !isRecord(params) ||
      params.name !== binding || params.payload !== 'persisted') return;
  scheduleNav(tabId, async () => {
    const context = contexts.get(tabId);
    if (!context || context.context !== params.executionContextId) return;
    const document = life.pageShow(tabId, 0, context.documentId, true);
    if (document) {
      clearApproval(tabId);
      announce(document);
    }
  });
});

function tabClosed(tabId: number): void {
  scheduleRelease(tabId, 'target_closed');
  schedule(async () => {
    if (blockedSites.delete(tabId)) await journal.remove(blockedSiteKey + tabId).catch(ignore);
    await forgetTab(tabId).catch(ignore);
  });
}
tabs.onRemoved.addListener(tabClosed);
tabs.onReplaced.addListener((_added, removed) => tabClosed(removed));
tabs.onUpdated.addListener((tabId, change) => {
  if (change.frozen || change.discarded) scheduleRelease(tabId);
});
tabs.onActivated.addListener(refresh);
watchOpenedTabs();
// Wakes the worker when the browser starts, so the connection to Browsen opens right away.
// Agent groups restored from the last browser session, or left before a reload of the extension
// (which clears ownership), belong to no running agent.
runtime.onStartup?.addListener(() => void releaseSpaces().catch(ignore));
runtime.onInstalled?.addListener(() => void releaseSpaces().catch(ignore));

webNav.onBeforeNavigate?.addListener(({ tabId, frameId, url }) => {
  if (frameId === 0 && blockedSiteOrigin(sitePolicy, url)) schedule(() => guardSiteNavigation(tabId, url, false));
});
webNav.onCommitted.addListener(({ tabId, frameId, documentId, url, documentLifecycle }) => {
  if (documentLifecycle !== 'active') return;
  if (frameId === 0) recordingNavigation(tabId, url);
  if (frameId === 0 && (hasSiteRules() || blockedSites.has(tabId))) schedule(() => guardSiteNavigation(tabId, url, true));
  // Another extension's frame in an agent tab would lock the debugger out of it.
  if (/^https?:/.test(url)) void isOwnedAgentTab(tabId).then(owned => owned ? guardForeignFrames(tabId, frameId) : 0).catch(ignore);
  const grant = life.grantFor(tabId) ?? starting.get(tabId);
  if (grant && frameId === 0 && originOf(url) !== grant.origin) {
    scheduleRelease(tabId);
    return;
  }
  scheduleNav(tabId, async () => {
    const grant = life.grantFor(tabId);
    if (!grant) return;
    changed(tabId, frameId, documentId);
    if (frameId === 0) {
      try { await observePageShow(tabId, documentId); } catch { await release(tabId); }
    }
  });
});

function sameDocument({ tabId, frameId, documentId, documentLifecycle, url }: chrome.webNavigation.WebNavigationFramedCallbackDetails): void {
  if (documentLifecycle === 'active') {
    if (frameId === 0) recordingNavigation(tabId, url);
    scheduleNav(tabId, async () => changed(tabId, frameId, documentId));
  }
}
webNav.onHistoryStateUpdated.addListener(sameDocument);
webNav.onReferenceFragmentUpdated.addListener(sameDocument);

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'panic-stop') { void panic().catch(ignore); return; }
  const tabId = tab?.id;
  if (command === 'pin-to-prompt' && tabId !== undefined) schedule(async () => {
    const grant = life.grantFor(tabId);
    if (grant && activeTab(tab, grant)) post('pin-to-prompt', { grantId: grant.id });
  });
});

// Page scripts serialized with toString keep their names as exports, so the store audit can run them from the minified worker.
export { readStateScripts } from './page-data.js';
export { resourceSnapshot } from './page-diagnostics.js';
export { hasLargeCanvas, LARGE_CANVAS_EXPRESSION } from './page-tree.js';
export { collectPageText, idleSample, IDLE_SAMPLE, PAGE_TEXT } from './run-steps.js';
