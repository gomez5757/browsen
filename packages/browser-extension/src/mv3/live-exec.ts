import { asksToStay } from './foreign-frames.js';
import { isSharedTab, matches, ownership, owns, register, revoke } from './ownership.js';
import type { LiveActionName as ProtocolAction } from '@browsen/core-protocol/extension';
import { checkEval, evalSteps, freeJs } from './free-js.js';
type LiveActionName = ProtocolAction | 'tab.eval';
import { EMULATION_METHODS, parseDocumentRef } from './protocol.js';
import { E_HAND, isHandedOver, DONE, BLANK, E_CLOSED, E_NAV, E_STALE, E_AUTH, E_CHG, E_INV, E_WORLD, ICON_128, S_ACT, S_WR as WRITE, all, ch, checkContext, clamp, cTabs, E_CANCEL, E_DEADLINE, E_NOMATCH, E_ORIGIN as E_ORG_CHG, evaluate, evaluateIsolated, fail, frameTree, getTab, hasOwn, isArr, isErr, isFin, isInt, isNum, isRecord, isStr, isolatedWorld, jStr, keys, listTabFrames, max, min, nonEmpty, nop, now, onAbort, pageCall, parseUrl, pr, quiet, stopTimer, tabUrl, timer, toggleListeners, trunc, urlOrigin, uuid, withTabSession, type LiveExecContext, type TabAuthorizationTarget, type TabSession } from './cdp-session.js';
import { readPageDiagnostics } from './page-diagnostics.js';
import { withCssCoverage } from './coverage.js';
import { checkEmulation, withEmulation } from './emulation.js';
import { collectStateBlocks, extractTables, fetchInSession } from './page-data.js';
import { extractFields } from './page-fields.js';
import { readPageArticle } from './page-read.js';
import { performanceFields, readPageTimings } from './page-timings.js';
import { auditPageAccessibility, readPerformance } from './page-performance.js';
import { exportSiteSession, importSiteSession, readSiteStorage, type SiteSession } from './page-storage.js';
import { callWebmcpTool, listWebmcpTools } from './page-webmcp.js';
import { captureTabScreenshot, whilePainting, type ScreenshotOptions } from './page-screenshot.js';
import { pageScript } from './page-scripts.js';
import { findElement, lookupRef, normalizeName, readFrameOrigin, readPageTree, stale, type FindQuery } from './page-tree.js';
import { keepSite, runSteps, tryParseFind } from './run-steps.js';
import { addToSpace, closeOwnedTab, closeSpace, listSpaces, privateTabIds, protectTabLocation, spaceName, spaceTabs, spaceWindowId, tabLocation } from './spaces.js';
import { dropFilesAt, fileInputError, handover, HANDOVER_REASONS, setFileInput, watchDownload } from './user-io.js';
import { redactUrl } from './urls.js';
import { startRecording, stopRecording } from './recipe-recording.js';
import { approvalImage, approveAction, approveBatch, approveNavigation, askApproval, batchApproval, classifyAction, ensurePermissionRules, readLevel, requireWrite, scheduleApprovalMessage, updatePermission } from './permissions.js';
import { collectPage } from './page-collect.js';

export type { LiveExecContext } from './cdp-session.js';

type JsonRecord = Record<string, unknown>;
const rec = (v: unknown): JsonRecord => isRecord(v) ? v : {};
const txt = (v: unknown) => isStr(v) ? v : '';
const HTTP_RE = /^https?:\/\//i;
const E_ORIGIN = 'INVALID_ORIGIN', E_FIELDS = 'INVALID_FIELDS', E_URL = 'INVALID_URL', K_ORG = 'expectedOrigin:s';
const TMAP: Record<string, string> = { s: 'string', n: 'number', b: 'boolean' };

function pick<T = JsonRecord>(args: JsonRecord, spec: string): T {
  const out: JsonRecord = {};
  for (const item of spec.split(',')) {
    const [k, t] = item.split(':');
    if (typeof args[k!] === TMAP[t!]) out[k!] = args[k!];
  }
  return out as T;
}

const resolveFindQuery = tryParseFind;

const tabIdOf = (args: JsonRecord): number => isInt(args.tabId) && args.tabId >= 0 ? args.tabId : fail('MISSING_TAB_ID');

const withTab = <T>(id: number, ctx: LiveExecContext, fn: (tab: TabSession) => Promise<T>,
  focus = false, access: 'read' | 'write' = 'read', target?: TabAuthorizationTarget,
) => withTabSession(id, ctx, access === WRITE ? tab => keepSite(tab, () => fn(tab)) : fn, { focus, access, ...(target && { target }) });

async function normalWindowId(): Promise<number | undefined> {
  const w = ch()?.windows, q = { windowTypes: ['normal'] as ['normal'] };
  if (!w) return;
  const f = await quiet(w.getLastFocused?.(q));
  const safe = (x?: chrome.windows.Window) => x?.type === 'normal' && !x.incognito && x.id !== undefined && x.id >= 0;
  if (safe(f)) return f!.id;
  return (await quiet(w.getAll?.(q)))?.find(safe)?.id;
}

