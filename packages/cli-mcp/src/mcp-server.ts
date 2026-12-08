import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import type { Readable, Writable } from 'node:stream';
import { AuthorityModeSchema, MAX_FRAME_BYTES } from '@browsen/core-protocol';
import type { AuthorityMode } from '@browsen/core-protocol';
import { z } from 'zod';
import { BASE_SPACE, sessionSpace } from './agent-space.js';
import { requestBridge } from './bridge.js';
import { findTool, listTools } from './tools.js';
import type { ToolName } from './tools.js';

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const { version: serverVersion } = z.object({ version: z.string() }).parse(
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')),
);
const requestId = z.union([z.string(), z.int()]);
const cancelled = z.object({ requestId });
const maxActiveRequests = 16;
const executionTools = new Set<ToolName>(['browsen_run', 'browsen_act', 'browsen_batch_act', 'browsen_recipe_run']);
const stripTabIdTools = new Set<ToolName>([
  ...executionTools, 'browsen_tree', 'browsen_read', 'browsen_screenshot', 'browsen_diagnostics', 'browsen_timings',
  'browsen_state_peek', 'browsen_fetch_in_session',
]);
stripTabIdTools.delete('browsen_recipe_run');
const semanticStepKeys = ['text', 'tree', 'download', 'dialog', 'url', 'ref', 'value', 'secret'];
const pageTools = new Set<ToolName>([
  ...executionTools, 'browsen_tabs', 'browsen_spaces', 'browsen_open', 'browsen_tree', 'browsen_read', 'browsen_screenshot',
  'browsen_timings', 'browsen_diagnostics', 'browsen_snapshot', 'browsen_state_peek', 'browsen_extract_table',
  'browsen_extract_fields', 'browsen_query', 'browsen_page_cursor', 'browsen_reconcile_preview', 'browsen_wait_settled', 'browsen_fetch_in_session',
  'browsen_download_watch',
]);
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function compactTreeObject(tree: Record<string, unknown>, nestedDiffMetadata: boolean): Record<string, unknown> {
  if (tree.diff === true && tree.unchanged === true) return { diff: true, unchanged: true };
  const dropDiffSite = nestedDiffMetadata && tree.diff === true;
  const textVal = typeof tree.text === 'string' ? tree.text : '';
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(tree)) {
    if (k === 'savedChars' || k === 'unchangedLines') continue;
    if (k === 'truncated' && v === false) continue;
    if (k === 'unchanged' && v === false) continue;
    if (dropDiffSite && (k === 'url' || k === 'title' || k === 'frames')) continue;
    if (k === 'frames' && v === 1) continue;
    if (k === 'title' && (v === '' || (typeof v === 'string' && (textVal === `# ${v}` || textVal.startsWith(`# ${v}\n`))))) continue;
    out[k] = v;
  }
  return out;
}

/** Rows as value arrays under one column list. Undefined unless every row has exactly those keys, so nothing is lost. */
function columnar(rows: unknown, columns?: unknown): { columns: string[]; rows: unknown[][] } | undefined {
  if (!Array.isArray(rows) || !rows.length || !rows.every(isPlainObject)) return undefined;
  const cols = Array.isArray(columns) && columns.every((col): col is string => typeof col === 'string') ? columns : Object.keys(rows[0]!);
  if (new Set(cols).size !== cols.length) return undefined;
  if (!rows.every(row => Object.keys(row).length === cols.length && cols.every(col => Object.hasOwn(row, col)))) return undefined;
  return { columns: cols, rows: rows.map(row => cols.map(col => row[col])) };
}

function withColumnarRows(out: Record<string, unknown>): Record<string, unknown> {
  const table = columnar(out.rows);
  if (!table) return out;
  const result: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(out)) {
    if (k === 'rows') Object.assign(result, table);
    else if (k !== 'columns') result[k] = v;
  }
  return result;
}

