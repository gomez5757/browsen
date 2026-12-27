import { glowEnd, glowForget, glowStart } from './activity-glow.js';
import { guardForeignFrames } from './foreign-frames.js';
import type { PdfPayload } from './page-pdf.js';
import type { CollectChunk } from './page-network.js';

export type Target = chrome.debugger.DebuggerSession;

export interface TabAuthorizationTarget {
  origin?: string;
  frameId?: number;
  documentId?: string;
  generation?: number;
}

export interface LiveExecContext {
  ownerId?: string;
  /** Tabs whose debugger attachment belongs to someone else, so it is reused and never detached. Tests only. */
  attachedTabs?: Set<number>;
  /** Aborted by the panic stop or when the daemon gives up on the request. */
  signal?: AbortSignal;
  /** Epoch ms after which no new work may start: the daemon has already answered by then. */
  deadline?: number;
  /** Optional tab-access gate supplied by the service worker (owned agent tabs or active verified Grant). */
  auth?: (tabId: number, access: 'read' | 'write', target?: TabAuthorizationTarget) => Promise<void>;
  onTab?: (tabId: number, on?: boolean) => void;
  sendPdf?: (step: number, pdf: PdfPayload | { on: boolean }) => boolean;
  sendCollect?: (chunk: CollectChunk) => boolean;
  okSite?: (url: string) => void;
  noNew?: boolean;
  /** Optional filter for tabs.list / tab lookup supplied by the service worker. */
  onlyMine?: (tabs: chrome.tabs.Tab[]) => Promise<chrome.tabs.Tab[]>;
}

export interface FrameSession {
  sessionId: string;
  targetId: string;
  url: string;
}

export interface TabSession {
  ownerId?: string | undefined;
  tabId: number;
  root: Target;
  attachedExternally?: boolean;
  /** Out-of-process iframes (other sites), keyed by targetId. */
  children: Map<string, FrameSession>;
  target(fk: string): Target;
  /** Throws when the request was cancelled or its time is up. */
  check(): void;
  /** Milliseconds left before the deadline (Infinity without one). */
  left(): number;
  signal?: AbortSignal;
  /** Network requests in flight with their start time (only counted after trackNetwork). */
  reqs: Map<string, number>;
  netOn: boolean;
  /** True while the main frame is loading a new document (only after trackLoading). */
  loading: boolean;
  onDlg?: { action: 'accept' | 'dismiss'; promptText?: string; refuse?: (message: string) => boolean };
  keepsDraft?: boolean;
  dlg?: { type: string; message: string; handled: 'accept' | 'dismiss' };
  /** Chrome is putting this tab in front only to ask whether to leave the page. */
  leaving?: boolean;
  popup?: { type: string; message: string; refused?: true; away?: true };
  /** Data of an HTML5 drag that Chrome handed over while drags are intercepted. */
  dragData?: unknown;
  /** Mouse buttons held by a do:"mouse" down step, released when the run ends. */
  heldButtons?: number;
  onPopup?: () => void;
  dlgOn?: boolean;
  pageTracked?: boolean;
  pend?: Promise<void>;
  navs?: number;
  /** For an element of a batch: which one it is, and how to tell that its approval opened or ended. */
  item?: string; ask?: (on: boolean) => void;
  lastLoaderId?: string;
}

export function mp<K, V>() { return new Map<K, V>(); }
export function st<T>(v?: Iterable<T>) { return new Set<T>(v); }
export function pr<T>(f: (resolve: (v: T) => void, reject: (e?: unknown) => void) => void) { return new Promise<T>(f); }
export const b64Len = (s: string) => ((s.length * 3) >>> 2) - (s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0);
const fromB64 = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array<ArrayBuffer> }).fromBase64;
const setFromB64 = (Uint8Array.prototype as unknown as { setFromBase64?: (s: string) => { written: number } }).setFromBase64;
export function b64Decode(b64: string, pad = 0): Uint8Array<ArrayBuffer> {
  if (!pad && fromB64) return fromB64(b64);
  if (setFromB64) {
    const len = b64Len(b64), p = new Uint8Array(pad + len), { written } = setFromB64.call(p.subarray(pad), b64);
    return written === len ? p : p.subarray(0, pad + written);
  }
  const bin = atob(b64), p = new Uint8Array(pad + bin.length);
  for (let i = 0; i < bin.length; i++) p[pad + i] = bin.charCodeAt(i);
  return p;
}
const childSessions = mp<number, Map<string, FrameSession>>(), sessionsByTab = mp<number, TabSession>(), pendingAttach = mp<number, Set<Promise<unknown>>>();
const tabLocks = mp<number, Promise<unknown>>(), tempAttached = st<number>(), tempDetaching = mp<number, Promise<void>>();
let listening = false;

