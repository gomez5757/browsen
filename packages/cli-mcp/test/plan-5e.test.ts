import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { connectBridge } from '@browsen/native-host';
import { PROTOCOL_VERSION } from '@browsen/core-protocol';
import { compileWindowsHelper } from '../../native-host/src/windows.js';
import { startDaemon } from '../../relay-bridge/src/daemon.js';
import { createAgentToolContext, runAgentTool, type ActionScope } from '../../relay-bridge/src/agent-tools.js';
import { ownershipHandshake } from '../src/agent-space.js';
import { createMcpServer } from '../src/mcp-server.js';
import { exec } from '../src/run.js';
import { requestBridge } from '../src/bridge.js';
// @ts-expect-error The benchmark is a standalone JS script without declarations.
import { initialize, initialized, listTools, measureCatalog } from '../../../scripts/bench/catalog-budget.mjs';

vi.mock('../src/bridge.js', () => ({ requestBridge: vi.fn() }));

async function ready(server: ReturnType<typeof createMcpServer>, compact = false) {
  await server.handleLine(JSON.stringify({ ...initialize, params: { ...initialize.params,
    ...(compact && { catalogMode: 'compact' }) } }));
  await server.handleLine(JSON.stringify(initialized));
  return server;
}

it.each(['interactive', 'strict_read'] as const)('keeps names and budgets for %s', async mode => {
  const names = ('tabs spaces tree read timings accessibility screenshot diagnostics snapshot state_peek ' +
    'extract_table extract_fields query page_cursor reconcile_preview wait_settled' +
    (mode === 'interactive' ? ' webmcp storage collect open run network space_close tab_close act batch_act ' +
      'fetch_in_session handover download_watch upload_local recipe_run' : ' network')).split(' ').map(s => 'browsen_' + s);
  for (const compact of [false, true]) for (const batchRead of [false, true]) {
    const server = await ready(createMcpServer(mode, { batchRead, execute: vi.fn() }, undefined, { catalogMode: 'normal' }), compact);
    const reply = await server.handleLine(JSON.stringify(listTools)) as { result: { tools: { name: string }[] } };
    expect(reply.result.tools.map(tool => tool.name)).toEqual(names);
    const report = measureCatalog(reply.result, mode);
    expect(report.tokens).toBeLessThanOrEqual(compact ? report.budget.compact : report.budget.target);
  }
});

it.each(['panic', 'epoch'])('rejects a stale eval after permission lookup (%s)', async change => {
  const scope: ActionScope = { ownerId: 'owner', sessionId: 's', jobId: 'j', actionId: 'a',
    revision: 1, mode: 'interactive', modeEpoch: 1 };
  const calls: string[] = [];
  const reply = await runAgentTool(createAgentToolContext(), 'browsen_run',
    { tabId: 7, steps: [{ do: 'eval', code: '1' }] }, async action => {
      calls.push(action);
      if (change === 'panic') scope.panicLatched = true;
      else scope.modeEpoch = 2;
      return { ok: true, result: { level: 'no_ask' } };
    }, undefined, 'interactive', undefined, scope);
  expect(calls).toEqual(['permissions.get']);
  expect(reply).toEqual({ ok: false, error: change === 'panic' ? 'PANIC_ACTIVE' : 'CANCELLED' });
});

it('dispatches panic via the dedicated module', async () => {
  const main = vi.fn();
  vi.doMock('../src/panic.js', () => ({ main }));
  const previous = process.argv;
  try {
    process.argv = ['node', 'browsen', 'panic', '--status'];
    await import('../src/bin.js');
    expect(main).toHaveBeenCalledWith(['--status']);
  } finally {
    process.argv = previous;
    vi.doUnmock('../src/panic.js');
  }
});

