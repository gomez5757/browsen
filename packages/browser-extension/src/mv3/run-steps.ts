import { def, jStr, E_SITE, E_CANCEL, DONE, E_NAV, E_FOCUS, E_FOC_FR, E_MORE_DEL, E_VIS, E_WAIT, INP_DRAG, S_ACC, S_NAV, normSp, E_CHG, errMsg, all, assign, callPage, clampNumber as clamp, debuggerLost, DOM_BOX, DOM_DESC, DOM_QUAD, domObject, E_DENIED, E_NOMATCH, E_ORIGIN, evaluate, evaluateIsolated, fail, floor, frameTree, getTab, INP_KEY, INP_MOUSE, INP_TXT as S_INS, interruptible, isArr, isBool, isFin, isHandedOver, isNum, isRecord, isStr, isolatedWorld, listTabFrames, max, min, mp, nonEmpty, nop as ignore, now, offDebugger, onDebugger, pageCall, PG_ADD_DOC, PG_NAV, PG_REM_DOC, quiet as q, race, releaseGroup, res, RT_CALL, RT_EVAL, RT_PROPS, send, sendNode, sendQ, settleDialog, sleep, tabRequestStarts, trackDialogs, trackLoading, trackNetwork, trunc, urlOrigin, uuid, type TabSession } from './cdp-session.js';
import { getSwRules } from './sw-rules.js';
import { findElement, frameAt, hasTree, invalidateTreeCache, lookupRef, normalizeName, popupOptions, readFrameOrigin, readPageTree, type FindQuery } from './page-tree.js';
import { glowMark } from './activity-glow.js';
import { freeJs } from './free-js.js';
import { acquireScreencast } from './screencast-mux.js';
import { emitViewerPoint } from './viewer.js';
import { watchDownload } from './user-io.js';
import { startNetworkCapture, startRateLimitCapture, type NetworkCapture } from './page-network.js';
import { ask, asksToStay, guardForeignFrames } from './foreign-frames.js';
import { sharedOrigin } from './ownership.js';
import { redactUrl } from './urls.js';
import { clickedAt, pressedAt, trackOpenedTabs } from './opened-tabs.js';
import { approvalImage, approveAction, approveNavigation, batchApproval, classifyAction, isDelicate, readLevel, requireWrite, riskyLink } from './permissions.js';
import { redactSensitiveText } from './redact-sensitive.js';
import { printPdf, type PdfPayload } from './page-pdf.js';
import { isWeb, downloadFolder } from './protocol.js';
import { withEmulation } from './emulation.js';
import { pageScript, type PageScriptName } from './page-scripts.js';

type JsonRecord = Record<string, unknown>;
type Target = chrome.debugger.DebuggerSession;
type Quad = number[];
type MouseEventType = 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel';
type Resolved = { t: Target; o: string; k: string; f: string; i?: boolean | undefined };
type Point = { x: number; y: number; f?: { t: Target; x: number; y: number } };
type PointResult = Point | { c: string } | { h: 1 };
type LocalHit = { hidden?: true; covered?: string; top?: boolean; x?: number; y?: number; invalid?: boolean };
type Navigation = { s: number; l?: string | undefined };
type Video = { m(i: number, a: string): void; l(ref: string): Promise<void>; c(pt: Point): Promise<void>; s(): Promise<JsonRecord> };
type StepRun = { pw?: string | undefined; focus?: Resolved | undefined; t: TabSession; g: string; s: Map<string, Target>; f: unknown; v?: Video | undefined; h?: number | undefined };
type ApprovalNode = { nodeId: string; parentId?: string; role?: { value?: string }; name?: { value?: string } };
type ChoiceValue = { value: string; text: string; active: string | null; id: string };
type ChoiceOption = Awaited<ReturnType<typeof popupOptions>>[number];

export const MAX_STEPS = 50;
export const actionGuards = new WeakMap<AbortSignal, (id: number) => Promise<void>>();
const clip = (s: string, n = 120) => s.slice(0, n);
const inv: (k: string) => never = k => fail('INVALID_' + k);
const optFail: (k: string, options: string[]) => never = (k, options) => fail('OPTION_' + k, { options });
const daemonOf = (o: JsonRecord) => isRecord(o.__daemon) ? o.__daemon : {};
const markC = (run: StepRun, pt: Point) => run.v ? q(run.v.c(pt)) : res();

const MV = 'mouseMoved', MP = 'mousePressed', MR = 'mouseReleased', LFT = 'left';
const E_CHOOSE = 'CHOOSE_FAILED', E_GOTO = 'GOTO_OTHER_ORIGIN';
const E_KEY = 'UNSUPPORTED_KEY', E_STALE = 'REF_STALE', E_RATE = 'RATE_LIMIT', E_PROBE = 'PROBE_STOPPED';
const S_SEL = 'selectOption', S_COND = 'elementCondition', S_GUARD = 'siteGuard', S_HREF = 'location.href', FRAME_RE = /^I?FRAME$/;
const S_PRS = 'press', S_HT = 'hitTest', S_DIS = 'ELEMENT_DISABLED', S_NF = 'NOT_FOCUSABLE', S_FM = 'FILL_MISMATCH', S_NAV_TO = 'Page.navigate', S_FULL = 'NEEDS_FULL_NAME', S_SF = 'STEP_FAILED', S_5XX = 'HTTP_5XX';
const S_FRM = 'frame', S_VAL = 'value', S_ENT = 'Enter', S_TXT = 'text', S_NUL = 'null', S_DRG = 'drag', S_TYP = 'type', S_USR = 'user';
const low = (s: string) => s.toLowerCase();
const check = (t: TabSession) => t.check();
const originOf = (v: string) => urlOrigin(v) ?? inv('ORIGIN');
const detailOf = (e: unknown) => (e as { detail?: JsonRecord } | null)?.detail;
const checkShared = (tabId: number, url: string) => { const s = sharedOrigin(tabId); if (s && originOf(url) !== s) fail(E_SHARED); };
const checkGoto = (origin: string | undefined, url: string) => { if (origin && originOf(url) !== origin) fail(E_GOTO); };
const mainFrame = async (t: Target) => (await frameTree(t)).frame;
const getFrame = (t: Target, id?: string) => frameTree(t).then(ft => frameAt(ft, id));
const rootOrigin = (t: Target) => readFrameOrigin(t).then(o => o ?? '');
const trackTarget = (s: Map<string, Target>, t: Target) => s.set(t.sessionId ?? '', t);
const noHash = (u: string) => u.split('#')[0]!;
const isPt = (p: PointResult): p is Point => 'x' in p;
const mustPt = (p: PointResult): Point => isPt(p) ? p : failPoint(p);
const btnBits = (bi: number) => bi ? 6 - bi * 2 : 1;
const navEntry = async (tab: TabSession, off = 0) => {
  const { currentIndex, entries } = await send<{ currentIndex: number; entries?: { id: number; url: string; transitionType?: string }[] }>(tab.root, PG_NAV);
  return entries?.[currentIndex + off];
};

const BTNS = [LFT, 'middle', 'right'], BTN_BY_BIT = [, LFT, 'right', , 'middle'];
const flag = (name: string, mask: number) => !!((getSwRules().stepFlags[name] ?? 0) & mask);

async function pause(tab: TabSession, ms: number) { check(tab); await sleep(max(0, min(ms, tab.left())), tab.signal); check(tab); }
const str = (step: JsonRecord, key: string): string => { const v = step[key]; return nonEmpty(v) ? v : fail(`MISSING_${key.toUpperCase()}`); };
function parseDialog(d: unknown): TabSession['onDlg'] {
  if (!def(d)) return;
  if (d === S_ACC || d === 'dismiss') return { action: d };
  if (isRecord(d)) {
    const { action, promptText } = d;
    if ((action === S_ACC || action === 'dismiss') && (!def(promptText) || isStr(promptText))) {
      return { action, ...(def(promptText) && { promptText }) };
    }
  }
  inv('DIALOG');
}
function dialogError(tab: TabSession) {
  const d = tab.popup;
  return d?.away ? new Error(E_SHARED) : d && assign(new Error(d.refused ? 'DIALOG_NEEDS_APPROVAL' : 'DIALOG_OPEN'), { detail: { dialogType: d.type, dialogMessage: d.message } });
}
const checkDialog = (tab: TabSession) => { const e = dialogError(tab); if (e) throw e; };
const checkInput = (tab: TabSession) => { check(tab); checkDialog(tab); };
const dialogResult = (tab: TabSession): JsonRecord => tab.dlg ? { dialog: tab.dlg } : {};
const rawEl = (t: Target, o: string): Resolved => ({ t, o, k: '', f: '' });
const childTarget = (tab: TabSession, sessionId: string): Target => ({ tabId: tab.tabId, sessionId });
const viewport = (tab: TabSession, sp = '') => evaluate(tab.root, `[innerWidth,${sp}innerHeight]`) as Promise<[number, number]>;
const descNode = (t: Target, id: number) => sendNode<{ node: { nodeName: string; frameId?: string } }>(t, DOM_DESC, id);
async function boxOrigin(t: Target, id: number) {
  const { model: { content } } = await sendNode<{ model: { content: Quad } }>(t, DOM_BOX, id);
  return { x: content[0]!, y: content[1]! };
}
const partialAX = (t: Target, p: JsonRecord) => send<{ nodes?: ApprovalNode[] }>(t, 'Accessibility.getPartialAXTree', p);
// In a tab the user shared, the page must know which clicks and keys are the agent's.
const presses: Record<number, (p?: JsonRecord) => Promise<unknown>> = {};
const pressEv = async (t: Target, m: string, p: JsonRecord) => { if (p.type !== MV) { pressedAt[t.tabId!] = now(); if (p.type === MR) clickedAt[t.tabId!] = now(); await presses[t.tabId!]?.(p); } return send(t, m, p); };
const keyEv = (t: Target, p: JsonRecord) => pressEv(t, INP_KEY, p);
const mouseEv = (t: Target, type: MouseEventType, p: JsonRecord) => pressEv(t, INP_MOUSE, { type, ...p });

async function checkOrigin(t: Target, origin?: string, frameId?: string, leaving?: boolean): Promise<void> {
  if (!origin) return;
  const found = await readFrameOrigin(t, frameId);
  // Chrome's own error page. A goto may leave it.
  if (found === '://') return leaving ? undefined : fail(E_NAV);
  if (origin === S_NUL || found !== origin) fail(E_ORIGIN, { expected: origin, found });
}