export const enc = new TextEncoder(), jStr = JSON.stringify, jParse = JSON.parse, isArr = Array.isArray, isFin = Number.isFinite;
export const entries = Object.entries, fromEntries = Object.fromEntries, hasOwn = Object.hasOwn, assign = Object.assign, keys = Object.keys, encUri = encodeURIComponent;
export const { min, max, round, floor, trunc } = Math;
export const res = Promise.resolve.bind(Promise) as typeof Promise.resolve, race = Promise.race.bind(Promise) as typeof Promise.race;
export const parseUrl = (raw: string) => URL.parse(raw);
export const timer = (fn: () => void, ms?: number) => setTimeout(fn, ms);
export const cTabs = () => chrome.tabs, cDbg = () => chrome.debugger;
export const RT_EVAL = 'Runtime.evaluate', RT_CALL = 'Runtime.callFunctionOn', RT_PROPS = 'Runtime.getProperties', RT_BIND = 'Runtime.bindingCalled', NET_REQ = 'Network.requestWillBeSent', NET_RESP = 'Network.responseReceived', NET_FIN = 'Network.loadingFinished', NET_FAIL = 'Network.loadingFailed';
export const DOM_DESC = 'DOM.describeNode', DOM_BOX = 'DOM.getBoxModel', DOM_QUAD = 'DOM.getContentQuads', DOM_SCR = 'DOM.scrollIntoViewIfNeeded', DOM_DOC = 'DOM.getDocument';
export const PG_ADD_DOC = 'Page.addScriptToEvaluateOnNewDocument', PG_REM_DOC = 'Page.removeScriptToEvaluateOnNewDocument', PG_DLG = 'Page.handleJavaScriptDialog', PG_DLG_OPEN = 'Page.javascriptDialogOpening', PG_LIFE = 'Page.setWebLifecycleState', PG_NAV = 'Page.getNavigationHistory', PG_SHOT = 'Page.captureScreenshot', PG_DL = 'Page.downloadWillBegin', PG_STOP_CAST = 'Page.stopScreencast';
export const PF_EN = 'Performance.enable', PF_DIS = 'Performance.disable', PF_MET = 'Performance.getMetrics', TGT_ATT = 'Target.attachedToTarget';
export const INP_MOUSE = 'Input.dispatchMouseEvent', INP_KEY = 'Input.dispatchKeyEvent', INP_TXT = 'Input.insertText', INP_DRAG = 'Input.dispatchDragEvent';
export const EM_SET_DEV = 'Emulation.setDeviceMetricsOverride', EM_CLR_DEV = 'Emulation.clearDeviceMetricsOverride';
export const ICON_128 = '/icons/icon-128.png', S_WR = 'write' as const, S_ACC = 'accept' as const, S_ACT = 'active' as const, S_NAV = 'navigated' as const;
export const E_DEADLINE = 'RUN_DEADLINE', E_AUTH = 'TAB_NOT_AUTHORIZED', E_CHG = 'APPROVAL_TARGET_CHANGED', E_UNSUP = 'UNSUPPORTED_CAPABILITY', E_EVAL = 'EVALUATE_FAILED', E_CANCEL = 'CANCELLED', E_ORIGIN = 'ORIGIN_CHANGED', E_HAND = 'HANDOVER_IN_PROGRESS', E_NOMATCH = 'FIND_NO_MATCH', E_STALE = 'STALE_REF', E_NAV = 'NAVIGATION_FAILED', BLANK = 'about:blank', E_SITE = 'SITE_BLOCKED:', DONE = 'complete', E_CLOSED = 'TAB_CLOSED', E_FOCUS = 'FOCUS_CHANGED', E_DENIED = 'ACTION_NOT_ALLOWED', E_DOC = 'DOCUMENT_CHANGED', E_INV = 'INVALID_REQUEST', E_VIS = 'NOT_VISIBLE', E_WAIT = 'WAIT_TIMEOUT', E_FOC_FR = 'FOCUS_IN_FRAME', E_WORLD = 'ISOLATED_WORLD_UNAVAILABLE', E_MORE_DEL = 'MORE_CONTROL_DELICATE';
export const nop = (): undefined => undefined;
export const quiet = <T>(p?: Promise<T>): Promise<T | undefined> => p ? p.catch(nop) : res(undefined);
export const isStr = (v: unknown): v is string => typeof v === 'string';
export const nonEmpty = (v: unknown): v is string => isStr(v) && !!v;
export const isBool = (v: unknown): v is boolean => typeof v === 'boolean';
export const isNum = (v: unknown): v is number => typeof v === 'number';
export const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
export const errMsg = (e: unknown) => e instanceof Error ? e.message : '';
export const normSp = (s: string) => s.replace(/\s+/g, ' ').trim();
export const fold = (s: string) => s.normalize('NFD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase();
export const errStr = (e: unknown) => e instanceof Error ? e.message : String(e);
export const isErr = (e: unknown, msg: string) => e instanceof Error && e.message === msg;
export const ch = () => globalThis.chrome;
export const now = () => Date.now();
export const stopTimer = (t?: ReturnType<typeof setTimeout>) => clearTimeout(t);
export const all = Promise.all.bind(Promise) as typeof Promise.all;
export const uuid = () => crypto.randomUUID();
export const getTab = (id: number) => quiet(ch()?.tabs?.get?.(id));
export const tabUrl = (t?: chrome.tabs.Tab) => t?.pendingUrl ?? t?.url ?? '';
export const clamp = (v: unknown, lo: number, hi: number, fb: number) => isNum(v) && !Number.isNaN(v) ? clampNumber(trunc(v), lo, hi) : fb;
export function onAbort(signal: AbortSignal | undefined, fn: () => void): () => void {
  if (!signal) return nop;
  if (signal.aborted) { fn(); return nop; }
  signal.addEventListener('abort', fn, { once: true });
  return () => signal.removeEventListener('abort', fn);
}
export function toggleListeners(pairs: readonly (readonly [ { addListener?: Function; removeListener?: Function } | undefined, Function ])[], on: boolean): void {
  const m = on ? 'addListener' : 'removeListener';
  for (const [ev, fn] of pairs) ev?.[m]?.(fn);
}

export function storageCache<T>(area: 'local' | 'session', key: string, norm: (raw: unknown) => T) {
  const cache = new WeakMap<object, T>(), watched = new WeakSet<object>();
  const watch = (st: object) => {
    const ev = ch()?.storage?.onChanged;
    if (!ev?.addListener) return false;
    if (!watched.has(ev)) {
      watched.add(ev);
      ev.addListener((changes, a) => {
        if (a === area && key in changes) cache.set(st, norm(changes[key]?.newValue));
      });
    }
    return true;
  };
  return {
    peek: () => { const st = ch()?.storage?.[area]; return st ? cache.get(st) : undefined; },
    set: (st: object, val: T) => cache.set(st, val),
    async read(st: chrome.storage.StorageArea | undefined = ch()?.storage?.[area]): Promise<T> {
      if (!st?.get) return norm(undefined);
      const ok = watch(st);
      if (ok) { const hit = cache.get(st); if (hit !== undefined) return hit; }
      const val = norm((await st.get(key))?.[key]);
      if (ok) cache.set(st, val);
      return val;
    },
  };
}

export function fail(code: string, detail?: Record<string, unknown>): never {
  const error = new Error(code);
  throw detail ? assign(error, { detail }) : error;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !isArr(value);
}

export function urlOrigin(raw: string | undefined): string | undefined {
  return raw ? parseUrl(raw)?.origin : undefined;
}

export function send<T = unknown>(target: Target, method: string, params?: Record<string, unknown>): Promise<T> {
  return cDbg().sendCommand(target, method, params) as Promise<T>;
}
export const sendQ = (t: Target, m: string, p?: Record<string, unknown>) => quiet(send(t, m, p));
export const sendNode = <T = unknown>(t: Target, m: string, backendNodeId: number, extra?: Record<string, unknown>) => send<T>(t, m, { backendNodeId, ...extra });
export const unsupported = (e: unknown) => /-32601|wasn't found|method not found|unsupported|not supported/i.test(String(e));
export const setFocus = (tabId: number, enabled: boolean) => sendQ({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled });
export const layoutMetrics = <T = unknown>(t: Target) => send<T>(t, 'Page.getLayoutMetrics');

type Frame = { id: string; url: string; parentId?: string; urlFragment?: string; securityOrigin?: string; loaderId?: string };
export type FrameTree = { frame: Frame; childFrames?: FrameTree[] };
type FrameTarget = { frame: Frame; target: Target; fk: string };
type TargetTree = { t: FrameTree; g: Target; k: string };

let siteBlocked: (url: string) => unknown = nop;
export const gateFrames = (blocked: typeof siteBlocked) => { siteBlocked = blocked; };
/** A site the user blocked stays out of reach inside another page too: its frames are neither read nor found. */
export async function frameTree(target: Target): Promise<FrameTree> {
  const open = (t: FrameTree): FrameTree => ({ ...t, ...(t.childFrames && { childFrames: t.childFrames.filter(c => !siteBlocked(c.frame.url)).map(open) }) });
  const { frameTree: tree } = await send<{ frameTree: FrameTree }>(target, 'Page.getFrameTree');
  const blocked = siteBlocked(tree.frame.url);
  if (blocked) fail(E_SITE + blocked);
  return open(tree);
}

export async function isolatedWorld(target: Target, frameId: string, worldName = 'browsen-read'): Promise<number> {
  return (await send<{ executionContextId: number }>(target, 'Page.createIsolatedWorld', { frameId, worldName })).executionContextId;
}

export function pageFunction(fn: ((...args: never[]) => unknown) | string, ...helpers: string[]): string {
  return 'function(...a){return(' + fn + ').call(this,' + helpers + ',...a)}';
}

export async function dataEval<T>(target: Target, params: Record<string, unknown>): Promise<T> {
  const res = await send<RuntimeResult<T>>(target, RT_EVAL, { ...params, returnByValue: true });
  if (res?.exceptionDetails) {
    const { exception, text } = res.exceptionDetails;
    fail(`${exception?.description ?? exception?.value ?? text ?? E_EVAL}`.split('\n')[0]!.slice(0, 200));
  }
  return res?.result?.value as T;
}

export function pageCall(fn: string, ...args: unknown[]): string {
  return '(' + fn + ')(' + args.map(a => jStr(a)) + ')';
}

export function clampNumber(value: number, lo: number, hi: number): number {
  return min(hi, max(lo, value));
}

type RuntimeResult<T> = { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string; value?: string } } };
type RuntimeArgument = { value: unknown } | { objectId: string };

