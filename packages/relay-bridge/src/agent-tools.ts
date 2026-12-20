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
import { createSessionStore } from './session-store.js';
import { createDpapiCodec } from './security/dpapi.js';
import { NetworkStore } from './data/network-store.js';
import { FileAccessError, uploadLocal } from './io/files.js';
import { downloadsDirectory } from './io/pdf.js';
import { inlineRecipe, isRecipeId, persistedRecipeSchema, recipeUpdateSchema, RecipeStore } from './recipes/store.js';
import { itemErrorPolicy, recipeItems, RecipeJobs } from './recipes/jobs.js';
import { playRecipe, type Playback } from './recipes/playback.js';
import { batchWait, delicateSteps, permissionLevel, recipeBatchFailure, RecipePlans } from './recipes/plans.js';
import { liveRecordingSchema, recordRecipe } from './recipes/recorder.js';
import { RecipeSchedules } from './recipes/schedules.js';
import { isSensitive, scrubText as scrubStateText } from './data/scrub.js';
import { CollectJobs, type CollectChunk } from './data/collect-jobs.js';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Result = { ok: true; result: Json } | { ok: false; error: string };
type Args = Record<string, unknown>;
type Mode = 'strict_read' | 'interactive';
/** Runs one live action in the extension. */
export type CallExtension = (action: string, args: Json, timeoutMs?: number,
  stream?: { onChunk: (chunk: CollectChunk) => void; signal: AbortSignal }) => Promise<Result>;

export const LONG_EXEC_MS = 118_000;
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;

/** Tools the daemon handles itself; the value says whether they need interactive mode. */
export const agentTools: Record<string, 'read' | 'interactive'> = {
  browsen_state_peek: 'read', browsen_query: 'read', browsen_extract_table: 'read', browsen_page_cursor: 'read',
  browsen_reconcile_preview: 'read', browsen_wait_settled: 'read', browsen_extract_fields: 'read',
  browsen_act: 'interactive', browsen_batch_act: 'interactive', browsen_fetch_in_session: 'interactive',
  browsen_handover: 'interactive', browsen_download_watch: 'interactive', browsen_upload_local: 'interactive',
  browsen_recipe_run: 'interactive', browsen_collect: 'interactive', browsen_network: 'interactive',
  browsen_webmcp: 'interactive', browsen_storage: 'interactive',
};

export interface AgentToolContext {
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
}

