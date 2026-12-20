import { all, assign, callPage, clampNumber as clamp, debuggerLost, DOM_BOX, DOM_DESC, DOM_QUAD, domObject, E_DENIED, E_NOMATCH, E_ORIGIN, evaluate, evaluateIsolated, fail, floor, frameTree, INP_KEY, INP_MOUSE, INP_TXT as S_INS, interruptible, isArr, isBool, isFin, isInt, isNum, isRecord, isStr, isolatedWorld, max, min, mp, nonEmpty, nop as ignore, now, pageCall, PG_NAV, quiet as q, race, releaseGroup, res, RT_CALL, RT_EVAL, RT_PROPS, send, sendNode, sendQ, settleDialog, sleep, tabRequestStarts, trackDialogs, trackLoading, trackNetwork, trunc, urlOrigin, uuid, type TabSession } from './cdp-session.js';
import { findElement, frameAt, invalidateTreeCache, lookupRef, normalizeName, popupOptions, readFrameOrigin, readPageTree, type FindQuery } from './page-tree.js';
import { glowMark } from './activity-glow.js';
import { acquireScreencast } from './screencast-mux.js';
import { emitViewerPoint } from './viewer.js';
import { watchDownload } from './user-io.js';
import { startNetworkCapture, startRateLimitCapture, type NetworkCapture } from './page-network.js';
import { guardForeignFrames } from './foreign-frames.js';
import { redactUrl } from './urls.js';
import { trackOpenedTabs } from './opened-tabs.js';
import { approvalImage, approveAction, approveNavigation, batchApproval, classifyAction, isDelicate, readLevel, requireWrite } from './permissions.js';
import { redactSensitiveText } from './redact-sensitive.js';
import { printPdf, type PdfPayload } from './page-pdf.js';
import { downloadFolder } from './protocol.js';
import { withEmulation } from './emulation.js';
import { whilePainting } from './page-screenshot.js';
import { pageScript, type PageScriptName } from './page-scripts.js';

type JsonRecord = Record<string, unknown>;
type Target = chrome.debugger.DebuggerSession;
type Quad = number[];
type MouseEventType = 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel';
type Resolved = { t: Target; o: string; k: string; f: string };
type Point = { x: number; y: number; f?: { t: Target; x: number; y: number } };
type PointResult = Point | { c: string } | { h: 1 };
type LocalHit = { hidden?: true; covered?: string; top?: boolean; x?: number; y?: number };
type Navigation = { s: number; l?: string | undefined };
type Video = { m(i: number, a: string): void; l(ref: string): Promise<void>; c(pt: Point): Promise<void>; s(): Promise<JsonRecord> };
type StepRun = { t: TabSession; g: string; s: Map<string, Target>; f: unknown; v?: Video | undefined; h?: number | undefined };
type ApprovalNode = { nodeId: string; parentId?: string; role?: { value?: string }; name?: { value?: string } };
type ChoiceValue = { value: string; text: string; active: string | null; id: string };
type ChoiceOption = Awaited<ReturnType<typeof popupOptions>>[number];

export const MAX_STEPS = 50;
const def = (v: unknown) => v !== undefined, errMsg = (e: unknown) => e instanceof Error ? e.message : '';
const clip = (s: string, n = 120) => s.slice(0, n), normSp = (s: string) => s.replace(/\s+/g, ' ').trim();
const inv: (k: string) => never = k => fail('INVALID_' + k);
const optFail: (k: string, options: string[]) => never = (k, options) => fail('OPTION_' + k, { options });
const daemonOf = (o: JsonRecord) => isRecord(o.__daemon) ? o.__daemon : {};
const markC = (run: StepRun, pt: Point) => run.v ? q(run.v.c(pt)) : res();

const MV = 'mouseMoved', MP = 'mousePressed', MR = 'mouseReleased', LFT = 'left';
const E_CHOOSE = 'CHOOSE_FAILED', E_GOTO = 'GOTO_OTHER_ORIGIN';
const E_KEY = 'UNSUPPORTED_KEY', E_STALE = 'REF_STALE', E_RATE = 'RATE_LIMIT', E_PROBE = 'PROBE_STOPPED';
const S_SEL = 'selectOption', S_HREF = 'location.href', FRAME_RE = /^I?FRAME$/;

const KEYS: Record<string, number> = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Space: 32,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45, NumpadEnter: 13,
};
const MODIFIERS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, command: 4, shift: 8 };
const BTNS = [LFT, 'middle', 'right'], BTN_BY_BIT = [, LFT, 'right', , 'middle'];
const STEP_FLAGS: Record<string, number> = {
  click: 317, choose: 317, check: 317, drag: 61, mouse: 61, fill: 605, select: 861, press: 477, type: 221, download: 445,
  goto: 6, back: 6, forward: 6, reload: 6, hover: 28, scroll: 28, read: 16, wait: 4, tree: 4, pdf: 136,
};
const flag = (name: string, mask: number) => !!((STEP_FLAGS[name] ?? 0) & mask);

async function pause(tab: TabSession, ms: number) { tab.check(); await sleep(max(0, min(ms, tab.remaining())), tab.signal); tab.check(); }
const str = (step: JsonRecord, key: string): string => { const v = step[key]; return nonEmpty(v) ? v : fail(`MISSING_${key.toUpperCase()}`); };
function parseDialog(d: unknown): TabSession['dialogPolicy'] {
  if (!def(d)) return;
  if (d === 'accept' || d === 'dismiss') return { action: d };
  if (isRecord(d)) {
    const { action, promptText } = d;
    if ((action === 'accept' || action === 'dismiss') && (!def(promptText) || isStr(promptText))) {
      return { action, ...(def(promptText) && { promptText }) };
    }
  }
  inv('DIALOG');
}
function dialogError(tab: TabSession) {
  const d = tab.unexpectedDialog;
  return d && assign(new Error('DIALOG_OPEN'), { detail: { dialogType: d.type, dialogMessage: d.message } });
}
const checkDialog = (tab: TabSession) => { const e = dialogError(tab); if (e) throw e; };
const checkInput = (tab: TabSession) => { tab.check(); checkDialog(tab); };
const dialogResult = (tab: TabSession): JsonRecord => tab.lastDialog ? { dialog: tab.lastDialog } : {};
const rawEl = (t: Target, o: string): Resolved => ({ t, o, k: '', f: '' });
const childTarget = (tab: TabSession, sessionId: string): Target => ({ tabId: tab.tabId, sessionId });
const viewport = (tab: TabSession, sp = '') => evaluate(tab.root, `[innerWidth,${sp}innerHeight]`) as Promise<[number, number]>;
const descNode = (t: Target, id: number) => sendNode<{ node: { nodeName: string; frameId?: string } }>(t, DOM_DESC, id);
async function boxOrigin(t: Target, id: number) {
  const { model: { content } } = await sendNode<{ model: { content: Quad } }>(t, DOM_BOX, id);
  return { x: content[0]!, y: content[1]! };
}
const partialAX = (t: Target, p: JsonRecord) => send<{ nodes?: ApprovalNode[] }>(t, 'Accessibility.getPartialAXTree', p);
const keyEv = (t: Target, p: JsonRecord) => send(t, INP_KEY, p);
const mouseEv = (t: Target, type: MouseEventType, p: JsonRecord) => send(t, INP_MOUSE, { type, ...p });