export function callPage<T>(
  target: Target, receiver: { objectId: string } | { executionContextId: number },
  functionDeclaration: string, args: RuntimeArgument[], awaitPromise = false,
): Promise<RuntimeResult<T>> {
  return send(target, RT_CALL, {
    ...receiver, functionDeclaration, returnByValue: true, arguments: args, ...(awaitPromise && { awaitPromise }),
  });
}

export async function domObject(target: Target, backendNodeId: number, executionContextId?: number, objectGroup?: string) {
  const { object } = await sendNode<{ object?: { objectId?: string } }>(target, 'DOM.resolveNode', backendNodeId, {
    ...(executionContextId !== undefined && { executionContextId }), ...(objectGroup !== undefined && { objectGroup }),
  });
  return object?.objectId;
}

export const releaseObject = (target: Target, objectId: string): Promise<void> => sendQ(target, 'Runtime.releaseObject', { objectId }).then(nop);
export const releaseGroup = (target: Target, objectGroup: string) => sendQ(target, 'Runtime.releaseObjectGroup', { objectGroup });
export async function bindWorld(root: Target, worldName: string, name: string, source: string, before?: () => Promise<unknown>): Promise<string> {
  // Without the page domain, new documents never get the script.
  await all([send(root, 'Runtime.enable'), send(root, PG_EN)]);
  await send(root, 'Runtime.addBinding', { name, executionContextName: worldName });
  await before?.();
  return (await send<{ identifier: string }>(root, PG_ADD_DOC, { source, worldName, runImmediately: true })).identifier;
}
export const unbindWorld = (root: Target, name: string, id?: string) =>
  all([id && sendQ(root, PG_REM_DOC, { identifier: id }), sendQ(root, 'Runtime.removeBinding', { name })]);