function compactToolResult(name: ToolName, result: Record<string, unknown>, reqArgs: Record<string, unknown> = {}): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(result)) {
    if (k === 'tabId' && stripTabIdTools.has(name)) continue;
    out[k] = v;
  }
  if (name === 'browsen_tree') return compactTreeObject(out, false);
  if (name === 'browsen_open') {
    if (typeof reqArgs.url === 'string' && out.url === reqArgs.url) delete out.url;
    const reqSpace = typeof reqArgs.space === 'string' && reqArgs.space.trim() ? reqArgs.space.trim() : BASE_SPACE;
    if (out.space === reqSpace) delete out.space;
    return out;
  }
  if (name === 'browsen_read') {
    if (out.truncated === false) delete out.truncated;
    delete out.wordCount;
    return out;
  }
  if (name === 'browsen_extract_table') {
    if (out.truncated === false) delete out.truncated;
    if (out.totalRows !== undefined && out.totalRows === out.rowCount) delete out.totalRows;
    const preview = columnar(out.preview, out.columns);
    if (preview && out.columns) out.preview = preview.rows;
    return out;
  }
  if (name === 'browsen_query') {
    if (typeof reqArgs.snapshotId === 'string' && out.snapshotId === reqArgs.snapshotId) delete out.snapshotId;
    return withColumnarRows(out);
  }
  if (name === 'browsen_page_cursor') return withColumnarRows(out);
  if (name === 'browsen_reconcile_preview') {
    if (out.truncated === false) delete out.truncated;
    return out;
  }
  if (name === 'browsen_screenshot') {
    delete out.bytes;
    return out;
  }
  if (name === 'browsen_state_peek') {
    if (Array.isArray(out.blocks)) {
      out.blocks = out.blocks.map((block, index) => {
        if (!isPlainObject(block) || block.block !== index) return block;
        const { block: _, ...rest } = block;
        return rest;
      });
    }
    if (Array.isArray(out.fields)) {
      const allBlockZero = out.fields.every(field => isPlainObject(field) && field.block === 0);
      const singleSource = Array.isArray(reqArgs.sources) && reqArgs.sources.length === 1 ? reqArgs.sources[0] : undefined;
      const allSameSource = singleSource !== undefined && out.fields.every(field => isPlainObject(field) && field.source === singleSource);
      if (allBlockZero || allSameSource) {
        out.fields = out.fields.map(field => {
          if (!isPlainObject(field)) return field;
          const next = { ...field };
          if (allBlockZero) delete next.block;
          if (allSameSource) delete next.source;
          return next;
        });
      }
    }
    return out;
  }
  if (name === 'browsen_diagnostics') {
    if (out.truncated === false) delete out.truncated;
    if (Array.isArray(out.slowRequests) && out.slowRequests.length === 0) delete out.slowRequests;
    if (Array.isArray(out.console) && Array.isArray(out.failedRequests)) {
      const failedUrls = new Set(
        out.failedRequests.filter(isPlainObject).map(entry => entry.url).filter((url): url is string => typeof url === 'string'),
      );
      if (failedUrls.size) {
        out.console = out.console.filter(entry =>
          !(isPlainObject(entry) && entry.source === 'network' && typeof entry.url === 'string' && failedUrls.has(entry.url)));
      }
    }
    return out;
  }
  if (executionTools.has(name) && out.ok === true) {
    if (Array.isArray(out.results)) {
      const steps = Array.isArray(out.steps) ? out.steps : [];
      const hasStepId = steps.some(s => isPlainObject(s) && typeof s.id === 'string');
      const allSimpleOk = out.results.every(r =>
        isPlainObject(r) && r.ok === true && !semanticStepKeys.some(key => key in r));
      if (allSimpleOk && !hasStepId) {
        delete out.results;
        delete out.steps;
        out.done = result.results && Array.isArray(result.results) ? result.results.length : 0;
      } else {
        if (steps.length) {
          out.results = out.results.map((r, index) => {
            const stepMeta = isPlainObject(steps[index]) ? steps[index] : undefined;
            return isPlainObject(r) && typeof stepMeta?.id === 'string' && !('id' in r)
              ? { id: stepMeta.id, ...r } : r;
          });
        }
        delete out.steps;
      }
    }
    if (isPlainObject(out.tree)) out.tree = compactTreeObject(out.tree, true);
  }
  return out;
}
const request = z.looseObject({
  jsonrpc: z.literal('2.0'),
  id: requestId.optional(),
  method: z.string(),
  params: z.record(z.string(), z.unknown()).optional(),
});
const initialize = z.object({
  protocolVersion: z.string(),
  capabilities: z.record(z.string(), z.unknown()),
  clientInfo: z.object({ name: z.string(), version: z.string() }),
});
const call = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() });

function isIntegerToken(source: string): boolean {
  const [mantissa = '', exponent = '0'] = source.toLowerCase().split('e');
  const [whole = '', fraction = ''] = mantissa.split('.');
  const digits = whole.replace('-', '') + fraction;
  let significantLength = digits.length;
  while (significantLength > 0 && digits[significantLength - 1] === '0') significantLength--;
  // The exponent can only shift the decimal point past digits that are zero.
  return significantLength === 0 || fraction.length - Number(exponent) <= digits.length - significantLength;
}

export interface ToolBackend {
  /** Execute through the bridge's authority checks and return only its sanitized result. */
  execute(name: ToolName, args: unknown, mode: AuthorityMode, signal?: AbortSignal): Promise<unknown>;
}