async function checkOrigin(t: Target, origin?: string, frameId?: string): Promise<void> {
  if (!origin) return;
  const found = await q(readFrameOrigin(t, frameId));
  if (origin === 'null' || found !== origin) fail(E_ORIGIN, { expected: origin, found });
}

async function resolve({ t: tab, g, s }: StepRun, ref: string, origin?: string): Promise<Resolved> {
  const { frameId, frameKey, backendNodeId, loaderId } = lookupRef(tab.tabId, ref), target = tab.target(frameKey);
  s.set(target.sessionId ?? '', target);
  let oid: string | undefined, checked = false;
  try {
    if (loaderId) {
      const fr = frameAt(await frameTree(target), frameId);
      if (fr?.loaderId !== loaderId) fail(E_STALE);
      if (origin) {
        if (origin === 'null' || fr.securityOrigin !== origin) fail(E_ORIGIN, { expected: origin, found: fr.securityOrigin });
        checked = true;
      }
    }
    oid = await domObject(target, backendNodeId, undefined, g);
  } catch (e) { if (errMsg(e) === E_ORIGIN) throw e; }
  if (!oid) fail(E_STALE);
  const el: Resolved = { t: target, o: oid, k: frameKey, f: frameId ?? '' };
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

async function destinationsOf(el: Resolved): Promise<string[]> {
  const found = await callScript<unknown>(el, 'clickDestination');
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
  tab.check();
  const local = await callScript<LocalHit | 0 | 1 | null | undefined>(el, 'hitTest', drag ? [drag] : []);
  if (local === 0) fail(E_STALE);
  if (local === 1 && !loose) fail('ELEMENT_DISABLED');
  if (!local || (local as LocalHit).hidden) return HIDDEN;
  const { top, x, y, covered } = local as LocalHit;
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
      if (!FRAME_RE.test(node.nodeName)) return { c: node.nodeName.toLowerCase() };
    }
  }
  return f ? { ...pt, f } : pt;
}

async function mouse(run: StepRun, pt: Point, type: MouseEventType, params?: JsonRecord) {
  const { t: tab } = run, { x, y } = pt.f ?? pt;
  tab.check();
  if (type === MP) glowMark(tab.tabId, pt.x, pt.y);
  if (type === MV || type === MP) emitViewerPoint(tab.tabId, pt.x, pt.y, type === MP);
  const held = type === MV && run.h ? { buttons: run.h, button: BTN_BY_BIT[run.h] } : {};
  await mouseEv(pt.f?.t ?? tab.root, type, { ...held, ...params, x, y });
}

function modifierBits(names: unknown): number {
  if (!def(names)) return 0;
  if (!isArr(names)) inv('MODIFIERS');
  return names.reduce<number>((bits, n) => bits | (MODIFIERS[String(n).toLowerCase()] ?? inv('MODIFIERS')), 0);
}

const failPoint: (pt: { c: string } | { h: 1 }) => never = pt => 'c' in pt ? fail('NOT_CLICKABLE', { coveredBy: pt.c }) : fail('NOT_VISIBLE');
const visiblePoint = (pt: PointResult): Point => 'x' in pt ? pt : fail('NOT_VISIBLE');
async function atPoint(tab: TabSession, raw: unknown): Promise<Point> {
  const { x, y } = isRecord(raw) ? raw : {};
  if (!isNum(x) || !isNum(y) || !(x >= 0) || !(y >= 0)) inv('POINT');
  const [width, height] = await viewport(tab);
  if (x >= width || y >= height) fail('POINT_OUTSIDE_VIEWPORT', { width, height });
  return { x, y };
}

const targetPoint = async (run: StepRun, step: JsonRecord, origin?: string) =>
  def(step.at) ? atPoint(run.t, step.at) : visiblePoint(await pointFor(run.t, await resolve(run, str(step, 'ref'), origin), true));

async function mouseButton(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const { t: tab } = run, button = step.button ?? LFT, bi = BTNS.indexOf(String(button)), down = step.action === 'down';
  if (bi < 0 || (!down && step.action !== 'up')) inv('MOUSE_ACTION');
  const bits = bi ? 6 - bi * 2 : 1, pt = await targetPoint(run, step, origin);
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
  const { clickCount, double } = step;
  if ((def(clickCount) && clickCount !== 1 && clickCount !== 2 && clickCount !== 3)
    || (def(double) && (!isBool(double) || (def(clickCount) && double !== (clickCount === 2))))) inv('CLICK_COUNT');
  const count = double === true ? 2 : Number(clickCount ?? 1), modifiers = modifierBits(step.modifiers), buttons = bi ? 6 - bi * 2 : 1;
  const given = typeof ref === 'object' && 'x' in ref ? ref : undefined;
  const el = given ? undefined : isStr(ref) ? await resolve(run, ref, origin) : ref as Resolved;
  const guard = gestureGuard(tab, origin, ...(el ? [el] : []));
  const hit = (l: boolean) => pointFor(tab, el!, l);
  let pt: PointResult = given ?? await hit(false);
  if (!('x' in pt) && el) {
    const hpt = await hit(true);
    if ('x' in hpt) {
      await guard?.();
      await mouse(run, hpt, MV);
      checkDialog(tab);
      pt = await hit(false);
      if (!('x' in pt)) { await pause(tab, 250); pt = await hit(false); }
    }
  }
  if ('x' in pt) { await guard?.(); await markC(run, pt); await mouse(run, pt, MV); }
  else if (step.force !== true) failPoint(pt);
  for (let i = 1; i <= count; i++) {
    checkInput(tab);
    await guard?.();
    arm?.();
    if ('x' in pt) {
      const ev = { button, clickCount: i, ...(modifiers && { modifiers }) };
      let pressed = false;
      try {
        await mouse(run, pt, MP, { ...ev, buttons }); pressed = true;
        await mouse(run, pt, MR, { ...ev, buttons: 0 }); pressed = false;
      } finally { if (pressed) await q(mouseEv(pt.f?.t ?? tab.root, MR, { ...ev, x: -1, y: -1, buttons: 0 })); }
    } else {
      tab.check();
      await callScript(el!, 'domClick', [bi, buttons, i, count === 2]);
    }
  }
  return { via: 'x' in pt ? 'input' : 'dom' };
}

