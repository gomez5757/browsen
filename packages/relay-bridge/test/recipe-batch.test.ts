import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runAgentTool, type AgentToolContext, type CallExtension } from '../src/agent-tools.js';
import { TableStore } from '../src/data/table-store.js';
import { RecipeStore, type Recipe } from '../src/recipes/store.js';
import { sanitizeOutput } from '../src/security/log-sanitizer.js';

const origin = 'https://batch.example';
const keys = ['1800000000000000001', '1800000000000000002', '1800000000000000003'];
const recipe = {
  url: `${origin}/status/{{key}}`,
  steps: [
    { do: 'click', find: { role: 'menuitem', name: 'More', within: { link: '/status/{{key}}' } } },
    { do: 'click', find: { role: 'button', name: 'Delete', exact: true } },
  ],
} satisfies Pick<Recipe, 'url' | 'steps'>;
const passed = { ok: true, result: { ok: true } } as const;
type Level = 'read_only' | 'ask_all' | 'ask_sensitive' | 'no_ask';
let dir: string;
let ctx: AgentToolContext;
let snapshotId: string;

const record = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('EXPECTED_OBJECT');
  return value as Record<string, unknown>;
};
const contents = (reply: Awaited<ReturnType<typeof runAgentTool>>) => {
  if (!reply.ok) throw new Error(reply.error);
  return record(reply.result);
};
const invoke = (call: CallExtension, args: object) => runAgentTool(ctx, 'browsen_recipe_run', args, call);
const plan = (call: CallExtension, extra: object = {}) => invoke(call, {
  recipe, from: { snapshotId }, dryRun: true, paceMs: 0, ...extra,
});

it('registers only the active row substitutions in daemon replies and releases them', async () => {
  const values = ['mock-private-record-one', 'mock-private-record-two'];
  snapshotId = ctx.tables.createCollection(21, origin);
  append(values);
  const replies: string[] = [];
  const call = extension('no_ask', async (action, args) => {
    if (action === 'tabs.open') replies.push(sanitizeOutput(String(record(args).url)));
    if (action === 'tab.run') replies.push(sanitizeOutput(values.join(' ')));
    return passed;
  });
  const preview = contents(await plan(call));
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  await ctx.jobs!.wait(String(started.jobId));
  expect(replies).toEqual([`${origin}/status/[REDACTED]`, `[REDACTED] ${values[1]}`,
    `${origin}/status/[REDACTED]`, `${values[0]} [REDACTED]`]);
  expect(sanitizeOutput(values.join(' '))).toBe(values.join(' '));
});

it('prunes old and excess job files while an existing report stays reachable', async () => {
  const call = extension('no_ask');
  const preview = contents(await plan(call));
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  const jobId = String(started.jobId);
  await ctx.jobs!.wait(jobId);
  const report = contents(await invoke(call, { jobId, report: true }));
  const file = join(dir, `.job-${jobId}.json`);
  const now = new Date(Date.now() - 8 * 86400_000);
  const state = await readFile(file, 'utf8');
  await utimes(file, now, now);
  const leftovers = Array.from({ length: 65 }, () => `.job-${randomUUID()}.json`);
  await Promise.all(leftovers.map(name => writeFile(join(dir, name), state)));
  await writeFile(join(dir, '.job-unrelated.json'), 'unrelated');
  const next = contents(await plan(call));
  const launched = contents(await invoke(call, { planId: next.planId, wait: 0 }));
  await ctx.jobs!.wait(String(launched.jobId));
  const remaining = await readdir(dir);
  expect(remaining).not.toContain(`.job-${jobId}.json`);
  expect(remaining).toContain('.job-unrelated.json');
  expect(remaining.filter(name => name !== '.job-unrelated.json')).toHaveLength(64);
  expect(contents(await invoke(call, { jobId, report: true }))).toEqual(report);
});

it('bounds concurrent planned jobs while rows are awaiting dispatch', async () => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const call = extension('no_ask', async action => {
    if (action === 'tab.run') await pending;
    return passed;
  });
  try {
    for (let i = 0; i < 3; i++) {
      const preview = contents(await plan(call));
      expect(contents(await invoke(call, { planId: preview.planId, wait: 0 }))).toHaveProperty('jobId');
    }
    const preview = contents(await plan(call));
    expect(await invoke(call, { planId: preview.planId, wait: 0 }))
      .toMatchObject({ result: { ok: false, error: 'RECIPE_JOB_LIMIT' } });
  } finally { release(); }
});

