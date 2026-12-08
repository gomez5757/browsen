import { callPage, clampNumber, domObject, evaluate, frameTree, interruptible, isolatedWorld, pageFunction, send, trackLoading, type TabSession } from './cdp-session.js';
import { findElement, listTabRefs, lookupRef, readPageTree, type FindQuery } from './page-tree.js';
import { screenshotValueSource, secretNameSource } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

export interface ScreenshotOptions {
  format?: 'webp' | 'png' | 'jpeg';
  quality?: number;
  fullPage?: boolean;
  ref?: string;
  find?: FindQuery;
  maskSensitive?: boolean;
  annotate?: boolean;
  maxWidth?: number;
}

export interface ScreenshotResult {
  url: string;
  mimeType: 'image/webp' | 'image/png' | 'image/jpeg';
  data: string;
  bytes: number;
  maskedCount: number;
  annotatedCount?: number;
  clipped?: boolean;
  downgraded?: boolean;
  trimmed?: boolean;
}

type Format = NonNullable<ScreenshotOptions['format']>;
type Rect = { x: number; y: number; width: number; height: number };
type Clip = Rect & { scale: number };
type Layout = { cssContentSize: Rect; cssVisualViewport: { pageX: number; pageY: number } };
type Decorations = { attribute: string; mask: boolean; refs: string[]; closedCount?: number; maxWidth?: number };
type DecoratedPage = { count: number; annotatedCount: number; url: string; vw?: number; vh?: number; sx?: number; sy?: number; dpr?: number };
const MAX_BASE64 = 700_000;
const VIEW_EXPRESSION = '({ url: location.href, vw: document.documentElement.clientWidth, vh: document.documentElement.clientHeight, '
  + 'sx: scrollX, sy: scrollY, dpr: devicePixelRatio })';
const MAX_FULLPAGE_AREA = 16_000_000;
const TRIM_TOLERANCE = 24;
const TRIM_PADDING = 8;
const TRIM_MAX_AREA = 0.8;

/**
 * Pixel box around everything that differs from the top-left background colour, padded.
 * Undefined for a uniform image or when trimming would keep more than 80% of the area.
 */
export function contentBounds(rgba: ArrayLike<number>, width: number, height: number): Rect | undefined {
  if (width < 1 || height < 1 || rgba.length < width * height * 4) return undefined;
  const r = rgba[0]!, g = rgba[1]!, b = rgba[2]!;
  let left = width, top = height, right = -1, bottom = -1;
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i += 4) {
      if (Math.abs(rgba[i]! - r) <= TRIM_TOLERANCE && Math.abs(rgba[i + 1]! - g) <= TRIM_TOLERANCE
        && Math.abs(rgba[i + 2]! - b) <= TRIM_TOLERANCE) continue;
      if (x < left) left = x;
      if (x > right) right = x;
      if (y < top) top = y;
      bottom = y;
    }
  }
  if (right < 0) return undefined;
  left = Math.max(0, left - TRIM_PADDING);
  top = Math.max(0, top - TRIM_PADDING);
  const box = { x: left, y: top, width: Math.min(width, right + 1 + TRIM_PADDING) - left,
    height: Math.min(height, bottom + 1 + TRIM_PADDING) - top };
  return box.width * box.height > TRIM_MAX_AREA * width * height ? undefined : box;
}

/** Crops blank margins from an encoded image. Undefined when the browser cannot decode or re-encode it, or nothing is trimmed. */
async function trimImage(base64: string, mimeType: string, quality: number): Promise<string | undefined> {
  if (typeof createImageBitmap !== 'function' || typeof OffscreenCanvas !== 'function') return undefined;
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], { type: mimeType }));
  try {
    const { width, height } = bitmap;
    const full = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true });
    if (!full) return undefined;
    full.drawImage(bitmap, 0, 0);
    const box = contentBounds(full.getImageData(0, 0, width, height).data, width, height);
    if (!box) return undefined;
    const canvas = new OffscreenCanvas(box.width, box.height);
    const context = canvas.getContext('2d');
    if (!context) return undefined;
    context.drawImage(bitmap, box.x, box.y, box.width, box.height, 0, 0, box.width, box.height);
    // Re-encode near-losslessly so the crop does not add a second round of compression artefacts.
    const blob = await canvas.convertToBlob({ type: mimeType, ...(mimeType === 'image/png' ? {} : { quality: Math.max(quality, 90) / 100 }) });
    if (blob.type !== mimeType) return undefined;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  } finally {
    bitmap.close();
  }
}

