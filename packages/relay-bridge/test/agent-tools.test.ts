import { mkdir, mkdtemp, readFile, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createAgentToolContext, runAgentTool, type AgentToolContext, type CallExtension } from '../src/agent-tools.js';
import { TableStore } from '../src/data/table-store.js';
import { RecipeStore } from '../src/recipes/store.js';
import { createSessionStore } from '../src/session-store.js';

const sandboxes = new Set<string>();

afterEach(async () => {
  for (const dir of sandboxes) await rm(dir, { recursive: true, force: true });
  sandboxes.clear();
});

async function context(): Promise<AgentToolContext> {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-agent-tools-'));
  sandboxes.add(dir);
  return { tables: new TableStore(), recipes: new RecipeStore(join(dir, 'recipes')), uploadDir: join(dir, 'subidas') };
}

const table = (rows: string[][], virtualized?: boolean, truncated = false) => ({ ok: true as const, result: { tabId: 7, table: {
  index: 0, frameUrl: 'https://portal.test/lista', caption: '', headers: ['Id', 'Kg'], rows,
  totalRows: rows.length + Number(truncated), truncated, ...(virtualized === undefined ? {} : { virtualized }),
} } });

it('stores extracted data rows, then queries, pages and reconciles them in the daemon', async () => {
  const ctx = await context();
  const call = vi.fn<CallExtension>()
    .mockResolvedValueOnce(table([['A', '1.234'], ['B', '10'], ['C', '2.000']]))
    .mockResolvedValueOnce(table([['A', '1.234'], ['B', '11']]));
  const left = await runAgentTool(ctx, 'browsen_extract_table', { tabId: 7, index: 0 }, call) as { ok: true; result: Record<string, unknown> };
  expect(call).toHaveBeenCalledWith('tab.tables', { tabId: 7, index: 0 }, 118_000);
  expect(left.result).toMatchObject({ columns: ['Id', 'Kg'], rowCount: 3, preview: [{ Id: 'A', Kg: '1.234' }] });

  const big = await runAgentTool(ctx, 'browsen_query', { snapshotId: left.result.snapshotId, field: 'Kg', gt: 1000, limit: 1 }, call);
  expect(big).toMatchObject({ ok: true, result: { matched: 2, rows: [{ Id: 'A' }] } });
  const next = await runAgentTool(ctx, 'browsen_page_cursor', { cursor: (big as unknown as { result: { cursor: string } }).result.cursor }, call);
  expect(next).toMatchObject({ ok: true, result: { rows: [{ Id: 'C' }], remaining: 0 } });

  const right = await runAgentTool(ctx, 'browsen_extract_table', { tabId: 7, index: 0 }, call) as { ok: true; result: Record<string, unknown> };
  const diff = await runAgentTool(ctx, 'browsen_reconcile_preview', {
    left: left.result.snapshotId, right: right.result.snapshotId, keyFields: ['Id'], compareFields: ['Kg'],
  }, call);
  expect(JSON.stringify(diff)).toContain('"C"');
  expect(call).toHaveBeenCalledTimes(2);
});

it('extracts the only table of the page without asking which one', async () => {
  const listing = (count: number) => ({ ok: true as const, result: { tables: Array.from({ length: count }, (_, index) => ({ index: index + 2, frameUrl: 'https://a.test/', caption: '', headers: ['Id', 'Kg'], rowCount: 1 })), truncated: false } });
  const one = vi.fn<CallExtension>().mockResolvedValueOnce(listing(1)).mockResolvedValueOnce(table([['A', '10']]));
  expect(await runAgentTool(await context(), 'browsen_extract_table', { tabId: 7 }, one)).toMatchObject({ ok: true, result: { rowCount: 1 } });
  expect(one.mock.calls[1]![1]).toMatchObject({ tabId: 7, index: 2 });
  const two = vi.fn<CallExtension>().mockResolvedValueOnce(listing(2));
  expect(await runAgentTool(await context(), 'browsen_extract_table', { tabId: 7 }, two)).toMatchObject({ ok: true, result: { tables: [{}, {}] } });
});

