import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ReceiptJournal } from '../src/jobs/receipts.js';
import { JobRunner } from '../src/jobs/runner.js';
import { createAgentToolContext, runAgentTool, type ActionScope } from '../src/agent-tools.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'browsen-receipts-')); });
afterEach(() => { vi.useRealTimers(); rmSync(dir, { recursive: true, force: true }); });
const key = { sessionId: 'private-session', jobId: 'job', branchKey: 'branch', actionId: 'write' };
const payload = { value: 'sensitive', do: 'fill' };
const hooks = () => ({
  approve: async () => true, check() {}, dispatch: vi.fn(async () => true),
  outcome: () => 'ack' as const,
});

it('retrieves an acknowledged write without inventing evidence or persisting arguments', async () => {
  const calls = hooks();
  const first = await new ReceiptJournal(dir).execute(key, payload, calls);
  expect(first.receipt).toMatchObject({ state: 'dispatched', verified: false });
  const reopened = new ReceiptJournal(dir);
  expect((await reopened.execute(key, { do: 'fill', value: payload.value }, calls)).receipt).toEqual(first.receipt);
  await expect(reopened.execute(key, { ...payload, value: 'changed' }, calls)).rejects.toThrow('CONFLICT');
  expect(calls.dispatch).toHaveBeenCalledTimes(1);
  for (const file of readdirSync(dir)) expect(readFileSync(join(dir, file), 'utf8')).not.toMatch(/sensitive|private-session/);
});

it.each([false, true])('recovers a crash with dispatch marker = %s without sending again', async sent => {
  const attempt = new ReceiptJournal(dir).prepare(key, payload);
  if (!attempt.fresh) throw new Error('not fresh');
  attempt.append('approved');
  attempt.append('ready');
  if (sent) attempt.append('dispatched');
  const calls = hooks();
  for (let i = 0; i < 2; i++) {
    const { receipt } = await new ReceiptJournal(dir).execute(key, payload, calls);
    expect(receipt).toMatchObject(sent ? { state: 'effect_unknown', error: 'EFFECT_UNKNOWN' } : { state: 'ready' });
  }
  expect(calls.dispatch).not.toHaveBeenCalled();
});

it('records a positive verification only with evidence', async () => {
  const result = await new ReceiptJournal(dir).execute(key, payload, { ...hooks(), outcome: () => ({ evidence: 'postcondition' }) });
  expect(result.receipt).toMatchObject({ verified: true, state: 'verified' });
});

it('releases a revoked approval even if the prompt never answers', async () => {
  const controller = new AbortController(), calls = hooks();
  const pending = new ReceiptJournal(dir).execute(key, payload, {
    ...calls, signal: controller.signal, approve: () => new Promise<boolean>(() => {}),
  });
  controller.abort();
  expect((await pending).receipt.state).toBe('cancelled');
  expect(calls.dispatch).not.toHaveBeenCalled();
});

it('gives another owner the next slot before a queued second write', async () => {
  const runner = new JobRunner(1), order: string[] = [];
  let release!: () => void;
  const start = (ownerId: string, label: string) => runner.submit({ ownerId }, {
    next: (_, receipt) => receipt ? { type: 'done', result: true } : {
      type: 'command', async execute() {
        order.push(label);
        if (label === 'a1') await new Promise<void>(resolve => { release = resolve; });
        return true;
      },
    },
  }, {});
  start('a', 'a1');
  start('a', 'a2');
  await Promise.resolve();
  start('b', 'b1');
  release();
  await vi.waitFor(() => expect(order).toEqual(['a1', 'b1', 'a2']));
});

it('blocks revocation while awaiting approval at the bridge', async () => {
  const ctx = createAgentToolContext(dir);
  const controller = new AbortController();
  const call = vi.fn(async () => ({ ok: true as const, result: true }));
  let approve!: (ok: boolean) => void;
  const scope: ActionScope = { ...key, ownerId: 'owner', mode: 'interactive', revision: 1,
    approve: () => new Promise(resolve => { approve = resolve; }) };
  const pending = runAgentTool(ctx, 'browsen_act', { tabId: 1, step: payload }, call, controller.signal, 'interactive', undefined, scope);
  await Promise.resolve();
  controller.abort();
  approve(true);
  expect(await pending).toEqual({ ok: false, error: 'CANCELLED' });
  expect(call).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(readdirSync(join(dir, 'action-receipts')).map(file =>
    JSON.parse(readFileSync(join(dir, 'action-receipts', file), 'utf8')).state)).toContain('cancelled'));
});

it('does not resend after the bridge loses the acknowledgement', async () => {
  const ctx = createAgentToolContext(dir);
  const call = vi.fn(async () => ({ ok: false as const, error: 'EXEC_TIMEOUT' }));
  const scope: ActionScope = { ...key, ownerId: 'owner', mode: 'interactive', revision: 1 };
  const attempt = () => runAgentTool(ctx, 'browsen_act', { tabId: 1, step: payload }, call,
    undefined, 'interactive', undefined, scope);
  expect(await attempt()).toEqual({ ok: false, error: 'EFFECT_UNKNOWN' });
  expect(await attempt()).toEqual({ ok: false, error: 'EFFECT_UNKNOWN' });
  expect(call).toHaveBeenCalledTimes(1);
});

it('waits by version, enforces CAS and isolates owners for every operation', async () => {
  const runner = new JobRunner();
  const a = { ownerId: 'a' }, b = { ownerId: 'b' };
  const initial = runner.submit(a, { next: state => state.done
    ? { type: 'done', result: 42 } : { type: 'wait' } }, { done: false });
  const id = initial.jobId;
  const waiting = await runner.wait(a, id, { afterVersion: initial.version });
  expect(waiting.status).toBe('waiting');
  await expect(runner.wait(b, id)).rejects.toThrow('JOB_NOT_FOUND');
  expect(() => runner.cancel(b, id)).toThrow('JOB_NOT_FOUND');
  expect(() => runner.revise(b, id, waiting.version, {})).toThrow('JOB_NOT_FOUND');
  expect(() => runner.revise(a, id, initial.version, {})).toThrow('CONFLICT');
  const revised = runner.revise(a, id, waiting.version, { done: true });
  expect(await runner.wait(a, id, { afterVersion: revised.version })).toMatchObject({ status: 'done', result: 42 });
});

it('cancels a reservation immediately and expires the snapshot', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const runner = new JobRunner(), ctx = { ownerId: 'a' };
  let signal: AbortSignal | undefined;
  const { jobId } = runner.submit(ctx, { next: () => ({ type: 'command', execute: r => {
    signal = r.signal;
    return new Promise(resolve => r.signal.addEventListener('abort', resolve));
  } }) }, {});
  await Promise.resolve();
  expect(runner.cancel(ctx, jobId).status).toBe('cancelled');
  expect(signal?.aborted).toBe(true);
  await vi.advanceTimersByTimeAsync(300_000);
  await expect(runner.wait(ctx, jobId)).rejects.toThrow('JOB_NOT_FOUND');
});