interface DocumentNode {
  backendNodeId: number;
  shadowRootType?: string;
  children?: DocumentNode[];
  shadowRoots?: DocumentNode[];
  contentDocument?: DocumentNode;
}

function closedHosts(root?: DocumentNode): number[] {
  const hosts: number[] = [];
  const pending = root ? [root] : [];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.shadowRoots?.some(shadow => shadow.shadowRootType === 'closed')) hosts.push(node.backendNodeId);
    for (const child of node.children ?? []) pending.push(child);
    for (const shadow of node.shadowRoots ?? []) pending.push(shadow);
    if (node.contentDocument) pending.push(node.contentDocument);
  }
  return hosts;
}

// Serialized into the isolated world. Keep all page-side state inside this function.
function decoratePage(
  isSecret: (name: string) => boolean, privateValue: (value: string) => boolean,
  { attribute: mark, mask, refs, closedCount = 0, maxWidth }: Decorations, ...nodes: Node[]
): DecoratedPage {
  const world = globalThis as unknown as Record<string, () => string | null>;
  const undo: (() => void)[] = [];
  const frames: [HTMLIFrameElement, Document, string | undefined][] = [];
  let count = 0;
  function restore() {
    clearTimeout(timer);
    removeEventListener('pagehide', restore);
    delete world[mark];
    for (let i = undo.length - 1; i >= 0; i--) undo[i]!();
    if (frames.some(([el, doc, href]) => !el.isConnected || el.contentDocument !== doc || doc.location?.href !== href)) return null;
    return location.href;
  }
  const timer = setTimeout(restore, 60_000);
  world[mark] = restore;
  addEventListener('pagehide', restore, { once: true });

  const fields = ['name', 'id', 'autocomplete', 'aria-label', 'placeholder', 'title'];
  const password = 'input[type="password" i]';
  const attr = (el: Element, name: string) => el.getAttribute(name) ?? '';
  function sensitive(value: string): boolean {
    return isSecret(value) || privateValue(value);
  }
  function named(el: Element): boolean {
    return fields.some(field => sensitive(attr(el, field)))
      || Array.from((el as HTMLInputElement).labels ?? []).some(label => sensitive(label.textContent ?? ''))
      || attr(el, 'aria-labelledby').split(/\s+/).some(id =>
        !!id && sensitive((el.getRootNode() as Document | ShadowRoot).getElementById(id)?.textContent ?? ''));
  }
  const important = (...rules: string[]) => rules.join('!important;') + '!important';

  function setHidden(el: Element, prop: string, hidden: string) {
    const inline = (el as HTMLElement | SVGElement).style;
    const hadStyle = el.hasAttribute('style');
    for (const [name, value] of [['transition-property', 'none'], [prop, hidden]] as const) {
      const prev = inline.getPropertyValue(name);
      const priority = inline.getPropertyPriority(name);
      undo.push(() => {
        if (prev) inline.setProperty(name, prev, priority);
        else inline.removeProperty(name);
        if (!hadStyle && !inline.length) el.removeAttribute('style');
      });
      inline.setProperty(name, value, 'important');
    }
    if (getComputedStyle(el).getPropertyValue(prop) !== hidden) throw new Error('SCREENSHOT_MASK_FAILED');
  }

  function visit(root: Document | ShadowRoot) {
    const doc = root.ownerDocument ?? root as Document;
    let sheet: HTMLStyleElement | undefined;
    const masked: Element[] = [];
    for (const el of root.querySelectorAll('*')) {
      if (el.shadowRoot) visit(el.shadowRoot);
      let maskFrame = false;
      if (el.isConnected && el.matches('iframe,frame')) {
        const frame = el as HTMLIFrameElement;
        let child: Document | null = null;
        try { child = frame.contentDocument; } catch { maskFrame = true; }
        if (child?.documentElement) {
          frames.push([frame, child, child.location?.href]);
          visit(child);
        }
        else if (!maskFrame) {
          const { width, height } = el.getBoundingClientRect();
          maskFrame = el.hasAttribute('src') || (width > 0 && height > 0);
        }
      }
      const input = el.matches('input,textarea');
      const editable = el.matches('[contenteditable=""],[contenteditable="true" i],[contenteditable="plaintext-only" i]');
      const leaf = !el.childElementCount && !el.matches('script,style,title');
      const image = el.matches('img,svg') && ['alt', 'aria-label', 'title', 'src'].some(name => sensitive(attr(el, name)));
      const canvas = el.matches('canvas') && (() => {
        const { width, height } = el.getBoundingClientRect();
        const css = getComputedStyle(el);
        return width > 0 && height > 0 && css.visibility === 'visible' && Number(css.opacity) > 0;
      })();
      if (!maskFrame && !image && !canvas && !el.matches(password) && !((input || editable) && named(el))) {
        const value = input ? (el as HTMLInputElement | HTMLTextAreaElement).value
          : editable || leaf || el.matches('td,th,[role="cell"],[role="gridcell"]') ? el.textContent ?? '' : '';
        if (!value || !privateValue(value)) continue;
      }
      if (!sheet) {
        const style = sheet = doc.createElement('style');
        style.textContent = `[${mark}]{${important('transition-property:none', 'opacity:0', 'visibility:hidden')}}`;
        undo.push(() => style.remove());
        ('documentElement' in root ? root.head ?? root.documentElement : root).append(style);
      }
      const prev = el.getAttribute(mark);
      undo.push(() => prev === null ? el.removeAttribute(mark) : el.setAttribute(mark, prev));
      el.setAttribute(mark, '');
      masked.push(el);
    }

    // CSP or an existing important declaration can prevent the temporary rule from taking effect.
    for (const el of masked) {
      const css = getComputedStyle(el);
      const contents = css.display === 'contents';
      const prop = contents ? 'visibility' : 'opacity';
      const hidden = contents ? 'hidden' : '0';
      if (css.getPropertyValue(prop) === hidden) continue;
      setHidden(el, prop, hidden);
    }
    count += masked.length;
  }

  function annotatable(el: Element): boolean {
    if (!el.isConnected || el.ownerDocument !== document) return false;
    for (let node: Element | null = el; node; node = node.parentElement ?? (node.getRootNode() as ShadowRoot).host ?? null) {
      if (node.getAttributeNames().some(name => name.startsWith('data-browsen-mask-')) || named(node)
        || node.matches(password)) return false;
    }
    const text = el.textContent ?? '';
    const { value } = el as HTMLInputElement;
    if (sensitive(text) || (typeof value === 'string' && privateValue(value)) || privateValue(attr(el, 'href'))) return false;
    const { visibility } = getComputedStyle(el);
    return visibility !== 'hidden' && visibility !== 'collapse';
  }

  const vw = Number(document.documentElement?.clientWidth || (typeof innerWidth === 'number' ? innerWidth : 0)) || 0;
  const vh = Number(document.documentElement?.clientHeight || (typeof innerHeight === 'number' ? innerHeight : 0)) || 0;
  const sx = typeof scrollX === 'number' ? scrollX : 0;
  const sy = typeof scrollY === 'number' ? scrollY : 0;
  const dpr = typeof devicePixelRatio === 'number' && Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;

  function annotate(): number {
    if (!nodes.length) return 0;
    const overlay = document.createElement('div');
    overlay.setAttribute('aria-hidden', 'true');
    const absolute = important('all:initial', 'position:absolute', 'pointer-events:none') + ';';
    overlay.style.cssText = absolute + important(
      'left:0', 'top:0', 'width:0', 'height:0', 'z-index:2147483647',
    );
    const badges = overlay.attachShadow({ mode: 'closed' });
    undo.push(() => overlay.remove());
    document.documentElement.append(overlay);
    const origin = overlay.getBoundingClientRect();
    const fontPx = maxWidth && vw > maxWidth ? Math.min(22, Math.max(11, Math.round(11 * vw / maxWidth))) : 11;

    let annotated = 0;
    for (const [index, node] of nodes.entries()) {
      const ref = refs[index];
      if (!ref || !/^e\d+$/.test(ref) || node.nodeType !== 1 || !annotatable(node as Element)) continue;
      const { left, top, width, height } = (node as Element).getBoundingClientRect();
      if (width <= 0 || height <= 0) continue;
      const badge = document.createElement('span');
      badge.style.cssText = absolute + important(
        'padding:1px 3px', 'border-radius:3px', 'color:white', 'background:#143d9c',
        `font: bold ${fontPx}px/1.3 monospace`, 'white-space:nowrap', `left:${left - origin.left}px`, `top:${top - origin.top}px`,
      );
      badge.textContent = ref;
      badges.append(badge);
      annotated++;
    }
    if (!annotated) overlay.remove();
    return annotated;
  }

  try {
    if (mask) visit(document);
    for (const node of nodes.splice(refs.length, closedCount)) {
      if (node.nodeType !== 1 || !node.isConnected) throw new Error('SCREENSHOT_MASK_FAILED');
      const el = node as Element;
      if (getComputedStyle(el).display === 'contents') setHidden(el, 'display', 'none');
      else setHidden(el, 'opacity', '0');
      const previous = el.getAttribute(mark);
      undo.push(() => previous === null ? el.removeAttribute(mark) : el.setAttribute(mark, previous));
      el.setAttribute(mark, '');
      count++;
    }
    return { count, annotatedCount: annotate(), url: location.href, ...(vw > 0 && vh > 0 ? { vw, vh, sx, sy, dpr } : {}) };
  } catch (error) {
    restore();
    throw error;
  }
}
const DECORATE_FN = pageFunction(decoratePage, secretNameSource(), screenshotValueSource());