it('checks CLI, MCP, recipes and raw daemon eval at all four levels before any effects', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-5e-'));
  const options = { root: join(dir, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(dir, 'bridge.exe') : '' };
  vi.stubEnv('BROWSEN_DATA_DIR', join(dir, 'data'));
  vi.stubEnv('BROWSEN_RECIPES_DIR', join(dir, 'recipes'));
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon(options);
    try {
      const ext = await connectBridge({ ...options, role: 'extension', mode: 'interactive' });
      const cli = await connectBridge({ ...options, role: 'cli', mode: 'interactive' });
      await ext.send({ minVersion: PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities: { features: [], security: [] } });
      await cli.send(ownershipHandshake);
      expect((await ext.messages.next()).value.ok).toBe(true);
      expect((await cli.messages.next()).value.ok).toBe(true);
      const ids = { connectionId: randomUUID(), panicId: '' };
      await ext.send({ type: 'extension:hello', ...ids });
      await ext.messages.next();
      let level = 'read_only';
      const effects: string[] = [];
      const url = 'https://portal.example.test/';
      const responder = (async () => {
        for await (const raw of ext.messages) {
          const req = raw as { action?: string; requestId: string };
          if (!req.action) continue;
          if (req.action !== 'permissions.get') effects.push(req.action);
          const result = req.action === 'permissions.get' ? { level } :
            req.action === 'tabs.open' ? { id: 7, url } : { ok: true, results: [{ ok: true }] };
          await ext.send({ type: 'extension:exec-result', ...ids, requestId: req.requestId, ok: true, result });
          if (req.action === 'tabs.list') break;
        }
      })();
      const send = async (command: object) => {
        await cli.send({ mode: 'interactive', requestId: randomUUID(), ...command });
        const reply = (await cli.messages.next()).value;
        if (!reply.ok) throw new Error(reply.error);
        return reply.result;
      };
      vi.mocked(requestBridge).mockImplementation(send);
      await send({ type: 'cli:exec', action: 'tabs.open', args: { url } });
      const server = await ready(createMcpServer('interactive', {
        execute: (name, args) => send({ type: 'cli:tool', name, arguments: args }),
      }));
      const step = { do: 'eval', code: '1+1' };
      const args = { tabId: 7, code: step.code, expectedOrigin: new URL(url).origin };
      const file = join(dir, 'input.json');
      await writeFile(file, JSON.stringify(args));
      const steps = [{ do: 'tree' }, step];
      const run = (input: object) => send({ type: 'cli:tool', name: 'browsen_run', arguments: { tabId: 7, ...input } });
      for (level of ['read_only', 'ask_all', 'ask_sensitive', 'no_ask']) {
        for (const invoke of [
          () => exec(['tab.eval', file, '--interactive']),
          () => server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call',
            params: { name: 'browsen_run', arguments: { tabId: 7, steps } } })),
          () => send({ type: 'cli:tool', name: 'browsen_recipe_run', arguments: { recipe: { url, steps } } }),
          () => send({ type: 'cli:exec', action: 'tab.eval', args }),
          () => run({ flow: [{ do: 'tree' }, { do: 'if', condition: true,
            then: [{ do: 'loop', times: 1, steps: [step] }] }] }),
        ]) {
          effects.length = 0;
          const result = await invoke().catch((err: Error) => err.message);
          if (level === 'no_ask') {
            expect(effects, JSON.stringify(result)).toContain('tab.run');
          } else {
            expect(JSON.stringify(result)).toContain('EVAL_REQUIRES_NO_ASK');
            expect(effects).toEqual([]);
          }
        }
      }
      effects.length = 0;
      for (const input of [{ steps: [steps[0], { ...step, extra: true }] },
        { steps: [steps[0], { ...step, __daemon: true }] },
        { flow: [steps[0], { do: 'if', condition: false, then: [step], extra: true }] },
        { flow: [steps[0], { do: 'if', condition: false, then: [{ ...step, extra: true }] }] }]) {
        await expect(run(input)).rejects.toThrow('INVALID_REQUEST');
      }
      expect(effects).toEqual([]);
      await send({ type: 'cli:exec', action: 'tabs.list', args: {} });
      await responder;
      cli.close();
      ext.close();
    } finally { await daemon.close(); }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
}, 30_000);
