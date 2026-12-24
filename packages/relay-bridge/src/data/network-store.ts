import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { buildWaterfall, exportUrl, timingSchema, waterfall, type NetworkTiming } from '../diagnostics/waterfall.js';
import { sanitizeOutput } from '../security/log-sanitizer.js';
import { isSensitive, scrubCollectionText, scrubText } from './scrub.js';

export type RawNetworkEntry = NetworkTiming & {
  timings?: NetworkTiming;
  method: string;
  url: string;
  type?: string;
  status?: number;
  mime?: string;
  headers?: Record<string, string>;
  body?: string;
  base64?: boolean;
  error?: string;
  bytes?: number;
  startedAt?: number;
  durationMs?: number;
};

export type NetworkSummary = {
  id: string;
  method: string;
  url: string;
  status?: number;
  type?: string;
  mime?: string;
  bytes?: number;
  error?: string;
};

export type NetworkDetail = NetworkSummary & {
  responseHeaders: Record<string, string>;
  body?: string;
  binary?: true;
  truncated?: true;
  /** The offset that reads the rest of the body. */
  next?: number;
};

const entriesSchema = z.array(z.unknown()).max(1000);
const entrySchema = timingSchema.extend({
  timings: timingSchema.optional(),
  method: z.string().min(1).max(64),
  url: z.string().min(1).max(16_384),
  type: z.string().max(128).optional(),
  status: z.int().min(0).max(999).optional(),
  mime: z.string().max(512).optional(),
  headers: z.record(z.string().min(1).max(256), z.string().max(16_384))
    .refine(headers => Object.keys(headers).length <= 256).optional(),
  body: z.string().max(500_000).optional(),
  base64: z.boolean().optional(),
  error: z.string().max(4096).optional(),
  bytes: z.number().nonnegative().optional(),
  startedAt: z.number().min(-8.64e15).max(8.64e15).optional(),
  durationMs: z.number().nonnegative().optional(),
});

const diagnosticEntrySchema = timingSchema.pick({
  queueMs: true, dnsMs: true, connectMs: true, tlsMs: true,
  sendMs: true, ttfbMs: true, downloadMs: true, totalMs: true,
}).extend({
  url: z.literal(''),
  method: z.enum(['', 'GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS']),
  targetSessionId: z.int().nonnegative(),
  requestId: z.int().nonnegative(),
  hop: z.int().nonnegative(),
  status: z.int().min(0).max(999).nullish(),
  protocol: z.string().nullish(),
  connectionReused: z.boolean().nullish(),
  fromDiskCache: z.boolean().nullish(),
  incomplete: z.boolean(),
  failed: z.boolean(),
}).transform(({ hop, status, protocol, connectionReused, fromDiskCache, incomplete, failed,
  targetSessionId: _session, requestId: _request, ...entry }): z.output<typeof entrySchema> => ({
  ...entry,
  status: status ?? undefined,
  protocol: protocol && /^(?:http\/(?:0\.9|1\.[01]|2(?:\.0)?|3(?:\.0)?)|h2c?|h3(?:-\d{1,2})?|quic)$/i.test(protocol)
    ? protocol : undefined,
  connectionReused: connectionReused ?? undefined,
  fromCache: fromDiskCache ?? undefined,
  redirectHop: hop,
  incomplete: incomplete || failed,
}));
const capturedEntrySchema = entrySchema.or(diagnosticEntrySchema);

const omittedHeaders = new Set(['set-cookie', 'cookie', 'authorization', 'proxy-authorization']);
const redacted = '[REDACTED]';

type StoredEntry = {
  summary: NetworkSummary;
  responseHeaders: Record<string, string>;
  body?: string;
  binary?: true;
  startedAt: number;
  timing: NetworkTiming;
  normalized: boolean;
};

type Owner = { session: symbol; tabId: number | undefined; ownerId?: string }
  | { ownerId: string; session?: symbol; tabId?: number };