it('preserves the virtualized flag when extracting a table', async () => {
  const ctx = await context();
  const call = vi.fn<CallExtension>().mockResolvedValue(table([['A', '10']], true));

  expect(await runAgentTool(ctx, 'browsen_extract_table', { tabId: 7, index: 0 }, call))
    .toMatchObject({ ok: true, result: { virtualized: true } });
});

it.each(['truncated', 'virtualized'])('reconciles a %s table as incomplete and preserves data equal to its headers', async coverage => {
  const ctx = await context();
  const call = vi.fn<CallExtension>()
    .mockResolvedValueOnce(table([['Id', 'Kg']], coverage === 'virtualized', coverage === 'truncated'))
    .mockResolvedValueOnce(table([['Id', 'Kg']]));
  const args = { tabId: 7, index: 0 };
  const left = await runAgentTool(ctx, 'browsen_extract_table', args, call);
  const right = await runAgentTool(ctx, 'browsen_extract_table', args, call);
  expect(left).toMatchObject({ ok: true, result: { rowCount: 1, preview: [{ Id: 'Id', Kg: 'Kg' }] } });
  if (!left.ok || !right.ok) throw new Error('Expected table snapshots');
  expect(await runAgentTool(ctx, 'browsen_reconcile_preview', {
    left: (left.result as { snapshotId: string }).snapshotId,
    right: (right.result as { snapshotId: string }).snapshotId,
    keyFields: ['Id'], compareFields: ['Kg'],
  }, call)).toMatchObject({ ok: true, result: { status: 'incomplete_evidence' } });
});

it.each([false, undefined])('omits virtualized when tab.tables reports %s', async virtualized => {
  const ctx = await context();
  const call = vi.fn<CallExtension>().mockResolvedValue(table([['A', '10']], virtualized));

  const reply = await runAgentTool(ctx, 'browsen_extract_table', { tabId: 7, index: 0 }, call);
  expect(reply).toMatchObject({ ok: true, result: { rowCount: 1 } });
  expect(reply).not.toHaveProperty('result.virtualized');
});

it('lists recipes without the extension and runs one in the agent space with secrets redacted', async () => {
  const ctx = await context();
  const call = vi.fn<CallExtension>()
    .mockResolvedValueOnce({ ok: true, result: { id: 21 } })
    .mockResolvedValueOnce({ ok: true, result: { ok: true, tree: { text: 'hola s3creto' } } });
  expect(await runAgentTool(ctx, 'browsen_recipe_run', {}, call)).toEqual({ ok: true, result: { recipes: [] } });

  await ctx.recipes.save({
    id: 'entrar', url: 'https://portal.test/login', params: { clave: { type: 'string', secret: true } },
    steps: [{ do: 'fill', find: { name: 'Clave' }, value: '{{clave}}' }],
  });
  const run = await runAgentTool(ctx, 'browsen_recipe_run', { recipeId: 'entrar', values: { clave: 's3creto' } }, call);
  expect(call.mock.calls[0]).toEqual(['tabs.open', { url: 'https://portal.test/login', space: 'agente', reuseExactUrl: true, fresh: true }]);
  expect(call.mock.calls[1]![1]).toMatchObject({ tabId: 21, expectedOrigin: 'https://portal.test', steps: [{ do: 'fill', value: 's3creto' }] });
  expect(JSON.stringify(run)).not.toContain('s3creto');
});

