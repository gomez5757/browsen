import { cDbg, fail, mp, nop as ignore, offDebugger, onDebugger, res, send, sendQ, stopTimer, timer, type Target } from './cdp-session.js';

export interface ScreencastFrame { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number; timestamp?: number } }
export interface ScreencastConsumer { id: 'painter' | 'viewer' | 'recorder'; maxWidth: number; maxHeight: number; quality: number; autoAck: boolean; onFrame?: (frame: ScreencastFrame) => void }
interface Cast {
  r: Target; cs: Map<string, ScreencastConsumer>; ls: ScreencastConsumer[];
  fn?: ((frame: ScreencastFrame) => void) | undefined; aa: boolean;
  ap?: [number, number, number] | undefined; pa?: number | undefined;
  af?: ReturnType<typeof setTimeout> | undefined; op: Promise<void>;
}

const ACK = 'Page.screencastFrameAck', START = 'Page.startScreencast', STOP = 'Page.stopScreencast';
const active = mp<number, Cast>();
let listening = false, lastTabId = -1, lastEntry: Cast | undefined;

function sync(e: Cast): void {
  const ls: ScreencastConsumer[] = [];
  let aa = false;
  for (const c of e.cs.values()) { ls.push(c); if (c.autoAck) aa = true; }
  e.ls = ls; e.aa = aa; e.fn = ls.length === 1 ? ls[0]!.onFrame : undefined;
}

const clearFailsafe = (e: Cast) => { stopTimer(e.af); e.af = undefined; };
const flushAck = (e: Cast) => {
  if (e.pa === undefined) return;
  const sessionId = e.pa;
  e.pa = undefined; clearFailsafe(e);
  void sendQ(e.r, ACK, { sessionId });
};

function handleEvent(source: Target, method: string, params?: object): void {
  if (method !== 'Page.screencastFrame' || source.sessionId || source.tabId === undefined) return;
  const tabId = source.tabId, e = tabId === lastTabId ? lastEntry : active.get(tabId);
  if (!e || !e.ls.length) return;
  lastTabId = tabId; lastEntry = e;
  const frame = params as ScreencastFrame;
  if (e.aa) {
    if (e.pa !== undefined) { e.pa = undefined; clearFailsafe(e); }
    void cDbg().sendCommand(e.r, ACK, { sessionId: frame.sessionId }).catch(ignore);
  } else {
    if (e.pa !== undefined && e.pa !== frame.sessionId) void cDbg().sendCommand(e.r, ACK, { sessionId: e.pa }).catch(ignore);
    e.pa = frame.sessionId; clearFailsafe(e);
    e.af = timer(() => { e.af = undefined; if (active.get(tabId) === e) flushAck(e); }, 280);
  }
  if (e.fn) { try { e.fn(frame); } catch {} return; }
  for (let i = 0; i < e.ls.length; i++) { const fn = e.ls[i]!.onFrame; if (fn) try { fn(frame); } catch {} }
}

function removeEntry(tabId: number, e: Cast): void {
  clearFailsafe(e);
  if (lastTabId === tabId) { lastTabId = -1; lastEntry = undefined; }
  active.delete(tabId);
  if (listening && !active.size) { listening = false; offDebugger(handleEvent); }
}

async function applyParams(e: Cast, force = false): Promise<void> {
  if (!e.cs.size) {
    clearFailsafe(e);
    if (e.ap) { e.ap = undefined; e.pa = undefined; await sendQ(e.r, STOP); }
    return;
  }
  let maxWidth = 32, maxHeight = 32, quality = 10;
  for (const c of e.cs.values()) {
    if (c.maxWidth > maxWidth) maxWidth = c.maxWidth;
    if (c.maxHeight > maxHeight) maxHeight = c.maxHeight;
    if (c.quality > quality) quality = c.quality;
  }
  const cur = e.ap;
  if (!force && cur && cur[0] === maxWidth && cur[1] === maxHeight && cur[2] === quality) { if (e.aa) flushAck(e); return; }
  if (cur || force) { clearFailsafe(e); await sendQ(e.r, STOP); e.pa = undefined; }
  const p = { format: 'jpeg', quality, maxWidth, maxHeight };
  await send(e.r, START, p).catch(async err => {
    if (!/already active/i.test(String(err))) throw err;
    await sendQ(e.r, STOP);
    await send(e.r, START, p);
  });
  e.ap = [maxWidth, maxHeight, quality];
}

const enqueue = (e: Cast, work: () => Promise<void>) => { const run = e.op.catch(ignore).then(work); e.op = run.catch(ignore); return run; };

export async function acquireScreencast(root: Target, consumer: ScreencastConsumer): Promise<() => Promise<void>> {
  const tabId = root.tabId ?? fail('MISSING_TAB_ID');
  if (!listening) { listening = true; onDebugger(handleEvent); }
  let e = active.get(tabId);
  if (!e) active.set(tabId, e = { r: root, cs: mp(), ls: [], aa: false, op: res() });
  e.cs.set(consumer.id, consumer); sync(e);
  try { await enqueue(e, () => applyParams(e!)); } catch (err) {
    e.cs.delete(consumer.id); sync(e);
    if (!e.cs.size) removeEntry(tabId, e);
    throw err;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    const cur = active.get(tabId);
    if (!cur) return;
    if (cur.cs.get(consumer.id) === consumer) { cur.cs.delete(consumer.id); sync(cur); }
    await enqueue(cur, () => applyParams(cur)).catch(ignore);
    if (!cur.cs.size && active.get(tabId) === cur) removeEntry(tabId, cur);
  };
}

export function setScreencastAutoAck(tabId: number, id: ScreencastConsumer['id'], autoAck: boolean): void {
  const e = active.get(tabId), c = e?.cs.get(id);
  if (e && c && c.autoAck !== autoAck) { c.autoAck = autoAck; sync(e); if (autoAck) flushAck(e); }
}

export const ackScreencast = (tabId: number) => { const e = active.get(tabId); if (e) flushAck(e); };
export const hasViewerScreencast = (tabId: number) => active.get(tabId)?.cs.has('viewer') ?? false;
export const clearTabScreencast = (tabId: number) => { const e = active.get(tabId); if (e) removeEntry(tabId, e); };
export const reassertScreencast = async (tabId: number) => { const e = active.get(tabId); if (e?.cs.size) await enqueue(e, () => applyParams(e, true)).catch(ignore); };
