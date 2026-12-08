import { clampNumber as clamp, debuggerLost, evaluate, evaluateIsolated, frameTree, send, settleDialog, sleep, trackDialogs, trackLoading, trackNetwork, type TabSession } from './cdp-session.js';
import { findElement, frameAt, invalidateTreeCache, lookupRef, normalizeName, popupOptions, readFrameOrigin, readPageTree, type FindQuery } from './page-tree.js';
import { watchDownload } from './user-io.js';
import { startNetworkCapture, type NetworkCapture } from './page-network.js';
import { guardForeignFrames } from './foreign-frames.js';
import { redactUrl } from './urls.js';
import { trackOpenedTabs } from './opened-tabs.js';
import { approvalImage, approveAction, isDelicate, readLevel, requireWrite } from './permissions.js';
import { redactSensitiveText } from './redact-sensitive.js';
import { printPdf, type PdfPayload } from './page-pdf.js';
import { downloadFolder } from '@browsen/core-protocol/extension';

type JsonRecord = Record<string, unknown>;
type Target = chrome.debugger.DebuggerSession;

export const MAX_STEPS = 50;
const MAX_WAIT_MS = 30_000;
const POLL_MS = 250;
const MAX_IDLE_MS = 5000;
// Requests open longer than this are treated as long polling or streams and do not block "idle".
const LONG_REQUEST_MS = 5000;

const KEYS: Record<string, [keyCode: number, text?: string]> = {
  Enter: [13, '\r'], Tab: [9], Escape: [27], Backspace: [8], Delete: [46], Space: [32, ' '],
  ArrowUp: [38], ArrowDown: [40], ArrowLeft: [37], ArrowRight: [39], Home: [36], End: [35],
  PageUp: [33], PageDown: [34], Insert: [45], NumpadEnter: [13, '\r'],
};
const MODIFIERS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, command: 4, shift: 8 };

const ignore = () => undefined;

/** Sleeps, but never past the request deadline, and stops at once on cancellation. */
async function pause(tab: TabSession, ms: number): Promise<void> {
  tab.check();
  await sleep(Math.max(0, Math.min(ms, tab.remaining())), tab.signal);
  tab.check();
}

function str(step: JsonRecord, key: string): string {
  const value = step[key];
  if (typeof value !== 'string' || !value) fail(`MISSING_${key.toUpperCase()}`);
  return value;
}

function stepError(code: string, detail?: JsonRecord): Error {
  const error = new Error(code);
  return detail ? Object.assign(error, { detail }) : error;
}

function fail(code: string): never {
  throw new Error(code);
}

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDialog(dialog: unknown): TabSession['dialogPolicy'] {
  if (dialog === undefined) return undefined;
  if (dialog === 'accept' || dialog === 'dismiss') return { action: dialog };
  if (isRecord(dialog)) {
    const { action, promptText } = dialog;
    if ((action === 'accept' || action === 'dismiss') && (promptText === undefined || typeof promptText === 'string')) {
      return { action, ...(promptText !== undefined ? { promptText } : {}) };
    }
  }
  fail('INVALID_DIALOG');
}

function dialogError(tab: TabSession): Error | undefined {
  const dialog = tab.unexpectedDialog;
  return dialog && stepError('DIALOG_OPEN', { dialogType: dialog.type, dialogMessage: dialog.message });
}

function checkDialog(tab: TabSession): void {
  const error = dialogError(tab);
  if (error) throw error;
}

function checkInput(tab: TabSession): void {
  tab.check();
  checkDialog(tab);
}

function dialogResult(tab: TabSession): JsonRecord {
  return tab.lastDialog ? { dialog: tab.lastDialog } : {};
}

interface Resolved { target: Target; objectId: string; frameKey: string; frameId: string }
interface StepRun { tab: TabSession; objectGroup: string; targets: Map<string, Target>; folder: unknown }

function checkElement({ target, frameId }: Resolved, origin: string): Promise<void> {
  return checkOrigin(target, origin, frameId);
}

async function resolve({ tab, objectGroup, targets }: StepRun, ref: string, origin?: string): Promise<Resolved> {
  const { frameId, frameKey, backendNodeId, loaderId } = lookupRef(tab.tabId, ref);
  const target = tab.target(frameKey);
  targets.set(target.sessionId ?? '', target);
  let objectId: string | undefined;
  try {
    if (loaderId && frameAt(await frameTree(target), frameId)?.loaderId !== loaderId) fail('REF_STALE');
    const { object } = await send<{ object: { objectId?: string } }>(target, 'DOM.resolveNode', { backendNodeId, objectGroup });
    objectId = object.objectId;
  } catch { /* The node can disappear before CDP resolves it. */ }
  if (!objectId) fail('REF_STALE');
  const el = { target, objectId, frameKey, frameId: frameId ?? '' };
  if (origin) await checkElement(el, origin);
  return el;
}

async function callOn<T = unknown>({ target, objectId }: Resolved, fn: string, args: unknown[] = []): Promise<T> {
  const { result, exceptionDetails: error } = await send<{
    result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } };
  }>(
    target, 'Runtime.callFunctionOn',
    { objectId, functionDeclaration: fn, arguments: args.map(value => ({ value })), returnByValue: true, awaitPromise: true },
  );
  if (error) {
    const { exception, text } = error;
    fail((exception?.description ?? text ?? 'CALL_FAILED').split('\n')[0]!.slice(0, 200));
  }
  return result?.value as T;
}