async function discard(tab: chrome.tabs.Tab, ctx: LiveExecContext) {
  const id = tab.id!;
  // Dropped first, so losing the tab does not replace the reason it failed.
  ctx.onTab?.(id, false);
  const cur = await getTab(id);
  if (cur && !cur.active && cur.windowId === tab.windowId && matches(cur, ownership(id)?.ownerId)) await quiet(chrome.tabs.remove(id));
  revoke(id);
}

async function waitForTabComplete(
  tabId: number, ctx?: Pick<LiveExecContext, 'signal' | 'deadline'>,
  { expectNavigation = false, previousUrl, timeoutMs = 15_000 }: { expectNavigation?: boolean; previousUrl?: string; timeoutMs?: number } = {},
): Promise<chrome.tabs.Tab> {
  if (ctx) checkContext(ctx);
  const { signal, deadline } = ctx ?? {}, rem = deadline === undefined ? Infinity : deadline - now(), tabs = ch()?.tabs;
  return pr((resolve, reject) => {
    let settled = false, nav = false, grace: ReturnType<typeof setTimeout> | undefined, off: () => void = nop;
    const t = timer(() => finish(new Error(rem <= timeoutMs ? E_DEADLINE : 'TAB_LOAD_TIMEOUT')), min(timeoutMs, rem));
    const onRemoved = (id: number) => { if (id === tabId) finish(new Error(E_CLOSED)); };
    const onUpdated = (id: number, info: { status?: string; url?: string }, tab: chrome.tabs.Tab) => {
      if (id !== tabId) return;
      if (info.status === 'loading' || (info.url !== undefined && info.url !== previousUrl)) nav = true;
      if ((info.status ?? tab.status) === DONE && (!expectNavigation || nav || tab.url !== previousUrl)) finish(tab);
    };
    const pairs: [{ addListener?: Function; removeListener?: Function } | undefined, Function][] = [[tabs?.onUpdated, onUpdated], [tabs?.onRemoved, onRemoved]];
    const finish = (res: chrome.tabs.Tab | Error) => {
      if (settled) return;
      settled = true; stopTimer(t); stopTimer(grace); toggleListeners(pairs, false); off();
      try { if (ctx) checkContext(ctx); if (res instanceof Error) throw res; resolve(res); } catch (e) { reject(e); }
    };
    const readCur = async (after = false) => {
      const cur = await getTab(tabId);
      if (cur?.status === 'loading') nav = true;
      if (settled || cur?.status !== DONE) return;
      if (!expectNavigation || cur.url !== previousUrl || (after && !nav && !cur.pendingUrl)) finish(cur);
      else if (!after) grace = timer(() => void readCur(true), 200);
    };
    off = onAbort(signal, () => finish(new Error(E_CANCEL)));
    toggleListeners(pairs, true); void readCur();
  });
}

export interface Snapshot {
  url: string; title: string; textSummary: string;
  inputs: JsonRecord[]; buttons: JsonRecord[]; links: { text: string; href: string }[];
  hasLoginForm: boolean; hasTotpField: boolean; hasCaptcha: boolean; hasPasskey: boolean;
}
export interface TabAction {
  kind: 'click' | 'fill' | 'submit'; selector: string; text: string; value: string;
  sensitive: boolean; expectedOrigin?: string; dry?: boolean;
}

const addControls = (dest: JsonRecord[], src: JsonRecord[], limit: number) =>
  dest.push(...src.slice(0, limit - dest.length).map(c => ({ ...c, inSubframe: true })));

async function snapshotTab(session: TabSession, limit: number, pinned?: Awaited<ReturnType<typeof snapshotFrame>>) {
  const expr = pageCall(await pageScript(10), 10, limit);
  const readPinned = async ({ target, frame }: NonNullable<typeof pinned>) => {
    const world = await isolatedWorld(target, frame.id) || fail(E_WORLD);
    session.check();
    return evaluate(target, expr, world);
  };
  const main = (pinned ? await readPinned(pinned) : await evaluateIsolated(session, expr)) as Snapshot | undefined;
  if (!main) return { supportsOriginGuard: true };
  main.textSummary = main.textSummary.slice(0, limit);
  if (!pinned && (!main.textSummary || !(main.inputs.length + main.buttons.length + main.links.length))) {
    const frames = await listTabFrames(session, 12, { order: 'snapshot' });
    session.check();
    const snaps = await all(frames.map(async ({ frame, target }) => {
      try { const w = await isolatedWorld(target, frame.id); session.check(); if (w) return await evaluate(target, expr, w) as Snapshot | undefined; } catch { /* detached */ }
    }));
    session.check();
    for (const c of snaps) {
      if (!c) continue;
      main.title ||= c.title;
      if (c.textSummary) main.textSummary = (main.textSummary ? main.textSummary + ' ' + c.textSummary : c.textSummary).slice(0, limit);
      addControls(main.inputs, c.inputs, 40); addControls(main.buttons, c.buttons, 30);
      main.links.push(...c.links.slice(0, 30 - main.links.length));
      for (const k of ['hasLoginForm', 'hasTotpField', 'hasCaptcha', 'hasPasskey'] as const) main[k] ||= c[k];
    }
  }
  main.url = redactUrl(main.url);
  for (const link of main.links) link.href = redactUrl(link.href);
  return { ...main, supportsOriginGuard: true };
}