type Capture = {
  owner: { session: symbol | undefined; tabId: number | undefined; ownerId: string | undefined } | undefined;
  expiry?: NodeJS.Timeout;
  entries: StoredEntry[];
  host: string;
  createdAt: number;
  size: number;
};

function scrubBodyText(text: string, scrub: (value: string) => string): string {
  // An uninterrupted alphabetic run cannot match the collection or email rules.
  return text.length > 4096 && /^[a-z]+$/i.test(text) ? sanitizeOutput(text) : scrub(text);
}

// Found by the tester on 2026-12-24: whole bodies kept the keys that every other reply hides, as "pass" or "codigo_sms".
const secretKey = /(?:^|_)(?:(?:user|my)?_?pass|pasw|passcode|secreto)$|passw|passphrase|c[oó]digo_(?:sms|verif|segur|acceso)|(?:sms|otp|verification|security)_?code|(?:recovery|backup)_(?:key|code)/i;
const hidesValue = (key: string) => isSensitive(key) || secretKey.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[\s-]+/g, '_'));

function scrubBody(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return scrubBodyText(body, scrubCollectionText);
  }
  try {
    return JSON.stringify(parsed, (key, value: unknown) => {
      if (typeof value !== 'boolean' && hidesValue(key)) return redacted;
      return typeof value === 'string' ? scrubBodyText(value, scrubText) : value;
    });
  } catch {
    // A deeply nested JSON value can exceed the serializer's stack.
    return redacted;
  }
}

function prepareEntry(raw: z.output<typeof entrySchema>, id: string, createdAt: number): StoredEntry {
  const { method, url, status, type, mime, bytes, error, headers, body, base64 } = raw;
  const summary: NetworkSummary = {
    id,
    method: scrubText(method),
    url: scrubText(url),
    ...(status !== undefined && { status }),
    ...(type !== undefined && { type: scrubText(type) }),
    ...(mime !== undefined && { mime: scrubText(mime) }),
    ...(bytes !== undefined && { bytes }),
    ...(error !== undefined && { error: scrubCollectionText(error) }),
  };
  const responseHeaders = Object.fromEntries(Object.entries(headers ?? {})
    .filter(([name]) => !omittedHeaders.has(name.trim().toLowerCase()))
    .map(([name, value]) => [
      scrubText(name),
      isSensitive(name.replaceAll('-', '_')) ? redacted : scrubCollectionText(value),
    ]));
  const phases = timingSchema.parse(raw);
  const timing = { ...phases, ...raw.timings };
  timing.totalMs ??= raw.durationMs;
  if (error || status === 206) timing.incomplete = true;
  return {
    summary,
    responseHeaders,
    ...(base64 ? { binary: true } : body !== undefined && { body: scrubBody(body) }),
    startedAt: raw.startedAt ?? createdAt,
    timing,
    normalized: raw.timings !== undefined || Object.keys(phases).length > 0,
  };
}

function fileHost(pageUrl?: string): string {
  const hostname = URL.parse(pageUrl ?? '')?.hostname ?? '';
  const host = hostname.replace(/[^a-z0-9.-]/gi, '-').slice(0, 200);
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])\./i.test(host)) return `_${host}`;
  return host || 'pagina';
}

function clampInteger(value: number, min: number, max: number, fallback: number): number {
  return Number.isNaN(value) ? fallback : Math.min(max, Math.max(min, Math.trunc(value)));
}

