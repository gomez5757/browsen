import { all, dataEval, EM_CLR_DEV, EM_SET_DEV, fail, isBool, isInt, isRecord, send, sendQ, trackNetwork, type TabSession } from './cdp-session.js';
import { reapplyViewerViewport } from './viewer.js';

type Spec = Record<string, unknown>;
const NET: Record<string, [number, number, number]> = { slow3g: [400, 50_000, 50_000], fast3g: [150, 200_000, 94_000] }, EM = 'Emulation.';

export async function withEmulation<T>(tab: TabSession, spec: unknown, work: () => Promise<T>): Promise<T> {
  if (spec === undefined) return work();
  const { width, height, mobile, colorScheme, reducedMotion, network, geolocation } = (isRecord(spec) ? spec : {}) as Spec;
  const geo = geolocation as Spec | undefined, okDim = (v: unknown) => v === undefined || (isInt(v) && v >= 200 && v <= 4000);
  if (!okDim(width) || !okDim(height) || (mobile !== undefined && !isBool(mobile)) ||
      (colorScheme !== undefined && colorScheme !== 'dark' && colorScheme !== 'light') ||
      (reducedMotion !== undefined && !isBool(reducedMotion)) ||
      (network !== undefined && network !== 'offline' && !NET[String(network)]) ||
      (geo !== undefined && !(Math.abs(Number(geo.latitude)) <= 90 && Math.abs(Number(geo.longitude)) <= 180))) fail('INVALID_EMULATION');
  const undo: [string, Spec | undefined][] = [];
  const apply = async (m: string, p: Spec, r: string, rp?: Spec) => { undo.push([r, rp]); await send(tab.root, m, p); };
  try {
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
    const em = EM + 'setEmulatedMedia', net = 'Network.emulateNetworkConditions';
    if (features.length) await apply(em, { features }, em, { features: [] });
    if (network) {
      await trackNetwork(tab);
      const [latency, downloadThroughput, uploadThroughput] = NET[String(network)] ?? [0, -1, -1];
      await apply(net, { offline: network === 'offline', latency, downloadThroughput, uploadThroughput },
        net, { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    }
    if (geo) await apply(EM + 'setGeolocationOverride', { latitude: geo.latitude, longitude: geo.longitude,
      accuracy: Number(geo.accuracy) > 0 ? geo.accuracy : 50 }, EM + 'clearGeolocationOverride');
    return await work();
  } finally {
    await all(undo.map(([m, p]) => sendQ(tab.root, m, p)));
    if (width || height || mobile) reapplyViewerViewport(tab.tabId);
  }
}
