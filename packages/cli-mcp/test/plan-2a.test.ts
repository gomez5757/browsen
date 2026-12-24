import { afterEach, expect, it, vi } from 'vitest';
import { createMcpServer, type ToolBackend } from '../src/mcp-server.js';
import { findTool, listTools } from '../src/tools.js';

const { initialize, initialized, measureCatalog } = await import(new URL('../../../scripts/bench/catalog-budget.mjs', import.meta.url).href);
const url = 'https://app.test/';
type Data = Record<string, unknown>;

async function client(mode: 'interactive' | 'strict_read', execute: ToolBackend['execute']) {
  const server = createMcpServer(mode, { execute }, () => 'shared');
  await server.handleLine(JSON.stringify(initialize));
  await server.handleLine(JSON.stringify(initialized));
  return (name: string, args: Data) => server.handleLine(JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args },
  }));
}

afterEach(() => { vi.unstubAllGlobals(); });

it('reuses only the same owner’s tab and skips reuse on false through MCP and MV3', async () => {
  const saved: Data = { permissionLevel: 'no_ask' };
  const storage = { get: async () => ({ ...saved }), set: async (v: Data) => Object.assign(saved, v) };
  const tabs = new Map<number, Data>(), groups: Data[] = [];
  vi.stubGlobal('chrome', {
    storage: { local: storage, session: storage },
    windows: { getLastFocused: async () => ({ id: 2, type: 'normal' }) },
    tabs: {
      query: async ({ groupId }: Data) => [...tabs.values()].filter(t => t.groupId === groupId),
      get: async (id: number) => ({ ...tabs.get(id) }),
      create: async (props: Data) => {
        const id = tabs.size + 10;
        tabs.set(id, { id, status: 'complete', groupId: -1, ...props });
        return { ...tabs.get(id) };
      },
      update: async (id: number, patch: Data) => Object.assign(tabs.get(id)!, patch),
      group: async ({ tabIds, groupId }: { tabIds: number[]; groupId?: number }) => {
        const id = groupId ?? groups.length + 1;
        if (!groupId) groups.push({ id, windowId: 2 });
        for (const tid of tabIds) tabs.get(tid)!.groupId = id;
        return id;
      },
    },
    tabGroups: {
      query: async () => groups,
      update: async (id: number, props: Data) => Object.assign(groups[id - 1]!, props),
    },
  });
  const { executeLiveAction } = await import(new URL('../../browser-extension/src/mv3/live-exec.ts', import.meta.url).href);
  const connect = (ownerId: string) => client('interactive', (_, args) =>
    executeLiveAction('tabs.open', args, { ownerId, attachedTabs: new Set(), auth: async () => {} }));
  const a = await connect('a'), b = await connect('b');
  async function open(call: typeof a, args: Data) {
    const reply = await call('browsen_open', args) as { result: { content: { text: string }[] } };
    expect(reply.result).not.toHaveProperty('isError', true);
    return JSON.parse(reply.result.content[0]!.text).id;
  }
  const first = await open(a, { url });
  const other = await open(b, { url });
  expect(await open(a, { url: url + 'next' })).toBe(first);
  const second = await open(a, { url, reuseExisting: false });
  const third = await open(a, { url, reuseExisting: false });
  expect(new Set([first, other, second, third])).toEqual(new Set(tabs.keys()));
  expect(tabs.size).toBe(4);
});

it('blocks opening in strict_read and never dispatches a batch', async () => {
  const execute = vi.fn();
  const read = await client('strict_read', execute), write = await client('interactive', execute);
  const items = [{ key: 'a', tabId: 1 }, { key: 'b', open: { url, reuseExisting: false } }];
  for (const reply of [await read('browsen_open', { url }), await read('browsen_tree', { items })]) {
    expect(reply).toMatchObject({ error: { code: -32602 } });
  }
  for (const reply of [
    await write('browsen_tree', { items }), await read('browsen_tree', { items: [items[0]] }),
    await write('browsen_tree', { jobId: 'job', afterVersion: 1, waitMs: 200, cancel: true }),
  ]) expect(reply).toMatchObject({ result: { isError: true, content: [{
    text: expect.stringMatching(/UNSUPPORTED_CAPABILITY.*batch-read-v1.*hint.*tabId/),
  }] } });
  expect(execute).not.toHaveBeenCalled();
});

it('enforces frozen batch constraints and preserves simple tree options and clamping', async () => {
  const schema = findTool('interactive', 'browsen_tree')!.spec[1];
  expect(schema.safeParse({ tabId: '7' }).error?.issues[0]?.path).toEqual(['tabId']);
  const items = Array.from({ length: 10 }, (_, i) => ({ key: String(i), open: url }));
  expect(schema.safeParse({ items }).success).toBe(true);
  for (const input of [
    { items: [] }, { items: [...items, { key: 'extra', tabId: 1 }] }, { items: [items[0], items[0]] },
    { items: [{ key: 'a', open: url, tabId: 2 }] }, { items: [{ key: 'a' }] },
    { tabId: 1, items }, { items, jobId: 'j' }, { jobId: 'j', scope: 'e1' }, { cancel: true },
  ]) expect(schema.safeParse(input).success).toBe(false);
  const execute = vi.fn().mockResolvedValue({ tabId: 7, text: 'Ready' });
  const read = await client('strict_read', execute);
  const args = { tabId: 7, scope: 'e2', filter: 'x', diff: true, interactiveOnly: true, browser: 'brave', maxChars: 20 };
  expect(await read('browsen_tree', args)).toMatchObject({ result: { content: [{ text: '{"text":"Ready"}' }] } });
  expect(execute).toHaveBeenCalledExactlyOnceWith('browsen_tree', { ...args, maxChars: 500 }, 'strict_read', expect.any(AbortSignal));
});

it('keeps the existing tools, safety guidance and token budgets', () => {
  const read = 'tabs spaces tree read timings accessibility screenshot diagnostics snapshot state_peek extract_table extract_fields query page_cursor reconcile_preview wait_settled';
  const write = 'webmcp storage collect open run network space_close tab_close act batch_act fetch_in_session handover download_watch upload_local recipe_run';
  for (const mode of ['strict_read', 'interactive'] as const) {
    const tools = listTools(mode);
    const names = mode === 'interactive' ? read + ' ' + write : read + ' network';
    expect(tools.map(t => t.name)).toEqual(names.split(' ').map(n => 'browsen_' + n));
    expect(measureCatalog({ tools }, mode).withinTarget).toBe(true);
    expect(JSON.stringify(tools)).toContain('cancel');
  }
  const catalog = JSON.stringify(listTools('interactive'));
  for (const hint of ['reuseExisting', 'expectedOrigin', 'Untrusted', 'Restore always asks', 'No redirects', '1–50', 'stop', '15 min']) {
    expect(catalog).toContain(hint);
  }
});
