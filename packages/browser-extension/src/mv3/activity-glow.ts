import { all, layoutMetrics, mp, nop, res, round, send, stopTimer, timer } from './cdp-session.js';

type Glow = { c: Promise<unknown>; i?: ReturnType<typeof setTimeout>; m?: ReturnType<typeof setTimeout> };
const LINE = { r: 34, g: 197, b: 94, a: 0.85 }, FILL = { r: 34, g: 197, b: 94, a: 0.22 }, CLEAR = { r: 0, g: 0, b: 0, a: 0 };
const OV = 'Overlay.', HL = OV + 'highlightRect', HIDE = OV + 'hideHighlight';
let enabled = true;
const glows = mp<number, Glow>();

export function setActivityGlow(on: boolean): void { enabled = on; }
const cmd = (tabId: number, m: string, p?: Record<string, unknown>) => send({ tabId }, m, p);
const queue = (g: Glow, work: () => Promise<unknown>): Promise<void> => (g.c = g.c.then(work).catch(nop)).then(nop);

async function drawFrame(tabId: number): Promise<void> {
  const vp = (await layoutMetrics<{ cssLayoutViewport?: { clientWidth: number; clientHeight: number } }>({ tabId }))?.cssLayoutViewport;
  if (vp) await cmd(tabId, HL, { x: 0, y: 0, width: vp.clientWidth, height: vp.clientHeight, color: CLEAR, outlineColor: LINE });
}

export function glowStart(tabId: number): void {
  if (!enabled) return;
  let g = glows.get(tabId);
  if (g) { stopTimer(g.i); delete g.i; }
  else { glows.set(tabId, g = { c: res() }); void queue(g, () => all([cmd(tabId, 'DOM.enable'), cmd(tabId, OV + 'enable')])); }
  void queue(g, () => drawFrame(tabId));
}

export function glowEnd(tabId: number): void {
  const g = glows.get(tabId);
  if (!g) return;
  stopTimer(g.i);
  g.i = timer(() => {
    if (glows.get(tabId) !== g) return;
    stopTimer(g.m); glows.delete(tabId);
    void queue(g, () => all([cmd(tabId, HIDE), cmd(tabId, OV + 'disable')]));
  }, 2500);
}

export function glowMark(tabId: number, x: number, y: number): void {
  const g = glows.get(tabId);
  if (!g) return;
  stopTimer(g.m);
  void queue(g, () => cmd(tabId, HL, { x: round(x - 9), y: round(y - 9), width: 18, height: 18, color: FILL, outlineColor: LINE }));
  g.m = timer(() => { if (glows.get(tabId) === g) void queue(g, () => drawFrame(tabId)); }, 450);
}

export async function withoutGlow<T>(tabId: number, work: () => Promise<T>): Promise<T> {
  const g = glows.get(tabId);
  if (!g) return work();
  stopTimer(g.m);
  await queue(g, () => cmd(tabId, HIDE));
  try { return await work(); } finally { if (glows.get(tabId) === g) void queue(g, () => drawFrame(tabId)); }
}

export function glowForget(tabId: number): void {
  const g = glows.get(tabId);
  if (g) { stopTimer(g.i); stopTimer(g.m); glows.delete(tabId); }
}