async function drag(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const { t: tab } = run;
  const [atStart, atEnd] = await all([step.at, step.toAt].map(a => def(a) ? atPoint(tab, a) : undefined));
  const [source, dest] = await all([atStart ? undefined : resolve(run, str(step, 'ref'), origin), atEnd ? undefined : resolve(run, str(step, 'toRef'), origin)]);
  const loose = step.force === true;
  tab.check();
  if (source) await callScript(source, 'hitTest', ['scroll']);
  let end: PointResult = atEnd ?? await pointFor(tab, dest!, false, 'prepare');
  if ('x' in end && source && dest) {
    const first = await pointFor(tab, source, loose, 'verify');
    if ('x' in first) { await mouse(run, first, MV); end = await pointFor(tab, dest, false, 'prepare'); }
  }
  if (!('x' in end)) failPoint(end);
  const start: PointResult = atStart ?? await pointFor(tab, source!, loose, 'verify');
  if (!('x' in start)) failPoint(start);
  const guard = gestureGuard(tab, origin, ...[source, dest].filter((e): e is Resolved => !!e));
  await guard?.();
  checkDialog(tab);
  const sameT = start.f?.t.sessionId === end.f?.t.sessionId;
  const from = sameT && start.f ? start.f : { ...start, t: tab.root }, to = sameT && end.f ? end.f : end, target = from.t;
  const ev = { button: LFT, clickCount: 1 };
  const move = (x: number, y: number, buttons: number) => mouseEv(target, MV, { x, y, buttons, ...(buttons && { button: LFT }) });
  const release = (x: number, y: number) => mouseEv(target, MR, { ...ev, x, y, buttons: 0 });
  await markC(run, start);
  await move(from.x, from.y, 0);
  await guard?.();
  checkInput(tab);
  const count = clamp(isNum(step.steps) && isFin(step.steps) ? trunc(step.steps) : 6, 2, 20);
  tab.check();
  let pressed = false, data: unknown;
  delete tab.dragData;
  const intercept = (enabled: boolean) => sendQ(target, 'Input.setInterceptDrags', { enabled });
  await intercept(true);
  try {
    await mouseEv(target, MP, { ...ev, x: from.x, y: from.y, buttons: 1 }); pressed = true;
    for (let i = 1; i <= count; i++) { checkInput(tab); await move(from.x + (to.x - from.x) * i / count, from.y + (to.y - from.y) * i / count, 1); }
    await markC(run, end);
    await guard?.();
    checkInput(tab);
    data = tab.dragData;
    if (data) for (const type of ['dragEnter', 'dragOver', 'drop']) await send(target, 'Input.dispatchDragEvent', { type, x: to.x, y: to.y, data });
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
    const { backendNodeId } = hit, { node } = await descNode(target, backendNodeId);
    const ch = FRAME_RE.test(node.nodeName) ? [...tab.children.values()].find(c => c.targetId === node.frameId) : undefined;
    if (!ch) {
      const objectId = await domObject(target, backendNodeId, undefined, g);
      s.set(target.sessionId ?? '', target);
      return { target, backendNodeId, objectId, canvas: node.nodeName === 'CANVAS' };
    }
    const off = await boxOrigin(target, backendNodeId);
    x -= off.x; y -= off.y; target = childTarget(tab, ch.sessionId);
  }
}

async function download(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const { t: tab } = run, timeoutMs = max(1000, min(clamp(Number(step.timeoutMs) || 60_000, 1000, 100_000), tab.remaining() - 1000));
  const ac = new AbortController(), signal = tab.signal ? AbortSignal.any([tab.signal, ac.signal]) : ac.signal;
  const { urlContains, force, saveAs, nameContains } = step, el = await resolve(run, str(step, 'ref'), origin);
  const href = isStr(step.origin) ? step.origin : await callScript<string | undefined>(el, 'closestHref');
  const ho = urlOrigin(href), dlOrigin = ho && ho !== 'null' ? ho : await readFrameOrigin(el.t, el.f);
  const folder = downloadFolder(run.f, await readFrameOrigin(tab.root) ?? ''), ignored: string[] = [];
  let armed = false;
  tab.check();
  const watching = watchDownload({
    timeoutMs, since: 'new', signal, naming: { tabId: tab.tabId, frameId: el.f, folder, saveAs, nameContains, armed: () => armed, ignored },
    ...(dlOrigin && { origin: dlOrigin }), ...(isStr(urlContains) && { urlContains }),
  });
  void q(watching);
  tab.onUnexpectedDialog = () => ac.abort();
  try {
    const clicked = await click(run, el, { force }, origin, () => { armed = true; });
    checkDialog(tab);
    const file = await watching.catch(e => {
      checkInput(tab);
      const m = errMsg(e) || String(e), detail = (e as { detail?: JsonRecord } | null)?.detail;
      fail(m === 'DOWNLOAD_NOT_FOUND' ? 'DOWNLOAD_NOT_STARTED' : m, { ...(detail && { download: detail }), ...(ignored.length && { ignored }) });
    });
    return { ...clicked, download: file, ...(ignored.length && { ignored }) };
  } finally { delete tab.onUnexpectedDialog; ac.abort(); }
}

async function fill(run: StepRun, ref: string, value: string, origin?: string, mark?: boolean): Promise<JsonRecord> {
  value = value.replace(/\r\n?/g, '\n');
  const { t: tab } = run, el = await resolve(run, ref, origin), { t: target } = el;
  tab.check();
  const { kind, focused } = await callScript<{ kind: string; focused?: boolean }>(el, 'prepareFill');
  await checkOrigin(target, origin, el.f);
  if (kind === 'select') return select(tab, el, value);
  if (kind.includes('_')) fail(kind);
  if (kind === 'editable') {
    if (!focused) fail('NOT_FOCUSABLE');
    tab.check();
    if (value) await send(target, S_INS, { text: value }); else await callScript(el, 'deleteSelection');
    const cur = await callScript(el, 'readValue');
    if (!isStr(cur) || normSp(cur) !== normSp(value)) fail('FILL_MISMATCH');
  } else {
    if (focused && kind !== 'value' && value) { tab.check(); await sendQ(target, S_INS, { text: value }); }
    tab.check();
    if (await callScript(el, 'commitValue', [value]) !== value) fail('FILL_MISMATCH');
  }
  return { filled: true, sensitive: kind === 'password', ...(!focused && { via: 'value' }),
    ...(mark && { origin: await readFrameOrigin(target, el.f) ?? '' }) };
}

async function select(tab: TabSession, el: Resolved, value: string): Promise<JsonRecord> {
  tab.check();
  const r = await callScript<JsonRecord>(el, S_SEL, [value]);
  if (!r.ok) fail(String(r.error), isArr(r.options) ? { options: r.options.slice(0, 30).map(String) } : undefined);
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
  const { t: tab } = run, wanted = normalizeName(option);
  if (!wanted) fail('MISSING_OPTION');
  const control = await resolve(run, ref, origin), cv = (el: Resolved) => callScript<ChoiceValue | null>(el, 'choiceValue');
  const native = await callScript<JsonRecord>(control, S_SEL, [option, true]);
  if (native.error !== 'NOT_A_SELECT') {
    if (native.ok && optionRisk(String(native.selected)) !== optionRisk(option)) optFail('NEEDS_FULL_NAME', [clip(String(native.selected))]);
    return select(tab, control, option);
  }
  const before = await cv(control) || fail(E_CHOOSE);
  const baseline = await callObj(run, control.t, control.o, 'findPopups') || fail(E_CHOOSE);
  await click(run, control, {}, origin);
  const deadline = now() + min(3000, tab.remaining());
  let options: ChoiceOption[];
  for (;;) {
    checkInput(tab);
    options = await choiceOptions(run, control, baseline);
    if (options.length || now() >= deadline) break;
    await pause(tab, min(250, deadline - now()));
  }
  const partial: string[] = [], names: string[] = [];
  let match: [Resolved, string] | undefined;
  const ranked = options.map(o => { const n = normalizeName(o.name); return { ...o, r: n === wanted ? 0 : n.includes(wanted) ? 1 : 2 }; }).sort((a, b) => a.r - b.r);
  for (const { backendNodeId, name, r } of ranked) {
    if (r === 2 && (match || names.length === 20)) break;
    checkInput(tab);
    const oid = await domObject(control.t, backendNodeId, undefined, run.g);
    const el = oid ? { ...control, o: oid } : undefined;
    if (!el || !await callScript(el, 'elementCondition', ['visible'])) continue;
    if (r === 0) { match = [el, name]; break; }
    if (r === 1) { match ??= [el, name]; partial.push(clip(name)); if (partial.length === 20) break; }
    else names.push(clip(name));
  }
  if (partial.length > 1) optFail('AMBIGUOUS', partial);
  if (!match) optFail('NOT_FOUND', names);
  const [mEl, mName] = match, short = clip(mName);
  if (optionRisk(mName) !== optionRisk(option)) optFail('NEEDS_FULL_NAME', [short]);
  if ((await destinationsOf(mEl)).some(u => classifyAction(u))) optFail('NEEDS_CLICK', [short]);
  const selected = await cv(mEl), opened = await cv(control);
  if (!selected || !opened) fail(E_CHOOSE);
  const nav = tab.navSeq;
  await click(run, mEl, {}, origin);
  const labels = [mName, selected.value, selected.text].map(normalizeName).filter(Boolean), chosen = labels[0]!;
  const verifyUntil = now() + min(1000, tab.remaining());
  for (;;) {
    checkInput(tab);
    const after = tab.navSeq !== nav ? 'navigated' : await cv(control).catch((e: unknown) => {
      if (tab.navSeq !== nav || /context|navigated|destroyed/i.test(errMsg(e))) return 'navigated' as const;
      throw e;
    });
    if (after === 'navigated') return { selected: short, navigated: true };
    if (after && ((selected.id && after.active === selected.id && opened.active !== after.active) ||
      (['value', 'text'] as const).some(k => { const l = normalizeName(after[k]); return l !== normalizeName(before[k]) && (labels.includes(l) || l.includes(chosen)); }))) {
      return { selected: short };
    }
    if (!after || now() >= verifyUntil) fail(E_CHOOSE);
    await pause(tab, min(250, verifyUntil - now()));
  }
}