// Scrolls only when needed and without smooth scrolling (sites often set scroll-behavior: smooth,
// which would move the element after it was measured). Then hit-tests inside the element's own
// document, shadow roots included, and describes whatever covers it.
const HIT_TEST = (function (this: HTMLElement, drag?: 'prepare' | 'verify' | 'scroll') {
  const view = this.ownerDocument.defaultView!;
  const top = view === view.top;
  let r = drag ? null : this.getBoundingClientRect();
  if ((drag && drag !== 'verify') || (r && (r.top < 0 || r.left < 0 || r.bottom > view.innerHeight || r.right > view.innerWidth))) {
    const align = drag ? 'nearest' : 'center';
    this.scrollIntoView({ block: align, inline: align, behavior: 'instant' });
    r = null;
  }
  if (drag === 'scroll') return;
  r ||= this.getBoundingClientRect();
  if (!r.width || !r.height) return { top, hidden: true };
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  if (drag && (x < 0 || y < 0 || x >= view.innerWidth || y >= view.innerHeight)) return { top, hidden: true };
  const root = this.getRootNode() as Document | ShadowRoot;
  const scope = typeof root.elementFromPoint === 'function' ? root : this.ownerDocument;
  let hit = scope.elementFromPoint(x, y);
  while (hit?.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function') {
    const next = hit.shadowRoot.elementFromPoint(x, y);
    if (!next || next === hit) break;
    hit = next;
  }
  const inside = (node: Node) => {
    for (let n: Node | null = node; n; n = n.parentNode || (n as ShadowRoot).host) {
      if (n === this) return true;
    }
    return false;
  };
  if (hit && (inside(hit) || (!drag && hit.contains(this)))) return { top, x, y };
  if (!hit) return { top, x, y, covered: '' };
  const label = (hit.getAttribute('aria-label') || (hit as HTMLElement).innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return { top, x, y, covered: hit.tagName.toLowerCase() + (hit.id ? '#' + hit.id : '') + (label ? ' ' + JSON.stringify(label) : '') };
}).toString();

const DOM_CLICK = (function (this: HTMLElement, button: number, buttons: number, detail: number, double: boolean) {
  const r = this.getBoundingClientRect();
  const o = { bubbles: true, cancelable: true, composed: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, button, detail };
  const p = { ...o, pointerType: 'mouse', isPrimary: true };
  const d = (e: Event) => this.dispatchEvent(e);
  d(new PointerEvent('pointerdown', { ...p, buttons }));
  d(new MouseEvent('mousedown', { ...o, buttons }));
  if (!button && typeof this.focus === 'function') this.focus();
  d(new PointerEvent('pointerup', p));
  d(new MouseEvent('mouseup', o));
  if (!button && !double && typeof this.click === 'function') this.click();
  else d(new MouseEvent(button === 2 ? 'contextmenu' : button === 1 ? 'auxclick' : 'click', o));
  if (detail === 2) d(new MouseEvent('dblclick', o));
  return true;
}).toString();

type Quad = number[];

function centre(quad: Quad): { x: number; y: number } {
  return { x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4, y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4 };
}

/** Top-left of the content box of a cross-site iframe, in main-frame coordinates. */
async function frameOffset(tab: TabSession, frameKey: string, depth = 0): Promise<{ x: number; y: number } | null> {
  if (depth > 5) return null;
  // The iframe's targetId is also its frameId. Its owner element lives in the main target or, when nested, in another cross-site frame.
  const owners: [string, Target][] = [['', tab.root], ...[...tab.children.values()]
    .filter(child => child.targetId !== frameKey)
    .map(child => [child.targetId, { tabId: tab.tabId, sessionId: child.sessionId }] as [string, Target])];
  for (const [ownerKey, owner] of owners) {
    try {
      const { backendNodeId } = await send<{ backendNodeId: number }>(owner, 'DOM.getFrameOwner', { frameId: frameKey });
      const { model } = await send<{ model: { content: Quad } }>(owner, 'DOM.getBoxModel', { backendNodeId });
      const offset = { x: model.content[0]!, y: model.content[1]! };
      if (!ownerKey) return offset;
      const parent = await frameOffset(tab, ownerKey, depth + 1);
      return parent && { x: offset.x + parent.x, y: offset.y + parent.y };
    } catch { /* Not the owner of this frame. */ }
  }
  return null;
}

/** Main-frame coordinates; inside a cross-site frame also its own target and coordinates. */
type Point = { x: number; y: number; frame?: { target: Target; x: number; y: number } };
type PointResult = Point | { covered: string } | { hidden: true };
type LocalPoint = { hidden?: true; covered?: string; top?: boolean; x?: number; y?: number } | null | undefined;
const HIDDEN = { hidden: true } as const;

/** Coordinates of the element's centre, ready for real input, or why it cannot be clicked. */
async function pointFor(
  tab: TabSession, el: Resolved, loose: boolean, drag?: 'prepare' | 'verify',
): Promise<PointResult> {
  const { target, objectId, frameKey } = el;
  tab.check();
  const local = await callOn<LocalPoint>(el, HIT_TEST, drag ? [drag] : []);
  if (!local || local.hidden) return HIDDEN;
  const { top, x, y, covered } = local;
  if (!loose && covered !== undefined) return { covered };
  if (drag && top && x !== undefined && y !== undefined) return { x, y };
  let point: { x: number; y: number };
  try {
    const { quads } = await send<{ quads: Quad[] }>(target, 'DOM.getContentQuads', { objectId });
    if (!quads?.length) return HIDDEN;
    // The cross product of the diagonals gives twice the signed area of the quad.
    const quad = quads.find(q => Math.abs((q[4]! - q[0]!) * (q[7]! - q[3]!) - (q[5]! - q[1]!) * (q[6]! - q[2]!)) > 0);
    point = centre(quad ?? quads[0]!);
  } catch {
    return HIDDEN;
  }
  let frame: Point['frame'];
  if (frameKey) {
    frame = { target, ...point };
    if (loose && !drag) return { ...point, frame };
    const offset = await frameOffset(tab, frameKey);
    if (!offset) return { covered: 'cross-site frame' };
    point = { x: point.x + offset.x, y: point.y + offset.y };
  }
  if ((!loose || drag) && !top) {
    // Inside a frame: make sure nothing in the main page (a dialog, a banner) covers the frame at that point.
    const [hit, tree] = await Promise.all([
      send<{ backendNodeId: number; frameId: string }>(tab.root, 'DOM.getNodeForLocation',
        { x: Math.floor(point.x), y: Math.floor(point.y), includeUserAgentShadowDOM: false }).catch(ignore),
      loose ? undefined : send<{ frameTree: { frame: { id: string } } }>(tab.root, 'Page.getFrameTree'),
    ]);
    if (drag && !hit) return HIDDEN;
    if (hit && hit.frameId === tree?.frameTree.frame.id) {
      const { node } = await send<{ node: { nodeName: string } }>(tab.root, 'DOM.describeNode', { backendNodeId: hit.backendNodeId });
      if (!/^I?FRAME$/.test(node.nodeName)) return { covered: node.nodeName.toLowerCase() };
    }
  }
  return frame ? { ...point, frame } : point;
}

// A cross-site frame gets mouse input on its own target, in its own coordinates. In a background tab the
// browser does not update where the frame sits after the page changes size, so input routed from the
// main page can land at the wrong spot inside the frame.
async function mouse(tab: TabSession, point: Point, type: MouseEventType, params?: JsonRecord): Promise<void> {
  const { x, y } = point.frame ?? point;
  tab.check();
  await mouseEvent(point.frame?.target ?? tab.root, type, { ...params, x, y });
}

type MouseEventType = 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'mouseWheel';

function mouseEvent(target: Target, type: MouseEventType, params: JsonRecord) {
  return send(target, 'Input.dispatchMouseEvent', { type, ...params });
}

function pointError(point: { covered: string } | { hidden: true }): Error {
  return 'covered' in point ? stepError('NOT_CLICKABLE', { coveredBy: point.covered }) : new Error('NOT_VISIBLE');
}

function gestureGuard(tab: TabSession, origin: string | undefined, ...elements: Resolved[]) {
  if (!origin) return;
  return () => Promise.all([
    checkOrigin(tab.root, origin),
    ...elements.map(el => checkElement(el, origin)),
  ]);
}

async function click(run: StepRun, ref: string | Resolved, step: JsonRecord, origin?: string, arm?: () => void): Promise<JsonRecord> {
  const { tab } = run;
  const button = step.button === undefined ? 'left' : step.button;
  if (button !== 'left' && button !== 'right' && button !== 'middle') fail('INVALID_BUTTON');
  const { clickCount, double } = step;
  if ((clickCount !== undefined && clickCount !== 1 && clickCount !== 2)
    || (double !== undefined && (typeof double !== 'boolean' || (clickCount !== undefined && double !== (clickCount === 2))))) {
    fail('INVALID_CLICK_COUNT');
  }
  const count = double === true || clickCount === 2 ? 2 : 1;
  const buttons = button === 'left' ? 1 : button === 'right' ? 2 : 4;
  const el = typeof ref === 'string' ? await resolve(run, ref, origin) : ref;
  const guard = gestureGuard(tab, origin, el);
  let point = await pointFor(tab, el, false);
  if (!('x' in point)) {
    // Covered or hover-only controls (chat menus, row actions): hover first, then try a real click again.
    const pt = await pointFor(tab, el, true);
    if ('x' in pt) {
      if (guard) await guard();
      await mouse(tab, pt, 'mouseMoved');
      checkDialog(tab);
      point = await pointFor(tab, el, false);
      if (!('x' in point)) {
        // Give a hover transition time to reveal the control only if it is still hidden.
        await pause(tab, 250);
        point = await pointFor(tab, el, false);
      }
    }
  }
  if ('x' in point) {
    if (guard) await guard();
    await mouse(tab, point, 'mouseMoved');
  } else if (step.force !== true) {
    throw pointError(point);
  }
  for (let i = 1; i <= count; i++) {
    checkInput(tab);
    if (guard) await guard();
    arm?.();
    if ('x' in point) {
      const event = { button, clickCount: i };
      let pressed = false;
      try {
        await mouse(tab, point, 'mousePressed', { ...event, buttons });
        pressed = true;
        await mouse(tab, point, 'mouseReleased', { ...event, buttons: 0 });
        pressed = false;
      } finally {
        if (pressed) {
          await mouseEvent(point.frame?.target ?? tab.root, 'mouseReleased', { ...event, x: -1, y: -1, buttons: 0 }).catch(ignore);
        }
      }
    } else {
      const domButton = button === 'left' ? 0 : button === 'right' ? 2 : 1;
      tab.check();
      await callOn(el, DOM_CLICK, [domButton, buttons, i, count === 2]);
    }
  }
  return { via: 'x' in point ? 'input' : 'dom' };
}

async function drag(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const { tab } = run;
  const [source, dest] = await Promise.all([
    resolve(run, str(step, 'ref'), origin), resolve(run, str(step, 'toRef'), origin),
  ]);
  const loose = step.force === true;
  tab.check();
  await callOn(source, HIT_TEST, ['scroll']);
  const end = await pointFor(tab, dest, false, 'prepare');
  if (!('x' in end)) throw pointError(end);
  // Scrolling the destination into view may move the source. Never scroll again mid-gesture.
  const start = await pointFor(tab, source, loose, 'verify');
  if (!('x' in start)) throw pointError(start);
  const guard = gestureGuard(tab, origin, source, dest);
  if (guard) await guard();
  checkDialog(tab);
  // Keep the entire gesture on one target. Across targets, use main-frame coordinates.
  const sameTarget = start.frame?.target.sessionId === end.frame?.target.sessionId;
  const from = sameTarget && start.frame ? start.frame : { ...start, target: tab.root };
  const to = sameTarget && end.frame ? end.frame : end;
  const { target } = from;
  const event = { button: 'left', clickCount: 1 };
  const move = (x: number, y: number, buttons: number) => mouseEvent(target, 'mouseMoved', { x, y, buttons });
  const release = (x: number, y: number) => mouseEvent(target, 'mouseReleased', { ...event, x, y, buttons: 0 });
  await move(from.x, from.y, 0);
  if (guard) await guard();
  checkInput(tab);
  const requested = typeof step.steps === 'number' && Number.isFinite(step.steps) ? Math.trunc(step.steps) : 6;
  const count = clamp(requested, 2, 20);
  tab.check();
  let pressed = false;
  try {
    await mouseEvent(target, 'mousePressed', { ...event, x: from.x, y: from.y, buttons: 1 });
    pressed = true;
    for (let i = 1; i <= count; i++) {
      checkInput(tab);
      const x = from.x + (to.x - from.x) * i / count;
      const y = from.y + (to.y - from.y) * i / count;
      await move(x, y, 1);
    }
    if (guard) await guard();
    checkInput(tab);
    await release(to.x, to.y);
    pressed = false;
  } finally {
    if (pressed) {
      await send(target, 'Input.cancelDragging').catch(ignore);
      await release(-1, -1).catch(ignore);
    }
  }
  return { via: 'input' };
}

function visiblePoint(point: PointResult): Point {
  if (!('x' in point)) fail('NOT_VISIBLE');
  return point;
}

async function hover(run: StepRun, ref: string): Promise<JsonRecord> {
  const { tab } = run;
  const point = visiblePoint(await pointFor(tab, await resolve(run, ref), true));
  await mouse(tab, point, 'mouseMoved');
  await pause(tab, 300);
  return { via: 'input' };
}

/** Clicks and waits for the download it starts. Listening begins before the click and ignores older downloads. */
async function download(run: StepRun, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const { tab } = run;
  const wanted = clamp(Number(step.timeoutMs) || 60_000, 1000, 100_000);
  const timeoutMs = Math.max(1000, Math.min(wanted, tab.remaining() - 1000));
  const controller = new AbortController();
  const signal = tab.signal ? AbortSignal.any([tab.signal, controller.signal]) : controller.signal;
  const { urlContains, force, saveAs, nameContains } = step;
  const el = await resolve(run, str(step, 'ref'), origin);
  const href = typeof step.origin === 'string' ? step.origin : await callOn<string | undefined>(el,
    'function () { return this.closest("a[href],area[href]")?.href; }');
  const downloadOrigin = href && URL.canParse(href) && new URL(href).origin !== 'null'
    ? new URL(href).origin : await readFrameOrigin(el.target, el.frameId);
  const folder = downloadFolder(run.folder, await readFrameOrigin(tab.root) ?? '');
  const ignored: string[] = [];
  let armed = false;
  tab.check();
  const watching = watchDownload({
    timeoutMs, since: 'new', signal,
    naming: { tabId: tab.tabId, frameId: el.frameId, folder, saveAs, nameContains, armed: () => armed, ignored },
    ...(downloadOrigin && { origin: downloadOrigin }),
    ...(typeof urlContains === 'string' && { urlContains }),
  });
  watching.catch(ignore);
  tab.onUnexpectedDialog = () => controller.abort();
  try {
    const clicked = await click(run, el, { force }, origin, () => { armed = true; });
    checkDialog(tab);
    const file = await watching.catch(error => {
      checkInput(tab);
      const message = error instanceof Error ? error.message : String(error);
      const detail = (error as { detail?: JsonRecord } | null)?.detail;
      throw stepError(message === 'DOWNLOAD_NOT_FOUND' ? 'DOWNLOAD_NOT_STARTED' : message,
        { ...(detail && { download: detail }), ...(ignored.length && { ignored }) });
    });
    return { ...clicked, download: file, ...(ignored.length && { ignored }) };
  } finally {
    delete tab.onUnexpectedDialog;
    controller.abort();
  }
}

type FillElement = HTMLElement & Pick<HTMLInputElement, 'disabled' | 'readOnly' | 'type' | 'select' | 'value'>;

const PREPARE_FILL = (function (this: FillElement) {
  const { ownerDocument: doc, tagName: tag } = this;
  const view = doc.defaultView!;
  const r = this.getBoundingClientRect();
  if (r.top < 0 || r.left < 0 || r.bottom > view.innerHeight || r.right > view.innerWidth) {
    this.scrollIntoView({ block: 'center', behavior: 'instant' });
  }
  if (tag === 'SELECT') return { kind: 'select' };
  if (this.disabled || this.readOnly || this.getAttribute('aria-disabled') === 'true' || this.getAttribute('aria-readonly') === 'true') {
    return { kind: 'locked' };
  }
  let kind = 'other';
  if (tag === 'TEXTAREA') kind = 'input';
  else if (tag === 'INPUT') {
    const type = (this.type || 'text').toLowerCase();
    if (/^(checkbox|radio|file|button|submit|reset|image|range|color|hidden)$/.test(type)) return { kind: 'other' };
    kind = type === 'password' ? 'password' : /^(date|time|datetime-local|month|week)$/.test(type) ? 'value' : 'input';
  } else if (this.isContentEditable) kind = 'editable';
  if (kind === 'other') return { kind };
  if (typeof this.focus === 'function') this.focus();
  const active = (this.getRootNode() as Document | ShadowRoot).activeElement;
  const focused = !!active && (active === this || this.contains(active) || ((active as HTMLElement).isContentEditable && active.contains(this)));
  if (focused) {
    if (kind === 'editable') {
      const range = doc.createRange();
      range.selectNodeContents(this);
      const selection = doc.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    } else if (typeof this.select === 'function') this.select();
  }
  return { kind, focused };
}).toString();

const READ_VALUE = (function (this: FillElement) { return this.isContentEditable ? this.innerText : this.value; }).toString();

const COMMIT_VALUE = (async function (this: FillElement, value: string) {
  if (this.value !== value) {
    const proto = this.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(this, value); else this.value = value;
    this.dispatchEvent(new Event('input', { bubbles: true }));
  }
  this.dispatchEvent(new Event('change', { bubbles: true }));
  await Promise.resolve();
  return this.isContentEditable ? this.innerText : this.value;
}).toString();

const DELETE_SELECTION = (function (this: HTMLElement) { return this.ownerDocument.execCommand('delete'); }).toString();

// Editors turn double spaces into non-breaking spaces and may add a trailing newline.
const spaceText = (text: string) => text.replace(/\s+/g, ' ').trim();
const sameText = (a: unknown, b: string) => typeof a === 'string' && spaceText(a) === spaceText(b);

async function copy(run: StepRun, ref: string, step: JsonRecord, origin?: string): Promise<JsonRecord> {
  const el = await resolve(run, ref, origin);
  const copied = callOn<string>(el, CAPTURE_COPY).catch(ignore);
  await click(run, el, step, origin);
  return { text: await copied || fail('SECRET_NOT_COPIED') };
}

async function fill(run: StepRun, ref: string, value: string, origin?: string, mark?: boolean): Promise<JsonRecord> {
  const { tab } = run;
  const el = await resolve(run, ref, origin);
  const { target } = el;
  tab.check();
  const { kind, focused } = await callOn<{ kind: string; focused?: boolean }>(el, PREPARE_FILL);
  if (origin) await checkElement(el, origin);
  if (kind === 'select') return select(tab, el, value);
  if (kind === 'locked') fail('NOT_EDITABLE');
  if (kind === 'other') fail('NOT_FILLABLE');
  if (kind === 'editable') {
    // Never rewrite an editor's DOM by hand: rich editors (WhatsApp, ProseMirror) keep their own model.
    if (!focused) fail('NOT_FOCUSABLE');
    tab.check();
    if (value) await send(target, 'Input.insertText', { text: value });
    else await callOn(el, DELETE_SELECTION);
    if (!sameText(await callOn(el, READ_VALUE), value)) fail('FILL_MISMATCH');
  } else {
    // Typing only goes to the focused element, so it is skipped when focus went elsewhere.
    if (focused && kind !== 'value' && value) {
      tab.check();
      await send(target, 'Input.insertText', { text: value }).catch(ignore);
    }
    tab.check();
    if (await callOn(el, COMMIT_VALUE, [value]) !== value) fail('FILL_MISMATCH');
  }
  return { filled: true, sensitive: kind === 'password', ...(focused ? {} : { via: 'value' }),
    ...(mark && { origin: await readFrameOrigin(target, el.frameId) ?? '' }) };
}

export const SELECT_OPTION = (function (this: HTMLSelectElement, wanted: string) {
  if (this.tagName !== 'SELECT') return { ok: false, error: 'NOT_A_SELECT' };
  if (this.disabled) return { ok: false, error: 'NOT_EDITABLE' };
  const norm = (s: string) => String(s).replace(/\s+/g, ' ').trim().toLowerCase();
  // A disabled option, or one inside a disabled group, cannot be chosen by a person either.
  const options = [...this.options].filter(o => !o.disabled && !(o.parentElement?.tagName === 'OPTGROUP' && (o.parentElement as HTMLOptGroupElement).disabled));
  const partial = options.filter(o => norm(o.label).includes(norm(wanted)));
  const option = options.find(o => o.value === wanted) || options.find(o => norm(o.label) === norm(wanted)) ||
    (partial.length === 1 ? partial[0] : undefined);
  if (!option && partial.length > 1) return { ok: false, error: 'OPTION_AMBIGUOUS', options: partial.slice(0, 30).map(o => o.label) };
  if (!option) return { ok: false, error: 'OPTION_NOT_FOUND', options: options.slice(0, 30).map(o => o.label) };
  this.value = option.value;
  option.selected = true;
  this.dispatchEvent(new Event('input', { bubbles: true }));
  this.dispatchEvent(new Event('change', { bubbles: true }));
  // The page may undo the choice in its own change handler.
  if (this.value !== option.value) return { ok: false, error: 'SELECT_REVERTED' };
  return { ok: true, selected: option.label };
}).toString();

async function select(tab: TabSession, el: Resolved, value: string): Promise<JsonRecord> {
  tab.check();
  const result = await callOn<JsonRecord>(el, SELECT_OPTION, [value]);
  if (!result.ok) {
    const options = Array.isArray(result.options) ? { options: result.options.slice(0, 30).map(String) } : undefined;
    throw stepError(String(result.error), options);
  }
  return { selected: String(result.selected) };
}

const POPUPS = (function (this: HTMLElement, previous?: Element[]) {
  const doc = this.ownerDocument;
  const root = this.getRootNode() as Document | ShadowRoot;
  const selector = '[role~="listbox"],[role~="menu"],[role~="grid"],[role~="tree"]';
  const visible = (el: Element | null): el is Element => el !== null
    && el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
  if (previous) {
    const ids = [this.getAttribute('aria-controls'), this.getAttribute('aria-owns')].join(' ').trim().split(/\s+/);
    const linked = ids.filter(Boolean).map(id => root.getElementById(id) ?? doc.getElementById(id)).filter(visible);
    if (linked.length) return [...new Set(linked)];
  }
  const popups = [...doc.querySelectorAll(selector), ...(root === doc ? [] : root.querySelectorAll(selector))];
  return popups.filter(el => visible(el) && !previous?.includes(el));
}).toString();

const CHOICE_VALUE = (function (this: HTMLInputElement) {
  if (!this.isConnected) return null;
  return {
    value: this.type === 'password' ? '' : String(this.value ?? this.getAttribute('aria-valuetext') ?? ''),
    text: this.innerText || '',
    active: this.getAttribute('aria-activedescendant'),
    id: this.id,
  };
}).toString();

type ChoiceValue = { value: string; text: string; active: string | null; id: string };
type ChoiceOption = Awaited<ReturnType<typeof popupOptions>>[number];

async function popupList(run: StepRun, el: Resolved, previous?: string): Promise<string> {
  // Keep the baseline as DOM identities in the frame, including portals without IDs.
  const { result } = await send<{ result: { objectId?: string } }>(el.target, 'Runtime.callFunctionOn', {
    objectId: el.objectId, functionDeclaration: POPUPS, objectGroup: run.objectGroup,
    arguments: previous ? [{ objectId: previous }] : [],
  });
  return result.objectId || fail('CHOOSE_FAILED');
}

async function choiceOptions(run: StepRun, control: Resolved, baseline: string): Promise<ChoiceOption[]> {
  const objectId = await popupList(run, control, baseline);
  const { result } = await send<{ result: { name: string; value?: { objectId?: string } }[] }>(
    control.target, 'Runtime.getProperties', { objectId, ownProperties: true },
  );
  const options = new Map<number, ChoiceOption>();
  for (const { name, value } of result) {
    if (!/^\d+$/.test(name) || !value?.objectId) continue;
    for (const option of await popupOptions(control.target, value.objectId)) options.set(option.backendNodeId, option);
  }
  return [...options.values()];
}

async function visibleChoice(run: StepRun, control: Resolved, backendNodeId: number): Promise<Resolved | undefined> {
  const { object } = await send<{ object: { objectId?: string } }>(control.target, 'DOM.resolveNode', {
    backendNodeId, objectGroup: run.objectGroup,
  });
  if (!object.objectId) return;
  const el = { ...control, objectId: object.objectId };
  if (await callOn(el, ELEMENT_CONDITION, ['visible'])) return el;
}

async function choose(run: StepRun, ref: string, option: string, origin?: string): Promise<JsonRecord> {
  const { tab } = run;
  const wanted = normalizeName(option);
  if (!wanted) fail('MISSING_OPTION');
  const control = await resolve(run, ref, origin);
  const before = await callOn<ChoiceValue | null>(control, CHOICE_VALUE);
  if (!before) fail('CHOOSE_FAILED');
  const baseline = await popupList(run, control);
  await click(run, control, {}, origin);
  const deadline = Date.now() + Math.min(3000, tab.remaining());
  let options: ChoiceOption[];
  do {
    checkInput(tab);
    options = await choiceOptions(run, control, baseline);
    if (options.length || Date.now() >= deadline) break;
    await pause(tab, Math.min(POLL_MS, deadline - Date.now()));
  } while (true);

  const partial: string[] = [];
  const names: string[] = [];
  let match: { el: Resolved; name: string } | undefined;
  const ranked = options.map(option => {
    const name = normalizeName(option.name);
    return { ...option, rank: name === wanted ? 0 : name.includes(wanted) ? 1 : 2 };
  }).sort((a, b) => a.rank - b.rank);
  for (const { backendNodeId, name, rank } of ranked) {
    if (rank === 2 && (match || names.length === 20)) break;
    checkInput(tab);
    const el = await visibleChoice(run, control, backendNodeId);
    if (!el) continue;
    if (rank === 0) {
      match = { el, name };
      break;
    }
    if (rank === 1) {
      match ??= { el, name };
      partial.push(name.slice(0, 120));
      if (partial.length === 20) break;
    } else {
      names.push(name.slice(0, 120));
    }
  }
  if (partial.length > 1) throw stepError('OPTION_AMBIGUOUS', { options: partial });
  if (!match) throw stepError('OPTION_NOT_FOUND', { options: names });
  const selected = await callOn<ChoiceValue | null>(match.el, CHOICE_VALUE);
  const opened = await callOn<ChoiceValue | null>(control, CHOICE_VALUE);
  if (!selected || !opened) fail('CHOOSE_FAILED');
  await click(run, match.el, {}, origin);
  const labels = [match.name, selected.value, selected.text].map(normalizeName).filter(Boolean);
  const verifyUntil = Date.now() + Math.min(1000, tab.remaining());
  do {
    checkInput(tab);
    const after = await callOn<ChoiceValue | null>(control, CHOICE_VALUE);
    if (after && (
      (selected.id && after.active === selected.id && opened.active !== after.active) ||
      (['value', 'text'] as const).some(key => {
        const label = normalizeName(after[key]);
        return label !== normalizeName(before[key]) && labels.includes(label);
      })
    )) return { selected: match.name.slice(0, 120) };
    if (!after || Date.now() >= verifyUntil) fail('CHOOSE_FAILED');
    await pause(tab, Math.min(POLL_MS, verifyUntil - Date.now()));
  } while (true);
}

/** Parses "Enter", "Shift+Enter", "Control+a" or a single character into a CDP key event. */
export function parseKey(spec: string) {
  // The last part is the key; "+" itself is a valid key ("+", "Shift++").
  const name = spec.endsWith('+') ? '+' : spec.slice(spec.lastIndexOf('+') + 1);
  const head = spec.slice(0, spec.length - name.length);
  if (head && !head.endsWith('+')) fail('UNSUPPORTED_KEY');
  const parts = head ? head.slice(0, -1).split('+') : [];
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part.toLowerCase()];
    if (bit === undefined) fail('UNSUPPORTED_KEY');
    modifiers |= bit;
  }
  const fnKey = /^F([1-9]|1[0-2])$/.exec(name);
  const named = fnKey ? [111 + Number(fnKey[1])] as const : KEYS[name];
  if (named) {
    const [keyCode, text] = named;
    const key = name === 'Space' ? ' ' : name === 'NumpadEnter' ? 'Enter' : name;
    return { key, code: name, keyCode, text, modifiers };
  }
  if ([...name].length !== 1) fail('UNSUPPORTED_KEY');
  const upper = name.toUpperCase();
  const letter = /^[A-Z]$/.test(upper);
  const digit = /^\d$/.test(name);
  const code = letter ? `Key${upper}` : digit ? `Digit${name}` : '';
  const keyCode = letter || digit ? upper.charCodeAt(0) : 0;
  const key = modifiers & MODIFIERS.shift! && letter ? upper : name;
  return { key, code, keyCode, text: key, modifiers };
}

