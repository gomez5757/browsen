import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { runAgentTool, type AgentToolContext, type CallExtension } from '../src/agent-tools.js';
import { TableStore } from '../src/data/table-store.js';
import { RecipeStore } from '../src/recipes/store.js';

const delay = vi.hoisted(() => vi.fn(async (_ms: number) => undefined));
vi.mock('node:timers/promises', () => ({ setTimeout: delay }));

let dir: string;
let ctx: AgentToolContext;
const open = { ok: true, result: { id: 21 } } as const;
const passed = { ok: true, result: { ok: true } } as const;
const failed = (error: string, extra: Record<string, string | boolean>[] = []) => ({
  ok: true as const, result: { ok: false, results: [...extra, { step: 0, do: 'click', ok: false, error }] },
});
const invoke = (call: CallExtension, args: object, signal?: AbortSignal) =>
  runAgentTool(ctx, 'browsen_recipe_run', args, call, signal);

function startedJob(result: Awaited<ReturnType<typeof invoke>>): string {
  if (!result.ok) throw new Error(result.error);
  const contents = result.result;
  if (!contents || typeof contents !== 'object' || Array.isArray(contents) || typeof contents.jobId !== 'string') {
    throw new Error('RECIPE_JOB_NOT_STARTED');
  }
  return contents.jobId;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'browsen-recipe-run-'));
  ctx = { tables: new TableStore(), recipes: new RecipeStore(dir), uploadDir: dir };
  await ctx.recipes.save({ id: 'list', url: 'https://test.example/', params: { item: { type: 'string' } },
    steps: [{ do: 'wait', text: '{{item}}' }] });
  delay.mockClear();
});
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

it.each(['skip', 'stop'] as const)('runs a list in order with onError %s and keeps one tab', async onError => {
  let release = () => {};
  const firstItem = new Promise<void>(resolve => { release = resolve; });
  const call = vi.fn<CallExtension>(async (action, args) => {
    if (action === 'tabs.open') return open;
    if (JSON.stringify(args).includes('first')) await firstItem;
    return JSON.stringify(args).includes('bad') ? failed('MISSING_DATA') : passed;
  });
  const start = await invoke(call, { recipeId: 'list', items: [{ item: 'first' }, { item: 'bad' }, { item: 'last' }], onError });
  expect(start).toMatchObject({ ok: true, result: { jobId: expect.any(String) } });
  const jobId = startedJob(start);
  expect(await invoke(call, { jobId })).toMatchObject({ result: { status: 'running', done: 0, total: 3 } });
  release();
  expect(await ctx.jobs!.wait(jobId)).toMatchObject({
    status: onError === 'skip' ? 'done' : 'stopped', done: onError === 'skip' ? 3 : 2,
    ok: onError === 'skip' ? 2 : 1, failed: [{ item: 1, error: 'MISSING_DATA', step: 0, attempts: 1 }],
  });
  expect(call.mock.calls.filter(([action]) => action === 'tabs.open')[1]?.[1]).toMatchObject({ tabId: 21 });
  if (onError === 'stop') {
    await invoke(call, { jobId, resume: true });
    expect(await ctx.jobs!.wait(jobId)).toMatchObject({ status: 'done', done: 3, ok: 2 });
  }
});

it.each(['EXTENSION_DISCONNECTED', 'PANIC_ACTIVE'])('resumes the first unfinished item after %s and a daemon restart', async error => {
  let interrupted = false;
  const call = vi.fn<CallExtension>(async (action, args) => {
    if (action === 'tabs.open') return open;
    if (JSON.stringify(args).includes('second') && !interrupted) {
      interrupted = true;
      return { ok: false, error };
    }
    return passed;
  });
  const start = await invoke(call, { recipeId: 'list', items: [{ item: 'first' }, { item: 'second' }] });
  const jobId = startedJob(start);
  expect(await ctx.jobs!.wait(jobId)).toMatchObject({ status: 'stopped', done: 1, ok: 1 });
  delete ctx.jobs;
  expect(await invoke(call, { jobId })).toMatchObject({ result: { status: 'stopped', done: 1, total: 2 } });
  await invoke(call, { jobId, resume: true });
  expect(await ctx.jobs!.wait(jobId)).toMatchObject({ status: 'done', done: 2, ok: 2 });
  expect(call.mock.calls.filter(([action, args]) => action === 'tab.run' && JSON.stringify(args).includes('first'))).toHaveLength(1);
  expect(await readFile(join(dir, `.job-${jobId}.json`), 'utf8')).not.toContain('second');
});

it('retries transient errors twice with the specified delays and reports attempts', async () => {
  const tabRun = vi.fn().mockResolvedValueOnce(failed('WAIT_TIMEOUT')).mockResolvedValueOnce({
    ok: true, result: { ok: false, error: 'HTTP_5XX', results: [] },
  }).mockResolvedValueOnce(passed);
  const call: CallExtension = async action => action === 'tabs.open' ? open : tabRun();
  expect(await invoke(call, { recipeId: 'list', values: { item: 'test' } }))
    .toMatchObject({ result: { ok: true, attempts: 3 } });
  expect(delay.mock.calls.map(([ms]) => ms)).toEqual([5000, 20_000]);
});