export async function interruptible<T>(
  signal: AbortSignal | undefined, run: () => Promise<T>,
  deadline?: Pick<TabSession, 'left'> & { stop(): void },
): Promise<T> {
  if (!signal && !deadline) return run();
  return bounded(run(), { signal, deadline: deadline ? now() + deadline.left() : undefined, onStop: deadline?.stop }, !!deadline);
}

export async function listTabFrames(
  tab: TabSession, limit = Infinity,
  { root, order }: { root?: FrameTree; order?: 'timings' | 'snapshot' } = {},
): Promise<FrameTarget[]> {
  const grouped = order !== undefined, snapshot = order === 'snapshot';
  const tree = root ?? await (grouped ? quiet(frameTree(tab.root)) : frameTree(tab.root));
  const frames: FrameTarget[] = [], seen = st<string>(), targets = mp<string, TargetTree>(), byParent = mp<string, TargetTree[]>();

  function visit(tree: FrameTree, target: Target, fk: string, snapshotRoot = false): void {
    if (frames.length >= limit) return;
    const remote = targets.get(tree.frame.id);
    if (remote) ({ t: tree, g: target, k: fk } = remote);
    const { frame, childFrames } = tree;
    if (!snapshotRoot && frame.id !== fk && tab.children.has(frame.id) && (grouped || (root && !remote))) {
      if (snapshot) return;
    } else {
      if (seen.has(frame.id)) return;
      seen.add(frame.id);
      frames.push({ frame, target, fk });
    }
    for (const child of childFrames ?? []) visit(child, target, fk);
    for (const child of byParent.get(frame.id) ?? []) visit(child.t, child.g, child.k);
  }

  if (grouped && tree) {
    if (snapshot) for (const child of tree.childFrames ?? []) visit(child, tab.root, '');
    else visit(tree, tab.root, '');
  }
  if (snapshot || root) tab.check();
  const maxChildren = grouped ? max(0, limit - frames.length) : limit;
  const fetched = (await all([...tab.children.keys()].slice(0, maxChildren).map(async k => {
    try {
      const g = tab.target(k), t = await quiet(frameTree(g));
      if (t) return { t, g, k };
      if (snapshot) return { t: { frame: { id: k, url: '' } }, g, k };
    } catch { /* Detached. */ }
  }))).filter((c): c is TargetTree => !!c);
  if (grouped) {
    for (const c of fetched) visit(c.t, c.g, c.k, snapshot);
  } else if (tree) {
    for (const c of fetched) {
      targets.set(c.k, c);
      targets.set(c.t.frame.id, c);
      const pid = c.t.frame.parentId;
      if (pid) { const list = byParent.get(pid); if (list) list.push(c); else byParent.set(pid, [c]); }
    }
    visit(tree, tab.root, '');
    for (const c of fetched) visit(c.t, c.g, c.k);
  }
  return frames;
}

export function checkContext(ctx?: Pick<LiveExecContext, 'signal' | 'deadline'>): void {
  if (ctx?.signal?.aborted) fail(E_CANCEL);
  if (ctx?.deadline !== undefined && now() >= ctx.deadline) fail(E_DEADLINE);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return pr(resolve => {
    let off: () => void = nop;
    const t = timer(() => { off(); resolve(); }, ms);
    off = onAbort(signal, () => { stopTimer(t); resolve(); });
  });
}

const SESSION_SETUP_MS = 12_000;