it('does not repeat a dispatched row after the worker reports a timed-out run', async () => {
  const call = extension('no_ask', async action => action === 'tab.run'
    ? { ok: true, result: { ok: false, error: 'RUN_DEADLINE' } } : passed);
  const preview = contents(await plan(call));
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: 'stopped', done: 1,
    failed: [{ item: 0, error: 'RECIPE_ITEM_UNCERTAIN' }] });
  expect(call.mock.calls.filter(([action]) => action === 'tab.run')).toHaveLength(1);
});

function extension(level: Level = 'ask_sensitive', run?: CallExtension) {
  let approvals = 0;
  return vi.fn<CallExtension>(async (action, args, timeout, stream) => {
    if (action === 'permissions.get') return { ok: true, result: { level } };
    if (action === 'permissions.batch') return { ok: true, result: { token: `approval-${++approvals}` } };
    if (run) {
      const reply = await run(action, args, timeout, stream);
      if (action !== 'tabs.open') return reply;
      if (!reply.ok) return reply;
    }
    if (action === 'tabs.open') return { ok: true, result: { id: 21 } };
    if (action === 'tab.run' || action === 'tab.wait') return passed;
    if (action === 'tab.close') return { ok: true, result: { closed: true } };
    throw new Error(`UNEXPECTED_EXTENSION_ACTION:${action}`);
  });
}

function append(rawKeys = keys) {
  ctx.tables.append(snapshotId, rawKeys.map((key, index) => ({
    key, values: { date: `2026-12-${String(index % 28 + 1).padStart(2, '0')}`,
      text: `Post ${index + 1} ${key} Bearer mock-batch-secret`, id_str: key },
  })));
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'browsen-recipe-batch-'));
  ctx = { tables: new TableStore(), recipes: new RecipeStore(dir), uploadDir: dir };
  snapshotId = ctx.tables.createCollection(21, origin);
  append();
});

afterEach(async () => {
  await ctx.jobs?.settle();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it('waits for the rate-limit window and resumes the same row when no write completed', async () => {
  const reset = Math.ceil(Date.now() / 1000) + 1;
  const dispatched: unknown[] = [];
  const call = extension('no_ask', async (action, args) => {
    if (action !== 'tab.run') return passed;
    dispatched.push(record(record(args).__daemon).row);
    if (dispatched.length !== 1) return passed;
    return { ok: true, result: { ok: false, error: 'RATE_LIMIT', rateLimit: { status: 429, reset }, results: [] } };
  });
  const prepared = contents(await plan(call));
  const waiting = contents(await invoke(call, { planId: prepared.planId, wait: 100 }));
  expect(waiting).toMatchObject({ status: 'waiting', done: 0, reason: 'RATE_LIMIT', resumeAt: new Date(reset * 1000).toISOString() });
  expect(dispatched).toEqual([1]);
  expect(await ctx.jobs!.wait(String(waiting.jobId))).toMatchObject({ status: 'done', ok: 3, attempts: 4 });
  expect(dispatched).toEqual([1, 1, 2, 3]);
});

it('previews a selected collection without running it, then executes the frozen plan once', async () => {
  const call = extension();
  const preview = contents(await plan(call, { from: { snapshotId, rows: [1, 3] } }));
  expect(preview).toMatchObject({
    planId: expect.stringMatching(/^p_/), items: 2, origin,
    steps: ['open', 'click More', 'click Delete ⚠'], delicateSteps: [1],
    sample: { columns: ['_row', 'date', 'text'], rows: [
      [1, '2026-12-01', expect.stringContaining('Post 1')],
      [3, '2026-12-03', expect.stringContaining('Post 3')],
    ] }, approvals: { level: 'ask_sensitive', prompts: 1 }, etaMin: 1,
  });
  expect(call.mock.calls.map(([action]) => action)).toEqual(['permissions.get']);
  ctx.tables.append(snapshotId, [{ key: '1800000000000000004', values: { text: 'Added after preview' } }]);
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: 'done', done: 2, total: 2, ok: 2 });
  const opened = call.mock.calls.filter(([action]) => action === 'tabs.open').map(([, args]) => args);
  expect(opened).toMatchObject([
    { url: `${origin}/status/${keys[0]}`, reuseExactUrl: false },
    { url: `${origin}/status/${keys[2]}`, tabId: 21, reuseExactUrl: false },
  ]);
  const runs = call.mock.calls.filter(([action]) => action === 'tab.run').map(([, args]) => args);
  expect(runs).toMatchObject([1, 3].map((row, index) => ({
    expectedOrigin: origin,
    steps: [{ find: { within: { link: `/status/${keys[index === 0 ? 0 : 2]}` } } }, {}],
    __daemon: { planId: preview.planId, row, batchToken: 'approval-1' },
  })));
  expect(await invoke(call, { planId: preview.planId })).toMatchObject({ result: { ok: false, error: 'PLAN_UNKNOWN' } });
  const visible = JSON.stringify([preview, started]);
  for (const raw of [...keys, 'mock-batch-secret']) expect(visible).not.toContain(raw);
});