async function* messages(input: Readable): AsyncGenerator<string | null> {
  let parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of input as AsyncIterable<Buffer>) {
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      const end = newline === -1 ? chunk.length : newline;
      size += end - start;
      if (size > MAX_FRAME_BYTES) parts = [];
      else if (end > start) parts.push(chunk.subarray(start, end));
      if (newline === -1) break;
      yield size > MAX_FRAME_BYTES ? null : Buffer.concat(parts, size).toString('utf8');
      parts = [];
      size = 0;
      start = newline + 1;
    }
  }
  if (size > 0) yield size > MAX_FRAME_BYTES ? null : Buffer.concat(parts, size).toString('utf8');
}

// Tools that work in an agent space get this session's own one when the agent names none or the shared default.
function withSessionSpace(name: ToolName, args: Record<string, unknown>, space: () => string): Record<string, unknown> {
  const recipeRun = name === 'browsen_recipe_run' && args.recipeId !== undefined &&
    ['record', 'action', 'update', 'jobId', 'resume'].every(key => args[key] === undefined);
  if (name !== 'browsen_open' && name !== 'browsen_space_close' && !recipeRun) return args;
  if (args.space !== undefined && String(args.space).replace(/\s+/g, ' ').trim() !== BASE_SPACE) return args;
  return { ...args, space: space() };
}

const unavailable: ToolBackend = {
  async execute() { throw new Error('No bridge connected'); },
};

export function createMcpServer(
  mode: AuthorityMode = 'strict_read', backend: ToolBackend = unavailable, space: () => string = () => BASE_SPACE,
) {
  let state: 'new' | 'initializing' | 'ready' = 'new';
  const activeRequests = new Map<string | number, AbortController>();
  const failure = (id: string | number | null, code: number, message: string) => ({
    jsonrpc: '2.0', id, error: { code, message },
  });
  const toolError = (text: string) => ({
    content: [{ type: 'text', text }], isError: true,
  });

  async function handleMessage(message: unknown, invalidIds: Record<'id' | 'requestId', WeakSet<object>>) {
    if (isPlainObject(message) && invalidIds.id.has(message)) return failure(null, -32600, 'Invalid Request');
    const parsed = request.safeParse(message);
    if (!parsed.success) return failure(null, -32600, 'Invalid Request');
    const { id, method, params } = parsed.data;
    if (id === undefined) {
      if (method === 'notifications/initialized' && state === 'initializing') state = 'ready';
      if (method === 'notifications/cancelled') {
        const cancellation = cancelled.safeParse(params);
        if (cancellation.success && isPlainObject(message) && isPlainObject(message.params) &&
            !invalidIds.requestId.has(message.params)) activeRequests.get(cancellation.data.requestId)?.abort();
      }
      return undefined;
    }
    const success = (result: unknown) => ({ jsonrpc: '2.0', id, result });
    if (method === 'initialize') {
      const info = initialize.safeParse(params);
      if (!info.success) return failure(id, -32602, 'Invalid initialize parameters');
      if (state !== 'new') return failure(id, -32600, 'Already initialized');
      state = 'initializing';
      const version = versions.find(candidate => candidate === info.data.protocolVersion) ?? versions[0];
      return success({ protocolVersion: version, capabilities: { tools: {} }, serverInfo: { name: 'browsen', version: serverVersion } });
    }
    if (method === 'ping') return success({});
    if (state !== 'ready') return failure(id, -32002, 'Server not initialized');
    if (method === 'tools/list') return success({ tools: listTools(mode) });
    if (method !== 'tools/call') return failure(id, -32601, 'Method not found');

    const input = call.safeParse(params);
    if (!input.success) return failure(id, -32602, 'Invalid tool parameters');
    const tool = findTool(mode, input.data.name);
    if (!tool) return failure(id, -32602, 'Tool unavailable in the active authority mode');
    const args = tool.spec[1].safeParse(input.data.arguments ?? {});
    if (!args.success) {
      const missingSnapshotTarget = tool.name === 'browsen_snapshot'
        ? args.error.issues.find(issue => issue.code === 'custom' && issue.path.length === 0)
        : undefined;
      // Say which argument is wrong (path and rule only, never the value) so the agent can fix it in one go.
      const detail = args.error.issues.slice(0, 3)
        .map(issue => `${issue.path.length ? issue.path.join('.') : 'arguments'}: ${issue.message}`).join('; ').slice(0, 400);
      return success(toolError(missingSnapshotTarget?.message ?? `Invalid tool arguments (${detail}).`));
    }
    if (activeRequests.has(id)) return failure(id, -32600, 'Request ID already in use');
    if (activeRequests.size >= maxActiveRequests) return failure(id, -32000, 'Too many active requests');
    const callArgs = withSessionSpace(tool.name, args.data as Record<string, unknown>, space);
    const controller = new AbortController();
    activeRequests.set(id, controller);
    const { signal } = controller;
    try {
      const result = await backend.execute(tool.name, callArgs, mode, signal);
      if (signal.aborted) return undefined;
      const meta = pageTools.has(tool.name) ? { _meta: { untrustedPageContent: true } } : {};
      const failed = result !== null && typeof result === 'object' && 'ok' in result && result.ok === false;
      if (!failed && tool.name === 'browsen_screenshot' && result !== null && typeof result === 'object' &&
          'mimeType' in result && typeof result.mimeType === 'string' && /^image\/(?:webp|png|jpeg)$/.test(result.mimeType) &&
          'data' in result && typeof result.data === 'string' && result.data.length > 0) {
        const { data, mimeType, ...imageDetails } = result;
        const compactedDetails = compactToolResult(tool.name, imageDetails, args.data as Record<string, unknown>);
        return success({
          ...meta,
          content: [
            { type: 'image', data, mimeType },
            { type: 'text', text: JSON.stringify(compactedDetails) },
          ],
        });
      }
      const payload = !failed && isPlainObject(result) ? compactToolResult(tool.name, result, args.data as Record<string, unknown>) : result;
      return success({
        content: [{ type: 'text', text: JSON.stringify(payload ?? null) }],
        ...(failed ? { isError: true } : {}),
        ...meta,
      });
    } catch (error) {
      if (signal.aborted) return undefined;
      const code = error instanceof Error && /^[A-Z][A-Z0-9_:a-z.-]{2,80}$/.test(error.message) ? `${error.message}. ` : '';
      // Plain tool errors (unknown table, no match...) need no connectivity advice.
      if (code && !/CONNECT|TIMEOUT|BRIDGE|PANIC/.test(code)) return success(toolError(code.trim()));
      return success(toolError(`${code}Bridge action not confirmed. Run browsen doctor to check connectivity. Reconcile the tab state before retrying a write.`));
    } finally {
      activeRequests.delete(id);
    }
  }

  return {
    async handleLine(line: string | null) {
      if (line === null || Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) return failure(null, -32600, 'Message too large');
      let message: unknown;
      const invalidIds = { id: new WeakSet<object>(), requestId: new WeakSet<object>() };
      try {
        // Node supplies the original primitive token even when the value has rounded.
        message = JSON.parse(line, function (this: object, key, value: unknown, context?: { source?: string }) {
          if ((key === 'id' || key === 'requestId') && typeof value === 'number' &&
              context?.source !== undefined && !isIntegerToken(context.source)) invalidIds[key].add(this);
          return value;
        });
      } catch {
        return failure(null, -32700, 'Parse error');
      }
      if (!Array.isArray(message)) return handleMessage(message, invalidIds);
      if (message.length === 0) return failure(null, -32600, 'Invalid Request');
      const replies = (await Promise.all(message.map(item => handleMessage(item, invalidIds)))).filter(reply => reply !== undefined);
      return replies.length ? replies : undefined;
    },
    /** Stops every call still running, so nothing keeps acting for a client that has gone. */
    cancelAll() {
      for (const controller of activeRequests.values()) controller.abort();
    },
  };
}

