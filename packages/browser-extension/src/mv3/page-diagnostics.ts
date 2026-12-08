import { evaluateIsolated, send, type TabSession } from './cdp-session.js';
import { redactSensitiveText } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

export interface DiagnosticsOptions {
  listenMs?: number;
  slowMs?: number;
  limit?: number;
  includeWarnings?: boolean;
  /** Also list the page's data calls (fetch and XHR) already made. */
  requests?: boolean;
}
export interface ConsoleDiagnostic {
  level: 'error' | 'warning';
  text: string;
  source?: string;
  url?: string;
  line?: number;
}
export interface FailedRequestDiagnostic {
  url: string;
  method?: string;
  status?: number;
  errorText?: string;
  resourceType?: string;
}
export interface SlowRequestDiagnostic {
  url: string;
  durationMs: number;
  resourceType?: string;
  transferSize?: number | null;
}
export interface DataRequestDiagnostic {
  url: string;
  status?: number;
  durationMs: number;
  transferSize?: number;
}
export interface PageDiagnostics {
  url: string;
  requests?: DataRequestDiagnostic[];
  console: ConsoleDiagnostic[];
  failedRequests: FailedRequestDiagnostic[];
  slowRequests: SlowRequestDiagnostic[];
  truncated: boolean;
}

function sanitizeDiagnosticText(text: string): string {
  return redactSensitiveText(text).slice(0, 300);
}

const clamp = (value: number, min: number, max: number, fallback: number) =>
  Number.isNaN(value) ? fallback : Math.min(max, Math.max(min, Math.trunc(value)));
const unique = <T extends object>(items: T[]): T[] =>
  [...new Map(items.map(item => [JSON.stringify(item, Object.keys(item).sort()), item])).values()];

function dedupeFailed(items: FailedRequestDiagnostic[]): FailedRequestDiagnostic[] {
  const byKey = new Map<string, FailedRequestDiagnostic>();
  for (const item of items) {
    const key = item.status !== undefined
      ? `s:${item.url}:${item.status}`
      : `e:${item.url}:${item.errorText ?? ''}`;
    const prev = byKey.get(key);
    byKey.set(key, prev ? {
      ...prev,
      ...item,
      ...(prev.method && !item.method ? { method: prev.method } : {}),
      ...(prev.resourceType && !item.resourceType ? { resourceType: prev.resourceType } : {}),
    } : item);
  }
  return [...byKey.values()];
}

type RequestInfo = Omit<FailedRequestDiagnostic, 'status' | 'errorText'>;
type Snapshot = { url: string; resources: {
  name: string; duration: number; initiatorType: string; responseStatus?: number; transferSize?: number;
}[] };

export function resourceSnapshot(): Snapshot {
  const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
  const resources = entries.map(({ name, duration, initiatorType, responseStatus, transferSize }) =>
    ({ name, duration, initiatorType, responseStatus, transferSize }));
  return { url: location.href, resources };
}

type DiagnosticEvent = {
  entry?: { level: string; text: string; source?: string; url?: string; lineNumber?: number };
  exceptionDetails?: { text: string; url?: string; lineNumber: number; exception?: { description?: string } };
  type?: string; args?: { value?: unknown; description?: string; unserializableValue?: string }[];
  requestId?: string; request?: { url: string; method: string }; response?: { url: string; status: number };
  errorText?: string; canceled?: boolean;
};