async function press(run: StepRun, keySpec: string, ref?: string, origin?: string): Promise<JsonRecord> {
  const { key, code, keyCode, text, modifiers } = parseKey(keySpec);
  let target = run.tab.root;
  if (ref) {
    const resolved = await resolve(run, ref, origin);
    target = resolved.target;
    run.tab.check();
    // The key goes wherever the focus is, so it must be on this element (or inside it).
    const focused = await callOn<boolean>(resolved, 'function () { if (typeof this.focus === "function") this.focus(); '
      + 'let a = this.ownerDocument.activeElement; while (a && a !== this && a.shadowRoot && a.shadowRoot.activeElement) a = a.shadowRoot.activeElement; '
      + 'return a === this || this.contains(a) || (!!this.shadowRoot && !!this.shadowRoot.activeElement); }');
    if (!focused) fail('NOT_FOCUSABLE');
    if (origin) await checkElement(resolved, origin);
  }
  // With Control, Alt or Meta the key is a shortcut, not text.
  const typed = text && !(modifiers & 7) ? { text } : {};
  const base = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode, modifiers,
    ...(code === 'NumpadEnter' ? { isKeypad: true } : {}) };
  run.tab.check();
  let pressed = false;
  const release = () => send(target, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  try {
    await send(target, 'Input.dispatchKeyEvent', { type: typed.text ? 'keyDown' : 'rawKeyDown', ...base, ...typed });
    pressed = true;
    run.tab.check();
    await release();
    pressed = false;
  } finally {
    if (pressed) await release().catch(ignore);
  }
  return { pressed: keySpec };
}