it.each(['PROFILE_NOT_CONNECTED:Casa', 'BROWSER_NOT_CONNECTED:brave'])('stops at once when %s, without retries', async error => {
  const call: CallExtension = async () => ({ ok: false, error });
  expect(await invoke(call, { recipeId: 'list', values: { item: 'test' } }))
    .toMatchObject({ result: { ok: false, error, attempts: 1 } });
  expect(delay).not.toHaveBeenCalled();
});

it.each([{ delicate: true }, { navigated: true, do: 'click' }, { do: 'click' }, { do: 'press' }])('does not retry after a completed write %j', async step => {
  const call: CallExtension = async action => action === 'tabs.open' ? open : failed('RUN_DEADLINE', [{ ok: true, ...step }]);
  expect(await invoke(call, { recipeId: 'list', values: { item: 'test' } }))
    .toMatchObject({ result: { ok: false, error: 'RUN_DEADLINE', attempts: 1 } });
  expect(delay).not.toHaveBeenCalled();
});

// Found by the tester on 2026-12-24: new steps kept asking for the parameters of the old ones.
it('takes the parameters of a recipe from its new steps', async () => {
  const mock = vi.fn<CallExtension>(async () => open);
  const fill = (value: string) => ({ do: 'fill', find: { role: 'textbox', name: 'Buscar' }, value });
  await expect(invoke(mock, { recipeId: 'list', update: { steps: [fill('{{producto}}')] } })).resolves.toMatchObject({ ok: true });
  expect(Object.keys((await ctx.recipes.load('list')).params ?? {})).toContain('producto');
  await expect(invoke(mock, { recipeId: 'list', update: { steps: [fill('{{otro}}')] } })).resolves.toMatchObject({ ok: true });
  expect(Object.keys((await ctx.recipes.load('list')).params ?? {})).not.toContain('producto');
});

it('requires both expectation fields and saves a repaired locator only after verification', async () => {
  const from = { role: 'button', name: 'Search' };
  const to = { role: 'link', name: 'Search records', exact: true };
  const expectPage = { urlContains: '/search', text: 'Records found' };
  const steps = [{ do: 'click', find: from }];
  const mock = vi.fn<CallExtension>(async action => {
    if (action === 'tabs.open') return open;
    if (action === 'tab.wait') return failed('WAIT_TIMEOUT');
    return { ok: true, result: { ok: true, results: [{ step: 0, ok: true, repairedFind: to,
      evidence: { before: { data: 'image' } } }] } };
  });
  await expect(invoke(mock, { recipeId: 'list', update: { steps, expect: expectPage } })).resolves.toMatchObject({ ok: true });
  const args = { recipeId: 'list', values: {} };
  expect(await invoke(mock, args)).toMatchObject({ result: { ok: false, attempts: 1, error: 'RECIPE_UNVERIFIED' } });
  expect(mock.mock.calls.find(([action]) => action === 'tab.wait')?.[1]).toMatchObject({
    steps: [{ do: 'wait', ...expectPage, timeoutMs: 10_000 }],
  });
  expect((await ctx.recipes.load('list')).steps).toEqual(steps);
  const call: CallExtension = (action, args, timeout) => action === 'tab.wait' ? Promise.resolve(passed) : mock(action, args, timeout);
  const result = await invoke(call, args);
  expect(result).toMatchObject({ result: { ok: true, repaired: [{ step: 0, from, to }] } });
  expect(JSON.stringify(result)).not.toContain('evidence');
  expect((await ctx.recipes.load('list')).steps).toEqual([{ do: 'click', find: to }]);
}, 15_000);

it('returns a filtered, bounded hint and validates replacement fields', async () => {
  const find = { role: 'button', name: 'Open record' };
  const call = vi.fn<CallExtension>(async action => {
    if (action === 'tabs.open') return open;
    if (action === 'tab.tree') return { ok: true, result: { text: '# Page\n[e1] link "Open record detail"\n' + 'x'.repeat(1600) } };
    return failed('FIND_NO_MATCH');
  });
  const edit = (update: object) => invoke(call, { recipeId: 'list', update });
  for (const invalid of [{ expect: {} }, { description: 1 }, { steps: [] },
    { steps: [{ do: 'goto', url: 'https://other.example/' }] }, { steps: [{ do: 'click', ref: 'e1' }] },
    { steps: [{ do: 'fill', find }] }]) {
    expect(await edit(invalid)).toMatchObject({ ok: false, error: expect.stringMatching(/^RECIPE_INVALID/) });
  }
  await edit({ steps: [{ do: 'click', find }], description: 'Open' });
  const response = await invoke(call, { recipeId: 'list', values: {} });
  expect(response).toMatchObject({ result: { ok: false, failedStep: 0, find, hint: expect.stringContaining('[e1] link') } });
  expect(JSON.stringify(response).length).toBeLessThan(1900);
  expect(call.mock.calls.filter(([action]) => action === 'tab.tree').map(([, args]) => args)).toEqual([
    { tabId: 21, filter: 'record', maxChars: 1500 }, { tabId: 21, filter: 'Open', maxChars: 1500 },
  ]);
});

it('refuses values that the recipe does not take', async () => {
  const call = vi.fn<CallExtension>();
  expect(await invoke(call, { recipeId: 'list', values: { item: 'a', importe: '5' } }))
    .toMatchObject({ ok: false, error: 'RECIPE_PARAM_UNKNOWN: importe. This recipe takes: item' });
  expect(call).not.toHaveBeenCalled();
});
