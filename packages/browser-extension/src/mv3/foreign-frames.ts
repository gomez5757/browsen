import { nop, now, pr, race, stopTimer, tabSession, timer, withTabSession } from './cdp-session.js';
import { sharedOrigin } from './ownership.js';

type Frames = typeof import('../page/frames.js');
/** Runs one of the functions of page/frames.js, which stay out of the worker. Only that packaged file is injected. */
const MISS = '__BROWSEN_NO_FRAMES__';
async function inFrames<K extends keyof Frames>(target: chrome.scripting.InjectionTarget, name: K, ...args: Parameters<Frames[K]>) {
  const { scripting } = chrome, now = { target, injectImmediately: true };
  const first = await scripting.executeScript({
    ...now, args: [name, args as unknown[]],
    func: (n: string, a: unknown[]) => {
      const f = (globalThis as unknown as { __browsenFrames?: Record<string, (...a: unknown[]) => unknown> }).__browsenFrames;
      return f ? f[n]!(...a) : '__BROWSEN_NO_FRAMES__';
    },
  }).catch(() => null);
  if (first?.length && first.every(r => r.result !== MISS)) return first;
  // Chrome reads the file from disk, so a call sent right behind it could arrive first and find nothing.
  await scripting.executeScript({ ...now, files: ['page/frames.js'] }).catch(nop);
  return scripting.executeScript({ ...now, args: [name, args as unknown[]], func: (n: string, a: unknown[]) => (globalThis as unknown as { __browsenFrames?: Record<string, (...a: unknown[]) => unknown> }).__browsenFrames?.[n]!(...a) });
}

export async function guardForeignFrames(tabId: number, frameIds?: number[]): Promise<unknown> {
  // One frame of the list may be gone by now, and then Chrome refuses the whole list.
  return inFrames(frameIds ? { tabId, frameIds } : { tabId, allFrames: true }, 'guardFrames', chrome.runtime.getURL(''))
    .catch(() => frameIds && guardForeignFrames(tabId));
}

const fresh = new Map<number, number[]>();
/** A page with dozens of frames opens them all at once. Guarding them one by one kept the next action waiting for seconds. */
export function guardNewFrame(tabId: number, frameId: number) {
  const waiting = fresh.get(tabId);
  if (waiting) waiting.push(frameId);
  else {
    fresh.set(tabId, [frameId]);
    timer(() => { const ids = fresh.get(tabId); fresh.delete(tabId); void guardForeignFrames(tabId, ids); }, frameId && 50);
  }
}

export async function ask(tabId: number, force: boolean | null, ms: number): Promise<boolean | undefined> {
  let limit: ReturnType<typeof setTimeout> | undefined;
  const hung = pr<null>(r => { limit = timer(() => r(null), ms); });
  try {
    const frames = await race([hung, inFrames({ tabId, allFrames: true }, 'leavePage', force, !!sharedOrigin(tabId))]);
    return frames === null ? undefined : !!frames?.some(f => f.result);
  } catch { return false; } finally { stopTimer(limit); }
}

/** Whether the page would ask before leaving. Chrome shows that question by bringing the tab to the front, so it must never open. */
export async function asksToStay(tabId: number, force: boolean): Promise<boolean> {
  const live = tabSession(tabId), quick = await ask(tabId, force, live ? 1500 : 500);
  if (quick !== undefined || live) return !!quick;
  // Chrome freezes the tabs of a collapsed group, and a frozen page answers nothing until a session wakes it.
  return await withTabSession(tabId, { deadline: now() + 5000 }, () => ask(tabId, force, 1500)).catch(nop) ?? !force;
}