// Found by the tester on 2026-12-25: a Spanish column could not be a parameter, and the approval said "_row = 1".
it('fills a parameter from a column with spaces and says in the approval which row and addresses it touches', async () => {
  const call = extension();
  const bills = ctx.tables.createCollection(21, origin);
  ctx.tables.append(bills, ['104', '105'].map(number => ({ key: `row ${number}`, values: { 'Nº factura': number, Proveedor: 'Luz Demo' } })));
  const recipe = (url: string) => ({ url, steps: [{ do: 'click', find: { role: 'button', name: 'Pagar' } }] });
  const preview = contents(await invoke(call, { dryRun: true, paceMs: 0, from: { snapshotId: bills }, recipe: recipe(`${origin}/f/{{n_factura}}`) }));
  expect(preview.sample).toEqual({ columns: ['_row', 'Nº factura', 'Proveedor'], rows: [[1, '104', 'Luz Demo'], [2, '105', 'Luz Demo']] });
  await ctx.jobs?.settle();
  const summary = async (planId: unknown) => {
    const { jobId } = contents(await invoke(call, { planId, wait: 0 }));
    await ctx.jobs!.wait(String(jobId));
    return record(call.mock.calls.filter(([action]) => action === 'permissions.batch').at(-1)![1]).summary;
  };
  expect(await summary(preview.planId)).toBe('2 filas · Datos: n_factura = 104 · De /f/104 a /f/105 · Abrir la página · Pulsar «Pagar»');
  const byRow = contents(await invoke(call, { dryRun: true, paceMs: 0, from: { snapshotId: bills }, recipe: recipe(`${origin}/f?fila={{_row}}`) }));
  expect(await summary(byRow.planId)).toBe('2 filas · Datos: Nº factura = 104, Proveedor = Luz Demo · De /f?fila=1 a /f?fila=2 · Abrir la página · Pulsar «Pagar»');
});

// Found by the tester on 2026-12-17: a batch waiting for the user's approval looked stuck in "running", and extra
// arguments with planId gave a bare RECIPE_INVALID.
it('says a batch waits for the user approval and names extra planId arguments', async () => {
  let answer!: () => void;
  const call = extension('ask_sensitive', async () => passed);
  const base = call.getMockImplementation()!;
  call.mockImplementation(async (action, args, timeout, stream) => action === 'permissions.batch'
    ? new Promise(resolve => { answer = () => resolve({ ok: true, result: { token: 'approval-1' } }); })
    : base(action, args, timeout, stream));
  const preview = contents(await plan(call));
  expect(await invoke(call, { planId: preview.planId, paceMs: 100, space: 'x' })).toMatchObject({ result: {
    ok: false, error: 'PLAN_EXTRA_ARGS', next: expect.stringContaining('paceMs, space') } });
  // Repeating the dry run's own data with the plan used to ask for the dry run again, forever.
  expect(await invoke(call, { planId: preview.planId, recipe, from: { snapshotId } })).toMatchObject({ result: {
    ok: false, error: 'PLAN_EXTRA_ARGS' } });
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  await vi.waitFor(() => expect(call.mock.calls.some(([action]) => action === 'permissions.batch')).toBe(true));
  expect(ctx.jobs!.status(String(started.jobId))).toMatchObject({ status: 'running', done: 0,
    reason: 'WAITING_FOR_USER_APPROVAL', next: expect.stringContaining('approve') });
  answer();
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: 'done', ok: 3 });
  expect(ctx.jobs!.status(String(started.jobId))).not.toHaveProperty('reason');
});