function harEntry({ summary, responseHeaders, body, startedAt, timing }: StoredEntry, strict: boolean) {
  const t = waterfall(timing);
  const { sendMs, ttfbMs, downloadMs } = t;
  if (strict && (sendMs === null || ttfbMs === null || downloadMs === null)) return undefined;
  const httpVersion = t.protocol ?? '';
  const time = (t.queueMs ?? 0) + (t.dnsMs ?? 0) + (t.connectMs ?? 0)
    + (sendMs ?? 0) + (ttfbMs ?? 0) + (downloadMs ?? 0);
  const headers = strict ? [] : Object.entries(responseHeaders)
    .filter(([name]) => !omittedHeaders.has(name.trim().toLowerCase()))
    .map(([name, value]) => ({
      name: scrubText(name),
      value: isSensitive(name.replaceAll('-', '_')) || /[?&=]/.test(value) ? redacted : scrubCollectionText(value),
    }));
  const text = !strict && body !== undefined && summary.mime === 'text/plain' && !/[?=&]/.test(body)
    ? scrubBody(body) : undefined;
  return {
    startedDateTime: new Date(startedAt).toISOString(),
    time: strict ? time : t.totalMs ?? 0,
    ...(strict && { _estimated: t.estimated, _incomplete: t.incomplete, _redirectHop: t.redirectHop,
      _connectionReused: t.connectionReused, _fromCache: t.fromCache, _elapsedMs: t.totalMs }),
    request: {
      method: scrubText(summary.method), url: exportUrl(summary.url), httpVersion,
      headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: -1,
    },
    response: {
      status: summary.status ?? 0, statusText: '', httpVersion, headers,
      cookies: [],
      content: {
        size: summary.bytes ?? (body === undefined ? 0 : Buffer.byteLength(body)),
        mimeType: scrubText(summary.mime?.split(';')[0] ?? ''),
        ...(text !== undefined && { text }),
      },
      redirectURL: '', headersSize: -1, bodySize: -1,
    },
    cache: {},
    timings: strict ? {
      blocked: t.queueMs ?? -1, dns: t.dnsMs ?? -1, connect: t.connectMs ?? -1, ssl: t.tlsMs ?? -1,
      send: sendMs, wait: ttfbMs, receive: downloadMs,
    } : { send: null, wait: null, receive: null },
  };
}

export class NetworkStore {
  private readonly now: () => number;
  private readonly maxLogs: number;
  private readonly maxBytes: number;
  private readonly ttlMs: number;
  private readonly harDir: string;
  private readonly captures = new Map<string, Capture>();
  private size = 0;

  constructor(options?: { now?: () => number; maxLogs?: number; maxBytes?: number; ttlMs?: number; harDir?: string }) {
    this.now = options?.now ?? Date.now;
    this.maxLogs = Math.max(0, options?.maxLogs ?? 5);
    this.maxBytes = Math.max(0, options?.maxBytes ?? 20 * 1024 * 1024);
    this.ttlMs = options?.ttlMs ?? 30 * 60_000;
    this.harDir = resolve(options?.harDir ?? join(homedir(), 'Downloads', 'Browsen', 'red'));
  }

  add(entries: unknown, pageUrl?: string, owner?: Owner): { networkId: string; total: number; calls: NetworkSummary[]; more?: true } {
    const networkId = `n_${randomUUID()}`;
    const createdAt = this.now();
    this.expire(createdAt);
    const capture: Capture = { entries: [], host: fileHost(pageUrl), createdAt, size: 0,
      owner: owner && { session: owner.session, tabId: owner.tabId, ownerId: owner.ownerId } };
    const input = entriesSchema.safeParse(entries);
    const calls: NetworkSummary[] = [];
    let total = 0;
    for (const candidate of input.data ?? []) {
      const parsed = capturedEntrySchema.safeParse(candidate);
      if (!parsed.success) continue;
      const entry = prepareEntry(parsed.data, `r${++total}`, createdAt);
      if (entry.summary.url === '') capture.host = 'pagina';
      if (calls.length < 30) calls.push({ ...entry.summary });
      if (capture.size > this.maxBytes) continue;
      // Count the retained UTF-8 body without serializing another copy of it.
      const { body, ...metadata } = entry;
      capture.size += Buffer.byteLength(JSON.stringify(metadata)) + (body === undefined ? 0 : Buffer.byteLength(body));
      if (capture.size <= this.maxBytes) capture.entries.push(entry);
      else capture.entries = [];
    }

    const result = { networkId, total, calls, ...(total > calls.length && { more: true as const }) };
    if (capture.size > this.maxBytes) return result;
    this.captures.set(networkId, capture);
    this.size += capture.size;
    for (const [id, stored] of this.captures) {
      if (this.captures.size <= this.maxLogs && this.size <= this.maxBytes) break;
      this.remove(id, stored);
    }
    if (this.captures.has(networkId) && Number.isFinite(this.ttlMs)) {
      capture.expiry = setTimeout(() => this.expire(this.now()), Math.max(0, this.ttlMs - (this.now() - createdAt))).unref();
    }
    return result;
  }