const READ_TEXT = (function (this: HTMLElement) { return this.innerText || this.textContent || ''; }).toString();
// For a daemon secret step: the key box's own value (readonly inputs), else the element's text.
const READ_OWN = (function (this: HTMLInputElement) {
  return /^(INPUT|TEXTAREA)$/.test(this.tagName) ? this.value : this.innerText || this.textContent || '';
}).toString();

// Main world, one shot: takes what the page copies, without touching the real clipboard, for up to 3 s.
export const CAPTURE_COPY = (function (this: Element) {
  const w = this.ownerDocument.defaultView as Window, d = w.document, c = w.navigator.clipboard, write = c?.writeText, exec = d.execCommand;
  return new Promise<string>(done => {
    const end = (text = '') => {
      if (c) c.writeText = write;
      d.execCommand = exec;
      clearTimeout(timer);
      done(text);
    };
    const timer = setTimeout(end, 3000);
    if (c) c.writeText = async text => end(String(text));
    d.execCommand = (command, ...rest) => {
      if (String(command).toLowerCase() !== 'copy') return exec.call(d, command, ...rest);
      const a = d.activeElement as HTMLInputElement | null;
      end(a && typeof a.selectionStart == 'number' ? a.value.slice(a.selectionStart, a.selectionEnd!) : String(w.getSelection()));
      return true;
    };
  });
}).toString();
const CHECK_STATE = (function (this: HTMLInputElement) {
  return this.checked === true || this.getAttribute('aria-checked') === 'true';
}).toString();

