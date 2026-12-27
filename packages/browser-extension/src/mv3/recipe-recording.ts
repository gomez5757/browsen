import { isWeb } from './protocol.js';
import { all, bindWorld, checkContext, evaluate, fail, frameTree, holdTab, isolatedWorld, jParse, jStr, mp, now, offDebugger, onDebugger, pageCall, PG_DL, quiet, releaseTab, res, RT_BIND, RT_EVAL, send, sendQ, unbindWorld, uuid, type LiveExecContext } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { secretNameSource } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

type Capture = { url: string; steps: object[]; recipeId?: unknown; description?: unknown; labels?: unknown[] };
type Recording = { o: string; c: Capture; l: number; r: Promise<void>; k: () => Promise<void>; n: (url: string, how: string, same?: boolean) => void; x?: Promise<void> };
const recordings = mp<number, Recording>(), WORLD = 'browsen-recipe';

export const recordingActive = (tabId: number) => { const r = recordings.get(tabId); return !!r && !r.x; };
export const activeRecording = () => {
  for (const [tabId, r] of recordings) if (!r.x) return { tabId, origin: r.o, count: r.l };
  return null;
};
export const finishRecording = async (tabId: number): Promise<boolean> => {
  const r = recordings.get(tabId);
  if (!r || r.x) return false;
  await seal(r);
  return true;
};
export const recordingNavigation = (tabId: number, url: string, how = '', same?: boolean) => { const r = recordings.get(tabId); if (r && !r.x) r.n(url, how, same); };
const seal = (r: Recording) => r.x ??= quiet(r.r).then(r.k);

export function discardRecording(tabId: number): Promise<void> | undefined {
  const r = recordings.get(tabId);
  return r && seal(r).finally(() => { if (recordings.get(tabId) === r) recordings.delete(tabId); });
}

export const discardRecordings = () => all(Array.from(recordings.keys(), discardRecording));

export async function startRecording(tabId: number, rawUrl: string, args: Record<string, unknown>, ctx: LiveExecContext): Promise<{ status: string }> {
  await recordings.get(tabId)?.x;
  if (recordingActive(tabId)) fail('RECORDING_ACTIVE');
  const url = redactUrl(rawUrl);
  if (!isWeb(url)) fail('INVALID_URL');
  const origin = new URL(url).origin;
  checkContext(ctx);
  const root = { tabId }, binding = '__recipe' + uuid().replaceAll('-', '');
  const source = `(${await pageScript(5)})(5,${jStr(binding)},${jStr(origin)},${secretNameSource()});`;
  const capture: Capture = { url, steps: [], recipeId: args.recipeId, description: args.description };
  let owned: boolean | undefined, script: string | undefined, afterSecret = false, initial: unknown, lastFill = '';
  const values: Record<string, unknown> = {};
  const heading = async () => evaluate(root, pageCall(await pageScript('pageHeading'), Object.values(values).flat())).catch(() => null);
  // What each movement means is worked out in the daemon (recipes/recorder.ts): the service worker has no room for it.
  const append = (step: Record<string, unknown>) => {
    if (step.do === 'fill') {
      const k = jStr(step.find);
      if (k !== lastFill) { rec.l++; lastFill = k; }
    } else {
      lastFill = '';
      if (step.do !== 'nav') rec.l++;
    }
    if (capture.steps.push({ ...step, at: now() }) === 300) void seal(rec);
  };
  const onEvent = (t: chrome.debugger.DebuggerSession, m: string, params?: object) => {
    if (t.tabId !== tabId || t.sessionId || rec.x) return;
    if (m === PG_DL) append({ do: 'download' });
    if (m !== RT_BIND) return;
    const p = params as { name?: string; payload?: string; executionContextId?: number } | undefined;
    if (p?.name !== binding || !p.payload) return;
    if (p.payload === 'stop') { void seal(rec); return; }
    if (p.payload === 'init') { if (rec.l) void sendQ(root, RT_EVAL, { expression: pageCall(`(n)=>globalThis.${binding}N?.(n)`, rec.l), contextId: p.executionContextId }); return; }
    if (p.payload === 'restore') { void sendQ(root, RT_EVAL, { expression: source, contextId: p.executionContextId }); return; }
    try {
      const { typed, ...ev } = jParse(p.payload);
      if (typed) values[jStr(ev)] = typed;
      afterSecret ||= ev.secret === true;
      append(ev);
    } catch { /* ignore */ }
  };
  const rec: Recording = {
    o: origin, c: capture, l: 0, r: res(),
    n(next, how, same) {
      if (!next.startsWith(origin + '/')) { void seal(rec); return; }
      append({ do: 'nav', url: redactUrl(afterSecret ? next.split(/[?#]/, 1)[0]! : next), how, same });
    },
    async k() {
      offDebugger(onEvent);
      if (owned === undefined) return;
      await unbindWorld(root, binding, script);
      try {
        const { frame } = await frameTree(root), contextId = await isolatedWorld(root, frame.id, WORLD);
        if (!afterSecret && frame.url.startsWith(origin + '/')) capture.labels = [initial, await heading()];
        await send(root, RT_EVAL, { contextId, expression: `globalThis.${binding}Stop?.('')` });
      } catch { /* gone */ }
      await releaseTab(tabId, owned);
    },
  };
  recordings.set(tabId, rec);
  rec.r = (async () => {
    owned = await holdTab(tabId);
    initial = await heading();
    checkContext(ctx);
    if (rec.x) fail('RECORDING_ENDED');
    onDebugger(onEvent);
    script = await bindWorld(root, WORLD, binding, source);
    checkContext(ctx);
  })();
  try { await rec.r; } catch { await discardRecording(tabId); checkContext(ctx); fail('RECORDING_UNAVAILABLE'); }
  return { status: 'recording' };
}

export async function stopRecording(tabId: number): Promise<Capture> {
  const r = recordings.get(tabId) ?? fail('RECORDING_NOT_FOUND');
  try { await seal(r); } finally { if (recordings.get(tabId) === r) recordings.delete(tabId); }
  return r.c;
}
