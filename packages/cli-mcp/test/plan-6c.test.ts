import { expect, it, vi } from 'vitest';
import { createAgentToolContext, runAgentTool, type CallExtension } from '../../relay-bridge/src/agent-tools.js';
import { findTool, listTools } from '../src/tools.js';
// @ts-expect-error Standalone JS benchmark without declarations.
import { measureCatalog } from '../../../scripts/bench/catalog-budget.mjs';

const profile = { cpuRate: 4, network: { latencyMs: 30, downBps: 100, upBps: 50 } };
const run = { tabId: 1, steps: [{ do: 'tree' }], emulate: profile };
const phases = { queueMs: null, dnsMs: 1, connectMs: 2, tlsMs: null, sendMs: 1,
  ttfbMs: 6, downloadMs: 7, estimated: false, incomplete: true };

it('allows only passive waterfall reads and rejects active emulation before dispatch', async () => {
  const ctx = createAgentToolContext(undefined, 'owner');
  const call = vi.fn<CallExtension>();
  const net = ctx.network!;
  const { networkId } = net.add([{ url: 'https://example.org/', method: 'GET' }]);
  const waterfall = vi.fn(() => ({ total: 1, slowest: ['r1'],
    requests: [{ id: 'r1', ...phases, body: 'private' }] }));
  Object.assign(net, { waterfall });
  const args = { networkId, view: 'waterfall' };
  const schema = findTool('strict_read', 'browsen_network')!.spec[1];
  expect(schema.safeParse(args).success).toBe(true);
  expect(await runAgentTool(ctx, 'browsen_network', args, call, undefined, 'strict_read'))
    .toEqual({ ok: true, result: { captureId: networkId, total: 1, slowest: ['r1'], requests: [{ id: 'r1', ...phases }] } });
  expect(waterfall).toHaveBeenCalledWith(networkId, { offset: 0 });
  for (const extra of [{ har: true }, { id: 'r1' }, { emulate: profile }]) {
    expect(schema.safeParse({ ...args, ...extra }).success).toBe(false);
    expect(await runAgentTool(ctx, 'browsen_network', { ...args, ...extra }, call, undefined, 'strict_read'))
      .toMatchObject({ ok: false });
  }
  expect(await runAgentTool(ctx, 'browsen_network', { networkId }, call, undefined, 'strict_read'))
    .toEqual({ ok: false, error: 'ACTION_NOT_ALLOWED' });
  expect(findTool('strict_read', 'browsen_run')).toBeUndefined();
  expect(findTool('strict_read', 'browsen_screenshot')!.spec[1].safeParse({ tabId: 1, emulate: profile }).success).toBe(false);
  expect(await runAgentTool(ctx, 'browsen_run', run, call, undefined, 'strict_read'))
    .toEqual({ ok: false, error: 'ACTION_NOT_ALLOWED' });
  expect(call).not.toHaveBeenCalled();
});

it('rejects another owner’s capture and cursor', async () => {
  const first = createAgentToolContext(undefined, 'first');
  const second = createAgentToolContext(undefined, 'second');
  const entries = [{ method: 'GET', url: 'https://example.org/' }];
  const captureId = first.network!.add(entries).networkId;
  const networkId = second.network!.add(entries).networkId;
  for (const args of [{ captureId }, { networkId, cursor: captureId + ':50' }]) {
    expect(await runAgentTool(second, 'browsen_network', { ...args, view: 'waterfall' }, vi.fn(), undefined, 'strict_read'))
      .toEqual({ ok: false, error: 'NETWORK_NOT_FOUND' });
  }
});

it('requires both advertised CDP methods before running a custom profile', async () => {
  const ctx = createAgentToolContext(undefined, 'owner');
  const schema = findTool('interactive', 'browsen_run')!.spec[1];
  expect(schema.parse(run)).toMatchObject(run);
  const capture = { full: true, diagnostic: true };
  expect(schema.parse({ ...run, capture })).toMatchObject({ capture });
  expect(schema.safeParse({ ...run, emulate: { cpuRate: 3 } }).success).toBe(false);
  const cpu = 'Emulation.setCPUThrottlingRate', net = 'Network.emulateNetworkConditions';
  for (const result of [{}, { methods: [net] }, { methods: [cpu] }]) {
    const call = vi.fn<CallExtension>().mockResolvedValue({ ok: true, result });
    expect(await runAgentTool(ctx, 'browsen_run', run, call, undefined, 'interactive'))
      .toEqual({ ok: false, error: 'UNSUPPORTED_CAPABILITY' });
    expect(call).toHaveBeenCalledExactlyOnceWith('permissions.get', {});
  }
  const call = vi.fn<CallExtension>().mockResolvedValueOnce({ ok: true, result: { methods: [net, cpu] } })
    .mockResolvedValueOnce({ ok: true, result: null });
  await runAgentTool(ctx, 'browsen_run', run, call, undefined, 'interactive');
  expect(call).toHaveBeenLastCalledWith('tab.run', run);
});

it.each(['interactive', 'strict_read'] as const)('keeps existing names and both budgets for %s', mode => {
  const names = ('tabs spaces tree read timings accessibility screenshot diagnostics snapshot state_peek ' +
    'extract_table extract_fields query page_cursor reconcile_preview wait_settled ' +
    (mode === 'strict_read' ? 'network' : 'webmcp storage collect open run network space_close tab_close act ' +
      'batch_act fetch_in_session handover download_watch upload_local recipe_run')).split(' ').map(s => 'browsen_' + s);
  for (const kind of ['normal', 'compact'] as const) {
    const tools = listTools(mode, kind);
    expect(tools.map(t => t.name)).toEqual(names);
    expect(tools.find(t => t.name === 'browsen_network')!.inputSchema)
      .toMatchObject({ properties: { view: { const: 'waterfall' } } });
    expect(JSON.stringify(tools).includes('"emulate"')).toBe(mode === 'interactive');
    const report = measureCatalog({ tools }, mode);
    expect(report.tokens).toBeLessThanOrEqual(kind === 'compact' ? report.budget.compact : report.budget.target);
  }
});