export function parseKey(spec: string) {
  const name = spec.endsWith('+') ? '+' : spec.slice(spec.lastIndexOf('+') + 1), head = spec.slice(0, spec.length - name.length);
  if (head && !head.endsWith('+')) fail(E_KEY);
  let modifiers = 0;
  for (const p of head ? head.slice(0, -1).split('+') : []) {
    const bit = MODIFIERS[p.toLowerCase()];
    if (!def(bit)) fail(E_KEY);
    modifiers |= bit!;
  }
  const fnKey = /^F([1-9]|1[0-2])$/.exec(name), keyCode = fnKey ? 111 + +fnKey[1]! : KEYS[name];
  if (def(keyCode)) {
    const key = name === 'Space' ? ' ' : name === 'NumpadEnter' ? 'Enter' : name;
    const text = key === 'Enter' ? '\r' : key === ' ' ? ' ' : undefined;
    return { key, code: name, keyCode: keyCode!, text, modifiers };
  }
  if ([...name].length !== 1) fail(E_KEY);
  const upper = name.toUpperCase(), letter = /^[A-Z]$/.test(upper), digit = /^\d$/.test(name);
  const key = modifiers & 8 && letter ? upper : name;
  return { key, code: letter ? `Key${upper}` : digit ? `Digit${name}` : '', keyCode: letter || digit ? upper.charCodeAt(0) : 0, text: key, modifiers };
}

async function press(run: StepRun, keySpec: string, ref?: string, origin?: string, holdMs?: unknown): Promise<JsonRecord> {
  const { key, code, keyCode, text, modifiers } = parseKey(keySpec);
  let target = run.t.root;
  if (ref) {
    const res = await resolve(run, ref, origin);
    target = res.t;
    run.t.check();
    if (!await callScript<boolean>(res, 'focusElement', [Boolean(origin)])) fail('NOT_FOCUSABLE');
    await checkOrigin(target, origin, res.f);
  } else if (origin && await evaluate(target, pageCall(await pageScript('deepFocus'), true)) === true) fail(E_ORIGIN);
  const typed = text && !(modifiers & 7) ? { text } : {};
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers, ...(code === 'NumpadEnter' && { isKeypad: true }) };
  run.t.check();
  let pressed = false;
  const release = () => keyEv(target, { type: 'keyUp', ...base });
  try {
    await keyEv(target, { type: typed.text ? 'keyDown' : 'rawKeyDown', ...base, ...typed }); pressed = true;
    if (holdMs) await pause(run.t, min(Number(holdMs) || 0, 10_000));
    run.t.check();
    await release(); pressed = false;
  } finally { if (pressed) await q(release()); }
  return { pressed: keySpec };
}

async function typeText(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const chars = [...str(step, 'text')].filter(c => c !== '\r');
  if (/\t.*[\n ]/s.test(chars.join(''))) fail('TYPE_SPLIT_AT_TAB');
  if (def(step.at)) await click(run, await atPoint(run.t, step.at), {}, origin);
  for (const c of chars) await press(run, ({ '\n': 'Enter', '\t': 'Tab', ' ': 'Space' } as Record<string, string>)[c] ?? c, undefined, origin);
  return { typed: chars.length };
}

export function idleSample(): string | null {
  if (document.readyState !== 'complete') return null;
  const pending: Window[] = [window];
  let count = 0;
  while (pending.length) {
    const frame = pending.pop()!;
    try { count += frame.performance.getEntriesByType('resource').length; } catch { /* Cross-origin frame. */ }
    for (let i = 0; i < frame.length; i++) pending.push(frame.frames[i]!);
  }
  return window.performance.timeOrigin + ':' + count;
}
export const IDLE_SAMPLE = `(${idleSample.toString()})()`;

async function waitForIdle(tab: TabSession, step: JsonRecord, deadline: number): Promise<JsonRecord> {
  const idleMs = clamp(isNum(step.idleMs) && isFin(step.idleMs) ? step.idleMs : 500, 0, 5000);
  let prev: string | undefined, since = 0;
  while (now() < deadline) {
    tab.check();
    const sample = await q(interruptible(tab.signal, () => q(evaluate(tab.root, IDLE_SAMPLE)), { remaining: () => max(0, deadline - now()), stop: ignore }));
    checkInput(tab);
    const tNow = now();
    if (tNow >= deadline) break;
    if (isStr(sample)) {
      const watched = tabRequestStarts(tab.tabId);
      const tracked = tab.networkTracked || watched;
      const busy = tracked && (hasRecentRequest(tab.inflight.values(), tNow) || (watched && hasRecentRequest(watched, tNow)));
      const key = tracked ? `${sample}|${busy ? `busy:${tNow}` : 'quiet'}` : sample;
      if (key !== prev) since = tNow;
      prev = key;
      if (tNow - since >= idleMs) return { idle: true };
    } else prev = undefined;
    await sleep(min(100, prev === undefined ? 100 : idleMs - (tNow - since), deadline - tNow));
  }
  tab.check();
  fail('WAIT_TIMEOUT');
}

function hasRecentRequest(starts: Iterable<number>, time: number): boolean {
  for (const started of starts) if (time - started < 5000) return true;
  return false;
}

export function collectPageText(): string {
  const out: string[] = [];
  const walk = (w: Window) => {
    try { out.push(w.document.body ? w.document.body.innerText : ''); } catch { /* Cross-origin frame. */ }
    for (let i = 0; i < w.frames.length; i++) walk(w.frames[i]!);
  };
  walk(window);
  return out.join('\n');
}
export const PAGE_TEXT = `(${collectPageText.toString()})()`;