async function snapshotFrame(tab: TabSession, { origin, frameId, documentId }: { origin: string; frameId: number; documentId: string }) {
  const req = chrome.webNavigation?.getFrame?.({ tabId: tab.tabId, frameId }), cur = await quiet(req);
  if ((!cur && req !== undefined) || (cur && (cur.documentId !== documentId ||
      (cur.documentLifecycle !== undefined && cur.documentLifecycle !== S_ACT) || urlOrigin(cur.url) !== origin))) fail(E_STALE);
  const tree = await frameTree(tab.root).catch(() => fail(E_STALE));
  let match = { target: tab.root, frame: tree.frame, fk: '' };
  if (frameId !== 0) {
    if (!cur) fail(E_STALE);
    const ms = (await listTabFrames(tab, Infinity, { root: tree })).filter(({ frame: f }) => f.id !== tree.frame.id && f.url + (f.urlFragment ?? '') === cur.url);
    if (ms.length !== 1) fail(E_STALE);
    match = ms[0]!;
  }
  if ((match.frame.securityOrigin ?? urlOrigin(match.frame.url)) !== origin ||
      (cur && match.frame.url + (match.frame.urlFragment ?? '') !== cur.url)) fail(E_STALE);
  tab.check();
  return match;
}

function budgetSnapshot(snap: JsonRecord, size: number): JsonRecord {
  const len = () => jStr(snap).length;
  if (len() <= size) return snap;
  const summary = txt(snap.textSummary);
  if ('textSummary' in snap) snap.textSummary = '';
  for (const k of ['links', 'buttons', 'inputs']) { const a = snap[k]; if (isArr(a)) while (a.length && len() > size) a.pop(); }
  for (const k of 'url,title,links,buttons,inputs,hasPasskey,hasCaptcha,hasTotpField,hasLoginForm,supportsOriginGuard,textSummary'.split(',')) {
    if (len() <= size) break;
    delete snap[k];
  }
  if ('textSummary' in snap) {
    let lo = 0, hi = min(summary.length, size);
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; snap.textSummary = summary.slice(0, mid); if (len() <= size) lo = mid; else hi = mid - 1; }
    snap.textSummary = summary.slice(0, lo);
  }
  return snap;
}

async function captureSnapshot(args: JsonRecord, ctx: LiveExecContext) {
  const raw = rec(args.target), docRef = parseDocumentRef(raw.document);
  const size = isNum(args.tokenBudget) && isFin(args.tokenBudget) ? max(4, trunc(args.tokenBudget) * 4) : undefined;
  const limit = min(1200, size ?? Infinity);
  const capture = async (tab: TabSession, pinned?: Awaited<ReturnType<typeof snapshotFrame>>) => {
    let snap: JsonRecord;
    if (args.scope !== undefined) {
      const scope = txt(args.scope);
      let ref: ReturnType<typeof lookupRef>;
      try { ref = lookupRef(tab.tabId, scope); } catch { stale(); }
      if (pinned && (ref.fk !== pinned.fk || ref.frameId !== pinned.frame.id || !ref.loaderId || ref.loaderId !== pinned.frame.loaderId)) stale();
      const tree = await readPageTree(tab, { scope, maxChars: limit });
      snap = { url: tree.url, title: tree.title, textSummary: tree.text, supportsOriginGuard: true };
    } else snap = await snapshotTab(tab, limit, pinned);
    return size === undefined ? snap : budgetSnapshot(snap, size);
  };
  if (args.target === undefined) return withTab(tabIdOf(args), ctx, capture);
  const { origin } = raw;
  if (!docRef || !okOrigin(origin) || (args.tabId !== undefined && args.tabId !== docRef.tabId)) fail('INVALID_TARGET');
  const { tabId, frameId, documentId, generation } = docRef, target = { origin, frameId, documentId, generation };
  return withTab(tabId, ctx, async tab => {
    const before = await snapshotFrame(tab, target), navs = tab.navs;
    try { return await capture(tab, before); } finally {
      const after = await snapshotFrame(tab, target);
      await ctx.auth?.(tabId, 'read', target);
      if (navs !== tab.navs || before.frame.id !== after.frame.id || before.frame.loaderId !== after.frame.loaderId) fail(E_STALE);
      tab.check();
    }
  }, false, 'read', target);
}

const withResult = (args: JsonRecord, ctx: LiveExecContext, fn: (tab: TabSession) => Promise<object>, access: 'read' | 'write' = 'read', focus = false, tabId = tabIdOf(args)) =>
  withTab(tabId, ctx, async tab => ({ tabId, ...await fn(tab) }), focus, access);