// Found by the tester on 2026-12-17: an inline recipe with items gave a bare RECIPE_INVALID.
it('names why an inline recipe cannot take items', async () => {
  const call = extension();
  expect(await invoke(call, { recipe, items: [{ key: 'a' }] })).toMatchObject({ result: { ok: false, error: 'RECIPE_ITEMS_NEED_RECIPE_ID' } });
  expect(call).not.toHaveBeenCalled();
});

it.each([undefined, false])('requires dryRun before dispatching from a collection (%s)', async dryRun => {
  const call = extension();
  expect(await invoke(call, { recipe, from: { snapshotId }, ...(dryRun !== undefined && { dryRun }) }))
    .toMatchObject({ result: { ok: false, error: 'DRY_RUN_REQUIRED', next: expect.any(String) } });
  expect(call).not.toHaveBeenCalled();
});

it('rejects a recipe on a different origin before contacting the extension', async () => {
  const call = extension();
  expect(await plan(call, { recipe: { ...recipe, url: 'https://other.example/status/{{key}}' } }))
    .toMatchObject({ result: { ok: false, error: 'RECIPE_ORIGIN_MISMATCH' } });
  expect(call).not.toHaveBeenCalled();
});

it.each(['../escape', '..', '.', 'id?send=1', 'id#fragment', '%2Fescape', 'a@other.example', 'á', 'x'.repeat(129), ''])
  ('rejects unsafe collection values in recipe URLs (%s)', async key => {
    snapshotId = ctx.tables.createCollection(21, origin);
    append([key]);
    const call = extension();
    expect(await plan(call)).toMatchObject({ result: { ok: false, error: 'ITEM_VALUE_UNSAFE' } });
    expect(call).not.toHaveBeenCalled();
  });

// Found by the tester on 2026-12-18: going back in a finished batch tab showed a private row key.
it.each([
  ['closes the tab of a finished batch with private rows', recipe, 'no_ask', [21]],
  ['keeps the tab when no row value went into an address', { url: `${origin}/`, steps: recipe.steps }, 'no_ask', []],
  ['keeps the hidden tab of a stopped batch for its resume', recipe, 'stop', []],
] as const)('%s', async (_name, used, mode, closed) => {
  const call = extension('no_ask', async action => action === 'tab.run' && mode === 'stop'
    ? { ok: false, error: 'HANDOVER_REQUIRED' } : passed);
  const preview = contents(await invoke(call, { recipe: used, from: { snapshotId }, dryRun: true, paceMs: 0, onError: 'stop' }));
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: mode === 'stop' ? 'stopped' : 'done' });
  await vi.waitFor(() => expect(call.mock.calls.filter(([action]) => action === 'tab.close').map(([, args]) => record(args).tabId))
    .toEqual(closed));
});

it('applies safe substitution to goto URLs as well as the opening URL', async () => {
  snapshotId = ctx.tables.createCollection(21, origin);
  append(['bad/path']);
  const call = extension();
  expect(await plan(call, { recipe: {
    url: `${origin}/`, steps: [{ do: 'goto', url: `${origin}/status/{{key}}` }],
  } })).toMatchObject({ result: { ok: false, error: 'ITEM_VALUE_UNSAFE' } });
  expect(call).not.toHaveBeenCalled();
});

