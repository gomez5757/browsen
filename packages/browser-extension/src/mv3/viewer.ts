import { isWeb } from './protocol.js';
import type { ViewerAccess, ViewerDialog, ViewerInputEvent, ViewerTab } from '@browsen/core-protocol/extension';
import {
  all, assign, b64Decode, clampNumber, clearViewerHold, cTabs, E_HAND, EM_CLR_DEV, EM_SET_DEV, encUri, floor, getTab, holdForViewer, INP_KEY, INP_MOUSE, INP_TXT, isArr, isNum, isStr, jParse, layoutMetrics, max, min, mp, nop as ignore, now, offDebugger, onDebugger, PG_DLG, PG_LIFE, PG_NAV, PG_SHOT, quiet as q, releaseViewer, round, RT_EVAL, send, sendQ, setFocus, setHandedOver, sleep, stopTimer, tabUrl, timer, toggleListeners, type Target,
} from './cdp-session.js';
import { ackScreencast, acquireScreencast, clearTabScreencast, setScreencastAutoAck } from './screencast-mux.js';
import { isOwnedAgentTab, listSpaces } from './spaces.js';

export interface ViewerDeps {
  post(payload: Record<string, unknown>): boolean;
  isBlocked(url: string): boolean;
  isTabBusy(tabId: number): boolean;
  cancelTab(tabId: number, reason: string): void;
  getPermissionLevel(): Promise<string>;
}

type FrameData = { data: string; metadata?: { deviceWidth?: number; deviceHeight?: number; timestamp?: number } };
interface Watch {
  id: number; mw: number; mh: number; rw: number; rh: number; vw: number; vh: number;
  d: number; z: number; az: boolean; fv: boolean; vo: boolean; ag: boolean; ok: boolean;
  q: number; f: number; sq: number; at: number; tf?: FrameData | undefined; tt?: ReturnType<typeof setTimeout> | undefined;
  rel?: () => Promise<void>; dg: ViewerDialog | null; cb?: boolean; cf?: boolean;
}

const ACCESS_KEY = 'viewerAccess', ACCESS_VALS = ['off', 'agent', 'all'] as const, HDR = 28, E_OFF = 'ACCESS_OFF', E_NV = 'NOT_VIEWABLE', E_ATT = 'ATTACH_FAILED', V_KEY = 'viewer';
let deps: ViewerDeps | undefined, access: ViewerAccess = 'agent', subscribed = false, dialogListening = false;
let tabsTimer: ReturnType<typeof setTimeout> | undefined, watch: Watch | undefined;
let controlTab: number | undefined, controlTimer: ReturnType<typeof setTimeout> | undefined;
let metaSeq = 0, fitSeq = 0, draining = false, directWs: WebSocket | undefined, directWsKey = '';
let generation = 0, watchSeq = 0;
let watchTask = Promise.resolve();
const pendingInput: { t: number; e: ViewerInputEvent[] }[] = [];
const isWsOpen = () => !!directWs && directWs.readyState === 1, curW = (id: number) => watch?.id === id ? watch : undefined;
const emit = (p: Record<string, unknown>) => { deps?.post(p); };
const emitErr = (code: string, tabId?: number) => emit({ kind: 'error', code, ...(tabId !== undefined && { tabId }) });
const emitCtrl = (tabId: number, owner: 'none' | 'viewer') => emit({ kind: 'control', tabId, owner });
const normUrl = (u: string) => { const s = u.trim(); return isWeb(s) ? s : 'https://' + s; };
const autoAck = (on: boolean) => watch && setScreencastAutoAck(watch.id, V_KEY, on);
const resetWs = () => { directWs = undefined; directWsKey = ''; };

function closeDirectWs(): void {
  const ws = directWs;
  resetWs();
  try { ws?.close(); } catch { /* ignore */ }
  autoAck(true);
}