const withPick = <T>(spec: string, fn: (tab: TabSession, o: T) => Promise<object>) =>
  (args: JsonRecord, ctx: LiveExecContext) => withResult(args, ctx, tab => fn(tab, pick<T>(args, spec)));
const okOrigin = (v: unknown): v is string => isStr(v) && HTTP_RE.test(v) && urlOrigin(v) === v;

let reloadTimer: ReturnType<typeof setTimeout> | undefined;
export function cancelPendingReload(): void { stopTimer(reloadTimer); reloadTimer = undefined; }

type LiveHandler = (args: JsonRecord, ctx: LiveExecContext) => Promise<unknown>;

async function uploadRef(tab: TabSession, find: FindQuery): Promise<string> {
  const { text } = await readPageTree(tab, { filter: find.name }), wanted = normalizeName(find.name);
  const hidden = [...text.matchAll(/^\[(e\d+)\] file input \(hidden\)(?: "(.*)")?$/gm)]
    .map(m => ({ ref: m[1]!, name: normalizeName(m[2] ?? '') }));
  const whole = hidden.filter(i => i.name === wanted).map(i => i.ref);
  const part = find.exact ? [] : hidden.filter(i => i.name !== wanted && i.name.includes(wanted)).map(i => i.ref);
  if (!whole.length && !part.length) return findElement(tab, find);
  const vis = async (exact: boolean) => {
    const ref = await findElement(tab, { ...find, exact, nth: 0 }).catch((e: unknown) => {
      if (isErr(e, E_NOMATCH)) return;
      throw e;
    });
    return ref && await fileInputError(tab, ref) !== 'NOT_FILE_INPUT' ? [ref] : [];
  };
  let refs = [...await vis(true), ...whole];
  if (!refs.length) refs = [...await vis(false), ...part];
  if (find.nth === undefined && refs.length > 1) fail('FIND_AMBIGUOUS');
  return refs[find.nth ?? 0] ?? fail(E_NOMATCH);
}

