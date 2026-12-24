import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { createMcpServer } from '../src/mcp-server.js';
import { findTool } from '../src/tools.js';
// @ts-expect-error Standalone benchmark has no declarations.
import { initialize, initialized, listTools, measureCatalog } from '../../../scripts/bench/catalog-budget.mjs';

const steps = [{ do: 'tree' }];
const schema = (name: string) => findTool('interactive', name)!.spec[1];

it('preserves legacy calls without adding defaults', () => {
  for (const name of ['browsen_timings', 'browsen_diagnostics', 'browsen_run']) {
    const args = name === 'browsen_run' ? { tabId: 7, steps } : { tabId: 7 };
    expect(schema(name).parse(args)).toStrictEqual(args);
  }
});

it('rejects unsupported Firefox options before dispatch and forwards extension capability failures', async () => {
  const execute = vi.fn(async () => ({ ok: false, error: 'UNSUPPORTED_CAPABILITY' }));
  const server = createMcpServer('interactive', { execute });
  for (const req of [initialize, initialized]) await server.handleLine(JSON.stringify(req));
  const call = (name: string, args: object) => server.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: { tabId: 7, ...args } },
  }));
  for (const [name, options] of [
    ['browsen_timings', { memory: true }], ['browsen_timings', { audit: true }],
    ['browsen_diagnostics', { coverage: true }], ['browsen_run', { steps, profile: { coverage: true } }],
  ] as const) {
    expect(await call(name, { browser: 'firefox', ...options })).toMatchObject({
      result: { isError: true, content: [{ text: expect.stringContaining('UNSUPPORTED_CAPABILITY') }] },
    });
  }
  expect(execute).not.toHaveBeenCalled();
  expect(await call('browsen_timings', { memory: true })).toMatchObject({
    result: { isError: true, content: [{ text: expect.stringContaining('UNSUPPORTED_CAPABILITY') }] },
  });
  expect(execute).toHaveBeenCalledOnce();
});

it.each(['interactive', 'strict_read'] as const)('keeps the %s tool set and budgets', async mode => {
  const names = ('tabs spaces tree read timings accessibility screenshot diagnostics snapshot state_peek ' +
    'extract_table extract_fields query page_cursor reconcile_preview wait_settled network' +
    (mode === 'strict_read' ? '' : ' webmcp storage collect open run space_close tab_close act batch_act ' +
      'fetch_in_session handover download_watch upload_local recipe_run')).split(' ').map(s => 'browsen_' + s);
  for (const catalogMode of ['normal', 'compact'] as const) for (const batchRead of [false, true]) {
    const server = createMcpServer(mode, { execute: vi.fn(), batchRead }, undefined, { catalogMode });
    for (const req of [initialize, initialized]) await server.handleLine(JSON.stringify(req));
    const { result } = await server.handleLine(JSON.stringify(listTools)) as {
      result: { tools: { name: string; inputSchema: unknown }[] };
    };
    expect(result.tools.map(t => t.name).sort()).toEqual(names.sort());
    const report = measureCatalog(result, mode);
    expect(report.tokens).toBeLessThanOrEqual(catalogMode === 'compact' ? report.budget.compact : report.budget.target);
    const props = (name: string) => result.tools.find(t => t.name === name)?.inputSchema;
    const bool = { type: 'boolean' };
    expect(props('browsen_timings')).toMatchObject({ properties: { memory: bool, audit: bool } });
    expect(props('browsen_diagnostics')).toMatchObject({ properties: { coverage: bool } });
    if (mode === 'interactive') expect(props('browsen_run')).toMatchObject({
      properties: { profile: { properties: { coverage: bool } } },
    });
  }
});

it('parses the actual performance examples without dropping options', () => {
  const doc = readFileSync(new URL('../../../docs/agent-tools.md', import.meta.url), 'utf8');
  const calls = JSON.parse(doc.split('## Performance examples')[1]!.split('```json')[1]!.split('```')[0]!) as
    { name: string; arguments: object }[];
  expect(calls.map(c => c.name)).toEqual(['browsen_run', 'browsen_run', 'browsen_network', 'browsen_diagnostics', 'browsen_timings']);
  for (const call of calls) expect(schema(call.name).parse(call.arguments)).toStrictEqual(call.arguments);
});