it.each([
  { level: 'ask_all', prompts: 3 },
  { level: 'ask_sensitive', prompts: 1 },
  { level: 'no_ask', prompts: 0 },
  { level: 'read_only', prompts: 0 },
] as const)('reports and requests $prompts approvals at $level', async ({ level, prompts }) => {
  const call = extension(level);
  const preview = contents(await plan(call));
  expect(preview.approvals).toEqual({ level, prompts });
  const started = await invoke(call, { planId: preview.planId, wait: 0 });
  if (level === 'read_only') {
    expect(started).toMatchObject({ result: { ok: false, error: 'ACTION_NOT_ALLOWED' } });
    expect(call.mock.calls.every(([action]) => action === 'permissions.get')).toBe(true);
    expect(await plan(call, { probe: 1 })).toMatchObject({ result: { ok: false, error: 'ACTION_NOT_ALLOWED' } });
  } else {
    expect(await ctx.jobs!.wait(String(contents(started).jobId))).toMatchObject({ status: 'done', done: 3, ok: 3 });
    const requests = call.mock.calls.filter(([action]) => action === 'permissions.batch').map(([, args]) => record(args));
    expect(requests).toHaveLength(prompts);
    for (const [index, request] of requests.entries()) {
      expect(request).toMatchObject({ origin, planId: preview.planId, summary: expect.stringMatching(/^(?:Quedan \d de )?3 filas(?: · Datos: .+)? · (?:En|De) \/status\/\S+(?: a \/status\/\S+)? · Abrir la página · Pulsar «More» · Pulsar «Delete»$/) });
      if (level === 'ask_all') expect(request.row).toBe(index + 1);
      else expect(request).not.toHaveProperty('row');
    }
    const daemon = call.mock.calls.filter(([action]) => action === 'tab.run').map(([, args]) => record(record(args).__daemon));
    expect(daemon.map(value => value.row)).toEqual([1, 2, 3]);
    expect(daemon.map(value => value.batchToken)).toEqual(level === 'ask_all'
      ? ['approval-1', 'approval-2', 'approval-3'] : level === 'ask_sensitive'
        ? ['approval-1', 'approval-1', 'approval-1'] : [undefined, undefined, undefined]);
  }
});

// Found by the tester on 2026-12-18: a probe left its private row tab open, and the final check of a private batch
// was refused by the tab lock, so every row failed with RECIPE_UNVERIFIED.
it('closes probe tabs with private rows and checks a private batch with its own identity', async () => {
  const call = extension('no_ask', async (action, args) => action === 'tab.wait'
    ? record(args).__daemon ? { ok: true, result: { ok: true } } : { ok: false, error: 'TAB_PRIVATE_BATCH' } : passed);
  const checked = { ...recipe, expect: { text: 'Saved' } };
  const preview = contents(await invoke(call, { recipe: checked, from: { snapshotId }, dryRun: true, paceMs: 0, probe: 1 }));
  expect(call.mock.calls.filter(([action]) => action === 'tab.close').map(([, args]) => record(args).tabId)).toEqual([21]);
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: 'done', ok: 3, failed: [] });
});

it('passes the probe marker to the extension and reports its deliberate stopping point', async () => {
  const call = extension('ask_sensitive', async action => action === 'tab.run'
    ? { ok: true, result: { probe: 'stopped_before_delicate', stoppedBefore: 1 } } : passed);
  expect(await plan(call, { probe: 2 })).toMatchObject({ result: { items: 3, probe: { ok: true, stoppedBefore: 1 } } });
  const runs = call.mock.calls.filter(([action]) => action === 'tab.run');
  expect(runs).toHaveLength(2);
  for (const [, args] of runs) expect(args).toMatchObject({ __daemon: { probe: true, planId: expect.stringMatching(/^p_/) } });
  expect(call.mock.calls.some(([action]) => action === 'permissions.batch')).toBe(false);
  expect(ctx.jobs).toBeUndefined();
});

it('expires plans after two hours without executing any page action', async () => {
  const call = extension();
  const preview = contents(await plan(call));
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 60 * 60_000);
  expect(await invoke(call, { planId: preview.planId })).toMatchObject({ result: { ok: false, error: 'PLAN_UNKNOWN' } });
  expect(call.mock.calls.map(([action]) => action)).toEqual(['permissions.get']);
});

it('retains the confirmed named recipe if its stored definition changes after dryRun', async () => {
  await ctx.recipes.save({ ...recipe, id: 'delete-post', params: { key: { type: 'string' } } });
  const call = extension();
  const preview = contents(await invoke(call, { recipeId: 'delete-post', from: { snapshotId }, dryRun: true, paceMs: 0 }));
  await ctx.recipes.save({ id: 'delete-post', url: `${origin}/changed`, steps: [{ do: 'wait', text: 'Changed' }] });
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: 'done', ok: 3 });
  const runs = call.mock.calls.filter(([action]) => action === 'tab.run');
  for (const [, args] of runs) expect(args).toMatchObject({ steps: [{ do: 'click' }, { do: 'click', find: { name: 'Delete' } }] });
});

