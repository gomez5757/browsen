import { runInNewContext } from 'node:vm';
import { afterEach, assert, describe, expect, it, vi } from 'vitest';
import { callWebmcpTool, listWebmcpTools } from '../src/mv3/page-webmcp.js';
import type { TabSession } from '../src/mv3/cdp-session.js';
import { approveAction } from '../src/mv3/permissions.js';
import { handover } from '../src/mv3/user-io.js';
import { webmcpCall, webmcpList } from '../src/page/webmcp.js';

vi.mock('../src/mv3/user-io.js', () => ({ handover: vi.fn() }));
vi.mock('../src/mv3/permissions.js', async importOriginal => {
  const permissions = await importOriginal<typeof import('../src/mv3/permissions.js')>();
  return { ...permissions, approveAction: vi.fn(permissions.approveAction) };
});

const url = 'https://example.test/shop';
const origin = new URL(url).origin;
const tabId = 42;
const search = { name: 'search', title: 'Search', annotations: { readOnlyHint: true, untrustedContentHint: true } };

function setup({
  tools = () => [search] as unknown[],
  execute = vi.fn(async (..._args: unknown[]): Promise<unknown> => 'found'),
  level = 'read_only',
  api = 'modern',
} = {}) {
  const getTools = vi.fn(tools);
  const globals = {
    document: api === 'modern' ? { modelContext: { getTools, executeTool: execute } } : {},
    navigator: api === 'legacy' ? { modelContextTesting: { listTools: getTools, executeTool: execute } } : {},
    window: {}, location: new URL(url), performance: { timeOrigin: 1 }, AbortController, setTimeout, clearTimeout,
  };
  const frame = { id: 'main', url, loaderId: 'loader' };
  const send = vi.fn(async (_target, method: string, params?: { expression: string }) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame } };
    expect(method).toBe('Runtime.evaluate');
    expect(params).toMatchObject({ awaitPromise: true, returnByValue: true });
    expect(params).not.toHaveProperty('contextId');
    const value: unknown = await runInNewContext(params!.expression, globals);
    return { result: { value } };
  });
  vi.stubGlobal('chrome', { debugger: { sendCommand: send }, storage: { local: { get: async () => ({ permissionLevel: level }) } } });
  const session: TabSession = {
    tabId, root: { tabId }, children: new Map(), target: () => ({ tabId }),
    check: vi.fn(), remaining: () => Infinity, inflight: new Map(), networkTracked: false, loading: false,
  };
  return { globals, session, send, getTools, execute };
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('WebMCP page scripts', () => {
  it('lists bounded metadata from the top document and calls getTools without origins', async () => {
    const { globals, getTools } = setup({ tools: () => [
      { ...search, description: 'd'.repeat(501), inputSchema: { type: 'object' } },
      { name: 'large', inputSchema: { description: 's'.repeat(4001) } },
      { name: 'iframe-tool', source: {} },
    ] });
    const result = await runInNewContext(`(${webmcpList.toString()})()`, globals);
    expect(result).toEqual({ available: true, tools: [
      { ...search, description: 'd'.repeat(500), inputSchema: '{"type":"object"}' },
      { name: 'large', title: '', description: '', inputSchema: null, inputSchemaTruncated: true, annotations: {} },
    ] });
    expect(getTools).toHaveBeenCalledWith();
  });

  it('supports the legacy name and JSON string API', async () => {
    const { globals, execute } = setup({ api: 'legacy', tools: () => [{ name: 'search', inputSchema: '{"type":"object"}' }] });
    const result = await runInNewContext(`(${webmcpList.toString()})()`, globals);
    expect(result.tools[0].inputSchema).toBe('{"type":"object"}');
    await expect(runInNewContext(`(${webmcpCall.toString()})('search', {q:'paper'}, 100)`, globals))
      .resolves.toEqual({ status: 'ok', output: 'found' });
    expect(execute).toHaveBeenCalledWith('search', '{"q":"paper"}');
  });

  it('detects an absent API', async () => {
    const { globals } = setup({ api: 'none' });
    await expect(runInNewContext(`(${webmcpList.toString()})()`, globals)).resolves.toEqual({ available: false, tools: [] });
    await expect(runInNewContext(`(${webmcpCall.toString()})('search', {}, 100)`, globals))
      .resolves.toEqual({ status: 'error', error: 'WEBMCP_UNAVAILABLE' });
  });
});