it('redacts a recipe secret in every form it can come back in', async () => {
  const ctx = await context();
  const secret = 'mi "clave"  segura/1';
  const call = vi.fn<CallExtension>()
    .mockResolvedValueOnce({ ok: true, result: { id: 21 } })
    .mockResolvedValueOnce({ ok: true, result: { ok: true, tree: { text: [
      secret, 'mi "clave" segura/1', JSON.stringify(secret), encodeURIComponent(secret),
    ].join(' | ') } } });
  await ctx.recipes.save({
    id: 'entrar', url: 'https://portal.test/login', params: { clave: { type: 'string', secret: true } },
    steps: [{ do: 'fill', find: { name: 'Clave' }, value: '{{clave}}' }],
  });
  const run = JSON.stringify(await runAgentTool(ctx, 'browsen_recipe_run', { recipeId: 'entrar', values: { clave: secret } }, call));
  for (const leaked of ['segura', 'clave\\"', encodeURIComponent(secret)]) expect(run).not.toContain(leaked);
});

it('saves a recorded task with semantic targets and supplies replay values only when run', async () => {
  const ctx = await context();
  const find = (role: string, name: string) => ({ role, name });
  const capture = {
    recipeId: 'capture', description: 'Demostración', url: 'https://portal.test/',
    steps: [
      { do: 'fill', find: find('textbox', 'Número'), secret: false },
      { do: 'fill', find: find('textbox', 'Clave'), secret: true },
      { do: 'select', find: find('combobox', 'Número'), secret: false },
      { do: 'check', find: find('checkbox', 'PIN'), secret: true },
      { do: 'check', find: find('radio', 'Activo'), secret: false, checked: true },
      { do: 'click', find: find('button', 'Enviar') },
      { do: 'wait', load: true },
      { do: 'goto', url: 'https://portal.test/fin' },
    ],
  };
  const call = vi.fn<CallExtension>().mockResolvedValue({ ok: true, result: capture });
  const args = { record: 'start', tabId: 8, recipeId: 'capture', description: 'Demostración' };
  call.mockResolvedValueOnce({ ok: true, result: { status: 'recording' } });
  await expect(runAgentTool(ctx, 'browsen_recipe_run', args, call)).resolves.toMatchObject({ ok: true });
  expect(call).toHaveBeenCalledWith('tab.recipe_record', args);
  const stopped = await runAgentTool(ctx, 'browsen_recipe_run', { record: 'stop', tabId: 8 }, call);
  expect(stopped).toMatchObject({ ok: true, result: {
    recipeId: 'capture', parameters: ['numero', 'clave', 'numero_2', 'pin'], secretParams: ['clave', 'pin'],
    steps: [
      { do: 'fill', value: '{{numero}}' }, { do: 'fill', value: '{{clave}}' }, { do: 'select', value: '{{numero_2}}' },
      { do: 'check', checked: '{{pin}}' }, { do: 'check', checked: true }, { do: 'click' }, { do: 'wait', load: true }, { do: 'goto' },
    ],
  } });
  const savedPath = join(dirname(ctx.uploadDir), 'recipes', 'capture.json');
  const saved = await readFile(savedPath, 'utf8');
  const recipe = JSON.parse(saved);
  expect(recipe).toMatchObject({ description: 'Demostración', params: { clave: { secret: true } } });
  const replay = ctx.recipes.materialize(recipe, { numero: '42', clave: 'secret', numero_2: 'opción', pin: 'false' });
  expect(replay.steps[3]).toMatchObject({ checked: false });
  expect(replay.secrets).toEqual(['secret', 'false']);
  await expect(runAgentTool(ctx, 'browsen_recipe_run', { record: 'stop', tabId: 8 }, call))
    .resolves.toEqual({ ok: false, error: 'RECIPE_EXISTS' });
  expect(await readFile(savedPath, 'utf8')).toBe(saved);
  call.mockClear();
  await expect(runAgentTool(ctx, 'browsen_recipe_run', args, call)).resolves.toEqual({ ok: false, error: 'RECIPE_EXISTS' });
  expect(call).not.toHaveBeenCalled();
  call.mockResolvedValueOnce({ ok: true, result: { ...capture, steps: [{ ...capture.steps[1], value: 'raw' }] } });
  await expect(runAgentTool(ctx, 'browsen_recipe_run', { record: 'stop', tabId: 8 }, call))
    .resolves.toEqual({ ok: false, error: 'RECORDING_INVALID' });
});