export async function readPageDiagnostics(session: TabSession, options: DiagnosticsOptions = {}): Promise<PageDiagnostics> {
  session.check();
  const listenMs = clamp(options.listenMs ?? 350, 0, 5000, 350);
  const slowMs = clamp(options.slowMs ?? 1000, 100, 60000, 1000);
  const limit = clamp(options.limit ?? 25, 1, 100, 25);
  const console: ConsoleDiagnostic[] = [], failedRequests: FailedRequestDiagnostic[] = [], slowRequests: SlowRequestDiagnostic[] = [];
  const requests = new Map<string, RequestInfo>();
  const events = chrome.debugger.onEvent;
  let collecting = true;
  let closed = false;
  const setDomains = (action: 'enable' | 'disable') => Promise.all([
    'Log',
    ...(action === 'enable' || !session.attachedExternally ? ['Runtime'] : []),
    ...(action === 'enable' || !session.networkTracked ? ['Network'] : []),
  ].map(domain => send(session.root, `${domain}.${action}`).catch(() => undefined)));
  const addConsole = (level: string, text: string, source?: string, url?: string, line?: number) => {
    if (level !== 'error' && !(level === 'warning' && (options.includeWarnings ?? true))) return;
    console.push({ level, text: sanitizeDiagnosticText(text), ...(source ? { source } : {}),
      ...(url ? { url: redactUrl(url) } : {}), ...(line !== undefined ? { line } : {}) });
  };
  const onEvent = (source: TabSession['root'], method: string, params?: object) => {
    if (source.tabId !== session.tabId || !collecting || closed || !params || session.signal?.aborted || session.remaining() <= 0) return;
    const p = params as DiagnosticEvent;
    if (method === 'Log.entryAdded' && p.entry) {
      const entry = p.entry;
      addConsole(entry.level, entry.text, entry.source, entry.url, entry.lineNumber);
      if (entry.source === 'network' && entry.level === 'error' && entry.url) {
        const match = /\bstatus of (\d{3})\b/i.exec(entry.text);
        const status = match ? Number(match[1]) : undefined;
        const url = redactUrl(entry.url);
        if (status !== undefined && status >= 400) failedRequests.push({ url, status });
        else if (status === undefined) failedRequests.push({ url, errorText: sanitizeDiagnosticText(entry.text) });
      }
    } else if (method === 'Runtime.exceptionThrown' && p.exceptionDetails) {
      const details = p.exceptionDetails;
      addConsole('error', details.exception?.description || details.text, undefined, details.url, details.lineNumber + 1);
    } else if (method === 'Runtime.consoleAPICalled' && (p.type === 'error' || p.type === 'warning')) {
      addConsole(p.type, (p.args ?? []).map(arg => arg.value === undefined
        ? arg.unserializableValue ?? arg.description ?? ''
        : typeof arg.value === 'object' ? JSON.stringify(arg.value) : String(arg.value)).join(' '));
    } else if (p.requestId) {
      const key = `${source.sessionId ?? ''}:${p.requestId}`;
      const request = requests.get(key);
      const resourceType = p.type ?? request?.resourceType;
      if (method === 'Network.requestWillBeSent' && p.request) {
        requests.set(key, { url: redactUrl(p.request.url), method: p.request.method, ...(p.type ? { resourceType: p.type } : {}) });
      } else if (method === 'Network.responseReceived' && p.response && p.response.status >= 400) {
        failedRequests.push({ ...request, url: redactUrl(p.response.url), status: p.response.status,
          ...(resourceType ? { resourceType } : {}) });
      } else if (method === 'Network.loadingFailed') {
        requests.delete(key);
        if (!p.canceled || p.errorText) failedRequests.push({ ...request, url: request?.url ?? '',
          ...(resourceType ? { resourceType } : {}), ...(p.errorText ? { errorText: sanitizeDiagnosticText(p.errorText) } : {}) });
      } else if (method === 'Network.loadingFinished') {
        requests.delete(key);
      }
    }
  };

  let stop!: (error: Error) => void;
  let finishListen: (() => void) | undefined;
  const stopped = new Promise<never>((_, reject) => {
    stop = error => {
      closed = true;
      reject(error);
      finishListen?.();
    };
  });
  const onAbort = () => stop(new Error('CANCELLED'));
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  events.addListener(onEvent);
  try {
    session.signal?.addEventListener('abort', onAbort, { once: true });
    const armDeadline = () => {
      clearTimeout(deadlineTimer);
      const remaining = session.remaining();
      if (remaining > 0 && remaining <= 2_147_483_647) {
        deadlineTimer = setTimeout(() => stop(new Error('RUN_DEADLINE')), remaining);
      }
    };
    armDeadline();
    const collect = (async () => {
      await setDomains('enable');
      if (closed || session.signal?.aborted) return;
      clearTimeout(deadlineTimer);
      const duration = Math.min(listenMs, session.remaining());
      if (duration > 0) await new Promise<void>(resolve => {
        finishListen = () => {
          clearTimeout(listenTimer);
          finishListen = undefined;
          resolve();
        };
        const listenTimer = setTimeout(finishListen, duration);
      });
      if (closed || session.signal?.aborted) return;
      collecting = false;
      armDeadline();
      const snapshot = await evaluateIsolated(session, `(${resourceSnapshot.toString()})()`) as Snapshot;
      if (closed || session.signal?.aborted) return;
      return snapshot;
    })();
    const snapshot = await Promise.race([collect, stopped]).catch((error: unknown) => {
      throw new Error(sanitizeDiagnosticText(error instanceof Error ? error.message : String(error)));
    });
    if (session.signal?.aborted) throw new Error('CANCELLED');

    for (const { name, duration, initiatorType, responseStatus, transferSize } of snapshot?.resources ?? []) {
      const url = redactUrl(name);
      const type = initiatorType ? { resourceType: initiatorType } : {};
      if (duration >= slowMs) slowRequests.push({ url, durationMs: duration, ...type, transferSize: transferSize ?? null });
      if (responseStatus !== undefined && responseStatus >= 400) failedRequests.push({ url, status: responseStatus, ...type });
    }
    const requests = options.requests ? (snapshot?.resources ?? [])
      .filter(({ initiatorType }) => initiatorType === 'fetch' || initiatorType === 'xmlhttprequest')
      .map(({ name, duration, responseStatus, transferSize }) => ({ url: redactUrl(name), durationMs: Math.round(duration),
        ...(responseStatus ? { status: responseStatus } : {}), ...(transferSize ? { transferSize } : {}) }))
      .slice(-limit) : undefined;
    const logs = unique(console), failed = dedupeFailed(failedRequests), slow = unique(slowRequests).sort((a, b) => b.durationMs - a.durationMs);
    return { url: redactUrl(snapshot?.url ?? ''), ...(requests ? { requests } : {}), console: logs.slice(0, limit), failedRequests: failed.slice(0, limit),
      slowRequests: slow.slice(0, limit), truncated: [logs, failed, slow].some(list => list.length > limit) };
  } finally {
    closed = true;
    clearTimeout(deadlineTimer);
    finishListen?.();
    session.signal?.removeEventListener('abort', onAbort);
    events.removeListener(onEvent);
    await setDomains('disable');
  }
}
