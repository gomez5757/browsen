import { EMULATION_METHODS } from './protocol.js';
import { E_UNSUP, cDbg, dataEval, EM_CLR_DEV, EM_SET_DEV, fail, interruptible, isBool, isFin, isInt, isRecord, mp, nop, offDebugger, onAbort, onDebugger, res, send, st, trackNetwork, type TabSession, type Target, unsupported } from './cdp-session.js';
import { reapplyViewerViewport } from './viewer.js';

type Spec = Record<string, unknown>;
const NET: Record<string, [number, number, number]> = { slow3g: [400, 50_000, 50_000], fast3g: [150, 200_000, 94_000] }, EM = 'Emulation.';

type Undo = [string, string, Spec | undefined];
const active = st<number>(), dirty = mp<number, Undo[]>(), quarantine = 'EMULATION_QUARANTINED';

export function checkEmulation(id: number, spec: unknown) {
  if (active.has(id)) fail('EMULATION_BUSY');
  if (dirty.has(id) && !(isRecord(spec) && spec.reset === true)) fail(quarantine);
  const { width, height, mobile, colorScheme, reducedMotion, network, geolocation, cpuRate } = isRecord(spec) ? spec : {};
  const custom = isRecord(network) ? network : undefined;
  const geo = geolocation as Spec | undefined, okDim = (v: unknown) => v === undefined || (isInt(v) && v >= 200 && v <= 4000);
  if (!okDim(width) || !okDim(height) || (mobile !== undefined && !isBool(mobile)) ||
      (colorScheme !== undefined && colorScheme !== 'dark' && colorScheme !== 'light') ||
      (reducedMotion !== undefined && !isBool(reducedMotion)) ||
      (cpuRate !== undefined && ![1, 2, 4, 6].includes(cpuRate as number)) ||
      (custom ? (![custom.latencyMs, custom.downBps, custom.upBps].every(v => isFin(v) && Number(v) >= 0) ||
        (custom.offline !== undefined && !isBool(custom.offline))) :
        network !== undefined && network !== 'offline' && network !== 'slow3g' && network !== 'fast3g') ||
      (geo !== undefined && !(Math.abs(Number(geo.latitude)) <= 90 && Math.abs(Number(geo.longitude)) <= 180))) fail('INVALID_EMULATION');
  return { width, height, mobile, colorScheme, reducedMotion, network, geo, cpuRate, custom };
}

export async function withEmulation<T>(tab: TabSession, spec: unknown, work: () => Promise<T>): Promise<T> {
  const { tabId, root } = tab;
  const { width, height, mobile, colorScheme, reducedMotion, network, geo, cpuRate, custom } = checkEmulation(tabId, spec);
  if (spec === undefined) return work();
  const undo: Undo[] = [], controller = new AbortController();
  const stop = () => controller.abort(), detach = (t: Target) => { if (t.tabId === tabId) stop(); };
  const off = onAbort(tab.signal, stop);
  const target = (frame: string): Target => frame ? { tabId, sessionId: tab.children.get(frame)?.sessionId ?? fail(quarantine) } : root;
  const restore = async (list: Undo[]) => {
    const failed: Undo[] = [];
    for (const entry of list) {
      const [frame, method, params] = entry;
      // A frame that left with a reload took its emulation with it.
      if (frame && !tab.children.has(frame)) continue;
      try {
        await interruptible(undefined, () => send(target(frame), method, params), { left: () => 1500, stop: nop });
      } catch { failed.push(entry); }
    }
    if (failed.length) { dirty.set(tabId, failed); fail(quarantine); }
    dirty.delete(tabId);
  };
  const apply = async (m: string, p: Spec, r: string, rp?: Spec, frame = '') => {
    controller.signal.throwIfAborted();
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
    const cpu = EMULATION_METHODS[0]!, net = EMULATION_METHODS[1]!;
    if (cpuRate) await apply(cpu, { rate: cpuRate }, cpu, { rate: 1 }, frame);
    if (network) {
      const [latency, downloadThroughput, uploadThroughput] = custom ? [custom.latencyMs, custom.downBps, custom.upBps] : NET[String(network)] ?? [0, -1, -1];
      await apply(net, { offline: custom?.offline ?? network === 'offline', latency, downloadThroughput, uploadThroughput },
        net, { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, frame);
    }
  };
  const attached = (src: Target, method: string, params?: object) => {
    const info = (params as { targetInfo?: { type: string; targetId: string } })?.targetInfo;
    if (src.tabId === tabId && method === 'Target.attachedToTarget' && info?.type === 'iframe')
      children = children.then(() => throttle(info.targetId)).catch(e => { childError = e; stop(); });
  };
  active.add(tabId);
  cDbg().onDetach?.addListener(detach);
  try {
    const previous = dirty.get(tabId);
    if (previous) await restore(previous);
    return await interruptible(controller.signal, async () => {
      tab.check();
      if (width || height || mobile) {
        const [w, h] = await dataEval<[number, number]>(tab.root, { expression: '[innerWidth,innerHeight]' });
        await apply(EM_SET_DEV, { width: width ?? (mobile ? 390 : w), height: height ?? (mobile ? 844 : h),
          deviceScaleFactor: mobile ? 3 : 0, mobile: mobile === true }, EM_CLR_DEV);
        const touch = EM + 'setTouchEmulationEnabled';
        if (mobile) await apply(touch, { enabled: true }, touch, { enabled: false });
      }
      const features = [
        ...(colorScheme ? [{ name: 'prefers-color-scheme', value: colorScheme }] : []),
        ...(reducedMotion !== undefined ? [{ name: 'prefers-reduced-motion', value: reducedMotion ? 'reduce' : 'no-preference' }] : []),
      ];
      const em = EM + 'setEmulatedMedia';
      if (features.length) await apply(em, { features }, em, { features: [] });
      if (network) await trackNetwork(tab);
      if (cpuRate || network) {
        await throttle('');
        const frames = [...tab.children.keys()];
        onDebugger(attached);
        for (const frame of frames) await throttle(frame);
      }
      if (geo) await apply(EM + 'setGeolocationOverride', { latitude: geo.latitude, longitude: geo.longitude,
        accuracy: Number(geo.accuracy) > 0 ? geo.accuracy : 50 }, EM + 'clearGeolocationOverride');
      controller.signal.throwIfAborted();
      const result = await work();
      await children;
      return result;
    }, { left: () => tab.left(), stop });
  } catch (e) { throw childError ?? e; }
  finally {
    if (cpuRate || network) offDebugger(attached);
    stop();
    off();
    cDbg().onDetach?.removeListener(detach);
    try { if (undo.length) await restore(cpuRate || custom ? undo.reverse() : undo); }
    finally { active.delete(tabId); }
    if (width || height || mobile) reapplyViewerViewport(tabId);
  }
}
