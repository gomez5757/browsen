import { all, bindWorld, checkContext, evaluate, fail, frameTree, holdTab, isolatedWorld, jParse, jStr, mp, offDebugger, onDebugger, quiet, releaseTab, res, RT_EVAL, send, sendQ, unbindWorld, uuid, type LiveExecContext } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { secretNameSource } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

type Capture = { url: string; steps: object[]; recipeId?: unknown; description?: unknown; labels?: unknown[] };
type Recording = { c: Capture; r: Promise<void>; k: () => Promise<void>; n: (url: string) => void; x?: Promise<void> };
const recordings = mp<number, Recording>(), WORLD = 'browsen-recipe';

export const recordingActive = (tabId: number) => { const r = recordings.get(tabId); return !!r && !r.x; };
export const recordingNavigation = (tabId: number, url: string) => { const r = recordings.get(tabId); if (r && !r.x) r.n(url); };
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
  if (!/^https?:\/\//i.test(url)) fail('INVALID_URL');
  const origin = new URL(url).origin;
  checkContext(ctx);
  const root = { tabId }, binding = '__recipe' + uuid().replaceAll('-', '');
  const source = `(${await pageScript(5)})(5,${jStr(binding)},${jStr(origin)},${secretNameSource()});`;
  const capture: Capture = { url, steps: [], recipeId: args.recipeId, description: args.description };
  let owned: boolean | undefined, script: string | undefined, afterSecret = false, initial: unknown;
  const heading = () => evaluate(root, "[document.querySelector('h1,[role=heading][aria-level=1]')?.innerText,document.title].map(s=>s?.trim().slice(0,500)||'')").catch(() => null);
  const append = (step: object) => { if (capture.steps.push(step) === 50) void seal(rec); };
  const onEvent = (t: chrome.debugger.DebuggerSession, m: string, params?: object) => {
    if (t.tabId !== tabId || t.sessionId || rec.x || m !== 'Runtime.bindingCalled') return;
    const p = params as { name?: string; payload?: string; executionContextId?: number } | undefined;
    if (p?.name !== binding || !p.payload) return;
    if (p.payload === 'stop') { void seal(rec); return; }
    if (p.payload === 'restore') { void sendQ(root, RT_EVAL, { expression: source, contextId: p.executionContextId }); return; }
    try { const ev = jParse(p.payload); afterSecret ||= ev.secret === true; append(ev); } catch { /* ignore */ }
  };
  const rec: Recording = {
    c: capture, r: res(),
    n(next) {
      if (!next.startsWith(origin + '/')) { void seal(rec); return; }
      append({ do: 'goto', url: redactUrl(afterSecret ? next.split(/[?#]/, 1)[0]! : next) });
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
  await seal(r);
  return r.c;
}
