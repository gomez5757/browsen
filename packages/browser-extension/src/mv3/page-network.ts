import { send, trackNetwork, type TabSession } from './cdp-session.js';
import { isSecretName, REDACTED, redactSensitiveText } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

/** Data calls (fetch and XHR) seen while a run is in progress. */
export interface NetworkCapture {
  urlContains?: string;
  maxChars?: number;
}
export interface CapturedCall {
  method: string;
  url: string;
  status?: number;
  mime?: string;
  body?: unknown;
  truncated?: true;
  error?: string;
}
export interface CaptureResult {
  calls: CapturedCall[];
  /** Calls left out because the limit was reached. */
  dropped?: number;
  /** Calls still loading when the run ended. */
  unfinished?: number;
}

export const MAX_CAPTURED = 20;
const DATA_TYPES = new Set(['Fetch', 'XHR']);
const TEXT_MIME = /json|text|xml|javascript|csv|graphql/i;
const BODY_TIMEOUT_MS = 3000;

type Pending = CapturedCall & { target: chrome.debugger.DebuggerSession; requestId: string; done?: Promise<void> };
type NetworkEvent = {
  requestId?: string; type?: string; request?: { url: string; method: string };
  response?: { status: number; mimeType?: string }; errorText?: string; canceled?: boolean;
};

/** Redacts secret-looking keys and sensitive values inside a parsed JSON body. */
export function redactJson(value: unknown): unknown {
  if (typeof value === 'string') return redactSensitiveText(value);
  if (Array.isArray(value)) return value.map(redactJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) =>
      [key, isSecretName(key) ? REDACTED : redactJson(entry)]));
  }
  return value;
}

/** Turns a raw body into a compact, redacted value that fits in `budget` characters. */
export function shapeBody(raw: string, budget: number): { body?: unknown; truncated?: true } {
  if (budget <= 0) return { truncated: true };
  const text = raw.trim();
  if (/^[[{]/.test(text)) {
    try {
      const parsed = redactJson(JSON.parse(text));
      const compact = JSON.stringify(parsed);
      if (compact.length <= budget) return { body: parsed };
      return { body: compact.slice(0, budget), truncated: true };
    } catch { /* not JSON: fall through to text */ }
  }
  const clean = redactSensitiveText(text.replace(/\s+/g, ' '));
  return clean.length <= budget ? { body: clean } : { body: clean.slice(0, budget), truncated: true };
}

/**
 * Starts recording the page's data calls in every frame. `stop` returns them in the order they
 * finished, with redacted URLs and bodies sharing one `maxChars` budget.
 */
export async function startNetworkCapture(session: TabSession, options: NetworkCapture = {}): Promise<{ stop(): Promise<CaptureResult> }> {
  const filter = options.urlContains?.toLowerCase();
  const budget = Math.min(100_000, Math.max(500, Math.trunc(options.maxChars ?? 8000)));
  const pending = new Map<string, Pending>();
  const finished: Pending[] = [];
  let dropped = 0;
  let open = true;

  const onEvent = (source: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (!open || source.tabId !== session.tabId || !params) return;
    const p = params as NetworkEvent;
    if (!p.requestId) return;
    const key = `${source.sessionId ?? ''}:${p.requestId}`;
    if (method === 'Network.requestWillBeSent' && p.request && DATA_TYPES.has(p.type ?? '')) {
      if (filter && !p.request.url.toLowerCase().includes(filter)) return;
      const target = source.sessionId ? { tabId: session.tabId, sessionId: source.sessionId } : session.root;
      pending.set(key, { method: p.request.method, url: redactUrl(p.request.url), target, requestId: p.requestId });
      return;
    }
    const call = pending.get(key);
    if (!call) return;
    if (method === 'Network.responseReceived' && p.response) {
      call.status = p.response.status;
      if (p.response.mimeType) call.mime = p.response.mimeType;
    } else if (method === 'Network.loadingFinished' || method === 'Network.loadingFailed') {
      pending.delete(key);
      if (finished.length >= MAX_CAPTURED) { dropped++; return; }
      if (method === 'Network.loadingFailed') {
        call.error = redactSensitiveText(p.errorText ?? 'failed').slice(0, 120);
      } else if (TEXT_MIME.test(call.mime ?? '')) {
        // Chrome only keeps the body for a short while: read it as soon as the load ends.
        call.done = send<{ body: string; base64Encoded: boolean }>(call.target, 'Network.getResponseBody', { requestId: call.requestId })
          .then(reply => { if (!reply.base64Encoded) call.body = reply.body; }, () => undefined);
      }
      finished.push(call);
    }
  };

  chrome.debugger.onEvent.addListener(onEvent);
  await trackNetwork(session);
  return {
    async stop() {
      open = false;
      chrome.debugger.onEvent.removeListener(onEvent);
      const waits = finished.map(call => call.done).filter(Boolean);
      if (waits.length) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          Promise.all(waits),
          new Promise(resolve => { timer = setTimeout(resolve, Math.min(BODY_TIMEOUT_MS, Math.max(0, session.remaining()))); }),
        ]);
        clearTimeout(timer);
      }
      let left = budget;
      const calls = finished.map(({ target: _t, requestId: _r, done: _d, body, ...call }) => {
        if (typeof body !== 'string') return call;
        const shaped = shapeBody(body, left);
        left -= typeof shaped.body === 'string' ? shaped.body.length : JSON.stringify(shaped.body ?? '').length;
        // A parsed body already shows it is JSON.
        const { mime, ...rest } = call;
        return { ...(typeof shaped.body === 'object' ? rest : call), ...shaped };
      });
      return { calls, ...(dropped ? { dropped } : {}), ...(pending.size ? { unfinished: pending.size } : {}) };
    },
  };
}