async function resolve({ t: tab, g, s }: StepRun, ref: string, origin?: string): Promise<Resolved> {
  const { frameId, fk, backendNodeId, loaderId } = lookupRef(tab.tabId, ref), target = tab.target(fk);
  trackTarget(s, target);
  let oid: string | undefined, checked = false;
  try {
    if (loaderId) {
      const fr = await getFrame(target, frameId);
      if (fr?.loaderId !== loaderId) fail(E_STALE);
      if (origin) {
        if (origin === S_NUL || fr.securityOrigin !== origin) fail(E_ORIGIN, { expected: origin, found: fr.securityOrigin });
        checked = true;
      }
    }
    oid = await domObject(target, backendNodeId, undefined, g);
  } catch (e) { if (errMsg(e) === E_ORIGIN) throw e; }
  if (!oid) fail(E_STALE);
  const el: Resolved = { t: target, o: oid, k: fk, f: frameId ?? '' };
  if (origin && !checked) await checkOrigin(target, origin, el.f);
  return el;
}

async function callScript<T = unknown>({ t, o }: Resolved, name: PageScriptName | number, args: unknown[] = []): Promise<T> {
  const isOp = isNum(name), fn = await pageScript(name), av = isOp ? [name, ...args] : args;
  const { result, exceptionDetails: err } = await callPage<T>(t, { objectId: o }, fn, av.map(value => ({ value })), true) as
    { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
  if (err) fail((err.exception?.description ?? err.text ?? 'CALL_FAILED').split('\n')[0]!.slice(0, 200));
  return result?.value as T;
}

const callObj = async (run: StepRun, t: Target, objectId: string, name: PageScriptName | number, args?: { objectId?: string; value?: unknown }[]) => {
  const isOp = isNum(name), a = isOp ? [{ value: name }, ...(args ?? [])] : args;
  return (await send<{ result?: { objectId?: string } }>(t, RT_CALL, {
    objectId, functionDeclaration: await pageScript(name), objectGroup: run.g, ...(a && { arguments: a }),
  })).result?.objectId;
};

const focusedObject = async (run: StepRun, t: Target) =>
  (await send<{ result?: { objectId?: string } }>(t, RT_EVAL, {
    expression: pageCall(await pageScript('deepFocus'), false), objectGroup: run.g,
  })).result?.objectId;

async function destinationsOf(el: Resolved, click?: unknown): Promise<string[]> {
  const found = await callScript<unknown>(el, 'clickDestination', [click]);
  return isArr(found) ? found.map(String) : [];
}

async function frameOffset(tab: TabSession, fk: string, depth = 0): Promise<{ x: number; y: number } | null> {
  if (depth > 5) return null;
  const owners: [string, Target][] = [['', tab.root], ...[...tab.children.values()]
    .filter(c => c.targetId !== fk).map(c => [c.targetId, childTarget(tab, c.sessionId)] as [string, Target])];
  for (const [ok, owner] of owners) {
    try {
      const { backendNodeId } = await send<{ backendNodeId: number }>(owner, 'DOM.getFrameOwner', { frameId: fk });
      const off = await boxOrigin(owner, backendNodeId);
      if (!ok) return off;
      const parent = await frameOffset(tab, ok, depth + 1);
      return parent && { x: off.x + parent.x, y: off.y + parent.y };
    } catch { /* Not the owner. */ }
  }
  return null;
}

async function nodeAtViewport(target: Target, x: number, y: number) {
  const [sx, sy] = await q(evaluate(target, '[scrollX,scrollY]')) as number[] | undefined ?? [];
  return send<{ backendNodeId: number; frameId: string }>(target, 'DOM.getNodeForLocation',
    { x: floor(x + (sx || 0)), y: floor(y + (sy || 0)), includeUserAgentShadowDOM: false });
}

const HIDDEN = { h: 1 } as const;

async function pointFor(tab: TabSession, el: Resolved, loose: boolean, drag?: 'prepare' | 'verify'): Promise<PointResult> {
  const { t, o, k } = el;
  check(tab);
  const local = await callScript<LocalHit | 0 | 1 | null | undefined>(el, S_HT, drag ? [drag] : []);
  if (local === 0) fail(E_STALE);
  if (local === 1 && !loose) fail(S_DIS);
  if (!local || (local as LocalHit).hidden) return HIDDEN;
  const { top, x, y, covered } = local as LocalHit;
  el.i = (local as LocalHit).invalid;
  if (!loose && def(covered)) return { c: covered! };
  if (drag && top && def(x) && def(y)) return { x: x!, y: y! };
  let pt: { x: number; y: number };
  try {
    const { quads } = await send<{ quads: Quad[] }>(t, DOM_QUAD, { objectId: o });
    if (!quads?.length) return HIDDEN;
    const qq = quads.find(q => Math.abs((q[4]! - q[0]!) * (q[7]! - q[3]!) - (q[5]! - q[1]!) * (q[6]! - q[2]!)) > 0) ?? quads[0]!;
    pt = { x: (qq[0]! + qq[2]! + qq[4]! + qq[6]!) / 4, y: (qq[1]! + qq[3]! + qq[5]! + qq[7]!) / 4 };
  } catch { return HIDDEN; }
  let f: Point['f'];
  if (k) {
    f = { t, ...pt };
    if (loose && !drag) return { ...pt, f };
    const off = await frameOffset(tab, k);
    if (!off) return { c: 'cross-site frame' };
    pt = { x: pt.x + off.x, y: pt.y + off.y };
  }
  if ((!loose || drag) && !top) {
    const [hit, ft] = await all([q(nodeAtViewport(tab.root, pt.x, pt.y)), loose ? undefined : frameTree(tab.root)]);
    if (drag && !hit) return HIDDEN;
    if (hit && hit.frameId === ft?.frame.id) {
      const { node } = await descNode(tab.root, hit.backendNodeId);
      if (!FRAME_RE.test(node.nodeName)) return { c: low(node.nodeName) };
    }
  }
  return f ? { ...pt, f } : pt;
}

async function mouse(run: StepRun, pt: Point, type: MouseEventType, params?: JsonRecord) {
  const { t: tab } = run, { x, y } = pt.f ?? pt;
  check(tab);
  if (type === MP) glowMark(tab.tabId, pt.x, pt.y);
  if (type === MV || type === MP) emitViewerPoint(tab.tabId, pt.x, pt.y, type === MP);
  const held = type === MV && run.h ? { buttons: run.h, button: BTN_BY_BIT[run.h] } : {};
  await mouseEv(pt.f?.t ?? tab.root, type, { ...held, ...params, x, y });
}

function modifierBits(names: unknown): number {
  if (!def(names)) return 0;
  if (!isArr(names)) inv('MODIFIERS');
  return names.reduce<number>((bits, n) => bits | (getSwRules().modifiers[(n as string).toLowerCase?.()] ?? inv('MODIFIERS')), 0);
}

const failPoint: (pt: { c: string } | { h: 1 }) => never = pt => 'c' in pt ? fail('NOT_CLICKABLE', { coveredBy: pt.c }) : fail(E_VIS);
const visiblePoint = (pt: PointResult): Point => isPt(pt) ? pt : fail(E_VIS);
async function atPoint(run: StepRun, raw: unknown): Promise<Point> {
  const { x, y } = isRecord(raw) ? raw : {}, { t: tab } = run;
  if (!isNum(x) || !isNum(y) || !(x >= 0) || !(y >= 0)) inv('POINT');
  const [width, height] = await viewport(tab);
  if (x >= width || y >= height) fail('POINT_OUTSIDE_VIEWPORT', { width, height });
  // A point has no ref: the frame under it may belong to a site the user blocked.
  const hit = await nodeAt(run, { x, y });
  if (hit && !await getFrame(hit.target, hit.f)) fail(E_SITE + S_FRM);
  return { x, y };
}

const targetPoint = async (run: StepRun, step: JsonRecord, origin?: string) =>
  def(step.at) ? atPoint(run, step.at) : visiblePoint(await pointFor(run.t, await resolve(run, str(step, 'ref'), origin), true));

async function mouseButton(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const { t: tab } = run, button = step.button ?? LFT, bi = BTNS.indexOf(button as string), down = step.action === 'down';
  if (bi < 0 || (!down && step.action !== 'up')) inv('MOUSE_ACTION');
  const bits = btnBits(bi), pt = await targetPoint(run, step, origin);
  await checkOrigin(tab.root, origin);
  if (run.v) { await markC(run, pt); checkInput(tab); await checkOrigin(tab.root, origin); }
  await mouse(run, pt, MV);
  await mouse(run, pt, down ? MP : MR, { button, clickCount: 1, buttons: down ? (run.h ?? 0) | bits : 0, modifiers: modifierBits(step.modifiers) });
  if (down) run.h = (run.h ?? 0) | bits; else delete run.h;
  return { mouse: step.action };
}

const gestureGuard = (tab: TabSession, origin: string | undefined, ...els: Resolved[]) =>
  origin ? () => all([checkOrigin(tab.root, origin), ...els.map(el => checkOrigin(el.t, origin, el.f))]) : undefined;

async function click(run: StepRun, ref: string | Resolved | Point, step: JsonRecord, origin?: string, arm?: () => void): Promise<JsonRecord> {
  const { t: tab } = run, button = def(step.button) ? step.button : LFT, bi = isStr(button) ? BTNS.indexOf(button) : -1;
  if (bi < 0) inv('BUTTON');
  const count = step.double ? 2 : Number(step.clickCount ?? 1), modifiers = modifierBits(step.modifiers), buttons = btnBits(bi);
  const given = typeof ref === 'object' && 'x' in ref ? ref : undefined;
  const el = given ? undefined : isStr(ref) ? await resolve(run, ref, origin) : ref as Resolved;
  const guard = gestureGuard(tab, origin, ...(el ? [el] : []));
  const hit = (l: boolean) => pointFor(tab, el!, l);
  const rehit = async () => { checkDialog(tab); const p = await hit(false); return isPt(p) ? p : (await pause(tab, 60), hit(false)); };
  let pt: PointResult = given ?? await hit(false);
  if (!isPt(pt) && el) {
    const hpt = await hit(true);
    if (isPt(hpt)) { await guard?.(); await mouse(run, hpt, MV); pt = await rehit(); }
  }
  if (isPt(pt)) {
    await guard?.(); await markC(run, pt); await mouse(run, pt, MV);
    if (el) {
      // The pointer itself can open a menu or move the control, so aim again before pressing.
      const again = await rehit();
      if (isPt(again) && Math.hypot(again.x - pt.x, again.y - pt.y) > 1) await mouse(run, again, MV);
      pt = again;
    }
  }
  if (!isPt(pt) && step.force !== true) failPoint(pt);
  for (let i = 1; i <= count; i++) {
    checkInput(tab);
    await guard?.();
    arm?.();
    if (isPt(pt)) {
      const ev = { button, clickCount: i, ...(modifiers && { modifiers }) };
      let pressed = false;
      try {
        await mouse(run, pt, MP, { ...ev, buttons }); pressed = true;
        await mouse(run, pt, MR, { ...ev, buttons: 0 }); pressed = false;
      } finally { if (pressed) await q(mouseEv(pt.f?.t ?? tab.root, MR, { ...ev, x: -1, y: -1, buttons: 0 })); }
    } else {
      check(tab);
      await callScript(el!, 'domClick', [bi, buttons, i, count === 2]);
    }
  }
  if (el?.i) await pause(tab, 60);
  const fields = el?.i && await q(callScript<string[]>(el, S_HT, ['invalid']));
  if (fields && fields[0]) fail('FORM_INVALID', { fields });
  return { via: isPt(pt) ? 'input' : 'dom' };
}

async function drag(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const { t: tab } = run;
  const [atStart, atEnd] = await all([step.at, step.toAt].map(a => def(a) ? atPoint(run, a) : undefined));
  const [source, dest] = await all([atStart ? undefined : resolve(run, str(step, 'ref'), origin), atEnd ? undefined : resolve(run, str(step, 'toRef'), origin)]);
  const loose = step.force === true;
  check(tab);
  if (source) await callScript(source, S_HT, ['scroll']);
  let end: PointResult = atEnd ?? await pointFor(tab, dest!, false, 'prepare');
  if (isPt(end) && source && dest) {
    const first = await pointFor(tab, source, loose, 'verify');
    if (isPt(first)) { await mouse(run, first, MV); end = await pointFor(tab, dest, false, 'prepare'); }
  }
  const toPt = mustPt(end), start = mustPt(atStart ?? await pointFor(tab, source!, loose, 'verify'));
  const guard = gestureGuard(tab, origin, ...[source, dest].filter((e): e is Resolved => !!e));
  await guard?.();
  checkDialog(tab);
  const sameT = start.f?.t.sessionId === toPt.f?.t.sessionId;
  const from = sameT && start.f ? start.f : { ...start, t: tab.root }, to = sameT && toPt.f ? toPt.f : toPt, target = from.t;
  const ev = { button: LFT, clickCount: 1 };
  const move = (x: number, y: number, buttons: number) => mouseEv(target, MV, { x, y, buttons, ...(buttons && { button: LFT }) });
  const release = (x: number, y: number) => mouseEv(target, MR, { ...ev, x, y, buttons: 0 });
  await markC(run, start);
  await move(from.x, from.y, 0);
  await guard?.();
  checkInput(tab);
  const count = clamp(isNum(step.steps) && isFin(step.steps) ? trunc(step.steps) : 6, 2, 20);
  check(tab);
  let pressed = false, data: unknown;
  delete tab.dragData;
  const intercept = (enabled: boolean) => sendQ(target, 'Input.setInterceptDrags', { enabled });
  await intercept(true);
  try {
    await mouseEv(target, MP, { ...ev, x: from.x, y: from.y, buttons: 1 }); pressed = true;
    for (let i = 1; i <= count; i++) { checkInput(tab); await move(from.x + (to.x - from.x) * i / count, from.y + (to.y - from.y) * i / count, 1); }
    await markC(run, toPt);
    await guard?.();
    checkInput(tab);
    data = tab.dragData;
    if (data) for (const type of ['dragEnter', 'dragOver', 'drop']) await send(target, INP_DRAG, { type, x: to.x, y: to.y, data });
    await release(to.x, to.y); pressed = false;
  } finally {
    delete tab.dragData;
    await intercept(false);
    if (pressed) { await sendQ(target, 'Input.cancelDragging'); await q(release(-1, -1)); }
  }
  return { via: data ? 'html5' : 'input' };
}

async function nodeAt({ t: tab, g, s }: StepRun, at: Point) {
  let target: Target = tab.root, { x, y } = at;
  for (let d = 0; d < 5; d++) {
    const hit = await q(nodeAtViewport(target, x, y));
    if (!hit) return;
    const { backendNodeId, frameId: f } = hit, { node } = await descNode(target, backendNodeId);
    const ch = FRAME_RE.test(node.nodeName) ? [...tab.children.values()].find(c => c.targetId === node.frameId) : undefined;
    if (!ch) {
      const objectId = await domObject(target, backendNodeId, undefined, g);
      trackTarget(s, target);
      return { target, f, backendNodeId, objectId, canvas: node.nodeName === 'CANVAS' };
    }
    const off = await boxOrigin(target, backendNodeId);
    x -= off.x; y -= off.y; target = childTarget(tab, ch.sessionId);
  }
}

async function download(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const { t: tab } = run, timeoutMs = max(1000, min(clamp(Number(step.timeoutMs) || 60_000, 1000, 100_000), tab.left() - 1000));
  const ac = new AbortController(), signal = tab.signal ? AbortSignal.any([tab.signal, ac.signal]) : ac.signal;
  const { urlContains, force, saveAs, nameContains } = step, el = await resolve(run, str(step, 'ref'), origin);
  const href = isStr(step.origin) ? step.origin : await callScript<string | undefined>(el, 'closestHref');
  const ho = urlOrigin(href), dlOrigin = ho && ho !== S_NUL ? ho : await readFrameOrigin(el.t, el.f);
  const folder = downloadFolder(run.f, await rootOrigin(tab.root)), ignored: string[] = [];
  const extra = () => ignored.length ? { ignored } : {};
  let armed = false;
  check(tab);
  const watching = watchDownload({
    timeoutMs, since: 'new', signal, naming: { tabId: tab.tabId, frameId: el.f, folder, saveAs, nameContains, armed: () => armed, ignored },
    ...(dlOrigin && { origin: dlOrigin }), ...(isStr(urlContains) && { urlContains }),
  });
  void q(watching);
  tab.onPopup = () => ac.abort();
  try {
    const clicked = await click(run, el, { force }, origin, () => { armed = true; });
    checkDialog(tab);
    const file = await watching.catch(e => {
      checkInput(tab);
      const m = errMsg(e) || String(e), detail = detailOf(e);
      fail(m === 'DOWNLOAD_NOT_FOUND' ? 'DOWNLOAD_NOT_STARTED' : m, { ...(detail && { download: detail }), ...extra() });
    });
    if (file.state !== DONE) fail(file.state === 'interrupted' ? 'DOWNLOAD_INTERRUPTED' : file.filename ? 'DOWNLOAD_NOT_FINISHED' : 'DOWNLOAD_NEEDS_USER', { download: file });
    return { ...clicked, download: file, ...extra() };
  } finally { delete tab.onPopup; ac.abort(); }
}

async function fill(run: StepRun, ref: string, value: string, origin?: string, mark?: boolean): Promise<JsonRecord> {
  value = value.replace(/\r\n?/g, '\n');
  const { t: tab } = run, el = await resolve(run, ref, origin), { t: target } = el;
  check(tab);
  const { kind, focused } = await callScript<{ kind: string; focused?: boolean }>(el, 'prepareFill', [value]);
  await checkOrigin(target, origin, el.f);
  if (kind === 'select') return select(tab, el, value);
  if (kind.includes('_')) fail(kind);
  await presses[tab.tabId]?.();
  if (kind === 'editable') {
    if (!focused) fail(S_NF);
    check(tab);
    if (value) await send(target, S_INS, { text: value }); else await callScript(el, 'deleteSelection');
    const cur = await callScript(el, 'readValue');
    if (!isStr(cur) || normSp(cur) !== normSp(value)) fail(S_FM);
  } else {
    if (focused && kind !== S_VAL && value) { check(tab); await sendQ(target, S_INS, { text: value }); }
    check(tab);
    if (await callScript(el, 'commitValue', [value]) !== value) fail(S_FM);
  }
  return { filled: true, sensitive: kind === 'password', ...(!focused && { via: 'value' }),
    ...(mark && { origin: await readFrameOrigin(target, el.f) ?? '' }) };
}

async function select(tab: TabSession, el: Resolved, value: string): Promise<JsonRecord> {
  await presses[tab.tabId]?.();
  check(tab);
  const r = await callScript<JsonRecord>(el, S_SEL, [value]);
  if (!r.ok) fail(r.error as string, isArr(r.options) ? { options: r.options.slice(0, 30).map(String) } : undefined);
  return { selected: String(r.selected) };
}

async function choiceOptions(run: StepRun, control: Resolved, baseline: string): Promise<ChoiceOption[]> {
  const oid = await callObj(run, control.t, control.o, 'findPopups', [{ objectId: baseline }]) || fail(E_CHOOSE);
  const { result } = await send<{ result: { name: string; value?: { objectId?: string } }[] }>(control.t, RT_PROPS, { objectId: oid, ownProperties: true });
  const opts = mp<number, ChoiceOption>();
  for (const { name, value } of result) {
    if (/^\d+$/.test(name) && value?.objectId) for (const o of await popupOptions(control.t, value.objectId)) opts.set(o.backendNodeId, o);
  }
  return [...opts.values()];
}

export const optionRisk = (text: string) => classifyAction('', 'menuitem', text) ?? (isDelicate('button', text) ? 'delicate' : '');

async function choose(run: StepRun, ref: string, option: string, origin?: string): Promise<JsonRecord> {
  const { t: tab } = run, norm = normalizeName, wanted = norm(option);
  if (!wanted) fail('MISSING_OPTION');
  const control = await resolve(run, ref, origin), cv = (el: Resolved) => callScript<ChoiceValue | null>(el, 'choiceValue');
  const native = await callScript<JsonRecord>(control, S_SEL, [option, true]);
  if (native.error !== 'NOT_A_SELECT') {
    if (native.ok && optionRisk(native.selected as string) !== optionRisk(option)) optFail(S_FULL, [clip(native.selected as string)]);
    return select(tab, control, option);
  }
  const before = await cv(control) || fail(E_CHOOSE);
  const baseline = await callObj(run, control.t, control.o, 'findPopups') || fail(E_CHOOSE);
  await click(run, control, {}, origin);
  const deadline = now() + min(3000, tab.left());
  let options: ChoiceOption[];
  for (;;) {
    checkInput(tab);
    options = await choiceOptions(run, control, baseline);
    if (options.length || now() >= deadline) break;
    await pause(tab, min(50, deadline - now()));
  }
  const partial: string[] = [], names: string[] = [];
  let match: [Resolved, string] | undefined;
  const ranked = options.map(o => { const n = norm(o.name); return { ...o, r: n === wanted ? 0 : n.includes(wanted) ? 1 : 2 }; }).sort((a, b) => a.r - b.r);
  for (const { backendNodeId, name, r } of ranked) {
    if (r === 2 && (match || names.length === 20)) break;
    checkInput(tab);
    const oid = await domObject(control.t, backendNodeId, undefined, run.g);
    const el = oid ? { ...control, o: oid } : undefined;
    if (!el || !await callScript(el, S_COND, ['visible'])) continue;
    if (r === 0) { match = [el, name]; break; }
    if (r === 1) { match ??= [el, name]; partial.push(clip(name)); if (partial.length === 20) break; }
    else names.push(clip(name));
  }
  if (partial.length > 1) optFail('AMBIGUOUS', partial);
  if (!match) optFail('NOT_FOUND', names);
  const [mEl, mName] = match, short = clip(mName);
  if (optionRisk(mName) !== optionRisk(option)) optFail(S_FULL, [short]);
  if ((await destinationsOf(mEl)).some(u => classifyAction(u))) optFail('NEEDS_CLICK', [short]);
  if (await callScript(mEl, S_COND, ['disabled'])) fail(S_DIS, { options: [short] });
  const selected = await cv(mEl), opened = await cv(control);
  if (!selected || !opened) fail(E_CHOOSE);
  const nav = tab.navs;
  await click(run, mEl, {}, origin);
  const labels = [mName, selected.value, selected.text].map(norm).filter(Boolean), chosen = labels[0]!;
  const verifyUntil = now() + min(1000, tab.left());
  for (;;) {
    checkInput(tab);
    const after = tab.navs !== nav ? S_NAV : await cv(control).catch((e: unknown) => {
      if (tab.navs !== nav || /context|navigated|destroyed/i.test(errMsg(e))) return S_NAV;
      throw e;
    });
    if (after === S_NAV) return { selected: short, navigated: true };
    if (after && ((selected.id && after.active === selected.id && opened.active !== after.active) ||
      ([S_VAL, S_TXT] as const).some(k => { const l = norm(after[k]); return l !== norm(before[k]) && (labels.includes(l) || l.includes(chosen)); }))) {
      return { selected: short };
    }
    if (!after || now() >= verifyUntil) fail(E_CHOOSE);
    await pause(tab, min(50, verifyUntil - now()));
  }
}

export function parseKey(spec: string) {
  const name = spec.endsWith('+') ? '+' : spec.slice(spec.lastIndexOf('+') + 1), head = spec.slice(0, spec.length - name.length);
  if (head && !head.endsWith('+')) fail(E_KEY);
  let modifiers = 0;
  for (const p of head ? head.slice(0, -1).split('+') : []) {
    const bit = getSwRules().modifiers[low(p)];
    if (!def(bit)) fail(E_KEY);
    modifiers |= bit!;
  }
  const fnKey = /^F([1-9]|1[0-2])$/.exec(name), keyCode = fnKey ? 111 + +fnKey[1]! : getSwRules().keys[name];
  if (def(keyCode)) {
    const key = name === 'Space' ? ' ' : name === 'NumpadEnter' ? S_ENT : name;
    const text = key === S_ENT ? '\r' : key === ' ' ? ' ' : undefined;
    return { key, code: name, keyCode: keyCode!, text, modifiers };
  }
  if ([...name].length !== 1) fail(E_KEY);
  const upper = name.toUpperCase(), letter = /^[A-Z]$/.test(upper), digit = /^\d$/.test(name);
  const key = modifiers & 8 && letter ? upper : name;
  return { key, code: letter ? `Key${upper}` : digit ? `Digit${name}` : '', keyCode: letter || digit ? upper.charCodeAt(0) : 0, text: key, modifiers };
}

async function pinFocus(run: StepRun, target: Target) {
  return rawEl(target, await focusedObject(run, target) ?? fail(E_FOCUS));
}

async function verifyKey(el: Resolved, explicit: boolean, origin?: string) {
  const ok = await callScript(el, 'keyReceiver', [explicit, origin ?? null]);
  if (ok === S_FRM) fail(origin ? E_ORIGIN : E_FOC_FR);
  if (!ok) fail(E_FOCUS);
  return ok !== S_TXT;
}

async function press(run: StepRun, keySpec: string, ref?: string, origin?: string, holdMs?: unknown): Promise<JsonRecord> {
  const { key, code, keyCode, text, modifiers } = parseKey(keySpec), { t: tab } = run;
  let receiver = ref ? await resolve(run, ref, origin) : (run.focus ??= await pinFocus(run, tab.root));
  const target = receiver.t;
  if (ref) {
    check(tab);
    if (!await callScript<boolean>(receiver, 'focusElement', [!!origin])) fail(S_NF);
    await checkOrigin(target, origin, receiver.f);
  }
  const typed = text && !(modifiers & 7) ? { text } : {};
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers, ...(code === 'NumpadEnter' && { isKeypad: true }) };
  const exp = !!ref || !!receiver.k, button = await verifyKey(receiver, exp, origin);
  check(tab);
  if (key === S_ENT || (button && key === ' ')) clickedAt[tab.tabId] = now();
  await keyEv(target, { type: typed.text ? 'keyDown' : 'rawKeyDown', ...base, ...typed });
  let focusMoved = false;
  try {
    if (holdMs) await pause(tab, min(Number(holdMs) || 0, 10_000));
    check(tab);
  } finally {
    if (key === 'Tab') {
      // Resolve in the original execution context so navigation cannot redirect the rest of the text.
      const next = await callObj(run, target, receiver.o, 'deepFocus', [{ value: false }]);
      receiver = run.focus = rawEl(target, next ?? fail(E_FOCUS));
    }
    // The page got the key and moved the focus itself, as code boxes and closing dialogs do. The release never goes to the new control.
    await verifyKey(receiver, exp, origin).catch((e: unknown) => {
      // The key may also have opened a page before this check, and then the document that got it is gone.
      if (!/^FOCUS_CHANGED$|^\{.*(?:context|navigated)/.test(errMsg(e))) throw e;
      focusMoved = true;
    });
    if (!focusMoved) await keyEv(target, { type: 'keyUp', ...base });
  }
  return { pressed: keySpec, ...((focusMoved as boolean) && { focusMoved: true }) };
}

async function typeText(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const chars = [...str(step, 'text')].filter(c => c !== '\r');
  if (/\t.*[\n ]/s.test(chars.join(''))) fail('TYPE_SPLIT_AT_TAB');
  if (def(step.at)) await click(run, await atPoint(run, step.at), {}, origin);
  for (const [i, c] of chars.entries()) {
    const { focusMoved } = await press(run, ({ '\n': S_ENT, '\t': 'Tab', ' ': 'Space' } as Record<string, string>)[c] ?? c, undefined, origin);
    if (focusMoved && i + 1 < chars.length) fail(E_FOCUS, { keySent: true, typed: i + 1 });
    if (c === '\t' && i + 1 < chars.length && (isStr(step.ref) || await choiceRisk(run, step, origin))) fail('TYPE_SPLIT_AT_TAB');
  }
  return { typed: chars.length };
}

async function waitForIdle(tab: TabSession, step: JsonRecord, deadline: number): Promise<JsonRecord> {
  const idleMs = clamp(isNum(step.idleMs) && isFin(step.idleMs) ? step.idleMs : 500, 0, 5000);
  let prev: string | undefined, since = 0;
  while (now() < deadline) {
    check(tab);
    const sample = await q(interruptible(tab.signal, async () => q(evaluate(tab.root, pageCall(await pageScript('idleSample')))), { left: () => max(0, deadline - now()), stop: ignore }));
    checkInput(tab);
    const tNow = now();
    if (tNow >= deadline) break;
    if (isStr(sample)) {
      const watched = tabRequestStarts(tab.tabId);
      const tracked = tab.netOn || watched;
      const busy = tracked && (hasRecentRequest(tab.reqs.values(), tNow) || (watched && hasRecentRequest(watched, tNow)));
      const key = tracked ? `${sample}|${busy ? `busy:${tNow}` : 'quiet'}` : sample;
      if (key !== prev) since = tNow;
      prev = key;
      if (tNow - since >= idleMs) return { idle: true };
    } else prev = undefined;
    await sleep(min(100, prev === undefined ? 100 : idleMs - (tNow - since), deadline - tNow));
  }
  check(tab);
  // A recipe goes on with a page that never rests: its next step looks for its element.
  if (step.__daemon) return {};
  fail(E_WAIT);
}

function hasRecentRequest(starts: Iterable<number>, time: number): boolean {
  for (const started of starts) if (time - started < 5000) return true;
  return false;
}

async function pageText(tab: TabSession, title?: boolean, whole?: boolean): Promise<string | undefined> {
  try {
    return (await all((await listTabFrames(tab, 50)).map(({ frame, target }, i) =>
      isolatedWorld(target, frame.id).then(async id => evaluate(target, pageCall(await pageScript('frameText'), !i && !!title), id)).catch(e => { if (!i || whole) throw e; return ''; })))).join('\n');
  } catch { return; }
}

const ELEMENT_STATES = 'visible hidden enabled disabled checked unchecked'.split(' ');

function elementWait(run: StepRun, step: JsonRecord) {
  const { state, valueContains: vc, ref: rawRef, find } = step;
  if (!def(state) && !def(vc) && !def(rawRef)) return;
  if (!isStr(state) || !ELEMENT_STATES.includes(state)) inv('WAIT_STATE');
  if (def(vc) && !isStr(vc)) inv('WAIT_VALUE');
  const query = !def(rawRef) && def(find) ? parseFind(find) : undefined, ref = query ? undefined : str(step, 'ref');
  let lastRef = ref;
  return async (): Promise<JsonRecord | undefined> => {
    let target = ref;
    try { if (query) { invalidateTreeCache(run.t); target = lastRef = await findElement(run.t, query, false); } }
    catch (e) {
      if (errMsg(e) !== E_NOMATCH) throw e;
      // A page that could not be read is not a page without the element.
      if (detailOf(e)?.unread) return;
      if (state === 'hidden' && def(vc)) target = lastRef;
    }
    if (target) {
      try {
        if (await callScript(await resolve(run, target), S_COND, [state, ...(def(vc) ? [vc] : [])])) return { matched: true, ref: target };
        return;
      } catch (e) { if (errMsg(e) !== E_STALE) throw e; }
    }
    if (state === 'hidden' && !def(vc)) return { matched: true };
  };
}

async function navStarted(tab: TabSession, nav: Navigation): Promise<boolean> {
  if ((tab.navs ?? 0) > nav.s) return true;
  if (!nav.l) return false;
  if (tab.lastLoaderId === nav.l) return true;
  const lid = (await q(frameTree(tab.root)))?.frame?.loaderId;
  return !lid || lid === nav.l;
}

const waitText = (t: string) => low(t.replace(/\s+/g, ' '));

async function waitFor(tab: TabSession, step: JsonRecord, nav?: Navigation, element?: ReturnType<typeof elementWait>): Promise<JsonRecord> {
  const timeout = max(0, min(Number(step.timeoutMs) || 10_000, 30_000, tab.left()));
  const { ms, idle, find, urlContains, text, gone } = step, title = step.__daemon === true;
  if (isNum(ms)) { const waited = clamp(ms, 0, 30_000); await pause(tab, waited); return { waited }; }
  const deadline = now() + timeout;
  if (idle === true) return waitForIdle(tab, step, deadline);
  const load = step.load === true, query = !load && !element && def(find) ? parseFind(find) : undefined;
  const matchUrl = !load && !element && !query && def(urlContains), appear = isStr(text), fast = load || !!element || !!query || matchUrl;
  let needle = '';
  if (load) checkDialog(tab);
  else if (matchUrl) needle = low(str(step, 'urlContains'));
  else if (!element && !query) { const w = appear ? text : isStr(gone) ? gone : ''; if (!w) fail('MISSING_WAIT_CONDITION'); needle = waitText(w); }
  while (now() < deadline) {
    if (element || query || matchUrl) checkInput(tab);
    if (load) {
      checkDialog(tab);
      const seq = tab.navs ?? 0;
      if (!tab.loading && (!nav || await navStarted(tab, nav))) {
        const st = await evaluate(tab.root, 'document.readyState').catch(() => 'loading');
        checkInput(tab);
        if (st === DONE && !tab.loading && seq === (tab.navs ?? 0)) return { loaded: true };
      }
    } else if (element) {
      const m = await element(); checkInput(tab); if (m) return m;
    } else if (query) {
      invalidateTreeCache(tab);
      try { const ref = await findElement(tab, query, false); checkInput(tab); return { matched: true, ref }; }
      catch (e) { if (errMsg(e) !== E_NOMATCH) throw e; }
    } else if (matchUrl) {
      const raw = await q(evaluate(tab.root, S_HREF)); checkInput(tab);
      if (isStr(raw)) {
        const url = noHash(redactUrl(raw));
        if (low(url).includes(needle) && (!title || !appear || waitText(await pageText(tab, title) ?? '').includes(waitText(text)))) return { matched: true, url };
      }
    } else {
      // A frame that could not be read is not a frame without the text.
      const txt = await pageText(tab, title, !appear); checkInput(tab);
      if (def(txt) && waitText(txt!).includes(needle) === appear) return { matched: true };
    }
    await pause(tab, fast ? min(250, deadline - now()) : 300);
  }
  fail(E_WAIT);
}

const waitLoad = (tab: TabSession, nav?: Navigation) => waitFor(tab, { load: true, timeoutMs: 20_000 }, nav);
async function navigationUrl(tab: TabSession, origin?: string, fb = '') {
  check(tab); await checkOrigin(tab.root, origin);
  const url = await evaluate(tab.root, S_HREF); check(tab);
  return redactUrl(isStr(url) ? url : fb);
}

const unsaved = { type: 'beforeunload', message: '' };
// A move inside the same document asks nothing and loses nothing, so the page must stay as it is.
async function leaving(tab: TabSession, stays?: unknown) {
  // Accepting empties the page before it moves. What the user typed in a tab they shared is not the agent's to drop.
  if (stays || !await asksToStay(tab.tabId, tab.onDlg?.action === S_ACC && !sharedOrigin(tab.tabId))) return;
  tab.popup = unsaved;
  checkDialog(tab);
}

async function navStep(tab: TabSession, fn: () => Promise<unknown>, origin?: string, fb = '', stays?: unknown) {
  await trackLoading(tab);
  const s = tab.navs ?? 0;
  check(tab);
  const afterNav = (u: string) => waitLoad(tab, { s }).then(() => navigationUrl(tab, origin, u));
  await leaving(tab, stays);
  await fn();
  return afterNav(fb);
}

const E_SHARED = 'SHARED_TAB_SITE';
const guards: Record<number, number> = {};
/** While the agent acts on a tab the user shared, no link, form or script may take it to another site: the request never leaves, so the page stays. */
export async function keepSite<T>(tab: TabSession, fn: () => Promise<T>): Promise<T> {
  const { tabId, root } = tab, site = sharedOrigin(tabId);
  if (!site) return fn();
  tab.keepsDraft = true;
  const main = (await mainFrame(root)).id;
  const end = async () => evaluate(root, pageCall(await pageScript(S_GUARD), false));
  let identifier: string | undefined, passed: string | undefined;
  const stopped = (away: unknown = true) => { tab.popup = away === 'draft' ? unsaved : { type: '', message: '', away: true }; };
  const guard = (src: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (src.tabId !== tabId || method !== 'Fetch.requestPaused') return;
    const { requestId, frameId, request, redirectedRequestId } = params as { requestId: string; frameId: string; redirectedRequestId?: string; request: { url: string; headers?: Record<string, string> } };
    // When the agent pressed nothing, a move from this page or from none (the address bar) is the user's, and so is what it redirects to.
    const from = request.headers?.Referer, out = !isHandedOver(tabId) && frameId === main && originOf(request.url) !== site,
      away = out && (redirectedRequestId ? redirectedRequestId !== passed : now() - pressedAt[tabId]! < 1000 || (from && originOf(from) !== site));
    if (away) stopped(); else if (out) passed = requestId;
    void q(send(root, away ? 'Fetch.failRequest' : 'Fetch.continueRequest', { requestId, ...(away && { errorReason: 'Aborted' }) }));
  };
  onDebugger(guard);
  guards[tabId] = (guards[tabId] ?? 0) + 1;
  try {
    // A letter or a release adds nothing to what the press before it found.
    presses[tabId] = async (p = {}) => q(evaluate(root, pageCall(await pageScript(S_GUARD), S_PRS, ...(/^[^ ]$/.test(p.key as string) || /[RU]/.test(String(p.type)) ? [] : [await ask(tabId, null, 1000) !== false]))));
    await send(root, 'Fetch.enable', { patterns: [{ resourceType: 'Document' }] });
    // The page now open and each one that follows it on the same site.
    ({ identifier } = await send<{ identifier: string }>(root, PG_ADD_DOC, { source: pageCall(await pageScript(S_GUARD), true), runImmediately: true }));
    const res = await fn();
    // A click answers before the page asks for the next one.
    await sleep(300);
    const away = !tab.popup && await q(end());
    if (away) stopped(away);
    const e = dialogError(tab);
    if (e) {
      // The steps already done must reach the agent, or it would repeat them.
      if (!isRecord(res) || !isArr(res.results)) throw e;
      if (res.ok) assign(res, { ok: false, error: e.message });
    }
    return res;
  } finally {
    offDebugger(guard);
    // A cancelled action may end after the next one began, which still needs the guard. An open dialog would keep the page from answering.
    void sendQ(root, PG_REM_DOC, { identifier });
    if (!--guards[tabId]!) { delete presses[tabId]; void q(end()); await q(send(root, 'Fetch.disable')); }
  }
}

async function goto(tab: TabSession, url: string): Promise<JsonRecord> {
  if (!isWeb(url)) inv('URL');
  // Leaving the shared site ends the sharing, so say so before moving the user's tab.
  checkShared(tab.tabId, url);
  const from = (await getTab(tab.tabId))?.url, to = new URL(url).href;
  // The very same address loads again, even with a fragment.
  await leaving(tab, to.includes('#') && from !== to && !!from && noHash(from) === noHash(to));
  await q(trackLoading(tab));
  const s = tab.navs ?? 0;
  check(tab);
  const { errorText, loaderId } = await send<{ errorText?: string; loaderId?: string }>(tab.root, S_NAV_TO, { url });
  if (errorText) fail(`NAVIGATION_FAILED:${errorText}`);
  try { await waitLoad(tab, loaderId ? { s, l: loaderId } : undefined); }
  catch (e) { if ((tab.navs ?? 0) > s) await checkOrigin(tab.root, originOf(url)); throw e; }
  return { url: await navigationUrl(tab, originOf(url), url) };
}

async function goHistory(tab: TabSession, offset: -1 | 1, origin?: string): Promise<JsonRecord> {
  const entry = await navEntry(tab, offset);
  // The blank page a new tab starts from is not a page to go back to.
  if (!entry || entry.url === 'about:blank') fail('NO_HISTORY');
  checkGoto(origin, entry.url);
  checkShared(tab.tabId, entry.url);
  const stays = await evaluate(tab.root, pageCall(await pageScript('staysHere'), offset)).catch(ignore) === true;
  return { url: await navStep(tab, () => send(tab.root, 'Page.navigateToHistoryEntry', { entryId: entry.id }), origin, entry.url, stays) };
}

export async function reload(tab: TabSession, ignoreCache: boolean, origin?: string): Promise<JsonRecord> {
  await checkOrigin(tab.root, origin);
  // Found by the tester on 2026-12-24: a real reload sends again the form that brought the page. Going to its address does not.
  const page = await navEntry(tab);
  const url = await navStep(tab, () => page?.transitionType === 'form_submit' ? send(tab.root, S_NAV_TO, { url: noHash(page.url) })
    : send(tab.root, 'Page.reload', { ignoreCache }), origin);
  if (url.startsWith('chrome-error')) fail(E_NAV);
  return { reloaded: true, url };
}

async function scroll(run: StepRun, step: JsonRecord): Promise<JsonRecord> {
  const { t: tab } = run, { ref, dx: x, dy: y } = step;
  if (isStr(ref) && !def(x) && !def(y)) {
    const el = await resolve(run, ref); check(tab); await callScript(el, 'scrollCenter');
    return { scrolled: ref };
  }
  const dy = Number(y) || (!def(x) ? 600 : 0), dx = Number(x) || 0;
  const pt = isStr(ref) || def(step.at) ? await targetPoint(run, step) : await viewport(tab, ' ').then(([w, h]) => ({ x: w / 2, y: h / 2 }));
  const wheel = async () => { await mouse(run, pt, 'mouseWheel', { deltaX: dx, deltaY: dy }); await pause(tab, 30); };
  if (run.v) { if (def(step.at) || isStr(ref)) await markC(run, pt); } await wheel();
  return { scrolled: dy, ...(dx && { scrolledX: dx }) };
}

async function runStep(run: StepRun, step: JsonRecord, maxChars: number, origin?: string): Promise<JsonRecord> {
  const { t: tab } = run, ref = () => str(step, 'ref'), dm = isRecord(step.__daemon), el = () => resolve(run, ref(), origin);
  switch (step.do) {
    case 'tree': return { ...await readPageTree(tab, {
      maxChars, ...(nonEmpty(step.scope) && { scope: step.scope }),
      ...(nonEmpty(step.filter) && { filter: step.filter }), ...(isBool(step.interactiveOnly) && { interactiveOnly: step.interactiveOnly }),
    }) };
    case 'click': {
      if (dm) {
        const node = await el(), copied = q(callScript<string>(node, 'captureCopy'));
        await click(run, node, step, origin);
        return { text: await copied || fail('SECRET_NOT_COPIED') };
      }
      return click(run, def(step.at) ? await atPoint(run, step.at) : ref(), step, origin);
    }
    case 'drag': return drag(run, step, origin);
    case 'hover': {
      const pt = await targetPoint(run, step);
      await markC(run, pt);
      await mouse(run, pt, MV); await pause(tab, 100);
      return { via: 'input' };
    }
    case 'download': return download(run, step, origin);
    case 'fill': {
      const { password, site } = daemonOf(step), pw = password === true;
      const done = await fill(run, ref(), isStr(step.value) ? step.value : '', (pw && (run.pw ?? (isStr(site) ? site : undefined))) || origin, dm);
      if (pw && nonEmpty(done.origin)) run.pw = done.origin;
      return done;
    }
    case 'select': return select(tab, await el(), str(step, 'value'));
    case 'choose': return choose(run, ref(), str(step, 'option'), origin);
    case 'check': {
      const node = await el(), want = step.checked !== false;
      const state = await callScript(node, 'checkState');
      if (state === null) fail('NOT_CHECKABLE');
      if (state === want) return { checked: want, changed: false };
      const clicked = await click(run, node, { force: step.force }, origin);
      if (await callScript(node, 'checkState') !== want) fail('CHECK_FAILED');
      return { ...clicked, checked: want, changed: true };
    }
    case 'press': return press(run, str(step, 'key'), isStr(step.ref) ? step.ref : undefined, origin, step.holdMs);
    case 'mouse': return mouseButton(run, step, origin);
    case 'type': return typeText(run, step, origin);
    case 'read': {
      const v = String(await callScript(await resolve(run, ref()), dm ? 'readOwn' : 'readText') ?? ''), m = min(Number(step.maxChars) || 4000, 50_000);
      return { text: v.length > m ? `${v.slice(0, m)}...` : v };
    }
    case 'wait': return waitFor(tab, step, undefined, elementWait(run, step));
    case 'goto': return goto(tab, str(step, 'url'));
    case 'back': case 'forward': return goHistory(tab, step.do === 'back' ? -1 : 1, origin);
    case 'reload': return reload(tab, step.ignoreCache === true, origin);
    case 'scroll': return scroll(run, step);
    default: fail('UNSUPPORTED_STEP');
  }
}

async function repairFind(tab: TabSession, step: JsonRecord, unique: (find: FindQuery) => void): Promise<JsonRecord> {
  const { name, within } = parseFind(step.find);
  if (!name) fail(E_NOMATCH);
  const query = { name, exact: true, unique, ...(within && { within }) };
  const ref = await findElement(tab, query).catch(e => errMsg(e) === E_NOMATCH ? findElement(tab, { ...query,
    // "Carrito (1)" says another number the next time.
    name: name.replace(/\(\d+\)$/, '('), exact: false }) : Promise.reject(e));
  return { ...step, ref };
}

const serverError = async (tab: TabSession) => await q(evaluateIsolated(tab, pageCall(await pageScript(24), 24))) === true;

async function choiceRisk(run: StepRun, step: JsonRecord, origin?: string): Promise<[string, ReturnType<typeof optionRisk>] | undefined> {
  const act = step.do as string;
  if (!flag(act, 64)) return;
  const el = isStr(step.ref) ? await resolve(run, step.ref, origin) : undefined, target = el?.t ?? run.t.root;
  const oid = el?.o ?? run.focus?.o ?? await focusedObject(run, target);
  if (!oid) return;
  run.s.set(target.sessionId ?? '', target);
  const where = rawEl(target, oid), picks = flag(act, 512);
  const named = picks ? await q(callScript<JsonRecord>(where, S_SEL, [step.value ?? '', true])) : undefined;
  const key = act === S_PRS ? parseKey(str(step, 'key')).key : '';
  const found = picks ? named?.labels : await q(callScript<unknown>(where, 18, [/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(key)]));
  const labels = isArr(found) ? found.map(String) : [];
  if (named?.ok) labels.unshift(String(named.selected));
  const label = labels.find(t => optionRisk(t));
  return def(label) ? [label!, optionRisk(label!)] : undefined;
}

const riskKind = (r: ReturnType<typeof optionRisk>) => r === 'delicate' || !r ? undefined : r;

async function inspectAction(run: StepRun, step: JsonRecord, origin?: string, batch = false) {
  const { t: tab, s } = run, act = step.do as string;
  const ref = isStr(step.ref) ? lookupRef(tab.tabId, step.ref) : undefined;
  const el = ref ? await resolve(run, step.ref as string, origin) : undefined;
  const hit = def(step.at) ? await nodeAt(run, await atPoint(run, step.at)) : undefined;
  const target = hit?.target ?? el?.t ?? tab.root;
  const frame = await q(getFrame(target, el?.f));
  const url = frame?.securityOrigin ?? '';
  const typed = act === S_TYP ? str(step, S_TXT) : '';
  const key = act === S_PRS ? parseKey(str(step, 'key')).key : typed.includes('\n') ? S_ENT : typed.includes(' ') ? ' ' : '';
  const enter = key === S_ENT, actLike = flag(act, 32), keyed = /^(?:Enter| |Delete|Backspace|#)$/.test(key);
  const oauth = keyed || actLike ? classifyAction(frame?.url ?? '') : undefined;
  const node = hit ?? ref, point = node && !target.sessionId ? { backendNodeId: node.backendNodeId } : undefined;
  const identity = [target.sessionId, node?.backendNodeId, frame?.loaderId, frame?.url];
  const base = (delicate: boolean, extra?: { kind?: typeof oauth; label?: string | undefined; canvas?: boolean; verb?: unknown }) => ({ url, point, kind: oauth, identity, ...extra, delicate: delicate || /accept/.test(jStr(step.dialog)) });
  if (def(step.at) && !hit?.objectId) return typed ? fail(E_FOCUS) : base(true);
  if (typed && hit?.objectId) {
    if (target.sessionId) fail(E_FOC_FR);
    run.focus ??= rawEl(target, hit.objectId);
  }
  if (hit?.canvas) return base(!!oauth, { canvas: true });
  const ch = hit && !typed ? undefined : await choiceRisk(run, step, origin);
  if (ch) return base(true, { kind: oauth ?? riskKind(ch[1]), label: clip(redactSensitiveText(ch[0])) });
  if (keyed || hit || actLike) {
    trackTarget(s, target);
    const oid = hit?.objectId ?? el?.o ?? run.focus?.o ?? await focusedObject(run, target);
    if (oid) {
      const where = rawEl(target, oid), dests = await destinationsOf(where, !key);
      identity.push(...dests);
      if (batch && dests[0]) checkGoto(origin, dests[0]);
      const btn = enter ? await callObj(run, target, oid, 'defaultButton') : undefined;
      const [submits, seen, ax] = await all([callScript<boolean | string>(where, 'submission', [enter, key === ' ', enter && typed.indexOf('\n') > 0, key, step.key, !!btn]), typed ? '' : q(callScript(btn ? rawEl(target, btn) : where, 'shownText')), partialAX(target, { objectId: btn ?? oid })]);
      const [shown, which, differs] = (isStr(seen) ? seen : '').split('\0');
      if (submits === S_FRM) fail(E_FOC_FR);
      let n = ax?.nodes?.[0];
      while (n?.parentId && !/^(button|link|menuitem\w*|checkbox|switch|radio|option)$/.test(n.role?.value ?? '')) {
        n = ax.nodes?.find(c => c.nodeId === n?.parentId);
      }
      // Outside any button, the field itself and not the title of the page.
      if (!n?.parentId) n = ax?.nodes?.[0];
      const name = n?.name?.value, found = n?.role?.value ?? '';
      // Found by the tester on 2026-12-24: "Pagar 900 € ahora" whose accessible name said "Cancelar" was pressed without asking.
      const risky = shown && optionRisk(shown), label = risky || differs && !optionRisk(name ?? '') ? shown : name;
      const role = risky || shown && /^(?:RootWebArea|generic|none)?$/.test(found) || /^(?:option$|menuitem)/.test(found) ? 'button' : found;
      const kind = oauth ?? dests.map(u => classifyAction(u)).find(Boolean) ?? classifyAction('', /^(?:checkbox|switch|radio)$/.test(role) ? 'button' : role, label);
      return base(!!kind || isDelicate(role, label, submits === true || dests.some(u => riskyLink(u, act === 'download'))), { kind, verb: submits && 'click', label: label && redactSensitiveText(which ? label + ' · ' + which : label) });
    }
    if (enter) return base(true);
  }
  // Which field it fills, so the person knows what they allow.
  const name = ref && (await q(partialAX(target, { backendNodeId: ref.backendNodeId })))?.nodes?.[0]?.name?.value;
  const value = el && act === 'fill' && !step.dialog && !daemonOf(step).password ? await q(callScript(el, 'readText', [step.value])) : '';
  return base(!!oauth, { label: redactSensitiveText([name ?? step.key ?? key, value].filter(Boolean).join(': ')) });
}

export function tryParseFind(raw: unknown): FindQuery | undefined {
  if (!isRecord(raw)) return;
  // The daemon checks every field against the schema of the step before it gets here.
  if (nonEmpty(raw.name) || nonEmpty(raw.role)) return { ...raw, name: raw.name ?? '' } as FindQuery;
}
const parseFind = (raw: unknown): FindQuery => tryParseFind(raw) ?? inv('FIND');

async function findRef(tab: TabSession, raw: unknown, field?: boolean): Promise<string> {
  const query = { ...parseFind(raw), ...(field && { field }) }, cached = hasTree(tab);
  try { return await findElement(tab, query, true); } catch (e) {
    // Reading the page again only helps when what was read before was old.
    if (errMsg(e) !== E_NOMATCH || !cached) throw e;
    invalidateTreeCache(tab);
    return findElement(tab, query, false);
  }
}

async function locate(tab: TabSession, step: JsonRecord): Promise<JsonRecord> {
  if (!flag(step.do as string, 16)) return step;
  const { ref, find, toRef, toFind } = step, needDest = step.do === S_DRG && !nonEmpty(toRef) && !def(step.toAt);
  if (needDest && !def(toFind)) fail('MISSING_TARGET');
  const loc = def(find) && !isStr(ref) ? { ...step, ref: await findRef(tab, find, /^(?:fill|select|type)$/.test(step.do as string)) } : step;
  return needDest ? { ...loc, toRef: await findRef(tab, toFind) } : loc;
}

async function startVideo(tab: TabSession, g: string, steps: JsonRecord[]): Promise<Video> {
  const frames: [string, number][] = [], chapters: [number, string][] = [], contexts = mp<string, [Target, number]>();
  const priv = steps.flatMap(s => [s.text, s.value, s.option, daemonOf(s).secret]).filter((v): v is string => isStr(v) && !!v.trim()).map(v => low(normSp(v)));
  const key = 'browsenCursor-' + g;
  const draw = async (t: Target, id: number, pt: { x: number; y: number } | null) => evaluate(t, pageCall(await pageScript(15), 15, key, pt), id);
  let actionTitle = '', size = 0, cut = false, stopped: Promise<JsonRecord> | undefined;
  const release = await acquireScreencast(tab.root, {
    id: 'recorder', maxWidth: 1280, maxHeight: 800, quality: 60, autoAck: true,
    onFrame({ data, metadata }) { if (size + data.length > 12_000_000) cut = true; else { size += data.length; frames.push([data, metadata?.timestamp ?? now() / 1000]); } },
  });
  const label = async (t: Target, backendNodeId: number) => {
    const { nodes } = await partialAX(t, { backendNodeId }), name = normSp(nodes?.find(n => n.name?.value)?.name?.value ?? ''), mark = chapters.at(-1);
    if (!name || !mark || priv.some(v => low(name).includes(v))) return;
    const clean = redactSensitiveText(name).replace(/[?#][^\s]*/g, '').trim().slice(0, 100);
    if (clean) mark[1] = `${actionTitle} «${clean}»`;
  };
  const finish = async () => {
    await q(release());
    const end = now() / 1000, start = frames[0]?.[1] ?? end;
    await all([...contexts.values()].map(([t, id]) => q(draw(t, id, null))));
    return { frames, end, chapters: chapters.map(([t, title]) => ({ t: max(0, t - start), title })), ...(cut && { cut }) };
  };
  return {
    m(i, a) { actionTitle = `${i + 1} · ${getSwRules().stepFlags[a] ? a : 'step'}`; chapters.push([now() / 1000, actionTitle]); },
    async l(ref) { const { fk, backendNodeId } = lookupRef(tab.tabId, ref); await label(tab.target(fk), backendNodeId); },
    async c(pt) {
      const { t, x, y } = pt.f ?? { t: tab.root, x: pt.x, y: pt.y };
      if (chapters.at(-1)?.[1] === actionTitle) await q(nodeAtViewport(t, x, y).then(h => h && label(t, h.backendNodeId)));
      const id = await isolatedWorld(t, (await mainFrame(t)).id, 'browsen-recording');
      if (!id) return;
      contexts.set(`${t.sessionId ?? ''}:${id}`, [t, id]);
      await draw(t, id, { x, y });
    },
    s: () => (stopped ??= finish()),
  };
}

function parseCapture(v: unknown): NetworkCapture | undefined {
  if (!def(v) || v === false) return;
  if (v === true) return {};
  if (nonEmpty(v)) return { urlContains: v };
  if (!isRecord(v)) inv('CAPTURE');
  const { urlContains, maxChars, full } = v;
  if ((def(urlContains) && !nonEmpty(urlContains)) || (def(maxChars) && !isNum(maxChars))) inv('CAPTURE');
  return { ...(def(urlContains) && { urlContains: urlContains as string }), ...(def(maxChars) && { maxChars: maxChars as number }), ...(full === true && { full }) };
}

export async function runSteps(tab: TabSession, args: JsonRecord, sendPdf?: (step: number, pdf: PdfPayload | { on: boolean }) => boolean,
  more?: { approvedLabel?: string }): Promise<JsonRecord> {
  const { tabId, root } = tab, objectGroup = uuid(), targets = mp<string, Target>(), readOnly = args.readOnly === true;
  const opened = readOnly ? undefined : trackOpenedTabs(tabId), daemon = daemonOf(args);
  const run: StepRun = { t: tab, g: objectGroup, s: targets, f: daemon.folder };
  try {
    const result: JsonRecord = await withEmulation(tab, args.emulate, async () => {
      try {
        const steps = isArr(args.steps) ? args.steps as unknown[] : [];
        if (!steps.length || steps.length > MAX_STEPS) inv('STEPS');
        const maxChars = clamp(Number(args.maxChars) || 15_000, 500, 100_000), { expectedOrigin } = args;
        if (def(expectedOrigin) && !isStr(expectedOrigin)) inv('ORIGIN');
        const origin = def(expectedOrigin) ? originOf(expectedOrigin as string) : undefined;
        const curOrigin = async () => origin ?? await rootOrigin(root);
        const batchOk = (l: Awaited<ReturnType<typeof readLevel>>, u: string) => batchApproval(l, u, daemon);
        const results: JsonRecord[] = [], stepResults: JsonRecord[] = [], records = steps.map(r => isRecord(r) ? r : {});
        const hasStep = (fn: (s: JsonRecord) => boolean) => records.some(fn);
        const recipe = daemon.recipe === true, batch = isStr(daemon.planId), probe = daemon.probe === true, liveBatch = batch && !probe, evidence = daemon.evidence !== false && !probe;
        if (probe) requireWrite(await readLevel());
        const probeOrigin = probe ? origin ?? await readFrameOrigin(root) : undefined;
        if (readOnly && hasStep(s => s.do !== 'wait' || def(s.dialog))) fail(E_DENIED);
        const includeSteps = isBool(args.continueOnError) || hasStep(s => isStr(s.id) || def(s.find) || def(s.toFind) || def(s.urlContains) || s.idle === true);
        await all([
          hasStep(s => s.idle === true) && q(trackNetwork(tab)),
          (recipe || hasStep(s => s.load === true || flag(s.do as string, 2))) && q(trackLoading(tab)),
          !readOnly && hasStep(s => flag(s.do as string, 3) || def(s.dialog) || (s.do === 'wait' && (def(s.ref) || def(s.find) || def(s.urlContains)))) && q(trackDialogs(tab)),
        ]);
        const capture = probe ? undefined : parseCapture(args.capture);
        if (def(args.record) && !isBool(args.record)) inv('RECORD');
        if (readOnly && (capture || args.record)) fail(E_DENIED);
        const recorder = capture ? await startNetworkCapture(tab, capture) : undefined;
        const video = args.record && !probe ? run.v = await startVideo(tab, objectGroup, records) : undefined;
        const limiter = batch ? await startRateLimitCapture(tab, await curOrigin()) : undefined;
        let httpError = recipe && await serverError(tab), ok = !httpError, stopped = false, probeStop: number | undefined, evidenceBytes = 0;
        const image = async () => {
          if (!evidence || evidenceBytes >= 480_000) return;
          const cap = await race([approvalImage(tab), sleep(5000).then(ignore)]);
          evidenceBytes += cap?.data.length ?? 0;
          return cap;
        };
        let previousAction: JsonRecord | undefined, seq = tab.navs, seqBefore: number | undefined;
        const markNav = () => { if (previousAction && seq !== tab.navs) previousAction.navigated = true; seq = tab.navs; };

        // A dialog can open after its step already answered; that step did not end well.
        const lateDialog = () => {
          const e = dialogError(tab), last = results.at(-1), entry = stepResults.at(-1);
          if (!e || !last?.ok) return false;
          for (const r of [last, entry]) if (r) assign(r, { ok: false, error: e.message, ...detailOf(e) });
          delete tab.popup;
          return !(ok = false);
        };

        for (const [index, step] of records.entries()) {
          if (lateDialog() && args.continueOnError !== true) break;
          if (httpError || limiter?.current()) { ok = false; break; }
          const { do: action, id } = step, name = isStr(action) ? action : '';
          video?.m(index, name);
          const entry = { index, ...(isStr(id) && { id }), do: action }, base = { step: index, do: action };
          let repairedFind: FindQuery | undefined, performed = false, approval: JsonRecord = {}, shot = false;
          let before: Awaited<ReturnType<typeof image>> = undefined, pdf: PdfPayload | undefined, navAtAction = tab.navs;
          const bound = flag(name, 8) ? origin : undefined;
          delete tab.dlg; delete tab.popup;
          if (daemon.item) { tab.item = ` (${daemon.item})`; tab.ask = on => { if (!sendPdf?.(index, { on })) fail(E_CANCEL); }; }
          try {
            check(tab);
            const policy = parseDialog(step.dialog), accepts = policy?.action === S_ACC, mark = daemonOf(step), secret = isStr(mark.secret) ? mark.secret : '';
            const changes = flag(name, 3) || def(policy) || !!secret;
            const level = batch || changes || name === 'eval' || name === 'hover' || name === 'scroll' ? await readLevel() : undefined;
            if (level) requireWrite(level);
            const guard = level && tab.signal && actionGuards.get(tab.signal);
            let doc: Awaited<ReturnType<typeof mainFrame>> | undefined;
            const onSite = () => checkOrigin(root, origin, undefined, flag(name, 2));
            await onSite();
            if (liveBatch && level) batchOk(level, await curOrigin());
            if (probe && (flag(name, 128) || policy || secret || mark.password || def(step.fromEnv) || def(step.saveSecret) || def(step.newPassword) || step.samePassword)) fail(E_PROBE);
            const gotoUrl = action === 'goto' ? str(step, 'url') : '';
            if (gotoUrl) checkGoto(origin, gotoUrl);
            markNav();
            if (flag(name, 2)) previousAction = undefined;
            // The step before may open a page, which takes a moment to begin. A recipe knows that it does.
            for (let i = 0; step.load === true && i < (recipe ? 60 : 24) && seqBefore === (tab.navs ?? 0); i++) await pause(tab, 25);

            const execute = async (located: JsonRecord) => {
              if (located !== step) await checkOrigin(root, bound);
              approval = {};
              run.focus = undefined;
              if ((name === S_PRS && !located.ref || name === S_TYP) && !def(located.at)) {
                run.focus = isStr(located.ref) ? await resolve(run, located.ref, origin) : await pinFocus(run, root);
              }
              const scheduled = daemon.approval === 'schedule', allowSrc = (u: string) => liveBatch ? batchOk(level!, u) : probe || scheduled;
              if (level && name === 'goto') {
                const from = await q(readFrameOrigin(root));
                const approvedBy = await approveNavigation(level, gotoUrl, from, tab, allowSrc(gotoUrl), accepts);
                if (approvedBy === S_USR) approval = { delicate: true, approvedBy };
              } else if (level && changes && (batch || probe || level === 'ask_all' || secret || accepts || def(located.at) || flag(name, 32) || name === S_PRS
                || (name === S_TYP && /[\n ]/.test((located.text ?? '') as string)) || await choiceRisk(run, located, origin))) {
                const inspect = async () => {
                  const judge = (at: JsonRecord) => inspectAction(run, at, origin, batch || probe || def(more));
                  if (name === S_DRG) await all([located.ref, located.toRef].filter(isStr).map(r => resolve(run, r, origin)));
                  const last = name === S_DRG ? await judge(def(located.toAt) ? { ...located, at: located.toAt } : { ...located, ref: located.toRef }) : undefined;
                  const first = await judge(located);
                  const trigger = last && ((last.kind && !first.kind) || (last.delicate && !first.delicate)) ? last : first;
                  const opt = name === 'choose' && isStr(located.option) ? located.option : '', rk = opt ? optionRisk(opt) : '';
                  const info = rk ? { ...trigger, kind: trigger.kind ?? riskKind(rk), delicate: true, label: clip(redactSensitiveText(opt)) } : trigger;
                  if (last) info.identity.push(...(trigger === first ? last : first).identity);
                  return secret ? { ...info, delicate: true, force: !!info.kind || (isArr(mark.sites) && !mark.sites.includes(info.url)), label: secret + (mark.host ? info.url.replace(/^.*\/\//, '') : '') }
                    : { ...info, force: !!info.kind };
                };
                const info = await inspect();
                if (probe && (info.delicate || info.canvas)) fail(E_PROBE);
                if (more && (info.delicate || !info.label || info.url !== origin || isDelicate('button', info.label))) fail(E_MORE_DEL);
                const src = allowSrc(info.url) || (def(more) && more!.approvedLabel === info.label);
                // The log also says which button the user refused.
                if (info.delicate) approval = { delicate: true, label: info.label };
                const approvedBy = await approveAction(level, info.verb ? 'click' : name, info, tab, src, async () => {
                  const cur = await inspect();
                  if (run.focus && !def(located.at)) await verifyKey(run.focus, !!run.focus.k, origin);
                  if (jStr(cur) !== jStr(info)) fail(E_CHG);
                });
                if (approvedBy === S_USR && more && info.label) more.approvedLabel = info.label;
                if (info.delicate) approval.approvedBy = approvedBy; else if (info.canvas) shot = true;
                if ((info.delicate || info.canvas) && !secret) before ??= await image();
              }
              if (video && isStr(located.ref)) await q(video.l(located.ref));
              if (level) {
                // A step that only waits or reads may find the page that the click before it opened.
                if (guard && doc) {
                  await guard(tabId);
                  const current = await mainFrame(root);
                  if (doc.loaderId !== current.loaderId || doc.securityOrigin !== current.securityOrigin) fail(E_CHG);
                  await onSite();
                }
                if (level !== await readLevel()) fail(E_CHG);
                if (liveBatch) batchOk(level, await rootOrigin(root));
              }
              check(tab);
              if (limiter?.current()) fail(E_RATE);
              if (policy) tab.onDlg = { ...policy, refuse: m => !!riskKind(optionRisk(m)) && approval.approvedBy !== S_USR }; else delete tab.onDlg;
              navAtAction = tab.navs;
              if (action === 'pdf') { pdf = await printPdf(tab, step.name, run.f); return {}; }
              return action === 'eval' ? freeJs(tab, step) : runStep(run, located, maxChars, origin);
            };

            const find = async (until: number): Promise<JsonRecord> => {
              // The page the element is found in, which may not be the one the step before left.
              doc = guard && changes ? await mainFrame(root) : undefined;
              try { return await locate(tab, step); } catch (e) {
                // The page may still be drawing what the step before opened. A recipe goes much faster than the person who recorded it.
                if (now() >= until || !def(step.find) || !/^FIND_NO_MATCH$|^REF_STALE|context|navigated/i.test(errMsg(e))) throw e;
                await pause(tab, 50);
                return find(until);
              }
            };
            const res = await find(now() + (recipe ? 3000 : index && 1000)).then(execute).catch(async (e: unknown) => {
              if (!recipe || !step.find || !flag(name, 16) || !/^(?:FIND_(?:NO_MATCH|NOT_FOUND)|ELEMENT_NOT_FOUND|REF_)/.test(errMsg(e))) throw e;
              return execute(await repairFind(tab, step, f => { repairedFind = f; }).catch(() => { throw e; }));
            });
            performed = true;
            await settleDialog(tab);
            checkDialog(tab);
            if (pdf && !sendPdf?.(index, pdf)) fail('PDF_SAVE_FAILED');
            const dialog = dialogResult(tab);
            if (approval.delicate && evidence) {
              for (let i = 0; i < 10 && tab.navs === navAtAction; i++) {
                await pause(tab, 50);
                if (i >= 1 && tab.navs === navAtAction && !tab.reqs.size) break;
              }
              if (tab.navs !== navAtAction) await q(waitFor(tab, { load: true, timeoutMs: 5000 }));
            }
            await checkOrigin(root, origin);
            const after = (approval.delicate || shot) && !secret ? await image() : undefined;
            results.push({ ...base, ok: true, ...dialog, ...(action === 'tree' ? { tree: res }
              : { ...res, ...approval, ...(repairedFind && { repairedFind }), ...((before || after) && { evidence: { before, after } }) }) });
            stepResults.push({ ...entry, ok: true, ...(action === 'read' && { value: res.text }), ...dialog, ...approval });
          } catch (e) {
            const em = errMsg(e);
            if (probe && em === E_PROBE) { probeStop = index; break; }
            const lost = debuggerLost(e);
            if (lost) void q(guardForeignFrames(tabId));
            const code = lost ? 'TAB_DISCONNECTED' : /^\{.*context/.test(em) ? 'PAGE_CHANGED' : em || S_SF;
            stopped = lost || /^(?:CANCELLED|RUN_DEADLINE|APPROVAL_TA|TAB_NOT_AUTHORIZED|TAB_CLOSED|BATCH_APPROVAL|RATE_LIMIT|ORIGIN_CHANGED|SITE_BLOCKED)/.test(code);
            if (!stopped) await settleDialog(tab);
            const unexpected = stopped ? undefined : dialogError(tab), detail = detailOf(unexpected ?? e);
            const message = unexpected?.message ?? code, dialog = dialogResult(tab);
            results.push({ ...base, ok: false, error: message, ...approval, ...detail, ...dialog, ...(performed && code === E_ORIGIN && { performed }) });
            stepResults.push({ ...entry, ok: false, error: message, ...(unexpected ? detail : {}), ...dialog });
            ok = false;
            if (stopped || args.continueOnError !== true) break;
          } finally {
            seqBefore = navAtAction ?? 0;
            if (recipe && performed && flag(name, 256)) previousAction = results.at(-1);
            markNav();
            if (flag(name, 4)) invalidateTreeCache(tab);
            delete tab.onDlg;
          }
        }
        if (probe && probeOrigin) {
          try { run.focus = undefined; requireWrite(await readLevel()); check(tab); await checkOrigin(root, probeOrigin); await press(run, 'Escape', undefined, probeOrigin); } catch { /* Cleanup best effort. */ }
        }
        const rateLimit = limiter?.current(), rateFailure = !!rateLimit && (rateLimit.status === 429 || results.length < records.length || !ok);
        limiter?.stop();
        const network = await recorder?.stop(), recording = await video?.s(), snap = args.snapshot;
        const last = () => q(readPageTree(tab, { maxChars, diff: snap === 'diff' || (snap !== 'full' && ok) }));
        // The last click may open a page in the middle of the reading.
        const tree = probe || stopped || snap === false || snap === 'none' || (ok && records.at(-1)?.do === 'tree') ? undefined
          : await last() ?? (await q(waitFor(tab, { load: true, timeoutMs: 5000 })), await last());
        httpError ||= recipe && !stopped && await serverError(tab);
        lateDialog();
        markNav();
        const baseOk = ok && !httpError, httpErr = httpError && { error: S_5XX };
        if (probe) return {
          ok: baseOk && !rateLimit, probe: def(probeStop) ? 'stopped_before_delicate' : 'completed',
          ...(def(probeStop) && { stoppedBefore: probeStop }), ...(!ok && { error: results.at(-1)?.error ?? S_SF }),
          ...(rateLimit && { error: E_RATE, rateLimit }), ...httpErr,
        };
        const out = {
          ok: baseOk && !rateFailure, results, ...httpErr,
          ...(rateLimit && { ...(rateFailure && { error: E_RATE }), rateLimit }), ...(recording && { recording }),
          ...(network && { [network.log ? 'networkLog' : 'network']: network.log ?? network.calls,
            ...(network.dropped && { networkDropped: network.dropped }), ...(network.unfinished && { networkUnfinished: network.unfinished }) }),
          ...(tree && { tree }),
        };
        return Object.defineProperty(out, 'steps', { value: stepResults, enumerable: includeSteps });
      } finally { await run.v?.s(); }
    });
    const newTabs = await opened?.finish();
    if (newTabs?.length && daemon.probe !== true) result.newTabs = newTabs;
    return result;
  } finally {
    if (run.h) await q(mouseEv(root, MR, { x: -1, y: -1, button: BTN_BY_BIT[run.h & -run.h], buttons: 0 }));
    opened?.stop();
    if (targets.size) await all([...targets.values()].map(t => releaseGroup(t, objectGroup)));
  }
}
