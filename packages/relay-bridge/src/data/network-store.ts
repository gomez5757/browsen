import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { sanitizeOutput } from '../security/log-sanitizer.js';
import { isSensitive, scrubCollectionText, scrubText } from './scrub.js';

export type RawNetworkEntry = {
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
};

const entriesSchema = z.array(z.unknown()).max(1000);
const entrySchema = z.object({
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

const omittedHeaders = new Set(['set-cookie', 'cookie', 'authorization', 'proxy-authorization']);
const redacted = '[REDACTED]';

type StoredEntry = {
  summary: NetworkSummary;
  responseHeaders: Record<string, string>;
  body?: string;
  binary?: true;
  startedAt: number;
  durationMs: number;
};

type Capture = {
  entries: StoredEntry[];
  host: string;
  createdAt: number;
  size: number;
};

function scrubBodyText(text: string, scrub: (value: string) => string): string {
  // An uninterrupted alphabetic run cannot match the collection or email rules.
  return text.length > 4096 && /^[a-z]+$/i.test(text) ? sanitizeOutput(text) : scrub(text);
}

function scrubBody(body: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return scrubBodyText(body, scrubCollectionText);
  }
  try {
    return JSON.stringify(parsed, (key, value: unknown) => {
      if (isSensitive(key)) return redacted;
      return typeof value === 'string' ? scrubBodyText(value, scrubText) : value;
    });
  } catch {
    // A deeply nested JSON value can exceed the serializer's stack.
    return redacted;
  }
}

function prepareEntry(raw: z.infer<typeof entrySchema>, id: string, createdAt: number): StoredEntry {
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
  return {
    summary,
    responseHeaders,
    ...(base64 ? { binary: true } : body !== undefined && { body: scrubBody(body) }),
    startedAt: raw.startedAt ?? createdAt,
    durationMs: raw.durationMs ?? 0,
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

function harEntry({ summary, responseHeaders, body, startedAt, durationMs }: StoredEntry) {
  return {
    startedDateTime: new Date(startedAt).toISOString(),
    time: durationMs,
    request: {
      method: summary.method, url: summary.url, httpVersion: '',
      headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: -1,
    },
    response: {
      status: summary.status ?? 0, statusText: '', httpVersion: '',
      headers: Object.entries(responseHeaders).map(([name, value]) => ({ name, value })),
      cookies: [],
      content: {
        size: body === undefined ? (summary.bytes ?? 0) : Buffer.byteLength(body),
        mimeType: summary.mime ?? '',
        ...(body !== undefined && { text: body }),
      },
      redirectURL: '', headersSize: -1, bodySize: -1,
    },
    cache: {},
    timings: { send: 0, wait: durationMs, receive: 0 },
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

  add(entries: unknown, pageUrl?: string): { networkId: string; total: number; calls: NetworkSummary[]; more?: true } {
    const networkId = `n_${randomUUID()}`;
    const createdAt = this.now();
    this.expire(createdAt);
    const capture: Capture = { entries: [], host: fileHost(pageUrl), createdAt, size: 0 };
    const input = entriesSchema.safeParse(entries);
    const calls: NetworkSummary[] = [];
    let total = 0;
    for (const candidate of input.data ?? []) {
      const parsed = entrySchema.safeParse(candidate);
      if (!parsed.success) continue;
      const entry = prepareEntry(parsed.data, `r${++total}`, createdAt);
      if (calls.length < 30) calls.push({ ...entry.summary });
      if (capture.size > this.maxBytes) continue;
      capture.size += Buffer.byteLength(JSON.stringify(entry));
      if (capture.size <= this.maxBytes) capture.entries.push(entry);
      else capture.entries = [];
    }

    this.captures.set(networkId, capture);
    this.size += capture.size;
    for (const [id, stored] of this.captures) {
      if (this.captures.size <= this.maxLogs && this.size <= this.maxBytes) break;
      this.remove(id, stored);
    }
    return { networkId, total, calls, ...(total > calls.length && { more: true }) };
  }

  list(networkId: string, options?: { urlContains?: string; offset?: number; limit?: number }):
    { networkId: string; total: number; calls: NetworkSummary[]; next?: number } {
    const { entries } = this.capture(networkId);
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

  get(networkId: string, id: string, maxChars = 20_000): NetworkDetail {
    const entry = this.capture(networkId).entries.find(({ summary }) => summary.id === id);
    if (!entry) throw new Error('REQUEST_NOT_FOUND');
    const { summary, responseHeaders, body, binary } = entry;
    const limit = clampInteger(maxChars, 500, 200_000, 20_000);
    return {
      ...summary, responseHeaders: { ...responseHeaders },
      ...(body !== undefined && { body: body.slice(0, limit) }),
      ...(body !== undefined && body.length > limit && { truncated: true }),
      ...(binary && { binary }),
    };
  }

  async har(networkId: string, dir = this.harDir): Promise<{ file: string; entries: number }> {
    const capture = this.capture(networkId);
    const entries = capture.entries.map(harEntry);
    const json = JSON.stringify({ log: { version: '1.2', creator: { name: 'Browsen', version: '1.0' }, entries } });
    const iso = new Date(capture.createdAt).toISOString();
    const stamp = `${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}`;
    const name = `${capture.host}-${stamp}`;

    await mkdir(dir, { recursive: true });
    for (let suffix = 1; ; suffix++) {
      const file = join(dir, `${name}${suffix === 1 ? '' : `-${suffix}`}.har`);
      try {
        await writeFile(file, json, { flag: 'wx', mode: 0o600 });
        return { file, entries: entries.length };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
    }
  }

  private capture(networkId: string): Capture {
    this.expire(this.now());
    const capture = this.captures.get(networkId);
    if (!capture) throw new Error('NETWORK_NOT_FOUND');
    return capture;
  }

  private expire(now: number): void {
    for (const [id, capture] of this.captures) {
      if (now - capture.createdAt >= this.ttlMs) this.remove(id, capture);
    }
  }

  private remove(id: string, capture: Capture): void {
    this.captures.delete(id);
    this.size -= capture.size;
  }
}