async function pageText(tab: TabSession, title?: boolean): Promise<string | undefined> {
  try {
    return (await all([tab.root, ...[...tab.children.values()].map(c => childTarget(tab, c.sessionId))]
      .map((t, i) => evaluate(t, !i && title ? 'document.title+"\\n"+' + PAGE_TEXT : PAGE_TEXT).catch(e => { if (!i) throw e; return ''; })))).join('\n');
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
    catch (e) { if (errMsg(e) !== E_NOMATCH) throw e; if (state === 'hidden' && def(vc)) target = lastRef; }
    if (target) {
      try {
        if (await callScript(await resolve(run, target), 'elementCondition', [state, ...(def(vc) ? [vc] : [])])) return { matched: true, ref: target };
        return;
      } catch (e) { if (errMsg(e) !== E_STALE) throw e; }
    }
    if (state === 'hidden' && !def(vc)) return { matched: true };
  };
}

async function navStarted(tab: TabSession, nav: Navigation): Promise<boolean> {
  if ((tab.navSeq ?? 0) > nav.s) return true;
  if (!nav.l) return false;
  if (tab.lastLoaderId === nav.l) return true;
  const lid = (await q(frameTree(tab.root)))?.frame?.loaderId;
  return !lid || lid === nav.l;
}

const waitText = (t: string) => t.replace(/\s+/g, ' ').toLowerCase();

async function waitFor(tab: TabSession, step: JsonRecord, nav?: Navigation, element?: ReturnType<typeof elementWait>): Promise<JsonRecord> {
  const timeout = max(0, min(Number(step.timeoutMs) || 10_000, 30_000, tab.remaining()));
  const { ms, idle, find, urlContains, text, gone } = step, title = step.__daemon === true;
  if (isNum(ms)) { const waited = clamp(ms, 0, 30_000); await pause(tab, waited); return { waited }; }
  const deadline = now() + timeout;
  if (idle === true) return waitForIdle(tab, step, deadline);
  const load = step.load === true, query = !load && !element && def(find) ? parseFind(find) : undefined;
  const matchUrl = !load && !element && !query && def(urlContains), appear = isStr(text), fast = load || !!element || !!query || matchUrl;
  let needle = '';
  if (load) checkDialog(tab);
  else if (matchUrl) needle = str(step, 'urlContains').toLowerCase();
  else if (!element && !query) { const w = appear ? text : isStr(gone) ? gone : ''; if (!w) fail('MISSING_WAIT_CONDITION'); needle = waitText(w); }
  while (now() < deadline) {
    if (element || query || matchUrl) checkInput(tab);
    if (load) {
      checkDialog(tab);
      const seq = tab.navSeq ?? 0;
      if (!tab.loading && (!nav || await navStarted(tab, nav))) {
        const st = await evaluate(tab.root, 'document.readyState').catch(() => 'loading');
        checkInput(tab);
        if (st === 'complete' && !tab.loading && seq === (tab.navSeq ?? 0)) return { loaded: true };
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
        const url = redactUrl(raw).split('#', 1)[0]!;
        if (url.toLowerCase().includes(needle) && (!title || !appear || waitText(await pageText(tab, title) ?? '').includes(waitText(text)))) return { matched: true, url };
      }
    } else {
      const txt = await pageText(tab, title); checkInput(tab);
      if (def(txt) && waitText(txt!).includes(needle) === appear) return { matched: true };
    }
    await pause(tab, fast ? min(250, deadline - now()) : 300);
  }
  fail('WAIT_TIMEOUT');
}

const waitLoad = (tab: TabSession, nav?: Navigation) => waitFor(tab, { load: true, timeoutMs: 20_000 }, nav);
async function navigationUrl(tab: TabSession, origin?: string, fb = '') {
  tab.check(); await checkOrigin(tab.root, origin);
  const url = await evaluate(tab.root, S_HREF); tab.check();
  return redactUrl(isStr(url) ? url : fb);
}

async function navStep(tab: TabSession, fn: () => Promise<unknown>, origin?: string, fb = '') {
  await trackLoading(tab);
  const s = tab.navSeq ?? 0;
  tab.check();
  const afterNav = (u: string) => waitLoad(tab, { s }).then(() => navigationUrl(tab, origin, u));
  await fn();
  return afterNav(fb);
}

