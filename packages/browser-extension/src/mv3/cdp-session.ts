import { guardForeignFrames } from './foreign-frames.js';
import type { PdfPayload } from './page-pdf.js';

type Target = chrome.debugger.DebuggerSession;

export interface TabAuthorizationTarget {
  origin?: string;
  frameId?: number;
  documentId?: string;
  generation?: number;
}

export interface LiveExecContext {
  attachedTabs: Set<number>;
  /** Aborted by the panic stop or when the daemon gives up on the request. */
  signal?: AbortSignal;
  /** Epoch ms after which no new work may start: the daemon has already answered by then. */
  deadline?: number;
  /** Optional tab-access gate supplied by the service worker (owned agent tabs or active verified Grant). */
  authorizeTab?: (tabId: number, access: 'read' | 'write', target?: TabAuthorizationTarget) => Promise<void>;
  trackTab?: (tabId: number) => void;
  sendPdf?: (step: number, pdf: PdfPayload) => boolean;
  checkSite?: (url: string) => void;
  guardNewTabs?: boolean;
  /** Optional filter for tabs.list / tab lookup supplied by the service worker. */
  filterAllowedTabs?: (tabs: chrome.tabs.Tab[]) => Promise<chrome.tabs.Tab[]>;
}

export interface FrameSession {
  sessionId: string;
  targetId: string;
  url: string;
}

export interface TabSession {
  tabId: number;
  root: Target;
  attachedExternally?: boolean;
  /** Out-of-process iframes (other sites), keyed by targetId. */
  children: Map<string, FrameSession>;
  target(frameKey: string): Target;
  /** Throws when the request was cancelled or its time is up. */
  check(): void;
  /** Milliseconds left before the deadline (Infinity without one). */
  remaining(): number;
  signal?: AbortSignal;
  /** Network requests in flight with their start time (only counted after trackNetwork). */
  inflight: Map<string, number>;
  networkTracked: boolean;
  /** True while the main frame is loading a new document (only after trackLoading). */
  loading: boolean;
  dialogPolicy?: { action: 'accept' | 'dismiss'; promptText?: string };
  lastDialog?: { type: string; message: string; handled: 'accept' | 'dismiss' };
  unexpectedDialog?: { type: string; message: string };
  onUnexpectedDialog?: () => void;
  dialogsTracked?: boolean;
  pageTracked?: boolean;
  pendingDialog?: Promise<void>;
  navSeq?: number;
  lastLoaderId?: string;
}

const childSessions = new Map<number, Map<string, FrameSession>>();
const sessionsByTab = new Map<number, TabSession>();
const pendingAttach = new Map<number, Set<Promise<unknown>>>();
const tabLocks = new Map<number, Promise<unknown>>();
const tempAttached = new Set<number>();
const tempDetaching = new Map<number, Promise<void>>();
let listening = false;

export async function send<T = unknown>(target: Target, method: string, params?: Record<string, unknown>): Promise<T> {
  return await chrome.debugger.sendCommand(target, method, params) as T;
}

type Frame = { id: string; url: string; parentId?: string; urlFragment?: string; securityOrigin?: string; loaderId?: string };
export type FrameTree = { frame: Frame; childFrames?: FrameTree[] };
type FrameTarget = { frame: Frame; target: Target; frameKey: string };
type TargetTree = { tree: FrameTree; target: Target; frameKey: string };

export async function frameTree(target: Target): Promise<FrameTree> {
  return (await send<{ frameTree: FrameTree }>(target, 'Page.getFrameTree')).frameTree;
}

export async function isolatedWorld(target: Target, frameId: string, worldName = 'browsen-read'): Promise<number> {
  return (await send<{ executionContextId: number }>(target, 'Page.createIsolatedWorld', { frameId, worldName })).executionContextId;
}

// Runtime.callFunctionOn needs a function and a dynamic receiver. Each injected argument is source code.
export function pageFunction(fn: (...args: never[]) => unknown, ...helpers: string[]): string {
  return 'function(...args){return (' + fn.toString() + ').call(this,' + helpers.join(',') + ',...args)}';
}

export function pageCall(fn: string, ...args: unknown[]): string {
  return '(' + fn + ')(' + args.map(arg => JSON.stringify(arg)).join(',') + ')';
}

export function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

