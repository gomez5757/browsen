import { all, ch, clamp, E_CANCEL, errStr, evaluateIsolated, fail, interruptible, jStr, keys, max, min, mp, NET_FAIL, NET_FIN, NET_REQ, NET_RESP, offDebugger, onDebugger, pageCall, sendQ, sleep, type TabSession } from './cdp-session.js';
import { pageScript } from './page-scripts.js';
import { redactSensitiveText } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

export interface DiagnosticsOptions {
  listenMs?: number; slowMs?: number; limit?: number; includeWarnings?: boolean;
  requests?: boolean; search?: string; sinceLastCall?: boolean; allLevels?: boolean;
}
export interface ConsoleDiagnostic { level: string; text: string; source?: string; url?: string; line?: number }
export interface FailedRequestDiagnostic { url: string; method?: string; status?: number; errorText?: string; resourceType?: string }
export interface SlowRequestDiagnostic { url: string; durationMs: number; resourceType?: string; transferSize?: number | null }
export interface DataRequestDiagnostic { url: string; status?: number; durationMs: number; transferSize?: number }
export interface PageDiagnostics {
  url: string; requests?: DataRequestDiagnostic[]; console: ConsoleDiagnostic[];
  failedRequests: FailedRequestDiagnostic[]; slowRequests: SlowRequestDiagnostic[]; truncated: boolean;
}

const cleanText = (t: string) => redactSensitiveText(t).slice(0, 300);
const unique = <T extends object>(items: T[]): T[] => [...new Map(items.map(i => [jStr(i, keys(i).sort()), i])).values()];
const mapUrl = <T extends { url: string }>(items?: T[]) => items?.map(r => ({ ...r, url: redactUrl(r.url) }));

function dedupeFailed(items: FailedRequestDiagnostic[]): FailedRequestDiagnostic[] {
  const m = mp<string, FailedRequestDiagnostic>();
  for (const i of items) {
    const k = i.status !== undefined ? `s:${i.url}:${i.status}` : `e:${i.url}:${i.errorText ?? ''}`, p = m.get(k);
    if (!p) { m.set(k, i); continue; }
    const n = { ...p, ...i };
    for (const f of ['method', 'resourceType'] as const) if (p[f] && !i[f]) n[f] = p[f];
    m.set(k, n);
  }
  return [...m.values()];
}

const lastSeen = mp<number, number>(), removedWatched = new WeakSet<object>();

type Snapshot = { url: string; newest: number; slow: SlowRequestDiagnostic[]; failed: FailedRequestDiagnostic[]; reqList?: DataRequestDiagnostic[] };
type DiagEvent = {
  entry?: { level: string; text: string; source?: string; url?: string; lineNumber?: number; timestamp?: number };
  exceptionDetails?: { text: string; url?: string; lineNumber: number; exception?: { description?: string } };
  timestamp?: number; type?: string; args?: { value?: unknown; description?: string; unserializableValue?: string }[];
  requestId?: string; request?: { url: string; method: string }; response?: { url: string; status: number };
  errorText?: string; canceled?: boolean;
};

