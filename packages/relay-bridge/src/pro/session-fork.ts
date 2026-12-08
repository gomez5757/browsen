import { randomUUID } from 'node:crypto';

type FieldValue = string | number | boolean | null;

export interface ForkSource {
  url: string;
  scroll: { x: number; y: number };
  formState?: Readonly<Record<string, FieldValue>>;
  sessionStorage?: Readonly<Record<string, string>>;
}

export interface ForkOptions {
  publicFormKeys?: readonly string[];
  publicStorageKeys?: readonly string[];
}

const sensitive = /pass(?:word|code)?|secret|token|cookie|auth|csrf|xsrf|api[-_.\s]*key|credential|session|otp|pin|cvv/i;

function copyPublicFields<T>(
  fields: Readonly<Record<string, T>> | undefined,
  keys: readonly string[] | undefined,
  isPublicValue: (value: unknown) => boolean,
) {
  const result: Record<string, T> = Object.create(null);
  for (const key of keys ?? []) {
    if (!fields || !Object.hasOwn(fields, key) || sensitive.test(key)) continue;
    const value = fields[key];
    if (value !== undefined && isPublicValue(value)) result[key] = value;
  }
  return Object.freeze(result);
}

export function sessionFork(source: ForkSource, options: ForkOptions = {}) {
  const url = new URL(source.url);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Expected an HTTP(S) page');
  url.username = '';
  url.password = '';
  if (!Number.isFinite(source.scroll.x) || !Number.isFinite(source.scroll.y)) {
    throw new Error('Invalid scroll position');
  }

  return Object.freeze({
    sandboxId: randomUUID(),
    url: url.href,
    scroll: Object.freeze({ x: source.scroll.x, y: source.scroll.y }),
    formState: copyPublicFields(source.formState, options.publicFormKeys, (value) =>
      value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value),
    ),
    ...(options.publicStorageKeys && source.sessionStorage
      ? { sessionStorage: copyPublicFields(source.sessionStorage, options.publicStorageKeys, (value) => typeof value === 'string') }
      : {}),
    sideEffectsDisabled: true as const,
    warning: 'Cookies used by the server remain shared unless you use a separate browser profile.',
  });
}
