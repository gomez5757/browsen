import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { sessionSpace } from '../src/agent-space.js';
import { createMcpServer } from '../src/mcp-server.js';
import { findTool } from '../src/tools.js';

let dir = '';
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

it('gives the first session "agente", a concurrent one "agente 2", and reuses a slot whose owner is gone', () => {
  dir = mkdtempSync(join(tmpdir(), 'browsen-space-'));
  // Nothing is claimed until the space is first needed.
  const first = sessionSpace(dir);
  expect(readdirSync(dir)).toEqual([]);
  expect(first()).toBe('agente');
  expect(first()).toBe('agente');
  expect(readFileSync(join(dir, '1.lock'), 'utf8')).toBe(String(process.pid));

  // Slot 1 is held by a live process (this one), so the next session takes slot 2.
  expect(sessionSpace(dir)()).toBe('agente 2');

  // A lock left by a process that no longer exists is taken over.
  writeFileSync(join(dir, '3.lock'), '2147483646');
  expect(sessionSpace(dir)()).toBe('agente 3');
  expect(readFileSync(join(dir, '3.lock'), 'utf8')).toBe(String(process.pid));
});

it('fills in the session space for open, close and recipe runs, and keeps a space the agent named', async () => {
  const execute = vi.fn().mockResolvedValue({ id: 1, space: 'agente 2' });
  const server = createMcpServer('interactive', { execute }, () => 'agente 2');
  let id = 0;
  const rpc = (method: string, params?: unknown) => server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }));
  await rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  await server.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  const call = (name: string, args: object) => rpc('tools/call', { name, arguments: args });
  const sent = () => execute.mock.lastCall?.[1];

  // The space is in the reply because it is not the one the agent asked for: that is how it learns its name.
  expect(await call('browsen_open', { url: 'https://a.test/' })).toMatchObject({
    result: { content: [{ text: JSON.stringify({ id: 1, space: 'agente 2' }) }] },
  });
  expect(sent()).toEqual({ url: 'https://a.test/', space: 'agente 2' });
  await call('browsen_open', { url: 'https://a.test/', space: ' agente ' });
  expect(sent()).toEqual({ url: 'https://a.test/', space: 'agente 2' });
  await call('browsen_open', { url: 'https://a.test/', space: 'compras' });
  expect(sent()).toEqual({ url: 'https://a.test/', space: 'compras' });
  await call('browsen_space_close', {});
  expect(sent()).toEqual({ space: 'agente 2' });
  await call('browsen_recipe_run', { recipeId: 'pedido' });
  expect(sent()).toEqual({ recipeId: 'pedido', space: 'agente 2' });
  // Listing recipes or polling a job has no space.
  await call('browsen_recipe_run', {});
  expect(sent()).toEqual({});
});

it('accepts a role-only find, reads nameContains as a partial name and drops unknown keys', () => {
  const run = findTool('interactive', 'browsen_run')!.spec[1];
  const parsed = run.parse({ tabId: 1, steps: [
    { do: 'fill', find: { role: 'searchbox' }, value: 'playwright' },
    { do: 'read', find: { role: 'heading', nameContains: 'playwright', level: 1 } },
    { do: 'tree', scope: 'e5', filter: 'Required' },
  ] }) as { steps: object[] };
  expect(parsed.steps).toEqual([
    { do: 'fill', find: { role: 'searchbox' }, value: 'playwright' },
    { do: 'read', find: { role: 'heading', name: 'playwright', exact: false } },
    { do: 'tree', scope: 'e5', filter: 'Required' },
  ]);
  expect(() => run.parse({ tabId: 1, steps: [{ do: 'click', find: {} }] })).toThrow();
});
