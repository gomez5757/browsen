import { randomUUID } from 'node:crypto';
import { lstatSync, rmSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { EmulateSchema, ExtractFieldsSchema, RunInputSchema, WaterfallSchema, WaterfallViewSchema, type Flow } from '@browsen/core-protocol';
import { fieldCandidates, formatFields } from './data/field-values.js';
import { peekHydratedState } from './data/state-peek.js';
import type { StateAllowlist, StateBlock } from './data/state-peek.js';
import { TableStore } from './data/table-store.js';
import { createSessionStore } from './session-store.js';
import { createSecretCodec } from './security/codec.js';
import { NetworkStore } from './data/network-store.js';
import { aggregateMemory } from './diagnostics/memory.js';
import { aggregateCoverage } from './diagnostics/coverage.js';
import { buildAudit } from './diagnostics/audit.js';
import { FileAccessError, stageUploadLocal } from './io/files.js';
import { downloadsDirectory } from './io/pdf.js';
import { inlineRecipe, isRecipeId, persistedRecipeSchema, recipeUpdateSchema, RecipeStore, usedParams, type Recipe } from './recipes/store.js';
import { itemErrorPolicy, recipeItems, RecipeJobs, usualElementMs } from './recipes/jobs.js';
import { playRecipe, type Playback } from './recipes/playback.js';
import { batchWait, delicateSteps, permissionLevel, recipeBatchFailure, RecipePlans } from './recipes/plans.js';
import { liveRecordingSchema, maxRecordedSteps, recordRecipe } from './recipes/recorder.js';
import { RecipeSchedules } from './recipes/schedules.js';
import { spokenStep } from './activity-log.js';
import { isSensitive, scrubText as scrubStateText } from './data/scrub.js';
import { CollectJobs, type CollectChunk } from './data/collect-jobs.js';
import { JobRunner, type Reservation } from './jobs/runner.js';
import { containsEval, flowAdapter } from './jobs/flow.js';
import { type BatchReads, unsupportedBatch } from './jobs/batch.js';
import { ReceiptJournal, type ActionKey } from './jobs/receipts.js';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Result = { ok: true; result: Json } | { ok: false; error: string; asked?: number };
type Args = Record<string, unknown>;
type Mode = 'strict_read' | 'interactive';
/** Runs one live action in the extension. */
export type CallExtension = (action: string, args: Json, timeoutMs?: number,
  stream?: { onChunk: (chunk: CollectChunk) => void; signal: AbortSignal }) => Promise<Result>;

export const LONG_EXEC_MS = 118_000;
const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024;
function maxUploadBytes(): number {
  const raw = process.env.BROWSEN_UPLOAD_MAX_BYTES;
  if (!raw) return DEFAULT_MAX_UPLOAD_BYTES;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_UPLOAD_BYTES;
}

/** Tools the daemon handles itself; the value says whether they need interactive mode. */
export const agentTools: Record<string, 'read' | 'interactive'> = {
  browsen_run: 'interactive',
  browsen_timings: 'read', browsen_diagnostics: 'read',
  browsen_state_peek: 'read', browsen_query: 'read', browsen_extract_table: 'read', browsen_page_cursor: 'read',
  browsen_reconcile_preview: 'read', browsen_wait_settled: 'read', browsen_extract_fields: 'read',
  browsen_act: 'interactive', browsen_batch_act: 'interactive', browsen_fetch_in_session: 'interactive',
  browsen_handover: 'interactive', browsen_download_watch: 'interactive', browsen_upload_local: 'interactive',
  browsen_recipe_run: 'interactive', browsen_collect: 'interactive', browsen_network: 'read',
  browsen_webmcp: 'interactive', browsen_storage: 'interactive',
};

export interface AgentToolContext {
  ownerId?: string;
  batches?: BatchReads;
  runner?: JobRunner;
  receipts?: ReceiptJournal;
  tables: TableStore;
  network?: NetworkStore;
  collections?: CollectJobs;
  recipes: RecipeStore;
  schedules?: RecipeSchedules;
  jobs?: RecipeJobs;
  plans?: RecipePlans;
  uploadDir: string;
  stagingDir?: string;
  sessions?: ReturnType<typeof createSessionStore>;
  recipeQueue?: Map<string, Promise<void>>;
  ownedJobs?: Set<string>;
  /** Batches some connected or past client of this daemon started: only that client may touch them. */
  claimedJobs?: Set<string>;
}

export function createAgentToolContext(privateRoot?: string, ownerId?: string, codec = createSecretCodec()): AgentToolContext {
  const ctx: AgentToolContext = {
    tables: new TableStore(),
    network: new NetworkStore(),
    recipes: new RecipeStore(undefined, codec),
    uploadDir: process.env.BROWSEN_UPLOAD_DIR || join(homedir(), 'Browsen', 'subidas'),
  };
  if (privateRoot) {
    ctx.receipts = new ReceiptJournal(join(privateRoot, 'action-receipts'));
    void ctx.receipts.prune().catch(() => undefined);
    ctx.stagingDir = join(privateRoot, '.browsen-staging');
    ctx.sessions = createSessionStore({ dir: join(privateRoot, 'sessions'), ...(ownerId && { ownerId }), codec });
  }
  if (ownerId) { ctx.ownerId = ownerId; ctx.ownedJobs = new Set(); }
  else void cleanUploadStaging(ctx).catch(() => undefined);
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

/** Lists key paths (four levels, at most 120, no values) so the agent knows what to ask for. Next.js keeps its data at props.pageProps.*. */
function outline(blocks: StateBlock[], strict: boolean) {
  return blocks.map((block, index) => {
    try {
      const value: unknown = JSON.parse(block.text);
      const keys: string[] = [];
      const visit = (node: unknown, prefix: string, depth: number) => {
        if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 4) return;
        for (const [key, child] of Object.entries(node).slice(0, depth === 1 ? 40 : 20)) {
          if (keys.length >= 120) return;
          if (strict && isSensitive(key)) continue;
          const path = prefix + scrubStateText(key);
          keys.push(path);
          visit(child, `${path}.`, depth + 1);
        }
      };
      visit(value, '', 1);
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
  // Agents often start a path with the source name ("next.props..."): it names the block, not a key in it.
  const paths = fields.map(field => field.split('.').filter(Boolean))
    .map(path => path.length > 1 && (stateSource.options as readonly string[]).includes(path[0]!) ? path.slice(1) : path)
    .filter(path => !strict || !path.some(isSensitive));
  const allowlist: StateAllowlist = Object.fromEntries(wanted.map(source => [source, paths]));
  const result = peekHydratedState(blocks, allowlist);
  if (!result.available) {
    if (result.reason !== 'no_allowlisted_fields') return ok(result);
    // A path that ends on an object lists its keys, so the agent can go deeper than the two-level outline.
    const children = blocks.flatMap((block, index) => {
      if (!wanted.includes(block.source)) return [];
      let payload: unknown;
      try { payload = JSON.parse(block.text); } catch { return []; }
      return paths.flatMap(path => {
        const value = path.reduce<unknown>((node, key) => node && typeof node === 'object' ? Object.getOwnPropertyDescriptor(node, key)?.value : undefined, payload);
        if (!value || typeof value !== 'object') return [];
        const keys = Object.keys(value).filter(key => !strict || !isSensitive(key)).slice(0, 40).map(scrubStateText);
        return [{ block: index, source: block.source, path: path.map(scrubStateText).join('.'), keys }];
      });
    }).slice(0, 10);
    return ok({ ...result, ...(children.length && { children }),
      hint: 'fields are dot-paths to leaf values inside a block, as listed in keys (for example props.pageProps.plan); a path to an object lists its keys.' });
  }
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
  const read = (index: Args) => call('tab.tables', json({ ...pick(args, ['tabId', 'ref', 'index', 'maxRows']), ...index }), LONG_EXEC_MS);
  let reply = await read({});
  // The only table of the page needs no choice.
  const listed = args.ref === undefined && args.index === undefined && reply.ok ? record(reply.result) : {};
  if (Array.isArray(listed.tables) && listed.tables.length === 1 && listed.truncated !== true) reply = await read({ index: record(listed.tables[0]).index });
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
        const folder = join(copyDir, String(index));
        await mkdir(folder, { mode: 0o700 });
        const { path } = await stageUploadLocal(ctx.uploadDir, file.replaceAll('\\', '/'), folder, maxUploadBytes(), signal);
        paths.push(path);
      } catch (error) {
        if (signal?.aborted) return fail('CANCELLED');
        return fail(error instanceof FileAccessError ? `UPLOAD_${error.code}: ${file}` : `UPLOAD_FILE_UNAVAILABLE: ${file}`);
      }
    }
    if (signal?.aborted) return fail('CANCELLED');
    const reply = await call('tab.set_files', json({ tabId: args.tabId, ...pick(args, ['ref', 'find', 'at']), paths, ...(args.drop === true && { drop: true }) }));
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

type JobConnection = { asking?: () => boolean; call: CallExtension; signal?: AbortSignal | undefined; browser?: string | undefined;
  item?: (row: number, play: (call: CallExtension) => Promise<Playback>) => Promise<Playback> };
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

/** What the first row to run writes, so the person approves the data and not only the number of rows. */
const rowSample = (values: Args, seen: Args = {}) => {
  const named = Object.entries(values).filter(([name]) => !isSensitive(name) && name !== '_row' && name !== 'key');
  // Found by the tester on 2026-12-25: "_row = 1" says nothing. What the row shows on the page does.
  const shown = (named.length ? named : Object.entries(seen).filter(([name, value]) => name !== '_row' && value !== null && value !== '')).slice(0, 4)
    .map(([name, value]) => `${name} = ${String(value).replace(/\s+/g, ' ').slice(0, 40)}`);
  return shown.length ? ` · Datos: ${shown.join(', ')}` : '';
};

/** Where an approval acts: one address, or from the first one left to the last. */
const addressSample = (first: string, last: string) => {
  const path = (url: string) => { const { pathname, search } = new URL(url); return (pathname + search).slice(0, 60); };
  return first === last ? ` · En ${path(first)}` : ` · De ${path(first)} a ${path(last)}`;
};

async function recipeRun(ctx: AgentToolContext, call: CallExtension, args: Args, signal?: AbortSignal,
  execution?: RecipeExecution): Promise<Result> {
  const isPlan = ['recipe', 'from', 'dryRun', 'planId', 'probe', 'paceMs', 'idempotent', 'report', 'wait'].some(key => args[key] !== undefined);
  try {
    return await runRecipe(ctx, call, args, signal, execution);
  } catch (error) {
    if (error instanceof Error && error.message === 'EVAL_REQUIRES_NO_ASK') return fail(error);
    if (isPlan) return ok(recipeBatchFailure(error));
    throw error;
  }
}

async function runRecipe(ctx: AgentToolContext, call: CallExtension, args: Args, signal?: AbortSignal,
  execution?: RecipeExecution): Promise<Result> {
  if (args.record !== undefined) return recipeRecord(ctx, call, args, signal);
  const seconds = args.wait === undefined ? undefined : batchWait.parse(args.wait);
  const background: NonNullable<RecipeExecution['background']> = execution?.background ?? (() => ({ call, signal }));
  const runner = (browser?: string, seen?: Args) => {
    const connection = background(browser);
    let level: Awaited<ReturnType<typeof permissionLevel>> | undefined;
    let token: string | undefined;
    let approvedRow: number | undefined;
    // One read per batch: every row replays the recipe the batch started with.
    let loaded: Promise<Recipe> | undefined;
    let privateRows = false;
    const run: Parameters<RecipeJobs['start']>[3] = async (job, values, tabId, beforeDispatch) => {
      let recipe;
      let materialized;
      try {
        recipe = job.recipe ?? await (loaded ??= ctx.recipes.load(job.recipeId));
        await checkRecipeEval(recipe.steps, connection.call);
        materialized = ctx.recipes.materialize(recipe, values, !!job.batch);
        privateRows ||= materialized.privateUrl === true;
      } catch (error) {
        return { ok: false, attempts: 0, error: error instanceof Error ? error.message : 'RECIPE_RUN_FAILED' };
      }
      const batch = job.batch;
      const row = batch?.rows[job.done] ?? job.done + 1;
      const play = async (live: CallExtension): Promise<Playback> => {
        const dispatch = (daemon?: Args) => playRecipe({
          recipes: ctx.recipes, recipe, materialized, tabId, beforeDispatch, batch: true,
          ...(!batch && { item: `${job.done + 1}/${job.total}` }),
          call: live, signal: connection.signal, space: job.space, snapshot: job.snapshot,
          ...(daemon && { daemon, saveRepairs: false }),
        });
        if (!batch) return dispatch();
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            level ??= await permissionLevel(live);
            if (level === 'read_only') return { ok: false, error: 'ACTION_NOT_ALLOWED', stop: true, attempts: 0 };
            const item = level === 'ask_all' ? row : undefined;
            if (level !== 'no_ask' && (!token || item !== approvedRow)) {
              // The user answers in the browser: until then the job says so instead of looking stuck.
              job.reason = 'WAITING_FOR_USER_APPROVAL';
              // Rows with a secret are kept sealed, and their addresses are not shown either.
              const last = item === undefined ? job.items?.at(-1) : values;
              const address = job.items && last ? addressSample(materialized.url, ctx.recipes.materialize(recipe, last, true).url) : '';
              const approval = await live('permissions.batch', json({ origin: batch.origin, planId: batch.planId,
                // The notification shows four lines: the data goes before the steps.
                summary: `${job.done ? `Quedan ${job.total - job.done} de ` : ''}${batch.summary.replace(' · ', () => `${rowSample(values, job.done ? undefined : seen)}${address} · `)}`, ...(item !== undefined && { row: item }) }), LONG_EXEC_MS)
                .finally(() => { if (job.reason === 'WAITING_FOR_USER_APPROVAL') delete job.reason; });
              if (!approval.ok) return { ok: false, error: approval.error, stop: true, attempts: 0 };
              if (connection.signal?.aborted) return { ok: false, error: 'CANCELLED', stop: true, attempts: 0 };
              const received = record(approval.result).token;
              if (typeof received !== 'string') { level = undefined; continue; }
              token = received;
              approvedRow = item;
            }
            const result = await dispatch({ planId: batch.planId, row, batchToken: token,
              evidence: job.done < 5 || (job.done + 1) % 100 === 0 });
            if (result.error !== 'BATCH_APPROVAL_REQUIRED') return result;
            if (result.uncertain) return { ...result, stop: true };
            level = token = approvedRow = undefined;
          }
          return { ok: false, error: 'BATCH_APPROVAL_REQUIRED', stop: true, attempts: 0 };
        } catch (error) {
          return { ok: false, error: recipeBatchFailure(error).error, stop: true, attempts: 0 };
        }
      };
      return queueRecipe(ctx, job.space, materialized.origin, () => connection.item
        ? connection.item(row, play) : play(connection.call));
    };
    if (connection.asking) run.asking = connection.asking;
    run.closeTabs = async tabIds => {
      if (!privateRows) return;
      for (const tabId of tabIds) await connection.call('tab.close', json({ tabId }));
    };
    return { ...connection, run, async checkPermission() { return level = await permissionLevel(connection.call); } };
  };
  const jobs = () => ctx.jobs ??= new RecipeJobs(ctx.recipes);
  const plans = () => ctx.plans ??= new RecipePlans();
  if (args.from !== undefined && args.dryRun !== true && args.planId === undefined) throw new Error('DRY_RUN_REQUIRED');
  if (args.dryRun !== undefined) {
    const plan = await plans().prepare(args, ctx.recipes, ctx.tables);
    const level = await permissionLevel(call);
    if (level !== 'no_ask' && plan.recipe.steps.some(step => step.do === 'eval')) return fail('EVAL_REQUIRES_NO_ASK');
    const count = plan.args.probe ?? 0;
    if (count && level === 'read_only') throw new Error('ACTION_NOT_ALLOWED');
    let probe: Args | undefined;
    const space = typeof args.space === 'string' ? args.space : 'agente';
    const delicate = new Set(delicateSteps(plan.recipe));
    if (count) {
      for (const [index, values] of plan.items.slice(0, count).entries()) {
        const materialized = ctx.recipes.materialize(plan.recipe, values, true);
        const result = await queueRecipe(ctx, space, plan.origin, () => playRecipe({
          recipes: ctx.recipes, recipe: plan.recipe, materialized, call, space, snapshot: false, signal,
          batch: true, saveRepairs: false, daemon: { planId: plan.planId, probe: true },
        }));
        // A probe tab that showed a private row is closed at once, like a finished batch's.
        if (materialized.privateUrl && result.tabId !== undefined) await call('tab.close', json({ tabId: result.tabId })).catch(() => undefined);
        const stoppedBefore = result.reply?.stoppedBefore;
        if (typeof stoppedBefore === 'number') delicate.add(stoppedBefore);
        probe = { ok: result.ok, ...(typeof stoppedBefore === 'number' && { stoppedBefore }),
          ...(!result.ok && { ...recipeBatchFailure(result.error), row: plan.rows[index] }) };
        if (!result.ok) break;
      }
    }
    if (signal?.aborted) throw new Error('CANCELLED');
    plans().save(plan);
    const items = plan.items.length;
    const indices = [...delicate].sort((a, b) => a - b);
    return ok({ planId: plan.planId, items, ...(plan.unparsed && { unparsed: plan.unparsed }), origin: plan.origin,
      steps: plan.steps.map((step, index) => indices.includes(index - 1) ? `${step} ⚠` : step),
      delicateSteps: indices, sample: plan.sample,
      approvals: { level, prompts: level === 'ask_all' ? items : level === 'ask_sensitive' ? 1 : 0 },
      etaMin: Math.ceil(items * (plan.paceMs + usualElementMs) / 60_000), ...(probe && { probe }) });
  }
  if (args.planId !== undefined) {
    const extra = Object.keys(args).filter(key => !['planId', 'wait', 'browser'].includes(key));
    // The plan already fixed everything else at dryRun time.
    if (extra.length) throw new Error(`PLAN_EXTRA_ARGS:${extra.join(',')}`);
    const prepared = plans().get(args.planId);
    const connection = runner(prepared.args.browser ?? (typeof args.browser === 'string' ? args.browser : undefined),
      Object.fromEntries(prepared.sample.columns.map((column, index) => [column, prepared.sample.rows[0]?.[index]])));
    const level = await connection.checkPermission();
    if (level !== 'no_ask' && prepared.recipe.steps.some(step => step.do === 'eval')) return fail('EVAL_REQUIRES_NO_ASK');
    if (level === 'read_only') throw new Error('ACTION_NOT_ALLOWED');
    if (signal?.aborted || connection.signal?.aborted) throw new Error('CANCELLED');
    const plan = plans().get(prepared.planId);
    const jobId = jobs().start(plan.recipe, plan.items, {
      recipe: persistedRecipeSchema.parse(plan.recipe), space: plan.args.space || 'agente', snapshot: snapshotOption(plan.args.snapshot, false),
      onError: plan.args.onError ?? 'skip', ...(connection.browser && { browser: connection.browser }),
      batch: { planId: plan.planId, origin: plan.origin, rows: plan.rows, summary: `${plan.items.length} ${plan.items.length === 1 ? 'fila' : 'filas'} · ${plan.steps.map(spokenStep).join(' · ')}`,
        paceMs: plan.paceMs, idempotent: plan.args.idempotent ?? false },
    }, connection.run, connection.signal);
    plans().consume(plan.planId);
    ctx.ownedJobs?.add(jobId); ctx.claimedJobs?.add(jobId);
    return ok({ jobId, ...(await jobs().waitForStatus(jobId, seconds ?? 100, signal)) });
  }
  if (args.jobId !== undefined || args.resume !== undefined) {
    if (typeof args.jobId !== 'string' || (args.resume !== undefined && typeof args.resume !== 'boolean') ||
        Object.keys(args).some(key => !['jobId', 'resume', 'report', 'wait', 'browser'].includes(key))) return fail('INVALID_RECIPE_JOB');
    if (args.report) {
      if (args.resume) throw new Error('INVALID_RECIPE_JOB');
      const snapshotId = `r_${args.jobId}`;
      let columns: string[], items: number;
      try {
        const { origin, rows } = jobs().report(args.jobId);
        columns = ctx.tables.putRecipeReport(snapshotId, origin, rows);
        items = rows.length;
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'RECIPE_JOB_NOT_FOUND') throw error;
        const cached = ctx.tables.describe(snapshotId);
        ({ columns, rowCount: items } = cached);
      }
      return ok({ columns, items, ...ctx.tables.query(snapshotId, {}, 50) });
    }
    const { planned, browser } = jobs().details(args.jobId);
    if (args.resume) {
      if (planned && await permissionLevel(background(browser).call) === 'read_only')
        return ok(recipeBatchFailure('ACTION_NOT_ALLOWED'));
      jobs().resume(args.jobId, name => runner(name));
      ctx.ownedJobs?.add(args.jobId); ctx.claimedJobs?.add(args.jobId);
    }
    const status = await jobs().waitForStatus(args.jobId, seconds ?? (planned ? 100 : 0), signal);
    return ok(!planned && seconds === undefined ? status : { jobId: args.jobId, ...status });
  }
  if (args.recipe === undefined && (typeof args.recipeId !== 'string' || !args.recipeId)) {
    if (args.items !== undefined || args.onError !== undefined || args.update !== undefined) return fail('INVALID_REQUEST');
    return ok({ recipes: await ctx.recipes.list() });
  }
  if (args.update !== undefined && typeof args.recipeId === 'string' && args.recipe === undefined) {
    const changes = recipeUpdateSchema.safeParse(args.update);
    if (!changes.success || Object.keys(args).some(key => !['recipeId', 'update', 'browser'].includes(key))) return fail('RECIPE_INVALID');
    await ctx.recipes.edit(args.recipeId, current => {
      const { expect, steps, description } = changes.data;
      const updated = { ...current, ...(steps && { steps }), ...(description !== undefined && { description }) };
      if (expect === null) delete updated.expect;
      else if (expect !== undefined) updated.expect = expect;
      return steps ? { ...updated, params: usedParams(updated) } : updated;
    });
    return ok({ recipeId: args.recipeId, updated: true });
  }
  // A batch of items replays a saved recipe; an inline recipe runs once per call.
  if (args.recipe !== undefined && args.items !== undefined) throw new Error('RECIPE_ITEMS_NEED_RECIPE_ID');
  if (args.recipe !== undefined && (args.recipeId !== undefined || args.update !== undefined))
    throw new Error('RECIPE_INVALID');
  if (args.probe !== undefined || args.report !== undefined || args.paceMs !== undefined || args.idempotent !== undefined)
    throw new Error('RECIPE_INVALID');
  const recipe = args.recipe === undefined ? await ctx.recipes.load(String(args.recipeId))
    : inlineRecipe(args.recipe, `inline-${randomUUID()}`);
  await checkRecipeEval(recipe.steps, call);
  if (signal?.aborted) return fail('CANCELLED');
  const raw = args.space;
  const space = (typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd() : '') || 'agente';
  const snapshot = snapshotOption(args.snapshot, false);
  const known = usedParams(recipe), rows = Array.isArray(args.items) ? args.items : [args.values];
  const extra = [...new Set(rows.flatMap(row => Object.keys(record(row))))].filter(name => !Object.hasOwn(known, name) && !Object.hasOwn(recipe.params ?? {}, name));
  // Found by the tester on 2026-12-24: a recipe without "importe" took one and answered that all went well.
  if (extra.length) return fail(`RECIPE_PARAM_UNKNOWN: ${extra.slice(0, 10).join(', ')}. This recipe takes: ${Object.keys(known).join(', ') || 'none'}`);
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
    ctx.ownedJobs?.add(jobId); ctx.claimedJobs?.add(jobId);
    return ok(execution?.waitForJob ? { jobId, ...(await jobs.wait(jobId)) } :
      seconds === undefined ? { jobId } : { jobId, ...(await jobs.waitForStatus(jobId, seconds, signal)) });
  }
  if (args.onError !== undefined) return fail('INVALID_RECIPE_ITEMS');
  const materialized = ctx.recipes.materialize(recipe, record(args.values), args.recipe !== undefined);
  const run = queueRecipe(ctx, space, materialized.origin, async () => {
    if (signal?.aborted) return fail('CANCELLED');
    const result = await playRecipe({ recipes: ctx.recipes, recipe, materialized, call, space, snapshot, signal,
      saveRepairs: args.recipe === undefined });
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
  // Said before the person does the task, not after.
  if (args.record === 'start' && isRecipeId(args.recipeId) && await ctx.recipes.has(args.recipeId)) return fail('RECIPE_EXISTS');
  if (args.record === 'start') input.recipeId ??= `recording-${randomUUID()}`;
  const result = await call('tab.recipe_record', json(input));
  if (result.ok && args.record === 'start') {
    // The tab is in the background and folded: without a notice the person has to look for it.
    void call('notify.recipe', json({ tabId: args.tabId, recipeId: args.description ?? args.recipeId ?? '' })).catch(() => undefined);
    return ok({ ...record(result.result), next: 'Ask the user to do the task once in this tab: their clicks and typing are recorded, not yours. Then call again with record:"stop".' });
  }
  if (!result.ok) return result;
  if (signal?.aborted) return fail('CANCELLED');
  const capture = liveRecordingSchema.safeParse(result.result);
  if (!capture.success) return fail('RECORDING_INVALID');
  if (capture.data.steps.length === 0) return fail('RECIPE_EMPTY');
  const recipeId = args.recipeId ?? capture.data.recipeId;
  if (!isRecipeId(recipeId)) return fail('RECORDING_INVALID');
  const description = args.description ?? capture.data.description;
  const draft = recordRecipe(recipeId, { ...capture.data, ...(description !== undefined && { description }) });
  if (draft.steps.length === 0) return fail('RECIPE_EMPTY');
  await ctx.recipes.save(draft, true);
  return ok({
    ...(draft.steps.length === maxRecordedSteps && { next: `The recording ends at ${maxRecordedSteps} steps: check that none is missing.` }),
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

/** Cookies and storage of one site. A saved session never reaches the agent: it gets the id, the origin and the dates. */
async function siteStorage(ctx: AgentToolContext, call: CallExtension, args: Args): Promise<Result> {
  const sessions = ctx.sessions;
  if (args.action === 'read') return await call('tab.storage', json(pick(args, ['tabId'])), LONG_EXEC_MS);
  if (!sessions) return fail('SESSION_STORE_UNAVAILABLE');
  switch (args.action) {
    case 'list': return ok({ sessions: await sessions.list() });
    case 'delete': return ok({ deleted: await sessions.delete(String(args.id)) });
    case 'save': {
      const reply = await call('tab.session_export', json(pick(args, ['tabId'])), LONG_EXEC_MS);
      if (!reply.ok) return reply;
      const origin = record(reply.result).origin;
      if (typeof origin !== 'string') return fail('SESSION_INVALID_ORIGIN');
      return ok(await sessions.save(origin, reply.result));
    }
    case 'restore': {
      const { metadata, payload } = await sessions.load(String(args.id));
      const reply = await call('tab.session_import', json({ tabId: args.tabId, session: payload }), LONG_EXEC_MS);
      return reply.ok ? ok({ ...record(reply.result), origin: metadata.origin }) : reply;
    }
    default: return fail('INVALID_REQUEST');
  }
}

async function checkRecipeEval(steps: { do: string }[], call: CallExtension) {
  if (steps.some(step => step.do === 'eval') && await permissionLevel(call) !== 'no_ask')
    throw new Error('EVAL_REQUIRES_NO_ASK');
}

/** Supplied by a trusted caller, never copied from tool arguments. */
export interface ActionScope extends ActionKey {
  panicLatched?: boolean;
  modeEpoch?: number;
  ownerId: string;
  revision: number;
  mode: Mode;
  approve?: () => Promise<boolean>;
}

async function runAction(ctx: AgentToolContext, call: CallExtension, payload: Json,
  signal: AbortSignal | undefined, mode: Mode | undefined, scope?: ActionScope, flow?: Flow): Promise<Result> {
  if (mode === 'strict_read') return fail('ACTION_NOT_ALLOWED');
  const runner = ctx.runner ??= new JobRunner();
  const ownerId = scope?.ownerId ?? randomUUID(), revision = scope?.revision;
  const context = { ownerId, signal, deadline: Date.now() + LONG_EXEC_MS };
  const journal = ctx.receipts;
  if (scope && !journal) return fail('RECEIPTS_UNAVAILABLE');
  const epoch = scope?.modeEpoch;
  const checkScope = () => {
    if (scope?.panicLatched) throw new Error('PANIC_ACTIVE');
    if (scope && (scope.ownerId !== ownerId || scope.revision !== revision ||
      scope.modeEpoch !== epoch || scope.mode !== 'interactive')) throw new Error('CANCELLED');
  };
  const execute = async (reservation: Reservation, payload: Json, index?: number) => {
    const check = () => { reservation.check(); checkScope(); };
    const dispatch = () => {
      check();
      return call('tab.run', payload, reservation.deadline - Date.now());
    };
    if (!journal) return dispatch();
    const key = scope ?? { sessionId: ownerId, jobId: reservation.jobId, actionId: 'tab.run' };
    const id = index === undefined ? key : { ...key, actionId: `${key.actionId}:flow:${index}` };
    const reply = await journal.execute(id, { ownerId, revision, payload }, {
      signal: reservation.signal, check, dispatch,
      approve: scope?.approve ?? (async () => true),
      outcome: result => {
        if (!result.ok) return /TIMEOUT|DISCONNECT|CANCELLED|PANIC|DEADLINE/.test(result.error) ? 'unknown' : 'failed';
        const body = record(result.result);
        if (Array.isArray(body.results) && body.results.some(item =>
          /DISCONNECTED|DEADLINE|CANCELLED|EFFECT_UNKNOWN/.test(String(record(item).error)))) return 'unknown';
        return body.ok === false ? 'failed' : 'ack';
      },
    });
    if (flow && !reply.result && reply.receipt.state !== 'cancelled') return fail(reply.receipt.error ?? 'CONFLICT');
    return reply.result ?? (reply.receipt.error ? fail(reply.receipt.error)
      : reply.receipt.state === 'cancelled' ? fail('CANCELLED') : ok({ receipt: reply.receipt }));
  };
  let status = runner.submit(context, flow
    ? flowAdapter(flow, (reservation, step, index) =>
      execute(reservation, json({ ...record(payload), steps: [step] }), index), checkScope, record(payload).continueOnError === true)
    : { next: (_, receipt) => receipt !== undefined ? { type: 'done', result: receipt }
      : { type: 'command', execute: reservation => execute(reservation, payload) } }, {});
  while (status.status === 'queued' || status.status === 'running' || status.status === 'waiting') {
    status = await runner.wait(context, status.jobId, { afterVersion: status.version });
  }
  return status.status === 'done' ? status.result as Result : fail(status.error);
}

// Project raw CDP samples before returning a result or recording a run receipt.
function diagnosticResult(reply: Result, owner: string | undefined, args: Args): Result {
  if (!reply.ok) return reply;
  const data = record(reply.result);
  const performance = record(data.performance);
  const nativeHeap = Object.hasOwn(performance, 'heap');
  const nativeCoverage = Object.hasOwn(performance, 'cssCoverage');
  for (const section of [data, performance, record(data.profile), record(data.diagnostics)]) {
    if (section.ownerId !== undefined && section.ownerId !== owner) return fail('ACTION_NOT_ALLOWED');
    delete section.ownerId;
    if ('memory' in section || 'heap' in section) {
      const input = section.heap ?? section.memory;
      const memory = record(input);
      if (memory.ownerId !== undefined && memory.ownerId !== owner) return fail('ACTION_NOT_ALLOWED');
      section.memory = aggregateMemory(memory.samples ?? input);
      delete section.heap;
    }
    if ('coverage' in section || 'cssCoverage' in section) {
      const input = section.cssCoverage ?? section.coverage;
      const coverage = record(input);
      if (coverage.ownerId !== undefined && coverage.ownerId !== owner) return fail('ACTION_NOT_ALLOWED');
      section.coverage = aggregateCoverage(coverage.ruleUsage ?? input, coverage.totalBytes);
      delete section.cssCoverage;
    }
  }
  if (args.memory === true) {
    data.memory = performance.memory ?? data.memory;
    if (!data.memory) return fail('UNSUPPORTED_CAPABILITY');
    if (nativeHeap) delete performance.memory;
  }
  if (args.coverage === true) {
    data.coverage = performance.coverage ?? data.coverage;
    if (!data.coverage) return fail('UNSUPPORTED_CAPABILITY');
    if (nativeCoverage) delete performance.coverage;
  }
  if (record(args.profile).coverage === true) {
    const profile = record(data.profile);
    const coverage = performance.coverage ?? profile.coverage;
    const error = performance.cssCoverageError;
    delete performance.cssCoverageError;
    if (coverage) profile.coverage = coverage;
    else profile.coverageError = error === 'TARGET_LOST' || error === 'CSS_COVERAGE_FAILED' ? error : 'UNSUPPORTED_CAPABILITY';
    data.profile = profile;
    if (nativeCoverage) delete performance.coverage;
  }
  if (args.audit) data.audit = buildAudit(data);
  return ok(data);
}

/** Runs a daemon-side tool. Errors come back as codes, never as thrown exceptions. */
export async function runAgentTool(
  ctx: AgentToolContext, name: string, rawArgs: unknown, call: CallExtension, signal?: AbortSignal, mode?: Mode,
  execution?: RecipeExecution, scope?: ActionScope,
): Promise<Result> {
  const args = record(rawArgs);
  const owner = scope?.ownerId ?? ctx.ownerId;
  const profiling = name === 'browsen_run' && record(args.profile).coverage === true;
  if (profiling || name === 'browsen_timings' || name === 'browsen_diagnostics') {
    if ((ctx.ownerId && ctx.ownerId !== owner) || (args.ownerId !== undefined && args.ownerId !== owner))
      return fail('ACTION_NOT_ALLOWED');
    if ((mode === 'strict_read' || scope?.mode === 'strict_read') &&
        (args.profile !== undefined || args.traceMs !== undefined || args.coverage === true || args.cssCoverage === true))
      return fail('ACTION_NOT_ALLOWED');
  }
  if ((mode === 'strict_read' || scope?.mode === 'strict_read') && Object.hasOwn(args, 'emulate'))
    return fail('ACTION_NOT_ALLOWED');
  // A batch from before a daemon restart, or from a schedule, has no client here: its random id is what proves the caller knows it.
  if (name === 'browsen_recipe_run' && ctx.ownedJobs && typeof args.jobId === 'string' &&
      !ctx.ownedJobs.has(args.jobId) && (!ctx.claimedJobs || ctx.claimedJobs.has(args.jobId))) return fail('INVALID_RECIPE_JOB');
  try {
    switch (name) {
      case 'browsen_timings':
      case 'browsen_diagnostics': {
        const timings = name === 'browsen_timings';
        const { ownerId: _owner, memory: _memory, audit: _audit, coverage: _coverage, ...request } = args;
        if (timings && args.memory === true) request.heap = true;
        if (!timings && args.coverage === true) request.cssCoverage = true;
        if (timings && args.audit && request.vitals === undefined) request.vitals = true;
        const reply = await call(timings ? 'tab.timings' : 'tab.diagnostics', json(request), LONG_EXEC_MS);
        const projected = diagnosticResult(reply, owner, args);
        if (timings && args.audit && projected.ok && !signal?.aborted && !scope?.panicLatched &&
            !('accessibility' in record(projected.result)) && typeof args.tabId === 'number') {
          const access = await call('tab.accessibility', { tabId: args.tabId });
          if (access.ok) {
            const data = record(projected.result);
            data.audit = buildAudit({ ...data, accessibility: access.result });
          }
        }
        return projected;
      }
      case 'browsen_tree':
        if (!scope || !ctx.batches) return fail(unsupportedBatch);
        return ok(await ctx.batches.run(scope.ownerId, args, call, mode === 'interactive', signal));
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
      case 'browsen_query': {
        const filter = pick(args, ['field', 'equals', 'contains', 'gt', 'lt', 'after', 'before', 'rows', 'columns']);
        if (args.export === 'jsonl' || args.export === 'csv') {
          if (mode !== 'interactive') return fail('ACTION_NOT_ALLOWED');
          return ok(await ctx.tables.export(String(args.snapshotId), args.export, filter, typeof args.limit === 'number' ? args.limit : undefined));
        }
        return ok(ctx.tables.query(String(args.snapshotId), filter, typeof args.limit === 'number' ? args.limit : undefined));
      }
      case 'browsen_page_cursor':
        return ok(ctx.tables.page(String(args.cursor), typeof args.limit === 'number' ? args.limit : undefined,
          Array.isArray(args.columns) ? args.columns as string[] : undefined));
      case 'browsen_reconcile_preview':
        return ok(ctx.tables.reconcile(String(args.left), String(args.right), args.keyFields as string[], args.compareFields as string[]));
      case 'browsen_wait_settled': {
        // A page-side wait step honours one condition (idle or load win over the rest), so every condition
        // asked for gets its own step, in this order, and all of them must hold.
        const steps = ['ms', 'load', 'urlContains', 'find', 'text', 'gone', 'idle']
          .filter(key => key === 'idle' || key === 'load' ? args[key] === true : args[key] !== undefined)
          .map(key => ({ do: 'wait', [key]: args[key], ...pick(args, key === 'idle' ? ['idleMs', 'timeoutMs'] : ['timeoutMs']) }));
        if (!steps.length) steps.push({ do: 'wait', idle: true, ...pick(args, ['idleMs', 'timeoutMs']) });
        return await call('tab.wait', runArgs(args, steps, { snapshot: snapshotOption(args.snapshot, false) }), LONG_EXEC_MS);
      }
      case 'browsen_run': {
        if (mode === 'strict_read' || scope?.mode === 'strict_read') return fail('ACTION_NOT_ALLOWED');
        const { profile, ...run } = args;
        if (profile !== undefined && !z.strictObject({ coverage: z.boolean().optional() }).safeParse(profile).success)
          return fail('INVALID_REQUEST');
        if (profiling) {
          const extension = call;
          call = async (action, input, timeout, stream) => {
            const reply = await extension(action, input, timeout, stream);
            return action === 'tab.run' ? diagnosticResult(reply, owner, { profile }) : reply;
          };
        }
        const diagnostic = record(args.capture).diagnostic === true;
        if (args.emulate !== undefined || diagnostic) {
          const parsed = EmulateSchema.safeParse(args.emulate === undefined ? {} : args.emulate);
          if (!parsed.success) return fail('INVALID_EMULATION');
          const { cpuRate, network } = parsed.data;
          if (cpuRate !== undefined || typeof network === 'object' || diagnostic) {
            const epoch = scope?.modeEpoch;
            if (scope?.panicLatched) return fail('PANIC_ACTIVE');
            const reply = await call('permissions.get', {});
            if (scope?.panicLatched) return fail('PANIC_ACTIVE');
            if (signal?.aborted || epoch !== scope?.modeEpoch) return fail('CANCELLED');
            if (!reply.ok) return reply.error === 'UNSUPPORTED_ACTION' ? fail('UNSUPPORTED_CAPABILITY') : reply;
            const methods = record(reply.result).methods;
            if (!Array.isArray(methods) ||
                (diagnostic && !methods.includes('Network.enable')) ||
                (cpuRate !== undefined && !methods.includes('Emulation.setCPUThrottlingRate')) ||
                (network !== undefined && !methods.includes('Network.emulateNetworkConditions')))
              return fail('UNSUPPORTED_CAPABILITY');
          }
        }
        if (!Object.hasOwn(args, 'flow') && !(Array.isArray(args.steps) && args.steps.some(s => record(s).do === 'eval')))
          return await call('tab.run', json(args));
        const parsed = RunInputSchema.safeParse(diagnostic
          ? { ...run, capture: pick(record(run.capture), ['full', 'urlContains']) } : run);
        if (!parsed.success) return fail('INVALID_REQUEST');
        const epoch = scope?.modeEpoch;
        if (scope?.panicLatched) return fail('PANIC_ACTIVE');
        if (containsEval('flow' in parsed.data ? parsed.data.flow : parsed.data.steps) &&
            await permissionLevel(call) !== 'no_ask') return fail('EVAL_REQUIRES_NO_ASK');
        if (scope?.panicLatched) return fail('PANIC_ACTIVE');
        if (signal?.aborted || epoch !== scope?.modeEpoch) return fail('CANCELLED');
        const input = { ...parsed.data, ...(profiling && { profile }),
          ...(diagnostic && { capture: { ...record(parsed.data.capture), diagnostic: true } }) };
        if ('steps' in input) return await call('tab.run', json(input));
        const { flow, ...options } = input;
        return await runAction(ctx, call, json(options), signal, mode, scope, flow);
      }
      case 'browsen_act':
      case 'browsen_batch_act':
        return await runAction(ctx, call, runArgs(args, name === 'browsen_act' ? [args.step] : args.steps, {
          snapshot: snapshotOption(args.snapshot, false), ...(name === 'browsen_batch_act' && pick(args, ['continueOnError'])),
        }), signal, mode, scope);
      case 'browsen_fetch_in_session': return await call('tab.fetch', json(pick(args, ['tabId', 'url', 'maxChars'])), LONG_EXEC_MS);
      // The link reaches the user only once this call returns, so the first one does not wait.
      case 'browsen_handover': {
        const reply = await call('user.handover', json(pick({ ...(args.handoverId === undefined && { timeoutMs: 0 }), ...args }, ['tabId', 'reason', 'message', 'ref', 'handoverId', 'timeoutMs', 'end'])), LONG_EXEC_MS);
        if (!reply.ok || record(reply.result).status !== 'done') return reply;
        // Where the person left the page, or the agent has to ask again.
        const listed = await call('tabs.list', {});
        const tab = listed.ok && Array.isArray(listed.result) ? listed.result.map(record).find(row => row.id === (args.tabId ?? record(reply.result).tabId)) : undefined;
        return tab ? { ok: true, result: json({ ...record(reply.result), ...pick(tab, ['title', 'url']) }) } : reply;
      }
      case 'browsen_download_watch':
        return await call('download.watch', json(pick(args, ['downloadId', 'urlContains', 'timeoutMs'])), LONG_EXEC_MS);
      case 'browsen_upload_local': return await uploadFiles(ctx, call, args, signal);
      case 'browsen_webmcp': return args.action === 'call'
        ? await call('tab.webmcp_call', json(pick(args, ['tabId', 'name', 'input', 'expectedOrigin'])), LONG_EXEC_MS)
        : await call('tab.webmcp_list', json(pick(args, ['tabId', 'expectedOrigin'])), LONG_EXEC_MS);
      case 'browsen_storage': return await siteStorage(ctx, call, args);
      case 'browsen_network': {
        if (scope && ctx.ownerId && scope.ownerId !== ctx.ownerId) return fail('NETWORK_NOT_FOUND');
        const network = ctx.network ??= new NetworkStore();
        if (args.view === 'waterfall') {
          const parsed = WaterfallViewSchema.safeParse(args);
          if (!parsed.success) return fail('INVALID_REQUEST');
          const { captureId, networkId, cursor } = parsed.data;
          const id = networkId ?? captureId!;
          if (cursor && !cursor.startsWith(id + ':')) return fail('NETWORK_NOT_FOUND');
          // The daemon creates one store per authenticated owner. Its captures carry a
          // browser session and tab, while a shared store needs an explicit owner.
          const store = network as NetworkStore & { waterfall?: (id: string, options: {
            offset: number; ownerId?: string;
          }) => { total: number; requests: unknown[]; next?: number; slowest: string[] } };
          if (!store.waterfall) {
            network.list(id, { limit: 1 });
            return fail('UNSUPPORTED_CAPABILITY');
          }
          const page = store.waterfall(id, { offset: cursor ? Number(cursor.split(':')[1]) : 0,
            ...(!ctx.ownerId && scope && { ownerId: scope.ownerId }) });
          const requests = page.requests.map(value => {
            const row = record(value);
            return { ...pick(row, ['id', 'method', 'url', 'status', 'startedAt', 'totalMs', 'fromCache',
              'connectionReused', 'protocol', 'redirectHop']), ...WaterfallSchema.parse(pick(row, Object.keys(WaterfallSchema.shape))) };
          });
          return ok({ captureId: id, total: page.total, requests, slowest: page.slowest,
            ...(page.next && { cursor: id + ':' + page.next }) });
        }
        if (mode === 'strict_read' || scope?.mode === 'strict_read') return fail('ACTION_NOT_ALLOWED');
        if (args.view !== undefined || args.cursor !== undefined || args.captureId !== undefined) return fail('INVALID_REQUEST');
        const networkId = String(args.networkId);
        if (args.har === true) return ok(await network.har(networkId, join(await downloadsDirectory(), 'Browsen', 'red')));
        if (typeof args.id === 'string') return ok(network.get(networkId, args.id, typeof args.maxChars === 'number' ? args.maxChars : undefined,
          undefined, typeof args.offset === 'number' ? args.offset : undefined));
        return ok(network.list(networkId, pick(args, ['urlContains', 'offset'])));
      }
      case 'browsen_recipe_run':
        if (args.action !== undefined) {
          return ok(await (ctx.schedules ??= new RecipeSchedules(ctx.recipes)).manage(rawArgs, signal, async (recipeId, summary) => {
            const reply = await call('permissions.schedule', { recipeId, summary }, LONG_EXEC_MS);
            // A refusal drops the schedule; without an answer it is kept and asks at its delicate steps.
            if (reply.ok && record(reply.result).denied === true) throw new Error('APPROVAL_DENIED');
            return reply.ok && record(reply.result).approved === true;
          }));
        }
        if (['scheduleId', 'every', 'at', 'weekday', 'date', 'day', 'cron', 'missed', 'notify'].some(key => Object.hasOwn(args, key))) {
          return fail('INVALID_SCHEDULE: schedule fields need action "add", "list" or "remove"');
        }
        return await recipeRun(ctx, call, args, signal, execution);
      default: return { ok: false, error: 'UNKNOWN_TOOL' };
    }
  } catch (error) {
    return fail(error);
  }
}
