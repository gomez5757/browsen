import { send, setHandedOver, type TabSession } from './cdp-session.js';
import { showHandoverCard, type CardHandle } from './handover-card.js';
import { lookupRef } from './page-tree.js';
import { redactUrl } from './urls.js';
import { datedFileStem, safeFilePart } from '@browsen/core-protocol/extension';

export const HANDOVER_REASONS = ['sign_in', 'confirmation', 'browser_prompt', 'manual_step'] as const;
type HandoverReason = typeof HANDOVER_REASONS[number];

const handoverKeys: Record<HandoverReason, [key: string, fallback: string]> = {
  sign_in: ['handoverSignIn', 'Sign in, then click Done.'],
  confirmation: ['handoverConfirmation', 'Check the confirmation, then click Done.'],
  browser_prompt: ['handoverBrowserPrompt', 'Answer the browser prompt, then click Done.'],
  manual_step: ['handoverManualStep', 'Finish the manual step, then click Done.'],
};

const tr = (key: string, fallback: string) => chrome.i18n?.getMessage?.(key) || fallback;
const HANDOVER_PREFIX = 'browsen-handover-';
let pendingHandovers = 0;

/** Clears handover notifications left behind when the service worker restarted mid-wait. */
export async function clearStaleHandovers(): Promise<void> {
  const open = await chrome.notifications.getAll?.() ?? {};
  await Promise.all(Object.keys(open).filter(id => id.startsWith(HANDOVER_PREFIX)).map(id => chrome.notifications.clear(id)));
}

type HandoverStatus = 'done' | 'cancelled' | 'timeout' | 'ended';
interface ActiveHandover {
  tabId?: number;
  link?: string;
  approval?: boolean;
  // Set when the page left the sign-in pages, so `done` did not come from a click.
  auto?: boolean;
  settled: Promise<HandoverStatus>;
  resolve: (status: HandoverStatus) => void;
}
export type HandoverResult = {
  status: HandoverStatus | 'waiting'; tabId?: number; handoverId?: string; link?: string; auto?: true;
};

// Sign-in, SSO and second-factor pages, by host or path.
const AUTH_HOST = /^(?:auth|login|signin|sso|accounts?|id|idp)\./i;
const AUTH_PATH = /(?:^|[/_.=-])(?:log-?in|sign-?in|logon|auth|oauth2?|sso|saml|2fa|mfa|otp|totp|verify|verification|challenge|password|captcha)(?:$|[/_.?=&-])/i;
function isAuthUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    return AUTH_HOST.test(url.hostname) || AUTH_PATH.test(url.pathname + url.search);
  } catch { return false; }
}

/** A handover stays open across calls for at most this long, then ends as `timeout`. */
export const HANDOVER_TTL_MS = 15 * 60_000;
const LINK_MARK = '#browsen-handover=';
const handovers = new Map<string, ActiveHandover>();
// Answers that arrived while no call was waiting, kept until the agent asks again.
const finished = new Map<string, { status: HandoverStatus; tabId?: number; auto?: boolean; at: number }>();

/** Random lowercase letters: output redaction never mistakes them for card numbers or IDs. */
function letters(length: number): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), byte => String.fromCharCode(97 + (byte % 26))).join('');
}

/**
 * Asks the user to do a step by hand. With a tab it shows a card in the page (beside `point` when
 * given) and a notification, both with Done and Cancel. Each call waits at most `timeoutMs`: if the
 * user has not answered yet it returns `waiting` with `handoverId` and a `link` that brings the tab
 * to the front, and a later call with that `handoverId` keeps waiting.
 */