async function bounded<T>(
  work: Promise<T>,
  ctx?: { signal?: AbortSignal | undefined; deadline?: number | undefined; onStop?: (() => void) | undefined },
  stopFirst = false,
): Promise<T> {
  const { signal, deadline, onStop } = ctx ?? {};
  let t: ReturnType<typeof setTimeout> | undefined, off: () => void = nop;
  try {
    const stopped = pr<never>((_, reject) => {
      const stop = (code: string) => { reject(new Error(code)); onStop?.(); };
      off = onAbort(signal, () => stop(E_CANCEL));
      if (deadline !== undefined) {
        const wait = deadline - now();
        if (wait <= 0) stop(E_DEADLINE);
        else if (wait <= 0x7fffffff) t = timer(() => stop(E_DEADLINE), wait);
      }
    });
    return await race(stopFirst ? [stopped, work] : [work, stopped]);
  } finally {
    stopTimer(t);
    off();
  }
}

let lingerMs = 20_000;
const lingering = mp<number, ReturnType<typeof setTimeout>>();
export function setDebuggerLinger(ms: number): void { lingerMs = ms; }
const detachTab = (tabId: number) => cDbg().detach({ tabId });

function clearLinger(tabId: number): boolean {
  const t = lingering.get(tabId);
  if (t === undefined) return false;
  stopTimer(t);
  lingering.delete(tabId);
  return true;
}

function linger(tabId: number): void {
  stopTimer(lingering.get(tabId));
  lingering.set(tabId, timer(() => {
    lingering.delete(tabId);
    void quiet(lockTab(tabId, () => lingering.has(tabId) ? res() : detachTemporary(tabId)));
  }, lingerMs));
}

const takeLinger = (tabId: number) => clearLinger(tabId) && tempAttached.has(tabId) && !tempDetaching.has(tabId);

async function detachTemporary(tabId: number): Promise<void> {
  glowForget(tabId);
  clearLinger(tabId);
  if (!tempAttached.has(tabId)) return;
  const pending = tempDetaching.get(tabId);
  if (pending) return pending;
  const detaching = detachTab(tabId).then(() => {
    if (tempDetaching.get(tabId) === detaching) tempAttached.delete(tabId);
  }).finally(() => {
    if (tempDetaching.get(tabId) === detaching) tempDetaching.delete(tabId);
  });
  tempDetaching.set(tabId, detaching);
  return detaching;
}

export async function abortAllSessions(tabId?: number): Promise<void> {
  await quiet(bounded(Promise.allSettled((tabId === undefined ? [...tempAttached] : [tabId]).map(detachTemporary)), { deadline: now() + 1500 }));
}

function track(tabId: number, work: Promise<unknown>): void {
  const set = pendingAttach.get(tabId) ?? st();
  pendingAttach.set(tabId, set);
  const done = quiet(work).finally(() => {
    set.delete(done);
    if (!set.size && pendingAttach.get(tabId) === set) pendingAttach.delete(tabId);
  });
  set.add(done);
}

const openTab = (t: TabSession) => t.children;
const PG_EN = 'Page.enable', NET_EN = 'Network.enable';
const autoAttach = (target: Target, on = true) => send(target, 'Target.setAutoAttach', { autoAttach: on, waitForDebuggerOnStart: false, flatten: true });
type DebuggerListener = Parameters<typeof chrome.debugger.onEvent.addListener>[0];
export const onDebugger = (listener: DebuggerListener) => cDbg().onEvent.addListener(listener);
export const offDebugger = (listener: DebuggerListener) => cDbg().onEvent.removeListener(listener);
const enablePage = (session: TabSession, target: Target) => (session.pageTracked = true, sendQ(target, PG_EN));

