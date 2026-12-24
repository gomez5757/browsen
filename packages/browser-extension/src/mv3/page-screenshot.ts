import { withoutGlow } from './activity-glow.js';
import { all, b64Decode, b64Len, callPage, clampNumber, DOM_BOX, DOM_SCR, domObject, evaluate, fail, floor, frameTree, interruptible, isFin, isNum, isStr, isolatedWorld, jStr, layoutMetrics, max, min, pageCall, pageFunction, PG_SHOT, quiet, releaseGroup, round, send, sendNode, sendQ, trackLoading, urlOrigin, uuid, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { findElement, listTabRefs, lookupRef, readPageTree, type FindQuery } from './page-tree.js';
import { opaqueVisual, secretNameSource, screenshotValueSource } from './redact-sensitive.js';
import { acquireScreencast, hasViewerScreencast } from './screencast-mux.js';
import { redactUrl } from './urls.js';

export interface ScreenshotOptions {
  format?: 'webp' | 'png' | 'jpeg'; quality?: number; fullPage?: boolean; maxWidth?: number;
  ref?: string; find?: FindQuery; maskSensitive?: boolean; annotate?: boolean;
  region?: { x: number; y: number; width: number; height: number }; trim?: boolean;
}
export interface ScreenshotResult {
  url: string; mimeType: string; data: string; bytes: number; maskedCount: number;
  annotatedCount?: number; clipped?: true; downgraded?: true; trimmed?: true;
  scale?: number; offset?: { x: number; y: number };
}
export type Decorations = { attribute: string; mask: boolean; refs: string[]; closedCount?: number; maxWidth?: number };
export type DecoratedPage = { count: number; annotatedCount: number; url: string; vw?: number; vh?: number; sx?: number; sy?: number; dpr?: number };
type Clip = { x: number; y: number; width: number; height: number; scale: number };
type Layout = { cssContentSize: { x: number; y: number; width: number; height: number }; cssVisualViewport: { pageX: number; pageY: number } };
type Rect = { x: number; y: number; width: number; height: number };

const MAX_BASE64 = 700_000, MAX_FULLPAGE_AREA = 16_000_000, TRIM_TOL = 24, TRIM_PAD = 8, TRIM_MAX = 0.8;
const toB64 = (Uint8Array.prototype as unknown as { toBase64?: () => string }).toBase64;
function bytesToB64(b: Uint8Array): string {
  if (toB64) return toB64.call(b);
  let bin = '';
  for (let i = 0; i < b.length; i += 0x8000) bin += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(bin);
}

export function contentBounds(rgba: ArrayLike<number>, width: number, height: number): Rect | undefined {
  const total = width * height;
  if (width < 1 || height < 1 || rgba.length < total * 4) return;
  const r0 = rgba[0]! - TRIM_TOL, g0 = rgba[1]! - TRIM_TOL, b0 = rgba[2]! - TRIM_TOL, span = TRIM_TOL * 2;
  const a = ArrayBuffer.isView(rgba) && (rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray) && !(rgba.byteOffset & 3)
    ? new Int32Array(rgba.buffer, rgba.byteOffset, total)
    : new Int32Array(new Uint8Array(rgba).buffer, 0, total);
  const bg = a[0]!, maxArea = TRIM_MAX * total;
  const hit = (p: number) => (((p & 255) - r0) >>> 0) > span || ((((p >>> 8) & 255) - g0) >>> 0) > span || ((((p >>> 16) & 255) - b0) >>> 0) > span;
  const fwd = (i: number, end: number) => {
    while (i + 3 < end && ((a[i]! ^ bg) | (a[i + 1]! ^ bg) | (a[i + 2]! ^ bg) | (a[i + 3]! ^ bg)) === 0) i += 4;
    while (i < end) { const p = a[i]!; if (p !== bg && hit(p)) return i; i++; }
    return -1;
  };
  const bwd = (i: number, lo: number) => {
    while (i - 3 >= lo && ((a[i]! ^ bg) | (a[i - 1]! ^ bg) | (a[i - 2]! ^ bg) | (a[i - 3]! ^ bg)) === 0) i -= 4;
    while (i >= lo) { const p = a[i]!; if (p !== bg && hit(p)) return i; i--; }
    return -1;
  };
  const fi = fwd(0, total);
  if (fi < 0) return;
  let top = (fi / width) | 0, left = fi - top * width, right = left;
  const bj = bwd(total - 1, top * width);
  const bottom = (bj / width) | 0, bx = bj - bottom * width;
  if (bx < left) left = bx;
  if (bx > right) right = bx;
  const boxH = min(height, bottom + 1 + TRIM_PAD) - max(0, top - TRIM_PAD);
  if (left > TRIM_PAD) {
    for (let y = top; y <= bottom; y++) {
      const row = y * width, k = fwd(row, row + left);
      if (k >= 0 && (left = k - row) <= TRIM_PAD) break;
    }
  }
  const rightStop = width - 1 - TRIM_PAD;
  if (right < rightStop) {
    const padLeft = max(0, left - TRIM_PAD);
    for (let y = top; y <= bottom; y++) {
      const row = y * width, k = bwd(row + width - 1, row + right + 1);
      if (k >= 0) {
        right = k - row;
        if (right >= rightStop || (min(width, right + 1 + TRIM_PAD) - padLeft) * boxH > maxArea) break;
      }
    }
  }
  left = max(0, left - TRIM_PAD);
  top = max(0, top - TRIM_PAD);
  const box = { x: left, y: top, width: min(width, right + 1 + TRIM_PAD) - left, height: min(height, bottom + 1 + TRIM_PAD) - top };
  return box.width * box.height > maxArea ? undefined : box;
}

async function trimImage(base64: string, mimeType: string, quality: number): Promise<{ data: string; x: number; y: number } | undefined> {
  if (!globalThis.createImageBitmap || !globalThis.OffscreenCanvas) return;
  const bmp = await createImageBitmap(new Blob([b64Decode(base64)], { type: mimeType }));
  try {
    const { width, height } = bmp, full = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    if (!full) return;
    full.drawImage(bmp, 0, 0);
    const box = contentBounds(full.getImageData(0, 0, width, height).data, width, height);
    if (!box) return;
    const canvas = new OffscreenCanvas(box.width, box.height), ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(bmp, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
    const blob = await canvas.convertToBlob({ type: mimeType, ...(mimeType !== 'image/png' && { quality: max(quality, 90) / 100 }) });
    return blob.type === mimeType ? { data: bytesToB64(new Uint8Array(await blob.arrayBuffer())), x: box.x, y: box.y } : undefined;
  } finally { bmp.close(); }
}

interface DocumentNode {
  backendNodeId: number; localName?: string; shadowRootType?: string; children?: DocumentNode[];
  shadowRoots?: DocumentNode[]; contentDocument?: DocumentNode; documentURL?: string;
}

export function maskHosts(root?: DocumentNode): number[] {
  const hosts: number[] = [], pending = root ? [root] : [], origin = urlOrigin(root?.documentURL);
  while (pending.length) {
    const n = pending.pop()!;
    const d = n.contentDocument;
    const readable = d && (/^about:/.test(d.documentURL ?? '') || !!origin && urlOrigin(d.documentURL) === origin);
    if ((!readable && opaqueVisual.test(n.localName ?? '')) || n.shadowRoots?.some(s => s.shadowRootType === 'closed')) {
      hosts.push(n.backendNodeId);
      continue;
    }
    if (n.children) pending.push(...n.children);
    if (n.shadowRoots) pending.push(...n.shadowRoots);
    if (readable) pending.push(d);
  }
  return hosts;
}

let painters = 0;
export async function whilePainting<T>(root: TabSession['root'], work: () => Promise<T>): Promise<T> {
  const rel = await quiet(acquireScreencast(root, { id: 'painter' + ++painters as 'painter', maxWidth: 32, maxHeight: 32, quality: 10, autoAck: true }));
  try { return await work(); } finally {
    if (rel) await rel();
    else if (root.tabId === undefined || !hasViewerScreencast(root.tabId)) await sendQ(root, 'Page.stopScreencast');
  }
}

const frameSignature = (tree: Awaited<ReturnType<typeof frameTree>>): string =>
  tree.childFrames?.map(c => `${c.frame.id}:${c.frame.loaderId},${frameSignature(c)}`).join('') ?? '';

async function elementClip(session: TabSession, ref: string): Promise<Clip> {
  const el = lookupRef(session.tabId, ref);
  if (el.fk) fail('CROSS_ORIGIN_CLIP_UNSUPPORTED');
  const target = session.root, id = el.backendNodeId, inv = (): never => fail('ELEMENT_NOT_VISIBLE');
  let quad: number[] | undefined;
  try {
    await sendNode(target, DOM_SCR, id);
    session.check();
    quad = (await sendNode<{ model?: { border: number[] } }>(target, DOM_BOX, id)).model?.border;
  } catch { session.check(); inv(); }
  if (quad?.length !== 8 || !quad.every(isFin)) inv();
  const side = (odd: number) => quad!.filter((_, i) => i % 2 === odd), xs = side(0), ys = side(1);
  const x = min(...xs), y = min(...ys), width = max(...xs) - x, height = max(...ys) - y;
  if (width <= 0 || height <= 0) inv();
  session.check();
  const { cssVisualViewport: { pageX, pageY } } = await layoutMetrics<Layout>(target);
  return { x: x + pageX, y: y + pageY, width, height, scale: 1 };
}

export async function captureTabScreenshot(session: TabSession, options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
  session.check();
  const { root, tabId, signal } = session;
  const frameId = await interruptible(signal, () => trackLoading(session)), navs = session.navs;
  const changed = (): never => fail('DOCUMENT_CHANGED'), maskFail = (): never => fail('SCREENSHOT_MASK_FAILED');
  const checkDoc = () => { session.check(); if (session.navs !== navs) changed(); };
  const run = async <T>(work: () => Promise<T>) => { checkDoc(); const r = await interruptible(signal, work); checkDoc(); return r; };

  const { find, region } = options;
  const ref = options.ref ?? (find && await run(() => findElement(session, find)));
  let clip: Clip | undefined, clipped = ref !== undefined;
  if (ref !== undefined) clip = await run(() => elementClip(session, ref));
  else if (options.fullPage) {
    const { cssContentSize: c } = await run(() => layoutMetrics<Layout>(root));
    const width = min(c.width, MAX_FULLPAGE_AREA), height = min(c.height, floor(MAX_FULLPAGE_AREA / max(1, width)));
    clipped = width < c.width || height < c.height;
    clip = { ...c, width, height, scale: 1 };
  }
  if (region && (ref !== undefined || options.fullPage)) fail('INVALID_REGION');
  const mask = options.maskSensitive !== false, annotate = options.annotate === true, rawMax = options.maxWidth;
  const maxWidth = rawMax === 0 ? 0 : isNum(rawMax) && isFin(rawMax) ? clampNumber(round(rawMax), 320, 4096) : 800;
  const beyondViewport = clip !== undefined, attribute = mask || annotate ? `data-browsen-mask-${uuid()}` : undefined;
  let nodeRefs = annotate ? listTabRefs(tabId) : [];
  if (annotate && !nodeRefs.length) { await run(() => readPageTree(session, { maxChars: 20_000 })); nodeRefs = listTabRefs(tabId); }

  let world: number | undefined, objectGroup: string | undefined, url: unknown;
  let format = options.format ?? 'webp', maskedCount = 0, annotatedCount = 0, data = '', downgraded = false, trimmed = false;
  let view: Partial<DecoratedPage> | undefined, used = 0, at: { x: number; y: number } | undefined;

  const sig = async () => frameSignature(await run(() => frameTree(root)));
  const before = attribute ? await sig() : undefined;
  const checkFrames = async () => { if (before !== undefined && before !== await sig()) changed(); };
  const capture = async (quality: number) => {
    await checkFrames();
    const res = await run(() => withoutGlow(root.tabId!, () => send<{ data: string }>(root, PG_SHOT, {
      format, fromSurface: true, ...(format !== 'png' && { quality }), ...(clip && { clip, ...(beyondViewport && { captureBeyondViewport: true }) }),
    })));
    await checkFrames();
    return res.data;
  };

  try {
    if (attribute) {
      world = await run(() => isolatedWorld(root, frameId));
      if (!world) maskFail();
      const cands = nodeRefs.filter(r => !r.fk && (!r.frameId || r.frameId === frameId)).slice(0, 60);
      const hosts = mask ? maskHosts((await run(() => send<{ root?: DocumentNode }>(root, 'DOM.getDocument', { depth: -1, pierce: true }).catch(maskFail)))?.root) : [];
      if (cands.length || hosts.length) objectGroup = attribute;
      const resObj = (id: number) => quiet(domObject(root, id, world!, objectGroup));
      const nodes = (await run(() => all(cands.map(async ({ ref, backendNodeId }) => { const objectId = await resObj(backendNodeId); return objectId ? { ref, objectId } : undefined; })))).filter(n => !!n);
      const closed = await run(() => all(hosts.map(async id => ({ objectId: await resObj(id) || maskFail() }))));
      const config: Decorations = { attribute, mask, refs: nodes.map(n => n.ref), ...(closed.length && { closedCount: closed.length }), ...(!clip && !region && maxWidth > 0 && { maxWidth }) };
      const decorate = pageFunction(await pageScript(1), '1', secretNameSource(), screenshotValueSource(await pageScript('screenshotMatcher')));
      const { result } = await run(() => callPage<DecoratedPage>(root, { executionContextId: world! }, decorate, [{ value: config }, ...nodes.map(({ objectId }) => ({ objectId })), ...closed]));
      const dec = result?.value;
      if (!dec || !isStr(dec.url)) return maskFail();
      maskedCount = dec.count; annotatedCount = dec.annotatedCount; url = dec.url; view = dec;
    } else {
      view = await run(async () => evaluate(root, pageCall(await pageScript(0), 0))) as DecoratedPage | undefined;
      url = view?.url;
    }
    const { vw = 0, vh = 0, sx = 0, sy = 0, dpr = 1 } = view ?? {}, pxWidth = vw * dpr;
    if (region && vw && vh) {
      if (region.x >= vw || region.y >= vh || region.x + region.width <= 0 || region.y + region.height <= 0) {
        fail('REGION_OUTSIDE_VIEWPORT', { viewport: { width: vw, height: vh } });
      }
      const x = clampNumber(region.x, 0, vw - 1), y = clampNumber(region.y, 0, vh - 1);
      at = { x, y };
      clip = { x: x + sx, y: y + sy, width: clampNumber(region.width, 1, vw - x), height: clampNumber(region.height, 1, vh - y), scale: 1 };
    } else if (!clip && maxWidth > 0 && vw && vh && pxWidth > maxWidth) {
      clip = { x: sx, y: sy, width: vw, height: vh, scale: maxWidth / pxWidth };
    }
    const q = round(options.quality ?? 75);
    await whilePainting(root, async () => {
      for (const attempt of [isNaN(q) ? 75 : clampNumber(q, 10, 100), 55, 30, 30, 30]) {
        // A long page still too big at the lowest quality comes out smaller.
        if (used === attempt && clip) clip.scale /= 2;
        used = attempt;
        data = await capture(attempt);
        if (data.length <= MAX_BASE64) break;
        format = 'webp'; downgraded = true;
      }
    });
    if (data.length > MAX_BASE64) fail('SCREENSHOT_TOO_LARGE');
  } finally {
    if (attribute && world) {
      const restore = quiet(interruptible(AbortSignal.timeout(2_000), () => evaluate(root, `globalThis[${jStr(attribute)}]?.()`, world)));
      if (objectGroup) void releaseGroup(root, objectGroup);
      if (await restore !== url && isStr(url)) { session.check(); changed(); }
    }
  }
  checkDoc();
  const mimeType = `image/${format}`, scale = round((clip?.scale ?? 1) * (view?.dpr ?? 1) * 1e4) / 1e4;
  let offset: ScreenshotResult['offset'] = at && { x: round(at.x * scale), y: round(at.y * scale) };
  if (ref === undefined && !options.fullPage && !region && options.trim !== false) {
    const cropped = await interruptible(signal, () => trimImage(data, mimeType, used)).catch(e => { if (signal?.aborted) throw e; });
    if (cropped && cropped.data.length <= MAX_BASE64) {
      data = cropped.data; trimmed = true;
      if (cropped.x || cropped.y) offset = { x: cropped.x, y: cropped.y };
    }
  }
  return {
    url: redactUrl(isStr(url) ? url : ''), mimeType, data, bytes: b64Len(data),
    maskedCount, ...(annotate ? { annotatedCount } : {}), ...(clipped ? { clipped: true as const } : {}),
    ...(downgraded ? { downgraded: true as const } : {}), ...(trimmed ? { trimmed: true as const } : {}),
    ...(scale !== 1 ? { scale } : {}), ...(offset ? { offset } : {}),
  };
}