type RuntimeResult<T> = { result?: { value?: T }; exceptionDetails?: { text?: string } };
type RuntimeArgument = { value: unknown } | { objectId: string };

export function callPage<T>(
  target: Target, receiver: { objectId: string } | { executionContextId: number },
  functionDeclaration: string, args: RuntimeArgument[],
): Promise<RuntimeResult<T>> {
  return send(target, 'Runtime.callFunctionOn', { ...receiver, functionDeclaration, returnByValue: true, arguments: args });
}

export async function domObject(target: Target, backendNodeId: number, executionContextId: number, objectGroup?: string) {
  const { object } = await send<{ object?: { objectId?: string } }>(target, 'DOM.resolveNode', {
    backendNodeId, executionContextId, ...(objectGroup === undefined ? {} : { objectGroup }),
  });
  return object?.objectId;
}

export async function releaseObject(target: Target, objectId: string): Promise<void> {
  await send(target, 'Runtime.releaseObject', { objectId }).catch(() => undefined);
}

export async function interruptible<T>(
  signal: AbortSignal | undefined, run: () => Promise<T>,
  deadline?: Pick<TabSession, 'remaining'> & { stop(): void },
): Promise<T> {
  if (!signal && !deadline) return run();
  let onAbort: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    function stop(code: string) {
      reject(new Error(code));
      deadline?.stop();
    }
    onAbort = () => stop('CANCELLED');
    signal?.addEventListener('abort', onAbort, { once: true });
    const remaining = deadline?.remaining() ?? Infinity;
    if (remaining <= 0x7fffffff) timer = setTimeout(() => stop('RUN_DEADLINE'), remaining);
  });
  try {
    const pending = run();
    return await Promise.race(deadline ? [stopped, pending] : [pending, stopped]);
  } finally {
    signal?.removeEventListener('abort', onAbort!);
    clearTimeout(timer);
  }
}

export async function listTabFrames(
  tab: TabSession, limit = Infinity,
  { root, order }: { root?: FrameTree; order?: 'timings' | 'snapshot' } = {},
): Promise<FrameTarget[]> {
  const grouped = order !== undefined;
  const snapshot = order === 'snapshot';
  const tree = root ?? await (grouped ? frameTree(tab.root).catch(() => undefined) : frameTree(tab.root));
  const frames: FrameTarget[] = [];
  const seen = new Set<string>();
  const targets = new Map<string, TargetTree>();
  const children: TargetTree[] = [];

  function visit(tree: FrameTree, target: Target, frameKey: string, snapshotRoot = false): void {
    if (frames.length >= limit) return;
    const remote = targets.get(tree.frame.id);
    if (remote) ({ tree, target, frameKey } = remote);
    const { frame, childFrames } = tree;
    if (!snapshotRoot && frame.id !== frameKey && tab.children.has(frame.id) && (grouped || (root && !remote))) {
      if (snapshot) return;
    } else {
      if (seen.has(frame.id)) return;
      seen.add(frame.id);
      frames.push({ frame, target, frameKey });
    }
    for (const child of childFrames ?? []) visit(child, target, frameKey);
    // CDP can expose a cross-site frame only on its own target.
    for (const child of children) {
      if (child.tree.frame.parentId === frame.id) visit(child.tree, child.target, child.frameKey);
    }
  }

  if (grouped && tree) {
    if (snapshot) {
      for (const child of tree.childFrames ?? []) visit(child, tab.root, '');
    } else visit(tree, tab.root, '');
  }
  if (snapshot || root) tab.check();
  async function childTree(frameKey: string): Promise<TargetTree | undefined> {
    try {
      const target = tab.target(frameKey);
      const tree = await frameTree(target).catch(() => undefined);
      if (tree) return { tree, target, frameKey };
      if (snapshot) return { tree: { frame: { id: frameKey, url: '' } }, target, frameKey };
    } catch { /* The child detached before its frame tree was read. */ }
  }
  if (grouped) {
    const keys = [...tab.children.keys()].slice(0, limit - frames.length);
    for (const child of await Promise.all(keys.map(childTree))) {
      if (child) visit(child.tree, child.target, child.frameKey, snapshot);
    }
  } else if (tree) {
    for (const key of tab.children.keys()) {
      const child = await childTree(key);
      if (!child) continue;
      children.push(child);
      targets.set(child.frameKey, child);
      targets.set(child.tree.frame.id, child);
      if (children.length >= limit) break;
    }
    visit(tree, tab.root, '');
    for (const child of children) visit(child.tree, child.target, child.frameKey);
  }
  return frames;
}