it('runs recipes in the same space and origin in order and skips one cancelled while queued', async () => {
  const ctx = await context();
  await ctx.recipes.save({ id: 'primera', url: 'https://portal.test/a', params: {}, steps: [{ do: 'tree' }] });
  await ctx.recipes.save({ id: 'segunda', url: 'https://portal.test/b', params: {}, steps: [{ do: 'tree' }] });
  const controller = new AbortController();
  let releaseFirst = () => {};
  const firstRun = new Promise<void>(resolve => { releaseFirst = resolve; });
  const call = vi.fn<CallExtension>(async action => {
    if (action === 'tabs.open') return { ok: true, result: { id: 21 } };
    await firstRun;
    return { ok: true, result: {} };
  });
  const first = runAgentTool(ctx, 'browsen_recipe_run', { recipeId: 'primera', space: '  Equipo \t A  ' }, call);
  try {
    await expect.poll(() => call.mock.calls.length).toBe(2);
    const key = JSON.stringify(['Equipo A', 'https://portal.test']);
    const tail = ctx.recipeQueue?.get(key);
    expect(tail).toBeDefined();
    expect(call.mock.calls[0]?.[1]).toMatchObject({ space: 'Equipo A' });
    const second = runAgentTool(ctx, 'browsen_recipe_run', { recipeId: 'segunda', space: 'Equipo A' }, call, controller.signal);
    await expect.poll(() => ctx.recipeQueue?.get(key) === tail).toBe(false);
    expect(call.mock.calls.map(([action]) => action)).toEqual(['tabs.open', 'tab.run']);
    controller.abort();
    expect(await second).toEqual({ ok: false, error: 'CANCELLED' });
  } finally {
    releaseFirst();
    await first;
  }
  await expect.poll(() => ctx.recipeQueue?.size).toBe(0);
  expect(call).toHaveBeenCalledTimes(2);
});

it('refuses uploads outside the upload folder before touching the browser', async () => {
  const ctx = await context();
  const call = vi.fn<CallExtension>();
  const outside = join(dirname(ctx.uploadDir), 'fuera.txt');
  try {
    await writeFile(outside, 'x');
    const result = await runAgentTool(ctx, 'browsen_upload_local', { tabId: 7, ref: 'e1', files: ['../fuera.txt'] }, call);
    expect(result.ok).toBe(false);
    expect(call).not.toHaveBeenCalled();
  } finally {
    await rm(outside, { force: true });
  }
});

it('cleans private upload staging when cancelled before the browser receives the files', async () => {
  const ctx = await context();
  await mkdir(ctx.uploadDir);
  await writeFile(join(ctx.uploadDir, 'documento.txt'), 'datos');
  const controller = new AbortController();
  vi.spyOn(controller.signal, 'aborted', 'get').mockReturnValueOnce(false).mockImplementationOnce(() => {
    controller.abort();
    return true;
  });
  const call = vi.fn<CallExtension>();
  const result = await runAgentTool(ctx, 'browsen_upload_local', { tabId: 7, ref: 'e1', files: ['documento.txt'] },
    call, controller.signal);
  expect(result).toEqual({ ok: false, error: 'CANCELLED' });
  expect(call).not.toHaveBeenCalled();
  expect(await readdir(join(ctx.uploadDir, '.browsen-staging'))).toEqual([]);
});

it('rejects oversized upload lists before creating a staging directory', async () => {
  const ctx = await context();
  const call = vi.fn<CallExtension>();
  const result = await runAgentTool(ctx, 'browsen_upload_local', { files: Array(21).fill('file.txt') }, call);
  expect(result).toEqual({ ok: false, error: 'INVALID_FILES' });
  expect(call).not.toHaveBeenCalled();
  expect(await readdir(dirname(ctx.uploadDir))).toEqual([]);
});