it('reports every item beyond the failure preview and exposes no collection keys', async () => {
  snapshotId = ctx.tables.createCollection(21, origin);
  const rawKeys = Array.from({ length: 55 }, (_, index) => String(1800000000000000000n + BigInt(index)));
  append(rawKeys);
  const call = extension('no_ask', async (action, args) => action === 'tab.run'
    ? { ok: true, result: { ok: false, error: `MISSING_DATA:${keys[0]}` } } : passed);
  const preview = contents(await plan(call));
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  const jobId = String(started.jobId);
  const status = await ctx.jobs!.wait(jobId);
  expect(status).toMatchObject({ status: 'done', done: 55, ok: 0, total: 55 });
  expect(status.failed).toHaveLength(50);
  const report = contents(await invoke(call, { jobId, report: true }));
  expect(report).toMatchObject({ snapshotId: `r_${jobId}`, items: 55, matched: 55,
    columns: ['_row', 'item', 'status', 'error', 'attempts'] });
  const first = report.rows as Record<string, unknown>[];
  expect(first).toHaveLength(50);
  const next = contents(await runAgentTool(ctx, 'browsen_page_cursor', { cursor: report.cursor }, call));
  const rows = [...first, ...next.rows as Record<string, unknown>[]];
  expect(rows).toEqual(rawKeys.map((_, item) => ({ _row: item + 1, item, status: 'failed', error: 'MISSING_DATA', attempts: 1 })));
  const queried = contents(await runAgentTool(ctx, 'browsen_query', { snapshotId: report.snapshotId,
    field: 'status', equals: 'failed', rows: [55] }, call));
  expect(queried.rows).toEqual([{ _row: 55, item: 54, status: 'failed', error: 'MISSING_DATA', attempts: 1 }]);
  const persisted = await readFile(join(dir, `.job-${jobId}.json`), 'utf8');
  const visible = JSON.stringify([preview, started, status, report, next, queried]) + persisted;
  for (const key of rawKeys) expect(visible).not.toContain(key);
  expect(visible).not.toContain('mock-batch-secret');
});

it.each([false, true])('resumes an inline batch from persisted in-flight state after a daemon restart (idempotent: %s)', async idempotent => {
  const crashState: Record<string, string> = {};
  const first = extension('ask_sensitive', async (action, args) => {
    if (action === 'tab.run' && record(record(args).__daemon).row === 2) {
      for (const name of await readdir(dir)) if (name.startsWith('.job-')) crashState[name] = await readFile(join(dir, name), 'utf8');
      return { ok: false, error: 'EXTENSION_DISCONNECTED' };
    }
    return passed;
  });
  const preview = contents(await plan(first, { idempotent }));
  const started = contents(await invoke(first, { planId: preview.planId, wait: 0 }));
  const jobId = String(started.jobId);
  await ctx.jobs!.wait(jobId);
  expect(JSON.parse(crashState[`.job-${jobId}.json`]!)).toMatchObject({ status: 'running', recipe: { url: recipe.url }, batch: { planId: preview.planId, idempotent } });
  // The whole job is written once. Each element only adds its own line.
  const steps = crashState[`.job-${jobId}.steps`]!.trim().split('\n').map(line => JSON.parse(line) as object);
  expect(steps).toHaveLength(3);
  expect(steps.at(-1)).toMatchObject({ state: { done: 1, inFlight: true } });
  expect(JSON.stringify(steps)).not.toContain(recipe.url);
  // Restore exactly what was durable when the second write was dispatched, as an abrupt exit would leave it.
  for (const [name, text] of Object.entries(crashState)) await writeFile(join(dir, name), name.endsWith('.steps') ? text + '{"state":{"do' : text);
  ctx = { tables: new TableStore(), recipes: new RecipeStore(dir), uploadDir: dir };
  const resumed = extension();
  expect(await invoke(resumed, { jobId })).toMatchObject({ result: {
    status: 'stopped', done: idempotent ? 1 : 2, ok: 1, total: 3,
    failed: idempotent ? [] : [{ item: 1, error: 'RECIPE_ITEM_UNCERTAIN', attempts: 0 }],
  } });
  await invoke(resumed, { jobId, resume: true, wait: 0 });
  expect(await ctx.jobs!.wait(jobId)).toMatchObject({ status: 'done', done: 3, total: 3, ok: idempotent ? 3 : 2 });
  const rows = resumed.mock.calls.filter(([action]) => action === 'tab.run').map(([, args]) => record(record(args).__daemon).row);
  expect(rows).toEqual(idempotent ? [2, 3] : [3]);
  expect(resumed.mock.calls.filter(([action]) => action === 'permissions.batch')).toHaveLength(1);
  expect(ctx.plans).toBeUndefined();
  expect((await readdir(dir)).filter(name => !name.startsWith('.'))).toEqual([]);
  const report = contents(await invoke(resumed, { jobId, report: true }));
  expect(report.rows).toEqual(keys.map((_, item) => ({ _row: item + 1, item,
    status: !idempotent && item === 1 ? 'failed' : 'ok',
    error: !idempotent && item === 1 ? 'RECIPE_ITEM_UNCERTAIN' : null,
    attempts: !idempotent && item === 1 ? 0 : 1,
  })));
  const visible = JSON.stringify(report) + await readFile(join(dir, `.job-${jobId}.json`), 'utf8');
  for (const key of keys) expect(visible).not.toContain(key);
});

