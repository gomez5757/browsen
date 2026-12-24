import { E_UNSUP, cDbg, errStr, fail, interruptible, isFin, min, mp, nop, offDebugger, onAbort, onDebugger, quiet, send, sendQ, sleep, type TabSession, unsupported } from './cdp-session.js';

type Heap = { usedSize: number; totalSize: number };
type Range = { styleSheetId: string; startOffset: number; endOffset: number; used: boolean };
type Usage = {
  heap?: { before: Heap; after: Heap; deltaBytes: number };
  cssCoverage?: { sheets: { styleSheetId: string; length?: number }[]; ranges: Range[]; truncated: boolean };
};

export async function measureUsage(s: TabSession, heap: boolean, css: boolean, ms: number): Promise<Usage> {
  return captureUsage(s, heap, css, ms);
}

export async function withCssCoverage<T extends object>(s: TabSession, work: () => Promise<T>) {
  let value: T | undefined;
  const performance = await captureUsage(s, false, true, 0, async () => { value = await work(); }).catch((e: unknown) => {
    if (!value) throw e;
    // Keep completed actions and diagnostics even when CDP cannot return coverage.
    const code = errStr(e);
    return { cssCoverageError: /^(TARGET_LOST|UNSUPPORTED_CAPABILITY)$/.test(code) ? code : 'CSS_COVERAGE_FAILED' };
  });
  return { ...value!, performance };
}

async function captureUsage(s: TabSession, heap: boolean, css: boolean, ms: number, work?: () => Promise<void>): Promise<Usage> {
  const result: Usage = {}, ctrl = new AbortController(), { signal } = ctrl;
  const abort = () => ctrl.abort(), off = onAbort(s.signal, abort);
  let lost = false, tracking = false, truncated = false, doingWork = false;
  const detach = (t: chrome.debugger.Debuggee) => {
    if (t.tabId === s.tabId) { lost = true; abort(); }
  };
  const sheets = mp<string, { styleSheetId: string; length?: number }>();
  function include(styleSheetId: string, length?: number) {
    if (typeof styleSheetId !== 'string' || !/^[\w.-]{1,64}$/.test(styleSheetId) || (!sheets.has(styleSheetId) && sheets.size >= 64)) {
      truncated = true;
      return false;
    }
    if (!sheets.has(styleSheetId) || isFin(length)) sheets.set(styleSheetId, { styleSheetId, ...(isFin(length) && { length: length! }) });
    return true;
  }
  const listener = (src: TabSession['root'], method: string, params?: object) => {
    if (src.tabId !== s.tabId || src.sessionId !== s.root.sessionId || method !== 'CSS.styleSheetAdded') return;
    const header = (params as { header?: { styleSheetId: string; length?: number } } | undefined)?.header;
    if (header) include(header.styleSheetId, header.length);
  };
  const run = <T>(fn: () => Promise<T>, limit = 2000) => {
    signal.throwIfAborted();
    s.check();
    return interruptible(signal, fn, { left: () => min(s.left(), limit), stop: nop });
  };
  const command = <T>(method: string) => run(() => send<T>(s.root, method));
  const sample = async () => {
    // Chrome refuses Runtime.getHeapUsage to extensions.
    await command('Performance.enable');
    const { metrics } = await command<{ metrics: { name: string; value: number }[] }>('Performance.getMetrics').finally(() => sendQ(s.root, 'Performance.disable'));
    const size = (name: string) => metrics.find(m => m.name === `JSHeap${name}Size`)?.value ?? NaN;
    const usedSize = size('Used'), totalSize = size('Total');
    if (!isFin(usedSize) || !isFin(totalSize)) fail(E_UNSUP);
    return { usedSize, totalSize };
  };
  const stop = 'CSS.stopRuleUsageTracking';
  cDbg().onDetach?.addListener(detach);
  try {
    if (css) {
      onDebugger(listener);
      await command('DOM.enable');
      await command('CSS.enable');
      tracking = true;
      await command('CSS.startRuleUsageTracking');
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
        if (include(styleSheetId) && isFin(startOffset) && isFin(endOffset) && typeof used === 'boolean') {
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
    cDbg().onDetach?.removeListener(detach);
    if (css) {
      offDebugger(listener);
      // Queue teardown in CDP order even when the caller's signal has already fired.
      const cleanup = [tracking && sendQ(s.root, stop), sendQ(s.root, 'CSS.disable'), sendQ(s.root, 'DOM.disable')];
      await quiet(interruptible(undefined, () => Promise.all(cleanup), { left: () => 1000, stop: nop }));
    }
  }
}