export function checkContext(ctx?: Pick<LiveExecContext, 'signal' | 'deadline'>): void {
  if (ctx?.signal?.aborted) throw new Error('CANCELLED');
  if (ctx?.deadline !== undefined && Date.now() >= ctx.deadline) throw new Error('RUN_DEADLINE');
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done);
  });
}

const SESSION_SETUP_MS = 12_000;

async function bounded<T>(work: Promise<T>, ctx?: { signal?: AbortSignal | undefined; deadline?: number }): Promise<T> {
  const { signal, deadline } = ctx ?? {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancel: (() => void) | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      cancel = () => reject(new Error('CANCELLED'));
      signal?.addEventListener('abort', cancel, { once: true });
      if (signal?.aborted) cancel();
      if (deadline !== undefined) {
        const wait = deadline - Date.now();
        const expire = () => reject(new Error('RUN_DEADLINE'));
        if (wait <= 0) expire();
        else timer = setTimeout(expire, Math.min(wait, 2_147_483_647));
      }
    })]);
  } finally {
    clearTimeout(timer);
    if (cancel) signal?.removeEventListener('abort', cancel);
  }
}

async function detachTemporary(tabId: number): Promise<void> {
  if (!tempAttached.has(tabId)) return;
  const pending = tempDetaching.get(tabId);
  if (pending) return pending;
  const detaching = chrome.debugger.detach({ tabId }).then(() => {
    if (tempDetaching.get(tabId) === detaching) tempAttached.delete(tabId);
  }).finally(() => {
    if (tempDetaching.get(tabId) === detaching) tempDetaching.delete(tabId);
  });
  tempDetaching.set(tabId, detaching);
  return detaching;
}

export async function abortAllSessions(tabId?: number): Promise<void> {
  await bounded(Promise.allSettled((tabId === undefined ? [...tempAttached] : [tabId]).map(detachTemporary)),
    { deadline: Date.now() + 1500 }).catch(() => undefined);
}

function track(tabId: number, work: Promise<unknown>): void {
  const set = pendingAttach.get(tabId) ?? new Set();
  pendingAttach.set(tabId, set);
  const done = work.catch(() => undefined).finally(() => {
    set.delete(done);
    if (!set.size && pendingAttach.get(tabId) === set) pendingAttach.delete(tabId);
  });
  set.add(done);
}