/**
 * Chrome on Windows stops painting a background tab whose window is covered, so a capture waits forever for a frame.
 * A tiny screencast keeps the tab painting for the length of the capture without activating anything.
 */
async function whilePainting<T>(root: TabSession['root'], work: () => Promise<T>): Promise<T> {
  const ack = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (method !== 'Page.screencastFrame' || source.tabId !== root.tabId || source.sessionId) return;
    void send(root, 'Page.screencastFrameAck', { sessionId: (params as { sessionId?: number }).sessionId }).catch(() => undefined);
  };
  chrome.debugger.onEvent.addListener(ack);
  try {
    await send(root, 'Page.startScreencast', { format: 'jpeg', quality: 10, maxWidth: 32, maxHeight: 32 }).catch(() => undefined);
    return await work();
  } finally {
    await send(root, 'Page.stopScreencast').catch(() => undefined);
    chrome.debugger.onEvent.removeListener(ack);
  }
}

function frameSignature(tree: Awaited<ReturnType<typeof frameTree>>): string {
  return tree.childFrames?.map(child => {
    const { id, loaderId } = child.frame as { id: string; loaderId?: string };
    return id + ':' + loaderId + ',' + frameSignature(child);
  }).join('') ?? '';
}

async function elementClip(session: TabSession, ref: string): Promise<Clip> {
  const element = lookupRef(session.tabId, ref);
  if (element.frameKey !== '') throw new Error('CROSS_ORIGIN_CLIP_UNSUPPORTED');
  const target = session.root;
  const params = { backendNodeId: element.backendNodeId };
  const invisible = () => new Error('ELEMENT_NOT_VISIBLE');
  let quad: number[] | undefined;
  try {
    await send(target, 'DOM.scrollIntoViewIfNeeded', params);
    session.check();
    const { model } = await send<{ model?: { border: number[] } }>(target, 'DOM.getBoxModel', params);
    quad = model?.border;
  } catch {
    session.check();
    throw invisible();
  }
  if (quad?.length !== 8 || !quad.every(Number.isFinite)) throw invisible();
  const xs = quad.filter((_, index) => index % 2 === 0);
  const ys = quad.filter((_, index) => index % 2 === 1);
  const x = Math.min(...xs), y = Math.min(...ys);
  const width = Math.max(...xs) - x, height = Math.max(...ys) - y;
  if (width <= 0 || height <= 0) throw invisible();
  session.check();
  // The box is viewport-relative; the screenshot clip is document-relative.
  const { cssVisualViewport: { pageX, pageY } } = await send<Layout>(target, 'Page.getLayoutMetrics');
  return { x: x + pageX, y: y + pageY, width, height, scale: 1 };
}

