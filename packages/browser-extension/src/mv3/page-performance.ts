import { errMsg, all, assign, clamp, E_DEADLINE, evaluate, fail, frameTree, fromEntries, interruptible, isErr, isFin, isolatedWorld, min, mp, nop, offDebugger, onDebugger, pageCall, pageFunction, PF_DIS, PF_EN, PF_MET, pr, quiet, send, sendQ, sleep, st, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { measureUsage } from './coverage.js';
import { redactSensitiveText } from './redact-sensitive.js';
import { redactUrl } from './urls.js';
import { getSwRules } from './sw-rules.js';
import type { auditAccessibility, readVitals } from '../page/performance.js';

type Vitals = Awaited<ReturnType<typeof readVitals>>;
type AccessibilityAudit = ReturnType<typeof auditAccessibility>;
type Category = 'scripting' | 'rendering' | 'painting' | 'other';
type TraceSummary = { categoryMs: Record<Category, number>; longTasks: { durationMs: number; scriptUrl?: string }[]; truncated: boolean };
type TraceEvent = {
  name: string; ph: string; pid: number; tid: number; ts: number; dur?: number;
  args?: { name?: string; data?: { url?: string; scriptName?: string; frame?: string; frames?: { frame: string; processId?: number }[] } };
};
type PerformanceOptions = { vitals?: boolean; metrics?: boolean; traceMs?: number; listenMs?: number; heap?: boolean; cssCoverage?: boolean };
type PerformanceResult = Awaited<ReturnType<typeof measureUsage>> & { vitals?: Vitals; vitalsError?: 'VITALS_TIMEOUT'; metrics?: Record<string, number>; trace?: TraceSummary; traceError?: string };

const within = <T>(s: TabSession, run: () => Promise<T>, t = Infinity) => (s.check(), interruptible(s.signal, run, { left: () => min(s.left(), t), stop: nop }));

async function readInPage<T>(s: TabSession, op: 2 | 3 | 4, ...args: unknown[]): Promise<T> {
  const [src, { frame }] = await all([within(s, () => pageScript(op > 3 ? 'summarizeTrace' : op)), within(s, () => frameTree(s.root))]);
  const ctx = await within(s, () => isolatedWorld(s.root, frame.id));
  const res = await within(s, () => evaluate(s.root, pageCall(pageFunction(src, String(op)), ...args), ctx), (op === 2 ? args[0] as number : 0) + 5000);
  s.check();
  return res as T;
}

async function readTrace(s: TabSession, traceMs: number): Promise<TraceSummary> {
  const { root } = s, { frame: { id } } = await within(s, () => frameTree(root));
  const threads = mp<number, number>(), framePids = st<number>();
  const events: { s: number; e: number; n: string; u?: string; p: number; d: number }[] = [];
  let pid: number | undefined, seen = 0, urlChars = 0, truncated = false, finish!: () => void, closed = false, started = false, ending = false;
  const completed = pr<void>(r => { finish = r; });
  const TR = 'Tracing.', listener = (src: TabSession['root'], method: string, params?: object) => {
    if (!started || src.tabId !== s.tabId || src.sessionId !== root.sessionId) return;
    if (method === TR + 'tracingComplete') { truncated ||= (params as { dataLossOccurred?: boolean } | undefined)?.dataLossOccurred === true; finish(); }
    else if (method === TR + 'dataCollected' && !truncated) for (const ev of (params as { value?: TraceEvent[] } | undefined)?.value ?? []) {
      if (++seen > 20_000 || events.length >= 5000 || urlChars >= 128_000) { truncated = true; break; }
      const { name, ph, pid: ep, tid, ts, dur, args } = ev, d = args?.data;
      if (name === 'TracingStartedInBrowser') pid = d?.frames?.find(x => x.frame === id)?.processId;
      else if (name === 'thread_name' && args?.name === 'CrRendererMain') threads.set(ep, tid);
      else if (d?.frame === id) framePids.add(ep);
      if (ph === 'X' && isFin(ts) && isFin(dur) && dur! > 0) {
        const raw = d?.url ?? d?.scriptName, u = raw && raw.length <= 2048 ? redactUrl(raw.split(/[?#]/, 1)[0]!) : '';
        urlChars += u.length;
        events.push({ s: ts, e: ts + dur!, n: name, p: ep, d: tid, ...(u && { u }) });
      }
    }
  };
  const end = () => send(root, TR + 'end'), failT = (code: string) => (e: unknown): never => { s.check(); throw new Error(code, { cause: e }); };
  onDebugger(listener);
  try {
    await within(s, () => send(root, TR + 'start', {
      transferMode: 'ReportEvents', traceConfig: { includedCategories: getSwRules().traceCats },
    }).then(() => { started = true; if (closed) quiet(end()); }), 2000).catch(failT('TRACE_START_FAILED'));
    await within(s, () => sleep(traceMs, s.signal));
    await within(s, () => (ending = true, end()), 2000);
    await within(s, () => completed, 3000).catch(failT('TRACE_TIMEOUT'));
    return await readInPage<TraceSummary | null>(s, 4, events, truncated, pid ?? null, [...threads], [...framePids]) ?? fail('TRACE_TARGET_UNAVAILABLE');
  } finally { closed = true; offDebugger(listener); if (started && !ending) quiet(end()); }
}

export async function readPerformance(s: TabSession, options: PerformanceOptions = {}): Promise<PerformanceResult> {
  s.check();
  const { root } = s, res: PerformanceResult = {}, { listenMs = 350, traceMs, heap, cssCoverage, vitals: wantVitals, metrics: wantMetrics } = options;
  if (traceMs !== undefined && (!isFin(traceMs) || traceMs < 500 || traceMs > 10_000)) fail('INVALID_TRACE_DURATION');
  const usage = heap || cssCoverage, ms = clamp(listenMs, 0, 10_000, 350);
  const selected = wantVitals === true || wantMetrics === true || traceMs !== undefined || usage;
  if (usage) assign(res, await measureUsage(s, !!heap, !!cssCoverage, ms));
  if (wantVitals ?? !selected) {
    try {
      const vitals = await readInPage<Vitals>(s, 2, isFin(listenMs) ? ms : 350);
      const lcp = vitals.lcpElement;
      if (lcp) lcp.text = redactSensitiveText(lcp.text).slice(0, 40);
      res.vitals = vitals;
    } catch (e) {
      s.check();
      if (!isErr(e, E_DEADLINE) || s.left() <= 0) throw e;
      res.vitalsError = 'VITALS_TIMEOUT';
    }
  }
  if (wantMetrics ?? !selected) {
    let enabled = false, closed = false;
    const disable = () => sendQ(root, PF_DIS);
    try {
      await within(s, () => send(root, PF_EN).then(() => { enabled = true; closed && disable(); }), 2000);
      const r = await within(s, () => send<{ metrics: { name: string; value: number }[] }>(root, PF_MET), 2000);
      res.metrics = fromEntries(r.metrics.filter(m => getSwRules().metricNames.has(m.name)).map(m => [m.name, m.value]));
    } finally { closed = true; if (enabled) await quiet(within(s, disable, 1000)); }
  }
  if (traceMs !== undefined) {
    try { res.trace = await readTrace(s, traceMs); } catch (e) {
      s.check();
      const code = errMsg(e);
      res.traceError = /^TRACE_(?:START_FAILED|TIMEOUT|TARGET_UNAVAILABLE)$/.test(code) ? code : 'TRACE_FAILED';
    }
  }
  s.check();
  return res;
}

export async function auditPageAccessibility(s: TabSession, { limit = 5000 }: { limit?: number } = {}): Promise<AccessibilityAudit> {
  const audit = await readInPage<AccessibilityAudit>(s, 3, isFin(limit) ? limit : 5000);
  for (const { examples } of audit.rules) for (const ex of examples) {
    ex.selector = redactSensitiveText(ex.selector).slice(0, 80);
    ex.text = redactSensitiveText(ex.text).slice(0, 40);
  }
  return audit;
}