function autoAttach(target: Target): Promise<unknown> {
  return send(target, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
}

function enablePage(session: TabSession, target: Target): Promise<unknown> {
  session.pageTracked = true;
  return send(target, 'Page.enable').catch(() => undefined);
}

function listen(): void {
  if (listening) return;
  listening = true;
  chrome.debugger.onEvent.addListener((source, method, params) => {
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
      if (method === 'Network.requestWillBeSent' && p.type !== 'WebSocket' && p.type !== 'EventSource') session.inflight.set(key, Date.now());
      else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') session.inflight.delete(key);
      else if (method === 'Page.javascriptDialogOpening' && session.dialogsTracked) {
        const target = source.sessionId ? { tabId, sessionId: source.sessionId } : session.root;
        const policy = session.dialogPolicy;
        const dialog = { type: String(p.type ?? 'alert'), message: String(p.message ?? '') };
        const handling = send(target, 'Page.handleJavaScriptDialog', {
          accept: policy?.action === 'accept',
          ...(policy?.promptText !== undefined ? { promptText: policy.promptText } : {}),
        }).then(() => undefined, () => undefined);
        const prev = session.pendingDialog;
        const tracked = (prev ? Promise.all([prev, handling]).then(() => undefined) : handling)
          .finally(() => { if (session.pendingDialog === tracked) delete session.pendingDialog; });
        session.pendingDialog = tracked;
        if (policy) session.lastDialog = { ...dialog, handled: policy.action };
        else {
          session.unexpectedDialog = dialog;
          session.onUnexpectedDialog?.();
        }
      } else if (!source.sessionId) {
        const mainFrame = mainFrames.get(tabId);
        const frameId = p.frame?.id ?? p.frameId;
        // loadEventFired has no frame ID and refers to the document of the emitting target.
        if (mainFrame && (frameId === mainFrame || (method === 'Page.loadEventFired' && frameId === undefined))) {
          if (method === 'Page.frameStoppedLoading') session.loading = false;
          else if (method === 'Page.frameStartedLoading' || method === 'Page.frameNavigated'
            || method === 'Page.loadEventFired' || method === 'Page.navigatedWithinDocument') {
            if (method === 'Page.frameStartedLoading') session.loading = true;
            else if (method !== 'Page.frameNavigated' || p.type === 'BackForwardCacheRestore') session.loading = false;
            session.navSeq = (session.navSeq ?? 0) + 1;
            const loaderId = p.frame?.loaderId ?? p.loaderId;
            if (loaderId) session.lastLoaderId = loaderId;
          }
        }
      }
    }
    const sessions = childSessions.get(tabId);
    if (!sessions) return;
    if (method === 'Target.attachedToTarget' && p.sessionId && p.targetInfo?.type === 'iframe' && p.targetInfo.targetId) {
      sessions.set(p.targetInfo.targetId, { sessionId: p.sessionId, targetId: p.targetInfo.targetId, url: p.targetInfo.url ?? '' });
      // Nested cross-site frames need auto-attach on their own session too.
      const target = { tabId, sessionId: p.sessionId };
      track(tabId, autoAttach(target));
      if (session?.networkTracked) track(tabId, send(target, 'Network.enable'));
      if (session?.dialogsTracked) track(tabId, enablePage(session, target));
    } else if (method === 'Target.detachedFromTarget' && p.sessionId) {
      for (const [key, value] of sessions) if (value.sessionId === p.sessionId) sessions.delete(key);
        const prefix = p.sessionId + ':';
        for (const key of session?.inflight.keys() ?? []) {
          if (key.startsWith(prefix)) session?.inflight.delete(key);
        }
    }
  });
  chrome.debugger.onDetach.addListener(({ tabId }) => {
    if (tabId !== undefined) {
      heldTabs.delete(tabId);
      childSessions.delete(tabId);
      tempAttached.delete(tabId);
      tempDetaching.delete(tabId);
    }
  });
}

const mainFrames = new Map<number, string>();

/** Starts counting network requests in flight in every frame of the session. */
export async function trackNetwork(session: TabSession): Promise<void> {
  if (session.networkTracked) return;
  session.networkTracked = true;
  await send(session.root, 'Network.enable').catch(() => undefined);
  await Promise.all([...session.children.values()].map(child =>
    send({ tabId: session.tabId, sessionId: child.sessionId }, 'Network.enable').catch(() => undefined)));
}

/** Enables dialog events on the main target and each cross-site iframe. */
export async function trackDialogs(session: TabSession): Promise<void> {
  if (session.dialogsTracked) return;
  session.dialogsTracked = true;
  const targets = [session.root, ...[...session.children.values()].map(child => ({ tabId: session.tabId, sessionId: child.sessionId }))];
  await Promise.all(targets.map(target => enablePage(session, target)));
}

/** Starts following main-frame loads so waits can tell a pending navigation from a finished one. */
export async function trackLoading(session: TabSession): Promise<string> {
  const frameId = mainFrames.get(session.tabId);
  if (frameId) return frameId;
  const { frame } = await frameTree(session.root);
  mainFrames.set(session.tabId, frame.id);
  await enablePage(session, session.root);
  return frame.id;
}

export async function settleDialog(session: TabSession): Promise<void> {
  const pending = session.pendingDialog;
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([pending, new Promise<void>(resolve => { timer = setTimeout(resolve, 1000); })]);
  } finally {
    clearTimeout(timer);
  }
  if (session.pendingDialog === pending) delete session.pendingDialog;
}

async function settleAttach(tabId: number, pending: Set<Promise<unknown>>): Promise<void> {
  for (let round = 0; round < 10; round++) {
    await (pending.size === 1 ? pending.values().next().value : Promise.all(pending));
    const next = pendingAttach.get(tabId);
    if (!next) return;
    pending = next;
  }
}

