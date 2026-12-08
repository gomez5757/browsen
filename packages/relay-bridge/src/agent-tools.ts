import { randomUUID } from 'node:crypto';
import { lstatSync, rmSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { ExtractFieldsSchema } from '@browsen/core-protocol';
import { fieldCandidates, formatFields } from './data/field-values.js';
import { peekHydratedState } from './data/state-peek.js';
import type { StateAllowlist, StateBlock } from './data/state-peek.js';
import { TableStore } from './data/table-store.js';
import { FileAccessError, uploadLocal } from './io/files.js';
import { isRecipeId, recipeUpdateSchema, RecipeStore } from './recipes/store.js';
import { itemErrorPolicy, recipeItems, RecipeJobs } from './recipes/jobs.js';
import { playRecipe } from './recipes/playback.js';
import { liveRecordingSchema, recordRecipe } from './recipes/recorder.js';
import { RecipeSchedules } from './recipes/schedules.js';
import { sanitizeOutput } from './security/log-sanitizer.js';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Result = { ok: true; result: Json } | { ok: false; error: string };
type Args = Record<string, unknown>;
type Mode = 'strict_read' | 'interactive';
/** Runs one live action in the extension. */
export type CallExtension = (action: string, args: Json, timeoutMs?: number) => Promise<Result>;

export const LONG_EXEC_MS = 118_000;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Tools the daemon handles itself; the value says whether they need interactive mode. */
export const agentTools: Record<string, 'read' | 'interactive'> = {
  browsen_state_peek: 'read', browsen_query: 'read', browsen_extract_table: 'read', browsen_page_cursor: 'read',
  browsen_reconcile_preview: 'read', browsen_wait_settled: 'read', browsen_extract_fields: 'read',
  browsen_act: 'interactive', browsen_batch_act: 'interactive', browsen_fetch_in_session: 'interactive',
  browsen_handover: 'interactive', browsen_download_watch: 'interactive', browsen_upload_local: 'interactive',
  browsen_recipe_run: 'interactive',
};

export interface AgentToolContext {
  tables: TableStore;
  recipes: RecipeStore;
  schedules?: RecipeSchedules;
  jobs?: RecipeJobs;
  uploadDir: string;
  stagingDir?: string;
  recipeQueue?: Map<string, Promise<void>>;
}

export function createAgentToolContext(privateRoot?: string): AgentToolContext {
  const ctx: AgentToolContext = {
    tables: new TableStore(),
    recipes: new RecipeStore(),
    uploadDir: process.env.BROWSEN_UPLOAD_DIR || join(homedir(), 'Browsen', 'subidas'),
  };
  if (privateRoot) ctx.stagingDir = join(privateRoot, '.browsen-staging');
  void cleanUploadStaging(ctx).catch(() => undefined);
  return ctx;
}

const ok = (result: unknown): Result => ({ ok: true, result: JSON.parse(JSON.stringify(result ?? null)) as Json });
const fail = (error: unknown): Result => ({ ok: false, error: error instanceof Error ? error.message : String(error) });
const json = (value: unknown) => JSON.parse(JSON.stringify(value)) as Json;
const record = (value: unknown): Args => typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Args : {};

function pick(args: Args, keys: string[]): Args {
  return Object.fromEntries(keys.filter(key => args[key] !== undefined).map(key => [key, args[key]]));
}

const stateSource = z.enum(['next', 'nuxt', 'react_query', 'apollo', 'json_ld']);
const stateBlocks = z.array(z.object({ source: stateSource, text: z.string() }));
const sensitiveSegment = /(?:^|[^a-z0-9])(?:token|secret|passw(?:or)?d|passwd|pwd|cookie|session|auth|authorization|jwt|api_?key|private_?key|client_?secret|iban|dni|nie|nif|ssn|card|cvv|cvc|otp|totp|pin|email|phone|credential|csrf|xsrf)(?:$|[^a-z0-9])/i;
const isSensitive = (segment: string) => sensitiveSegment.test(segment.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
const scrubStateText = (text: string) => sanitizeOutput(text)
  .replace(/[\w.!#$%&'*+/=?^`{|}~-]+@[\w-]+(?:\.[\w-]+)+/g, '[REDACTED]');

/** Lists key paths (two levels, no values) so the agent knows what to ask for. */
function outline(blocks: StateBlock[], strict: boolean) {
  return blocks.map((block, index) => {
    try {
      const value: unknown = JSON.parse(block.text);
      const keys: string[] = [];
      if (value && typeof value === 'object') {
        for (const [key, child] of Object.entries(value).slice(0, 40)) {
          if (strict && isSensitive(key)) continue;
          keys.push(scrubStateText(key));
          if (child && typeof child === 'object' && !Array.isArray(child)) {
            for (const sub of Object.keys(child).slice(0, 20)) {
              if (!strict || !isSensitive(sub)) keys.push(`${scrubStateText(key)}.${scrubStateText(sub)}`);
            }
          }
        }
      }
      return { block: index, source: block.source, keys };
    } catch {
      return { block: index, source: block.source, error: 'invalid_json' };
    }
  });
}

async function statePeek(call: CallExtension, args: Args, mode?: Mode): Promise<Result> {
  const reply = await call('tab.state_blocks', json(pick(args, ['tabId'])), 60_000);
  if (!reply.ok) return reply;
  const parsed = stateBlocks.safeParse(reply.result);
  if (!parsed.success) return fail('INVALID_STATE_BLOCKS');
  const blocks = parsed.data;
  const strict = mode === 'strict_read';
  const fields = Array.isArray(args.fields) ? args.fields.filter((f): f is string => typeof f === 'string') : [];
  if (!fields.length) return ok({ available: blocks.length > 0, blocks: outline(blocks, strict) });
  const sources = z.array(stateSource).safeParse(args.sources);
  const wanted = sources.success && sources.data.length ? sources.data : stateSource.options;
  const paths = fields.map(field => field.split('.').filter(Boolean))
    .filter(path => !strict || !path.some(isSensitive));
  const allowlist: StateAllowlist = Object.fromEntries(wanted.map(source => [source, paths]));
  const result = peekHydratedState(blocks, allowlist);
  if (!result.available) return ok(result);
  return ok({ ...result, fields: result.fields.map(field => {
    const { value, path } = field;
    const text = typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
    const scrubbed = text === undefined ? undefined : scrubStateText(text);
    return { ...field, path: path.map(scrubStateText),
      value: path.some(isSensitive) ? '[REDACTED]' : scrubbed === text ? value : scrubbed };
  }) });
}

const tableSummary = z.object({
  index: z.int(), frameUrl: z.string(), caption: z.string().optional(), headers: z.array(z.string()),
});
const tableReply = z.union([
  z.object({ table: tableSummary.extend({
    rows: z.array(z.array(z.string())), totalRows: z.int().nonnegative(),
    truncated: z.boolean(), virtualized: z.boolean().optional(),
  }) }),
  z.object({ tables: z.array(tableSummary.extend({ rowCount: z.int().nonnegative() })) }),
]);

async function extractTable(ctx: AgentToolContext, call: CallExtension, args: Args): Promise<Result> {
  const reply = await call('tab.tables', json(pick(args, ['tabId', 'ref', 'index', 'maxRows'])), LONG_EXEC_MS);
  if (!reply.ok) return reply;
  const parsed = tableReply.safeParse(reply.result);
  if (!parsed.success) return fail('INVALID_TABLE_RESULT');
  if (!('table' in parsed.data)) return reply;
  const table = parsed.data.table;
  const { frameUrl, headers, rows, caption, truncated, virtualized, totalRows } = table;
  let origin = '';
  try { origin = new URL(frameUrl).origin; } catch { /* Frame without URL. */ }
  const stored = ctx.tables.put({
    tabId: Number(args.tabId), origin, frameUrl, caption, headers, rows, truncated, totalRows,
    ...(virtualized === undefined ? {} : { virtualized }),
  });
  const { virtualized: _, ...summary } = stored;
  const rawPreview = args.previewRows;
  const previewLimit = typeof rawPreview === 'number' && Number.isSafeInteger(rawPreview)
    ? Math.min(50, Math.max(0, rawPreview)) : 1;
  const extra = {
    frameUrl, ...(caption ? { caption } : {}), ...(virtualized === true ? { virtualized: true } : {}),
    ...(args.format === 'csv_safe' ? { csv: ctx.tables.toCsv(stored.snapshotId) } : {}),
  };
  if (previewLimit === 0) return ok({ ...summary, ...extra, preview: [] });
  const preview = ctx.tables.query(stored.snapshotId, {}, previewLimit);
  return ok({ ...summary, ...extra, preview: preview.rows, ...(preview.cursor ? { cursor: preview.cursor } : {}) });
}

async function uploadFiles(ctx: AgentToolContext, call: CallExtension, args: Args, signal?: AbortSignal): Promise<Result> {
  if (!Array.isArray(args.files) || !args.files.length) return fail('NO_FILES');
  const parsed = z.array(z.string().min(1).max(260)).max(20).safeParse(args.files);
  if (!parsed.success) return fail('INVALID_FILES');
  const files = parsed.data;
  const stagingDir = uploadStagingDir(ctx);
  checkStagingAncestors(dirname(stagingDir), true);
  await mkdir(stagingDir, { recursive: true, mode: 0o700 });
  const root = verifyStagingDir(stagingDir);
  // The browser reads the file later (on submit), so it gets a private copy of the bytes that were checked.
  const copyDir = await mkdtemp(join(stagingDir, UPLOAD_COPY_PREFIX));
  const copy = await lstat(copyDir);
  const paths: string[] = [];
  let keepCopy = false;
  try {
    for (const [index, file] of files.entries()) {
      if (signal?.aborted) return fail('CANCELLED');
      try {
        const { name, data } = await uploadLocal(ctx.uploadDir, file.replaceAll('\\', '/'), MAX_UPLOAD_BYTES);
        const folder = join(copyDir, String(index));
        await mkdir(folder);
        const path = join(folder, name);
        await writeFile(path, data, { flag: 'wx', mode: 0o600 });
        paths.push(path);
      } catch (error) {
        return fail(error instanceof FileAccessError ? `UPLOAD_${error.code}: ${file}` : `UPLOAD_FILE_UNAVAILABLE: ${file}`);
      }
    }
    if (signal?.aborted) return fail('CANCELLED');
    const reply = await call('tab.set_files', json({ tabId: args.tabId, ref: args.ref, paths }));
    if (signal?.aborted) return fail('CANCELLED');
    if (!reply.ok) return reply;
    keepCopy = true;
    setTimeout(() => {
      try { removeUploadCopy(stagingDir, root, copyDir, copy); } catch { /* Retry at startup. */ }
    }, UPLOAD_COPY_TTL_MS).unref();
    return ok({ ...record(reply.result), uploadDir: ctx.uploadDir, files });
  } finally {
    if (!keepCopy) removeUploadCopy(stagingDir, root, copyDir, copy);
  }
}

const UPLOAD_COPY_PREFIX = 'browsen-upload-';
const UPLOAD_COPY_TTL_MS = 6 * 3600_000;
const uploadStagingDir = (ctx: AgentToolContext) => resolve(ctx.stagingDir ?? join(ctx.uploadDir, '.browsen-staging'));
const sameDirectory = (actual: Stats, expected: Stats) =>
  actual.isDirectory() && !actual.isSymbolicLink() && actual.dev === expected.dev && actual.ino === expected.ino;

function checkStagingAncestors(path: string, allowMissing = false): void {
  const parent = dirname(path);
  if (path !== parent) checkStagingAncestors(parent, allowMissing);
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info && allowMissing) return;
  if (!info?.isDirectory() || info.isSymbolicLink()) throw new Error('UPLOAD_STAGING_UNAVAILABLE');
}

function verifyStagingDir(path: string): Stats {
  checkStagingAncestors(dirname(path));
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw new Error('UPLOAD_STAGING_UNAVAILABLE');
  }
  return info;
}

function removeUploadCopy(stagingDir: string, root: Stats, path: string, copy: Stats): void {
  if (dirname(path) !== stagingDir || !sameDirectory(verifyStagingDir(stagingDir), root)) return;
  const current = lstatSync(path, { throwIfNoEntry: false });
  if (current && sameDirectory(current, copy)) rmSync(path, { recursive: true, force: true });
}

async function cleanUploadStaging(ctx: AgentToolContext): Promise<void> {
  const stagingDir = uploadStagingDir(ctx);
  const root = verifyStagingDir(stagingDir);
  const cutoff = Date.now() - UPLOAD_COPY_TTL_MS;
  for (const entry of await readdir(stagingDir)) {
    if (!entry.startsWith(UPLOAD_COPY_PREFIX) || entry.length !== UPLOAD_COPY_PREFIX.length + 6) continue;
    const path = join(stagingDir, entry);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isDirectory() && info.mtimeMs < cutoff) removeUploadCopy(stagingDir, root, path, info);
  }
}

type JobConnection = { call: CallExtension; signal?: AbortSignal | undefined; browser?: string | undefined };
type RecipeExecution = { background?: (browser?: string) => JobConnection; waitForJob?: boolean };

function queueRecipe<T>(ctx: AgentToolContext, space: string, origin: string, play: () => Promise<T>): Promise<T> {
  const queue = ctx.recipeQueue ??= new Map();
  const key = JSON.stringify([space, origin]);
  const run = (queue.get(key) ?? Promise.resolve()).then(play);
  const tail = run.then(() => undefined, () => undefined).finally(() => {
    if (queue.get(key) === tail) queue.delete(key);
  });
  queue.set(key, tail);
  return run;
}

async function recipeRun(ctx: AgentToolContext, call: CallExtension, args: Args, signal?: AbortSignal,
  execution?: RecipeExecution): Promise<Result> {
  if (args.record !== undefined) return recipeRecord(ctx, call, args, signal);
  const background: NonNullable<RecipeExecution['background']> = execution?.background ?? (() => ({ call, signal }));
  const runner = (browser?: string) => {
    const connection = background(browser);
    const run: Parameters<RecipeJobs['start']>[3] = async (job, values, tabId, beforeDispatch) => {
      let recipe;
      let materialized;
      try {
        recipe = await ctx.recipes.load(job.recipeId);
        materialized = ctx.recipes.materialize(recipe, values);
      } catch (error) {
        return { ok: false, attempts: 0, error: error instanceof Error ? error.message : 'RECIPE_RUN_FAILED' };
      }
      return queueRecipe(ctx, job.space, materialized.origin, () => playRecipe({
        recipes: ctx.recipes, recipe, materialized, tabId, beforeDispatch, batch: true,
        call: connection.call, signal: connection.signal, space: job.space, snapshot: job.snapshot,
      }));
    };
    return { ...connection, run };
  };
  if (args.jobId !== undefined || args.resume !== undefined) {
    if (typeof args.jobId !== 'string' || (args.resume !== undefined && typeof args.resume !== 'boolean') ||
        Object.keys(args).some(key => !['jobId', 'resume', 'browser'].includes(key))) return fail('INVALID_RECIPE_JOB');
    const jobs = ctx.jobs ??= new RecipeJobs(ctx.recipes);
    if (args.resume) jobs.resume(args.jobId, runner);
    return ok(jobs.status(args.jobId));
  }
  if (typeof args.recipeId !== 'string' || !args.recipeId) {
    if (args.items !== undefined || args.onError !== undefined || args.update !== undefined) return fail('INVALID_REQUEST');
    return ok({ recipes: await ctx.recipes.list() });
  }
  if (args.update !== undefined) {
    const changes = recipeUpdateSchema.safeParse(args.update);
    if (!changes.success || Object.keys(args).some(key => !['recipeId', 'update', 'browser'].includes(key))) return fail('RECIPE_INVALID');
    await ctx.recipes.edit(args.recipeId, current => {
      const { expect, steps, description } = changes.data;
      const updated = { ...current, ...(steps && { steps }), ...(description !== undefined && { description }) };
      if (expect === null) delete updated.expect;
      else if (expect !== undefined) updated.expect = expect;
      return updated;
    });
    return ok({ recipeId: args.recipeId, updated: true });
  }
  const recipe = await ctx.recipes.load(args.recipeId);
  const raw = args.space;
  const space = (typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd() : '') || 'agente';
  const snapshot = snapshotOption(args.snapshot, false);
  if (args.items !== undefined) {
    const items = recipeItems.safeParse(args.items);
    const onError = itemErrorPolicy.safeParse(args.onError ?? 'skip');
    if (!items.success || !onError.success || args.values !== undefined) return fail('INVALID_RECIPE_ITEMS');
    if (signal?.aborted) return fail('CANCELLED');
    const jobs = ctx.jobs ??= new RecipeJobs(ctx.recipes);
    const connection = runner();
    const jobId = jobs.start(recipe, items.data, {
      space, snapshot, onError: onError.data, ...(connection.browser && { browser: connection.browser }),
    }, connection.run, connection.signal);
    return ok(execution?.waitForJob ? { jobId, ...(await jobs.wait(jobId)) } : { jobId });
  }
  if (args.onError !== undefined) return fail('INVALID_RECIPE_ITEMS');
  const materialized = ctx.recipes.materialize(recipe, record(args.values));
  const run = queueRecipe(ctx, space, materialized.origin, async () => {
    if (signal?.aborted) return fail('CANCELLED');
    const result = await playRecipe({ recipes: ctx.recipes, recipe, materialized, call, space, snapshot, signal });
    if (signal?.aborted) return fail('CANCELLED');
    if (result.error?.startsWith('SITE_BLOCKED:')) return fail(result.error);
    return ok({
      ...result.reply, recipeId: recipe.id, tabId: result.tabId, ok: result.ok,
      attempts: result.attempts, ...(result.error && { error: result.error }),
    });
  });
  if (!signal) return run;
  if (signal.aborted) return fail('CANCELLED');
  return new Promise<Result>((resolve, reject) => {
    const onAbort = () => resolve(fail('CANCELLED'));
    signal.addEventListener('abort', onAbort, { once: true });
    void run.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

async function recipeRecord(ctx: AgentToolContext, call: CallExtension, args: Args, signal?: AbortSignal): Promise<Result> {
  if ((args.record !== 'start' && args.record !== 'stop') ||
      typeof args.tabId !== 'number' || !Number.isSafeInteger(args.tabId) || args.tabId < 0 ||
      (args.recipeId !== undefined && !isRecipeId(args.recipeId)) ||
      (args.description !== undefined && (typeof args.description !== 'string' || args.description.length > 300)) ||
      ['values', 'space', 'snapshot', 'items', 'update', 'jobId', 'resume', 'onError'].some(key => args[key] !== undefined)) {
    return fail('INVALID_REQUEST');
  }
  const input = pick(args, ['record', 'tabId', 'recipeId', 'description']);
  if (args.record === 'start') input.recipeId ??= `recording-${randomUUID()}`;
  const result = await call('tab.recipe_record', json(input));
  if (!result.ok || args.record === 'start') return result;
  if (signal?.aborted) return fail('CANCELLED');
  const capture = liveRecordingSchema.safeParse(result.result);
  if (!capture.success) return fail('RECORDING_INVALID');
  if (capture.data.steps.length === 0) return fail('RECORDING_EMPTY');
  const recipeId = args.recipeId ?? capture.data.recipeId;
  if (!isRecipeId(recipeId)) return fail('RECORDING_INVALID');
  const description = args.description ?? capture.data.description;
  const draft = recordRecipe(recipeId, { ...capture.data, ...(description !== undefined && { description }) });
  if (draft.steps.length === 0) return fail('RECORDING_EMPTY');
  await ctx.recipes.save(draft, true);
  return ok({
    recipeId, steps: draft.steps, parameters: Object.keys(draft.params ?? {}), expect: draft.expect,
    secretParams: Object.entries(draft.params ?? {}).filter(([, param]) => param.secret).map(([name]) => name),
  });
}

function runArgs(args: Args, steps: unknown, extra: Args): Json {
  return json({ ...pick(args, ['tabId', 'expectedOrigin', 'maxChars']), steps, ...extra });
}

function snapshotOption(value: unknown, fallback: boolean | 'diff'): boolean | 'diff' | 'full' {
  if (value === false || value === 'none') return false;
  if (value === 'full' || value === 'diff') return value;
  if (value === true) return true;
  return fallback;
}

/** Runs a daemon-side tool. Errors come back as codes, never as thrown exceptions. */
export async function runAgentTool(
  ctx: AgentToolContext, name: string, rawArgs: unknown, call: CallExtension, signal?: AbortSignal, mode?: Mode,
  execution?: RecipeExecution,
): Promise<Result> {
  const args = record(rawArgs);
  try {
    switch (name) {
      case 'browsen_state_peek': return await statePeek(call, args, mode);
      case 'browsen_extract_table': return await extractTable(ctx, call, args);
      case 'browsen_extract_fields': {
        const request = ExtractFieldsSchema.safeParse(args);
        if (!request.success) return fail('INVALID_FIELDS');
        const { tabId, fields } = request.data;
        const selectors = Object.values(fields).map(({ label, ref }) => label === undefined ? { ref } : { label });
        const reply = await call('tab.fields', json({ tabId, selectors }), LONG_EXEC_MS);
        if (!reply.ok) return reply;
        const candidates = fieldCandidates.safeParse(reply.result);
        if (!candidates.success || candidates.data.length !== selectors.length) return fail('INVALID_FIELD_RESULT');
        return ok(formatFields(fields, candidates.data));
      }
      case 'browsen_query':
        return ok(ctx.tables.query(String(args.snapshotId), pick(args, ['field', 'equals', 'contains', 'gt', 'lt']),
          typeof args.limit === 'number' ? args.limit : undefined));
      case 'browsen_page_cursor':
        return ok(ctx.tables.page(String(args.cursor), typeof args.limit === 'number' ? args.limit : undefined));
      case 'browsen_reconcile_preview':
        return ok(ctx.tables.reconcile(String(args.left), String(args.right), args.keyFields as string[], args.compareFields as string[]));
      case 'browsen_wait_settled': {
        const conditions = pick(args, ['text', 'gone', 'idle', 'load', 'ms', 'find', 'urlContains']);
        const step = { do: 'wait', ...conditions, ...pick(args, ['idleMs', 'timeoutMs']) };
        if (Object.keys(conditions).length === 0) Object.assign(step, { idle: true });
        return await call('tab.wait', runArgs(args, [step], { snapshot: snapshotOption(args.snapshot, false) }), LONG_EXEC_MS);
      }
      case 'browsen_act':
        return await call('tab.run', runArgs(args, [args.step], { snapshot: snapshotOption(args.snapshot, false) }), LONG_EXEC_MS);
      case 'browsen_batch_act':
        return await call('tab.run', runArgs(args, args.steps, {
          snapshot: snapshotOption(args.snapshot, false), ...pick(args, ['continueOnError']),
        }), LONG_EXEC_MS);
      case 'browsen_fetch_in_session': return await call('tab.fetch', json(pick(args, ['tabId', 'url', 'maxChars'])), LONG_EXEC_MS);
      case 'browsen_handover': return await call('user.handover', json(pick(args, ['tabId', 'reason', 'message', 'ref', 'handoverId', 'timeoutMs', 'end'])), LONG_EXEC_MS);
      case 'browsen_download_watch':
        return await call('download.watch', json(pick(args, ['downloadId', 'urlContains', 'timeoutMs'])), LONG_EXEC_MS);
      case 'browsen_upload_local': return await uploadFiles(ctx, call, args, signal);
      case 'browsen_recipe_run':
        if (args.action !== undefined) {
          return ok(await (ctx.schedules ??= new RecipeSchedules(ctx.recipes)).manage(rawArgs, signal, async recipeId => {
            const reply = await call('permissions.schedule', { recipeId }, LONG_EXEC_MS);
            return reply.ok && record(reply.result).approved === true;
          }));
        }
        if (['scheduleId', 'every', 'at', 'weekday', 'date', 'missed'].some(key => Object.hasOwn(args, key))) {
          return fail('INVALID_SCHEDULE');
        }
        return await recipeRun(ctx, call, args, signal, execution);
      default: return { ok: false, error: 'UNKNOWN_TOOL' };
    }
  } catch (error) {
    return fail(error);
  }
}
