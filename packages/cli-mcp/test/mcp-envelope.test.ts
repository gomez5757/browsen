import { expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { z } from 'zod';
import { createMcpServer } from '../src/mcp-server.js';

// The previous RPC schemas are an independent oracle for the dependency-free envelope checks.
const requestId = z.union([z.string(), z.int()]);
const request = z.looseObject({ jsonrpc: z.literal('2.0'), id: requestId.optional(), method: z.string(),
  params: z.record(z.string(), z.unknown()).optional() });
const initialize = z.object({ protocolVersion: z.string(), capabilities: z.record(z.string(), z.unknown()),
  clientInfo: z.object({ name: z.string(), version: z.string() }) });
const call = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional(),
  _meta: z.object({ progressToken: z.union([z.string(), z.number()]).optional() }).optional() });

const value = fc.oneof(fc.jsonValue(), fc.constant(undefined));

it.each(['disconnect', 'notification'])('cancels a call during lazy validator loading on %s', async cancellation => {
  vi.resetModules();
  const { createMcpServer } = await import('../src/mcp-server.js');
  const execute = vi.fn();
  const server = createMcpServer('strict_read', { execute });
  await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  } }));
  await server.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  const pending = server.handleLine('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"browsen_tabs"}}');
  if (cancellation === 'disconnect') server.cancelAll();
  else await server.handleLine('{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}');
  expect(await pending).toBeUndefined();
  expect(execute).not.toHaveBeenCalled();
});

it('reserves the active request limit before loading tool validators', async () => {
  vi.resetModules();
  const { createMcpServer } = await import('../src/mcp-server.js');
  const execute = vi.fn();
  const server = createMcpServer('strict_read', { execute });
  await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  } }));
  await server.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  const pending = Array.from({ length: 17 }, (_, index) => server.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: index + 10, method: 'tools/call', params: { name: 'browsen_tabs' },
  })));
  server.cancelAll();
  const replies = await Promise.all(pending);
  expect(replies.slice(0, 16)).toEqual(Array(16).fill(undefined));
  expect(replies[16]).toMatchObject({ id: 26, error: { code: -32000, message: 'Too many active requests' } });
  expect(execute).not.toHaveBeenCalled();
});

it('matches the previous request and initialize validators on JSON values', async () => {
  await fc.assert(fc.asyncProperty(value, value, value, value, async (id, params, protocolVersion, clientInfo) => {
    for (const candidate of [
      { jsonrpc: '2.0', id, method: 'ping', params },
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: params, clientInfo } },
      { jsonrpc: '2.0', id: 1, method: 'initialize', params },
    ]) {
      const line = JSON.stringify(candidate);
      const parsed = request.safeParse(JSON.parse(line));
      const reply = await createMcpServer().handleLine(line);
      if (!parsed.success) expect(reply).toMatchObject({ error: { code: -32600 } });
      else if (parsed.data.id === undefined) expect(reply).toBeUndefined();
      else if (parsed.data.method === 'initialize' && !initialize.safeParse(parsed.data.params).success) {
        expect(reply).toMatchObject({ id: parsed.data.id, error: { code: -32602 } });
      } else expect(reply).toMatchObject({ id: parsed.data.id, result: expect.any(Object) });
    }
  }), { seed: 71492, numRuns: 250 });
});

it('matches the previous tool envelope validator before tool lookup', async () => {
  const server = createMcpServer();
  await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' },
  } }));
  await server.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  await fc.assert(fc.asyncProperty(value, value, value, async (name, args, meta) => {
    const params = JSON.parse(JSON.stringify({ name, arguments: args, _meta: meta }));
    const parsed = call.safeParse(params);
    const reply = await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params }));
    expect(reply).toMatchObject({ error: { code: -32602,
      message: parsed.success ? 'Tool unavailable in the active authority mode' : 'Invalid tool parameters' } });
  }), { seed: 18421, numRuns: 350 });
});

it('keeps numeric-token checks for rounding, underflow, escaped IDs and exponent notation', async () => {
  const server = createMcpServer();
  for (const token of ['1.0000000000000001', '1e-999', '9007199254740991.1', '1e999', '9007199254740993']) {
    expect(await server.handleLine(`{"jsonrpc":"2.0","i\\u0064":${token},"method":"ping"}`))
      .toMatchObject({ id: null, error: { code: -32600 } });
  }
  for (const token of ['0', '-0', '2.0', '2e1', '90071992547409910e-1']) {
    expect(await server.handleLine(`{"jsonrpc":"2.0","id":${token},"method":"ping"}`))
      .toMatchObject({ id: Number(token), result: {} });
  }
  expect(await server.handleLine('{"jsonrpc":"2.0","id":1,"method":"ping","params":{"text":"2e and 1.5"}}'))
    .toMatchObject({ id: 1, result: {} });
});
