import { all, clampNumber, enc, entries, evaluateIsolated, fromEntries, hasOwn, isArr, isInt, isStr, jParse, jStr, max, min, mp, NET_FAIL, NET_FIN, NET_REQ, NET_RESP, nop, now, offDebugger, onDebugger, pr, quiet, race, round, send, sleep, st, stopTimer, timer, trackNetwork, trunc, urlOrigin, type TabSession } from './cdp-session.js';
import { isSecretName, mayBeSensitive, REDACTED, redactSensitiveText } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

export interface NetworkCapture { urlContains?: string; maxChars?: number; full?: boolean; stream?: (chunk: CollectChunk) => void; allowUrl?: (url: string) => boolean }
export interface CollectChunk {
  url?: string; status?: number; body?: string; bodyError?: boolean; skippedLarge?: boolean;
  retryAfter?: number; remaining?: number; reset?: number;
  dom?: { key: string; text: string; date?: string | undefined }[]; visible?: 'visible' | 'hidden'; scrolled?: boolean;
}
export interface CapturedCall {
  method: string; url: string; status?: number; mime?: string; body?: unknown; truncated?: true; error?: string;
  type?: string; headers?: Record<string, string>; base64?: true; bytes?: number; startedAt?: number; durationMs?: number;
}
export interface CaptureResult { calls: CapturedCall[]; log?: CapturedCall[]; dropped?: number; unfinished?: number }