async function read(run: StepRun, ref: string, maxChars: number, own?: boolean): Promise<JsonRecord> {
  const value = String(await callOn(await resolve(run, ref), own ? READ_OWN : READ_TEXT) ?? '');
  return { text: value.length > maxChars ? `${value.slice(0, maxChars)}...` : value };
}

// Fallback used when network events are not available: completed resource entries per frame.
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

function openRequests(tab: TabSession): number {
  const now = Date.now();
  let open = 0;
  for (const started of tab.inflight.values()) if (now - started < LONG_REQUEST_MS) open++;
  return open;
}

async function waitForIdle(tab: TabSession, step: JsonRecord, deadline: number): Promise<JsonRecord> {
  const requested = typeof step.idleMs === 'number' && Number.isFinite(step.idleMs) ? step.idleMs : 500;
  const idleMs = clamp(requested, 0, MAX_IDLE_MS);
  let previous: string | undefined;
  let since = 0;
  const timedOut = Symbol();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => resolve(timedOut), Math.max(0, deadline - Date.now()));
  });
  try {
    while (Date.now() < deadline) {
      tab.check();
      const sample = await Promise.race([evaluate(tab.root, IDLE_SAMPLE).catch(ignore), timeout]);
      checkInput(tab);
      const now = Date.now();
      if (sample === timedOut || now >= deadline) break;
      if (typeof sample === 'string') {
        // With network events, requests still in flight count as activity too.
        const key = tab.networkTracked ? `${sample}|${openRequests(tab) ? `busy:${now}` : 'quiet'}` : sample;
        if (key !== previous) since = now;
        previous = key;
        if (now - since >= idleMs) return { idle: true };
      } else {
        previous = undefined;
      }
      await sleep(Math.min(100, previous === undefined ? 100 : idleMs - (now - since), deadline - now));
    }
  } finally {
    clearTimeout(timer);
  }
  tab.check();
  fail('WAIT_TIMEOUT');
}

// Visible text of every same-process frame; cross-site frames are read through their own sessions.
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
    const parts = await Promise.all([tab.root, ...[...tab.children.values()]
      .map(child => ({ tabId: tab.tabId, sessionId: child.sessionId }))]
      .map((target, index) => evaluate(target, !index && title ? 'document.title+"\\n"+' + PAGE_TEXT : PAGE_TEXT)
        .catch(error => { if (!index) throw error; return ''; })));
    return parts.join('\n');
  } catch {
    return undefined;
  }
}

type Navigation = { prevSeq: number; loaderId?: string };

const ELEMENT_STATES = ['visible', 'hidden', 'enabled', 'disabled', 'checked', 'unchecked'] as const;
type ElementState = typeof ELEMENT_STATES[number];
const ELEMENT_CONDITION = (function (this: HTMLInputElement, state: ElementState, valueContains?: string) {
  if (!this.isConnected) return state === 'hidden' && valueContains === undefined;
  if (valueContains !== undefined) {
    if (this.type === 'password') return false;
    const value = this.value ?? (this.isContentEditable ? this.innerText
      : this.getAttribute('aria-valuetext') ?? this.getAttribute('aria-valuenow'));
    if (value == null || !String(value).includes(valueContains)) return false;
  }
  switch (state) {
    case 'visible':
    case 'hidden': {
      const visible = this.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        && [...this.getClientRects()].some(rect => rect.width > 0 && rect.height > 0);
      return visible === (state === 'visible');
    }
    case 'enabled':
    case 'disabled':
      return (this.matches(':disabled') || !!this.closest('[aria-disabled="true"]')) === (state === 'disabled');
    case 'checked':
    case 'unchecked': {
      const checked = this.matches('input[type="checkbox"],input[type="radio"]')
        ? this.indeterminate ? 'mixed' : String(this.checked)
        : this.getAttribute('aria-checked');
      return checked === String(state === 'checked');
    }
  }
}).toString();

function elementWait(run: StepRun, step: JsonRecord) {
  const { state, valueContains, ref: rawRef, find } = step;
  if (state === undefined && valueContains === undefined && rawRef === undefined) return;
  if (!ELEMENT_STATES.some(value => value === state)) fail('INVALID_WAIT_STATE');
  if (valueContains !== undefined && typeof valueContains !== 'string') fail('INVALID_WAIT_VALUE');
  const query = rawRef === undefined && find !== undefined ? parseFind(find) : undefined;
  const ref = query ? undefined : str(step, 'ref');
  let lastRef = ref;
  return async (): Promise<JsonRecord | undefined> => {
    let target = ref;
    try {
      if (query) {
        invalidateTreeCache(run.tab);
        target = lastRef = await findElement(run.tab, query, false);
      }
    } catch (error) {
      if (!noMatch(error)) throw error;
      // The AX tree can drop an element as soon as it is hidden. Retain its DOM ref to check its value.
      if (state === 'hidden' && valueContains !== undefined) target = lastRef;
    }
    if (target) {
      try {
        const el = await resolve(run, target);
        if (await callOn(el, ELEMENT_CONDITION, [state, ...(valueContains === undefined ? [] : [valueContains])])) {
          return { matched: true, ref: target };
        }
        return;
      } catch (error) {
        if (!(error instanceof Error && error.message === 'REF_STALE')) throw error;
      }
    }
    if (state === 'hidden' && valueContains === undefined) return { matched: true };
  };
}

async function navStarted(tab: TabSession, nav: Navigation): Promise<boolean> {
  if ((tab.navSeq ?? 0) > nav.prevSeq) return true;
  if (!nav.loaderId) return false;
  if (tab.lastLoaderId === nav.loaderId) return true;
  // When no event has arrived yet, check that readyState will refer to the new document.
  // Some debugger mocks omit the frame's loader ID and only provide readyState.
  const tree = await send<{ frameTree?: { frame?: { loaderId?: string } } }>(tab.root, 'Page.getFrameTree').catch(ignore);
  const loaderId = tree?.frameTree?.frame?.loaderId;
  return !loaderId || loaderId === nav.loaderId;
}