  purge(session?: symbol, tabId?: number): void {
    for (const [id, capture] of this.captures) {
      const owner = capture.owner;
      if (session !== undefined && owner?.session !== session) continue;
      if (tabId !== undefined && owner?.tabId !== tabId) continue;
      this.remove(id, capture);
    }
  }

  list(networkId: string, options?: { urlContains?: string; offset?: number; limit?: number; ownerId?: string }):
    { networkId: string; total: number; calls: NetworkSummary[]; next?: number } {
    const { entries } = this.capture(networkId, options?.ownerId);
    const query = options?.urlContains?.toLowerCase();
    const matches = query ? entries.filter(({ summary }) => summary.url.toLowerCase().includes(query)) : entries;
    const offset = clampInteger(options?.offset ?? 0, 0, matches.length, 0);
    const limit = clampInteger(options?.limit ?? 50, 1, 200, 50);
    const end = offset + limit;
    return {
      networkId, total: matches.length,
      calls: matches.slice(offset, end).map(({ summary }) => ({ ...summary })),
      ...(end < matches.length && { next: end }),
    };
  }

  get(networkId: string, id: string, maxChars = 20_000, ownerId?: string, offset = 0): NetworkDetail {
    const entry = this.capture(networkId, ownerId).entries.find(({ summary }) => summary.id === id);
    if (!entry) throw new Error('REQUEST_NOT_FOUND');
    const { summary, responseHeaders, body, binary } = entry;
    const limit = clampInteger(maxChars, 500, 200_000, 20_000);
    return {
      ...summary, responseHeaders: { ...responseHeaders },
      ...(body !== undefined && { body: body.slice(offset, offset + limit) }),
      ...(body !== undefined && body.length > offset + limit && { truncated: true, next: offset + limit }),
      ...(binary && { binary }),
    };
  }

  waterfall(captureId: string, options?: { ownerId?: string; offset?: number }) {
    return { captureId, ...buildWaterfall(this.capture(captureId, options?.ownerId).entries, options?.offset) };
  }

  async har(networkId: string, dir = this.harDir, options?: { strict?: boolean; ownerId?: string }) {
    const capture = this.capture(networkId, options?.ownerId);
    // Keep the historical format only for captures without any phase metadata.
    const strict = options?.strict === true || capture.entries.some(entry => entry.normalized);
    const entries = capture.entries.map(entry => harEntry(entry, strict)).filter(entry => entry !== undefined);
    const json = JSON.stringify({ log: { version: '1.2', creator: { name: 'Browsen', version: '1.0' }, entries } });
    const iso = new Date(capture.createdAt).toISOString();
    const stamp = `${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}`;
    const name = `${capture.host}-${stamp}`;

    await mkdir(dir, { recursive: true });
    for (let suffix = 1; ; suffix++) {
      const file = join(dir, `${name}${suffix === 1 ? '' : `-${suffix}`}.har`);
      try {
        await writeFile(file, json, { flag: 'wx', mode: 0o600 });
        return { file, entries: entries.length, ...(strict && { excluded: capture.entries.length - entries.length }) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  private capture(networkId: string, ownerId?: string): Capture {
    this.expire(this.now());
    const capture = this.captures.get(networkId);
    if (!capture || capture.owner?.ownerId !== ownerId) throw new Error('NETWORK_NOT_FOUND');
    return capture;
  }

  private expire(now: number): void {
    for (const [id, capture] of this.captures) {
      if (now - capture.createdAt >= this.ttlMs) this.remove(id, capture);
    }
  }

  private remove(id: string, capture: Capture): void {
    clearTimeout(capture.expiry);
    this.captures.delete(id);
    this.size -= capture.size;
  }
}