let handlersCache: Partial<Record<LiveActionName, LiveHandler>> | undefined;
function getHandlers(): Partial<Record<LiveActionName, LiveHandler>> {
  return handlersCache ??= {
  'permissions.get': async () => ({ level: await readLevel(), methods: EMULATION_METHODS }),
  'permissions.raise': async args => ({ level: await updatePermission(args.level, false) }),
  'permissions.batch': (args, ctx) => approveBatch(args, ctx),
  async 'permissions.schedule'(args, ctx) {
    try {
      await askApproval({ message: scheduleApprovalMessage(txt(args.recipeId), txt(args.summary)),
        timeoutMs: (ctx.deadline ?? Infinity) - now() - 200, signal: ctx.signal });
      return { approved: true };
    } catch (e) { return { approved: false, ...(isErr(e, 'APPROVAL_DENIED') && { denied: true }) }; }
  },
  async 'notify.recipe'(args) {
    const { tabId, ok } = args, both = [chrome.i18n.getMessage(tabId ? 'recordNow' : ok ? 'recipeDone' : 'recipeFailed'), txt(args.recipeId)];
    // The system cuts a long title.
    if (tabId) both.reverse();
    await chrome.notifications.create(`browsen-recipe-${uuid()}#${tabId ?? ''}`, {
      type: 'basic', iconUrl: ICON_128, contextMessage: 'Browsen',
      title: both[0]!,
      message: both[1]!,
    });
    return { shown: true };
  },
  async 'tabs.list'(_args, ctx) {
    const queried = await cTabs().query({});
    const [tabs, priv] = await all([ctx.onlyMine ? ctx.onlyMine(queried) : queried, privateTabIds()]);
    return tabs.map(t => ({
      id: t.id ?? null, windowId: t.windowId ?? null, active: !!t.active,
      ...(t.id !== undefined && isSharedTab(t.id) && { shared: true }),
      owner: ownership(t.id!)?.ownerId,
      ...tabLocation(t, priv),
    }));
  },
  async 'tabs.open'(args, ctx) {
    const level = ctx.auth ? await readLevel() : undefined, ck = () => checkContext(ctx), tidArg = isInt(args.tabId) ? args.tabId : undefined;
    if (level) requireWrite(level);
    const url = txt(args.url), target = HTTP_RE.test(url) ? parseUrl(url) : null;
    if (!target) fail(E_URL);
    ctx.okSite?.(url);
    const dm = rec(args.__daemon), batch = level !== undefined && isStr(dm.planId), privUrl = batch && dm.privateUrl === true;
    const checkNav = async () => {
      if (batch) { const cur = await readLevel(); if (dm.probe === true) requireWrite(cur); else batchApproval(cur, url, dm); }
      ck(); ctx.okSite?.(url);
    };
    if (level) {
      if (tidArg !== undefined && ctx.ownerId !== undefined) await ctx.auth!(tidArg, WRITE);
      const from = tidArg !== undefined ? (await getTab(tidArg))?.url : undefined;
      if (dm.probe !== true || classifyAction(url) === 'oauth') {
        await approveNavigation(level, url, from, undefined, dm.probe === true || (batch ? batchApproval(level, url, dm) : dm.approval === 'schedule'));
      }
      ck();
    }
    const active = false, ct = cTabs(), { ownerId } = ctx;
    const space = args.reuseUserTabs === true ? undefined : spaceName(args.space);
    const newTabSpace = space ?? (ctx.auth ? spaceName(args.space) : undefined);
    let tab: chrome.tabs.Tab | undefined, reused = false, expectNavigation = false, previousUrl: string | undefined;
    if (tidArg !== undefined) {
      await ctx.auth?.(tidArg, WRITE);
      // Someone may be filling it in.
      if (isHandedOver(tidArg)) fail(E_HAND);
      if (await asksToStay(tidArg, false)) fail('DIALOG_OPEN');
      previousUrl = (await getTab(tidArg))?.url;
      expectNavigation = true;
      if (privUrl) await protectTabLocation(tidArg);
      await checkNav();
      tab = await ct.update(tidArg, { url, active });
    } else {
      // Omission keeps same-origin reuse within the owner's space. False skips lookup entirely.
      if (args.reuseExisting !== false && !privUrl) {
        let openTabs = space ? await spaceTabs(space, ownerId) : await ct.query({});
        if (!space && ctx.onlyMine) openTabs = await ctx.onlyMine(openTabs);
        const hidden = await privateTabIds();
        const existing = openTabs.find(t => {
          const cur = t.id !== undefined && !hidden.includes(t.id) && !isHandedOver(t.id) && t.url ? parseUrl(t.url) : null;
          // The tab the user is looking at is never taken to another page.
          return !!cur && (args.reuseExactUrl === true ? cur.href === target.href : cur.origin === target.origin && !(space && t.active));
        });
        // A page with unsaved changes keeps its tab: reusing it would lose them or raise Chrome's question.
        // A recipe starts from the page as it opens, not from what its last run left there.
        const keep = args.reuseExactUrl === true && !args.fresh;
        if (existing?.id !== undefined && (keep || !await asksToStay(existing.id, false))) {
          await ctx.auth?.(existing.id, WRITE);
          ck();
          previousUrl = existing.url;
          expectNavigation = !keep;
          await checkNav();
          tab = existing;
          // Reloading the result of a sent form would ask the user whether to send it again. Only a "#" address needs it.
          if (expectNavigation) await (target.hash && previousUrl === target.href ? ct.reload(existing.id) : ct.update(existing.id, { url }));
          reused = true;
        }
      }
      if (!tab) {
        ck();
        const windowId = (space ? await spaceWindowId(space, ownerId) : undefined) ?? await normalWindowId();
        ck();
        if (ownerId !== undefined && windowId === undefined) fail('NO_BACKGROUND_TARGET');
        const startBlank = (ownerId !== undefined || privUrl || ctx.noNew) && newTabSpace !== undefined;
        await checkNav();
        tab = await ct.create({ url: startBlank ? BLANK : url, active, ...(windowId !== undefined && { windowId }) });
        if (newTabSpace && tab?.id !== undefined) {
          const tid = tab.id;
          if (ownerId !== undefined) {
            try { ck(); } catch (e) { await quiet(ct.remove(tid)); throw e; }
            if (tab.active || tab.windowId !== windowId) fail('NO_BACKGROUND_TARGET');
            register(tid, tab.windowId, ownerId, newTabSpace);
          }
          ctx.onTab?.(tid);
          try {
            await addToSpace(tid, newTabSpace, tab.windowId ?? windowId, ownerId, isStr(args.spaceLabel) ? args.spaceLabel : undefined);
            if (privUrl) await protectTabLocation(tid);
            if (startBlank) {
              previousUrl = BLANK;
              expectNavigation = true;
              await checkNav();
              if (ownerId !== undefined) await ctx.auth!(tid, WRITE);
              ck();
              await ct.update(tid, { url });
            }
          } catch (e) { await discard(tab, ctx); throw e; }
        }
      }
    }
    if (tab?.id === undefined) fail('TAB_CREATE_FAILED');
    const tabId = tab.id;
    ctx.onTab?.(tabId);
    let stillLoading = false;
    const abandon = async (e: unknown) => { if (newTabSpace && !reused && !isNum(args.tabId)) await discard(tab!, ctx); throw e; };
    const loaded = await waitForTabComplete(tabId, ctx, { expectNavigation, ...(previousUrl !== undefined && { previousUrl }) }).catch(async (e: unknown) => {
      if (!isErr(e, 'TAB_LOAD_TIMEOUT')) throw e;
      const cur = await getTab(tabId);
      if (cur?.status !== 'loading' || cur.pendingUrl || !cur.url || (cur.url === previousUrl && previousUrl !== target.href)) return abandon(e);
      stillLoading = true;
      return cur;
    });
    if ((await quiet(ch()?.webNavigation?.getFrame?.({ tabId, frameId: 0 })))?.errorOccurred) await abandon(new Error(E_NAV));
    if (ownerId !== undefined || ctx.noNew) await ctx.auth?.(tabId, 'read');
    const found = loaded.url && urlOrigin(loaded.url), moved = found && found !== target.origin;
    if (found) ctx.okSite?.(loaded.url!);
    // Many addresses lead to another one, such as http to https. A recipe or a sign-in must stay on its own site.
    if (moved && (privUrl || args.reuseExactUrl !== undefined)) await abandon(new Error(E_ORG_CHG));
    const resultSpace = reused ? space : newTabSpace;
    return {
      id: loaded.id ?? tabId, ...tabLocation({ ...loaded, id: tabId, url: loaded.url ?? url }, await privateTabIds()), active: !!loaded.active,
      ...(moved && { redirectedTo: found }), ...(reused ? { reused } : {}), ...(stillLoading ? { stillLoading } : {}), ...(resultSpace && !isNum(args.tabId) ? { space: resultSpace } : {}),
    };
  },
  async 'extension.reload'() {
    cancelPendingReload();
    reloadTimer = timer(() => { reloadTimer = undefined; chrome.runtime.reload(); }, 300);
    return { reloading: true };
  },
  'spaces.list': (_, ctx) => listSpaces(ctx.ownerId, true),
  'space.close': (args, ctx) => closeSpace(spaceName(args.space), { protectActive: true, ctx }),
  'tab.close': (args, ctx) => closeOwnedTab(tabIdOf(args), ctx),
  'tab.tree': (args, ctx) => withResult(args, ctx, tab => readPageTree(tab, {
    maxChars: clamp(Number(args.maxChars) || 15_000, 500, 100_000, 15_000),
    debug: args.debug === true, diff: args.diff === true, ...pick<JsonRecord>(args, 'interactiveOnly:b,filter:s,scope:s'),
  })),
  'tab.read': withPick('maxChars:n,scope:s,includeLinks:b,search:s', readPageArticle),
  'tab.screenshot': (args, ctx) => {
    const { format, ref } = args, find = resolveFindQuery(args.find);
    const opts: ScreenshotOptions = {
      ...(format === 'webp' || format === 'png' || format === 'jpeg' ? { format } : {}),
      ...pick(args, 'quality:n,fullPage:b,maxWidth:n,maskSensitive:b,annotate:b'),
      ...(nonEmpty(ref) && { ref }), ...(find && { find }),
      ...(args.region !== undefined && { region: rec(args.region) as unknown as NonNullable<ScreenshotOptions['region']> }),
    };
    return withResult(args, ctx, tab => withEmulation(tab, args.emulate, () => captureTabScreenshot(tab, opts)),
      opts.maskSensitive === false || args.emulate !== undefined ? WRITE : 'read', !!find?.within);
  },
  'tab.diagnostics': (args, ctx) => withResult(args, ctx, tab => {
    const options = pick<Parameters<typeof readPageDiagnostics>[1]>(args,
      'listenMs:n,slowMs:n,limit:n,includeWarnings:b,requests:b,search:s,sinceLastCall:b,allLevels:b');
    const read = () => readPageDiagnostics(tab, options);
    return args.cssCoverage === true ? withCssCoverage(tab, read) : read();
  }),
  'tab.timings': (args, ctx) => {
    const limit = clamp(Number(args.limit) || 10, 1, 50, 10), perf = pick(args, performanceFields);
    return withResult(args, ctx, async tab => ({ ...await readPageTimings(tab, limit),
      ...(keys(perf).length && { performance: await readPerformance(tab, perf) }) }));
  },
  'tab.accessibility': withPick('limit:n', auditPageAccessibility),
  'tab.webmcp_list': withPick(K_ORG, listWebmcpTools),
  'tab.webmcp_call': (args, ctx) => {
    if (!nonEmpty(args.name)) fail('WEBMCP_TOOL_NOT_FOUND');
    const call = { name: args.name, input: args.input ?? {}, ...pick(args, K_ORG) };
    return withResult(args, ctx, tab => callWebmcpTool(tab, call, ctx.auth), WRITE);
  },
  'tab.storage': (args, ctx) => withResult(args, ctx, readSiteStorage),
  'tab.session_export': (args, ctx) => withResult(args, ctx, exportSiteSession, WRITE),
  'tab.session_import': (args, ctx) => {
    const s = rec(args.session);
    if (!isStr(s.origin) || !isArr(s.cookies) || !isArr(s.localStorage) || !isArr(s.sessionStorage)) fail('SESSION_INVALID_FILE');
    return withResult(args, ctx, tab => importSiteSession(tab, s as unknown as SiteSession), WRITE);
  },
  'tab.tables': withPick('ref:s,index:n,maxRows:n', extractTables),
  'tab.state_blocks': (args, ctx) => withTab(tabIdOf(args), ctx, collectStateBlocks),
  'tab.fields': (args, ctx) => {
    const tabId = tabIdOf(args);
    if (!isArr(args.selectors) || args.selectors.length > 30) fail(E_FIELDS);
    const selectors = args.selectors.map(v => {
      const { label, ref } = rec(v);
      return isStr(label) ? { label } : isStr(ref) ? { ref } : fail(E_FIELDS);
    });
    return withTab(tabId, ctx, tab => extractFields(tab, selectors));
  },
  'tab.fetch': (args, ctx) => {
    const tabId = tabIdOf(args);
    if (!isStr(args.url)) fail(E_URL);
    ctx.okSite?.(args.url);
    return withResult(args, ctx, async tab => {
      const url = args.url as string;
      // With the person's session a plain address can sign out or delete, so it asks as going there does.
      await approveNavigation(await readLevel(), url, url, tab);
      return fetchInSession(tab, url, pick(args, 'maxChars:n'));
    }, WRITE, false, tabId);
  },
  async 'user.handover'(args, ctx) {
    const reason = args.reason as Parameters<typeof handover>[0]['reason'], hid = isStr(args.handoverId) ? args.handoverId : undefined;
    if (args.handoverId !== undefined && !hid) fail('HANDOVER_UNKNOWN');
    if (!hid && !HANDOVER_REASONS.includes(reason!)) fail('INVALID_REASON');
    if (isInt(args.tabId)) await ctx.auth?.(args.tabId, WRITE);
    let point: { backendNodeId: number } | undefined;
    if (nonEmpty(args.ref)) {
      const { fk, backendNodeId } = lookupRef(tabIdOf(args), args.ref);
      if (!fk) point = { backendNodeId };
    }
    checkContext(ctx);
    return handover({
      ...(reason && { reason }), ...(hid && { handoverId: hid }), ...(point && { point }),
      ...(isInt(args.tabId) && { tabId: args.tabId }), ...(ctx.signal && { signal: ctx.signal }),
      ...(hid && args.end === true && { end: true }), ...pick(args, 'message:s,timeoutMs:n'),
    });
  },
  async 'download.watch'(args, ctx) {
    const { origin } = args;
    if (origin !== undefined && !okOrigin(origin)) fail(E_ORIGIN);
    let allowed = origin as string | undefined;
    if (args.tabId !== undefined) {
      const tabId = tabIdOf(args);
      await ctx.auth?.(tabId, 'read');
      const tabOrigin = urlOrigin((await getTab(tabId))?.url ?? '');
      if (!okOrigin(tabOrigin) || (origin !== undefined && origin !== tabOrigin)) fail(E_ORIGIN);
      allowed = tabOrigin;
    }
    checkContext(ctx);
    const dl = await watchDownload({
      onlyAuthorized: true, ...(allowed !== undefined && { origin: allowed }),
      ...(ctx.signal && { signal: ctx.signal }), ...pick(args, 'downloadId:n,urlContains:s,timeoutMs:n'),
    });
    if (allowed && urlOrigin(dl.url) !== allowed) fail('DOWNLOAD_NOT_AUTHORIZED');
    return dl;
  },
  'tab.set_files': (args, ctx) => {
    const tabId = tabIdOf(args), paths = isArr(args.paths) ? args.paths.map(String) : [];
    if (!paths.length || paths.some(p => !/^(?:[a-z]:[\\/]|\/)(?!(?:.*[\\/])?\.\.(?:[\\/]|$))/is.test(p))) fail('INVALID_PATHS');
    return withResult(args, ctx, async tab => {
      const level = await readLevel();
      requireWrite(level);
      // Each name keeps its ending, which tells what kind of file it is.
      const names = paths.map(p => p.split(/[\\/]/).pop()!.replace(/^(.{28}).{4,}(.{12})$/s, '$1…$2'));
      const drop = args.drop === true, find = resolveFindQuery(args.find), at = rec(args.at);
      const ref = isStr(args.ref) ? args.ref : find ? await (drop ? findElement(tab, find) : uploadRef(tab, find)) : undefined;
      if (!ref && !(drop && isNum(at.x) && isNum(at.y) && at.x >= 0 && at.y >= 0)) fail('INVALID_DROP_TARGET');
      const info = ref ? lookupRef(tabId, ref) : undefined, target = info ? tab.target(info.fk) : tab.root;
      const url = info ? await readFrameOrigin(target, info.frameId) ?? '' : (await frameTree(tab.root)).frame.url;
      // Asked first, the person would allow something that cannot happen.
      if (ref && !drop) { const err = await fileInputError(tab, ref, paths.length); if (err) fail(err); }
      const approvedBy = await approveAction(level, paths[1] ? 'uploads' : 'upload', { url, delicate: true, label: names.slice(0, 5).join('», «') + (names[5] ? ` +${names.length - 5}` : ''), point: target.sessionId || !info ? undefined : { backendNodeId: info.backendNodeId } }, tab);
      const before = await approvalImage(tab);
      const result = ref ? await setFileInput(tab, ref, paths, drop) : await dropFilesAt(tab, { x: Number(at.x), y: Number(at.y) }, paths);
      const after = await approvalImage(tab);
      return { ...result, delicate: true, approvedBy, ...((before || after) && { evidence: { before, after } }) };
    }, WRITE, true, tabId);
  },
  'tab.wait': (args, ctx) => withResult(args, ctx, tab => runSteps(tab, { ...args, readOnly: true }), 'read', jStr(args).includes('"within"')),
  'tab.collect': (args, ctx) => withResult(args, ctx, tab => collectPage(tab, ctx, args), args.fresh || args.more ? WRITE : 'read', true),
  'tab.run': (args, ctx) => withResult(args, ctx, tab => {
    if (rec(args.capture).diagnostic === true) Object.assign(tab, { diagnostic: true });
    // Found by the tester on 2026-12-24: a collapsed group stops painting, and each move of the mouse waited up to 0.7 s for it.
    const run = () => whilePainting(tab.root, () => runSteps(tab, args, ctx.sendPdf));
    return rec(args.profile).coverage === true ? withCssCoverage(tab, run) : run();
  }, WRITE, true),
  'tab.eval': (args, ctx) => withResult(args, ctx, tab => freeJs(tab, args), WRITE),
  async 'tab.recipe_record'(args, ctx) {
    const tabId = tabIdOf(args);
    await ctx.auth?.(tabId, WRITE);
    return args.record === 'start' ? startRecording(tabId, tabUrl(await getTab(tabId)), args, ctx)
      : args.record === 'stop' ? stopRecording(tabId) : fail(E_INV);
  },
  'tab.snapshot': captureSnapshot,
  async 'tab.act'(args, ctx) {
    const tabId = tabIdOf(args), { kind } = args;
    if (kind !== 'click' && kind !== 'fill' && kind !== 'submit') fail('UNSUPPORTED_ACT_KIND');
    const options: TabAction = {
      ...pick<Partial<TabAction>>(args, K_ORG), kind, selector: txt(args.selector),
      text: kind === 'click' ? txt(args.text) : '', value: kind === 'fill' ? txt(args.value) : '', sensitive: args.sensitive === true,
    };
    const actScript = await pageScript(11), expr = pageCall(actScript, 11, options);
    const response = await withTab(tabId, ctx, async tab => {
      if (ctx.auth) {
        const [url, level] = await all([readFrameOrigin(tab.root).then(u => u ?? ''), readLevel()]);
        requireWrite(level);
        const labelExpr = pageCall(actScript, 11, { ...options, dry: true });
        const inspect = async () => {
          const [ft, label] = await all([frameTree(tab.root), evaluateIsolated(tab, labelExpr)]);
          const fullUrl = ft.frame.url ?? url, name = txt(label);
          return { fullUrl, name, risk: classifyAction(fullUrl, 'button', name) };
        };
        const nav = tab.navs, target = kind === 'fill' ? undefined : await inspect();
        await approveAction(level, kind === 'submit' ? 'press' : kind,
          { url, delicate: kind !== 'fill', kind: target?.risk, force: !!target?.risk }, tab);
        if (target) {
          const cur = await inspect();
          if (tab.navs !== nav || cur.fullUrl !== target.fullUrl || cur.name !== target.name) fail(E_CHG);
        }
        if (await readFrameOrigin(tab.root) !== url) fail(E_CHG);
      }
      tab.check();
      return evaluateIsolated(tab, expr).catch(e => { if (kind === 'fill' && options.sensitive) fail('SENSITIVE_FILL_FAILED'); throw e; });
    }, false, WRITE);
    const res = rec(response);
    return kind === 'click' && isStr(res.url) ? { ...res, url: redactUrl(res.url) } : response;
  },
};
}