export function createAgentToolContext(privateRoot?: string): AgentToolContext {
  const ctx: AgentToolContext = {
    tables: new TableStore(),
    network: new NetworkStore(),
    recipes: new RecipeStore(),
    uploadDir: process.env.BROWSEN_UPLOAD_DIR || join(homedir(), 'Browsen', 'subidas'),
  };
  if (privateRoot) {
    ctx.stagingDir = join(privateRoot, '.browsen-staging');
    // Saved site sessions hold cookies, so they are encrypted with DPAPI for this Windows user.
    ctx.sessions = createSessionStore({ dir: join(privateRoot, 'sessions'), codec: {
      protect: value => createDpapiCodec().protect(value), unprotect: value => createDpapiCodec().unprotect(value) } });
  }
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

type JobConnection = { call: CallExtension; signal?: AbortSignal | undefined; browser?: string | undefined;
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

async function recipeRun(ctx: AgentToolContext, call: CallExtension, args: Args, signal?: AbortSignal,
  execution?: RecipeExecution): Promise<Result> {
  const isPlan = ['recipe', 'from', 'dryRun', 'planId', 'probe', 'paceMs', 'idempotent', 'report', 'wait'].some(key => args[key] !== undefined);
  try {
    return await runRecipe(ctx, call, args, signal, execution);
  } catch (error) {
    if (isPlan) return ok(recipeBatchFailure(error));
    throw error;
  }
}

async function runRecipe(ctx: AgentToolContext, call: CallExtension, args: Args, signal?: AbortSignal,
  execution?: RecipeExecution): Promise<Result> {
  if (args.record !== undefined) return recipeRecord(ctx, call, args, signal);
  const seconds = args.wait === undefined ? undefined : batchWait.parse(args.wait);
  const background: NonNullable<RecipeExecution['background']> = execution?.background ?? (() => ({ call, signal }));
  const runner = (browser?: string) => {
    const connection = background(browser);
    let level: Awaited<ReturnType<typeof permissionLevel>> | undefined;
    let token: string | undefined;
    let approvedRow: number | undefined;
    let privateRows = false;
    const run: Parameters<RecipeJobs['start']>[3] = async (job, values, tabId, beforeDispatch) => {
      let recipe;
      let materialized;
      try {
        recipe = job.recipe ?? await ctx.recipes.load(job.recipeId);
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
              const approval = await live('permissions.batch', json({ origin: batch.origin, planId: batch.planId,
                summary: batch.summary, ...(item !== undefined && { row: item }) }), LONG_EXEC_MS)
                .finally(() => { if (job.reason === 'WAITING_FOR_USER_APPROVAL') delete job.reason; });
              if (!approval.ok) return { ok: false, error: approval.error, stop: true, attempts: 0 };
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
    run.closeTabs = async tabIds => {
      if (!privateRows) return;
      for (const tabId of tabIds) await connection.call('tab.close', json({ tabId }));
    };
    return { ...connection, run, async checkPermission() { return level = await permissionLevel(connection.call); } };
  };
  const jobs = () => ctx.jobs ??= new RecipeJobs(ctx.recipes);
  const plans = () => ctx.plans ??= new RecipePlans();
  if (args.from !== undefined && args.dryRun !== true) throw new Error('DRY_RUN_REQUIRED');
  if (args.dryRun !== undefined) {
    const plan = await plans().prepare(args, ctx.recipes, ctx.tables);
    const level = await permissionLevel(call);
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
    return ok({ planId: plan.planId, items, origin: plan.origin,
      steps: plan.steps.map((step, index) => indices.includes(index - 1) ? `${step} ⚠` : step),
      delicateSteps: indices, sample: plan.sample,
      approvals: { level, prompts: level === 'ask_all' ? items : level === 'ask_sensitive' ? 1 : 0 },
      etaMin: Math.ceil(items * plan.paceMs / 60_000), ...(probe && { probe }) });
  }
  if (args.planId !== undefined) {
    const extra = Object.keys(args).filter(key => !['planId', 'wait', 'browser'].includes(key));
    // The plan already fixed everything else at dryRun time.
    if (extra.length) throw new Error(`PLAN_EXTRA_ARGS:${extra.join(',')}`);
    const prepared = plans().get(args.planId);
    const connection = runner(prepared.args.browser ?? (typeof args.browser === 'string' ? args.browser : undefined));
    const level = await connection.checkPermission();
    if (level === 'read_only') throw new Error('ACTION_NOT_ALLOWED');
    if (signal?.aborted || connection.signal?.aborted) throw new Error('CANCELLED');
    const plan = plans().get(prepared.planId);
    const jobId = jobs().start(plan.recipe, plan.items, {
      recipe: persistedRecipeSchema.parse(plan.recipe), space: plan.args.space || 'agente', snapshot: snapshotOption(plan.args.snapshot, false),
      onError: plan.args.onError ?? 'skip', ...(connection.browser && { browser: connection.browser }),
      batch: { planId: plan.planId, origin: plan.origin, rows: plan.rows, summary: `${plan.items.length} · ${plan.steps.join(' · ')}`,
        paceMs: plan.paceMs, idempotent: plan.args.idempotent ?? false },
    }, connection.run, connection.signal);
    plans().consume(plan.planId);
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
      jobs().resume(args.jobId, runner);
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
      return updated;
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
      case 'browsen_query': {
        const filter = pick(args, ['field', 'equals', 'contains', 'gt', 'lt', 'after', 'before', 'rows', 'columns']);
        if (args.export === 'jsonl' || args.export === 'csv') {
          if (mode !== 'interactive') return fail('ACTION_NOT_ALLOWED');
          return ok(await ctx.tables.export(String(args.snapshotId), args.export, filter));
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
      case 'browsen_webmcp': return args.action === 'call'
        ? await call('tab.webmcp_call', json(pick(args, ['tabId', 'name', 'input', 'expectedOrigin'])), LONG_EXEC_MS)
        : await call('tab.webmcp_list', json(pick(args, ['tabId', 'expectedOrigin'])), LONG_EXEC_MS);
      case 'browsen_storage': return await siteStorage(ctx, call, args);
      case 'browsen_network': {
        const network = ctx.network ??= new NetworkStore();
        const networkId = String(args.networkId);
        if (args.har === true) return ok(await network.har(networkId, join(await downloadsDirectory(), 'Browsen', 'red')));
        if (typeof args.id === 'string') return ok(network.get(networkId, args.id, typeof args.maxChars === 'number' ? args.maxChars : undefined));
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