export async function handover(args: {
  tabId?: number;
  reason?: HandoverReason;
  message?: string;
  timeoutMs?: number;
  handoverId?: string;
  point?: { backendNodeId: number };
  signal?: AbortSignal | undefined;
  approval?: boolean;
  /** The agent ends its own handover, e.g. after reading that the user already signed in. */
  end?: boolean;
}): Promise<HandoverResult> {
  const started = Date.now();
  const timeoutMs = Math.min(110_000, Math.max(0, args.timeoutMs ?? 110_000));
  let handoverId = args.handoverId;
  let active = handoverId === undefined ? undefined : handovers.get(handoverId);
  if (handoverId !== undefined && !active) {
    for (const [key, entry] of finished) if (Date.now() - entry.at > HANDOVER_TTL_MS) finished.delete(key);
    const answer = finished.get(handoverId);
    if (!answer) throw new Error('HANDOVER_UNKNOWN');
    finished.delete(handoverId);
    return { status: answer.status, ...(answer.tabId === undefined ? {} : { tabId: answer.tabId }), ...(answer.auto ? { auto: true } : {}) };
  }
  if (args.end) {
    // A permission prompt is answered by the user only.
    if (!active || active.approval) throw new Error('HANDOVER_UNKNOWN');
    active.resolve('ended');
  }
  if (!active) {
    if (!args.reason) throw new Error('INVALID_REASON');
    handoverId = letters(16);
    active = await openHandover(handoverId, { ...args, reason: args.reason });
  }
  const { signal } = args;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const status = await Promise.race([
    active.settled,
    new Promise<'waiting' | 'timeout'>(resolve => {
      timer = setTimeout(() => resolve(args.approval ? 'timeout' : 'waiting'),
        args.approval ? Math.max(0, timeoutMs - (Date.now() - started)) : timeoutMs);
    }),
    // The panic stop or a cancelled call ends the handover itself.
    new Promise<'cancelled'>(resolve => {
      onAbort = () => resolve('cancelled');
      if (signal?.aborted) onAbort();
      else signal?.addEventListener('abort', onAbort, { once: true });
    }),
  ]).finally(() => {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  });
  if (status !== 'waiting') {
    // This call delivers the answer, so it is not kept for a later one.
    active.resolve(status);
    await active.settled;
    finished.delete(handoverId!);
  }
  const tab = active.tabId === undefined ? {} : { tabId: active.tabId };
  return status === 'waiting'
    ? { status, ...tab, handoverId: handoverId!, ...(active.link ? { link: active.link } : {}) }
    : { status, ...tab, ...(status === 'done' && active.auto ? { auto: true } : {}) };
}

