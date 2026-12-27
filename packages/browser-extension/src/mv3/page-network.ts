import { all, clampNumber, enc, entries, evaluateIsolated, fromEntries, hasOwn, isArr, isFin, isInt, isStr, jParse, jStr, max, min, mp, NET_FAIL, NET_FIN, NET_REQ, NET_RESP, nop, now, offDebugger, onDebugger, pr, qs, quiet, race, round, send, sleep, st, stopTimer, timer, trackNetwork, trunc, urlOrigin, type TabSession } from './cdp-session.js';
import { isSecretName, mayBeSensitive, REDACTED, redactSensitiveText } from './redact-sensitive.js';
import { redactUrl } from './urls.js';

export interface NetworkCapture { diagnostic?: boolean; urlContains?: string; maxChars?: number; full?: boolean; stream?: (chunk: CollectChunk) => void; allowUrl?: (url: string) => boolean }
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
const TEXT_MIME = /json|text|xml|javascript|csv|graphql/i, PRETTY_RE = /[\r\n\t]|":\s|,\s/;
const GET_BODY = 'Network.getResponseBody', OMIT_HEADER_RE = /^(?:proxy-)?authorization$/i;

type Pending = CapturedCall & { t: chrome.debugger.DebuggerSession; id: string; d?: Promise<void>; r?: CollectChunk };
type ResponseInfo = { url?: string; status: number; mimeType?: string; headers?: Record<string, unknown>;
  timing?: Record<string, number>; protocol?: string; connectionReused?: boolean; fromDiskCache?: boolean; fromServiceWorker?: boolean };
type NetworkEvent = {
  requestId?: string; type?: string; request?: { url: string; method: string }; wallTime?: number; timestamp?: number; encodedDataLength?: number;
  response?: ResponseInfo; redirectResponse?: ResponseInfo; errorText?: string; canceled?: boolean;
};

type DiagRow = CapturedCall & Record<string, unknown>;
type DiagReq = { r: DiagRow; s?: number; h?: number };
const RESP_FIELDS = 'status protocol connectionReused fromDiskCache fromServiceWorker'.split(' ');
const TIMING_FIELDS: [string, string][] = [['dns', 'dns'], ['connect', 'connect'], ['tls', 'ssl'], ['send', 'send']];
const span = (a?: number, b?: number) => a != null && b != null && a >= 0 && b >= a && isFin(b) ? round((b - a) * 1000) / 1000 : null;
const setResp = (q: DiagReq, info?: ResponseInfo) => {
  const r = q.r, t = info?.timing, base = t?.requestTime, end = t?.receiveHeadersEnd;
  if (base != null && end != null && end >= 0) q.h = base * 1000 + end;
  for (const k of RESP_FIELDS) r[k] = info?.[k as keyof ResponseInfo] ?? null;
  r.queueMs = span((q.s as number) * 1000, (base as number) * 1000);
  for (const [k, p] of TIMING_FIELDS) r[k + 'Ms'] = span(t?.[p + 'Start'], t?.[p + 'End']);
  r.ttfbMs = span(t?.sendEnd, t?.receiveHeadersStart);
};
const endReq = (q: DiagReq, ts?: number) => {
  const end = (ts as number) * 1000;
  q.r.incomplete = false;
  q.r.totalMs = span((q.s as number) * 1000, end);
  q.r.downloadMs = span(q.h, end);
};

