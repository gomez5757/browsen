import { callPage, fail, frameTree, isolatedWorld, mp, nop as ignore, offDebugger, onDebugger, PG_STOP_CAST, res, send, sendQ, stopTimer, timer, type Target } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { opaqueVisual } from './redact-sensitive.js';

export interface ScreencastFrame { data: string; sessionId: number; metadata?: { deviceWidth?: number; deviceHeight?: number; timestamp?: number } }
export interface ScreencastConsumer { id: 'painter' | 'viewer' | 'recorder'; maxWidth: number; maxHeight: number; quality: number; autoAck: boolean; onFrame?: (frame: ScreencastFrame) => void }
interface Cast {
  r: Target; cs: Map<string, ScreencastConsumer>; list: ScreencastConsumer[]; aa: boolean;
  ap?: [number, number, number] | undefined; pa?: number | undefined;
  af?: ReturnType<typeof setTimeout> | undefined; op: Promise<void>;
}

const ACK = 'Page.screencastFrameAck', START = 'Page.startScreencast', STOP = PG_STOP_CAST;
const active = mp<number, Cast>();
let listening = false, lastTabId = -1, lastEntry: Cast | undefined;

function sync(e: Cast): void {
  const list = [...e.cs.values()];
  e.list = list;
  e.aa = list.some(c => c.autoAck);
}

async function recordable(root: Target, stop = false) {
  const executionContextId = await isolatedWorld(root, (await frameTree(root)).frame.id);
  return (await callPage<boolean>(root, { executionContextId }, await pageScript('checkRecording'),
    [{ value: opaqueVisual.source }, { value: stop }])).result?.value === true;
}

function bounded(e: Cast, consumer: ScreencastConsumer): ScreencastConsumer {
  const fn: ((frame: ScreencastFrame) => unknown) | undefined = consumer.onFrame;
  if (!fn) return consumer;
  let busy = false, pending: ScreencastFrame | undefined;
  let c!: ScreencastConsumer;
  const live = () => e.cs.get(c.id) === c;
  const drain = () => {
    busy = false;
    const last = pending;
    pending = undefined;
    if (last && live()) run(last);
  };
  const run = (frame: ScreencastFrame) => {
    if (busy) { pending = frame; return; }
    if (consumer.id === 'recorder') {
      busy = true;
      void recordable(e.r).then(ok => ok && live() ? fn(frame) : undefined).catch(() => flushAck(e)).finally(drain);
      return;
    }
    try {
      const r = fn(frame);
      if (r instanceof Promise) { busy = true; void r.catch(() => flushAck(e)).finally(drain); }
    } catch { flushAck(e); }
  };
  return c = { ...consumer, onFrame: run };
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
  if (!e) return;
  lastTabId = tabId; lastEntry = e;
  const frame = params as ScreencastFrame, list = e.list;
  if (e.pa !== undefined) flushAck(e);
  if (e.aa || !list.length) {
    void sendQ(e.r, ACK, { sessionId: frame.sessionId });
  } else {
    e.pa = frame.sessionId; clearFailsafe(e);
    e.af = timer(() => { e.af = undefined; if (active.get(tabId) === e) flushAck(e); }, 280);
  }
  if (list.length === 1) list[0]!.onFrame?.(frame);
  else for (let i = 0; i < list.length; i++) list[i]!.onFrame?.(frame);
}

function removeEntry(tabId: number, e: Cast): void {
  flushAck(e);
  e.cs.clear();
  e.list = [];
  if (lastTabId === tabId) { lastTabId = -1; lastEntry = undefined; }
  active.delete(tabId);
  if (listening && !active.size) { listening = false; offDebugger(handleEvent); }
}

async function applyParams(e: Cast, force = false): Promise<void> {
  if (!e.list.length) {
    flushAck(e);
    if (e.ap) { e.ap = undefined; e.pa = undefined; await sendQ(e.r, STOP); }
    return;
  }
  let maxWidth = 32, maxHeight = 32, quality = 10;
  for (const c of e.list) {
    if (c.maxWidth > maxWidth) maxWidth = c.maxWidth;
    if (c.maxHeight > maxHeight) maxHeight = c.maxHeight;
    if (c.quality > quality) quality = c.quality;
  }
  const cur = e.ap;
  if (!force && cur && cur[0] === maxWidth && cur[1] === maxHeight && cur[2] === quality) { if (e.aa) flushAck(e); return; }
  if (cur || force) { flushAck(e); await sendQ(e.r, STOP); flushAck(e); }
  const p = { format: 'jpeg', quality, maxWidth, maxHeight };
  await send(e.r, START, p).catch(async err => {
    if (!/already active/i.test(err as string)) throw err;
    await sendQ(e.r, STOP);
    await send(e.r, START, p);
  });
  e.ap = [maxWidth, maxHeight, quality];
}

const enqueue = (e: Cast, work: () => Promise<void>) => { const run = e.op.catch(ignore).then(work); e.op = run.catch(ignore); return run; };

export async function acquireScreencast(root: Target, consumer: ScreencastConsumer): Promise<() => Promise<void>> {
  const tabId = root.tabId ?? fail('MISSING_TAB_ID');
  const recording = consumer.id === 'recorder';
  if (recording) await recordable(root).catch(ignore);
  if (!listening) { listening = true; onDebugger(handleEvent); }
  let e = active.get(tabId);
  if (!e) active.set(tabId, e = { r: root, cs: mp(), list: [], aa: false, op: res() });
  consumer = bounded(e, consumer);
  e.cs.set(consumer.id, consumer); sync(e);
  try { await enqueue(e, () => applyParams(e!)); } catch (err) {
    if (e.cs.get(consumer.id) === consumer) { e.cs.delete(consumer.id); sync(e); }
    if (!e.cs.size) removeEntry(tabId, e);
    if (recording) await recordable(root, true).catch(ignore);
    throw err;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    const cur = active.get(tabId);
    if (!cur || cur.cs.get(consumer.id) !== consumer) return;
    cur.cs.delete(consumer.id); sync(cur);
    await enqueue(cur, () => applyParams(cur)).catch(ignore);
    if (!cur.cs.size && active.get(tabId) === cur) removeEntry(tabId, cur);
    if (recording) await recordable(root, true).catch(ignore);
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
