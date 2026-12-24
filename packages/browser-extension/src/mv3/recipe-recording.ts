import { isWeb } from './protocol.js';
import { all, bindWorld, checkContext, evaluate, fail, frameTree, holdTab, isolatedWorld, jParse, jStr, mp, now, offDebugger, onDebugger, pageCall, quiet, releaseTab, res, RT_EVAL, send, sendQ, unbindWorld, uuid, type LiveExecContext } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { secretNameSource } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

type Capture = { url: string; steps: object[]; recipeId?: unknown; description?: unknown; labels?: unknown[] };
type Recording = { c: Capture; r: Promise<void>; k: () => Promise<void>; n: (url: string, how: string, same?: boolean) => void; x?: Promise<void> };
const recordings = mp<number, Recording>(), WORLD = 'browsen-recipe';

export const recordingActive = (tabId: number) => { const r = recordings.get(tabId); return !!r && !r.x; };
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
  let owned: boolean | undefined, script: string | undefined, afterSecret = false, acted = 0, moved = true, initial: unknown;
  const trail = [rawUrl];
  const values: Record<string, unknown> = {};
  const heading = async () => evaluate(root, pageCall(await pageScript('pageHeading'), Object.values(values).flat())).catch(() => null);
  const append = (step: object) => { if (capture.steps.push(step) === 50) void seal(rec); };
  const onEvent = (t: chrome.debugger.DebuggerSession, m: string, params?: object) => {
    if (t.tabId !== tabId || t.sessionId || rec.x || m !== 'Runtime.bindingCalled') return;
    const p = params as { name?: string; payload?: string; executionContextId?: number } | undefined;
    if (p?.name !== binding || !p.payload) return;
    if (p.payload === 'stop') { void seal(rec); return; }
    if (p.payload === 'restore') { void sendQ(root, RT_EVAL, { expression: source, contextId: p.executionContextId }); return; }
    try { 
      const { typed, ...ev } = jParse(p.payload), key = jStr(ev), { steps } = capture;
      if (typed) values[key] = typed;
      afterSecret ||= ev.secret === true; acted = now(); moved = false;
      if (ev.do === 'fill') {
        // One field, one step, even if the page reacted to each letter.
        if (jStr(steps.at(-2)) === key && (steps.at(-1) as { do: string }).do === 'wait') steps.pop();
        if (jStr(steps.at(-1)) === key) return;
      }
      append(ev);
    } catch { /* ignore */ }
  };
  const rec: Recording = {
    c: capture, r: res(),
    n(next, how, same) {
      if (!next.startsWith(origin + '/')) { void seal(rec); return; }
      // Going back or typing an address is a step of its own. What a click, a key or a changed field opened opens again when they are replayed, with the values given then.
      const last = (capture.steps.at(-1) as { do?: string } | undefined)?.do ?? '';
      // Only the first move after a click can be its doing: a button of the page may go back too.
      const caused = now() - acted < 5000 && !/bar|typed|mark/.test(how) && !(moved && /back/.test(how)) && last && last !== 'goto', back = /back/.test(how) && trail.at(-2) === next;
      moved = true;
      if (back) trail.pop(); else if (trail.at(-1) !== next) trail.push(next);
      // A view of the same document loads nothing, and may keep the old fields until its data comes.
      if (caused) { if (last !== 'wait') append({ do: 'wait', [same ? 'idle' : 'load']: true }); return; }
      if (back) { append({ do: 'back' }); return; }
      // A page that changes its own address asks for nothing: it may carry what the user is typing.
      if (same && !/bar|back|typed/.test(how)) return;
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