/** Runs work for one tab at a time: two debugger users on the same tab would undo each other's setup. */
export async function withTabLock<T>(tabId: number, ctx: Pick<LiveExecContext, 'signal' | 'deadline'>, work: () => Promise<T>): Promise<T> {
  const previous = tabLocks.get(tabId) ?? Promise.resolve();
  const result = bounded(previous, ctx).then(() => {
    checkContext(ctx);
    return work();
  });
  // A cancelled waiter can return immediately, while successors still wait for the owner.
  const tail = Promise.allSettled([previous, result]);
  tabLocks.set(tabId, tail);
  void tail.then(() => { if (tabLocks.get(tabId) === tail) tabLocks.delete(tabId); });
  return result;
}

const heldTabs = new Set<number>();
const handedOver = new Set<number>();

export const isHandedOver = (tabId: number): boolean => handedOver.has(tabId);

/** While the user has a tab for a handover, agents may read it but not act on it. */
export function setHandedOver(tabId: number, active: boolean): void {
  if (active) handedOver.add(tabId);
  else handedOver.delete(tabId);
}

/**
 * Keeps the debugger attached to a tab across calls (the handover card). Actions on a held tab
 * reuse that attachment instead of attaching and detaching their own. Returns whether this call
 * attached the debugger, so `releaseTab` only detaches what it attached.
 */
export async function holdTab(tabId: number): Promise<boolean> {
  listen();
  return withTabLock(tabId, {}, async () => {
    if (heldTabs.has(tabId)) throw new Error('TAB_HELD');
    let owns = true;
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (error) {
      // The same extension may already be attached (a granted tab): commands still work.
      if (!/already attached/i.test(error instanceof Error ? error.message : String(error))) throw error;
      owns = false;
    }
    heldTabs.add(tabId);
    return owns;
  });
}

export async function releaseTab(tabId: number, owns: boolean): Promise<void> {
  await withTabLock(tabId, {}, async () => {
    if (!heldTabs.delete(tabId) || !owns) return;
    await chrome.debugger.detach({ tabId }).catch(() => undefined);
  });
}

/**
 * Attaches the debugger only for the duration of `run` and reaches cross-site iframes. With focus
 * (the default) the tab also behaves as focused, so real input works while it stays in the background.
 */