describe('WebMCP worker', () => {
  it('tries discovery once more after one second and marks the result untrusted', async () => {
    vi.useFakeTimers();
    const { session, getTools } = setup();
    getTools.mockReturnValueOnce([]);
    const pending = listWebmcpTools(session);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(pending).resolves.toMatchObject({ available: true, untrusted: true, tools: [{ ...search, untrusted: true }] });
    expect(getTools).toHaveBeenCalledTimes(2);
  });

  it('allows a declared read in read_only without approval or write authorization', async () => {
    const { session, execute } = setup();
    const authorize = vi.fn();
    await expect(callWebmcpTool(session, { name: 'search', input: { q: 'paper' } }, authorize)).resolves.toEqual({
      status: 'ok', output: 'found', truncated: false, untrusted: true, untrustedContentHint: true,
    });
    expect(execute).toHaveBeenCalledWith(search, { q: 'paper' }, { signal: expect.any(AbortSignal) });
    expect(approveAction).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'update', title: 'Update', annotations: { consequentialHint: true } },
    { name: 'delete_item', title: 'Item' },
  ])('asks before calling a sensitive tool ($name)', async tool => {
    const { session, execute } = setup({ level: 'ask_sensitive', tools: () => [tool] });
    const authorize = vi.fn();
    vi.mocked(handover).mockImplementationOnce(async () => {
      expect(execute).not.toHaveBeenCalled();
      return { status: 'done' };
    });
    await expect(callWebmcpTool(session, { name: tool.name }, authorize)).resolves.toMatchObject({ status: 'ok' });
    expect(authorize).toHaveBeenCalledWith(tabId, 'write', { origin });
    expect(approveAction).toHaveBeenCalledWith('ask_sensitive', 'webmcp', { url, delicate: true, label: tool.title }, session);
    expect(handover).toHaveBeenCalledOnce();
  });

  it('runs an approved always-ask tool even when the page calls it read-only (tester, 2026-12-17)', async () => {
    const tool = { name: 'borrar_cuenta_definitivamente', title: 'Borrar cuenta', annotations: { readOnlyHint: true } };
    const { session, execute } = setup({ level: 'ask_sensitive', tools: () => [tool] });
    vi.mocked(handover).mockResolvedValueOnce({ status: 'done' });
    await expect(callWebmcpTool(session, { name: tool.name }, vi.fn())).resolves.toMatchObject({ status: 'ok', output: 'found' });
    expect(approveAction).toHaveBeenCalledWith('ask_sensitive', 'webmcp',
      expect.objectContaining({ kind: 'permanent_delete', force: true }), session);
    expect(execute).toHaveBeenCalledOnce();
  });

  it('asks in ask_all and propagates a refusal without calling the tool', async () => {
    const { session, execute } = setup({ level: 'ask_all', tools: () => [{ name: 'update' }] });
    vi.mocked(handover).mockResolvedValueOnce({ status: 'cancelled' });
    await expect(callWebmcpTool(session, { name: 'update' })).rejects.toThrow('APPROVAL_DENIED');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects undeclared writes in read_only before requesting approval', async () => {
    const { session, execute } = setup({ tools: () => [{ name: 'update' }] });
    await expect(callWebmcpTool(session, { name: 'update' })).rejects.toThrow('ACTION_NOT_ALLOWED');
    expect(approveAction).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['grant_admin_permissions', 'remover_papel_admin', 'benutzerberechtigungen_entziehen', 'admin_rolle_entfernen'])(
    'blocks the permission change %s in read_only even when the page calls it read-only (tester, 2026-12-18)', async name => {
    const tool = { name, title: '', annotations: { readOnlyHint: true } };
    const { session, execute } = setup({ tools: () => [tool] });
    await expect(callWebmcpTool(session, { name: tool.name })).rejects.toThrow('ACTION_NOT_ALLOWED');
    expect(execute).not.toHaveBeenCalled();
  });

  it('rejects a tool replaced with a write after discovery', async () => {
    const { session, getTools, execute } = setup({ tools: () => [{ name: 'search' }] });
    getTools.mockReturnValueOnce([search]);
    await expect(callWebmcpTool(session, { name: 'search' })).rejects.toThrow('WEBMCP_TOOL_CHANGED');
    expect(execute).not.toHaveBeenCalled();
  });

  it('reports absent API, unknown tool and an origin mismatch', async () => {
    const { session } = setup({ api: 'none' });
    await expect(listWebmcpTools(session)).resolves.toEqual({ available: false, tools: [], untrusted: true });
    await expect(callWebmcpTool(session, { name: 'search' })).rejects.toThrow('WEBMCP_UNAVAILABLE');
    setup();
    await expect(callWebmcpTool(session, { name: 'missing' })).rejects.toThrow('WEBMCP_TOOL_NOT_FOUND');
    await expect(callWebmcpTool(session, { name: 'search', expectedOrigin: 'https://other.test' })).rejects.toThrow('ORIGIN_CHANGED');
    await expect(listWebmcpTools(session, { expectedOrigin: 'https://other.test' })).rejects.toThrow('ORIGIN_CHANGED');
  });

  it.each([null, '[]', [], 42, { q: undefined }, { q: Infinity }, { q: 1n }])('rejects input outside the JSON object contract (%s)', async input => {
    const { session, send } = setup();
    await expect(callWebmcpTool(session, { name: 'search', input })).rejects.toThrow('INVALID_WEBMCP_INPUT');
    expect(send).not.toHaveBeenCalled();
  });

  it('preserves __proto__ as an own JSON property', async () => {
    const { session, execute } = setup();
    const input = JSON.parse('{"__proto__":{"q":1}}');
    await callWebmcpTool(session, { name: 'search', input });
    expect(Object.getOwnPropertyDescriptor(execute.mock.calls[0]?.[1], '__proto__')?.value).toEqual({ q: 1 });
  });

  it('reports navigation for a null result', async () => {
    const { session, execute } = setup();
    execute.mockResolvedValueOnce(null);
    await expect(callWebmcpTool(session, { name: 'search' })).resolves.toEqual({
      status: 'navigated', untrusted: true, untrustedContentHint: true,
    });
  });

  it('aborts execution and reports a 30-second timeout even if the tool ignores the signal', async () => {
    vi.useFakeTimers();
    const { session, execute } = setup();
    execute.mockImplementationOnce(() => new Promise(() => {}));
    const pending = callWebmcpTool(session, { name: 'search' });
    const rejected = expect(pending).rejects.toThrow('WEBMCP_TIMEOUT');
    await vi.advanceTimersByTimeAsync(30_000);
    await rejected;
    expect(execute.mock.calls[0]?.[2]).toMatchObject({ signal: { aborted: true } });
  });

  it('redacts secrets before truncating JSON output', async () => {
    const { session, execute } = setup();
    execute.mockResolvedValueOnce({ value: 'alice@example.test ' + 'x '.repeat(11_000) });
    const result = await callWebmcpTool(session, { name: 'search' });
    assert(result.status === 'ok');
    expect(result).toMatchObject({ truncated: true, untrusted: true });
    expect(result.output).toHaveLength(20_000);
    expect(result.output).toContain('[REDACTED]');
    expect(result.output).not.toContain('alice@example.test');
  });

  it.each([false, true])('keeps redacted structured output valid JSON (string output: %s)', async asText => {
    const { session, execute } = setup();
    const value = { nombre: 'ahorro', saldo: 120, token: 'sk_live_51Habc123def456ghi789', contacto: 'alice@example.test', tarjeta: 4111111111111111 };
    execute.mockResolvedValueOnce(asText ? JSON.stringify(value) : value);
    const result = await callWebmcpTool(session, { name: 'search' });
    assert(result.status === 'ok');
    expect(JSON.parse(result.output)).toEqual({ nombre: 'ahorro', saldo: 120, token: '[REDACTED]', contacto: '[REDACTED]', tarjeta: '[REDACTED]' });
  });
});