async function waitFor(tab: TabSession, step: JsonRecord, { nav, element }:
  { nav?: Navigation | undefined; element?: ReturnType<typeof elementWait> } = {}): Promise<JsonRecord> {
  const timeout = Math.max(0, Math.min(Number(step.timeoutMs) || 10_000, MAX_WAIT_MS, tab.remaining()));
  const { ms, idle, find, urlContains, text, gone } = step;
  const title = step.__daemon === true;
  if (typeof ms === 'number') {
    const waited = clamp(ms, 0, MAX_WAIT_MS);
    await pause(tab, waited);
    return { waited };
  }
  const deadline = Date.now() + timeout;
  if (idle === true) return waitForIdle(tab, step, deadline);
  const load = step.load === true;
  const query = !load && !element && find !== undefined ? parseFind(find) : undefined;
  const matchUrl = !load && !element && !query && urlContains !== undefined;
  let needle = '';
  const appear = typeof text === 'string';
  if (load) {
    checkDialog(tab);
    await pause(tab, Math.min(150, timeout));
  } else if (matchUrl) {
    needle = str(step, 'urlContains').toLowerCase();
  } else if (!element && !query) {
    const wanted = appear ? text : typeof gone === 'string' ? gone : '';
    if (!wanted) fail('MISSING_WAIT_CONDITION');
    needle = waitText(wanted);
  }
  while (Date.now() < deadline) {
    if (element || query || matchUrl) checkInput(tab);
    if (load) {
      checkDialog(tab);
      const seq = tab.navSeq ?? 0;
      if (!tab.loading && (!nav || await navStarted(tab, nav))) {
        const state = await evaluate(tab.root, 'document.readyState').catch(() => 'loading');
        checkInput(tab);
        if (state === 'complete' && !tab.loading && seq === (tab.navSeq ?? 0)) return { loaded: true };
      }
    } else if (element) {
      const match = await element();
      checkInput(tab);
      if (match) return match;
    } else if (query) {
      invalidateTreeCache(tab);
      try {
        const ref = await findElement(tab, query, false);
        checkInput(tab);
        return { matched: true, ref };
      } catch (error) {
        if (!noMatch(error)) throw error;
      }
    } else if (matchUrl) {
      const raw = await evaluate(tab.root, 'location.href').catch(ignore);
      checkInput(tab);
      if (typeof raw === 'string') {
        const url = redactUrl(raw).split('#', 1)[0]!;
        if (url.toLowerCase().includes(needle) &&
            (!title || !appear || waitText(await pageText(tab, title) ?? '').includes(waitText(text)))) return { matched: true, url };
      }
    } else {
      const text = await pageText(tab, title);
      checkInput(tab);
      // An unreadable page (mid-navigation) proves nothing, in either direction.
      if (text !== undefined && waitText(text).includes(needle) === appear) return { matched: true };
    }
    await pause(tab, load || element || query || matchUrl ? Math.min(POLL_MS, deadline - Date.now()) : 300);
  }
  fail('WAIT_TIMEOUT');
}

function waitText(text: string): string {
  return text.replace(/\s+/g, ' ').toLowerCase();
}

function waitLoad(tab: TabSession, nav?: Navigation): Promise<JsonRecord> {
  return waitFor(tab, { load: true, timeoutMs: 20_000 }, { nav });
}

