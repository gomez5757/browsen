import { DocumentRefSchema, type LiveActionName } from '@browsen/core-protocol/extension';
import { checkContext, clampNumber, evaluate, evaluateIsolated, frameTree, isolatedWorld, listTabFrames, pageCall, withTabSession, type LiveExecContext, type TabAuthorizationTarget, type TabSession } from './cdp-session.js';
import { readPageDiagnostics } from './page-diagnostics.js';
import { collectStateBlocks, extractTables, fetchInSession } from './page-data.js';
import { extractFields } from './page-fields.js';
import { readPageArticle } from './page-read.js';
import { readPageTimings } from './page-timings.js';
import { captureTabScreenshot, type ScreenshotOptions } from './page-screenshot.js';
import { lookupRef, readPageTree, type FindQuery } from './page-tree.js';
import { runSteps } from './run-steps.js';
import { addToSpace, closeOwnedTab, closeSpace, listSpaces, retryTabEdit, spaceName, spaceTabs, spaceWindowId } from './spaces.js';
import { handover, HANDOVER_REASONS, setFileInput, watchDownload } from './user-io.js';
import { redactUrl } from './urls.js';
import { startRecording, stopRecording } from './recipe-recording.js';
import { approvalImage, approveAction, askApproval, readLevel, requireWrite, scheduleApprovalMessage, updatePermission } from './permissions.js';
import { readFrameOrigin } from './page-tree.js';

export type { LiveExecContext } from './cdp-session.js';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : {};
}

