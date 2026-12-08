export type StateSource = 'next' | 'nuxt' | 'react_query' | 'apollo' | 'json_ld';
export type StateScalar = string | number | boolean | null;

export interface StateBlock {
  source: StateSource;
  text: string;
}

export type StateAllowlist = Readonly<Partial<Record<StateSource, readonly (readonly string[])[]>>>;

export type StatePeekResult =
  | { available: true; fields: { source: StateSource; block: number; path: readonly string[]; value: StateScalar }[] }
  | { available: false; reason: 'absent' | 'no_allowlisted_fields' | 'invalid_json' | 'size_limit' };

const maxBlocks = 16;
const maxBlockBytes = 128 * 1024;
const maxTotalBytes = 256 * 1024;
const maxFields = 128;
const maxDepth = 16;
const maxValueLength = 4096;

const scriptSources = new Map<string, StateSource>([
  ['__NEXT_DATA__', 'next'],
  ['__NUXT__', 'nuxt'],
  ['__NUXT_DATA__', 'nuxt'],
  ['__REACT_QUERY_STATE__', 'react_query'],
  ['__REACT_QUERY_DEHYDRATED_STATE__', 'react_query'],
  ['__APOLLO_STATE__', 'apollo'],
]);

/** Reads inert JSON scripts from a trusted DOM adapter or isolated world. */
export function peekDocumentState(document: Pick<Document, 'querySelectorAll'>, allowlist: StateAllowlist): StatePeekResult {
  const scripts = document.querySelectorAll<HTMLScriptElement>('script[type="application/json" i], script[type="application/ld+json" i]');
  const blocks: StateBlock[] = [];
  for (const script of scripts) {
    const source = script.type.toLowerCase() === 'application/ld+json' ? 'json_ld' : scriptSources.get(script.id);
    if (!source || !allowlist[source]?.length) continue;
    if (blocks.length === maxBlocks) return { available: false, reason: 'size_limit' };
    const text = script.textContent ?? '';
    if (text.length > maxBlockBytes) return { available: false, reason: 'size_limit' };
    blocks.push({ source, text });
  }
  return peekHydratedState(blocks, allowlist);
}

/** Accepts serialized JSON from the collector. Paths come from bridge policy and select scalar leaves only. */
export function peekHydratedState(blocks: readonly StateBlock[], allowlist: StateAllowlist): StatePeekResult {
  if (!blocks.length) return { available: false, reason: 'absent' };
  if (blocks.length > maxBlocks) return { available: false, reason: 'size_limit' };

  let totalBytes = 0;
  let invalidJson = false;
  const fields: Extract<StatePeekResult, { available: true }>['fields'] = [];
  for (const [block, candidate] of blocks.entries()) {
    const source = Object.getOwnPropertyDescriptor(candidate, 'source')?.value as StateSource | undefined;
    if (typeof source !== 'string' || !Object.hasOwn(allowlist, source)) continue;
    const paths = allowlist[source];
    if (!paths?.length) continue;
    const text: unknown = Object.getOwnPropertyDescriptor(candidate, 'text')?.value;
    if (typeof text !== 'string') {
      invalidJson = true;
      continue;
    }
    if (text.length > maxBlockBytes || paths.length > maxFields) return { available: false, reason: 'size_limit' };
    const bytes = new TextEncoder().encode(text).byteLength;
    totalBytes += bytes;
    if (bytes > maxBlockBytes || totalBytes > maxTotalBytes) return { available: false, reason: 'size_limit' };

    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      invalidJson = true;
      continue;
    }
    for (const path of paths) {
      if (path.length > maxDepth) return { available: false, reason: 'size_limit' };
      let value: unknown = payload;
      for (const segment of path) {
        const descriptor = value !== null && typeof value === 'object' && segment !== 'length'
          ? Object.getOwnPropertyDescriptor(value, segment)
          : undefined;
        value = descriptor?.value;
      }
      if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)))) {
        if (fields.length === maxFields || (typeof value === 'string' && value.length > maxValueLength)) {
          return { available: false, reason: 'size_limit' };
        }
        fields.push({ source, block, path: [...path], value });
      }
    }
  }
  if (fields.length) return { available: true, fields };
  return { available: false, reason: invalidJson ? 'invalid_json' : 'no_allowlisted_fields' };
}