function rateInfo(headers: Record<string, unknown> = {}): CollectChunk {
  const res: CollectChunk = {};
  for (const [name, value] of entries(headers)) {
    const k = name.toLowerCase();
    const f = k === 'retry-after' ? 'retryAfter' : k === 'x-rate-limit-remaining' ? 'remaining' : k === 'x-rate-limit-reset' ? 'reset' : undefined;
    const n = +(value as string);
    if (f && /^\d+$/.test(value as string) && isInt(n)) res[f] = min(f === 'retryAfter' ? 86400 : 4e9, n);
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

const REDACTED_Q = '"[REDACTED]"';
const isTrimmedJson = (s: string) => {
  const c0 = s.charCodeAt(0), cn = s.charCodeAt(s.length - 1);
  return (c0 === 123 && cn === 125) || (c0 === 91 && cn === 93);
};
const trimJson = (raw: string) => { const t = isTrimmedJson(raw) ? raw : raw.trim(); return isTrimmedJson(t) ? t : ''; };
const cut = (s: string, budget: number) => ({ body: s.slice(0, budget), truncated: true as const, size: budget });
const fit = (s: string, budget: number, body: unknown = s) => s.length <= budget ? { body, size: s.length } : cut(s, budget);

export function redactJson(v: unknown): unknown {
  if (isStr(v)) return redactSensitiveText(v);
  if (isArr(v)) return v.map(redactJson);
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const k in v) if (hasOwn(v, k)) out[k] = isSecretName(k) ? REDACTED : redactJson((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

function scanCompactJson(text: string, budget: number): { body?: unknown; truncated?: true; size: number } | undefined {
  const len = text.length;
  let out = '', from = 0, i = 0, nextBs = text.indexOf('\\');
  const skipStr = (p: number) => {
    while (p < len) { const c = text.charCodeAt(p); if (c === 92) p += 2; else if (c === 34) return p + 1; else p++; }
    return -1;
  };
  const emit = (to: number, rep: string, next: number) => {
    out += text.slice(from, to) + rep; from = next;
    return out.length >= budget;
  };
  while (i < len) {
    const q = text.indexOf('"', i);
    if (q < 0) break;
    if (q) { const p = text.charCodeAt(q - 1); if (p !== 123 && p !== 91 && p !== 44 && p !== 58) return; }
    if (out.length + q - from >= budget) return cut(out + text.slice(from, from + budget - out.length), budget);
    const end = text.indexOf('"', q + 1);
    if (end < 0) return;
    if (nextBs >= 0 && nextBs < q) nextBs = text.indexOf('\\', q + 1);
    if (nextBs >= 0 && nextBs < end) return;
    const after = end + 1;
    if (text.charCodeAt(after) === 58) {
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
        } else while (ve < len && (vc = text.charCodeAt(ve)) !== 44 && vc !== 125 && vc !== 93) ve++;
        if (ve < 0) return;
        if (emit(i, REDACTED_Q, i = ve)) return cut(out, budget);
      }
    } else {
      if (end - q > 5 && mayBeSensitive(text, q + 1, end)) {
        const v = text.slice(q + 1, end), r = redactSensitiveText(v);
        if (r !== v && emit(q, qs(r), after)) return cut(out, budget);
      }
      i = after;
    }
  }
  const fin = from ? out + text.slice(from) : text;
  return fin.length <= budget ? { body: jParse(fin), size: fin.length } : cut(fin, budget);
}

function shapeBodySized(raw: string, budget: number): { body?: unknown; truncated?: true; size: number } {
  if (budget <= 0) return { truncated: true, size: 0 };
  const text = isTrimmedJson(raw) ? raw : raw.trim();
  if (isTrimmedJson(text)) {
    try {
      if (text.length > budget && !PRETTY_RE.test(text.slice(0, 128))) {
        const fast = scanCompactJson(text, budget);
        if (fast) return fast;
      }
      const clean = redactJson(jParse(text));
      return fit(jStr(clean), budget, clean);
    } catch { /* not JSON */ }
  }
  return fit(redactSensitiveText(text.replace(/\s+/g, ' ')), budget);
}

export function shapeBody(raw: string, budget: number): { body?: unknown; truncated?: true } {
  const { size: _s, ...shaped } = shapeBodySized(raw, budget);
  return shaped;
}

function redactRawBody(raw: string): string {
  if (!mayBeSensitive(raw)) return raw;
  const text = trimJson(raw);
  if (text) try { return jStr(redactJson(jParse(text))); } catch { /* not JSON */ }
  return redactSensitiveText(raw);
}

export async function startNetworkCapture(session: TabSession, opts: NetworkCapture = {}): Promise<{ stop(): Promise<CaptureResult> }> {
  const { stream, allowUrl } = opts, filter = opts.urlContains?.toLowerCase(), full = opts.full === true;
  const misses = (url: string) => filter && !url.toLowerCase().includes(filter);
  let bodyRoom = 25e5, accepting = true, dropped = 0, open = true;
  const budget = clampNumber(trunc(opts.maxChars ?? 8000), 500, 1e5);
  const pending = mp<string, Pending>(), finished: Pending[] = [], bodies = st<Promise<void>>();
  const diagnostic = opts.diagnostic ?? (session as TabSession & NetworkCapture).diagnostic;
  const rows: DiagRow[] = [], sessions = mp<string, number>(), reqs = mp<string, DiagReq>();
  const getBody = (c: Pending) => send<{ body: string; base64Encoded: boolean }>(c.t, GET_BODY, { requestId: c.id });

  const onEvent = (src: chrome.debugger.DebuggerSession, method: string, params?: object) => {
    if (!open || src.tabId !== session.tabId || !params) return;
    const p = params as NetworkEvent;
    if (!p.requestId) return;
    const key = `${src.sessionId ?? ''}:${p.requestId}`;
    if (diagnostic) {
      const prev = reqs.get(key);
      if (method === NET_REQ && p.request) {
        reqs.delete(key);
        if (prev && p.redirectResponse) {
          setResp(prev, p.redirectResponse);
          prev.r.redirect = true;
          endReq(prev, p.timestamp);
        }
        if (misses(p.request.url)) return;
        if (rows.length >= 500) { dropped++; return; }
        const id = src.sessionId ?? '';
        let sid = sessions.get(id);
        if (sid === undefined) sessions.set(id, sid = sessions.size);
        const chain = p.redirectResponse && prev?.r;
        const q: DiagReq = {
          r: {
            method: /^(GET|HEAD|POST|PUT|DELETE|PATCH|OPTIONS)$/.test(p.request.method) ? p.request.method : '',
            url: '', targetSessionId: sid, requestId: chain ? chain.requestId : rows.length, hop: chain ? (chain.hop as number) + 1 : 0,
            incomplete: true, failed: false, redirect: false, downloadMs: null, totalMs: null,
          },
          ...(p.timestamp !== undefined && { s: p.timestamp }),
        };
        rows.push(q.r); setResp(q); reqs.set(key, q);
      } else if (prev) {
        if (method === NET_RESP) setResp(prev, p.response);
        if (method === NET_FIN || method === NET_FAIL) {
          prev.r.failed = method === NET_FAIL;
          endReq(prev, p.timestamp);
          reqs.delete(key);
        }
      }
      return;
    }
    const isData = p.type === 'Fetch' || p.type === 'XHR', tgt = () => src.sessionId ? { tabId: session.tabId, sessionId: src.sessionId } : session.root;
    if (method === NET_REQ && p.request && (full || isData)) {
      pending.delete(key);
      const url = p.request.url;
      if (!accepting || (stream && (pending.size >= 256 || !allowUrl?.(url))) || misses(url)) return;
      pending.set(key, { method: p.request.method, url: redactUrl(url), t: tgt(), id: p.requestId,
        ...(full && { type: p.type ?? 'Other', startedAt: (p.wallTime ?? 0) * 1000, durationMs: p.timestamp ?? 0 }) });
      return;
    }
    const resp = p.response, rUrl = resp?.url;
    // A collection captures in rounds: adopt a request that left between two of them when its answer arrives.
    if (stream && method === NET_RESP && !pending.has(key) && pending.size < 256 && isData && rUrl && allowUrl?.(rUrl) && !misses(rUrl))
      pending.set(key, { method: '', url: redactUrl(rUrl), t: tgt(), id: p.requestId });
    const call = pending.get(key);
    if (!call) return;
    if (method === NET_RESP && resp) {
      if (stream && rUrl && !allowUrl?.(rUrl)) { pending.delete(key); return; }
      call.status = resp.status;
      if (resp.mimeType) call.mime = resp.mimeType;
      if (full) call.headers = fromEntries(entries(resp.headers ?? {})
        .filter(([n]) => !/cookie/i.test(n) && !OMIT_HEADER_RE.test(n.trim()))
        .map(([n, v]) => [n, isSecretName(n) ? REDACTED : redactSensitiveText(String(v).slice(0, 2000))]));
      if (stream) {
        call.r = rateInfo(resp.headers);
        if (call.status > 499 || call.status === 401 || call.status === 403 || call.status === 429) { stream({ url: call.url, status: call.status, ...call.r }); pending.delete(key); }
      }
    } else if (method === NET_FIN || method === NET_FAIL) {
      pending.delete(key);
      if (stream) {
        if (!/json/i.test(call.mime ?? '')) return;
        const info = { url: call.url, ...(call.status !== undefined && { status: call.status }), ...call.r };
        const emit = (chunk: CollectChunk) => { if (open) stream({ ...info, ...chunk }); };
        const bad = { bodyError: true }, big = { skippedLarge: true };
        if (method === NET_FAIL) return emit(bad);
        if (bodies.size >= 32) return emit(big);
        const body = getBody(call)
          .then(r => emit(r.base64Encoded ? bad : r.body.length > 4e6 || enc.encode(r.body).length > 15e6 ? big : { body: redactRawBody(r.body) }),
            () => emit(bad)).finally(() => bodies.delete(body));
        bodies.add(body);
        return;
      }
      if (finished.length >= (full ? 500 : MAX_CAPTURED)) { dropped++; return; }
      if (full) { call.durationMs = round(((p.timestamp ?? 0) - (call.durationMs ?? 0)) * 1000); if (p.encodedDataLength) call.bytes = p.encodedDataLength; }
      if (method === NET_FAIL) call.error = redactSensitiveText(p.errorText ?? 'failed').slice(0, 120);
      else if (TEXT_MIME.test(call.mime ?? '') || (full && bodyRoom > 0 && (p.encodedDataLength ?? 0) < 5e5)) {
        call.d = getBody(call).then(r => {
          if (r.base64Encoded) { if (full) call.base64 = true; }
          else if (!full) call.body = r.body;
          else if (r.body.length <= 5e5 && (bodyRoom -= r.body.length) >= 0) call.body = redactRawBody(r.body);
        }, nop);
      }
      finished.push(call);
    }
  };

  onDebugger(onEvent);
  try { await trackNetwork(session); } catch (e) { offDebugger(onEvent); throw e; }
  return {
    async stop() {
      // The page may ask for its next page while this round waits for the current one.
      accepting = !!stream;
      const deadline = now() + min(3000, max(0, session.left())), rem = () => max(0, deadline - now());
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
      if (diagnostic) return { calls: [], log: rows, dropped, unfinished: reqs.size };
      const tail = { ...(dropped && { dropped }), ...(pending.size && { unfinished: pending.size }) };
      const strip = ({ t: _t, id: _i, d: _d, r: _r, ...c }: Pending) => c;
      if (full) return { calls: [], log: finished.map(strip), ...tail };
      let left = budget;
      const calls = finished.map(item => {
        const { body, ...c } = strip(item);
        if (!isStr(body)) return c;
        const { size, ...shaped } = shapeBodySized(body, left);
        left -= size;
        if (typeof shaped.body === 'object') delete c.mime;
        return { ...c, ...shaped };
      });
      return { calls, ...tail };
    },
  };
}