function listen(): void {
  if (listening) return;
  listening = true;
  onDebugger((source, method, params) => {
    const tabId = source.tabId;
    if (tabId === undefined || typeof params !== 'object' || params === null) return;
    const p = params as {
      sessionId?: string; requestId?: string; type?: string; frameId?: string;
      message?: string; loaderId?: string; frame?: { id: string; loaderId?: string };
      targetInfo?: { type?: string; targetId?: string; url?: string };
    };
    const session = sessionsByTab.get(tabId);
    if (session) {
      const key = `${source.sessionId ?? ''}:${p.requestId ?? ''}`;
      if (method === NET_REQ && p.type !== 'WebSocket' && p.type !== 'EventSource') session.reqs.set(key, now());
      else if (method === NET_FIN || method === NET_FAIL) session.reqs.delete(key);
      else if (method === 'Input.dragIntercepted') session.dragData = (params as { data?: unknown }).data;
      else if (method === PG_DLG_OPEN && session.dlgOn) {
        const target = source.sessionId ? { tabId, sessionId: source.sessionId } : session.root;
        const dialog = { type: String(p.type ?? 'alert'), message: String(p.message ?? '') }, unload = dialog.type === 'beforeunload';
        // What the user typed in a tab they shared is not the agent's to drop, whatever the step that leaves.
        const policy = unload && session.keepsDraft && session.onDlg?.action === S_ACC ? undefined : session.onDlg, acc = policy?.action === S_ACC;
        if (unload) session.leaving = true;
        const refused = acc && !!policy.refuse?.(dialog.message);
        const handling = sendQ(target, PG_DLG, {
          accept: acc && !refused, ...(policy?.promptText !== undefined && { promptText: policy.promptText }),
        }).then(async () => {
          if (!session.leaving) return;
          await sleep(200);
          session.leaving = false;
        });
        const prev = session.pend;
        const tracked = (prev ? all([prev, handling]).then(nop) : handling)
          .finally(() => { if (session.pend === tracked) delete session.pend; });
        session.pend = tracked;
        if (policy && !refused) session.dlg = { ...dialog, handled: policy.action };
        else { session.popup = { ...dialog, ...(refused && { refused }) }; session.onPopup?.(); }
      } else if (!source.sessionId) {
        const mainFrame = mainFrames.get(tabId), frameId = p.frame?.id ?? p.frameId, pm = method.startsWith('Page.') ? method.slice(5) : '';
        if (mainFrame && (frameId === mainFrame || (pm === 'loadEventFired' && frameId === undefined))) {
          const started = pm === 'frameStartedLoading', isNav = pm === 'frameNavigated';
          if (pm === 'frameStoppedLoading') session.loading = false;
          else if (started || isNav || pm === 'loadEventFired' || pm === 'navigatedWithinDocument') {
            if (started) session.loading = true;
            else if (!isNav || p.type === 'BackForwardCacheRestore') session.loading = false;
            session.navs = (session.navs ?? 0) + 1;
            const loaderId = p.frame?.loaderId ?? p.loaderId;
            if (loaderId) session.lastLoaderId = loaderId;
          }
        }
      }
    }
    const sessions = childSessions.get(tabId);
    if (!sessions) return;
    if (method === TGT_ATT && p.sessionId && p.targetInfo?.type === 'iframe' && p.targetInfo.targetId) {
      sessions.set(p.targetInfo.targetId, { sessionId: p.sessionId, targetId: p.targetInfo.targetId, url: p.targetInfo.url ?? '' });
      const target = { tabId, sessionId: p.sessionId };
      track(tabId, autoAttach(target));
      if (session?.netOn) track(tabId, send(target, NET_EN));
      if (session?.dlgOn) track(tabId, enablePage(session, target));
    } else if (method === 'Target.detachedFromTarget' && p.sessionId) {
      for (const [k, v] of sessions) if (v.sessionId === p.sessionId) sessions.delete(k);
      const prefix = p.sessionId + ':';
      for (const k of session?.reqs.keys() ?? []) if (k.startsWith(prefix)) session?.reqs.delete(k);
    }
  });
  cDbg().onDetach.addListener(({ tabId = -1 }) => {
    heldTabs.delete(tabId); childSessions.delete(tabId); tempAttached.delete(tabId); tempDetaching.delete(tabId);
    clearLinger(tabId); glowForget(tabId);
    // Found by the tester on 2026-12-24: after Cancel in Chrome's debugging bar, a wait went on for its 30 seconds.
    const open = sessionsByTab.get(tabId);
    if (open) open.check = () => fail('not attached');
  });
}

const mainFrames = mp<number, string>(), REQUEST_TTL_MS = 10_000, MAX_TAB_REQUESTS = 128, tabRequests = mp<number, Map<string, number>>();
let requestsWatched = false;
export const tabSession = (id: number) => sessionsByTab.get(id);
let ownedTabChecker: ((tabId: number) => boolean) | undefined;
export function setOwnedTabChecker(checker: (tabId: number) => boolean): void { ownedTabChecker = checker; }

function pruneTabRequests(open: Map<string, number>, t: number): void {
  for (const [id, started] of open) if (t - started >= REQUEST_TTL_MS) open.delete(id);
}

export function watchRequests(): void {
  const web = chrome.webRequest;
  if (!web) return;
  requestsWatched = true;
  const filter = { urls: ['http://*/*', 'https://*/*'] };
  web.onBeforeRequest.addListener(({ tabId, requestId, type }): undefined => {
    if (tabId < 0 || type === 'websocket') return;
    if (ownedTabChecker && !ownedTabChecker(tabId) && !sessionsByTab.has(tabId) && !tempAttached.has(tabId) && !heldTabs.has(tabId)) return;
    const t = now();
    let open = tabRequests.get(tabId);
    if (!open || (type === 'main_frame' && !open.has(requestId))) tabRequests.set(tabId, open = mp());
    else if (open.size >= 32) {
      pruneTabRequests(open, t);
      if (open.size >= MAX_TAB_REQUESTS) open.delete(open.keys().next().value!);
    }
    if (!open.has(requestId)) open.set(requestId, t);
  }, filter);
  const done = ({ tabId, requestId }: { tabId: number; requestId: string }): void => {
    const open = tabRequests.get(tabId);
    if (open && open.delete(requestId) && !open.size) tabRequests.delete(tabId);
  };
  for (const ev of [web.onCompleted, web.onErrorOccurred]) ev.addListener(done, filter);
  cTabs().onRemoved.addListener(tabId => { tabRequests.delete(tabId); });
  cTabs().onReplaced?.addListener((_a, removed) => { tabRequests.delete(removed); });
}

export function tabRequestStarts(tabId: number): Iterable<number> | undefined {
  if (!requestsWatched) return;
  const open = tabRequests.get(tabId);
  if (!open) return [];
  pruneTabRequests(open, now());
  if (!open.size) { tabRequests.delete(tabId); return []; }
  return open.values();
}

const allTargets = (s: TabSession) => [s.root, ...[...openTab(s).values()].map(c => ({ tabId: s.tabId, sessionId: c.sessionId }))];