function ensureDirectWs(port?: number, token?: string): void {
  if (!port || !token || typeof WebSocket !== 'function') return;
  const key = `${port}:${token}`;
  if (directWsKey === key && directWs && directWs.readyState < 2) return;
  closeDirectWs();
  directWsKey = key;
  try {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ext?token=${encUri(token)}`);
    ws.binaryType = 'arraybuffer';
    directWs = ws;
    ws.onopen = () => { if (directWs === ws && watch) { autoAck(false); ackScreencast(watch.id); } };
    ws.onmessage = ev => {
      if (directWs !== ws || !isStr(ev.data)) return;
      let m: Record<string, unknown>;
      try { m = jParse(ev.data) as Record<string, unknown>; } catch { return; }
      if (m.op === 'ack' || m.op === 'input' || m.op === 'watch') void q(handleHostViewer(m));
    };
    ws.onerror = ws.onclose = () => { if (directWs === ws) void stopViewer(); };
  } catch { resetWs(); }
}

export function configureViewer(next: ViewerDeps): void { deps = next; }

export async function loadViewerAccess(prefetched?: ViewerAccess): Promise<ViewerAccess> {
  if (prefetched) return access = prefetched;
  try {
    const v = (await chrome.storage.local.get(ACCESS_KEY))[ACCESS_KEY] as ViewerAccess;
    if (ACCESS_VALS.includes(v)) access = v;
  } catch { /* Keep default. */ }
  return access;
}

export const getViewerAccess = (): ViewerAccess => access;

/** Stops showing a tab that no longer fits the viewer's access, as when the user takes it from the agent. */
export async function recheckViewer(id?: number): Promise<void> {
  if (!id || watch?.id !== id) return;
  const c = await checkViewable(id);
  if (isStr(c) && curW(id)) { await unwatch(); emitErr(c, id); }
}

export async function setViewerAccess(next: unknown, fromPopup: boolean): Promise<boolean> {
  if (!fromPopup || !ACCESS_VALS.includes(next as ViewerAccess)) return false;
  access = next as ViewerAccess;
  await chrome.storage.local.set({ [ACCESS_KEY]: next });
  await recheckViewer(watch?.id);
  if (subscribed && deps) {
    emit({ kind: 'status', access, level: await deps.getPermissionLevel().catch(() => 'ask_sensitive') });
    scheduleTabsPush();
  }
  return true;
}

export function emitViewerActivity(tabId: number, action: string, state: 'start' | 'end'): void {
  if (subscribed) emit({ kind: 'activity', tabId, action, state });
}
export function emitViewerPoint(tabId: number, x: number, y: number, click: boolean): void {
  if (subscribed) emit({ kind: 'activity', tabId, action: click ? 'click' : 'move', state: 'step', point: { x, y, click } });
}
export function reapplyViewerViewport(tabId: number): void {
  if (watch?.id === tabId && watch.vo) void q(applyViewerViewport(tabId, watch.vw, watch.vh, watch.d, true));
}

const urlErr = (url?: string) => !url || !isWeb(url) ? E_NV : deps?.isBlocked(url) ? 'SITE_BLOCKED' : undefined;

async function checkViewable(tabId: number): Promise<string | { tab: chrome.tabs.Tab; agent: boolean }> {
  if (access === 'off') return E_OFF;
  const tab = await getTab(tabId);
  if (!tab) return E_NV;
  const agent = await isOwnedAgentTab(tabId).catch(() => false);
  if (access === 'agent' && !agent) return E_OFF;
  return urlErr(tabUrl(tab)) ?? { tab, agent };
}

async function ensureWatchViewable(tabId: number): Promise<boolean> {
  const w = curW(tabId);
  if (!w) return false;
  if (w.ok && access !== 'off') return true;
  const c = await checkViewable(tabId);
  if (isStr(c)) { emitErr(c, tabId); return false; }
  w.ag = c.agent; w.ok = true;
  return true;
}

async function pushTabs(): Promise<void> {
  if (!subscribed || !deps) return;
  const [allTabs, spaces, level] = await all([
    cTabs().query({}).catch(() => [] as chrome.tabs.Tab[]),
    listSpaces().catch(() => []),
    deps.getPermissionLevel().catch(() => 'ask_sensitive'),
  ]);
  const spaceByTab = mp<number, string>();
  for (const s of spaces) for (const t of s.tabs) if (isNum(t.id)) spaceByTab.set(t.id, s.space);
  const tabs: ViewerTab[] = [];
  if (access !== 'off') for (const t of allTabs) {
    if (t.id === undefined) continue;
    const space = spaceByTab.get(t.id), agent = space !== undefined;
    if (access === 'agent' && !agent) continue;
    const url = tabUrl(t), err = urlErr(url);
    tabs.push({
      id: t.id, windowId: t.windowId, title: (t.title ?? url).slice(0, 500), url: url.slice(0, 4000),
      active: !!t.active, agent, ...(space && { space }), busy: deps.isTabBusy(t.id), viewable: !err, ...(err && { reason: err }),
    });
  }
  emit({ kind: 'tabs', tabs, access, level });
}

function scheduleTabsPush(): void {
  if (!subscribed || tabsTimer) return;
  tabsTimer = timer(() => { tabsTimer = undefined; void q(pushTabs()); }, 250);
}

const onTabChange = () => scheduleTabsPush();
const onTabUpdated: Parameters<typeof chrome.tabs.onUpdated.addListener>[0] = (tabId, ch, tab) => {
  if (ch.url || ch.title || ch.status || ch.groupId !== undefined || ch.pinned !== undefined) scheduleTabsPush();
  if (watch?.id !== tabId || !(ch.url || ch.title || ch.status)) return;
  const err = urlErr(tabUrl(tab));
  if (err && ch.url) { watch.ok = false; void unwatch().then(() => emitErr(err, tabId)); return; }
  watch.ok = !err;
  if (ch.status === 'complete' && watch.az && watch.fv && watch.ag) void q(fitContentWidth(tabId));
  void q(pushMeta(tabId, tab, !!(ch.url || ch.status === 'complete')));
};
const onTabRemoved = (tabId: number) => { scheduleTabsPush(); if (watch?.id === tabId) void unwatch(); };
const onStorageChanged: Parameters<typeof chrome.storage.onChanged.addListener>[0] = (ch, area) => {
  if (area === 'session' && 'agentSpaces' in ch) scheduleTabsPush();
};

function setTabListeners(on: boolean) { const t = cTabs(); toggleListeners([
  [t.onCreated, onTabChange], [t.onUpdated, onTabUpdated], [t.onRemoved, onTabRemoved],
  [t.onActivated, onTabChange], [chrome.tabGroups?.onCreated, onTabChange],
  [chrome.tabGroups?.onUpdated, onTabChange], [chrome.tabGroups?.onRemoved, onTabChange],
  [chrome.storage?.onChanged, onStorageChanged],
], on); }

function onDialogEvent(source: Target, method: string, params?: object): void {
  if (!watch || source.tabId !== watch.id || source.sessionId) return;
  if (method === 'Page.javascriptDialogOpening') {
    const p = params as { type?: string; message?: string; defaultPrompt?: string };
    watch.dg = { type: String(p.type ?? 'alert').slice(0, 32), message: String(p.message ?? '').slice(0, 2000),
      ...(isStr(p.defaultPrompt) && { defaultPrompt: p.defaultPrompt.slice(0, 1000) }) };
  } else if (method === 'Page.javascriptDialogClosed') watch.dg = null;
  else return;
  void q(pushMeta(watch.id, undefined, false));
}

function setDialogListener(on: boolean): void {
  if (on === dialogListening) return;
  dialogListening = on;
  (on ? onDebugger : offDebugger)(onDialogEvent);
}

async function pushMeta(tabId: number, tab?: chrome.tabs.Tab, fetchHistory = true): Promise<void> {
  const seq = ++metaSeq, cur = tab ?? await getTab(tabId);
  if (!cur || watch?.id !== tabId || seq !== metaSeq) return;
  if (fetchHistory || watch.cb === undefined) {
    const hist = await sendQ({ tabId }, PG_NAV) as { currentIndex: number; entries: unknown[] } | undefined;
    if (!watch || watch.id !== tabId || seq !== metaSeq) return;
    if (hist && isArr(hist.entries)) { watch.cb = hist.currentIndex > 0; watch.cf = hist.currentIndex < hist.entries.length - 1; }
  }
  emit({
    kind: 'meta', tabId, url: tabUrl(cur).slice(0, 4000), title: (cur.title ?? '').slice(0, 500),
    loading: cur.status === 'loading', ...(watch.cb !== undefined && { canBack: watch.cb, canForward: watch.cf }), dialog: watch.dg,
  });
}

function releaseControl(tabId?: number): void {
  stopTimer(controlTimer);
  controlTimer = undefined;
  if (controlTab === undefined || (tabId !== undefined && controlTab !== tabId)) return;
  const released = controlTab;
  controlTab = undefined;
  setHandedOver(released, false, 2);
  void setFocus(released, false);
  emitCtrl(released, 'none');
}

function touchControlTimer(): void {
  stopTimer(controlTimer);
  if (controlTab !== undefined) controlTimer = timer(() => releaseControl(), 600_000);
}

async function unwatch(): Promise<void> {
  pendingInput.length = 0;
  fitSeq++;
  const prev = watch;
  watch = undefined;
  setDialogListener(false);
  if (!prev) return;
  stopTimer(prev.tt);
  releaseControl(prev.id);
  await q(prev.rel?.());
  if (prev.vo) await applyViewerViewport(prev.id, 0, 0, 0, false);
  await q(releaseViewer(prev.id));
}

async function applyViewerViewport(tabId: number, width: number, height: number, dpr: number, enable: boolean): Promise<boolean> {
  if (!enable) { await sendQ({ tabId }, EM_CLR_DEV); return false; }
  return send({ tabId }, EM_SET_DEV, { width, height, deviceScaleFactor: dpr, mobile: false }).then(() => true, () => false);
}

function captureInitialFrame(tabId: number, quality: number, fw: number, fh: number): void {
  const root: Target = { tabId }, startSeq = watch?.sq ?? 0;
  void (async () => {
    await sleep(90);
    let w = curW(tabId);
    if (!w || w.sq > startSeq) return;
    const [m, shot] = await all([
      q(layoutMetrics<{ cssLayoutViewport?: { clientWidth?: number; clientHeight?: number } }>(root)),
      sendQ(root, PG_SHOT, { format: 'jpeg', quality }) as Promise<{ data?: string } | undefined>,
    ]);
    if (!(w = curW(tabId)) || w.sq > startSeq || !shot?.data) return;
    onViewerFrame(tabId, {
      data: shot.data,
      metadata: { deviceWidth: m?.cssLayoutViewport?.clientWidth || fw, deviceHeight: m?.cssLayoutViewport?.clientHeight || fh, timestamp: now() / 1000 },
    });
  })();
}

async function fitContentWidth(tabId: number): Promise<void> {
  let w = curW(tabId);
  if (!w || !w.az || !w.fv || !w.ag) return;
  const myFit = ++fitSeq, baseW = w.rw, baseH = w.rh;
  await applyViewerViewport(tabId, baseW, baseH, w.d, true);
  await sleep(35);
  if (!(w = curW(tabId)) || !w.az || myFit !== fitSeq) return;
  const [m, sw] = await all([
    q(layoutMetrics<{ cssContentSize?: { width?: number } }>({ tabId })),
    sendQ({ tabId }, RT_EVAL, { expression: 'Math.max(document.documentElement?.scrollWidth||0,document.body?.scrollWidth||0)', returnByValue: true }) as Promise<{ result?: { value?: number } } | undefined>,
  ]);
  if (!(w = curW(tabId)) || !w.az || myFit !== fitSeq) return;
  const cw = Math.ceil(max(m?.cssContentSize?.width ?? baseW, Number(sw?.result?.value ?? 0)));
  const tw = cw > baseW + 6 ? min(1360, cw) : baseW, th = max(240, round(baseH * (tw / baseW)));
  w.vo = tw !== baseW || th !== baseH ? await applyViewerViewport(tabId, tw, th, w.d, true) : true;
  w.vw = tw; w.vh = th;
  captureInitialFrame(tabId, w.q, tw, th);
}

async function startWatch(tabId: number, msg: Record<string, unknown>): Promise<void> {
  const seq = watchSeq;
  const stale = () => seq !== watchSeq;
  ensureDirectWs(isNum(msg.wsPort) ? msg.wsPort : undefined, isStr(msg.wsToken) ? msg.wsToken : undefined);
  const checked = await checkViewable(tabId);
  if (stale()) return;
  if (isStr(checked)) { if (watch?.id === tabId) await unwatch(); emitErr(checked, tabId); return; }
  const num = (k: string, d: number) => isNum(msg[k]) ? msg[k] : d;
  const cr = (v: number, lo: number, hi: number) => clampNumber(round(v), lo, hi);
  const w = cr(Number(msg.maxWidth ?? 800), 200, 1920), h = cr(num('maxHeight', w * 1.4), 200, 1920);
  const rw = cr(num('viewWidth', w), 320, 2560), rh = cr(num('viewHeight', h), 240, 2560);
  const fv = msg.fitViewport !== false, az = msg.autoZoom !== false;
  const z = clampNumber(num('zoom', 1) || 1, 0.4, 2), d = clampNumber(round((num('dpr', 1) || 1) * 4) / 4, 1, 2);
  const f = cr(num('fps', 20) || 20, 1, 60), q = cr(Number(msg.quality ?? 62), 20, 90);
  const vw = az ? rw : cr(rw / z, 320, 3200), vh = az ? rh : cr(rh / z, 240, 3200), wantOv = fv && checked.agent;
  const acquire = () => acquireScreencast({ tabId }, { id: V_KEY, maxWidth: w, maxHeight: h, quality: q, autoAck: !isWsOpen(), onFrame: fr => onViewerFrame(tabId, fr) });

  if (watch?.id === tabId) {
    const sizeCh = watch.rw !== rw || watch.rh !== rh || watch.fv !== fv || watch.z !== z || watch.az !== az || watch.d !== d;
    const castCh = watch.mw !== w || watch.mh !== h || watch.q !== q;
    watch.f = f; watch.ok = true;
    if (!sizeCh && !castCh) return;
    assign(watch, { rw, rh, z, az, fv, d });
    if (sizeCh) {
      if (wantOv && az) await fitContentWidth(tabId);
      else { watch.vw = vw; watch.vh = vh; watch.vo = await applyViewerViewport(tabId, vw, vh, d, wantOv); captureInitialFrame(tabId, q, vw, vh); }
    }
    if (castCh && !stale() && curW(tabId)) {
      const prevRel = watch.rel;
      assign(watch, { mw: w, mh: h, q });
      const rel = await acquire();
      if (stale() || !curW(tabId)) return rel();
      watch.rel = rel;
      await prevRel?.().catch(ignore);
    }
    return;
  }

  await unwatch();
  if (stale()) return;
  try {
    await holdForViewer(tabId);
    if (stale()) { if (!curW(tabId)) await releaseViewer(tabId); return; }
    const root: Target = { tabId };
    await all([sendQ(root, PG_LIFE, { state: 'active' }), sendQ(root, 'Page.enable')]);
    if (stale()) { if (!curW(tabId)) await releaseViewer(tabId); return; }
    watch = { id: tabId, mw: w, mh: h, rw, rh, vw, vh, d, z, az, fv, vo: false, ag: checked.agent, ok: true, q, f, sq: 0, at: 0, dg: null };
    setDialogListener(true);
    // The user may have taken the tab while this waited for its turn.
    await recheckViewer(tabId);
    if (stale() || !curW(tabId)) return;
    if (wantOv && az) await fitContentWidth(tabId);
    else if (wantOv) watch.vo = await applyViewerViewport(tabId, vw, vh, d, true);
    if (stale() || !curW(tabId)) return;
    const rel = await acquire();
    if (stale() || !curW(tabId)) return rel();
    watch.rel = rel;
    await pushMeta(tabId, checked.tab);
    if (stale() || !curW(tabId)) return;
    scheduleTabsPush();
    emitCtrl(tabId, controlTab === tabId ? V_KEY : 'none');
    if (!(wantOv && az)) captureInitialFrame(tabId, q, vw, vh);
  } catch { if (!stale()) { await unwatch(); emitErr(E_ATT, tabId); } }
}

function sendViewerFrameNow(tabId: number, frame: FrameData): void {
  const w0 = curW(tabId);
  if (!w0) return;
  const seq = ++w0.sq, tNow = now();
  w0.at = tNow;
  const vw = frame.metadata?.deviceWidth || w0.vw || 1280, vh = frame.metadata?.deviceHeight || w0.vh || 800;
  const w = min(w0.mw, round(vw * w0.d)), h = round(vh * (w / vw));
  const ts = frame.metadata?.timestamp ? round(frame.metadata.timestamp * 1000) : tNow;
  if (isWsOpen() && directWs) {
    if (directWs.bufferedAmount > 524_288) { ackScreencast(tabId); return; }
    const p = b64Decode(frame.data, HDR), v = new DataView(p.buffer, p.byteOffset, HDR);
    const u16 = (o: number, n: number) => v.setUint16(o, min(65535, round(n)), true);
    p[0] = 1; v.setUint32(4, tabId >>> 0, true); v.setUint32(8, seq >>> 0, true);
    u16(12, w); u16(14, h); u16(16, vw); u16(18, vh); v.setFloat64(20, ts, true);
    try { directWs.send(p); return; } catch { void stopViewer(); return; }
  }
  emit({ kind: 'frame', tabId, seq, data: frame.data, w, h, vw, vh, ts });
}

function onViewerFrame(tabId: number, frame: FrameData): void {
  const w = curW(tabId);
  if (!w) return;
  const direct = isWsOpen();
  const minInt = direct ? (w.f >= 50 ? 0 : max(0, floor(1000 / w.f) - 2)) : max(55, floor(1000 / min(w.f, 18)));
  const elapsed = now() - w.at;
  if (!minInt || elapsed >= minInt) { stopTimer(w.tt); w.tt = w.tf = undefined; sendViewerFrameNow(tabId, frame); return; }
  w.tf = frame;
  if (direct) ackScreencast(tabId);
  if (!w.tt) {
    w.tt = timer(() => {
      const c = curW(tabId);
      if (!c) return;
      const p = c.tf;
      c.tt = c.tf = undefined;
      if (p) sendViewerFrameNow(tabId, p);
    }, max(1, minInt - elapsed));
  }
}

async function handleControl(tabId: number, take: boolean, force: boolean): Promise<void> {
  const w = curW(tabId);
  if (!w) return;
  if (!take) { releaseControl(tabId); return; }
  if (!await ensureWatchViewable(tabId) || w !== watch) return;
  if (w.ag) {
    if (deps?.isTabBusy(tabId)) {
      if (!force) { emitErr('AGENT_BUSY', tabId); return; }
      deps.cancelTab(tabId, E_HAND);
    }
    setHandedOver(tabId, true, 2);
  }
  controlTab = tabId;
  touchControlTimer();
  await setFocus(tabId, true);
  if (w === watch && controlTab === tabId) emitCtrl(tabId, V_KEY);
}

function coalesceEvents(events: ViewerInputEvent[]): ViewerInputEvent[] {
  if (events.length < 2) return events;
  const out: ViewerInputEvent[] = [];
  for (const ev of events) {
    const prev = out.at(-1);
    if (prev && ev.kind === 'mouse' && prev.kind === 'mouse' && prev.type === ev.type && prev.buttons === ev.buttons && prev.modifiers === ev.modifiers) {
      if (ev.type === 'mouseMoved') { out[out.length - 1] = ev; continue; }
      if (ev.type === 'mouseWheel') { out[out.length - 1] = { ...ev, deltaX: (prev.deltaX ?? 0) + (ev.deltaX ?? 0), deltaY: (prev.deltaY ?? 0) + (ev.deltaY ?? 0) }; continue; }
    }
    out.push(ev);
  }
  return out;
}

function enqueueInput(tabId: number, events: ViewerInputEvent[]): void {
  if (!events.length) return;
  const last = pendingInput.at(-1);
  if (last && last.t === tabId && last.e.length < 128) last.e.push(...events);
  else { if (pendingInput.length >= 16) pendingInput.shift(); pendingInput.push({ t: tabId, e: [...events] }); }
  if (draining) return;
  draining = true;
  void (async () => {
    try { while (pendingInput.length) { const b = pendingInput.shift()!; await q(handleInput(b.t, coalesceEvents(b.e))); } }
    finally { draining = false; }
  })();
}

async function handleInput(tabId: number, events: ViewerInputEvent[]): Promise<void> {
  const w = curW(tabId);
  if (!w || !events.length || !await ensureWatchViewable(tabId) || w !== watch) return;
  if (controlTab !== tabId) { await handleControl(tabId, true, false); if (controlTab !== tabId || w !== watch) return; }
  touchControlTimer();
  const root: Target = { tabId };
  await all(events.map(ev => {
    if (ev.kind === 'mouse') { const { kind: _k, ...p } = ev; return sendQ(root, INP_MOUSE, p); }
    if (ev.kind === 'key') {
      const { kind: _k, ...p } = ev;
      return sendQ(root, INP_KEY, { ...p, ...(ev.text !== undefined && { unmodifiedText: ev.text }),
        ...(ev.windowsVirtualKeyCode !== undefined && { nativeVirtualKeyCode: ev.windowsVirtualKeyCode }) });
    }
    return sendQ(root, INP_TXT, { text: ev.text });
  }));
}

const canAccessTab = async (tabId: number) => access !== 'off' && (access !== 'agent' || await isOwnedAgentTab(tabId).catch(() => false));

async function handleNav(tabId: number, op: string, url?: string): Promise<void> {
  const gen = generation;
  const checked = await checkViewable(tabId);
  if (gen !== generation) return;
  if (isStr(checked) && op !== 'goto') return emitErr(checked, tabId);
  const m = ({ back: 'goBack', forward: 'goForward', reload: 'reload' } as const)[op];
  if (m) await q(cTabs()[m](tabId));
  else if (op === 'stop') await sendQ({ tabId }, 'Page.stopLoading');
  else if (op === 'goto' && url) {
    const target = normUrl(url), err = urlErr(target);
    if (err) return emitErr(err, tabId);
    if (!await canAccessTab(tabId)) return emitErr(E_OFF, tabId);
    if (gen === generation) await q(cTabs().update(tabId, { url: target }));
  }
}

async function handleTabOp(op: string, tabId?: number, url?: string): Promise<void> {
  const gen = generation;
  if (access === 'off') return emitErr(E_OFF, tabId);
  if (op === 'new') {
    if (access !== 'all') return emitErr(E_OFF);
    const target = url ? normUrl(url) : 'https://www.google.com/', err = urlErr(target);
    if (err) return emitErr(err);
    await q(cTabs().create({ url: target, active: false }));
    return scheduleTabsPush();
  }
  if (tabId === undefined) return;
  if (!await canAccessTab(tabId)) return emitErr(E_OFF, tabId);
  if (gen !== generation) return;
  if (op === 'close') { await q(cTabs().remove(tabId)); scheduleTabsPush(); }
  else if (op === 'front') {
    if (watch?.id === tabId && watch.vo) { watch.vo = false; await applyViewerViewport(tabId, 0, 0, 0, false); }
    if (gen !== generation) return;
    const tab = await q(cTabs().update(tabId, { active: true }));
    if (tab?.windowId !== undefined) {
      const win = await q(chrome.windows.get(tab.windowId));
      if (gen !== generation) return;
      await q(chrome.windows.update(tab.windowId, { focused: true, ...(win?.state === 'minimized' && { state: 'normal' }) }));
    }
  }
}

export async function handleHostViewer(msg: Record<string, unknown>): Promise<void> {
  const { op } = msg, tabId = isNum(msg.tabId) ? msg.tabId : undefined, url = isStr(msg.url) ? msg.url : undefined;
  if (!subscribed && op !== 'subscribe') return;
  switch (op) {
    case 'subscribe': if (!subscribed) { subscribed = true; setTabListeners(true); } return pushTabs();
    case 'stop': return stopViewer();
    case 'unwatch': watchSeq++; closeDirectWs(); return unwatch();
    case 'ack': { const id = tabId ?? watch?.id; if (id !== undefined && watch?.id === id) ackScreencast(id); return; }
    case 'watch': {
      if (tabId === undefined) return;
      const seq = watchSeq;
      watchTask = watchTask.catch(ignore).then(() => seq === watchSeq ? startWatch(tabId, msg) : undefined);
      return watchTask;
    }
    case 'control': if (tabId !== undefined) return handleControl(tabId, msg.take === true, msg.force === true); return;
    case 'input': if (tabId !== undefined && isArr(msg.events)) enqueueInput(tabId, msg.events as ViewerInputEvent[]); return;
    case 'nav': if (tabId !== undefined && isStr(msg.navOp)) return handleNav(tabId, msg.navOp, url); return;
    case 'tab': if (isStr(msg.tabOp)) return handleTabOp(msg.tabOp, tabId, url); return;
    case 'dialog': if (tabId !== undefined && watch?.id === tabId) await sendQ({ tabId }, PG_DLG, { accept: msg.accept === true, ...(isStr(msg.promptText) && { promptText: msg.promptText }) });
  }
}

export async function stopViewer(): Promise<void> {
  generation++;
  watchSeq++;
  stopTimer(tabsTimer);
  tabsTimer = undefined;
  closeDirectWs();
  if (subscribed) { subscribed = false; setTabListeners(false); }
  await unwatch();
}

export function viewerOnDetach(tabId: number, reason?: string): void {
  clearViewerHold(tabId);
  clearTabScreencast(tabId);
  if (controlTab === tabId) releaseControl(tabId);
  if (watch?.id !== tabId) return;
  stopTimer(watch.tt);
  watch = undefined;
  setDialogListener(false);
  emitErr(reason === 'canceled_by_user' ? 'CANCELED_BY_USER' : E_ATT, tabId);
}
