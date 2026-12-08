import { z } from 'zod';
import { evaluate, requireAuthority } from './authority.js';
import { DriverError } from './transport.js';
import type { CdpTransport, DriverScope } from './transport.js';

const fetchOptions = z.strictObject({
  url: z.string().min(1).max(8192),
  method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
  jsonBody: z.string().max(256 * 1024).optional(),
  timeoutMs: z.int().positive().max(120_000).default(15_000),
}).refine(({ method, jsonBody }) => jsonBody === undefined || (method !== 'GET' && method !== 'HEAD'));

export type SessionFetchOptions = z.input<typeof fetchOptions>;
export interface SessionFetchResult { status: number; body: string }
export type FetchSanitizer = (result: SessionFetchResult, scope: DriverScope) => SessionFetchResult;

async function fetchFromDocument(url: string, origin: string, method: string, body: string | undefined, timeoutMs: number) {
  if (location.origin !== origin) return { denied: true } as const;
  const response = await fetch(url, {
    method,
    mode: 'same-origin',
    credentials: 'same-origin',
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
    ...(body === undefined ? {} : { body, headers: { 'Content-Type': 'application/json' } }),
  });
  if (response.type === 'opaqueredirect' || response.redirected || new URL(response.url).origin !== origin) {
    return { responseBlocked: true } as const;
  }
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let result = '';
  let bytes = 0;
  if (reader) {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 256 * 1024) {
          void reader.cancel().catch(() => {});
          return { tooLarge: true } as const;
        }
        result += decoder.decode(value, { stream: true });
      }
    } finally {
      reader.releaseLock();
    }
  }
  return { status: response.status, body: result + decoder.decode() };
}

export async function fetchInSession(
  transport: CdpTransport, sanitize: FetchSanitizer, scope: DriverScope, input: SessionFetchOptions, signal: AbortSignal,
): Promise<SessionFetchResult> {
  const options = fetchOptions.parse(input);
  const isWrite = options.method !== 'GET' && options.method !== 'HEAD';
  let url: URL;
  try { url = new URL(options.url, scope.origin); } catch {
    throw new DriverError('INVALID_REQUEST', 'Invalid request URL');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.origin !== scope.origin || url.username || url.password) {
    throw new DriverError('POLICY_DENIED', 'Request is outside the authorized origin');
  }
  const operation = { kind: 'fetch', url: url.href, method: options.method } as const;
  const target = requireAuthority(transport, scope, operation);
  const expression = '(' + fetchFromDocument.toString() + ')(' +
    [url.href, scope.origin, options.method, options.jsonBody ?? null, options.timeoutMs]
      .map(value => value === null ? 'undefined' : JSON.stringify(value)).join(',') + ')';
  const deadline = AbortSignal.timeout(options.timeoutMs);
  let result: Awaited<ReturnType<typeof fetchFromDocument>>;
  try {
    result = await evaluate(transport, scope.document.tabId, target, expression, AbortSignal.any([signal, deadline]));
  } catch {
    signal.throwIfAborted();
    throw new DriverError('UNKNOWN_RESULT', 'The request result could not be confirmed');
  }
  if ('denied' in result) throw new DriverError('POLICY_DENIED', 'Document origin changed before sending the request');
  if ('responseBlocked' in result) {
    if (isWrite) {
      throw new DriverError('UNKNOWN_RESULT', 'A write was sent before its response was blocked. Do not retry automatically.');
    }
    throw new DriverError('POLICY_DENIED', 'Response was stopped at an origin or redirect boundary');
  }
  if ('tooLarge' in result) throw new DriverError('ATTACHMENT_TOO_LARGE', 'Response is larger than 256 KiB');
  signal.throwIfAborted();
  try {
    requireAuthority(transport, scope, operation);
  } catch (error) {
    if (!isWrite) throw error;
    throw new DriverError('UNKNOWN_RESULT', 'A write was sent before its response was blocked. Do not retry automatically.');
  }
  return sanitize(result, scope);
}