async function goto(tab: TabSession, url: string): Promise<JsonRecord> {
  if (!/^https?:\/\//i.test(url)) fail('INVALID_URL');
  await trackLoading(tab).catch(ignore);
  const prevSeq = tab.navSeq ?? 0;
  tab.check();
  const { errorText, loaderId } = await send<{ errorText?: string; loaderId?: string }>(tab.root, 'Page.navigate', { url });
  if (errorText) fail(`NAVIGATION_FAILED:${errorText}`);
  await waitLoad(tab, loaderId ? { prevSeq, loaderId } : undefined);
  return { url: redactUrl(url) };
}

async function goHistory(tab: TabSession, offset: -1 | 1, origin?: string): Promise<JsonRecord> {
  const { currentIndex, entries } = await send<{ currentIndex: number; entries: { id: number; url: string }[] }>(
    tab.root, 'Page.getNavigationHistory',
  );
  const entry = entries[currentIndex + offset];
  if (!entry) fail('NO_HISTORY');
  if (origin && originOf(entry.url) !== origin) fail('GOTO_OTHER_ORIGIN');
  await trackLoading(tab);
  const prevSeq = tab.navSeq ?? 0;
  tab.check();
  await send(tab.root, 'Page.navigateToHistoryEntry', { entryId: entry.id });
  await waitLoad(tab, { prevSeq });
  return { url: await navigationUrl(tab, origin, entry.url) };
}

async function reload(tab: TabSession, ignoreCache: boolean, origin?: string): Promise<JsonRecord> {
  if (origin) await checkOrigin(tab.root, origin);
  await trackLoading(tab);
  const prevSeq = tab.navSeq ?? 0;
  tab.check();
  await send(tab.root, 'Page.reload', { ignoreCache });
  await waitLoad(tab, { prevSeq });
  return { reloaded: true, url: await navigationUrl(tab, origin) };
}

async function navigationUrl(tab: TabSession, origin?: string, fallback = ''): Promise<string> {
  tab.check();
  if (origin) await checkOrigin(tab.root, origin);
  const url = await evaluate(tab.root, 'location.href');
  tab.check();
  return redactUrl(typeof url === 'string' ? url : fallback);
}

async function scroll(run: StepRun, step: JsonRecord): Promise<JsonRecord> {
  const { tab } = run;
  const { ref, dx: x, dy: y } = step;
  if (typeof ref === 'string' && x === undefined && y === undefined) {
    const el = await resolve(run, ref);
    tab.check();
    await callOn(el, 'function () { this.scrollIntoView({ block: "center", behavior: "instant" }); return true; }');
    return { scrolled: ref };
  }
  const dy = Number(y) || (x === undefined ? 600 : 0);
  const dx = Number(x) || 0;
  // A wheel event scrolls whatever is under the pointer, so inner panels (chats, mail lists) move too.
  let point: Point;
  if (typeof ref === 'string') point = visiblePoint(await pointFor(tab, await resolve(run, ref), true));
  else {
    const size = await evaluate(tab.root, '[innerWidth, innerHeight]') as [number, number];
    point = { x: size[0] / 2, y: size[1] / 2 };
  }
  await mouse(tab, point, 'mouseWheel', { deltaX: dx, deltaY: dy });
  await pause(tab, 100);
  return { scrolled: dy, ...(dx ? { scrolledX: dx } : {}) };
}

async function checkOrigin(target: Target, origin: string, frameId?: string): Promise<void> {
  if (origin === 'null' || await readFrameOrigin(target, frameId).catch(ignore) !== origin) {
    fail('ORIGIN_CHANGED');
  }
}

async function runStep(run: StepRun, step: JsonRecord, maxChars: number, origin?: string): Promise<JsonRecord> {
  const { tab } = run;
  const ref = () => str(step, 'ref');
  switch (step.do) {
    case 'tree': return { ...await readPageTree(tab, {
      maxChars,
      ...(typeof step.scope === 'string' && step.scope ? { scope: step.scope } : {}),
      ...(typeof step.filter === 'string' && step.filter ? { filter: step.filter } : {}),
      ...(typeof step.interactiveOnly === 'boolean' ? { interactiveOnly: step.interactiveOnly } : {}),
    }) };
    case 'click': return isRecord(step.__daemon) ? copy(run, ref(), step, origin) : click(run, ref(), step, origin);
    case 'drag': return drag(run, step, origin);
    case 'hover': return hover(run, ref());
    case 'download': return download(run, step, origin);
    case 'fill': return fill(run, ref(), typeof step.value === 'string' ? step.value : '', origin, isRecord(step.__daemon));
    case 'select': return select(tab, await resolve(run, ref(), origin), str(step, 'value'));
    case 'choose': return choose(run, ref(), str(step, 'option'), origin);
    case 'check': {
      const el = await resolve(run, ref(), origin);
      const want = step.checked !== false;
      if (await callOn(el, CHECK_STATE) === want) return { checked: want, changed: false };
      const clicked = await click(run, el, { force: step.force }, origin);
      if (await callOn(el, CHECK_STATE) !== want) fail('CHECK_FAILED');
      return { ...clicked, checked: want, changed: true };
    }
    case 'press': return press(run, str(step, 'key'), typeof step.ref === 'string' ? step.ref : undefined, origin);
    case 'read': return read(run, ref(), Math.min(Number(step.maxChars) || 4000, 50_000), isRecord(step.__daemon));
    case 'wait': return waitFor(tab, step, { element: elementWait(run, step) });
    case 'goto': return goto(tab, str(step, 'url'));
    case 'back':
    case 'forward': return goHistory(tab, step.do === 'back' ? -1 : 1, origin);
    case 'reload': return reload(tab, step.ignoreCache === true, origin);
    case 'scroll': return scroll(run, step);
    default: fail('UNSUPPORTED_STEP');
  }
}

const MUTATING = new Set(['click', 'drag', 'fill', 'select', 'choose', 'check', 'press', 'download']);
const NAV_STEPS = new Set(['goto', 'back', 'forward', 'reload']);
const INVALIDATES = new Set([
  ...MUTATING,
  ...NAV_STEPS, 'hover', 'scroll', 'wait', 'tree',
]);
// Steps that act on the page at all: with expectedOrigin they only run on that origin.
const ORIGIN_BOUND = new Set([...MUTATING, 'hover', 'scroll', 'pdf']);
const REF_STEPS = new Set([...MUTATING, 'read', 'scroll', 'hover']);
async function repairFind(tab: TabSession, step: JsonRecord, unique: (find: FindQuery) => void): Promise<JsonRecord> {
  const { name } = parseFind(step.find);
  // A role-only find has no name to repair from.
  if (!name) throw new Error('FIND_NO_MATCH');
  const query = { name, exact: true, unique };
  const ref = await findElement(tab, query).catch(error => {
    if (!noMatch(error)) throw error;
    return findElement(tab, { ...query, exact: false });
  });
  return { ...step, ref };
}

const serverError = async (tab: TabSession) => await evaluateIsolated(tab,
  "Math.floor(performance.getEntriesByType('navigation')[0]?.responseStatus/100)===5").catch(ignore) === true;

const SUBMISSION = (function (this: HTMLInputElement, enter: boolean) {
  if (enter && /^(IFRAME|FRAME)$/.test(this.tagName)) return true;
  const input = this.closest<HTMLInputElement>('button,input');
  // A search box that only builds a results address looks something up; it sends nothing to keep.
  if (input?.form?.method === 'get' && input.form.closest('search,[role=search]')) return false;
  return !!input?.form && !input.disabled && (/^(submit|image)$/.test(input.type) ||
    (enter && input.tagName === 'INPUT' && /^(text|search|url|tel|email|password|date|month|week|time|datetime-local|number)$/.test(input.type)));
}).toString();

type ApprovalNode = { nodeId: string; parentId?: string; role?: { value?: string }; name?: { value?: string } };
async function inspectAction(run: StepRun, step: JsonRecord, origin?: string) {
  const { tab, objectGroup, targets } = run;
  const ref = typeof step.ref === 'string' ? lookupRef(tab.tabId, step.ref) : undefined;
  const el = ref ? await resolve(run, String(step.ref), origin) : undefined;
  const target = el?.target ?? tab.root;
  const url = await readFrameOrigin(target, el?.frameId).catch(ignore) ?? '';
  const key = step.do === 'press' ? parseKey(str(step, 'key')).key : '';
  const enter = key === 'Enter';
  const point = ref && !target.sessionId ? { backendNodeId: ref.backendNodeId } : undefined;
  // Space activates a focused button just like a click.
  if (enter || key === ' ' || /^(click|download|check|choose)$/.test(String(step.do))) {
    targets.set(target.sessionId ?? '', target);
    const objectId = el?.objectId ?? (await send<{ result?: { objectId?: string } }>(target, 'Runtime.evaluate', {
      expression: '(()=>{let a=document.activeElement;while(a?.shadowRoot?.activeElement)a=a.shadowRoot.activeElement;return a})()',
      objectGroup,
    })).result?.objectId;
    if (objectId) {
      const [submits, ax] = await Promise.all([
        callOn<boolean>({ target, objectId, frameKey: '', frameId: '' }, SUBMISSION, [enter]),
        send<{ nodes?: ApprovalNode[] }>(target, 'Accessibility.getPartialAXTree', { objectId }),
      ]);
      let node = ax?.nodes?.[0];
      while (node?.parentId && !/^(button|link)$/.test(node.role?.value ?? '')) {
        node = ax.nodes?.find(candidate => candidate.nodeId === node?.parentId);
      }
      const label = node?.name?.value;
      return { url, point, delicate: isDelicate(node?.role?.value, label, submits === true),
        label: typeof label === 'string' ? redactSensitiveText(label) : undefined };
    }
    if (enter) return { url, point, delicate: true, label: undefined };
  }
  return { url, point, delicate: false, label: undefined };
}

function parseFind(raw: unknown): FindQuery {
  if (!isRecord(raw)) fail('INVALID_FIND');
  const { role, exact, nth } = raw;
  // A role alone finds the first control of that role, such as the page's only search box.
  const name = raw.name === undefined && typeof role === 'string' && role ? '' : raw.name;
  if (typeof name !== 'string' || (!name && !role)
    || (role !== undefined && typeof role !== 'string')
    || (exact !== undefined && typeof exact !== 'boolean')
    || (nth !== undefined && (typeof nth !== 'number' || !Number.isSafeInteger(nth) || nth < 0))) {
    fail('INVALID_FIND');
  }
  return {
    name,
    ...(role !== undefined && { role }),
    ...(exact !== undefined && { exact }),
    ...(nth !== undefined && { nth }),
  };
}

function noMatch(error: unknown): boolean {
  return error instanceof Error && error.message === 'FIND_NO_MATCH';
}

async function findRef(tab: TabSession, raw: unknown): Promise<string> {
  const query = parseFind(raw);
  try {
    return await findElement(tab, query, true);
  } catch (error) {
    if (!noMatch(error)) throw error;
    invalidateTreeCache(tab);
    return findElement(tab, query, false);
  }
}

async function locate(tab: TabSession, step: JsonRecord): Promise<JsonRecord> {
  if (!REF_STEPS.has(String(step.do))) return step;
  const { ref, find, toRef, toFind } = step;
  const needDest = step.do === 'drag' && !(typeof toRef === 'string' && toRef);
  if (needDest && toFind === undefined) fail('MISSING_TARGET');
  const located = find !== undefined && typeof ref !== 'string'
    ? { ...step, ref: await findRef(tab, find) } : step;
  return needDest ? { ...located, toRef: await findRef(tab, toFind) } : located;
}

function originOf(value: string): string {
  try { return new URL(value).origin; } catch { fail('INVALID_ORIGIN'); }
}

/**
 * Runs several steps in one call under a single debugger attachment. Stops at the first
 * failure by default and, unless snapshot is false, returns the final page tree.
 */
export async function runSteps(tab: TabSession, args: JsonRecord, sendPdf?: (step: number, pdf: PdfPayload) => boolean): Promise<JsonRecord> {
  const objectGroup = crypto.randomUUID();
  const targets = new Map<string, Target>();
  const opened = args.readOnly === true ? undefined : trackOpenedTabs(tab.tabId);
  try {
    const folder = isRecord(args.__daemon) ? args.__daemon.folder : undefined;
    const result = await runBatch({ tab, objectGroup, targets, folder }, args, sendPdf);
    const newTabs = await opened?.finish();
    if (newTabs?.length) result.newTabs = newTabs;
    return result;
  } finally {
    opened?.stop();
    if (targets.size) await Promise.all([...targets.values()].map(target =>
      send(target, 'Runtime.releaseObjectGroup', { objectGroup }).catch(ignore)));
  }
}

const MAX_VIDEO_CHARS = 12_000_000;

/** Records the tab's frames for the bridge to turn into a video file; frames never reach the agent. */
async function startVideo(tab: TabSession): Promise<() => Promise<JsonRecord>> {
  const frames: [string, number][] = [];
  let size = 0;
  let cut = false;
  const onFrame = (source: Target, method: string, params?: object) => {
    if (source.tabId !== tab.tabId || source.sessionId || method !== 'Page.screencastFrame') return;
    const { data, sessionId, metadata } = params as { data: string; sessionId: number; metadata?: { timestamp?: number } };
    void send(tab.root, 'Page.screencastFrameAck', { sessionId }).catch(ignore);
    if (size + data.length > MAX_VIDEO_CHARS) cut = true;
    else {
      size += data.length;
      frames.push([data, metadata?.timestamp ?? Date.now() / 1000]);
    }
  };
  chrome.debugger.onEvent.addListener(onFrame);
  await send(tab.root, 'Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: 1280, maxHeight: 800 });
  return async () => {
    await send(tab.root, 'Page.stopScreencast').catch(ignore);
    chrome.debugger.onEvent.removeListener(onFrame);
    return { frames, end: Date.now() / 1000, ...(cut && { cut }) };
  };
}

function parseCapture(value: unknown): NetworkCapture | undefined {
  if (value === undefined || value === false) return undefined;
  if (value === true) return {};
  if (typeof value === 'string' && value) return { urlContains: value };
  if (!isRecord(value)) fail('INVALID_CAPTURE');
  const { urlContains, maxChars } = value;
  if (urlContains !== undefined && (typeof urlContains !== 'string' || !urlContains)) fail('INVALID_CAPTURE');
  if (maxChars !== undefined && typeof maxChars !== 'number') fail('INVALID_CAPTURE');
  return { ...(urlContains !== undefined && { urlContains }), ...(maxChars !== undefined && { maxChars }) };
}

async function runBatch(run: StepRun, args: JsonRecord, sendPdf?: (step: number, pdf: PdfPayload) => boolean): Promise<JsonRecord> {
  const { tab } = run;
  const steps = Array.isArray(args.steps) ? args.steps as unknown[] : [];
  if (!steps.length || steps.length > MAX_STEPS) fail('INVALID_STEPS');
  const maxChars = clamp(Number(args.maxChars) || 15_000, 500, 100_000);
  const { expectedOrigin } = args;
  if (expectedOrigin !== undefined && typeof expectedOrigin !== 'string') fail('INVALID_ORIGIN');
  const origin = expectedOrigin === undefined ? undefined : originOf(expectedOrigin);
  const results: JsonRecord[] = [];
  const stepResults: JsonRecord[] = [];
  const records = steps.map(raw => isRecord(raw) ? raw : {});
  const readOnly = args.readOnly === true;
  const recipe = isRecord(args.__daemon) && args.__daemon.recipe === true;
  if (readOnly && records.some(step => step.do !== 'wait' || step.dialog !== undefined)) fail('ACTION_NOT_ALLOWED');
  const includeSteps = typeof args.continueOnError === 'boolean' ||
    records.some(step => typeof step.id === 'string' || step.find !== undefined || step.toFind !== undefined ||
      step.urlContains !== undefined || step.idle === true);
  await Promise.all([
    records.some(step => step.idle === true) && trackNetwork(tab).catch(ignore),
    (recipe || records.some(step => step.load === true || NAV_STEPS.has(String(step.do)))) && trackLoading(tab).catch(ignore),
    !readOnly && records.some(step => MUTATING.has(String(step.do)) || NAV_STEPS.has(String(step.do)) || step.dialog !== undefined ||
      (step.do === 'wait' && (step.ref !== undefined || step.find !== undefined || step.urlContains !== undefined)))
      && trackDialogs(tab).catch(ignore),
  ]);
  const capture = parseCapture(args.capture);
  if (capture && readOnly) fail('ACTION_NOT_ALLOWED');
  const recorder = capture ? await startNetworkCapture(tab, capture) : undefined;
  if (args.record !== undefined && typeof args.record !== 'boolean') fail('INVALID_RECORD');
  if (args.record && readOnly) fail('ACTION_NOT_ALLOWED');
  const video = args.record ? await startVideo(tab) : undefined;
  let httpError = recipe && await serverError(tab);
  let ok = !httpError;
  let stopped = false;
  let evidenceBytes = 0;
  // Evidence is only for the log: it may never hold up the result of an action that has happened.
  const image = async () => {
    if (evidenceBytes >= 480_000) return;
    const captured = await Promise.race([approvalImage(tab), sleep(5000).then(() => undefined)]);
    evidenceBytes += captured?.data.length ?? 0;
    return captured;
  };
  let previousAction: JsonRecord | undefined;
  let seq = tab.navSeq;
  const markNavigation = () => {
    if (previousAction && seq !== tab.navSeq) previousAction.navigated = true;
    seq = tab.navSeq;
  };
  for (const [index, step] of records.entries()) {
    if (httpError) break;
    const { do: action, id } = step;
    const name = typeof action === 'string' ? action : '';
    const entry = { index, ...(typeof id === 'string' && { id }), do: action };
    const base = { step: index, do: action };
    let repairedFind: FindQuery | undefined;
    let performed = false;
    let approval: JsonRecord = {};
    let before: Awaited<ReturnType<typeof image>> = undefined;
    let pdf: PdfPayload | undefined;
    let navAtAction = tab.navSeq;
    const bound = ORIGIN_BOUND.has(name) ? origin : undefined;
    delete tab.lastDialog;
    delete tab.unexpectedDialog;
    try {
      tab.check();
      const policy = parseDialog(step.dialog);
      // A daemon secret step is delicate and is approved with its marker as the label.
      const mark = isRecord(step.__daemon) ? step.__daemon : {};
      const secret = typeof mark.secret === 'string' ? mark.secret : '';
      const changes = MUTATING.has(name) || NAV_STEPS.has(name) || policy !== undefined || !!secret;
      const level = changes || name === 'hover' || name === 'scroll' ? await readLevel() : undefined;
      if (level) requireWrite(level);
      if (bound) await checkOrigin(tab.root, bound);
      // expectedOrigin means "stay on this site": leaving it needs a run without it.
      if (origin && action === 'goto' && originOf(str(step, 'url')) !== origin) fail('GOTO_OTHER_ORIGIN');
      markNavigation();
      if (NAV_STEPS.has(name)) previousAction = undefined;
      // A repaired recipe control is a new target, so it is approved again.
      const execute = async (located: JsonRecord) => {
        // Even a cached lookup can await browser state while the tab navigates.
        if (located !== step && bound) await checkOrigin(tab.root, bound);
        approval = {};
        if (level && changes && (level === 'ask_all' || secret || /^(click|download|check|choose|press)$/.test(name))) {
          const inspect = async () => {
            const info = await inspectAction(run, located, origin);
            return secret ? { ...info, delicate: true, label: secret + (mark.host ? info.url.replace(/^.*\/\//, '') : '') } : info;
          };
          const info = await inspect();
          const nav = tab.navSeq;
          const approvedBy = await approveAction(level, name, info, tab, isRecord(args.__daemon) && args.__daemon.approval === 'schedule');
          if (approvedBy === 'user') {
            const current = await inspect();
            if (tab.navSeq !== nav || current.url !== info.url || current.delicate !== info.delicate || current.label !== info.label) fail('APPROVAL_TARGET_CHANGED');
          }
          if (info.delicate) {
            approval = { delicate: true, approvedBy };
            // No evidence image: it could show the key.
            if (!secret) before ??= await image();
          }
        }
        tab.check();
        if (policy) tab.dialogPolicy = policy;
        else delete tab.dialogPolicy;
        navAtAction = tab.navSeq;
        if (action === 'pdf') {
          pdf = await printPdf(tab, step.name, run.folder);
          return {};
        }
        return runStep(run, located, maxChars, origin);
      };
      const result = await locate(tab, step).then(execute).catch(async (error: unknown) => {
        if (!recipe || !step.find || !REF_STEPS.has(name) ||
            !(error instanceof Error && /^(?:FIND_(?:NO_MATCH|NOT_FOUND)|ELEMENT_NOT_FOUND|REF_)/.test(error.message))) throw error;
        const repair = await repairFind(tab, step, find => { repairedFind = find; }).catch(() => { throw error; });
        return execute(repair);
      });
      performed = true;
      await settleDialog(tab);
      checkDialog(tab);
      if (pdf && !sendPdf?.(index, pdf)) fail('PDF_SAVE_FAILED');
      const dialog = dialogResult(tab);
      if (approval.delicate) {
        // A submission usually loads a new page a moment later; a capture during that load never gets a frame.
        for (let i = 0; i < 10 && tab.navSeq === navAtAction; i++) await pause(tab, 100);
        if (tab.navSeq !== navAtAction) await waitFor(tab, { load: true, timeoutMs: 5000 }).catch(ignore);
      }
      const after = approval.delicate && !secret ? await image() : undefined;
      results.push(action === 'tree' ? { ...base, ok: true, ...dialog, tree: result } : { ...base, ok: true, ...result, ...dialog,
        ...approval, ...(repairedFind && { repairedFind }), ...((before || after) && { evidence: { before, after } }) });
      stepResults.push({ ...entry, ok: true, ...(action === 'read' && { value: result.text }), ...dialog, ...approval });
    } catch (error) {
      // Chrome dropped the debugger (another extension's frame appeared): the step may have
      // half happened, nothing else can run, and the agent must look at the page again.
      const lost = debuggerLost(error);
      if (lost) void guardForeignFrames(tab.tabId).catch(() => undefined);
      const code = lost ? 'TAB_DISCONNECTED' : error instanceof Error ? error.message : 'STEP_FAILED';
      // Cancellation and the deadline always stop the run: the caller has stopped waiting.
      stopped = lost || code === 'CANCELLED' || code === 'RUN_DEADLINE';
      if (!stopped) await settleDialog(tab);
      const unexpected = stopped ? undefined : dialogError(tab);
      const detail = ((unexpected ?? error) as { detail?: JsonRecord } | null)?.detail;
      const message = unexpected?.message ?? code;
      const dialog = dialogResult(tab);
      results.push({ ...base, ok: false, error: message, ...detail, ...dialog });
      stepResults.push({ ...entry, ok: false, error: message, ...(unexpected ? detail : {}), ...dialog });
      ok = false;
      if (stopped || args.continueOnError !== true) break;
    } finally {
      if (recipe && performed && /^(?:click|press|choose|check|select|download)$/.test(name)) previousAction = results.at(-1);
      markNavigation();
      if (INVALIDATES.has(name)) invalidateTreeCache(tab);
      delete tab.dialogPolicy;
    }
  }
  const network = await recorder?.stop();
  const recording = await video?.();
  const lastIsTree = records.at(-1)?.do === 'tree';
  const diffTree = args.snapshot === 'diff' ? true : args.snapshot === 'full' ? false : ok;
  const tree = stopped || args.snapshot === false || args.snapshot === 'none' || (ok && lastIsTree) ? undefined
    : await readPageTree(tab, { maxChars, diff: diffTree }).catch(ignore);
  httpError ||= recipe && !stopped && await serverError(tab);
  markNavigation();
  const result = { ok: ok && !httpError, results, ...(httpError && { error: 'HTTP_5XX' }), ...(recording && { recording }), ...(network && { network: network.calls,
    ...(network.dropped && { networkDropped: network.dropped }), ...(network.unfinished && { networkUnfinished: network.unfinished }) }), ...(tree ? { tree } : {}) };
  // The tab.run adapter spreads this object. Legacy requests keep their exact wire shape.
  return Object.defineProperty(result, 'steps', { value: stepResults, enumerable: includeSteps });
}