it('cleans stale copies on startup and refuses staging through an ancestor link', async () => {
  const ctx = await context();
  const root = dirname(ctx.uploadDir);
  const staging = join(root, '.browsen-staging');
  const stale = join(staging, 'browsen-upload-stale1');
  await mkdir(staging, { mode: 0o700 });
  await mkdir(stale);
  const old = new Date(Date.now() - 7 * 3600_000);
  await utimes(stale, old, old);
  createAgentToolContext(root);
  await expect.poll(() => readdir(staging)).toEqual([]);
  await mkdir(stale);
  await utimes(stale, old, old);
  const link = join(root, 'linked-root');
  await symlink(root, link, process.platform === 'win32' ? 'junction' : 'dir');
  const linked = createAgentToolContext(link);
  const call = vi.fn<CallExtension>();
  expect(await runAgentTool(linked, 'browsen_upload_local', { files: ['file.txt'] }, call))
    .toEqual({ ok: false, error: 'UPLOAD_STAGING_UNAVAILABLE' });
  expect(call).not.toHaveBeenCalled();
  expect(await readdir(staging)).toEqual(['browsen-upload-stale1']);
  await rm(link, { force: true });
});

it('retains a successful upload copy for six hours and removes it on the scheduled cleanup', async () => {
  const ctx = await context();
  await mkdir(ctx.uploadDir);
  await writeFile(join(ctx.uploadDir, 'documento.txt'), 'datos');
  const staging = join(ctx.uploadDir, '.browsen-staging');
  const call = vi.fn<CallExtension>().mockResolvedValue({ ok: true, result: {} });
  vi.useFakeTimers();
  try {
    expect(await runAgentTool(ctx, 'browsen_upload_local', { files: ['documento.txt'] }, call)).toMatchObject({ ok: true });
    await vi.advanceTimersByTimeAsync(6 * 3600_000 - 1);
    expect(await readdir(staging)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await readdir(staging)).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it('streams uploads larger than 1 MiB chunks and respects BROWSEN_UPLOAD_MAX_BYTES', async () => {
  const ctx = await context();
  await mkdir(ctx.uploadDir);
  const src = join(ctx.uploadDir, 'video.bin');
  const payload = Buffer.alloc(2 * 1024 * 1024 + 37, 0xab);
  await writeFile(src, payload);
  const call = vi.fn<CallExtension>().mockResolvedValue({ ok: true, result: {} });
  const prev = process.env.BROWSEN_UPLOAD_MAX_BYTES;
  try {
    process.env.BROWSEN_UPLOAD_MAX_BYTES = String(payload.length - 1);
    expect(await runAgentTool(ctx, 'browsen_upload_local', { tabId: 7, ref: 'e1', files: ['video.bin'] }, call))
      .toEqual({ ok: false, error: 'UPLOAD_TOO_LARGE: video.bin' });
    expect(call).not.toHaveBeenCalled();

    delete process.env.BROWSEN_UPLOAD_MAX_BYTES;
    const result = await runAgentTool(ctx, 'browsen_upload_local', { tabId: 7, ref: 'e1', files: ['video.bin'] }, call);
    expect(result).toMatchObject({ ok: true });
    const stagedPath = (call.mock.calls[0]?.[1] as { paths?: string[] } | undefined)?.paths?.[0];
    expect(stagedPath).toBeTruthy();
    const { readFile } = await import('node:fs/promises');
    const copied = await readFile(stagedPath!);
    expect(copied.equals(payload)).toBe(true);
  } finally {
    if (prev === undefined) delete process.env.BROWSEN_UPLOAD_MAX_BYTES;
    else process.env.BROWSEN_UPLOAD_MAX_BYTES = prev;
  }
});

it('hides sensitive state paths and outline keys in strict read mode', async () => {
  const ctx = await context();
  const call = vi.fn<CallExtension>().mockResolvedValue({ ok: true, result: [{
    source: 'next', text: JSON.stringify({ catalog: { item: 'A', accessToken: 'hidden' }, Session: { id: 'hidden' } }),
  }] });
  const peek = (args: object) => runAgentTool(ctx, 'browsen_state_peek', args, call, undefined, 'strict_read');
  expect(await peek({ tabId: 7 })).toMatchObject({ ok: true, result: {
    blocks: [{ keys: ['catalog', 'catalog.item'] }],
  } });
  expect(await peek({ tabId: 7, fields: ['catalog.item', 'catalog.accessToken', 'Session.id'] })).toMatchObject({
    ok: true, result: { fields: [{ path: ['catalog', 'item'], value: 'A' }] },
  });
  expect(await peek({ tabId: 7, fields: ['Session.id'] })).toMatchObject({
    ok: true, result: { available: false, reason: 'no_allowlisted_fields' },
  });
});

// Found by the tester on 2026-12-17: "next.props..." found nothing and nothing said why or what lies deeper.
it('accepts a path that starts with the source name and lists the keys of an object path', async () => {
  const ctx = await context();
  const call = vi.fn<CallExtension>().mockResolvedValue({ ok: true, result: [{
    source: 'next', text: JSON.stringify({ props: { pageProps: { plan: 'pro', user: { name: 'Ana', authToken: 'x' } } } }),
  }] });
  const peek = (args: object) => runAgentTool(ctx, 'browsen_state_peek', args, call, undefined, 'strict_read');
  expect(await peek({ tabId: 7, fields: ['next.props.pageProps.plan'] })).toMatchObject({
    ok: true, result: { fields: [{ path: ['props', 'pageProps', 'plan'], value: 'pro' }] },
  });
  // The outline reaches the useful level of a Next.js page, four keys deep.
  expect(await peek({ tabId: 7 })).toMatchObject({ ok: true, result: { blocks: [{ keys: [
    'props', 'props.pageProps', 'props.pageProps.plan', 'props.pageProps.user', 'props.pageProps.user.name'] }] } });
  const deeper = await peek({ tabId: 7, fields: ['props.pageProps.user'] });
  expect(deeper).toMatchObject({ ok: true, result: { available: false, reason: 'no_allowlisted_fields',
    children: [{ path: 'props.pageProps.user', keys: ['name'] }], hint: expect.stringContaining('dot-paths') } });
});

it('defaults table preview to one row and honours explicit previewRows overrides', async () => {
  const ctx = await context();
  const tenRows = Array.from({ length: 10 }, (_, i) => [`K${i + 1}`, String((i + 1) * 10)]);
  const call = vi.fn<CallExtension>().mockResolvedValue(table(tenRows));

  const defaulted = await runAgentTool(ctx, 'browsen_extract_table', { tabId: 7, index: 0 }, call) as { ok: true; result: Record<string, unknown> };
  expect(defaulted.result.preview).toHaveLength(1);
  expect(defaulted.result.rowCount).toBe(10);
  expect(defaulted.result).not.toHaveProperty('caption');
  const next = await runAgentTool(ctx, 'browsen_page_cursor', { cursor: defaulted.result.cursor, limit: 2 }, call) as { ok: true; result: Record<string, unknown> };
  expect(next.result.rows).toEqual([{ Id: 'K2', Kg: '20' }, { Id: 'K3', Kg: '30' }]);

  const zero = await runAgentTool(ctx, 'browsen_extract_table', { tabId: 7, index: 0, previewRows: 0 }, call) as { ok: true; result: Record<string, unknown> };
  expect(zero.result.preview).toEqual([]);
  expect(zero.result).not.toHaveProperty('cursor');

  const five = await runAgentTool(ctx, 'browsen_extract_table', { tabId: 7, index: 0, previewRows: 5 }, call) as { ok: true; result: Record<string, unknown> };
  expect(five.result.preview).toHaveLength(5);
});

it('waits for every condition given to browsen_wait_settled, one step each, idle last', async () => {
  const ctx = await context();
  const call = vi.fn<CallExtension>().mockResolvedValue({ ok: true, result: { ok: true } });
  await runAgentTool(ctx, 'browsen_wait_settled',
    { tabId: 1, idle: true, idleMs: 150, text: 'Ready', urlContains: '/done', timeoutMs: 2000 }, call);
  await runAgentTool(ctx, 'browsen_wait_settled', { tabId: 1, idle: false, text: 'Ready' }, call);
  await runAgentTool(ctx, 'browsen_wait_settled', { tabId: 1 }, call);
  expect(call.mock.calls.map(([action, args]) => [action, (args as { steps: unknown }).steps])).toEqual([
    ['tab.wait', [{ do: 'wait', urlContains: '/done', timeoutMs: 2000 }, { do: 'wait', text: 'Ready', timeoutMs: 2000 },
      { do: 'wait', idle: true, idleMs: 150, timeoutMs: 2000 }]],
    ['tab.wait', [{ do: 'wait', text: 'Ready' }]],
    ['tab.wait', [{ do: 'wait', idle: true }]],
  ]);
});

it('keeps saved site sessions in the daemon: the agent gets only metadata and restore sends the session to the tab', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-sessions-'));
  try {
    const ctx: AgentToolContext = { tables: new TableStore(), recipes: new RecipeStore(), uploadDir: dir,
      sessions: createSessionStore({ dir, codec: { protect: value => Buffer.from(value.map(byte => byte ^ 0x5a)), unprotect: value => Buffer.from(value.map(byte => byte ^ 0x5a)) } }) };
    const session = { origin: 'https://app.test', cookies: [{ name: 'sid', value: 'cookie-secret', domain: 'app.test', path: '/' }], localStorage: [], sessionStorage: [] };
    const calls: [string, unknown][] = [];
    const call: CallExtension = async (action, args) => {
      calls.push([action, args]);
      return action === 'tab.session_export' ? { ok: true, result: session } : { ok: true, result: { cookies: 1, localStorage: 0, sessionStorage: 0 } };
    };
    const saved = await runAgentTool(ctx, 'browsen_storage', { tabId: 3, action: 'save' }, call);
    expect(saved).toMatchObject({ ok: true, result: { origin: 'https://app.test' } });
    expect(JSON.stringify(saved)).not.toContain('cookie-secret');
    const id = (saved as unknown as { result: { id: string } }).result.id;
    expect(JSON.stringify(await runAgentTool(ctx, 'browsen_storage', { action: 'list' }, call))).toContain(id);
    expect(await runAgentTool(ctx, 'browsen_storage', { tabId: 3, action: 'restore', id }, call))
      .toEqual({ ok: true, result: { cookies: 1, localStorage: 0, sessionStorage: 0, origin: 'https://app.test' } });
    expect(calls.at(-1)).toEqual(['tab.session_import', { tabId: 3, session }]);
    expect(await runAgentTool(ctx, 'browsen_storage', { action: 'delete', id }, call)).toEqual({ ok: true, result: { deleted: true } });
    expect(await runAgentTool(ctx, 'browsen_storage', { tabId: 3, action: 'restore', id }, call)).toEqual({ ok: false, error: 'SESSION_NOT_FOUND' });
    expect(await runAgentTool(ctx, 'browsen_webmcp', { tabId: 3, action: 'call', name: 'addTodo', input: { text: 'x' } }, call)).toMatchObject({ ok: true });
    expect(calls.at(-1)).toEqual(['tab.webmcp_call', { tabId: 3, name: 'addTodo', input: { text: 'x' } }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