async function goto(tab: TabSession, url: string): Promise<JsonRecord> {
  if (!/^https?:\/\//i.test(url)) inv('URL');
  await q(trackLoading(tab));
  const s = tab.navSeq ?? 0;
  tab.check();
  const { errorText, loaderId } = await send<{ errorText?: string; loaderId?: string }>(tab.root, 'Page.navigate', { url });
  if (errorText) fail(`NAVIGATION_FAILED:${errorText}`);
  try { await waitLoad(tab, loaderId ? { s, l: loaderId } : undefined); }
  catch (e) { if ((tab.navSeq ?? 0) > s) await checkOrigin(tab.root, originOf(url)); throw e; }
  return { url: await navigationUrl(tab, originOf(url), url) };
}

async function goHistory(tab: TabSession, offset: -1 | 1, origin?: string): Promise<JsonRecord> {
  const { currentIndex, entries } = await send<{ currentIndex: number; entries: { id: number; url: string }[] }>(tab.root, PG_NAV);
  const entry = entries[currentIndex + offset] ?? fail('NO_HISTORY');
  if (origin && originOf(entry.url) !== origin) fail(E_GOTO);
  return { url: await navStep(tab, () => send(tab.root, 'Page.navigateToHistoryEntry', { entryId: entry.id }), origin, entry.url) };
}

export async function reload(tab: TabSession, ignoreCache: boolean, origin?: string): Promise<JsonRecord> {
  await checkOrigin(tab.root, origin);
  return { reloaded: true, url: await navStep(tab, () => send(tab.root, 'Page.reload', { ignoreCache }), origin) };
}

async function scroll(run: StepRun, step: JsonRecord): Promise<JsonRecord> {
  const { t: tab } = run, { ref, dx: x, dy: y } = step;
  if (isStr(ref) && !def(x) && !def(y)) {
    const el = await resolve(run, ref); tab.check(); await callScript(el, 'scrollCenter');
    return { scrolled: ref };
  }
  const dy = Number(y) || (!def(x) ? 600 : 0), dx = Number(x) || 0;
  const pt = isStr(ref) || def(step.at) ? await targetPoint(run, step) : await viewport(tab, ' ').then(([w, h]) => ({ x: w / 2, y: h / 2 }));
  const wheel = async () => { await mouse(run, pt, 'mouseWheel', { deltaX: dx, deltaY: dy }); await pause(tab, 100); };
  if (run.v) { if (def(step.at) || isStr(ref)) await markC(run, pt); await wheel(); } else await whilePainting(tab.root, wheel);
  return { scrolled: dy, ...(dx && { scrolledX: dx }) };
}

async function runStep(run: StepRun, step: JsonRecord, maxChars: number, origin?: string): Promise<JsonRecord> {
  const { t: tab } = run, ref = () => str(step, 'ref'), dm = isRecord(step.__daemon);
  switch (step.do) {
    case 'tree': return { ...await readPageTree(tab, {
      maxChars, ...(nonEmpty(step.scope) && { scope: step.scope }),
      ...(nonEmpty(step.filter) && { filter: step.filter }), ...(isBool(step.interactiveOnly) && { interactiveOnly: step.interactiveOnly }),
    }) };
    case 'click': {
      if (dm) {
        const el = await resolve(run, ref(), origin), copied = q(callScript<string>(el, 'captureCopy'));
        await click(run, el, step, origin);
        return { text: await copied || fail('SECRET_NOT_COPIED') };
      }
      return click(run, def(step.at) ? await atPoint(tab, step.at) : ref(), step, origin);
    }
    case 'drag': return drag(run, step, origin);
    case 'hover': {
      const pt = await targetPoint(run, step);
      await markC(run, pt);
      await mouse(run, pt, MV); await pause(tab, 300);
      return { via: 'input' };
    }
    case 'download': return download(run, step, origin);
    case 'fill': return fill(run, ref(), isStr(step.value) ? step.value : '', origin, dm);
    case 'select': return select(tab, await resolve(run, ref(), origin), str(step, 'value'));
    case 'choose': return choose(run, ref(), str(step, 'option'), origin);
    case 'check': {
      const el = await resolve(run, ref(), origin), want = step.checked !== false;
      if (await callScript(el, 'checkState') === want) return { checked: want, changed: false };
      const clicked = await click(run, el, { force: step.force }, origin);
      if (await callScript(el, 'checkState') !== want) fail('CHECK_FAILED');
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
  const ref = await findElement(tab, query).catch(e => errMsg(e) === E_NOMATCH ? findElement(tab, { ...query, exact: false }) : Promise.reject(e));
  return { ...step, ref };
}

const serverError = async (tab: TabSession) => await q(evaluateIsolated(tab, pageCall(await pageScript(24), 24))) === true;

async function choiceRisk(run: StepRun, step: JsonRecord, origin?: string): Promise<[string, ReturnType<typeof optionRisk>] | undefined> {
  const act = String(step.do);
  if (!flag(act, 64)) return;
  const el = isStr(step.ref) ? await resolve(run, step.ref, origin) : undefined, target = el?.t ?? run.t.root;
  const oid = el?.o ?? await focusedObject(run, target);
  if (!oid) return;
  run.s.set(target.sessionId ?? '', target);
  const where = rawEl(target, oid), picks = flag(act, 512);
  const named = picks ? await q(callScript<JsonRecord>(where, S_SEL, [String(step.value ?? ''), true])) : undefined;
  const key = act === 'press' ? parseKey(str(step, 'key')).key : '';
  const found = picks ? (named?.ok ? [named.selected] : [])
    : await q(callScript<unknown>(where, 18, [/^(Arrow(Up|Down|Left|Right)|Home|End|PageUp|PageDown)$/.test(key)]));
  const label = (isArr(found) ? found.map(String) : []).find(t => optionRisk(t));
  return def(label) ? [label!, optionRisk(label!)] : undefined;
}

const riskKind = (r: ReturnType<typeof optionRisk>) => r === 'delicate' || !r ? undefined : r;

async function inspectAction(run: StepRun, step: JsonRecord, origin?: string, batch = false) {
  const { t: tab, s } = run, act = String(step.do);
  const ref = isStr(step.ref) ? lookupRef(tab.tabId, step.ref) : undefined;
  const el = ref ? await resolve(run, String(step.ref), origin) : undefined;
  const hit = def(step.at) ? await nodeAt(run, await atPoint(tab, step.at)) : undefined;
  const target = hit?.target ?? el?.t ?? tab.root;
  const frame = await q(frameTree(target).then(ft => frameAt(ft, el?.f)));
  const url = frame?.securityOrigin ?? '';
  const typed = act === 'type' ? str(step, 'text') : '';
  const key = act === 'press' ? parseKey(str(step, 'key')).key : typed.includes('\n') ? 'Enter' : typed.includes(' ') ? ' ' : '';
  const enter = key === 'Enter', actLike = flag(act, 32);
  const oauth = enter || key === ' ' || actLike ? classifyAction(frame?.url ?? '') : undefined;
  const node = hit ?? ref, point = node && !target.sessionId ? { backendNodeId: node.backendNodeId } : undefined;
  const base = (delicate: boolean, extra?: { kind?: typeof oauth; label?: string | undefined; canvas?: boolean }) => ({ url, point, kind: oauth, delicate, ...extra });
  if (def(step.at) && !hit?.objectId) return base(true);
  if (hit?.canvas) return base(!!oauth, { canvas: true });
  const ch = hit ? undefined : await choiceRisk(run, step, origin);
  if (ch) return base(true, { kind: oauth ?? riskKind(ch[1]), label: clip(redactSensitiveText(ch[0])) });
  if (enter || key === ' ' || hit || actLike) {
    s.set(target.sessionId ?? '', target);
    const oid = hit?.objectId ?? el?.o ?? await focusedObject(run, target);
    if (oid) {
      const where = rawEl(target, oid), dests = await destinationsOf(where);
      if (origin && batch && dests[0] && originOf(dests[0]) !== origin) fail(E_GOTO);
      const btn = enter ? await callObj(run, target, oid, 'defaultButton') : undefined;
      const [submits, ax] = await all([callScript<boolean | string>(where, 'submission', [enter, key === ' ']), partialAX(target, { objectId: btn ?? oid })]);
      if (submits === 'frame') fail('FOCUS_IN_FRAME');
      let n = ax?.nodes?.[0];
      while (n?.parentId && !/^(button|link|menuitem\w*|checkbox|switch|radio|option)$/.test(n.role?.value ?? '')) {
        n = ax.nodes?.find(c => c.nodeId === n?.parentId);
      }
      const label = n?.name?.value, role = n?.role?.value, chRole = /^(checkbox|switch|radio|option)$/.test(role ?? '') ? 'menuitem' : role;
      const kind = oauth ?? dests.map(u => classifyAction(u)).find(Boolean) ?? classifyAction('', chRole, label);
      return base(!!kind || isDelicate(role?.startsWith('menuitem') ? 'button' : role, label, submits === true), { kind, label: isStr(label) ? redactSensitiveText(label) : undefined });
    }
    if (enter) return base(true);
  }
  return base(!!oauth);
}

export function tryParseFind(raw: unknown): FindQuery | undefined {
  if (!isRecord(raw)) return;
  const { role, exact, nth, within } = raw, name = !def(raw.name) && nonEmpty(role) ? '' : raw.name;
  if (!isStr(name) || (!name && !role) || (def(role) && !isStr(role)) || (def(exact) && !isBool(exact))
    || (def(nth) && (!isInt(nth) || nth < 0))
    || (def(within) && (!isRecord(within) || !nonEmpty(within.link) || within.link.length > 200))) return;
  return {
    name, ...(isStr(role) && { role }), ...(isBool(exact) && { exact }), ...(isInt(nth) && { nth }),
    ...(isRecord(within) && { within: { link: within.link as string } }),
  };
}
const parseFind = (raw: unknown): FindQuery => tryParseFind(raw) ?? inv('FIND');

async function findRef(tab: TabSession, raw: unknown): Promise<string> {
  const query = parseFind(raw);
  try { return await findElement(tab, query, true); } catch (e) {
    if (errMsg(e) !== E_NOMATCH) throw e;
    invalidateTreeCache(tab);
    return findElement(tab, query, false);
  }
}

async function locate(tab: TabSession, step: JsonRecord): Promise<JsonRecord> {
  if (!flag(String(step.do), 16)) return step;
  const { ref, find, toRef, toFind } = step, needDest = step.do === 'drag' && !nonEmpty(toRef) && !def(step.toAt);
  if (needDest && !def(toFind)) fail('MISSING_TARGET');
  const loc = def(find) && !isStr(ref) ? { ...step, ref: await findRef(tab, find) } : step;
  return needDest ? { ...loc, toRef: await findRef(tab, toFind) } : loc;
}

const originOf = (v: string) => urlOrigin(v) ?? inv('ORIGIN');

async function startVideo(tab: TabSession, g: string, steps: JsonRecord[]): Promise<Video> {
  const frames: [string, number][] = [], chapters: [number, string][] = [], contexts = mp<string, [Target, number]>();
  const priv = steps.flatMap(s => [s.text, s.value, s.option, daemonOf(s).secret]).filter((v): v is string => isStr(v) && !!v.trim()).map(v => normSp(v).toLowerCase());
  const key = 'browsenCursor-' + g;
  const draw = async (t: Target, id: number, pt: { x: number; y: number } | null) => evaluate(t, pageCall(await pageScript(15), 15, key, pt), id);
  let actionTitle = '', size = 0, cut = false, stopped: Promise<JsonRecord> | undefined;
  const release = await acquireScreencast(tab.root, {
    id: 'recorder', maxWidth: 1280, maxHeight: 800, quality: 60, autoAck: true,
    onFrame({ data, metadata }) { if (size + data.length > 12_000_000) cut = true; else { size += data.length; frames.push([data, metadata?.timestamp ?? now() / 1000]); } },
  });
  const label = async (t: Target, backendNodeId: number) => {
    const { nodes } = await partialAX(t, { backendNodeId }), name = normSp(nodes?.find(n => n.name?.value)?.name?.value ?? ''), mark = chapters.at(-1);
    if (!name || !mark || priv.some(v => name.toLowerCase().includes(v))) return;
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
    m(i, a) { actionTitle = `${i + 1} · ${STEP_FLAGS[a] ? a : 'step'}`; chapters.push([now() / 1000, actionTitle]); },
    async l(ref) { const { frameKey, backendNodeId } = lookupRef(tab.tabId, ref); await label(tab.target(frameKey), backendNodeId); },
    async c(pt) {
      const { t, x, y } = pt.f ?? { t: tab.root, x: pt.x, y: pt.y };
      if (chapters.at(-1)?.[1] === actionTitle) await q(nodeAtViewport(t, x, y).then(h => h && label(t, h.backendNodeId)));
      const id = await isolatedWorld(t, (await frameTree(t)).frame.id, 'browsen-recording');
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

export async function runSteps(tab: TabSession, args: JsonRecord, sendPdf?: (step: number, pdf: PdfPayload) => boolean,
  more?: { approvedLabel?: string }): Promise<JsonRecord> {
  const objectGroup = uuid(), targets = mp<string, Target>(), readOnly = args.readOnly === true;
  const opened = readOnly ? undefined : trackOpenedTabs(tab.tabId), daemon = daemonOf(args);
  const run: StepRun = { t: tab, g: objectGroup, s: targets, f: daemon.folder };
  try {
    const result: JsonRecord = await withEmulation(tab, args.emulate, async () => {
      try {
        const steps = isArr(args.steps) ? args.steps as unknown[] : [];
        if (!steps.length || steps.length > MAX_STEPS) inv('STEPS');
        const maxChars = clamp(Number(args.maxChars) || 15_000, 500, 100_000), { expectedOrigin } = args;
        if (def(expectedOrigin) && !isStr(expectedOrigin)) inv('ORIGIN');
        const origin = def(expectedOrigin) ? originOf(expectedOrigin as string) : undefined;
        const curOrigin = async () => origin ?? await readFrameOrigin(tab.root) ?? '';
        const batchOk = (l: Awaited<ReturnType<typeof readLevel>>, u: string) => batchApproval(l, u, daemon);
        const results: JsonRecord[] = [], stepResults: JsonRecord[] = [], records = steps.map(r => isRecord(r) ? r : {});
        const hasStep = (fn: (s: JsonRecord) => boolean) => records.some(fn);
        const recipe = daemon.recipe === true, batch = isStr(daemon.planId), probe = daemon.probe === true, evidence = daemon.evidence !== false && !probe;
        if (probe) requireWrite(await readLevel());
        const probeOrigin = probe ? origin ?? await readFrameOrigin(tab.root) : undefined;
        if (readOnly && hasStep(s => s.do !== 'wait' || def(s.dialog))) fail(E_DENIED);
        const includeSteps = isBool(args.continueOnError) || hasStep(s => isStr(s.id) || def(s.find) || def(s.toFind) || def(s.urlContains) || s.idle === true);
        await all([
          hasStep(s => s.idle === true) && q(trackNetwork(tab)),
          (recipe || hasStep(s => s.load === true || flag(String(s.do), 2))) && q(trackLoading(tab)),
          !readOnly && hasStep(s => flag(String(s.do), 3) || def(s.dialog) || (s.do === 'wait' && (def(s.ref) || def(s.find) || def(s.urlContains)))) && q(trackDialogs(tab)),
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
        let previousAction: JsonRecord | undefined, seq = tab.navSeq;
        const markNav = () => { if (previousAction && seq !== tab.navSeq) previousAction.navigated = true; seq = tab.navSeq; };

        for (const [index, step] of records.entries()) {
          if (httpError || limiter?.current()) { ok = false; break; }
          const { do: action, id } = step, name = isStr(action) ? action : '';
          video?.m(index, name);
          const entry = { index, ...(isStr(id) && { id }), do: action }, base = { step: index, do: action };
          let repairedFind: FindQuery | undefined, performed = false, approval: JsonRecord = {}, shot = false;
          let before: Awaited<ReturnType<typeof image>> = undefined, pdf: PdfPayload | undefined, navAtAction = tab.navSeq;
          const bound = flag(name, 8) ? origin : undefined;
          delete tab.lastDialog; delete tab.unexpectedDialog;
          try {
            tab.check();
            const policy = parseDialog(step.dialog), mark = daemonOf(step), secret = isStr(mark.secret) ? mark.secret : '';
            const changes = flag(name, 3) || def(policy) || !!secret;
            const level = batch || changes || name === 'hover' || name === 'scroll' ? await readLevel() : undefined;
            if (level) requireWrite(level);
            await checkOrigin(tab.root, origin);
            if (batch && level && !probe) batchOk(level, await curOrigin());
            if (probe && (flag(name, 128) || policy || secret || mark.password || def(step.fromEnv) || def(step.saveSecret) || def(step.newPassword) || step.samePassword)) fail(E_PROBE);
            const gotoUrl = action === 'goto' ? str(step, 'url') : '';
            if (origin && gotoUrl && originOf(gotoUrl) !== origin) fail(E_GOTO);
            markNav();
            if (flag(name, 2)) previousAction = undefined;

            const execute = async (located: JsonRecord) => {
              if (located !== step) await checkOrigin(tab.root, bound);
              approval = {};
              const scheduled = daemon.approval === 'schedule';
              if (level && name === 'goto') {
                const from = await q(readFrameOrigin(tab.root));
                const approvedBy = await approveNavigation(level, gotoUrl, from, tab, batch && !probe ? batchOk(level, gotoUrl) : probe || scheduled);
                if (approvedBy === 'user') approval = { delicate: true, approvedBy };
              } else if (level && changes && (batch || probe || level === 'ask_all' || secret || def(located.at) || flag(name, 32) || name === 'press'
                || (name === 'type' && /[\n ]/.test(String(located.text ?? ''))) || await choiceRisk(run, located, origin))) {
                const inspect = async () => {
                  const judge = (at: JsonRecord) => inspectAction(run, at, origin, batch || probe || def(more));
                  if (name === 'drag') await all([located.ref, located.toRef].filter(isStr).map(r => resolve(run, r, origin)));
                  const last = name === 'drag' ? await judge(def(located.toAt) ? { ...located, at: located.toAt } : { ...located, ref: located.toRef }) : undefined;
                  const first = await judge(located);
                  const trigger = last && ((last.kind && !first.kind) || (last.delicate && !first.delicate)) ? last : first;
                  const opt = name === 'choose' && isStr(located.option) ? located.option : '', rk = opt ? optionRisk(opt) : '';
                  const info = rk ? { ...trigger, kind: trigger.kind ?? riskKind(rk), delicate: true, label: clip(redactSensitiveText(opt)) } : trigger;
                  const force = isArr(mark.sites) && !mark.sites.includes(info.url);
                  return secret ? { ...info, delicate: true, force: !!info.kind || force, label: secret + (mark.host ? info.url.replace(/^.*\/\//, '') : '') }
                    : { ...info, force: !!info.kind };
                };
                const info = await inspect();
                if (probe && (info.delicate || info.canvas)) fail(E_PROBE);
                if (more && (info.delicate || !info.label || info.url !== origin || isDelicate('button', info.label))) fail('MORE_CONTROL_DELICATE');
                const nav = tab.navSeq;
                const src = batch && !probe ? batchOk(level, info.url) : probe || scheduled || (def(more) && more!.approvedLabel === info.label);
                const approvedBy = await approveAction(level, name, info, tab, src);
                if (approvedBy === 'user') {
                  const cur = await inspect();
                  if (tab.navSeq !== nav || (['url', 'kind', 'delicate', 'label'] as const).some(k => cur[k] !== info[k])) fail('APPROVAL_TARGET_CHANGED');
                  if (more && info.label) more.approvedLabel = info.label;
                }
                if (info.delicate || info.canvas) {
                  if (info.delicate) approval = { delicate: true, approvedBy }; else shot = true;
                  if (!secret) before ??= await image();
                }
              }
              tab.check();
              if (probe || more) requireWrite(await readLevel());
              if (batch && level && !probe) batchOk(await readLevel(), await readFrameOrigin(tab.root) ?? '');
              if (limiter?.current()) fail(E_RATE);
              if (policy) tab.dialogPolicy = policy; else delete tab.dialogPolicy;
              navAtAction = tab.navSeq;
              if (video && isStr(located.ref)) await q(video.l(located.ref));
              if (action === 'pdf') { pdf = await printPdf(tab, step.name, run.f); return {}; }
              return runStep(run, located, maxChars, origin);
            };

            const res = await locate(tab, step).then(execute).catch(async (e: unknown) => {
              if (!recipe || !step.find || !flag(name, 16) || !/^(?:FIND_(?:NO_MATCH|NOT_FOUND)|ELEMENT_NOT_FOUND|REF_)/.test(errMsg(e))) throw e;
              return execute(await repairFind(tab, step, f => { repairedFind = f; }).catch(() => { throw e; }));
            });
            performed = true;
            await settleDialog(tab);
            checkDialog(tab);
            if (pdf && !sendPdf?.(index, pdf)) fail('PDF_SAVE_FAILED');
            const dialog = dialogResult(tab);
            if (approval.delicate && evidence) {
              for (let i = 0; i < 10 && tab.navSeq === navAtAction; i++) await pause(tab, 100);
              if (tab.navSeq !== navAtAction) await q(waitFor(tab, { load: true, timeoutMs: 5000 }));
            }
            await checkOrigin(tab.root, origin);
            const after = (approval.delicate || shot) && !secret ? await image() : undefined;
            results.push({ ...base, ok: true, ...dialog, ...(action === 'tree' ? { tree: res }
              : { ...res, ...approval, ...(repairedFind && { repairedFind }), ...((before || after) && { evidence: { before, after } }) }) });
            stepResults.push({ ...entry, ok: true, ...(action === 'read' && { value: res.text }), ...dialog, ...approval });
          } catch (e) {
            if (probe && errMsg(e) === E_PROBE) { probeStop = index; break; }
            const lost = debuggerLost(e);
            if (lost) void q(guardForeignFrames(tab.tabId));
            const code = lost ? 'TAB_DISCONNECTED' : errMsg(e) || 'STEP_FAILED';
            stopped = lost || /^(?:CANCELLED|RUN_DEADLINE|BATCH_APPROVAL_REQUIRED|RATE_LIMIT|ORIGIN_CHANGED|SITE_BLOCKED(?::.*)?)$/.test(code);
            if (!stopped) await settleDialog(tab);
            const unexpected = stopped ? undefined : dialogError(tab), detail = ((unexpected ?? e) as { detail?: JsonRecord } | null)?.detail;
            const message = unexpected?.message ?? code, dialog = dialogResult(tab);
            results.push({ ...base, ok: false, error: message, ...detail, ...dialog, ...(performed && code === E_ORIGIN && { performed }) });
            stepResults.push({ ...entry, ok: false, error: message, ...(unexpected ? detail : {}), ...dialog });
            ok = false;
            if (stopped || args.continueOnError !== true) break;
          } finally {
            if (recipe && performed && flag(name, 256)) previousAction = results.at(-1);
            markNav();
            if (flag(name, 4)) invalidateTreeCache(tab);
            delete tab.dialogPolicy;
          }
        }
        if (probe && probeOrigin) {
          try { requireWrite(await readLevel()); tab.check(); await checkOrigin(tab.root, probeOrigin); await press(run, 'Escape', undefined, probeOrigin); } catch { /* Cleanup best effort. */ }
        }
        const rateLimit = limiter?.current(), rateFailure = !!rateLimit && (rateLimit.status === 429 || results.length < records.length || !ok);
        limiter?.stop();
        const network = await recorder?.stop(), recording = await video?.s(), snap = args.snapshot;
        const tree = probe || stopped || snap === false || snap === 'none' || (ok && records.at(-1)?.do === 'tree') ? undefined
          : await q(readPageTree(tab, { maxChars, diff: snap === 'diff' ? true : snap === 'full' ? false : ok }));
        httpError ||= recipe && !stopped && await serverError(tab);
        markNav();
        if (probe) return {
          ok: ok && !httpError && !rateLimit, probe: def(probeStop) ? 'stopped_before_delicate' : 'completed',
          ...(def(probeStop) && { stoppedBefore: probeStop }), ...(!ok && { error: results.at(-1)?.error ?? 'STEP_FAILED' }),
          ...(rateLimit && { error: E_RATE, rateLimit }), ...(httpError && { error: 'HTTP_5XX' }),
        };
        const out = {
          ok: ok && !httpError && !rateFailure, results, ...(httpError && { error: 'HTTP_5XX' }),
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
    if (run.h) await q(mouseEv(tab.root, MR, { x: -1, y: -1, button: BTN_BY_BIT[run.h & -run.h], buttons: 0 }));
    opened?.stop();
    if (targets.size) await all([...targets.values()].map(t => releaseGroup(t, objectGroup)));
  }
}