export async function withTabSession<T>(
  tabId: number, ctx: LiveExecContext, run: (session: TabSession) => Promise<T>,
  options: { focus?: boolean; access?: 'read' | 'write'; target?: TabAuthorizationTarget } = {},
): Promise<T> {
  ctx.trackTab?.(tabId);
  if (options.access === 'write' && handedOver.has(tabId)) throw new Error('HANDOVER_IN_PROGRESS');
  let started = false;
  const once = () => withTabLock(tabId, ctx, async () => {
    const focus = options.focus !== false;
    const root: Target = { tabId };
    if (ctx.authorizeTab) {
      const { access = 'read', target } = options;
      await bounded(target ? ctx.authorizeTab(tabId, access, target) : ctx.authorizeTab(tabId, access), ctx);
      checkContext(ctx);
    }
    listen();
    const alreadyAttached = ctx.attachedTabs.has(tabId) || heldTabs.has(tabId);
    // A busy PC can take seconds to attach; the run's own deadline still caps the wait.
    const setupContext = { signal: ctx.signal, deadline: Math.min(ctx.deadline ?? Infinity, Date.now() + SESSION_SETUP_MS) };
    if (!alreadyAttached) {
      const attaching = chrome.debugger.attach(root, '1.3').then(() => {
        tempDetaching.delete(tabId);
        tempAttached.add(tabId);
      });
      try {
        await bounded(attaching, setupContext);
      } catch (error) {
        void attaching.then(() => detachTemporary(tabId)).catch(() => undefined);
        throw error;
      }
    }
    const children = new Map<string, FrameSession>();
    childSessions.set(tabId, children);
    const session: TabSession = {
      tabId,
      root,
      attachedExternally: alreadyAttached,
      children,
      target(frameKey) {
        if (!frameKey) return root;
        const child = children.get(frameKey);
        if (!child) throw new Error('FRAME_GONE');
        return { tabId, sessionId: child.sessionId };
      },
      check: () => checkContext(ctx),
      remaining: () => (ctx.deadline === undefined ? Infinity : Math.max(0, ctx.deadline - Date.now())),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      inflight: new Map(),
      networkTracked: false,
      loading: false,
    };
    sessionsByTab.set(tabId, session);
    try {
      // A frozen background tab would never answer page scripts.
      const setup = [
        send(root, 'Page.setWebLifecycleState', { state: 'active' }).catch(() => undefined),
        autoAttach(root).catch(() => undefined),
      ];
      if (focus) setup.push(send(root, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined));
      await bounded(Promise.all(setup), setupContext);
      const pending = pendingAttach.get(tabId);
      if (pending) await bounded(settleAttach(tabId, pending), setupContext);
      session.check();
      started = true;
      return await bounded(run(session), ctx);
    } finally {
      const cleanupContext = { signal: ctx.signal, deadline: Math.min(ctx.deadline ?? Infinity, Date.now() + 1000) };
      await bounded(settleDialog(session), cleanupContext).catch(() => undefined);
      if (sessionsByTab.get(tabId) === session) sessionsByTab.delete(tabId);
      mainFrames.delete(tabId);
      pendingAttach.delete(tabId);
      if (alreadyAttached) {
        const cleanup = [
          send(root, 'Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }).catch(() => undefined),
        ];
        if (focus) cleanup.push(send(root, 'Emulation.setFocusEmulationEnabled', { enabled: false }).catch(() => undefined));
        if (session.networkTracked) cleanup.push(send(root, 'Network.disable').catch(() => undefined));
        if (session.pageTracked) cleanup.push(send(root, 'Page.disable').catch(() => undefined));
        await bounded(Promise.all(cleanup), cleanupContext).catch(() => undefined);
      } else {
        await bounded(detachTemporary(tabId), { deadline: Date.now() + 1000 }).catch(() => undefined);
      }
      if (childSessions.get(tabId) === children) childSessions.delete(tabId);
    }
  });
  // Chrome refuses or drops the debugger while another extension's frame is in the page, such as
  // a password manager's "save login" bar after a form is sent. The frame is removed and the call
  // runs again, unless a write had already started: then the agent has to check the page first.
  const recover = async (error: unknown, tries: number): Promise<T> => {
    if (!debuggerLost(error)) throw error;
    // The page is swept even if the watcher already removed the frame: either way the call can run again.
    await guardForeignFrames(tabId);
    if (started && options.access === 'write') throw new Error('TAB_DISCONNECTED');
    if (!tries) {
      const id = await foreignExtension(tabId);
      throw id ? new Error(`FOREIGN_EXTENSION_FRAME:${id}`) : error;
    }
    checkContext(ctx);
    started = false;
    return once().catch(again => recover(again, tries - 1));
  };
  return once().catch(error => recover(error, 2));
}

/** True when Chrome refused or dropped the debugger, so a partial answer must not be trusted. */
export function debuggerLost(error: unknown): boolean {
  return /different extension|Detached while handling|Debugger is not attached/.test(error instanceof Error ? error.message : '');
}

/** ID of another extension that has put its own frame in the tab, if any. */
export async function foreignExtension(tabId: number): Promise<string | undefined> {
  const own = chrome.runtime.getURL('');
  const foreign = (url: string) => url.startsWith('chrome-extension://') && !url.startsWith(own);
  const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
  let url = frames?.map(frame => frame.url).find(foreign);
  if (!url) {
    // Some frames, like Bitwarden's bar, only show up as debug targets that name the page's origin.
    const origin = await chrome.tabs.get(tabId).then(tab => tab.url ? new URL(tab.url).origin : '', () => '');
    const targets = origin ? await chrome.debugger.getTargets().catch(() => []) : [];
    url = targets.map(target => target.url).find(u => foreign(u) && u.includes(encodeURIComponent(origin)));
  }
  return url?.slice('chrome-extension://'.length).split('/')[0];
}

export async function evaluate(target: Target, expression: string, contextId?: number): Promise<unknown> {
  const response = await send<{ result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
    target, 'Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, ...(contextId ? { contextId } : {}) },
  );
  if (response?.exceptionDetails) {
    const { exception, text } = response.exceptionDetails;
    throw new Error((exception?.description ?? text ?? 'EVALUATE_FAILED').split('\n')[0]!.slice(0, 200));
  }
  return response?.result?.value;
}

/** Evaluates in an isolated world of the main frame: page scripts cannot see or tamper with it. */
export async function evaluateIsolated(session: TabSession, expression: string): Promise<unknown> {
  const { frame } = await frameTree(session.root);
  return evaluate(session.root, expression, await isolatedWorld(session.root, frame.id));
}