export const MAX_CAPTURED = 20;
const TEXT_MIME = /json|text|xml|javascript|csv|graphql/i, JSON_ESCAPE_RE = /["\\\x00-\x1f\ud800-\udfff]/, PRETTY_RE = /[\r\n\t]|":\s|,\s/;
const GET_BODY = 'Network.getResponseBody';

type Pending = CapturedCall & { t: chrome.debugger.DebuggerSession; id: string; d?: Promise<void>; r?: CollectChunk };
type NetworkEvent = {
  requestId?: string; type?: string; request?: { url: string; method: string }; wallTime?: number; timestamp?: number; encodedDataLength?: number;
  response?: { url?: string; status: number; mimeType?: string; headers?: Record<string, unknown> }; errorText?: string; canceled?: boolean;
};

function rateInfo(headers: Record<string, unknown> = {}): CollectChunk {
  const res: CollectChunk = {};
  for (const [name, value] of entries(headers)) {
    const k = name.toLowerCase();
    const f = k === 'retry-after' ? 'retryAfter' : k === 'x-rate-limit-remaining' ? 'remaining' : k === 'x-rate-limit-reset' ? 'reset' : undefined;
    if (f && /^\d+$/.test(String(value))) {
      const n = +String(value);
      if (isInt(n)) res[f] = min(f === 'retryAfter' ? 86400 : 4_000_000_000, n);
    }
  }
  return res;
}

export async function startRateLimitCapture(session: TabSession, origin: string) {
  let limit: CollectChunk | undefined;
  const listener = (src: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (src.tabId !== session.tabId || method !== NET_RESP) return;
    const resp = (params as NetworkEvent | undefined)?.response;
    if (!resp?.url || urlOrigin(resp.url) !== origin) return;
    const rate = rateInfo(resp.headers);
    if (resp.status === 429 || rate.remaining === 0) limit = { status: resp.status, ...rate };
  };
  onDebugger(listener);
  try {
    await trackNetwork(session);
    if (await quiet(evaluateIsolated(session, "performance.getEntriesByType('navigation')[0]?.responseStatus===429")) === true) limit = { status: 429 };
  } catch (e) { offDebugger(listener); throw e; }
  return { current: () => limit, stop: () => offDebugger(listener) };
}

export function redactJson(v: unknown): unknown {
  if (isStr(v)) return redactSensitiveText(v);
  if (isArr(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = redactJson(v[i]);
    return out;
  }
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k in v) if (hasOwn(v, k)) out[k] = isSecretName(k) ? REDACTED : redactJson((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

const quoteJson = (s: string) => JSON_ESCAPE_RE.test(s) ? jStr(s) : '"' + s + '"';

function scanCompactJson(text: string, budget: number): { body?: unknown; truncated?: true; size: number } | undefined {
  const len = text.length;
  let out = '', from = 0, outLen = 0, i = 0, nextBs = text.indexOf('\\');
  const skipStr = (p: number) => {
    while (p < len) { const c = text.charCodeAt(p); if (c === 92) p += 2; else if (c === 34) return p + 1; else p++; }
    return -1;
  };
  const cut = (s: string) => ({ body: s.slice(0, budget), truncated: true as const, size: budget });
  const emit = (to: number, rep: string, next: number) => {
    out += text.slice(from, to) + rep;
    outLen += to - from + rep.length;
    from = next;
    return outLen >= budget;
  };
  while (i < len) {
    const q = text.indexOf('"', i);
    if (q < 0) break;
    if (q) { const p = text.charCodeAt(q - 1); if (p !== 123 && p !== 91 && p !== 44 && p !== 58) return; }
    if (outLen + q - from >= budget) return cut(out + text.slice(from, from + budget - outLen));
    const end = text.indexOf('"', q + 1);
    if (end < 0) return;
    if (nextBs >= 0 && nextBs < end) {
      if (nextBs < q) nextBs = text.indexOf('\\', q + 1);
      // Parsing also canonicalises escapes; raw offsets do not describe the serialised budget.
      if (nextBs >= 0 && nextBs < end) return;
    }
    const after = end + 1;
    if (after < len && text.charCodeAt(after) === 58) {
      i = after + 1;
      if (end - q > 3 && isSecretName(text.slice(q + 1, end))) {
        let ve = i, vc = text.charCodeAt(i);
        if (vc === 34) ve = skipStr(i + 1);
        else if (vc === 123 || vc === 91) {
          let d = 1; ve = i + 1;
          while (ve < len && d > 0) {
            const c = text.charCodeAt(ve);
            if (c === 34) { if ((ve = skipStr(ve + 1)) < 0) return; }
            else { d += c === 123 || c === 91 ? 1 : c === 125 || c === 93 ? -1 : 0; ve++; }
          }
        } else while (ve < len) { const c = text.charCodeAt(ve); if (c === 44 || c === 125 || c === 93) break; ve++; }
        if (ve < 0) return;
        if (emit(i, '"[REDACTED]"', i = ve)) return cut(out);
      }
    } else {
      if (end - q > 5 && mayBeSensitive(text, q + 1, end)) {
        const v = text.slice(q + 1, end), r = redactSensitiveText(v);
        if (r !== v && emit(q, quoteJson(r), after)) return cut(out);
      }
      i = after;
    }
  }
  const fin = from ? out + text.slice(from) : text;
  return fin.length <= budget ? { body: jParse(fin), size: fin.length } : cut(fin);
}

function shapeBodySized(raw: string, budget: number): { body?: unknown; truncated?: true; size: number } {
  if (budget <= 0) return { truncated: true, size: 0 };
  const text = raw.trim(), c0 = text.charCodeAt(0), cn = text.charCodeAt(text.length - 1);
  if ((c0 === 123 && cn === 125) || (c0 === 91 && cn === 93)) {
    try {
      if (text.length > budget && !PRETTY_RE.test(text.slice(0, 128))) {
        const fast = scanCompactJson(text, budget);
        if (fast) return fast;
      }
      const clean = redactJson(jParse(text)), ser = jStr(clean);
      return ser.length <= budget ? { body: clean, size: ser.length } : { body: ser.slice(0, budget), truncated: true, size: budget };
    } catch { /* not JSON */ }
  }
  const clean = redactSensitiveText(text.replace(/\s+/g, ' '));
  return clean.length <= budget ? { body: clean, size: clean.length } : { body: clean.slice(0, budget), truncated: true, size: budget };
}

export function shapeBody(raw: string, budget: number): { body?: unknown; truncated?: true } {
  const { size: _s, ...shaped } = shapeBodySized(raw, budget);
  return shaped;
}

export async function startNetworkCapture(session: TabSession, opts: NetworkCapture = {}): Promise<{ stop(): Promise<CaptureResult> }> {
  const { stream, allowUrl } = opts, filter = opts.urlContains?.toLowerCase(), full = opts.full === true;
  let bodyRoom = 2_500_000, accepting = true, dropped = 0, open = true;
  const budget = clampNumber(trunc(opts.maxChars ?? 8000), 500, 100_000);
  const pending = mp<string, Pending>(), finished: Pending[] = [], bodies = st<Promise<void>>();
  const getBody = (c: Pending) => send<{ body: string; base64Encoded: boolean }>(c.t, GET_BODY, { requestId: c.id });

  const onEvent = (src: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (!open || src.tabId !== session.tabId || !params) return;
    const p = params as NetworkEvent;
    if (!p.requestId) return;
    const key = `${src.sessionId ?? ''}:${p.requestId}`;
    if (method === NET_REQ && p.request && (full || p.type === 'Fetch' || p.type === 'XHR')) {
      pending.delete(key);
      if (!accepting || (stream && !allowUrl?.(p.request.url)) || (filter && !p.request.url.toLowerCase().includes(filter)) || (stream && pending.size >= 256)) return;
      const t = src.sessionId ? { tabId: session.tabId, sessionId: src.sessionId } : session.root;
      pending.set(key, { method: p.request.method, url: redactUrl(p.request.url), t, id: p.requestId,
        ...(full && { type: p.type ?? 'Other', startedAt: (p.wallTime ?? 0) * 1000, durationMs: p.timestamp ?? 0 }) });
      return;
    }
    const call = pending.get(key);
    if (!call) return;
    if (method === NET_RESP && p.response) {
      if (stream && p.response.url && !allowUrl?.(p.response.url)) { pending.delete(key); return; }
      call.status = p.response.status;
      if (p.response.mimeType) call.mime = p.response.mimeType;
      if (full) call.headers = fromEntries(entries(p.response.headers ?? {})
        .filter(([n]) => !/cookie/i.test(n)).map(([n, v]) => [n, String(v).slice(0, 2000)]));
      if (stream) {
        call.r = rateInfo(p.response.headers);
        if (call.status === 401 || call.status === 403 || call.status === 429) { stream({ url: call.url, status: call.status, ...call.r }); pending.delete(key); }
      }
    } else if (method === NET_FIN || method === NET_FAIL) {
      pending.delete(key);
      if (stream) {
        if (!/json/i.test(call.mime ?? '')) return;
        const info = { url: call.url, ...(call.status !== undefined && { status: call.status }), ...call.r };
        const emit = (chunk: CollectChunk) => { if (open) stream({ ...info, ...chunk }); };
        if (method === NET_FAIL) return emit({ bodyError: true });
        if (bodies.size >= 32) return emit({ skippedLarge: true });
        const body = getBody(call)
          .then(r => emit(r.base64Encoded ? { bodyError: true } : r.body.length > 4_000_000 || enc.encode(r.body).length > 15_000_000 ? { skippedLarge: true } : { body: r.body }),
            () => emit({ bodyError: true })).finally(() => bodies.delete(body));
        bodies.add(body);
        return;
      }
      if (finished.length >= (full ? 500 : MAX_CAPTURED)) { dropped++; return; }
      if (full) { call.durationMs = round(((p.timestamp ?? 0) - (call.durationMs ?? 0)) * 1000); if (p.encodedDataLength) call.bytes = p.encodedDataLength; }
      if (method === NET_FAIL) call.error = redactSensitiveText(p.errorText ?? 'failed').slice(0, 120);
      else if (TEXT_MIME.test(call.mime ?? '') || (full && bodyRoom > 0 && (p.encodedDataLength ?? 0) < 500_000)) {
        call.d = getBody(call).then(r => {
          if (r.base64Encoded) { if (full) call.base64 = true; }
          else if (!full || (r.body.length <= 500_000 && (bodyRoom -= r.body.length) >= 0)) call.body = r.body;
        }, nop);
      }
      finished.push(call);
    }
  };

  onDebugger(onEvent);
  await trackNetwork(session);
  return {
    async stop() {
      accepting = false;
      const deadline = now() + min(3000, max(0, session.remaining())), rem = () => max(0, deadline - now());
      try {
        while (!session.signal?.aborted && (pending.size || bodies.size || finished.some(c => c.d)) && rem() > 0) {
          if (!pending.size && !bodies.size) {
            let t: ReturnType<typeof setTimeout> | undefined;
            await race([all(finished.map(c => c.d)), pr(r => { t = timer(() => r(undefined), rem()); })]);
            stopTimer(t);
            break;
          }
          await sleep(min(50, rem()), session.signal);
        }
      } finally { open = false; offDebugger(onEvent); }
      const tail = { ...(dropped && { dropped }), ...(pending.size && { unfinished: pending.size }) };
      if (full) return { calls: [], log: finished.map(({ t: _t, id: _i, d: _d, r: _r, ...c }) => c), ...tail };
      let left = budget;
      const calls = finished.map(({ t: _t, id: _i, d: _d, r: _r, body, ...c }) => {
        if (!isStr(body)) return c;
        const { size, ...shaped } = shapeBodySized(body, left);
        left -= size;
        const { mime: _m, ...rest } = c;
        return { ...(typeof shaped.body === 'object' ? rest : c), ...shaped };
      });
      return { calls, ...tail };
    },
  };
}