function resolveFindQuery(value: unknown): FindQuery | undefined {
  const raw = asRecord(value);
  const roleOnly = raw.name === undefined && typeof raw.role === 'string' && raw.role !== '';
  if (!roleOnly && (typeof raw.name !== 'string' || !raw.name)) return undefined;
  return {
    name: roleOnly ? '' : String(raw.name),
    ...pickOptions(raw, { role: 'string', exact: 'boolean' }),
    ...(isSafeInteger(raw.nth) && raw.nth >= 0 ? { nth: raw.nth } : {}),
  };
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

// No fallback to the active tab: an agent must never act on whatever tab the user is looking at.
function resolveTabId(args: JsonRecord): number {
  const { tabId } = args;
  if (isSafeInteger(tabId) && tabId >= 0) return tabId;
  throw new Error('MISSING_TAB_ID');
}

function withTab<T>(id: number, ctx: LiveExecContext, fn: (tab: TabSession) => Promise<T>,
  focus = false, access: 'read' | 'write' = 'read', target?: TabAuthorizationTarget,
): Promise<T> {
  return withTabSession(id, ctx, fn, { focus, access, ...(target ? { target } : {}) });
}

function textArg(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

type OptionTypes = { string: string; number: number; boolean: boolean };
type Options<T extends Record<string, keyof OptionTypes>> = { [K in keyof T]?: OptionTypes[T[K]] };

function pickOptions<T extends Record<string, keyof OptionTypes>>(args: JsonRecord, types: T): Options<T> {
  const opts: JsonRecord = {};
  for (const [key, type] of Object.entries(types)) {
    const value = args[key];
    if (typeof value === type) opts[key] = value;
  }
  return opts as Options<T>;
}

async function readTab(tabId: number): Promise<chrome.tabs.Tab | undefined> {
  try {
    return await globalThis.chrome?.tabs?.get?.(tabId);
  } catch {
    return undefined;
  }
}

async function normalWindowId(): Promise<number | undefined> {
  const windows = globalThis.chrome?.windows;
  if (!windows) return undefined;
  try {
    const focused = await windows.getLastFocused?.({ windowTypes: ['normal'] });
    if (focused?.id !== undefined && (!focused.type || focused.type === 'normal')) return focused.id;
  } catch { /* Fall back to any open normal window. */ }
  try {
    const all = await windows.getAll?.({ windowTypes: ['normal'] });
    return all?.find(win => win.id !== undefined)?.id;
  } catch {
    return undefined;
  }
}

async function waitForTabComplete(
  tabId: number,
  ctx?: Pick<LiveExecContext, 'signal' | 'deadline'>,
  { expectNavigation = false, previousUrl, timeoutMs = 15_000 }: {
    expectNavigation?: boolean;
    previousUrl?: string;
    timeoutMs?: number;
  } = {},
): Promise<chrome.tabs.Tab> {
  if (ctx) checkContext(ctx);
  const { signal, deadline } = ctx ?? {};
  const remaining = deadline === undefined ? Infinity : deadline - Date.now();
  const tabs = globalThis.chrome?.tabs;

  // Listen before reading the status, or a load that finishes in between is missed.
  return new Promise((resolve, reject) => {
    let settled = false;
    let navigationObserved = false;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(
      () => finish(new Error(remaining <= timeoutMs ? 'RUN_DEADLINE' : 'TAB_LOAD_TIMEOUT')),
      Math.min(timeoutMs, remaining),
    );

    function finish(result: chrome.tabs.Tab | Error): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(graceTimer);
      tabs?.onUpdated?.removeListener?.(onUpdated);
      tabs?.onRemoved?.removeListener?.(onRemoved);
      signal?.removeEventListener('abort', onAbort);
      try {
        if (ctx) checkContext(ctx);
        if (result instanceof Error) throw result;
        resolve(result);
      } catch (error) {
        reject(error);
      }
    }

    function onAbort() { finish(new Error('CANCELLED')); }
    function onRemoved(removedId: number) {
      if (removedId === tabId) finish(new Error('TAB_CLOSED'));
    }
    function onUpdated(updatedId: number, info: { status?: string | undefined; url?: string | undefined }, tab: chrome.tabs.Tab) {
      if (updatedId !== tabId) return;
      if (info.status === 'loading' || (info.url !== undefined && info.url !== previousUrl)) navigationObserved = true;
      if ((info.status ?? tab.status) === 'complete' && (!expectNavigation || navigationObserved || tab.url !== previousUrl)) {
        finish(tab);
      }
    }

    async function readCurrent(afterGrace = false): Promise<void> {
      const current = await readTab(tabId);
      // A reload of the same address can start before the listener exists; seeing it loading counts.
      if (current?.status === 'loading') navigationObserved = true;
      if (settled || current?.status !== 'complete') return;
      const unchanged = expectNavigation && current.url === previousUrl;
      if (!unchanged || (afterGrace && !navigationObserved && !current.pendingUrl)) {
        finish(current);
      } else if (!afterGrace) {
        // Chrome may still report the old page just after tabs.update, or emit no event for a no-op.
        graceTimer = setTimeout(() => void readCurrent(true), 200);
      }
    }

    signal?.addEventListener('abort', onAbort, { once: true });
    tabs?.onUpdated?.addListener?.(onUpdated);
    tabs?.onRemoved?.addListener?.(onRemoved);
    void readCurrent();
  });
}

function collectSnapshot(limit = 1200): Snapshot {
  const visible = (el: HTMLElement) => {
    if (el.hidden) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity || 1) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const cssSelector = (el: Element) => {
    if (el.id) return '#' + CSS.escape(el.id);
    const tag = el.tagName.toLowerCase();
    const name = el.getAttribute('name');
    if (name) return tag + '[name="' + name.replaceAll('"', '\\"') + '"]';
    const type = el.getAttribute('type');
    return type ? tag + '[type="' + type + '"]' : tag;
  };
  const controls = <T extends HTMLElement>(selector: string, limit: number) =>
    [...document.querySelectorAll<T>(selector)].filter(visible).slice(0, limit);
  const fields = controls<HTMLInputElement>('input, textarea, select', 40);
  const loginForms = new Set(fields.filter(el => el.type === 'password' && el.form).map(el => el.form));
  const inputs = fields.map(el => ({
    tag: el.tagName.toLowerCase(),
    type: el.getAttribute('type') || 'text',
    id: el.id || '',
    name: el.getAttribute('name') || '',
    placeholder: el.getAttribute('placeholder') || '',
    autocomplete: el.getAttribute('autocomplete') || '',
    selector: cssSelector(el),
  }));
  const buttons = controls<HTMLButtonElement>('button, input[type="submit"], input[type="button"], [role="button"]', Infinity)
    .sort((a, b) => Number(loginForms.has(b.form)) - Number(loginForms.has(a.form))).slice(0, 30).map(el => ({
      text: (el.textContent || (el as HTMLInputElement).value || el.getAttribute('aria-label') || '').trim().slice(0, 80),
      selector: cssSelector(el),
    }));
  const links = controls<HTMLAnchorElement>('a[href]', 30).map(a => ({
    text: (a.textContent || '').trim().slice(0, 80),
    href: a.href.replace(/[?#].*$/, ''),
  }));
  const hasLoginForm = inputs.some(i => i.type === 'password');
  const hasTotpField = inputs.some(i =>
    i.autocomplete === 'one-time-code' || /otp|totp|2fa|codigo|code|token/i.test(i.name + ' ' + i.id + ' ' + i.placeholder));
  const hasCaptcha = Boolean(document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], .g-recaptcha, .h-captcha, .cf-turnstile'));
  const hasPasskey = Boolean(document.querySelector('[autocomplete*="webauthn"]'));
  return {
    url: location.href.replace(/[?#].*$/, ''),
    title: document.title,
    textSummary: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, limit),
    inputs,
    buttons,
    links,
    hasLoginForm,
    hasTotpField,
    hasCaptcha,
    hasPasskey,
  };
}
const SNAPSHOT_FN = collectSnapshot.toString();

interface Snapshot {
  url: string; title: string; textSummary: string;
  inputs: JsonRecord[]; buttons: JsonRecord[]; links: { text: string; href: string }[];
  hasLoginForm: boolean; hasTotpField: boolean; hasCaptcha: boolean; hasPasskey: boolean;
}

interface TabAction {
  kind: 'click' | 'fill' | 'submit';
  selector: string;
  text: string;
  value: string;
  sensitive: boolean;
  expectedOrigin?: string;
}

function performTabAction({ kind, selector, text, value, sensitive, expectedOrigin }: TabAction): JsonRecord {
  if (expectedOrigin !== undefined && location.origin !== expectedOrigin) return { ok: false, error: 'ORIGIN_CHANGED' };
  const crossOrigin = { ok: false, error: 'CROSS_ORIGIN_FORM_ACTION' };
  const submitter = (el: Element | null): HTMLButtonElement | HTMLInputElement | undefined => {
    const control = el?.closest?.('button,input') as HTMLButtonElement | HTMLInputElement | null;
    return control && (control.type === 'submit' || control.type === 'image') ? control : undefined;
  };
  function allowed(form: HTMLFormElement, button?: HTMLButtonElement | HTMLInputElement, origin = expectedOrigin): boolean {
    if (origin === undefined) return true;
    try {
      return [form.getAttribute('action'), button?.getAttribute('formaction')].every(value => {
        const url = new URL(value || location.href, document.baseURI);
        return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin === origin;
      });
    } catch { return false; }
  }

  if (kind === 'click') {
    let el = selector ? document.querySelector<HTMLElement>(selector) : null;
    if (!el && text) {
      el = [...document.querySelectorAll<HTMLElement>('button, a, input[type="submit"], input[type="button"], [role="button"]')]
        .find(node => (node.textContent || (node as HTMLInputElement).value || '').trim().toLowerCase().includes(text.toLowerCase())) || null;
    }
    if (!el) return { ok: false, error: 'ELEMENT_NOT_FOUND' };
    el.scrollIntoView({ block: 'center' });
    const button = submitter(el);
    if (button?.form && !allowed(button.form, button)) return crossOrigin;
    el.click();
    return { ok: true, tag: el.tagName.toLowerCase(), url: location.href };
  }

  if (kind === 'fill') {
    const el = selector ? document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector) : null;
    if (!el) return { ok: false, error: 'ELEMENT_NOT_FOUND' };
    const form = el.form;
    if (form && (sensitive || el.type === 'password' || expectedOrigin !== undefined)) {
      const origin = expectedOrigin ?? location.origin;
      if (!allowed(form, undefined, origin)) return crossOrigin;
      for (const control of document.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button[formaction],input[formaction]')) {
        if (control.form === form && submitter(control) && !allowed(form, control, origin)) return crossOrigin;
      }
    }
    el.focus();
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true, filled: true, sensitive: sensitive || el.type === 'password' };
  }

  const el = selector ? document.querySelector(selector) : document.activeElement;
  const button = submitter(el);
  const form = button?.form ?? (el?.closest ? el.closest('form') : document.querySelector<HTMLFormElement>('form'));
  if (form) {
    if (!allowed(form, button)) return crossOrigin;
    if (typeof form.requestSubmit === 'function') {
      if (button) form.requestSubmit(button);
      else form.requestSubmit();
    }
    else form.submit();
  } else if (el) {
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
  } else {
    return { ok: false, error: 'FORM_NOT_FOUND' };
  }
  return { ok: true, submitted: true };
}
const TAB_ACTION_EXPR = performTabAction.toString();

function addControls(dest: JsonRecord[], source: JsonRecord[], limit: number): void {
  dest.push(...source.slice(0, limit - dest.length).map(control => ({ ...control, inSubframe: true })));
}

async function snapshotTab(session: TabSession, limit: number, pinned?: Awaited<ReturnType<typeof snapshotFrame>>) {
  const expression = pageCall(SNAPSHOT_FN, limit);
  const readPinned = async ({ target, frame }: NonNullable<typeof pinned>) => {
    const world = await isolatedWorld(target, frame.id);
    if (!world) throw new Error('ISOLATED_WORLD_UNAVAILABLE');
    session.check();
    return evaluate(target, expression, world);
  };
  const main = (pinned ? await readPinned(pinned) : await evaluateIsolated(session, expression)) as Snapshot | undefined;
  if (!main) return { supportsOriginGuard: true };
  main.textSummary = main.textSummary.slice(0, limit);
  if (!pinned && (!main.textSummary || !(main.inputs.length + main.buttons.length + main.links.length))) {
    const frames = await listTabFrames(session, 12, { order: 'snapshot' });
    session.check();
    const snapshots = await Promise.all(frames.map(async ({ frame, target }) => {
      try {
        const world = await isolatedWorld(target, frame.id);
        session.check();
        if (world) return await evaluate(target, expression, world) as Snapshot | undefined;
      } catch { /* The frame may have navigated or detached. */ }
    }));
    session.check();
    for (const child of snapshots) {
      if (!child) continue;
      main.title ||= child.title;
      if (child.textSummary) main.textSummary = [main.textSummary, child.textSummary].filter(Boolean).join(' ').slice(0, limit);
      addControls(main.inputs, child.inputs, 40);
      addControls(main.buttons, child.buttons, 30);
      main.links.push(...child.links.slice(0, 30 - main.links.length));
      main.hasLoginForm ||= child.hasLoginForm;
      main.hasTotpField ||= child.hasTotpField;
      main.hasCaptcha ||= child.hasCaptcha;
      main.hasPasskey ||= child.hasPasskey;
    }
  }
  main.url = redactUrl(main.url);
  for (const link of main.links) link.href = redactUrl(link.href);
  return { ...main, supportsOriginGuard: true };
}

function urlOrigin(raw: string): string | undefined {
  try { return new URL(raw).origin; } catch { return undefined; }
}

async function snapshotFrame(tab: TabSession, { origin, frameId, documentId }: {
  origin: string; frameId: number; documentId: string;
}) {
  const stale = () => new Error('STALE_REF');
  const request = chrome.webNavigation?.getFrame?.({ tabId: tab.tabId, frameId });
  const current = await request?.catch(() => undefined);
  if ((!current && request !== undefined) || (current && (current.documentId !== documentId ||
      (current.documentLifecycle !== undefined && current.documentLifecycle !== 'active') ||
      urlOrigin(current.url) !== origin))) throw stale();
  const tree = await frameTree(tab.root).catch(() => { throw stale(); });
  let match = { target: tab.root, frame: tree.frame, frameKey: '' };
  if (frameId !== 0) {
    if (!current) throw stale();
    const frames = await listTabFrames(tab, Infinity, { root: tree });
    const matches = frames.filter(({ frame }) => frame.id !== tree.frame.id &&
      frame.url + (frame.urlFragment ?? '') === current.url);
    if (matches.length !== 1) throw stale();
    match = matches[0]!;
  }
  if ((match.frame.securityOrigin ?? urlOrigin(match.frame.url)) !== origin ||
      (current && match.frame.url + (match.frame.urlFragment ?? '') !== current.url)) throw stale();
  tab.check();
  return match;
}

function budgetSnapshot(snapshot: JsonRecord, size: number): JsonRecord {
  const length = () => JSON.stringify(snapshot).length;
  if (length() <= size) return snapshot;
  const summary = textArg(snapshot.textSummary);
  if ('textSummary' in snapshot) snapshot.textSummary = '';
  for (const key of ['links', 'buttons', 'inputs']) {
    const values = snapshot[key];
    if (Array.isArray(values)) while (values.length && length() > size) values.pop();
  }
  for (const key of ['url', 'title', 'links', 'buttons', 'inputs', 'hasPasskey', 'hasCaptcha',
    'hasTotpField', 'hasLoginForm', 'supportsOriginGuard', 'textSummary']) {
    if (length() <= size) break;
    delete snapshot[key];
  }
  if ('textSummary' in snapshot) {
    let low = 0;
    let high = Math.min(summary.length, size);
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      snapshot.textSummary = summary.slice(0, middle);
      if (length() <= size) low = middle;
      else high = middle - 1;
    }
    snapshot.textSummary = summary.slice(0, low);
  }
  return snapshot;
}

async function captureSnapshot(args: JsonRecord, ctx: LiveExecContext) {
  const raw = asRecord(args.target);
  const parsed = DocumentRefSchema.safeParse(raw.document);
  const size = typeof args.tokenBudget === 'number' && Number.isFinite(args.tokenBudget)
    ? Math.max(4, Math.trunc(args.tokenBudget) * 4) : undefined;
  const limit = Math.min(1200, size ?? Infinity);
  const capture = async (tab: TabSession, pinned?: Awaited<ReturnType<typeof snapshotFrame>>) => {
    let snapshot: JsonRecord;
    if (args.scope !== undefined) {
      const scope = textArg(args.scope);
      let ref: ReturnType<typeof lookupRef>;
      try { ref = lookupRef(tab.tabId, scope); } catch { throw new Error('REF_STALE'); }
      if (pinned && (ref.frameKey !== pinned.frameKey || ref.frameId !== pinned.frame.id ||
          !ref.loaderId || ref.loaderId !== pinned.frame.loaderId)) throw new Error('REF_STALE');
      const tree = await readPageTree(tab, { scope, maxChars: limit });
      snapshot = { url: tree.url, title: tree.title, textSummary: tree.text, supportsOriginGuard: true };
    } else {
      snapshot = await snapshotTab(tab, limit, pinned);
    }
    return size === undefined ? snapshot : budgetSnapshot(snapshot, size);
  };
  if (args.target === undefined) {
    const tabId = resolveTabId(args);
    return withTab(tabId, ctx, capture);
  }
  const { origin } = raw;
  if (!parsed.success || typeof origin !== 'string' || !/^https?:\/\//.test(origin) || urlOrigin(origin) !== origin ||
      (args.tabId !== undefined && args.tabId !== parsed.data.tabId)) throw new Error('INVALID_TARGET');
  const { tabId, frameId, documentId, generation } = parsed.data;
  const target = { origin, frameId, documentId, generation };
  return withTab(tabId, ctx, async tab => {
    const before = await snapshotFrame(tab, target);
    const navSeq = tab.navSeq;
    try {
      return await capture(tab, before);
    } finally {
      const after = await snapshotFrame(tab, target);
      await ctx.authorizeTab?.(tabId, 'read', target);
      if (navSeq !== tab.navSeq || before.frame.id !== after.frame.id || before.frame.loaderId !== after.frame.loaderId) {
        throw new Error('STALE_REF');
      }
      tab.check();
    }
  }, false, 'read', target);
}

async function withResult(
  args: JsonRecord, ctx: LiveExecContext, fn: (tab: TabSession) => Promise<object>,
  access: 'read' | 'write' = 'read', focus = false, tabId = resolveTabId(args),
) {
  return withTab(tabId, ctx, async tab => ({ tabId, ...await fn(tab) }), focus, access);
}

let reloadTimer: ReturnType<typeof setTimeout> | undefined;

export function cancelPendingReload(): void {
  clearTimeout(reloadTimer);
  reloadTimer = undefined;
}

type LiveHandler = (args: JsonRecord, ctx: LiveExecContext) => Promise<unknown>;
const handlers: Partial<Record<LiveActionName, LiveHandler>> = {
  async 'permissions.get'() { return { level: await readLevel() }; },
  async 'permissions.raise'(args) { return { level: await updatePermission(args.level, false) }; },
  async 'permissions.schedule'(args, ctx) {
    try {
      await askApproval({ message: scheduleApprovalMessage(textArg(args.recipeId)),
        timeoutMs: (ctx.deadline ?? Infinity) - Date.now() - 200, signal: ctx.signal });
      return { approved: true };
    } catch { return { approved: false }; }
  },
  async 'tabs.list'(_args, ctx) {
    const queried = await chrome.tabs.query({});
    const tabs = ctx.filterAllowedTabs ? await ctx.filterAllowedTabs(queried) : queried;
    return tabs.map(t => ({
      id: t.id ?? null,
      windowId: t.windowId ?? null,
      active: Boolean(t.active),
      title: t.title ?? '',
      url: redactUrl(t.url ?? ''),
    }));
  },

  async 'tabs.open'(args, ctx) {
    if (ctx.authorizeTab) requireWrite(await readLevel());
    const url = textArg(args.url);
    if (!/^https?:\/\//i.test(url) || !URL.canParse(url)) throw new Error('INVALID_URL');
    ctx.checkSite?.(url);
    const target = new URL(url);
    const active = !ctx.authorizeTab && args.active === true;
    const reuseExisting = args.reuseExisting !== false;
    // By default the agent works in its own space and never reuses the user's tabs.
    const space = args.reuseUserTabs === true ? undefined : spaceName(args.space);
    let tab: chrome.tabs.Tab | undefined;
    let reused = false;
    let expectNavigation = false;
    let previousUrl: string | undefined;
    const newTabSpace = space ?? (ctx.authorizeTab ? spaceName(args.space) : undefined);
    if (isSafeInteger(args.tabId)) {
      await ctx.authorizeTab?.(args.tabId, 'write');
      previousUrl = (await readTab(args.tabId))?.url;
      checkContext(ctx);
      expectNavigation = true;
      ctx.checkSite?.(url);
      tab = await chrome.tabs.update(args.tabId, { url, active });
    } else {
      if (reuseExisting) {
        let openTabs = space ? await spaceTabs(space) : await chrome.tabs.query({});
        if (!space && ctx.filterAllowedTabs) openTabs = await ctx.filterAllowedTabs(openTabs);
        const existing = openTabs.find(t => {
          if (t.id === undefined || !t.url || !URL.canParse(t.url)) return false;
          const current = new URL(t.url);
          return args.reuseExactUrl === true ? current.href === target.href : current.origin === target.origin;
        });
        if (existing?.id !== undefined) {
          // Same site but another page: take the reused tab to the requested address, in the background.
          await ctx.authorizeTab?.(existing.id, 'write');
          checkContext(ctx);
          previousUrl = existing.url;
          const sameUrl = previousUrl === target.href;
          // Opening the page it already shows reloads it, so the agent never reads stale data.
          // reuseExactUrl callers (login, recipes) keep the page as it is.
          const reload = sameUrl && args.reuseExactUrl !== true;
          expectNavigation = !sameUrl || reload;
          const update = { ...(!sameUrl ? { url } : {}), ...(active ? { active: true } : {}) };
          ctx.checkSite?.(url);
          tab = Object.keys(update).length ? (await chrome.tabs.update(existing.id, update)) ?? existing : existing;
          if (reload) await chrome.tabs.reload(existing.id);
          reused = true;
        }
      }
      if (!tab) {
        checkContext(ctx);
        const windowId = (space ? await spaceWindowId(space) : undefined) ?? await normalWindowId();
        checkContext(ctx);
        // Establish ownership before a restricted tab can start following redirects.
        const startBlank = ctx.guardNewTabs && newTabSpace !== undefined;
        ctx.checkSite?.(url);
        tab = await chrome.tabs.create({ url: startBlank ? 'about:blank' : url, active, ...(windowId !== undefined ? { windowId } : {}) });
        if (newTabSpace && tab?.id !== undefined) {
          const tabId = tab.id;
          ctx.trackTab?.(tabId);
          try {
            await addToSpace(tabId, newTabSpace, tab.windowId ?? windowId);
            if (startBlank) {
              checkContext(ctx);
              ctx.checkSite?.(url);
              previousUrl = 'about:blank';
              expectNavigation = true;
              await chrome.tabs.update(tabId, { url });
            }
          } catch (error) {
            if (chrome.tabs.remove) await retryTabEdit(() => chrome.tabs.remove(tabId)).catch(() => undefined);
            throw error;
          }
        }
      }
    }
    if (!tab || tab.id === undefined) throw new Error('TAB_CREATE_FAILED');
    ctx.trackTab?.(tab.id);
    const tabId = tab.id;
    let stillLoading = false;
    const loaded = await waitForTabComplete(tabId, ctx, {
      expectNavigation, ...(previousUrl !== undefined ? { previousUrl } : {}),
    }).catch(async (error: unknown) => {
      if (!(error instanceof Error) || error.message !== 'TAB_LOAD_TIMEOUT') throw error;
      // Pages with endless ads or trackers never report "complete". Once the new page is in, it can be read anyway.
      const current = await readTab(tabId);
      const arrived = current?.status === 'loading' && !current.pendingUrl && !!current.url && URL.canParse(current.url) &&
        new URL(current.url).origin === target.origin && (current.url !== previousUrl || previousUrl === target.href);
      if (!arrived) throw error;
      stillLoading = true;
      return current;
    });
    if (ctx.guardNewTabs) await ctx.authorizeTab?.(tabId, 'read');
    if (loaded.url) ctx.checkSite?.(loaded.url);
    const resultSpace = reused ? space : newTabSpace;
    const inSpace = resultSpace && typeof args.tabId !== 'number' ? { space: resultSpace } : {};
    return { id: loaded.id ?? tabId, url: redactUrl(loaded.url ?? url), title: loaded.title ?? '', active, ...(reused ? { reused } : {}),
      ...(stillLoading ? { stillLoading } : {}), ...inSpace };
  },

  async 'extension.reload'() {
    // Reloads the unpacked extension from disk after a build; the reply goes out first.
    cancelPendingReload();
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined;
      chrome.runtime.reload();
    }, 300);
    return { reloading: true };
  },

  async 'spaces.list'() { return listSpaces(); },

  async 'space.close'(args, ctx) { return closeSpace(spaceName(args.space), { protectActive: true, ctx }); },

  async 'tab.close'(args, ctx) { return closeOwnedTab(resolveTabId(args), ctx); },

  async 'tab.tree'(args, ctx) {
    const tabId = resolveTabId(args);
    const maxChars = clampNumber(Number(args.maxChars) || 15_000, 500, 100_000);
    const opts = {
      maxChars, debug: args.debug === true, diff: args.diff === true,
      ...pickOptions(args, { interactiveOnly: 'boolean', filter: 'string', scope: 'string' }),
    };
    return withResult(args, ctx, tab => readPageTree(tab, opts), 'read', false, tabId);
  },

  async 'tab.read'(args, ctx) {
    const opts = pickOptions(args, {
      maxChars: 'number', scope: 'string', includeLinks: 'boolean', search: 'string',
    });
    return withResult(args, ctx, tab => readPageArticle(tab, opts));
  },

  async 'tab.screenshot'(args, ctx) {
    const { format, ref } = args;
    const find = resolveFindQuery(args.find);
    const opts: ScreenshotOptions = {
      ...(format === 'webp' || format === 'png' || format === 'jpeg' ? { format } : {}),
      ...pickOptions(args, { quality: 'number', fullPage: 'boolean', maxWidth: 'number' }),
      ...(typeof ref === 'string' && ref ? { ref } : {}),
      ...(find ? { find } : {}),
      ...pickOptions(args, { maskSensitive: 'boolean', annotate: 'boolean' }),
    };
    return withResult(args, ctx, tab => captureTabScreenshot(tab, opts), opts.maskSensitive === false ? 'write' : 'read');
  },

  async 'tab.diagnostics'(args, ctx) {
    const opts = pickOptions(args, {
      listenMs: 'number', slowMs: 'number', limit: 'number', includeWarnings: 'boolean', requests: 'boolean',
    });
    return withResult(args, ctx, tab => readPageDiagnostics(tab, opts));
  },

  async 'tab.timings'(args, ctx) {
    const tabId = resolveTabId(args);
    const limit = clampNumber(Number(args.limit) || 10, 1, 50);
    return withResult(args, ctx, tab => readPageTimings(tab, limit), 'read', false, tabId);
  },

  async 'tab.tables'(args, ctx) {
    const opts = pickOptions(args, {
      ref: 'string', index: 'number', maxRows: 'number',
    });
    return withResult(args, ctx, tab => extractTables(tab, opts));
  },

  async 'tab.state_blocks'(args, ctx) {
    const tabId = resolveTabId(args);
    return withTab(tabId, ctx, collectStateBlocks);
  },
  async 'tab.fields'(args, ctx) {
    const tabId = resolveTabId(args);
    if (!Array.isArray(args.selectors) || args.selectors.length > 30) throw new Error('INVALID_FIELDS');
    const selectors = args.selectors.map(value => {
      const { label, ref } = asRecord(value);
      if (typeof label === 'string') return { label };
      if (typeof ref === 'string') return { ref };
      throw new Error('INVALID_FIELDS');
    });
    return withTab(tabId, ctx, tab => extractFields(tab, selectors));
  },

  async 'tab.fetch'(args, ctx) {
    const tabId = resolveTabId(args);
    const opts = pickOptions(args, { maxChars: 'number' });
    if (typeof args.url !== 'string') throw new Error('INVALID_URL');
    const url = args.url;
    ctx.checkSite?.(url);
    return withResult(args, ctx, tab => fetchInSession(tab, url, opts), 'write', false, tabId);
  },

  async 'user.handover'(args, ctx) {
    const reason = args.reason as Parameters<typeof handover>[0]['reason'];
    const handoverId = typeof args.handoverId === 'string' ? args.handoverId : undefined;
    if (args.handoverId !== undefined && !handoverId) throw new Error('HANDOVER_UNKNOWN');
    if (!handoverId && !HANDOVER_REASONS.includes(reason!)) throw new Error('INVALID_REASON');
    if (isSafeInteger(args.tabId)) await ctx.authorizeTab?.(args.tabId, 'write');
    let point: { backendNodeId: number } | undefined;
    if (typeof args.ref === 'string' && args.ref) {
      if (!isSafeInteger(args.tabId)) throw new Error('MISSING_TAB_ID');
      const { frameKey, backendNodeId } = lookupRef(args.tabId, args.ref);
      // The card lives in the main document; refs in other frames only get the corner card.
      if (!frameKey) point = { backendNodeId };
    }
    checkContext(ctx);
    return handover({
      ...(reason ? { reason } : {}), ...(handoverId ? { handoverId } : {}), ...(point ? { point } : {}),
      ...(isSafeInteger(args.tabId) ? { tabId: args.tabId } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}), ...(handoverId && args.end === true ? { end: true } : {}),
      ...pickOptions(args, { message: 'string', timeoutMs: 'number' }),
    });
  },

  async 'download.watch'(args, ctx) {
    const origin = args.origin;
    if (origin !== undefined && (typeof origin !== 'string' || !/^https?:\/\//.test(origin) || urlOrigin(origin) !== origin)) {
      throw new Error('INVALID_ORIGIN');
    }
    let allowedOrigin = origin;
    if (args.tabId !== undefined) {
      const tabId = resolveTabId(args);
      await ctx.authorizeTab?.(tabId, 'read');
      const tabOrigin = urlOrigin((await readTab(tabId))?.url ?? '');
      if (!tabOrigin || !/^https?:\/\//.test(tabOrigin) || (origin !== undefined && origin !== tabOrigin)) {
        throw new Error('INVALID_ORIGIN');
      }
      allowedOrigin = tabOrigin;
    }
    checkContext(ctx);
    const download = await watchDownload({
      onlyAuthorized: true,
      ...(allowedOrigin !== undefined ? { origin: allowedOrigin } : {}),
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...pickOptions(args, { downloadId: 'number', urlContains: 'string', timeoutMs: 'number' }),
    });
    if (allowedOrigin && urlOrigin(download.url) !== allowedOrigin) throw new Error('DOWNLOAD_NOT_AUTHORIZED');
    return download;
  },

  async 'tab.set_files'(args, ctx) {
    const tabId = resolveTabId(args);
    const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
    if (!paths.length || paths.some(path => !/^(?:[a-zA-Z]:[\\/]|\/)/.test(path) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path))) {
      throw new Error('INVALID_PATHS');
    }
    return withResult(args, ctx, async tab => {
      const level = await readLevel();
      requireWrite(level);
      const ref = String(args.ref);
      const { backendNodeId, frameKey, frameId } = lookupRef(tabId, ref);
      const target = tab.target(frameKey);
      const url = await readFrameOrigin(target, frameId) ?? '';
      const approvedBy = await approveAction(level, 'upload', { url, delicate: true,
        point: target.sessionId ? undefined : { backendNodeId } }, tab);
      const before = await approvalImage(tab);
      const result = await setFileInput(tab, ref, paths);
      const after = await approvalImage(tab);
      return { ...result, delicate: true, approvedBy, ...((before || after) && { evidence: { before, after } }) };
    }, 'write', true, tabId);
  },

  async 'tab.wait'(args, ctx) { return withResult(args, ctx, tab => runSteps(tab, { ...args, readOnly: true })); },

  async 'tab.run'(args, ctx) {
    return withResult(args, ctx, tab => runSteps(tab, args, ctx.sendPdf), 'write', true);
  },

  async 'tab.recipe_record'(args, ctx) {
    const tabId = resolveTabId(args);
    await ctx.authorizeTab?.(tabId, 'write');
    if (args.record === 'start') {
      const { url } = await readTab(tabId) ?? {};
      return startRecording(tabId, url ?? '', args, ctx);
    }
    if (args.record !== 'stop') throw new Error('INVALID_REQUEST');
    return stopRecording(tabId);
  },

  'tab.snapshot': captureSnapshot,

  async 'tab.act'(args, ctx) {
    const tabId = resolveTabId(args);
    const { kind } = args;
    if (kind !== 'click' && kind !== 'fill' && kind !== 'submit') throw new Error('UNSUPPORTED_ACT_KIND');
    const options: TabAction = {
      kind,
      selector: textArg(args.selector),
      text: kind === 'click' ? textArg(args.text) : '',
      value: kind === 'fill' ? textArg(args.value) : '',
      sensitive: args.sensitive === true,
      ...pickOptions(args, { expectedOrigin: 'string' }),
    };
    const expr = pageCall(TAB_ACTION_EXPR, options);
    const response = await withTab(tabId, ctx, async tab => {
      if (ctx.authorizeTab) {
        const url = await readFrameOrigin(tab.root) ?? '';
        await approveAction(await readLevel(), kind === 'submit' ? 'press' : kind, { url, delicate: kind !== 'fill' }, tab);
        if (await readFrameOrigin(tab.root) !== url) throw new Error('APPROVAL_TARGET_CHANGED');
      }
      tab.check();
      return evaluate(tab.root, expr).catch(error => {
        if (kind === 'fill' && options.sensitive) throw new Error('SENSITIVE_FILL_FAILED');
        throw error;
      });
    }, false, 'write');
    const result = asRecord(response);
    return kind === 'click' && typeof result.url === 'string' ? { ...result, url: redactUrl(result.url) } : response;
  },
};

export async function executeLiveAction(action: string, rawArgs: unknown, ctx: LiveExecContext): Promise<unknown> {
  checkContext(ctx);
  if (!Object.hasOwn(handlers, action)) throw new Error('UNSUPPORTED_ACTION');
  const args = asRecord(rawArgs);
  if (ctx.authorizeTab && (['tab.close', 'space.close', 'extension.reload', 'tab.fetch'].includes(action) ||
      (action === 'tab.screenshot' && args.maskSensitive === false))) requireWrite(await readLevel());
  return handlers[action as LiveActionName]!(args, ctx);
}
