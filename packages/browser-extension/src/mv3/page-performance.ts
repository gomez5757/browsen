import { errMsg, all, clamp, E_DEADLINE, evaluate, fail, frameTree, fromEntries, interruptible, isErr, isFin, isolatedWorld, min, mp, nop, offDebugger, onDebugger, pageCall, pageFunction, pr, quiet, send, sendQ, sleep, st, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { measureUsage } from './coverage.js';
import { redactSensitiveText } from './redact-sensitive.js';
import { redactUrl } from './urls.js';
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

const metricNames = st('JSHeapUsedSize,Nodes,LayoutCount,RecalcStyleCount,TaskDuration,ScriptDuration,LayoutDuration'.split(','));
async function readTrace(s: TabSession, traceMs: number): Promise<TraceSummary> {
  const { frame } = await within(s, () => frameTree(s.root));
  const threads = mp<number, number>(), framePids = st<number>();
  const events: { s: number; e: number; c: number; t: boolean; u?: string; p: number; d: number }[] = [];
  let pid: number | undefined, seen = 0, urlChars = 0, truncated = false, finish!: () => void, closed = false, started = false, ending = false;
  const completed = pr<void>(r => { finish = r; });
  const listener = (src: TabSession['root'], method: string, params?: object) => {
    if (!started || src.tabId !== s.tabId || src.sessionId !== s.root.sessionId) return;
    if (method === 'Tracing.tracingComplete') { truncated ||= (params as { dataLossOccurred?: boolean } | undefined)?.dataLossOccurred === true; finish(); return; }
    if (method !== 'Tracing.dataCollected' || truncated) return;
    for (const ev of (params as { value?: TraceEvent[] } | undefined)?.value ?? []) {
      if (++seen > 20_000 || events.length >= 5000 || urlChars >= 128_000) { truncated = true; break; }
      const d = ev.args?.data;
      if (ev.name === 'TracingStartedInBrowser') pid = d?.frames?.find(x => x.frame === frame.id)?.processId;
      else if (ev.name === 'thread_name' && ev.args?.name === 'CrRendererMain') threads.set(ev.pid, ev.tid);
      else if (d?.frame === frame.id) framePids.add(ev.pid);
      if (ev.ph === 'X' && isFin(ev.ts) && isFin(ev.dur) && ev.dur! > 0) {
        const c = /^(Paint|Raster|Composite|Commit|Layerize|PrePaint)/.test(ev.name) ? 3
          : /^(Layout|UpdateLayoutTree|RecalculateStyles|UpdateLayerTree)/.test(ev.name) ? 2
          : /^(EvaluateScript|FunctionCall|EventDispatch|RunMicrotasks|TimerFire|FireAnimationFrame|CompileScript|V8\.|v8\.)/.test(ev.name) ? 1 : 0;
        const t = ev.name === 'RunTask' || ev.name === 'ThreadControllerImpl::RunTask', raw = d?.url ?? d?.scriptName;
        const u = raw && raw.length <= 2048 && (c === 1 || t) ? redactUrl(raw.split(/[?#]/, 1)[0]!) : '';
        urlChars += u.length;
        events.push({ s: ev.ts, e: ev.ts + ev.dur!, c, t, p: ev.pid, d: ev.tid, ...(u && { u }) });
      }
    }
  };
  const end = () => send(s.root, 'Tracing.end'), failT = (code: string) => (e: unknown): never => { s.check(); throw new Error(code, { cause: e }); };
  onDebugger(listener);
  try {
    await within(s, () => send(s.root, 'Tracing.start', {
      transferMode: 'ReportEvents', traceConfig: { includedCategories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'toplevel'] },
    }).then(() => { started = true; if (closed) void end().catch(nop); }), 2000).catch(failT('TRACE_START_FAILED'));
    await within(s, () => sleep(traceMs, s.signal));
    await within(s, () => (ending = true, end()), 2000);
    await within(s, () => completed, 3000).catch(failT('TRACE_TIMEOUT'));
    if (pid === undefined) {
      const renderers = [...threads.keys()], own = renderers.filter(p => framePids.has(p));
      pid = renderers.length === 1 ? renderers[0] : own.length === 1 ? own[0] : undefined;
    }
    const tid = threads.get(pid!) ?? fail('TRACE_TARGET_UNAVAILABLE');
    return await readInPage(s, 4, events.filter(e => e.p === pid && e.d === tid), truncated);
  } finally { closed = true; offDebugger(listener); if (started && !ending) void end().catch(nop); }
}

export async function readPerformance(s: TabSession, options: PerformanceOptions = {}): Promise<PerformanceResult> {
  s.check();
  const res: PerformanceResult = {}, { listenMs = 350, traceMs } = options;
  if (traceMs !== undefined && (!isFin(traceMs) || traceMs < 500 || traceMs > 10_000)) fail('INVALID_TRACE_DURATION');
  const usage = options.heap || options.cssCoverage;
  const selected = options.vitals === true || options.metrics === true || traceMs !== undefined || usage;
  if (usage) Object.assign(res, await measureUsage(s, !!options.heap, !!options.cssCoverage, clamp(listenMs, 0, 10_000, 350)));
  if (options.vitals ?? !selected) {
    try {
      const vitals = await readInPage<Vitals>(s, 2, isFin(listenMs) ? clamp(listenMs, 0, 10_000, 350) : 350);
      if (vitals.lcpElement) vitals.lcpElement.text = redactSensitiveText(vitals.lcpElement.text).slice(0, 40);
      res.vitals = vitals;
    } catch (e) {
      s.check();
      if (!isErr(e, E_DEADLINE) || s.left() <= 0) throw e;
      res.vitalsError = 'VITALS_TIMEOUT';
    }
  }
  if (options.metrics ?? !selected) {
    let enabled = false, closed = false;
    const disable = () => sendQ(s.root, 'Performance.disable');
    try {
      await within(s, () => send(s.root, 'Performance.enable').then(() => { enabled = true; if (closed) void disable(); }), 2000);
      const r = await within(s, () => send<{ metrics: { name: string; value: number }[] }>(s.root, 'Performance.getMetrics'), 2000);
      res.metrics = fromEntries(r.metrics.filter(m => metricNames.has(m.name)).map(m => [m.name, m.value]));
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