export async function captureTabScreenshot(session: TabSession, options: ScreenshotOptions = {}): Promise<ScreenshotResult> {
  session.check();
  const { root, tabId, signal } = session;
  const frameId = await interruptible(signal, () => trackLoading(session));
  const navSeq = session.navSeq;
  const changed = () => { throw new Error('DOCUMENT_CHANGED'); };
  function checkDocument() {
    session.check();
    if (session.navSeq !== navSeq) changed();
  }
  async function run<T>(work: () => Promise<T>): Promise<T> {
    checkDocument();
    const result = await interruptible(signal, work);
    checkDocument();
    return result;
  }
  const { find } = options;
  const ref = options.ref ?? (find && await run(() => findElement(session, find)));
  let clip: Clip | undefined;
  let clipped = ref !== undefined;
  if (ref !== undefined) clip = await run(() => elementClip(session, ref));
  else if (options.fullPage) {
    const { cssContentSize } = await run(() => send<Layout>(root, 'Page.getLayoutMetrics'));
    const width = Math.min(cssContentSize.width, MAX_FULLPAGE_AREA);
    const height = Math.min(cssContentSize.height, Math.max(1, Math.floor(MAX_FULLPAGE_AREA / Math.max(1, width))));
    clipped = width < cssContentSize.width || height < cssContentSize.height;
    clip = { ...cssContentSize, width, height, scale: 1 };
  }
  const mask = options.maskSensitive !== false;
  const annotate = options.annotate === true;
  const rawMaxWidth = options.maxWidth;
  const maxWidth = rawMaxWidth === 0 ? 0
    : typeof rawMaxWidth === 'number' && Number.isFinite(rawMaxWidth) ? clampNumber(Math.round(rawMaxWidth), 320, 4096) : 800;
  let beyondViewport = clip !== undefined;
  const attribute = mask || annotate ? `data-browsen-mask-${crypto.randomUUID()}` : undefined;
  let nodeRefs = annotate ? listTabRefs(tabId) : [];
  if (annotate && !nodeRefs.length) {
    await run(() => readPageTree(session, 20_000));
    nodeRefs = listTabRefs(tabId);
  }
  let world: number | undefined;
  let objectGroup: string | undefined;
  let url: unknown;
  let format = options.format ?? 'webp';
  let maskedCount = 0;
  let annotatedCount = 0;
  let data = '';
  let downgraded = false;
  let trimmed = false;
  let view: Partial<DecoratedPage> | undefined;
  let used = 75;

  const signature = async () => frameSignature(await run(() => frameTree(root)));
  const before = attribute ? await signature() : undefined;
  async function checkFrames() {
    if (before !== undefined && before !== await signature()) changed();
  }
  async function capture(quality: number): Promise<string> {
    await checkFrames();
    const result = await run(() =>
      send<{ data: string }>(root, 'Page.captureScreenshot', {
        format, fromSurface: true, ...(format === 'png' ? {} : { quality }),
        ...(clip ? { clip, ...(beyondViewport ? { captureBeyondViewport: true } : {}) } : {}),
      }));
    await checkFrames();
    return result.data;
  }

  try {
    if (attribute) {
      world = await run(() => isolatedWorld(root, frameId));
      if (!world) throw new Error('SCREENSHOT_MASK_FAILED');
      const candidates = nodeRefs.filter(ref => !ref.frameKey && (!ref.frameId || ref.frameId === frameId)).slice(0, 60);
      const hosts = mask ? closedHosts((await run(() =>
        send<{ root?: DocumentNode } | undefined>(root, 'DOM.getDocument', { depth: -1, pierce: true })
          .catch(() => { throw new Error('SCREENSHOT_MASK_FAILED'); })
      ))?.root) : [];
      if (candidates.length || hosts.length) objectGroup = attribute;
      const resolved = await run(() => Promise.all(candidates.map(async ({ ref, backendNodeId }) => {
        const objectId = await domObject(root, backendNodeId, world!, objectGroup).catch(() => undefined);
        if (objectId) return { ref, objectId };
      })));
      const nodes = resolved.filter(node => node !== undefined);
      const closed = await run(() => Promise.all(hosts.map(async backendNodeId => {
        const objectId = await domObject(root, backendNodeId, world!, objectGroup).catch(() => undefined);
        if (!objectId) throw new Error('SCREENSHOT_MASK_FAILED');
        return { objectId };
      })));
      const config: Decorations = { attribute, mask, refs: nodes.map(node => node.ref),
        ...(closed.length ? { closedCount: closed.length } : {}),
        ...(!clip && maxWidth > 0 ? { maxWidth } : {}) };
      const { result } = await run(() => callPage<DecoratedPage>(root, { executionContextId: world! }, DECORATE_FN,
        [{ value: config }, ...nodes.map(({ objectId }) => ({ objectId })), ...closed]));
      const decorated = result?.value;
      if (typeof decorated?.url !== 'string') throw new Error('SCREENSHOT_MASK_FAILED');
      maskedCount = decorated.count;
      annotatedCount = decorated.annotatedCount;
      url = decorated.url;
      view = decorated;
    } else {
      view = await run(() => evaluate(root, VIEW_EXPRESSION)) as DecoratedPage | undefined;
      url = view?.url;
    }
    // Viewport captures honour maxWidth with or without masking, counting devicePixelRatio.
    const pxWidth = (view?.vw ?? 0) * (view?.dpr ?? 1);
    if (!clip && maxWidth > 0 && view?.vw && view.vh && pxWidth > maxWidth) {
      clip = { x: view.sx ?? 0, y: view.sy ?? 0, width: view.vw, height: view.vh, scale: maxWidth / pxWidth };
    }
    const quality = Math.round(options.quality ?? 75);
    await whilePainting(root, async () => {
      for (const attempt of [Number.isNaN(quality) ? 75 : clampNumber(quality, 10, 100), 55, 30]) {
        used = attempt;
        data = await capture(attempt);
        if (data.length <= MAX_BASE64) break;
        format = 'webp';
        downgraded = true;
      }
    });
    if (data.length > MAX_BASE64) throw new Error('SCREENSHOT_TOO_LARGE');
  } finally {
    if (attribute && world) {
      // The timeout is independent of request cancellation so the mask can still be removed.
      const restore = interruptible(AbortSignal.timeout(2_000),
        () => evaluate(root, `globalThis[${JSON.stringify(attribute)}]?.()`, world)).catch(() => undefined);
      if (objectGroup) void send(root, 'Runtime.releaseObjectGroup', { objectGroup }).catch(() => undefined);
      if (await restore !== url && typeof url === 'string') {
        session.check();
        changed();
      }
    }
  }
  checkDocument();
  // Blank margins cost image tokens and carry nothing. The crop works on the captured pixels only.
  if (ref === undefined && !options.fullPage) {
    const cropped = await interruptible(signal, () => trimImage(data, `image/${format}`, used)).catch(error => {
      if (signal?.aborted) throw error;
      return undefined;
    });
    if (cropped && cropped.length <= MAX_BASE64) {
      data = cropped;
      trimmed = true;
    }
  }

  return {
    url: redactUrl(typeof url === 'string' ? url : ''), mimeType: `image/${format}`, data,
    bytes: Math.floor(data.length * 3 / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0),
    maskedCount, ...(annotate ? { annotatedCount } : {}),
    ...(clipped ? { clipped: true } : {}), ...(downgraded ? { downgraded: true } : {}),
    ...(trimmed ? { trimmed: true } : {}),
  };
}