it('does not repeat a row whose click finished before the origin changed', async () => {
  const call = extension('no_ask', async action => action === 'tab.run' ? { ok: true, result: { ok: false, error: 'ORIGIN_CHANGED',
    results: [{ step: 1, do: 'click', ok: false, error: 'ORIGIN_CHANGED', performed: true }] } } : passed);
  const preview = contents(await plan(call));
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: 'stopped', done: 1, failed: [{ item: 0 }] });
});

it('does not repeat a row when the browser is lost during its final check', async () => {
  const call = extension('no_ask', async action => action === 'tab.wait' ? { ok: false, error: 'EXTENSION_DISCONNECTED' } : passed);
  const preview = contents(await invoke(call, { recipe: { ...recipe, expect: { text: 'Saved' } }, from: { snapshotId }, dryRun: true, paceMs: 0 }));
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: 'stopped', done: 1,
    failed: [{ item: 0, error: 'RECIPE_ITEM_UNCERTAIN' }] });
});

it('stops the batch when the permission level changes and leaves the row to do', async () => {
  let revoked = true;
  const call = extension('no_ask', async action => action === 'tab.run' && revoked ? { ok: false, error: 'MODE_REVOKED' } : passed);
  const preview = contents(await plan(call));
  const { jobId } = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(jobId))).toMatchObject({ status: 'stopped', reason: 'MODE_REVOKED', done: 0, failed: [] });
  expect(call.mock.calls.filter(([action]) => action === 'tab.run')).toHaveLength(1);
  revoked = false;
  await invoke(call, { jobId, resume: true });
  expect(await ctx.jobs!.wait(String(jobId))).toMatchObject({ status: 'done', done: 3, ok: 3 });
});

it('says that the file of a batch is damaged and that part of it may be done', async () => {
  const call = extension('no_ask');
  const { planId } = contents(await plan(call));
  const { jobId } = contents(await invoke(call, { planId, wait: 0 }));
  await ctx.jobs!.wait(String(jobId));
  await writeFile(join(dir, `.job-${jobId}.json`), '{"cut');
  delete ctx.jobs;
  expect(await invoke(call, { jobId, resume: true, wait: 0 })).toMatchObject({ result: { ok: false, error: 'RECIPE_JOB_STORAGE_FAILED',
    next: expect.stringMatching(/damaged.*may already be done/) } });
});

it('refuses to guess whether 12.345 means thousands before writing it', async () => {
  snapshotId = ctx.tables.createCollection(21, origin);
  ctx.tables.append(snapshotId, [{ key: keys[0]!, values: { amount: '12.345' } }]);
  await ctx.recipes!.save({ id: 'amounts', url: `${origin}/status/{{key}}`, params: { key: { type: 'string' }, amount: { type: 'number' } },
    steps: [{ do: 'fill', find: { role: 'textbox', name: 'Amount' }, value: '{{amount}}' }] });
  const reply = await plan(extension('no_ask'), { recipe: undefined, recipeId: 'amounts' });
  expect(JSON.stringify(reply)).toContain('NUMBER_AMBIGUOUS');
});

