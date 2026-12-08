import { checkContext, evaluate, frameTree, holdTab, isolatedWorld, releaseTab, send, type LiveExecContext } from './cdp-session.js';
import { recipePage, recordingName, recordingRole } from './recipe-page.js';
import { secretNameSource } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

type Capture = {
  url: string;
  steps: object[];
  recipeId?: unknown;
  description?: unknown;
  labels?: unknown[];
};
type Recording = {
  capture: Capture;
  ready: Promise<void>;
  close: () => Promise<void>;
  navigate: (url: string) => void;
  closing?: Promise<void>;
};
const recordings = new Map<number, Recording>();
const WORLD = 'browsen-recipe';

export function recordingActive(tabId: number): boolean {
  const recording = recordings.get(tabId);
  return !!recording && !recording.closing;
}

export function recordingNavigation(tabId: number, url: string): void {
  const recording = recordings.get(tabId);
  if (recording && !recording.closing) recording.navigate(url);
}

function seal(recording: Recording): Promise<void> {
  return recording.closing ??= recording.ready.catch(() => undefined).then(recording.close);
}

export function discardRecording(tabId: number): Promise<void> | undefined {
  const recording = recordings.get(tabId);
  if (!recording) return;
  // Keep the reservation until cleanup has released its debugger hold.
  return seal(recording).finally(() => {
    if (recordings.get(tabId) === recording) recordings.delete(tabId);
  });
}

export const discardRecordings = () => Promise.all(Array.from(recordings.keys(), discardRecording));

export async function startRecording(
  tabId: number, rawUrl: string, args: Record<string, unknown>, ctx: LiveExecContext,
): Promise<{ status: string }> {
  await recordings.get(tabId)?.closing;
  if (recordingActive(tabId)) throw new Error('RECORDING_ACTIVE');
  const url = redactUrl(rawUrl);
  if (!/^https?:\/\//i.test(url)) throw new Error('INVALID_URL');
  const origin = new URL(url).origin;
  checkContext(ctx);

  const root = { tabId };
  const binding = '__recipe' + crypto.randomUUID().replaceAll('-', '');
  const source = `(${recipePage})(${JSON.stringify(binding)},${JSON.stringify(origin)},${recordingRole},${recordingName},${secretNameSource()});`;
  const capture: Capture = { url, steps: [], recipeId: args.recipeId, description: args.description };
  let owned: boolean | undefined;
  let script: string | undefined;
  let afterSecret = false;
  const heading = () => evaluate(root, "[document.querySelector('h1,[role=heading][aria-level=1]')?.innerText,document.title].map(s=>s?.trim().slice(0,500)||'')")
    .catch(() => null);
  let initial: unknown;
  const append = (step: object) => {
    if (capture.steps.push(step) === 50) void seal(recording);
  };
  const onEvent = (target: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (target.tabId !== tabId || target.sessionId || recording.closing || method !== 'Runtime.bindingCalled') return;
    const p = params as { name?: string; payload?: string; executionContextId?: number } | undefined;
    if (p?.name !== binding || !p.payload) return;
    if (p.payload === 'stop') { void seal(recording); return; }
    if (p.payload === 'restore') {
      void send(root, 'Runtime.evaluate', { expression: source, contextId: p.executionContextId }).catch(() => undefined);
      return;
    }
    try {
      const event = JSON.parse(p.payload);
      afterSecret ||= event.secret === true;
      append(event);
    } catch { /* Ignore incomplete binding messages during navigation. */ }
  };
  const recording: Recording = {
    capture,
    ready: Promise.resolve(),
    navigate(next) {
      if (!next.startsWith(origin + '/')) {
        void seal(recording);
        return;
      }
      // GET submissions and client-side routes can echo a secret under an arbitrary query key.
      append({ do: 'goto', url: redactUrl(afterSecret ? next.split(/[?#]/, 1)[0]! : next) });
    },
    async close() {
      chrome.debugger.onEvent.removeListener(onEvent);
      if (owned === undefined) return;
      if (script) await send(root, 'Page.removeScriptToEvaluateOnNewDocument', { identifier: script }).catch(() => undefined);
      try {
        const { frame } = await frameTree(root);
        const contextId = await isolatedWorld(root, frame.id, WORLD);
        if (!afterSecret && frame.url.startsWith(origin + '/')) capture.labels = [initial, await heading()];
        await send(root, 'Runtime.evaluate', { contextId, expression: `globalThis.${binding}Stop?.('')` });
      } catch { /* The tab or execution context may already be gone. */ }
      await send(root, 'Runtime.removeBinding', { name: binding }).catch(() => undefined);
      await releaseTab(tabId, owned);
    },
  };
  recordings.set(tabId, recording);
  recording.ready = (async () => {
    owned = await holdTab(tabId);
    initial = await heading();
    checkContext(ctx);
    if (recording.closing) throw new Error('RECORDING_ENDED');
    chrome.debugger.onEvent.addListener(onEvent);
    await send(root, 'Runtime.enable');
    await send(root, 'Runtime.addBinding', { name: binding, executionContextName: WORLD });
    ({ identifier: script } = await send<{ identifier: string }>(root, 'Page.addScriptToEvaluateOnNewDocument', {
      source, worldName: WORLD, runImmediately: true,
    }));
    checkContext(ctx);
  })();
  try { await recording.ready; } catch {
    await discardRecording(tabId);
    checkContext(ctx);
    throw new Error('RECORDING_UNAVAILABLE');
  }
  return { status: 'recording' };
}

export async function stopRecording(tabId: number): Promise<Capture> {
  const recording = recordings.get(tabId);
  if (!recording) throw new Error('RECORDING_NOT_FOUND');
  await seal(recording);
  return recording.capture;
}