export async function executeLiveAction(action: string, rawArgs: unknown, ctx: LiveExecContext): Promise<unknown> {
  checkContext(ctx);
  const h = getHandlers();
  if (!hasOwn(h, action)) fail('UNSUPPORTED_ACTION');
  await ensurePermissionRules();
  const args = rec(rawArgs), tid = isInt(args.tabId) ? args.tabId : undefined, isClose = action === 'tab.close';
  if (tid !== undefined && !isClose) checkEmulation(tid,
    action === 'tab.run' || action === 'tab.screenshot' ? args.emulate : undefined);
  for (const step of evalSteps(action, args)) await checkEval(step, tabIdOf(args), ctx.ownerId);
  if (ctx.ownerId !== undefined && tid !== undefined && !owns(tid, ctx.ownerId)) fail(E_AUTH);
  if (!isClose && tid !== undefined && !isStr(rec(args.__daemon).planId) && (await privateTabIds()).includes(tid)) fail('TAB_PRIVATE_BATCH');
  if (ctx.auth && (/^(?:tab\.(?:close|fetch)|space\.close|extension\.reload)$/.test(action) ||
      (action === 'tab.screenshot' && (args.maskSensitive === false || args.emulate !== undefined)))) requireWrite(await readLevel());
  return h[action as LiveActionName]!(args, ctx);
}