it('plans and runs a batch from an extracted table snapshot on the same origin', async () => {
  const table = ctx.tables.put({
    tabId: 21, origin, frameUrl: `${origin}/invoices`,
    headers: ['Factura', 'Importe'],
    rows: [['F-101', '120'], ['F-102', '250'], ['F-103', '310']],
  });
  const tableRecipe = {
    url: `${origin}/invoices/{{factura}}`,
    steps: [{ do: 'click', find: { role: 'button', name: 'Aprobar {{factura}}' } }],
  };
  const opened: string[] = [];
  const call = extension('no_ask', async (action, args) => {
    if (action === 'tabs.open') opened.push(String(record(args).url));
    return passed;
  });
  const preview = contents(await invoke(call, {
    recipe: tableRecipe, from: { snapshotId: table.snapshotId, rows: [1, 3] }, dryRun: true, paceMs: 0,
  }));
  expect(preview).toMatchObject({ sample: { rows: expect.any(Array) } });
  expect(record(preview.sample).rows).toHaveLength(2);
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: 'done', done: 2, ok: 2 });
  expect(opened).toEqual([`${origin}/invoices/F-101`, `${origin}/invoices/F-103`]);
});

it('rejects an extracted table snapshot from a different origin', async () => {
  const foreign = ctx.tables.put({
    tabId: 22, origin: 'https://other.example', frameUrl: 'https://other.example/invoices',
    headers: ['Factura'],
    rows: [['F-999']],
  });
  const reply = await invoke(extension('no_ask'), {
    recipe: { url: `${origin}/invoices/{{factura}}`, steps: [{ do: 'click', find: { role: 'button', name: 'OK' } }] },
    from: { snapshotId: foreign.snapshotId }, dryRun: true, paceMs: 0,
  });
  expect(reply).toMatchObject({ result: { ok: false, error: 'RECIPE_ORIGIN_MISMATCH' } });
});

it('names the missing parameter and available snapshot columns on RECIPE_PARAM_MISSING', async () => {
  const table = ctx.tables.put({
    tabId: 21, origin, frameUrl: `${origin}/invoices`,
    headers: ['Factura', 'Importe'],
    rows: [['F-101', '120'], ['F-102', '250']],
  });
  const reply = await invoke(extension('no_ask'), {
    recipe: {
      url: `${origin}/invoices/{{numero_de_factura}}`,
      steps: [{ do: 'click', find: { role: 'button', name: 'Aprobar' } }],
    },
    from: { snapshotId: table.snapshotId }, dryRun: true, paceMs: 0,
  });
  expect(reply).toMatchObject({
    result: {
      ok: false,
      error: 'RECIPE_PARAM_MISSING',
      next: expect.stringMatching(/numero_de_factura.*Factura, Importe/),
    },
  });
});

it('combines values constants and {{Column}} mappings with from rows', async () => {
  const table = ctx.tables.put({
    tabId: 21, origin, frameUrl: `${origin}/invoices`,
    headers: ['Factura', 'Importe'],
    rows: [['F-101', '120'], ['F-102', '250']],
  });
  const opened: string[] = [];
  const filled: string[] = [];
  const call = extension('no_ask', async (action, args) => {
    if (action === 'tabs.open') opened.push(String(record(args).url));
    if (action === 'tab.run') {
      const steps = record(args).steps as Record<string, unknown>[];
      filled.push(String(steps[0]?.value));
    }
    return passed;
  });
  const preview = contents(await invoke(call, {
    recipe: {
      url: `${origin}/invoices/{{numero_de_factura}}`,
      steps: [{ do: 'fill', find: { role: 'textbox', name: 'Nota' }, value: '{{empresa}} {{importe}}' }],
    },
    from: { snapshotId: table.snapshotId },
    values: { numero_de_factura: '{{Factura}}', empresa: 'ACME' },
    dryRun: true, paceMs: 0,
  }));
  const started = contents(await invoke(call, { planId: preview.planId, wait: 0 }));
  expect(await ctx.jobs!.wait(String(started.jobId))).toMatchObject({ status: 'done', done: 2, ok: 2 });
  expect(opened).toEqual([`${origin}/invoices/F-101`, `${origin}/invoices/F-102`]);
  expect(filled).toEqual(['ACME 120', 'ACME 250']);
});
