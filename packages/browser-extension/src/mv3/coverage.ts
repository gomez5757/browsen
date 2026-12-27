import { all, E_UNSUP, isBool, isStr, PF_DIS, PF_EN, PF_MET, cDbg, errStr, fail, interruptible, isFin, min, mp, nop, offDebugger, onAbort, onDebugger, quiet, send, sendQ, sleep, type TabSession, unsupported } from './cdp-session.js';

type Heap = { usedSize: number; totalSize: number };
type Range = { styleSheetId: string; startOffset: number; endOffset: number; used: boolean };
type Usage = {
  heap?: { before: Heap; after: Heap; deltaBytes: number };
  cssCoverage?: { sheets: { styleSheetId: string; length?: number }[]; ranges: Range[]; truncated: boolean };
};

export const measureUsage: (s: TabSession, heap: boolean, css: boolean, ms: number) => Promise<Usage> = captureUsage;

export async function withCssCoverage<T extends object>(s: TabSession, work: () => Promise<T>) {
  let value: T | undefined;
  const performance = await captureUsage(s, false, true, 0, async () => { value = await work(); }).catch((e: unknown) => {
    if (!value) throw e;
    const code = errStr(e);
    return { cssCoverageError: /^(TARGET_LOST|UNSUPPORTED_CAPABILITY)$/.test(code) ? code : 'CSS_COVERAGE_FAILED' };
  });
  return { ...value!, performance };
}

async function captureUsage(s: TabSession, heap: boolean, css: boolean, ms: number, work?: () => Promise<void>): Promise<Usage> {
  const { tabId, root } = s, result: Usage = {}, ctrl = new AbortController(), { signal } = ctrl;
  const abort = () => ctrl.abort(), off = onAbort(s.signal, abort);
  let lost = false, tracking = false, truncated = false, doingWork = false;
  const detach = (t: chrome.debugger.Debuggee) => {
    if (t.tabId === tabId) { lost = true; abort(); }
  };
  const sheets = mp<string, { styleSheetId: string; length?: number }>();
  function include(styleSheetId: string, length?: number) {
    if (!isStr(styleSheetId) || !/^[\w.-]{1,64}$/.test(styleSheetId) || (!sheets.has(styleSheetId) && sheets.size >= 64)) return !(truncated = true);
    if (!sheets.has(styleSheetId) || isFin(length)) sheets.set(styleSheetId, { styleSheetId, ...(isFin(length) && { length: length! }) });
    return true;
  }
  const CSS = 'CSS.', stop = CSS + 'stopRuleUsageTracking';
  const listener = (src: TabSession['root'], method: string, params?: object) => {
    if (src.tabId !== tabId || src.sessionId !== root.sessionId || method !== CSS + 'styleSheetAdded') return;
    const header = (params as { header?: { styleSheetId: string; length?: number } } | undefined)?.header;
    if (header) include(header.styleSheetId, header.length);
  };
  const run = <T>(fn: () => Promise<T>, limit = 2000) => {
    signal.throwIfAborted();
    s.check();
    return interruptible(signal, fn, { left: () => min(s.left(), limit), stop: nop });
  };
  const command = <T>(method: string) => run(() => send<T>(root, method));
  const sample = async () => {
    // Chrome refuses Runtime.getHeapUsage to extensions.
    await command(PF_EN);
    const { metrics } = await command<{ metrics: { name: string; value: number }[] }>(PF_MET).finally(() => sendQ(root, PF_DIS));
    const size = (name: string) => metrics.find(m => m.name === `JSHeap${name}Size`)?.value;
    const usedSize = size('Used'), totalSize = size('Total');
    if (!isFin(usedSize) || !isFin(totalSize)) fail(E_UNSUP);
    return { usedSize: usedSize!, totalSize: totalSize! };
  };
  const onDetach = cDbg().onDetach;
  onDetach?.addListener(detach);
  try {
    if (css) {
      onDebugger(listener);
      await command('DOM.enable');
      await command(CSS + 'enable');
      tracking = true;
      await command(CSS + 'startRuleUsageTracking');
    }
    const before = heap && await sample();
    if (work) {
      doingWork = true;
      await work();
      doingWork = false;
    } else await run(() => sleep(ms, signal), Infinity);
    if (before) {
      const after = await sample();
      result.heap = { before, after, deltaBytes: after.usedSize - before.usedSize };
    }
    if (css) {
      const { ruleUsage } = await command<{ ruleUsage: Range[] }>(stop);
      tracking = false;
      const ranges: Range[] = [];
      for (const { styleSheetId, startOffset, endOffset, used } of ruleUsage) {
        if (ranges.length >= 512) { truncated = true; break; }
        if (include(styleSheetId) && isFin(startOffset) && isFin(endOffset) && isBool(used)) {
          ranges.push({ styleSheetId, startOffset, endOffset, used });
        }
      }
      result.cssCoverage = { sheets: [...sheets.values()], ranges, truncated };
    }
    signal.throwIfAborted();
    return result;
  } catch (e) {
    if (doingWork) throw e;
    s.check();
    if (lost || /detach|not attached|target closed|no tab with/i.test(e as string)) fail('TARGET_LOST');
    if (unsupported(e)) fail(E_UNSUP);
    throw e;
  } finally {
    abort();
    off();
    onDetach?.removeListener(detach);
    if (css) {
      offDebugger(listener);
      // Queue teardown in CDP order even when the caller's signal has already fired.
      await quiet(interruptible(undefined, () => all([tracking && sendQ(root, stop), sendQ(root, CSS + 'disable'), sendQ(root, 'DOM.disable')]), { left: () => 1000, stop: nop }));
    }
  }
}