async function openHandover(id: string, args: {
  tabId?: number; reason: HandoverReason; message?: string; point?: { backendNodeId: number }; approval?: boolean;
}): Promise<ActiveHandover> {
  const { tabId, reason, message, point, approval } = args;
  const { notifications, action, tabs } = chrome;
  if (await notifications.getPermissionLevel?.() === 'denied') throw new Error('NOTIFICATIONS_BLOCKED');
  if (tabId !== undefined && [...handovers.values()].some(other => other.tabId === tabId)) throw new Error('HANDOVER_ACTIVE');
  const notificationId = `${HANDOVER_PREFIX}${id}`;
  const { promise, resolve } = makeHandoverResult();
  let origin = '';
  let link: string | undefined;
  let startPath = '';
  const token = letters(24);
  if (tabId !== undefined) {
    let url: URL;
    try { url = new URL((await tabs.get(tabId)).url ?? ''); } catch { throw new Error('TAB_CLOSED'); }
    origin = url.origin;
    startPath = url.pathname + url.search;
    if (!approval && /^https?:$/.test(url.protocol)) link = `${url.origin}${url.pathname}${LINK_MARK}${token}`;
  }

  // Only on the user's click, and only the tab: the window is left where it is.
  async function focusTab(): Promise<void> {
    if (tabId === undefined) return;
    try {
      await tabs.update(tabId, { active: true });
    } catch {
      // The tab or window may have been closed while the notification was visible.
    }
  }
  function onClicked(clickedId: string): void {
    if (clickedId === notificationId) void focusTab();
  }
  function onButtonClicked(clickedId: string, button: number): void {
    if (clickedId !== notificationId) return;
    if (button === 0) resolve('done');
    if (button === 1) resolve('cancelled');
  }
  function onClosed(closedId: string, byUser: boolean): void {
    if (closedId === notificationId && byUser) resolve('cancelled');
  }
  function onRemoved(removedId: number): void {
    if (removedId === tabId) resolve('cancelled');
  }
  // Opening the link starts a new tab on the site: close it and show the waiting tab instead.
  function onBeforeNavigate(details: { tabId: number; frameId: number; url: string }): void {
    if (details.frameId !== 0 || details.tabId === tabId || !details.url.endsWith(`${LINK_MARK}${token}`)) return;
    void tabs.remove(details.tabId).catch(() => undefined);
    void focusTab();
  }
  // A sign-in ends by itself once the tab leaves the sign-in pages it went through.
  let sawAuth = false;
  function onPageChange(details: { tabId: number; frameId: number; url: string }): void {
    if (details.tabId !== tabId || details.frameId !== 0) return;
    if (isAuthUrl(details.url)) { sawAuth = true; return; }
    if (sawAuth && details.url.startsWith('http')) { active.auto = true; resolve('done'); }
  }
  const watchSignIn = reason === 'sign_in' && !approval && tabId !== undefined;

  pendingHandovers++;
  const ttl = setTimeout(() => resolve('timeout'), HANDOVER_TTL_MS);
  let card: CardHandle | undefined;
  let ended = false;
  const cleanup = async () => {
    ended = true;
    try {
      clearTimeout(ttl);
      handovers.delete(id);
      if (tabId !== undefined) setHandedOver(tabId, false);
      notifications.onClicked.removeListener(onClicked);
      notifications.onButtonClicked.removeListener(onButtonClicked);
      notifications.onClosed.removeListener(onClosed);
      tabs.onRemoved?.removeListener(onRemoved);
      chrome.webNavigation?.onBeforeNavigate.removeListener(onBeforeNavigate);
      chrome.webNavigation?.onCommitted?.removeListener(onPageChange);
      chrome.webNavigation?.onHistoryStateUpdated?.removeListener(onPageChange);
      await Promise.all([notifications.clear(notificationId), card?.close()]);
    } finally {
      if (--pendingHandovers === 0) await action.setBadgeText({ text: '' });
    }
  };
  const settled = promise.then(async status => {
    finished.set(id, { status, ...(tabId === undefined ? {} : { tabId }), ...(active.auto ? { auto: true } : {}), at: Date.now() });
    await cleanup().catch(() => undefined);
    return status;
  });
  const active: ActiveHandover = {
    ...(tabId !== undefined ? { tabId } : {}), ...(link ? { link } : {}), ...(approval ? { approval } : {}), settled, resolve,
  };
  handovers.set(id, active);
  if (tabId !== undefined) setHandedOver(tabId, true);
  try {
    notifications.onClicked.addListener(onClicked);
    notifications.onButtonClicked.addListener(onButtonClicked);
    notifications.onClosed.addListener(onClosed);
    tabs.onRemoved?.addListener(onRemoved);
    if (link) chrome.webNavigation?.onBeforeNavigate.addListener(onBeforeNavigate);
    if (watchSignIn) {
      sawAuth = isAuthUrl(`${origin}${startPath}`);
      chrome.webNavigation?.onCommitted?.addListener(onPageChange);
      chrome.webNavigation?.onHistoryStateUpdated?.addListener(onPageChange);
    }
    await action.setBadgeText({ text: '!' });
    // The agent's own words are labelled as such, so they cannot pass for a message from Browsen.
    const cleanMessage = message?.replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '');
    const agentText = !approval && cleanMessage ? `${tr('handoverAgentSays', 'Agent')}: ${cleanMessage}` : '';
    const title = approval ? tr('permissionTitle', '¿Permitir esta acción?') : tr('handoverTitle', 'Browsen needs your help');
    const text = approval ? cleanMessage ?? '' : tr(...handoverKeys[reason]);
    const done = approval ? tr('permissionAllow', 'Permitir') : tr('handoverDone', 'Done');
    const cancel = approval ? tr('permissionCancel', 'Cancelar') : tr('handoverCancel', 'Cancel');
    await notifications.create(notificationId, {
      type: 'basic',
      title,
      message: [text, agentText].filter(Boolean).join(' ').slice(0, 200),
      ...(origin ? { contextMessage: origin } : {}),
      iconUrl: '/icons/icon-128.png',
      requireInteraction: true,
      buttons: [{ title: done }, { title: cancel }],
    });
    if (tabId !== undefined && /^https?:/.test(origin)) {
      // The card is a convenience: the notification alone still works if the tab cannot host it.
      card = await showHandoverCard(tabId, {
        title, text, ...(agentText ? { agent: agentText.slice(0, 200) } : {}), origin, done, cancel,
      }, choice => resolve(choice === 'done' ? 'done' : 'cancelled'), point, approval).catch(() => undefined);
      // The user may have answered while the card was being drawn.
      if (ended) await card?.close();
    }
  } catch (error) {
    resolve('cancelled');
    await settled;
    throw error;
  }
  return active;
}

