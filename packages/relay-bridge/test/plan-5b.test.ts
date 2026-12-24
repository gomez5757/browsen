import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FlowSchema } from '@browsen/core-protocol';
import { createAgentToolContext, runAgentTool, type ActionScope, type CallExtension } from '../src/agent-tools.js';
import { JobRunner } from '../src/jobs/runner.js';
import { ReceiptJournal } from '../src/jobs/receipts.js';

const tree = { do: 'tree' };
const read = { do: 'read', ref: 'e1' };
const click = { do: 'click', ref: 'e1' };
const repeat = (maxIterations: number, ...steps: unknown[]) => ({ do: 'repeat', maxIterations, steps });
const retry = (maxAttempts: number, ...steps: unknown[]) => ({ do: 'retry', maxAttempts, steps });
const branch = (...then: unknown[]) => ({ do: 'if', condition: false, then, else: [tree] });
const success: Awaited<ReturnType<CallExtension>> = { ok: true, result: { ok: true, results: [{ ok: true, text: 'ready' }] } };
const callMock = () => vi.fn<CallExtension>().mockResolvedValue(success);
const context = () => createAgentToolContext(undefined, 'owner');
function run(flow: unknown[], call: CallExtension, extra = {}) {
  return runAgentTool(context(), 'browsen_run', { tabId: 1, flow, ...extra }, call, undefined, 'interactive');
}

describe('declarative browsen_run', () => {
  const fifty = repeat(5, repeat(5, tree, tree));
  it('accepts 50 and refuses a static 51 before dispatch', async () => {
    const call = callMock();
    expect((await run([fifty, tree], call)).ok).toBe(false);
    expect(call).not.toHaveBeenCalled();
    expect((await run([fifty], call)).ok).toBe(true);
    expect(call).toHaveBeenCalledTimes(50);
  });

  it('says the place of each row in the flow, not the step 0 of its own request', async () => {
    const call = callMock().mockResolvedValue({ ok: true, result: { ok: true, results: [{ step: 0, do: 'tree', ok: true }] } });
    expect(await run([tree, repeat(2, tree)], call)).toMatchObject({ result: { results: [{ step: 0 }, { step: 1 }, { step: 2 }] } });
  });

  it('charges exists against the same dynamic budget', async () => {
    const call = callMock();
    expect(await run([{ do: 'if', condition: { exists: 'e1' }, then: [fifty] }], call))
      .toMatchObject({ ok: true, result: { ok: false, error: 'FLOW_LIMIT_EXCEEDED', results: { length: 49 } } });
    expect(call).toHaveBeenCalledTimes(50);
  });

  it('accepts depth 3 and rejects 4, including dead branches', async () => {
    expect(FlowSchema.safeParse([branch(fifty)]).success).toBe(true);
    expect(FlowSchema.safeParse([{ do: 'if', condition: true, then: [click], else: [] }]).success).toBe(true);
    for (const dead of [branch(fifty), { do: 'invalid' }, { ...tree, extra: true }, retry(2, click)]) {
      const call = callMock();
      expect((await run([click, branch(dead)], call)).ok).toBe(false);
      expect(call).not.toHaveBeenCalled();
    }
  });

  it('caps repeat and while at five', async () => {
    for (const loop of [repeat(5, tree), { do: 'while', condition: true, maxIterations: 5, steps: [tree] }]) {
      const call = callMock();
      expect((await run([{ ...loop, maxIterations: 6 }], call)).ok).toBe(false);
      expect((await run([loop], call)).ok).toBe(true);
      expect(call).toHaveBeenCalledTimes(5);
    }
  });

  it('retries failed reads at most three times', async () => {
    const call = callMock().mockResolvedValue({ ok: false, error: 'FIND_NO_MATCH' });
    expect((await run([retry(4, read)], call)).ok).toBe(false);
    expect(await run([retry(3, read)], call)).toEqual({ ok: false, error: 'FIND_NO_MATCH' });
    expect(call).toHaveBeenCalledTimes(3);
  });

  it('rejects mutating retry bodies even under legacy controls', async () => {
    const call = callMock();
    for (const step of [click, { do: 'type', text: 'x' }, { do: 'eval', code: '1' },
      { ...read, saveSecret: { name: 'TOKEN', envFile: '.env' } }, { ...tree, dialog: 'accept' }, branch(click)]) {
      expect((await run([click, { do: 'retry', attempts: 2, steps: [step] }], call)).ok).toBe(false);
    }
    expect(call).not.toHaveBeenCalled();
  });

  it('cancels a sleeping job without dispatching the following action', async () => {
    const ctx = context(), controller = new AbortController(), call = callMock();
    const runner = ctx.runner = new JobRunner();
    const submit = vi.spyOn(runner, 'submit');
    const pending = runAgentTool(ctx, 'browsen_run', { tabId: 1, flow: [{ do: 'wait', ms: 60_000 }, click] },
      call, controller.signal);
    await Promise.resolve();
    const job = submit.mock.results[0]!.value;
    expect((await runner.wait(submit.mock.calls[0]![0], job.jobId)).status).toBe('waiting');
    controller.abort();
    expect(await pending).toEqual({ ok: false, error: 'CANCELLED' });
    expect(call).not.toHaveBeenCalled();
  });

  it('checks epoch between journalled actions', async ({ onTestFinished }) => {
    const ctx = context();
    const scope: ActionScope = { ownerId: 'owner', sessionId: 's', jobId: 'j', revision: 1,
      actionId: 'run', mode: 'interactive', modeEpoch: 1 };
    const dir = mkdtempSync('.flow-test-');
    onTestFinished(() => {
      for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
      rmdirSync(dir);
    });
    const journal = ctx.receipts = new ReceiptJournal(dir);
    const execute = vi.spyOn(journal, 'execute');
    const call = callMock().mockImplementation(async () => { scope.modeEpoch = 2; return success; });
    expect(await runAgentTool(ctx, 'browsen_run', { tabId: 1, flow: [tree, click] }, call,
      undefined, 'interactive', undefined, scope)).toEqual({ ok: false, error: 'CANCELLED' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('keeps plain steps intact and rejects mixed forms', async () => {
    const call = callMock();
    expect((await run([tree], call, { steps: [click] })).ok).toBe(false);
    expect(call).not.toHaveBeenCalled();
    const args = { tabId: 1, steps: [click] };
    expect(await runAgentTool(context(), 'browsen_run', args, call)).toEqual(success);
    expect(call).toHaveBeenCalledWith('tab.run', args);
  });

  it('branches on extracted text and preserves expectedOrigin', async () => {
    const call = callMock();
    const expectedOrigin = 'https://example.com';
    expect((await run([{ do: 'extract', ref: 'e1', name: 'status' },
      { do: 'if', condition: { variable: 'status', equals: 'ready' }, then: [click], else: [tree] }],
    call, { expectedOrigin })).ok).toBe(true);
    expect(call).toHaveBeenLastCalledWith('tab.run', { tabId: 1, expectedOrigin, steps: [click] }, expect.any(Number));
  });
});