export async function main(args: string[]): Promise<void> {
  const selected = AuthorityModeSchema.safeParse(args[1] ?? 'strict_read');
  if ((args.length !== 0 && (args.length !== 2 || args[0] !== '--mode')) ||
      !selected.success || selected.data === 'advanced_diagnostic') {
    throw new Error('Usage: browsen mcp [--mode strict_read|interactive]');
  }
  const server = createMcpServer(selected.data, {
    execute: (name, args, mode, signal) => {
      const { browser, ...rest } = args as { browser?: string };
      const selectedBrowser = browser ?? process.env.BROWSEN_BROWSER;
      return requestBridge({ type: 'cli:tool', name, arguments: rest, mode, ...(selectedBrowser ? { browser: selectedBrowser } : {}) }, signal);
    },
  }, sessionSpace());
  await serveStdio(server, process.stdin, process.stdout);
}

export async function serveStdio(server: ReturnType<typeof createMcpServer>, input: Readable, output: Writable) {
  const inFlight = new Set<Promise<void>>();
  let writes = Promise.resolve();
  let queuedWrites = 0;
  let failure: unknown;
  for await (const line of messages(input)) {
    const task = server.handleLine(line).then(reply => {
      if (reply === undefined) return;
      queuedWrites++;
      writes = writes.then(async () => {
        if (!output.write(`${JSON.stringify(reply)}\n`)) await once(output, 'drain');
      }).finally(() => { queuedWrites--; });
      return writes;
    }).catch(error => { failure ??= error; }).finally(() => { inFlight.delete(task); });
    inFlight.add(task);
    // Slow tool calls are capped separately so control messages can still pass.
    if (queuedWrites >= maxActiveRequests) await writes;
    if (failure) throw failure;
  }
  // The client closed its side: its pending calls must not go on acting in the browser.
  server.cancelAll();
  await Promise.all(inFlight);
  if (failure) throw failure;
}
