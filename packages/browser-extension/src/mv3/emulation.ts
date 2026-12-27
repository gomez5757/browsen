import { EMULATION_METHODS } from './protocol.js';
import { E_UNSUP, TGT_ATT, cDbg, dataEval, EM_CLR_DEV, EM_SET_DEV, fail, interruptible, isBool, isFin, isInt, isRecord, mp, nop, offDebugger, onAbort, onDebugger, res, send, st, trackNetwork, type TabSession, type Target, unsupported } from './cdp-session.js';
import { reapplyViewerViewport } from './viewer.js';

type Spec = Record<string, unknown>;
const NET: Record<string, [number, number, number]> = { slow3g: [400, 50_000, 50_000], fast3g: [150, 200_000, 94_000] }, EM = 'Emulation.';

type Undo = [string, string, Spec | undefined];
const active = st<number>(), dirty = mp<number, Undo[]>(), quarantine = 'EMULATION_QUARANTINED';

export function checkEmulation(id: number, spec: unknown) {
  if (active.has(id)) fail('EMULATION_BUSY');
  const rec = isRecord(spec) ? spec : undefined;
  if (dirty.has(id) && rec?.reset !== true) fail(quarantine);
  const { width, height, mobile, colorScheme, reducedMotion, network, geolocation: geo, cpuRate } = rec ?? {};
  const custom = isRecord(network) ? network : undefined;
  const okDim = (v: unknown) => v === undefined || (isInt(v) && v >= 200 && v <= 4000);
  const okBool = (v: unknown) => v === undefined || isBool(v);
  if (!okDim(width) || !okDim(height) || !okBool(mobile) || !okBool(reducedMotion) ||
      (colorScheme !== undefined && colorScheme !== 'dark' && colorScheme !== 'light') ||
      (cpuRate !== undefined && ![1, 2, 4, 6].includes(cpuRate as number)) ||
      (custom ? (![custom.latencyMs, custom.downBps, custom.upBps].every(v => isFin(v) && (v as number) >= 0) || !okBool(custom.offline))
        : network !== undefined && !/^(?:offline|slow3g|fast3g)$/.test(String(network))) ||
      (geo !== undefined && !(Math.abs(Number((geo as Spec).latitude)) <= 90 && Math.abs(Number((geo as Spec).longitude)) <= 180))) fail('INVALID_EMULATION');
  return { width, height, mobile, colorScheme, reducedMotion, network, geo: geo as Spec | undefined, cpuRate, custom };
}

export async function withEmulation<T>(tab: TabSession, spec: unknown, work: () => Promise<T>): Promise<T> {
  const { tabId, root, children: framesById } = tab;
  const { width, height, mobile, colorScheme, reducedMotion, network, geo, cpuRate, custom } = checkEmulation(tabId, spec);
  if (spec === undefined) return work();
  const undo: Undo[] = [], controller = new AbortController(), { signal } = controller;
  const stop = () => controller.abort(), detach = (t: Target) => { if (t.tabId === tabId) stop(); };
  const off = onAbort(tab.signal, stop);
  const target = (frame: string): Target => frame ? { tabId, sessionId: framesById.get(frame)?.sessionId ?? fail(quarantine) } : root;
  const restore = async (list: Undo[]) => {
    const failed: Undo[] = [];
    for (const entry of list) {
      const [frame, method, params] = entry;
      // A frame that left with a reload took its emulation with it.
      if (!frame || framesById.has(frame)) try {
        await interruptible(undefined, () => send(target(frame), method, params), { left: () => 1500, stop: nop });
      } catch { failed.push(entry); }
    }
    if (failed.length) { dirty.set(tabId, failed); fail(quarantine); }
    dirty.delete(tabId);
  };
  const apply = async (m: string, p: Spec, r: string, rp?: Spec, frame = '') => {
    signal.throwIfAborted();
    const t = target(frame), entry: Undo = [frame, r, rp];
    undo.push(entry);
    try { await send(t, m, p); } catch (e) {
      if (unsupported(e)) {
        undo.splice(undo.indexOf(entry), 1);
        fail(E_UNSUP);
      }
      throw e;
    }
  };
  let children = res(), childError: unknown;
  const throttle = async (frame: string) => {
    const [cpu, net] = EMULATION_METHODS;
    if (cpuRate) await apply(cpu!, { rate: cpuRate }, cpu!, { rate: 1 }, frame);
    if (network) {
      const mkNet = (offline: unknown, [latency, downloadThroughput, uploadThroughput]: unknown[]) => ({ offline, latency, downloadThroughput, uploadThroughput });
      await apply(net!, mkNet(custom?.offline ?? network === 'offline', custom ? [custom.latencyMs, custom.downBps, custom.upBps] : NET[String(network)] ?? [0, -1, -1]), net!, mkNet(false, [0, -1, -1]), frame);
    }
  };
  const attached = (src: Target, method: string, params?: object) => {
    const info = (params as { targetInfo?: { type: string; targetId: string } })?.targetInfo;
    if (src.tabId === tabId && method === TGT_ATT && info?.type === 'iframe')
      children = children.then(() => throttle(info.targetId)).catch(e => { childError = e; stop(); });
  };
  const onDetach = cDbg().onDetach;
  active.add(tabId);
  onDetach?.addListener(detach);
  try {
    const previous = dirty.get(tabId);
    if (previous) await restore(previous);
    return await interruptible(signal, async () => {
      tab.check();
      if (width || height || mobile) {
        const [w, h] = await dataEval<[number, number]>(root, { expression: '[innerWidth,innerHeight]' });
        await apply(EM_SET_DEV, { width: width ?? (mobile ? 390 : w), height: height ?? (mobile ? 844 : h),
          deviceScaleFactor: mobile ? 3 : 0, mobile: !!mobile }, EM_CLR_DEV);
        if (mobile) { const touch = EM + 'setTouchEmulationEnabled'; await apply(touch, { enabled: true }, touch, { enabled: false }); }
      }
      const features: Spec[] = [];
      if (colorScheme) features.push({ name: 'prefers-color-scheme', value: colorScheme });
      if (reducedMotion !== undefined) features.push({ name: 'prefers-reduced-motion', value: reducedMotion ? 'reduce' : 'no-preference' });
      if (features.length) { const em = EM + 'setEmulatedMedia'; await apply(em, { features }, em, { features: [] }); }
      if (network) await trackNetwork(tab);
      if (cpuRate || network) {
        await throttle('');
        const frames = [...framesById.keys()];
        onDebugger(attached);
        for (const frame of frames) await throttle(frame);
      }
      if (geo) await apply(EM + 'setGeolocationOverride', { latitude: geo.latitude, longitude: geo.longitude,
        accuracy: Number(geo.accuracy) > 0 ? geo.accuracy : 50 }, EM + 'clearGeolocationOverride');
      signal.throwIfAborted();
      const result = await work();
      await children;
      return result;
    }, { left: () => tab.left(), stop });
  } catch (e) { throw childError ?? e; }
  finally {
    if (cpuRate || network) offDebugger(attached);
    stop();
    off();
    onDetach?.removeListener(detach);
    try { if (undo.length) await restore(cpuRate || custom ? undo.reverse() : undo); }
    finally { active.delete(tabId); }
    if (width || height || mobile) reapplyViewerViewport(tabId);
  }
}