export async function trackNetwork(session: TabSession): Promise<void> {
  if (session.netOn) return;
  session.netOn = true;
  await all(allTargets(session).map(t => sendQ(t, NET_EN)));
}

export async function trackDialogs(session: TabSession): Promise<void> {
  if (session.dlgOn) return;
  session.dlgOn = true;
  await all(allTargets(session).map(t => enablePage(session, t)));
}

export async function trackLoading(session: TabSession): Promise<string> {
  const frameId = mainFrames.get(session.tabId);
  if (frameId) return frameId;
  const { frame } = await frameTree(session.root);
  mainFrames.set(session.tabId, frame.id);
  await enablePage(session, session.root);
  return frame.id;
}

export async function settleDialog(session: TabSession): Promise<void> {
  const pending = session.pend;
  if (!pending) return;
  await quiet(bounded(pending, { deadline: now() + 1000 }));
  if (session.pend === pending) delete session.pend;
}

async function settleAttach(tabId: number, pending: Set<Promise<unknown>>): Promise<void> {
  for (let round = 0; round < 10; round++) {
    await (pending.size === 1 ? pending.values().next().value : all([...pending]));
    const next = pendingAttach.get(tabId);
    if (!next) return;
    pending = next;
  }
}

export async function withTabLock<T>(tabId: number, ctx: Pick<LiveExecContext, 'signal' | 'deadline'>, work: () => Promise<T>): Promise<T> {
  const previous = tabLocks.get(tabId) ?? res();
  const result = bounded(previous, ctx).then(() => (checkContext(ctx), work()));
  const tail = Promise.allSettled([previous, result]);
  tabLocks.set(tabId, tail);
  void tail.then(() => { if (tabLocks.get(tabId) === tail) tabLocks.delete(tabId); });
  return result;
}
const lockTab = <T>(tabId: number, work: () => Promise<T>) => withTabLock(tabId, {}, work);

const heldTabs = st<number>(), viewerHeld = st<number>(), handedOver = mp<number, number>();
export const isHandedOver = (tabId: number): boolean => handedOver.has(tabId);
export const isViewerHeld = (tabId: number): boolean => viewerHeld.has(tabId);
export function clearViewerHold(tabId: number): void { viewerHeld.delete(tabId); }

async function attachOrReuse(tabId: number): Promise<boolean> {
  if (takeLinger(tabId)) { tempAttached.delete(tabId); return true; }
  try { await cDbg().attach({ tabId }, '1.3'); return true; } catch (e) {
    if (!/already attached/i.test(errStr(e))) throw e;
    return false;
  }
}

export async function holdForViewer(tabId: number): Promise<void> {
  listen();
  if (viewerHeld.has(tabId)) return;
  if (sessionsByTab.has(tabId) || heldTabs.has(tabId) || tempAttached.has(tabId)) {
    takeLinger(tabId); tempAttached.delete(tabId); viewerHeld.add(tabId); return;
  }
  await lockTab(tabId, async () => {
    if (viewerHeld.has(tabId)) return;
    if (!heldTabs.has(tabId)) await attachOrReuse(tabId);
    viewerHeld.add(tabId);
  });
}

export async function releaseViewer(tabId: number): Promise<void> {
  await lockTab(tabId, async () => {
    if (viewerHeld.delete(tabId) && !heldTabs.has(tabId) && !tempAttached.has(tabId) && !sessionsByTab.has(tabId)) await quiet(detachTab(tabId));
  });
}

/** A handover (1) and the viewer's control (2) can overlap: the tab goes back to the agent when both have ended. */
export function setHandedOver(tabId: number, active: boolean, by = 1): void {
  const rest = (handedOver.get(tabId) ?? 0) & ~by | (active ? by : 0);
  if (rest) handedOver.set(tabId, rest); else handedOver.delete(tabId);
}

export async function holdTab(tabId: number): Promise<boolean> {
  listen();
  return lockTab(tabId, async () => {
    if (heldTabs.has(tabId)) fail('TAB_HELD');
    // The viewer may close first and leave this hold as the only one, which must then let the tab go.
    const owns = viewerHeld.has(tabId) || await attachOrReuse(tabId);
    heldTabs.add(tabId);
    return owns;
  });
}

export async function releaseTab(tabId: number, owns: boolean): Promise<void> {
  await lockTab(tabId, async () => {
    if (heldTabs.delete(tabId) && owns && !viewerHeld.has(tabId)) await quiet(detachTab(tabId));
  });
}