function makeHandoverResult() {
  type Status = HandoverStatus;
  let resolve!: (status: Status) => void;
  const promise = new Promise<Status>(done => { resolve = done; });
  return { promise, resolve };
}

function cleanDownloadUrl(url: string): string {
  // data: URLs carry the whole file and blob: URLs are meaningless outside the page.
  if (/^data:/i.test(url)) return 'data:';
  if (/^blob:/i.test(url)) return `blob:${url.slice(5).replace(/^(https?:\/\/[^/]+).*$/i, '$1')}`;
  return redactUrl(url.replace(/[?#].*$/, ''));
}

// Danger states where Chrome holds the file until the user decides.
const NEEDS_USER = new Set(['file', 'url', 'content', 'uncommon', 'host', 'unwanted', 'promptForScanning',
  'promptForLocalPasswordScanning', 'passwordProtected']);
const activeDownloadIds = new Set<number>();
const authorizedDownloadIds = new Set<number>();
const completedDownloadIds = new Set<number>();
let unassignedWatchers = 0;

function downloadResult(item: chrome.downloads.DownloadItem, folder?: string) {
  const filename = item.filename?.replace(/\\/g, '/') ?? '';
  const root = folder ? filename.lastIndexOf('/' + folder + '/') : -1;
  return {
    id: item.id,
    state: item.state,
    filename: filename.split('/').pop() ?? '',
    ...(root >= 0 && { path: filename.slice(root + 1) }),
    bytes: item.bytesReceived,
    mime: item.mime,
    url: cleanDownloadUrl(item.finalUrl || item.url),
    ...(item.error === undefined ? {} : { error: item.error }),
    ...(item.danger === undefined ? {} : { danger: item.danger }),
  };
}

type Naming = { tabId: number; frameId: string; folder: string; saveAs: unknown; nameContains: unknown;
  armed(): boolean; ignored: string[] };
type Determiner = Parameters<typeof chrome.downloads.onDeterminingFilename.addListener>[0];
const determiners = new Set<(item: chrome.downloads.DownloadItem) => string | undefined>();
const determineFilename: Determiner = (item, suggest) => {
  for (const determine of determiners) {
    const filename = determine(item);
    if (filename) { suggest({ filename, conflictAction: 'uniquify' }); return; }
  }
  suggest();
};

export async function watchDownload(args: {
  downloadId?: number;
  urlContains?: string;
  origin?: string;
  timeoutMs?: number;
  /** 'new' only accepts downloads that start after the call (used right before a click). */
  since?: 'new' | 'recent';
  onlyAuthorized?: boolean;
  signal?: AbortSignal;
  naming?: Naming;
}): Promise<ReturnType<typeof downloadResult>> {
  const { downloadId, urlContains, origin, signal, naming } = args;
  if (args.onlyAuthorized && downloadId !== undefined && !authorizedDownloadIds.has(downloadId)) {
    throw new Error('DOWNLOAD_NOT_AUTHORIZED');
  }
  const onlyNew = args.since === 'new';
  const started = Date.now();
  const earliest = started - 60_000;
  const timeoutMs = Math.min(110_000, Math.max(1_000, args.timeoutMs ?? 60_000));
  const downloads = chrome.downloads;
  let selectedId = downloadId;
  const unassigned = downloadId === undefined;
  if (unassigned) unassignedWatchers++;

  function matchesUrl(item: chrome.downloads.DownloadItem): boolean {
    if (origin && (!URL.canParse(item.url) || new URL(item.url).origin !== origin)) return false;
    // Sites like WhatsApp download from blob: URLs, so the file name is the only useful match.
    return !urlContains || item.url.includes(urlContains) || !!item.finalUrl?.includes(urlContains) ||
      !!item.filename?.split(/[\\/]/).pop()?.includes(urlContains);
  }

  function eligible(item: chrome.downloads.DownloadItem): boolean {
    if (naming) return false;
    if (activeDownloadIds.has(item.id) || completedDownloadIds.has(item.id)) return false;
    const start = Date.parse(item.startTime);
    return matchesUrl(item) && (onlyNew ? start >= started : start >= earliest && authorizedDownloadIds.has(item.id));
  }

  return new Promise<ReturnType<typeof downloadResult>>((resolve, reject) => {
    let finished = false;
    let latest: chrome.downloads.DownloadItem | undefined;
    let pendingUrl: string | undefined;
    const startedHere = new Set<number>();

    function onDebugger(source: chrome.debugger.DebuggerSession, method: string, params?: object) {
      if (method !== 'Page.downloadWillBegin' || !naming) return;
      const event = params as { frameId?: string; url?: string } | undefined;
      pendingUrl = source.tabId === naming.tabId && event?.frameId === naming.frameId && naming.armed()
        ? event.url : undefined;
    }

    function determine(item: chrome.downloads.DownloadItem): string | undefined {
      if (!naming || !startedHere.delete(item.id)) return;
      const original = item.filename.split(/[\\/]/).pop() || 'download';
      if (selectedId !== undefined || !matchesUrl(item) ||
          (typeof naming.nameContains === 'string' && !original.includes(naming.nameContains))) {
        if (naming.ignored.length < 20) naming.ignored.push(original);
        return;
      }
      const dot = original.lastIndexOf('.');
      const extension = dot > 0 ? '.' + safeFilePart(original.slice(dot + 1), 'file', 90) : '';
      const requested = typeof naming.saveAs === 'string' && naming.saveAs.trim() || original;
      const stem = extension && requested.toLowerCase().endsWith(extension.toLowerCase())
        ? requested.slice(0, -extension.length) : requested;
      observe(item);
      return naming.folder + '/' + datedFileStem(stem, extension) + extension;
    }

    function cleanup(): void {
      finished = true;
      if (unassigned) {
        if (selectedId !== undefined) {
          activeDownloadIds.delete(selectedId);
          completedDownloadIds.add(selectedId);
        }
        // A concurrent observer's search may return after this one has finished.
        if (--unassignedWatchers === 0) completedDownloadIds.clear();
      }
      clearTimeout(timer);
      downloads.onCreated.removeListener(onCreated);
      downloads.onChanged.removeListener(onChanged);
      if (naming) {
        chrome.debugger.onEvent.removeListener(onDebugger);
        determiners.delete(determine);
        if (!determiners.size) downloads.onDeterminingFilename.removeListener(determineFilename);
      }
      signal?.removeEventListener('abort', onAbort);
    }
    function onAbort(): void { fail(new Error('CANCELLED')); }

    function finish(item?: chrome.downloads.DownloadItem): void {
      if (!item) { fail(new Error('DOWNLOAD_NOT_FOUND')); return; }
      const result = downloadResult(item, naming?.folder);
      cleanup();
      resolve(result);
    }

    function fail(error: unknown): void {
      if (finished) return;
      cleanup();
      reject(error);
    }

    function observe(item: chrome.downloads.DownloadItem): void {
      if (finished || (selectedId !== undefined && selectedId !== item.id)) return;
      if (selectedId === undefined) {
        if (activeDownloadIds.has(item.id) || completedDownloadIds.has(item.id)) return;
        activeDownloadIds.add(item.id);
        if (onlyNew && !authorizedDownloadIds.has(item.id)) {
          authorizedDownloadIds.add(item.id);
          if (authorizedDownloadIds.size > 500) authorizedDownloadIds.delete(authorizedDownloadIds.values().next().value!);
        }
      }
      selectedId = item.id;
      latest = item;
      if (item.state === 'in_progress' && item.danger && NEEDS_USER.has(item.danger)) {
        fail(Object.assign(new Error('DOWNLOAD_NEEDS_USER'), { detail: downloadResult(item, naming?.folder) }));
      } else if (item.state !== 'in_progress') finish(item);
    }

    function onCreated(item: chrome.downloads.DownloadItem): void {
      if (naming) {
        // Chromium announces the tab's CDP event immediately before onCreated for the same item.
        if (pendingUrl && (pendingUrl === item.finalUrl || pendingUrl === item.url)) startedHere.add(item.id);
        pendingUrl = undefined;
        return;
      }
      // A blob: download has no file name yet here; onChanged matches it once the name is known.
      try {
        if (selectedId === undefined ? eligible(item) : selectedId === item.id) observe(item);
      } catch (error) {
        fail(error);
      }
    }

    async function onChanged(delta: chrome.downloads.DownloadDelta): Promise<void> {
      try {
        if (finished) return;
        const possibleRedirect = selectedId === undefined && urlContains &&
          (delta.finalUrl?.current?.includes(urlContains) || delta.filename?.current?.includes(urlContains));
        if (selectedId !== delta.id && !possibleRedirect) return;
        const [item] = await downloads.search({ id: delta.id });
        if (!finished && item && (selectedId === delta.id || eligible(item))) observe(item);
      } catch (error) {
        fail(error);
      }
    }

    async function scan(atTimeout: boolean): Promise<void> {
      const id = selectedId;
      try {
        const items = await downloads.search(id === undefined
          ? { startedAfter: new Date(earliest).toISOString(), orderBy: ['-startTime'], limit: 0 }
          : { id });
        if (finished) return;
        const item = selectedId === undefined
          ? items.find(eligible)
          : items.find(candidate => candidate.id === selectedId);
        if (item) observe(item);
        if (atTimeout && !finished) {
          // A download can be selected while the deadline search is in flight.
          if (selectedId !== undefined && selectedId !== id && !item) await scan(true);
          else finish(latest);
        }
      } catch (error) {
        fail(error);
      }
    }

    const timer = setTimeout(() => void scan(true), timeoutMs);
    try {
      signal?.addEventListener('abort', onAbort);
      if (signal?.aborted) { onAbort(); return; }
      downloads.onCreated.addListener(onCreated);
      downloads.onChanged.addListener(onChanged);
      if (naming) {
        chrome.debugger.onEvent.addListener(onDebugger);
        if (!determiners.size) downloads.onDeterminingFilename.addListener(determineFilename);
        determiners.add(determine);
      } else void scan(false);
    } catch (error) {
      fail(error);
    }
  });
}

export async function setFileInput(session: TabSession, ref: string, paths: string[]): Promise<{ files: number }> {
  const { frameKey, backendNodeId } = lookupRef(session.tabId, ref);
  const target = session.target(frameKey);
  const { node } = await send<{ node: { nodeName: string; attributes?: string[] } }>(
    target, 'DOM.describeNode', { backendNodeId },
  ).catch(() => { throw new Error('REF_STALE'); });
  const attributes = new Map<string, string>();
  const pairs = node.attributes ?? [];
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    attributes.set(pairs[i]!.toLowerCase(), pairs[i + 1]!);
  }
  if (node.nodeName.toLowerCase() !== 'input' || attributes.get('type')?.toLowerCase() !== 'file') {
    throw new Error('NOT_FILE_INPUT');
  }
  if (paths.length > 1 && !attributes.has('multiple')) throw new Error('NOT_MULTIPLE');
  session.check();
  await send(target, 'DOM.setFileInputFiles', { files: paths, backendNodeId });
  return { files: paths.length };
}