export async function readPageDiagnostics(session: TabSession, options: DiagnosticsOptions = {}): Promise<PageDiagnostics> {
  session.check();
  const { tabId, root, signal } = session, rem = ch()?.tabs?.onRemoved;
  if (rem?.addListener && !removedWatched.has(rem)) { removedWatched.add(rem); rem.addListener(id => { lastSeen.delete(id); }); }
  const listenMs = clamp(options.listenMs, 0, 5000, 350), slowMs = clamp(options.slowMs, 100, 60000, 1000), limit = clamp(options.limit, 1, 100, 25);
  const logsRaw: ConsoleDiagnostic[] = [], failedRequests: FailedRequestDiagnostic[] = [];
  const requests = mp<string, Omit<FailedRequestDiagnostic, 'status' | 'errorText'>>(), times = mp<object, number>();
  let collecting = true, closed = false;
  const setDomains = (act: 'enable' | 'disable') => {
    const e = act === 'enable';
    return all(['Log', e || !session.attachedExternally ? 'Runtime' : '', e || !session.netOn ? 'Network' : ''].map(d => d && sendQ(root, `${d}.${act}`)));
  };
  const since = options.sinceLastCall ? lastSeen.get(tabId) ?? 0 : 0, search = options.search?.toLowerCase();
  let newest = since;
  const wanted = (text: string) => !search || text.toLowerCase().includes(search);
  const addConsole = (time = 0, level: string, text: string, source?: string, url?: string, line?: number) => {
    if (level === 'warning' ? !(options.includeWarnings ?? true) : level !== 'error' && !options.allLevels) return;
    newest = max(newest, time);
    const clean = cleanText(text);
    if ((since && time <= since) || !wanted(clean)) return;
    const item = { level, text: clean, ...(source && { source }), ...(url && { url: redactUrl(url) }), ...(line !== undefined && { line }) };
    logsRaw.push(item); times.set(item, time);
  };
  const onEvent = (src: TabSession['root'], method: string, params?: object) => {
    if (src.tabId !== tabId || !collecting || closed || !params || signal?.aborted || session.left() <= 0) return;
    const p = params as DiagEvent;
    if (method === 'Log.entryAdded' && p.entry) {
      const e = p.entry;
      addConsole(e.timestamp, e.level, e.text, e.source, e.url, e.lineNumber);
      if (e.source === 'network' && e.level === 'error' && e.url && !(since && (e.timestamp ?? 0) <= since)) {
        const m = /\bstatus of (\d{3})\b/i.exec(e.text), url = redactUrl(e.url);
        if (!m) failedRequests.push({ url, errorText: cleanText(e.text) });
        else if (+m[1]! >= 400) failedRequests.push({ url, status: +m[1]! });
      }
    } else if (method === 'Runtime.exceptionThrown' && p.exceptionDetails) {
      const d = p.exceptionDetails;
      addConsole(p.timestamp, 'error', d.exception?.description || d.text, undefined, d.url, d.lineNumber + 1);
    } else if (method === 'Runtime.consoleAPICalled' && p.type) {
      addConsole(p.timestamp, p.type, (p.args ?? []).map(a => a.value === undefined
        ? a.unserializableValue ?? a.description ?? '' : typeof a.value === 'object' ? jStr(a.value) : String(a.value)).join(' '));
    } else if (p.requestId) {
      const k = `${src.sessionId ?? ''}:${p.requestId}`, req = requests.get(k), rt = p.type ?? req?.resourceType;
      const pushFail = (base: FailedRequestDiagnostic) => failedRequests.push(rt ? { ...base, resourceType: rt } : base);
      if (method === NET_REQ && p.request) requests.set(k, { url: redactUrl(p.request.url), method: p.request.method, ...(p.type && { resourceType: p.type }) });
      else if (method === NET_RESP && p.response && p.response.status >= 400) pushFail({ ...req, url: redactUrl(p.response.url), status: p.response.status });
      else if (method === NET_FAIL) {
        requests.delete(k);
        if (!p.canceled || p.errorText) pushFail({ url: '', ...req, ...(p.errorText && { errorText: cleanText(p.errorText) }) });
      } else if (method === NET_FIN) requests.delete(k);
    }
  };

  onDebugger(onEvent);
  const run = <T>(fn: () => Promise<T>) => interruptible(signal, fn, session.left() > 0 ? { left: () => session.left(), stop: () => { closed = true; } } : undefined);
  let snap: Snapshot | undefined;
  try {
    try {
      await run(() => setDomains('enable'));
      if (!closed && !signal?.aborted) {
        const dur = min(listenMs, session.left());
        if (dur > 0) await sleep(dur, signal);
        if (!closed && !signal?.aborted) {
          collecting = false;
          snap = await run(async () => evaluateIsolated(session, pageCall(await pageScript('resourceSnapshot'), since, slowMs, limit, !!options.requests)) as Promise<Snapshot>);
        }
      }
    } catch (e) { fail(cleanText(errStr(e))); }
    if (signal?.aborted) fail(E_CANCEL);
    if (snap) {
      newest = max(newest, snap.newest ?? 0);
      failedRequests.push(...(mapUrl(snap.failed) ?? []));
    }
    const reqList = mapUrl(snap?.reqList), slow = unique(mapUrl(snap?.slow) ?? []).sort((a, b) => b.durationMs - a.durationMs);
    const logs = unique(logsRaw), failed = dedupeFailed(failedRequests).filter(f => wanted(`${f.url} ${f.status ?? ''} ${f.errorText ?? ''}`));
    if (!search) lastSeen.set(tabId, logs.length > limit ? max(since, ...logs.slice(0, limit).map(i => times.get(i) ?? 0)) : newest);
    return { url: redactUrl(snap?.url ?? ''), ...(reqList && { requests: reqList }), console: logs.slice(0, limit), failedRequests: failed.slice(0, limit),
      slowRequests: slow.slice(0, limit), truncated: [logs, failed, slow].some(l => l.length > limit) };
  } finally {
    closed = true; offDebugger(onEvent);
    await setDomains('disable');
  }
}