export async function withTabSession<T>(
  tabId: number, ctx: LiveExecContext, run: (session: TabSession) => Promise<T>,
  options: { focus?: boolean; access?: 'read' | 'write'; target?: TabAuthorizationTarget } = {},
): Promise<T> {
  const isWrite = options.access === S_WR;
  if (isWrite && handedOver.has(tabId)) fail(E_HAND);
  let started = false;
  const soon = (ms: number) => ({ signal: ctx.signal, deadline: min(ctx.deadline ?? Infinity, now() + ms) });
  const once = () => withTabLock(tabId, ctx, async () => {
    const focus = options.focus !== false, root: Target = { tabId };
    if (ctx.auth) {
      const { access = 'read', target } = options;
      await bounded(target ? ctx.auth(tabId, access, target) : ctx.auth(tabId, access), ctx);
      checkContext(ctx);
    }
    ctx.onTab?.(tabId);
    listen();
    const alreadyAttached = ctx.attachedTabs?.has(tabId) || heldTabs.has(tabId) || viewerHeld.has(tabId);
    const setupCtx = soon(SESSION_SETUP_MS);
    if (!alreadyAttached && !takeLinger(tabId)) {
      const attaching = cDbg().attach(root, '1.3').then(() => { tempDetaching.delete(tabId); tempAttached.add(tabId); });
      try { await bounded(attaching, setupCtx); } catch (e) { void quiet(attaching.then(() => detachTemporary(tabId))); throw e; }
    }
    const children = mp<string, FrameSession>();
    childSessions.set(tabId, children);
    const session: TabSession = {
      tabId, root, attachedExternally: alreadyAttached, children, ownerId: ctx.ownerId,
      target(fk) {
        if (!fk) return root;
        const child = children.get(fk);
        return child ? { tabId, sessionId: child.sessionId } : fail('FRAME_GONE');
      },
      check: () => checkContext(ctx),
      left: () => ctx.deadline === undefined ? Infinity : max(0, ctx.deadline - now()),
      ...(ctx.signal && { signal: ctx.signal }),
      reqs: mp(), netOn: false, loading: false,
    };
    sessionsByTab.set(tabId, session);
    let beat: ReturnType<typeof setInterval> | undefined;
    try {
      const wake = () => sendQ(root, PG_LIFE, { state: S_ACT });
      const setup = [wake(), quiet(autoAttach(root))];
      // Found by the tester on 2026-12-24: Chrome froze the tab after two seconds, and a purchase reported as timed out ran later.
      if (!focus) beat = setInterval(wake, 900);
      if (focus) setup.push(setFocus(tabId, true));
      await bounded(all(setup), setupCtx);
      const pending = pendingAttach.get(tabId);
      if (pending) await bounded(settleAttach(tabId, pending), setupCtx);
      session.check();
      started = true;
      if (isWrite) glowStart(tabId);
      return await bounded(run(session), ctx);
    } finally {
      clearInterval(beat);
      if (isWrite) glowEnd(tabId);
      const cleanCtx = soon(1000);
      await quiet(bounded(settleDialog(session), cleanCtx));
      if (sessionsByTab.get(tabId) === session) sessionsByTab.delete(tabId);
      mainFrames.delete(tabId);
      pendingAttach.delete(tabId);
      const viewerActive = viewerHeld.has(tabId);
      const keep = alreadyAttached || viewerActive || (lingerMs > 0 && tempAttached.has(tabId) && !tempDetaching.has(tabId));
      if (keep) {
        const cleanup = [quiet(autoAttach(root, false))];
        // While the debugger lingers the page stays awake: Chrome freezes the tabs of a collapsed group two seconds after losing focus emulation.
        if (focus && alreadyAttached && !viewerActive) cleanup.push(setFocus(tabId, false));
        if (session.netOn) cleanup.push(sendQ(root, 'Network.disable'));
        if (session.pageTracked && !viewerActive) cleanup.push(sendQ(root, 'Page.disable'));
        await quiet(bounded(all(cleanup), cleanCtx));
        if (!viewerActive && !alreadyAttached) linger(tabId);
      } else {
        await quiet(bounded(detachTemporary(tabId), { deadline: now() + 1000 }));
      }
      if (childSessions.get(tabId) === children) childSessions.delete(tabId);
    }
  });
  const recover = async (error: unknown, tries: number): Promise<T> => {
    if (!debuggerLost(error)) throw error;
    await guardForeignFrames(tabId);
    if (started && isWrite) fail('TAB_DISCONNECTED');
    if (!tries) {
      const id = await foreignExtension(tabId);
      if (id) fail(`FOREIGN_EXTENSION_FRAME:${id}`);
      throw error;
    }
    checkContext(ctx);
    started = false;
    return once().catch(again => recover(again, tries - 1));
  };
  return once().catch(e => recover(e, 2));
}

export function debuggerLost(error: unknown): boolean {
  return /different extension|Detached while|not attached/.test(errMsg(error));
}

export async function foreignExtension(tabId: number): Promise<string | undefined> {
  const own = chrome.runtime.getURL(''), foreign = (u: string) => u.startsWith('chrome-extension://') && !u.startsWith(own);
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  let url = frames?.map(f => f.url).find(foreign);
  if (!url) {
    const origin = urlOrigin((await getTab(tabId))?.url) ?? '';
    const targets = origin ? await cDbg().getTargets().catch(() => []) : [];
    url = targets.map(t => t.url).find(u => foreign(u) && u.includes(encUri(origin)));
  }
  return url?.slice(19).split('/')[0];
}

export async function evaluate(target: Target, expression: string, contextId?: number): Promise<unknown> {
  return dataEval(target, { expression, awaitPromise: true, ...(contextId && { contextId }) });
}

/** Evaluates in an isolated world of the main frame: page scripts cannot see or tamper with it. */
export async function evaluateIsolated(session: TabSession, expression: string): Promise<unknown> {
  const { frame } = await frameTree(session.root);
  return evaluate(session.root, expression, await isolatedWorld(session.root, frame.id));
}
