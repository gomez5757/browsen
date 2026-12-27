import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PROTOCOL_VERSION } from '@browsen/core-protocol';
import { ownershipHandshake } from '../../cli-mcp/src/agent-space.js';
import { connectBridge } from '@browsen/native-host';
import type { BridgePeer, TransportOptions } from '@browsen/native-host';
import { expect, it, vi } from 'vitest';
import { compileWindowsHelper } from '../../native-host/src/windows.js';
import { startDaemon } from '../src/daemon.js';
import { PasswordManagerHub } from '../src/auth/password-managers.js';
import { CredentialVault } from '../src/auth/vault.js';
import { RecipeStore } from '../src/recipes/store.js';
import { ActivityLog, localLogDay } from '../src/activity-log.js';

const version = {
  minVersion: PROTOCOL_VERSION, maxVersion: PROTOCOL_VERSION, capabilities: { features: [], security: [] },
};

async function receive(peer: BridgePeer, sitePolicy = false) {
  // Only so that a lost reply ends the test: a busy machine takes several seconds to stream 5,000 rows.
  const timer = setTimeout(() => peer.close(), 25_000);
  try {
    let message = await peer.messages.next();
    while (!sitePolicy && message.value?.type === 'host:site-policy') message = await peer.messages.next();
    expect(message.done).toBe(false);
    return message.value;
  } finally {
    clearTimeout(timer);
  }
}

async function openPeer(options: TransportOptions, role: BridgePeer['role'] = 'cli', mode: BridgePeer['maxMode'] = 'interactive') {
  const peer = await connectBridge({ ...options, role, mode });
  try {
    const hello = role === 'cli' ? ownershipHandshake : version;
    await peer.send(hello);
    expect(await receive(peer)).toEqual({
      ok: true, version: hello.maxVersion, capabilities: hello.capabilities,
    });
    return peer;
  } catch (error) {
    peer.close();
    throw error;
  }
}

async function openTab(cli: BridgePeer, extension: BridgePeer, id: number): Promise<string> {
  const requestId = randomUUID();
  await cli.send({ type: 'cli:exec', action: 'tabs.open', requestId, mode: 'interactive',
    args: { url: 'https://portal.example.test/', reuseExisting: false } });
  const open = await receive(extension);
  expect(open).toMatchObject({ action: 'tabs.open', ownerId: expect.any(String), args: { active: false, reuseUserTabs: false } });
  await extension.send({ type: 'extension:exec-result', connectionId: open.connectionId, panicId: open.panicId,
    requestId: open.requestId, ok: true, result: { id } });
  expect(await receive(cli)).toMatchObject({ requestId, ok: true, result: { id } });
  return open.ownerId;
}

it('streams 5,000 collection rows, redacts every collection output and resumes after a rate limit', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-collect-bridge-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  vi.stubEnv('BROWSEN_DATA_DIR', join(sandbox, 'data'));
  vi.stubEnv('BROWSEN_RECIPES_DIR', join(sandbox, 'recipes'));
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    vi.useFakeTimers({ toFake: ['Date'] });
    const daemon = await startDaemon(options);
    try {
      const extension = await openPeer(options, 'extension');
      const cli = await openPeer(options);
      const ids = { connectionId: randomUUID(), panicId: '' };
      await extension.send({ type: 'extension:hello', ...ids });
      await receive(extension, true);
      const url = 'https://x.com/example';
      const pathSecret = 'mock-private-path-segment';
      const endpoint = `https://x.com/i/api/graphql/${pathSecret}/UserTweets`;
      const command = async (name: string, args: object, mode = 'interactive') => {
        await cli.send({ type: 'cli:tool', requestId: randomUUID(), name, arguments: args, mode });
        return receive(cli);
      };
      const result = async (action: string, value: unknown) => {
        const request = await receive(extension);
        expect(request.action).toBe(action);
        await extension.send({ type: 'extension:exec-result', ...ids, requestId: request.requestId, ok: true, result: value });
      };
      await writeFile(join(options.root, 'sites.json'), JSON.stringify({ allow: [], block: ['blocked.test'] }));
      await expect(command('browsen_collect', { url: 'https://blocked.test/list' }))
        .resolves.toMatchObject({ result: { ok: false, error: 'SITE_BLOCKED:https://blocked.test' } });
      const collect = command('browsen_collect', { url, until: { count: 5000 } });
      await result('permissions.get', { level: 'no_ask' });
      await result('tabs.open', { id: 7, url });
      const first = await receive(extension);
      expect(first).toMatchObject({ action: 'tab.collect', args: { tabId: 7, expectedOrigin: 'https://x.com', fresh: true } });
      const reset = Math.floor(Date.now() / 1000) + 2;
      await extension.send({ type: 'extension:collect', ...ids, requestId: first.requestId, url: endpoint, status: 429, reset });
      const waiting = await collect;
      expect(waiting.result).toMatchObject({ status: 'waiting', items: 0, resumeAt: new Date(reset * 1000).toISOString() });
      expect(await receive(extension)).toMatchObject({ type: 'host:cancel', requestId: first.requestId });
      const resumed = await receive(extension);
      expect(resumed).toMatchObject({ action: 'tab.collect', args: { tabId: 7, fresh: false } });
      const jobId = waiting.result.jobId;
      const done = command('browsen_collect', { jobId });
      const firstId = '1800000000000000000';
      const bearer = 'mock-bearer-collection';
      const cookie = 'mock-cookie-collection';
      const csrf = 'mock-csrf-collection';
      const basic = 'bW9jazpmaWN0aW9uYWw=';
      for (let page = 0; page < 250; page++) {
        const rows = Array.from({ length: 20 }, (_, i) => ({ tweet_results: { result: {
          rest_id: String(BigInt(firstId) + BigInt(page * 20 + i)),
          legacy: { created_at: '2026-12-12T10:00:00Z', full_text: `Post ${page}/${i} a${firstId} Bearer ${bearer}\nCookie: ${cookie}\nx-csrf-token: ${csrf}\nAuthorization: Basic ${basic}` },
          cookie, csrfToken: csrf,
        } } }));
        await extension.send({ type: 'extension:collect', ...ids, requestId: resumed.requestId, url: endpoint,
          status: 200, body: JSON.stringify({ data: rows }) });
      }
      const reply = await done;
      expect(reply.result).toMatchObject({ jobId, items: 5000, endReason: 'count', status: 'done' });
      expect(await receive(extension)).toMatchObject({ type: 'host:cancel', requestId: resumed.requestId });
      const queried = await command('browsen_query', { snapshotId: jobId, columns: ['_row', 'text'], limit: 1 });
      expect(queried.result).toMatchObject({ matched: 5000, rows: [{ _row: 1 }] });
      const paged = await command('browsen_page_cursor', { cursor: queried.result.cursor, limit: 1 });
      expect(paged.result.rows).toMatchObject([{ _row: 2 }]);
      const denied = await command('browsen_query', { snapshotId: jobId, export: 'jsonl' }, 'strict_read');
      expect(denied).toMatchObject({ ok: false, error: 'ACTION_NOT_ALLOWED' });
      const exported = await command('browsen_query', { snapshotId: jobId, export: 'jsonl', rows: [1, 5000] });
      const output = JSON.stringify([waiting, reply, queried, paged, exported]) + await readFile(exported.result.file, 'utf8');
      for (const secret of [firstId, bearer, cookie, csrf, basic, pathSecret, 'Bearer ', 'x-csrf-token:', 'Cookie:']) expect(output).not.toContain(secret);

      const recipe = { url: 'https://x.com/example/status/{{key}}', steps: [{ do: 'click', find: { name: 'Delete' } }] };
      const from = { snapshotId: jobId, rows: [1, 2] };
      await expect(command('browsen_recipe_run', { recipe, from }))
        .resolves.toMatchObject({ result: { ok: false, error: 'DRY_RUN_REQUIRED', next: expect.any(String) } });
      const dryRun = command('browsen_recipe_run', { recipe, from, dryRun: true, paceMs: 0 });
      await result('permissions.get', { level: 'ask_sensitive' });
      const prepared = await dryRun;
      const planId = prepared.result.planId;
      expect(prepared.result).toMatchObject({ planId: expect.stringMatching(/^p_/), items: 2, approvals: { prompts: 1 } });
      expect(JSON.stringify(prepared)).not.toContain(firstId);
      const executing = command('browsen_recipe_run', { planId, wait: 10 });
      await result('permissions.get', { level: 'ask_sensitive' });
      const approval = await receive(extension);
      expect(approval).toMatchObject({ action: 'permissions.batch', args: { planId, origin: 'https://x.com' } });
      const token = randomUUID();
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: approval.requestId, ok: true, result: { token } });
      for (let row = 1; row <= 2; row++) {
        const open = await receive(extension);
        const key = String(BigInt(firstId) + BigInt(row - 1));
        expect(open).toMatchObject({ action: 'tabs.open', args: { url: `${url}/status/${key}`, __daemon: { batchToken: token } } });
        await extension.send({ type: 'extension:exec-result', ...ids, requestId: open.requestId, ok: true, result: { id: 8 } });
        const run = await receive(extension);
        expect(run).toMatchObject({ action: 'tab.run', __daemon: { log: true },
          args: { expectedOrigin: 'https://x.com', __daemon: { planId, batchToken: token, row } } });
        await extension.send({ type: 'extension:exec-result', ...ids, requestId: run.requestId, ok: true,
          result: { ok: true, results: [{ do: 'click', ok: true }] } });
      }
      const batch = await executing;
      expect(batch.result).toMatchObject({ done: 2, ok: 2, status: 'done' });
      // The tab showed private row addresses, so Browsen closes it when the batch is done.
      const close = await receive(extension);
      expect(close).toMatchObject({ action: 'tab.close', args: { tabId: 8 } });
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: close.requestId, ok: true, result: { tabId: 8, closed: true } });
      const report = await command('browsen_recipe_run', { jobId: batch.result.jobId, report: true });
      expect(report.result).toMatchObject({ snapshotId: expect.stringMatching(/^r_/), rows: [{ _row: 1, status: 'ok' }, { _row: 2, status: 'ok' }] });
      expect(JSON.stringify([batch, report])).not.toContain(token);
      const log = new ActivityLog(join(options.root, 'registro')).read(localLogDay());
      expect(log.filter(entry => entry.summary.startsWith('Ejecutar elemento de receta'))).toMatchObject([
        { origin: 'https://x.com', summary: 'Ejecutar elemento de receta #1', outcome: 'ok' },
        { origin: 'https://x.com', summary: 'Ejecutar elemento de receta #2', outcome: 'ok' },
      ]);

      const another = command('browsen_collect', { tabId: 7, wait: 0 });
      await result('permissions.get', { level: 'read_only' });
      await result('tabs.list', [{ id: 7, url }]);
      const action = await receive(extension);
      expect(action.args.fresh).toBe(false);
      const active = (await another).result.jobId;
      await extension.send({ type: 'extension:panic', ...ids, panicId: randomUUID() });
      expect(await receive(extension)).toMatchObject({ type: 'host:cancel', requestId: action.requestId });
      await expect(command('browsen_collect', { jobId: active, wait: 0 }))
        .resolves.toMatchObject({ ok: false, error: 'PANIC_ACTIVE' });
      await expect(command('browsen_collect', { jobId: active, resume: true, wait: 0 }))
        .resolves.toMatchObject({ ok: false, error: 'PANIC_ACTIVE' });
      await extension.send({ type: 'extension:resume', ...ids });
      await expect.poll(async () => {
        await cli.send({ type: 'cli:status', requestId: randomUUID() });
        return receive(cli);
      }, { timeout: 10_000 }).toMatchObject({ result: { panicActive: false } });
      await expect(command('browsen_collect', { jobId: active, wait: 0 }))
        .resolves.toMatchObject({ result: { jobId: active, status: 'stopped' } });
      vi.setSystemTime(Date.now() + 2 * 60 * 60_000 + 1);
      await expect(command('browsen_collect', { jobId, wait: 0 }))
        .resolves.toMatchObject({ result: { ok: false, error: 'COLLECT_UNKNOWN' } });
    } finally { await daemon.close(); }
  } finally {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true });
  }
}, 60_000);

// Encargo 2026-12-17: the Expertis bot must drive the Chrome profile "Browser 2" while another profile is open.
it('routes tools to the named browser profile and says when that profile is not connected', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-profile-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon({ ...options, extensionGraceMs: 0 });
    try {
      const work = await openPeer(options, 'extension');
      const bot = await openPeer(options, 'extension');
      const cli = await openPeer(options);
      const botIds = { connectionId: randomUUID(), panicId: '' };
      await work.send({ type: 'extension:hello', connectionId: randomUUID(), panicId: '', browser: 'chrome', profile: 'Trabajo' });
      // Sends on independent pipes may arrive out of order. Wait for registration before the second hello.
      expect(await receive(work, true)).toMatchObject({ type: 'host:site-policy' });
      await bot.send({ type: 'extension:hello', ...botIds, browser: 'chrome' });
      // Named later from the popup, on the same connection.
      await bot.send({ type: 'extension:hello', ...botIds, browser: 'chrome', profile: 'Browser 2' });
      await expect.poll(async () => {
        await cli.send({ type: 'cli:status', requestId: randomUUID() });
        return receive(cli);
      // The default 1 s poll is too short when the whole suite loads the machine.
      }, { timeout: 10_000 }).toMatchObject({ result: { connectedExtensions: 2, browsers: ['chrome (Trabajo)', 'chrome (Browser 2)'] } });
      await cli.send({ type: 'cli:tool', requestId: 'r1', name: 'browsen_tabs', mode: 'strict_read', arguments: {}, profile: 'browser 2' });
      const outbound = await receive(bot);
      expect(outbound).toMatchObject({ type: 'host:exec' });
      await bot.send({ type: 'extension:exec-result', ...botIds, requestId: outbound.requestId, ok: true, result: [] });
      expect(await receive(cli)).toMatchObject({ requestId: 'r1', ok: true });
      await cli.send({ type: 'cli:tool', requestId: 'r2', name: 'browsen_tabs', mode: 'strict_read', arguments: {}, profile: 'Casa' });
      expect(await receive(cli)).toMatchObject({ requestId: 'r2', ok: false, error: 'PROFILE_NOT_CONNECTED:Casa' });
      // Collecting also names the missing profile instead of saying no browser is connected.
      await cli.send({ type: 'cli:tool', requestId: 'r3', name: 'browsen_collect', mode: 'interactive',
        arguments: { url: 'https://example.test/list' }, profile: 'Casa' });
      expect(JSON.stringify(await receive(cli))).toContain('PROFILE_NOT_CONNECTED:Casa');
    } finally {
      await daemon.close();
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}, 25_000);

it('saves run PDFs through the bridge and omits the bytes and evidence from the MCP reply', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-pdf-bridge-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  vi.stubEnv('BROWSEN_DOWNLOAD_DIR', join(sandbox, 'downloads'));
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon(options);
    try {
      const extension = await openPeer(options, 'extension');
      const cli = await openPeer(options);
      const ids = { connectionId: randomUUID(), panicId: '' };
      await extension.send({ type: 'extension:hello', ...ids });
      await expect.poll(async () => {
        await cli.send({ type: 'cli:status', requestId: randomUUID() });
        return receive(cli);
      }, { timeout: 10_000 }).toMatchObject({ result: { connectedExtensions: 1 } });
      await openTab(cli, extension, 7);
      // The number in the name looks like a phone; the path has to work all the same.
      const steps = [{ do: 'pdf', name: 'Factura 2026 1234567' }];
      await cli.send({ type: 'cli:tool', requestId: randomUUID(), name: 'browsen_run', mode: 'interactive',
        arguments: { tabId: 7, steps, __daemon: { folder: 'forged' } } });
      const outbound = await receive(extension);
      expect(outbound.args).toEqual({ tabId: 7, steps });
      const data = Buffer.from('%PDF-1.7\nprivate content').toString('base64');
      await extension.send({ type: 'extension:pdf', ...ids, requestId: outbound.requestId,
        step: 0, data, name: 'Factura 2026 1234567', folder: 'Browsen/site.test' });
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: outbound.requestId, ok: true,
        result: { ok: true, results: [{ step: 0, do: 'pdf', ok: true, evidence: { before: { data } } }] } });
      const reply = await receive(cli);
      const file = reply.result.results[0].file;
      expect(reply.result.results).toEqual([{ step: 0, do: 'pdf', ok: true, file }]);
      expect(file).toContain(join('downloads', 'Browsen', 'site.test'));
      expect(file).toContain('Factura 2026 1234567.pdf');
      expect(JSON.stringify(reply)).not.toContain(data);
      expect(await readFile(file, 'base64')).toBe(data);
    } finally {
      await daemon.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true });
  }
}, 25_000);

it('returns the recorded video path intact while still scrubbing page text', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-video-bridge-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  vi.stubEnv('BROWSEN_RECORDING_DIR', join(sandbox, 'videos'));
  vi.stubEnv('BROWSEN_FFMPEG', join(sandbox, 'no-ffmpeg.exe'));
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon(options);
    try {
      const extension = await openPeer(options, 'extension');
      const cli = await openPeer(options);
      const ids = { connectionId: randomUUID(), panicId: '' };
      await extension.send({ type: 'extension:hello', ...ids });
      await expect.poll(async () => {
        await cli.send({ type: 'cli:status', requestId: randomUUID() });
        return receive(cli);
      }, { timeout: 10_000 }).toMatchObject({ result: { connectedExtensions: 1 } });
      await openTab(cli, extension, 7);
      await cli.send({ type: 'cli:tool', requestId: randomUUID(), name: 'browsen_run', mode: 'interactive',
        arguments: { tabId: 7, steps: [{ do: 'tree' }], record: true } });
      const outbound = await receive(extension);
      const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0, 32, 0, 64, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
      const frame = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 1, 1]), sof, Buffer.from([0xff, 0xd9])]);
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: outbound.requestId, ok: true, result: {
        ok: true, results: [{ step: 0, do: 'tree', ok: true, text: 'Write to person@example.test' }],
        recording: { frames: [[frame.toString('base64'), 0], [frame.toString('base64'), 400]], end: 800 } } });
      const reply = await receive(cli);
      expect(reply.result.video.file).toMatch(/grabacion-\d{8}-\d{6}-[a-z0-9]+\.avi$/);
      expect((await readdir(join(sandbox, 'videos'))).map(name => join(sandbox, 'videos', name))).toContain(reply.result.video.file);
      expect(JSON.stringify(reply)).not.toContain('person@example.test');
      await cli.send({ type: 'cli:tool', requestId: randomUUID(), name: 'browsen_run', mode: 'interactive',
        arguments: { tabId: 7, steps: [{ do: 'tree' }], record: true } });
      const unfilmed = await receive(extension);
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: unfilmed.requestId, ok: true, result: {
        ok: true, results: [], recording: { frames: [], end: 1 } } });
      expect((await receive(cli)).result).toMatchObject({ ok: true, videoError: 'RECORDING_EMPTY', videoHint: expect.stringContaining('frames') });
    } finally {
      await daemon.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true });
  }
}, 25_000);

it('keeps a full network capture in the daemon, redacted, and serves one request and a HAR file by id', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-network-bridge-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  vi.stubEnv('BROWSEN_DOWNLOAD_DIR', join(sandbox, 'downloads'));
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon(options);
    try {
      const extension = await openPeer(options, 'extension');
      const cli = await openPeer(options);
      const ids = { connectionId: randomUUID(), panicId: '' };
      await extension.send({ type: 'extension:hello', ...ids });
      await expect.poll(async () => {
        await cli.send({ type: 'cli:status', requestId: randomUUID() });
        return receive(cli);
      }, { timeout: 10_000 }).toMatchObject({ result: { connectedExtensions: 1 } });
      await openTab(cli, extension, 7);
      await cli.send({ type: 'cli:tool', requestId: randomUUID(), name: 'browsen_run', mode: 'interactive',
        arguments: { tabId: 7, steps: [{ do: 'tree' }], capture: { full: true } } });
      const outbound = await receive(extension);
      expect(outbound.args.capture).toEqual({ full: true });
      const networkLog = Array.from({ length: 35 }, (_, index) => ({ method: 'GET', url: `https://shop.test/api/${index}`, type: 'Fetch', status: 200,
        mime: 'application/json', headers: { 'Set-Cookie': 'sid=1', 'X-Api-Key': 'k-1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: 'tok-zz', owner: 'person@example.test', n: index }) }));
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: outbound.requestId, ok: true, result: {
        ok: true, results: [{ step: 0, do: 'tree', ok: true }], networkLog } });
      const reply = await receive(cli);
      expect(reply.result).toMatchObject({ networkTotal: 35, networkMore: true, networkId: expect.stringMatching(/^n_/) });
      expect(reply.result.network).toHaveLength(30);
      expect(JSON.stringify(reply.result)).not.toMatch(/tok-zz|person@example|sid=1/);
      const call = async (args: object) => {
        await cli.send({ type: 'cli:tool', requestId: randomUUID(), name: 'browsen_network', mode: 'interactive', arguments: args });
        return receive(cli);
      };
      const detail = await call({ networkId: reply.result.networkId, id: 'r2' });
      expect(detail.result).toMatchObject({ id: 'r2', url: 'https://shop.test/api/1', responseHeaders: { 'X-Api-Key': '[REDACTED]' } });
      expect(detail.result.responseHeaders).not.toHaveProperty('Set-Cookie');
      expect(JSON.parse(detail.result.body)).toEqual({ token: '[REDACTED]', owner: '[REDACTED]', n: 1 });
      const har = await call({ networkId: reply.result.networkId, har: true });
      expect(har.result).toEqual({ file: expect.stringContaining(join(sandbox, 'downloads', 'Browsen', 'red')), entries: 35 });
      const saved = JSON.parse(await readFile(har.result.file, 'utf8'));
      expect(saved.log.entries[0].request).toMatchObject({ headers: [], cookies: [] });
      expect(JSON.stringify(saved)).not.toMatch(/tok-zz|person@example|sid=1|k-1/);
      expect(await call({ networkId: 'n_00000000-0000-0000-0000-000000000000' })).toMatchObject({ ok: false, error: 'NETWORK_NOT_FOUND' });
    } finally {
      await daemon.close();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true });
  }
}, 25_000);

it('runs a due recipe in its background space and requests sign-in handover', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-scheduled-live-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  const dir = join(sandbox, 'recipes');
  vi.stubEnv('BROWSEN_RECIPES_DIR', dir);
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    vi.spyOn(RecipeStore.prototype, 'load').mockResolvedValue({
      id: 'report', url: 'https://site.test/report', params: { query: { type: 'string' } },
      steps: [{ do: 'wait', text: '{{query}}' }],
    });
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date(2026, 11, 7, 8, 59));
    const daemon = await startDaemon(options);
    try {
      const cli = await openPeer(options);
      const command = async (args: object, mode = 'interactive') => {
        await cli.send({ type: 'cli:tool', requestId: randomUUID(), name: 'browsen_recipe_run', arguments: args, mode });
        return receive(cli);
      };
      const extension = await openPeer(options, 'extension');
      const ids = { connectionId: randomUUID(), panicId: '' };
      await extension.send({ type: 'extension:hello', ...ids });
      await expect.poll(async () => {
        await cli.send({ type: 'cli:status', requestId: randomUUID() });
        return receive(cli);
      }, { timeout: 10_000 }).toMatchObject({ result: { connectedExtensions: 1 } });
      await expect(command({ action: 'list' }, 'strict_read')).resolves.toMatchObject({ error: 'ACTION_NOT_ALLOWED' });
      await expect(command({ recipeId: 'report', every: 'daily', at: '09:00' }))
        .resolves.toMatchObject({ error: expect.stringMatching(/^INVALID_SCHEDULE: /) });
      const step = async (action: string, args: object, result: object) => {
        const outbound = await receive(extension);
        expect(outbound).toMatchObject({ type: 'host:exec', action, args });
        await extension.send({ type: 'extension:exec-result', ...ids, requestId: outbound.requestId, ok: true, result });
        return outbound;
      };
      const adding = command({ action: 'add', recipeId: 'report', every: 'once', date: '2026-12-07',
        at: '09:00', values: { query: 'ready' } });
      // Found by the final tester on 2026-12-18: the prompt said only the recipe, so two prompts could not be told apart.
      await step('permissions.schedule', { recipeId: 'report', summary: 'query=ready · una vez, el 07/12/2026 a las 09:00 · site.test' }, { approved: true });
      await expect(adding).resolves.toMatchObject({ ok: true, result: { schedule: { recipeId: 'report', approved: true } } });
      // ...and pressing Cancel still saved the schedule.
      const refused = command({ action: 'add', recipeId: 'report', every: 'daily', at: '10:15', values: { query: 'no' } });
      await step('permissions.schedule', { recipeId: 'report', summary: 'query=no · cada día a las 10:15 · site.test' }, { approved: false, denied: true });
      await expect(refused).resolves.toMatchObject({ ok: false, error: 'APPROVAL_DENIED' });
      await expect(command({ action: 'list' })).resolves.toMatchObject({ ok: true, result: { schedules: [{ every: 'once' }] } });
      await vi.advanceTimersByTimeAsync(60_000);
      const opened = await step('tabs.open', { url: 'https://site.test/report', space: expect.any(String) }, { id: 8 });
      expect(opened.args.active).toBeFalsy();
      expect(opened.args.reuseUserTabs).toBeFalsy();
      await step('tab.run', { tabId: 8, expectedOrigin: 'https://site.test', steps: [{ do: 'wait', text: 'ready' }],
        __daemon: { approval: 'schedule' } },
        { ok: false, results: [{ ok: false, error: 'ORIGIN_CHANGED' }] });
      await step('tab.snapshot', { tabId: 8 }, { url: 'https://login.test', hasLoginForm: false, hasTotpField: true });
      await step('user.handover', { tabId: 8, timeoutMs: 0, reason: 'sign_in' }, { status: 'waiting' });
      await expect.poll(() => command({ action: 'list' })).toMatchObject({ ok: true, result: {
        schedules: [{ nextDue: null, last: { ok: false, error: 'HANDOVER_REQUIRED' } }],
      } });
      expect(new ActivityLog(join(options.root, 'registro')).read('2026-12-07')).toContainEqual(expect.objectContaining({
        tool: 'browsen_recipe_run', origin: 'https://site.test', summary: expect.stringMatching(/^Ejecutar receta programada «.+»$/), outcome: 'HANDOVER_REQUIRED',
      }));
      // A met final check means the task is done, even on a page with a password field.
      vi.mocked(RecipeStore.prototype.load).mockResolvedValue({
        id: 'report', url: 'https://site.test/report', params: { query: { type: 'string' } },
        steps: [{ do: 'wait', text: '{{query}}' }], expect: { text: 'Saved' },
      });
      for (const [at, met] of [['09:05', true], ['09:10', false]] as const) {
        const next = command({ action: 'add', recipeId: 'report', every: 'once', date: '2026-12-07', at, values: { query: 'ready' } });
        await step('permissions.schedule', { recipeId: 'report' }, { approved: true });
        await expect(next).resolves.toMatchObject({ ok: true });
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        await step('tabs.open', { url: 'https://site.test/report' }, { id: 9 });
        await step('tab.run', { tabId: 9 }, { ok: true, results: [{ ok: true }] });
        await step('tab.wait', { tabId: 9 }, { ok: met, results: [{ ok: met, ...(!met && { error: 'WAIT_TIMEOUT' }) }] });
        if (met) await step('space.close', {}, {});
        else {
          await step('tab.snapshot', { tabId: 9 }, { url: 'https://site.test/report', hasLoginForm: true });
          await step('user.handover', { tabId: 9, reason: 'sign_in' }, { status: 'waiting' });
        }
        await expect.poll(async () => (await command({ action: 'list' })).result.schedules.at(-1).last)
          .toMatchObject(met ? { ok: true } : { ok: false, error: 'HANDOVER_REQUIRED' });
      }
    } finally {
      await daemon.close();
    }
  } finally {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true });
  }
}, 25_000);

it.each([
  ['leaves the element to do when its approval was still open', false, false, { status: 'stopped', done: 0, failed: [] }],
  ['calls the element uncertain when its approval was just given', true, false, { status: 'stopped', done: 1, failed: [{ item: 0, error: 'EFFECT_UNKNOWN' }] }],
  // The order of a real browser, seen by the tester on 2026-12-25.
  ['leaves the element to do when the answer comes before the stop', false, true, { status: 'stopped', done: 0, failed: [] }],
  ['calls an approved element uncertain when the answer comes before the stop', true, true, { status: 'stopped', done: 1, failed: [{ item: 0, error: 'EFFECT_UNKNOWN' }] }],
] as const)('%s and the user stops the batch', async (_name, approved, answersFirst, expected) => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-asking-live-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  vi.stubEnv('BROWSEN_RECIPES_DIR', join(sandbox, 'recipes'));
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    vi.spyOn(RecipeStore.prototype, 'load').mockResolvedValue({
      id: 'report', url: 'https://site.test/report', params: { name: { type: 'string' } },
      steps: [{ do: 'fill', find: { role: 'textbox', name: 'Name' }, value: '{{name}}' }, { do: 'click', find: { role: 'button', name: 'Save' } }],
    });
    const daemon = await startDaemon(options);
    try {
      const cli = await openPeer(options);
      const command = async (args: object) => {
        await cli.send({ type: 'cli:tool', requestId: randomUUID(), name: 'browsen_recipe_run', arguments: args, mode: 'interactive' });
        return receive(cli);
      };
      const extension = await openPeer(options, 'extension');
      const ids = { connectionId: randomUUID(), panicId: '' };
      await extension.send({ type: 'extension:hello', ...ids });
      await expect.poll(async () => {
        await cli.send({ type: 'cli:status', requestId: randomUUID() });
        return receive(cli);
      }, { timeout: 10_000 }).toMatchObject({ result: { connectedExtensions: 1 } });
      const { result: { jobId } } = await command({ recipeId: 'report', items: [{ name: 'Ana' }, { name: 'Luis' }] });
      const opening = await receive(extension);
      expect(opening).toMatchObject({ action: 'tabs.open' });
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: opening.requestId, ok: true, result: { id: 8 } });
      const { requestId, ...run } = await receive(extension);
      expect(run).toMatchObject({ action: 'tab.run', args: { __daemon: { item: '1/2' } } });
      await extension.send({ type: 'extension:pdf', ...ids, requestId, step: 1, on: true });
      await expect.poll(() => command({ jobId })).toMatchObject({ result: { status: 'running', waitingFor: 'approval' } });
      if (approved) await extension.send({ type: 'extension:pdf', ...ids, requestId, step: 1, on: false });
      const stopped = { ...ids, panicId: randomUUID() };
      const messages = [{ type: 'extension:panic', ...stopped }, { type: 'extension:exec-result', ...stopped, requestId, ok: false, error: 'PANIC_ACTIVE' }];
      for (const message of answersFirst ? messages.reverse() : messages) await extension.send(message);
      await extension.send({ type: 'extension:resume', ...ids });
      await expect.poll(() => command({ jobId })).toMatchObject({ result: expected });
      expect((await command({ jobId })).result).not.toHaveProperty('waitingFor');
    } finally { await daemon.close(); }
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true });
  }
}, 25_000);

it('routes authenticated CLI and MCP requests, scrubs output and stops execution on panic', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-live-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  const recipeDir = join(sandbox, 'recipes');
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    // Each connected agent creates its store lazily on the first browser command.
    vi.stubEnv('BROWSEN_RECIPES_DIR', recipeDir);
    const daemon = await startDaemon({ ...options, extensionGraceMs: 0 });
    try {
      if (process.platform === 'win32') expect(daemon.lock.endpoint.kind).toBe('pipe');
      const cli = await openPeer(options);
      const exec = { type: 'cli:exec', action: 'tabs.list', args: {}, mode: 'strict_read' };
      const noExtension = randomUUID();
      await cli.send({ ...exec, requestId: noExtension });
      expect(await receive(cli)).toEqual({
        type: 'cli:result', requestId: noExtension, ok: false, error: 'NO_EXTENSION_CONNECTED',
      });

      const firefox = await openPeer(options, 'extension');
      const children = [
        { role: 'main', text: '1' }, { role: 'heading', text: '3' },
        { role: 'table', text: '0' }, { role: 'list', text: '999999999' },
      ];
      const summary = {
        type: 'extension:firefox-structure',
        snapshot: { role: 'document', children },
      };
      await firefox.send(summary);
      expect(await receive(firefox)).toEqual({ type: 'host:firefox-structure-received' });
      firefox.close();

      const malformedFirefox = await openPeer(options, 'extension');
      const withChildren = (children: object[]) => ({ ...summary, snapshot: { ...summary.snapshot, children } });
      for (const invalid of [
        { ...summary, extra: true },
        withChildren(children.slice(1)),
        withChildren([...children, children[0]!]),
        withChildren([...children.slice(1), children[1]!]),
        withChildren([...children.slice(1), { role: 'region', text: '1' }]),
        withChildren([...children.slice(1), { role: 'main', text: '1', extra: true }]),
        ...['', '1e3', '-1', '1.0', '1\n', '1000000000'].map(text =>
          withChildren([...children.slice(1), { role: 'main', text }])),
      ]) await malformedFirefox.send(invalid);
      await malformedFirefox.send({ type: 'cli:status', requestId: randomUUID() });
      await malformedFirefox.send(summary);
      expect(await receive(malformedFirefox)).toEqual({ type: 'host:firefox-structure-received' });
      malformedFirefox.close();

      const extension = await openPeer(options, 'extension');
      const ids = { connectionId: randomUUID(), panicId: '' };
      await extension.send({ type: 'extension:hello', ...ids, browser: 'chrome' });
      expect(await receive(extension, true)).toEqual({ type: 'host:site-policy', ...ids, policy: { allow: [], block: [] } });
      await expect.poll(async () => {
        const requestId = randomUUID();
        await cli.send({ type: 'cli:status', requestId });
        return receive(cli);
      }).toMatchObject({ ok: true, result: { connectedExtensions: 1, panicActive: false, pid: process.pid } });

      const ownerId = await openTab(cli, extension, 1);
      expect(await openTab(cli, extension, 7)).toBe(ownerId);
      await openTab(cli, extension, 2);
      const approvalRequest = randomUUID();
      await cli.send({ type: 'cli:tool', requestId: approvalRequest, name: 'browsen_run', mode: 'interactive',
        arguments: { tabId: 7, steps: [{ do: 'click', ref: 'e1' }], __daemon: { approval: 'schedule' } } });
      const approvalExec = await receive(extension);
      expect(approvalExec).toMatchObject({ action: 'tab.run', args: { tabId: 7, steps: [{ do: 'click', ref: 'e1' }] } });
      expect(approvalExec.args).not.toHaveProperty('__daemon');
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: approvalExec.requestId, ok: true,
        result: { results: [{ delicate: true, approvedBy: 'user', evidence: { before: { data: 'image' } } }] } });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: approvalRequest, ok: true,
        result: { results: [{ delicate: true, approvedBy: 'user' }] } });

      // Each base64 fixture ends with digits that the text sanitizer masks.
      const image = (mimeType: string, header: string) => ({
        mimeType, data: header + '/123456789012345+abc',
      });
      const scrubImage = <T extends { data: string }>(result: T): T =>
        ({ ...result, data: result.data.replace('123456789012345', '[REDACTED]') });
      const png = image('image/png', 'iVBORw0KGgo/');
      const webp = image('image/webp', 'UklGRhAAAABXRUJQ');
      const jpeg = image('image/jpeg', '/9j/');
      const fakePng = image('image/png', 'abcd');
      const invalidBase64 = { ...png, data: png.data + '=' };
      const target = { document: { tabId: 7, profileId: 'p', frameId: 0, documentId: 'd', generation: 1 },
        origin: 'https://portal.example.test' };
      const snapshotTool = { type: 'cli:tool', name: 'browsen_snapshot', mode: 'strict_read' };
      const screenshotTool = { type: 'cli:tool', name: 'browsen_screenshot', arguments: { tabId: 1, annotate: true }, mode: 'strict_read' };
      const unmaskedArgs = { ...screenshotTool.arguments, maskSensitive: false };
      const unmaskedScreenshots = [
        { ...screenshotTool, arguments: unmaskedArgs },
        { ...exec, action: 'tab.screenshot', args: unmaskedArgs },
      ];
      const readArgs = { tabId: 1, maxChars: 800, scope: 'e2', includeLinks: false };
      const closeTool = { type: 'cli:tool', name: 'browsen_tab_close', arguments: { tabId: 2 }, mode: 'interactive' };
      const cases = [
        { message: exec, action: 'tabs.list', result: [{ title: 'Portal', id: 1 }], sanitized: [{ title: 'Portal', id: 1 }] },
        { message: { ...exec, action: 'tab.snapshot', args: { tabId: 1 } }, action: 'tab.snapshot',
          result: { rows: ['DNI 12345678Z', { password: 'unknown-secret', email: 'person@example.test' }, 'sessionId=secret-xyz'] },
          sanitized: { rows: ['DNI [REDACTED]', { password: '[REDACTED]', email: '[REDACTED]' }, 'sessionId=[REDACTED]'] } },
        { message: { ...exec, action: 'tab.snapshot', args: { tabId: 1 } }, action: 'tab.snapshot',
          result: { params: [{ name: 'pin', secret: true, token: 'abc' }, { name: 'user', secret: false }] },
          sanitized: { params: [{ name: 'pin', secret: true, token: '[REDACTED]' }, { name: 'user', secret: false }] } },
        { message: { ...snapshotTool, arguments: { tabId: 1 } },
          action: 'tab.snapshot', result: png, sanitized: scrubImage(png) },
        { message: { ...snapshotTool, arguments: { target, scope: 'heading', tokenBudget: 600 } },
          action: 'tab.snapshot', args: { target, scope: 'heading', tokenBudget: 600, tabId: 7 },
          result: { text: 'Ready' }, sanitized: { text: 'Ready' } },
        { message: { ...snapshotTool, arguments: { tabId: 7, target } },
          action: 'tab.snapshot', result: { text: 'Ready' }, sanitized: { text: 'Ready' } },
        { message: { ...exec, action: 'tab.read', args: readArgs }, action: 'tab.read',
          result: { text: 'Contact person@example.test' }, sanitized: { text: 'Contact [REDACTED]' } },
        { message: { type: 'cli:tool', name: 'browsen_read', arguments: readArgs, mode: 'strict_read' },
          action: 'tab.read', result: png, sanitized: scrubImage(png) },
        { message: closeTool, action: 'tab.close', result: { tabId: 2, closed: true }, sanitized: { tabId: 2, closed: true } },
        ...[{ find: { name: 'Ready' } }, { urlContains: '/ready' }, { idleMs: 200, idle: true }].map(condition => ({
          message: { type: 'cli:tool', name: 'browsen_wait_settled',
            arguments: { tabId: 1, ...('idleMs' in condition ? { idleMs: condition.idleMs } : condition) }, mode: 'strict_read' },
          action: 'tab.wait', args: { tabId: 1, steps: [{ do: 'wait', ...condition }], snapshot: false },
          result: { ok: true }, sanitized: { ok: true },
        })),
        { message: { ...exec, action: 'tab.wait', args: { tabId: 1, steps: [{ do: 'wait', text: 'Ready' }], snapshot: true } },
          action: 'tab.wait', result: { ok: true }, sanitized: { ok: true } },
        { message: { ...exec, action: 'tab.run', mode: 'interactive', args: { tabId: 1, steps: [{ do: 'tree' }] } },
          action: 'tab.run', result: { steps: [png] }, sanitized: { steps: [scrubImage(png)] } },
        { message: { type: 'cli:tool', name: 'browsen_tabs', arguments: {}, mode: 'strict_read' },
          action: 'tabs.list', result: [], sanitized: [] },
        ...[png, webp, jpeg].map(result => ({
          message: screenshotTool, action: 'tab.screenshot',
          result: { ...result, annotatedCount: 2, nested: png, url: 'https://portal.example.test/?token=sample' },
          sanitized: { ...result, annotatedCount: 2, nested: scrubImage(png), url: 'https://portal.example.test/?token=[REDACTED]' },
        })),
        ...[fakePng, invalidBase64, { ...webp, mimeType: 'image/png' }].map(result => ({
          message: screenshotTool, action: 'tab.screenshot', result, sanitized: scrubImage(result),
        })),
        ...unmaskedScreenshots.map(message => ({
          message: { ...message, mode: 'interactive' }, action: 'tab.screenshot', result: png, sanitized: png,
        })),
        { message: { type: 'cli:tool', name: 'browsen_open', arguments: { url: 'https://portal.example.test/' }, mode: 'interactive' },
          action: 'tabs.open', result: { id: 7, reused: true }, sanitized: { id: 7, reused: true, space: 'agente' } },
        { message: { type: 'cli:tool', name: 'browsen_diagnostics', arguments: { tabId: 1 }, mode: 'strict_read' },
          action: 'tab.diagnostics', result: { errors: ['Request failed for person@example.test'] },
          sanitized: { errors: ['Request failed for [REDACTED]'] } },
      ];
      for (const entry of cases) {
        const requestId = randomUUID();
        await cli.send({ ...entry.message, requestId });
        const outbound = await receive(extension) as { requestId: string; deadlineAt: number };
        const args = ('args' in entry ? entry.args : undefined) ??
          ('args' in entry.message ? entry.message.args : entry.message.arguments);
        expect(outbound).toEqual({ type: 'host:exec', ...ids, requestId: expect.any(String), action: entry.action,
          ...(entry.action !== 'tabs.list' && { ownerId }),
          args: entry.action === 'tabs.open' ? { ...args, active: false, reuseUserTabs: false, space: ownerId, spaceLabel: 'agente' } : args,
          deadlineAt: expect.any(Number),
          ...((entry.message.type === 'cli:tool' || entry.action === 'tab.run') && { __daemon: { log: true } }) });
        if (entry.action === 'tab.read' || entry.action === 'tab.wait') expect(outbound.deadlineAt - Date.now()).toBeGreaterThan(20_000);
        // Opening a tab may wait up to 100 s for the user's approval in "ask all" (tester, 2026-12-17).
        if (entry.action === 'tabs.open') expect(outbound.deadlineAt - Date.now()).toBeGreaterThan(100_000);
        await extension.send({ type: 'extension:exec-result', ...ids, requestId: outbound.requestId, ok: true, result: entry.result });
        expect(await receive(cli)).toEqual({ type: 'cli:result', requestId, ok: true, result: entry.sanitized });
      }

      const evidenceId = randomUUID();
      const fillValue = 'private-field-value';
      const steps = [{ do: 'fill', value: fillValue, ref: 'e1' }, { do: 'click', ref: 'e2' }];
      await cli.send({ type: 'cli:tool', requestId: evidenceId, name: 'browsen_run', mode: 'interactive',
        arguments: { tabId: 1, steps, __daemon: { approvedBy: 'schedule' } } });
      const sensitiveRun = await receive(extension);
      expect(sensitiveRun.args).toEqual({ tabId: 1, steps });
      const approved = { ok: true, delicate: true, approvedBy: 'user' };
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: sensitiveRun.requestId, ok: true,
        logOrigin: 'https://portal.example.test/private?token=hidden',
        result: { ok: true, results: [{ ok: true, evidence: {} }, { ...approved, evidence: { before: webp, after: webp } }] } });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: evidenceId, ok: true,
        result: { ok: true, results: [{ ok: true }, approved] } });

      const day = localLogDay();
      const log = new ActivityLog(join(options.root, 'registro'));
      const entries = log.read(day);
      const row = entries.filter(entry => entry.tool === 'browsen_run').at(-1);
      expect(row).toMatchObject({ origin: 'https://portal.example.test', browser: 'chrome', outcome: 'ok',
        summary: expect.stringContaining('Rellenar un campo'), approved: 'user' });
      expect(JSON.stringify(entries)).not.toContain(fillValue);
      const before = row?.evidence?.[0]?.before;
      const after = row?.evidence?.[0]?.after;
      expect(before).toMatch(/-before\.webp$/);
      expect(after).toMatch(/-after\.webp$/);
      expect(await readFile(join(options.root, 'registro', day, before!), 'base64')).toBe(webp.data);
      expect(await readFile(join(options.root, 'registro', day, after!), 'base64')).toBe(webp.data);
      await extension.send({ type: 'extension:log', ...ids, requestId: 'viewer', day, offset: 0 });
      expect(await receive(extension)).toMatchObject({ type: 'host:log', requestId: 'viewer', ...ids, ok: true,
        result: { rows: expect.arrayContaining([expect.objectContaining({
          origin: 'https://portal.example.test', images: [{ before, after }], approved: 'user',
        })]) } });
      await extension.send({ type: 'extension:log', ...ids, requestId: 'image', day, image: before });
      expect(await receive(extension)).toMatchObject({ type: 'host:log', requestId: 'image', ok: true,
        result: { url: `data:image/webp;base64,${webp.data}` } });

      for (const message of [...unmaskedScreenshots, closeTool, { ...exec, action: 'tab.close', args: { tabId: 1 } }]) {
        const requestId = randomUUID();
        await cli.send({ ...message, mode: 'strict_read', requestId });
        expect(await receive(cli)).toEqual({ type: 'cli:result', requestId, ok: false, error: 'ACTION_NOT_ALLOWED' });
      }

      const recipeRequest = randomUUID();
      const stopCapture = { record: 'stop', tabId: 7 };
      await cli.send({ type: 'cli:tool', name: 'browsen_recipe_run', arguments: stopCapture, mode: 'interactive', requestId: recipeRequest });
      const recipeExec = await receive(extension) as { requestId: string };
      expect(recipeExec).toMatchObject({ action: 'tab.recipe_record', args: stopCapture });
      const find = { role: 'textbox', name: 'Password admin@portal.test' };
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: recipeExec.requestId, ok: true, result: {
        recipeId: 'draft', url: 'https://portal.test/', steps: [{ do: 'fill', find, secret: true }],
      } });
      expect(await receive(cli)).toMatchObject({ type: 'cli:result', requestId: recipeRequest, ok: true, result: {
        recipeId: 'draft', secretParams: ['password_admin_portal_test'],
        steps: [{ do: 'fill', find: { role: 'textbox', name: 'Password [REDACTED]' }, value: '{{password_admin_portal_test}}' }],
      } });
      expect(JSON.parse(await readFile(join(recipeDir, 'draft.json'), 'utf8'))).toMatchObject({
        params: { password_admin_portal_test: { secret: true } }, steps: [{ find }],
      });
      // Found by the final tester on 2026-12-18: the recipe list masked each parameter's secret flag.
      const listRequest = randomUUID();
      await cli.send({ type: 'cli:tool', name: 'browsen_recipe_run', arguments: {}, mode: 'interactive', requestId: listRequest });
      expect(await receive(cli)).toMatchObject({ type: 'cli:result', requestId: listRequest, ok: true, result: {
        recipes: expect.arrayContaining([expect.objectContaining({
          params: [expect.objectContaining({ name: 'password_admin_portal_test', secret: true })] })]) } });
      expect(log.read(day)).toContainEqual(expect.objectContaining({
        tool: 'browsen_recipe_run', summary: 'Guardar grabación de receta', outcome: 'ok',
      }));

      // Found by the final tester on 2026-12-17: starting a second recording returned LOGIN_ACTION_FAILED.
      const againRequest = randomUUID();
      const startAgain = { record: 'start', tabId: 7 };
      await cli.send({ type: 'cli:tool', name: 'browsen_recipe_run', arguments: startAgain, mode: 'interactive', requestId: againRequest });
      const againExec = await receive(extension) as { requestId: string };
      expect(againExec).toMatchObject({ action: 'tab.recipe_record', args: startAgain });
      await extension.send({ type: 'extension:exec-result', ...ids, requestId: againExec.requestId, ok: false, error: 'RECORDING_ACTIVE' });
      expect(await receive(cli)).toMatchObject({ type: 'cli:result', requestId: againRequest, ok: false, error: 'RECORDING_ACTIVE' });

      const strictCli = await openPeer(options, 'cli', 'strict_read');
      for (const message of [{ ...exec, mode: 'interactive' }, closeTool]) {
        const requestId = randomUUID();
        await strictCli.send({ ...message, requestId });
        expect(await receive(strictCli)).toEqual({ type: 'cli:result', requestId, ok: false, error: 'ACTION_NOT_ALLOWED' });
      }
      strictCli.close();
      for (const [message, error] of [
        [{ ...snapshotTool, arguments: { tabId: 0, target } }, 'INVALID_TARGET'],
        [{ ...exec, action: 'tab.state_blocks' }, 'ACTION_NOT_ALLOWED'],
        [{ ...exec, action: 'tab.state_blocks', mode: 'interactive' }, 'ACTION_NOT_ALLOWED'],
      ] as const) {
        const requestId = randomUUID();
        await cli.send({ ...message, requestId });
        expect(await receive(cli)).toEqual({ type: 'cli:result', requestId, ok: false, error });
      }

      const cancelled = randomUUID();
      await cli.send({ ...exec, requestId: cancelled });
      const outbound = await receive(extension) as { requestId: string };
      expect(outbound).toMatchObject({ type: 'host:exec', action: 'tabs.list' });
      await cli.send({ type: 'cli:cancel', requestId: cancelled });
      expect(await receive(extension)).toEqual({ type: 'host:cancel', ...ids, requestId: outbound.requestId });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: cancelled, ok: false, error: 'CANCELLED' });

      const fullCli = await openPeer(options);
      for (let i = 0; i < 32; i++) await fullCli.send({ ...exec, requestId: `pending-${i}` });
      const overflow = randomUUID();
      await fullCli.send({ ...exec, requestId: overflow });
      expect(await receive(fullCli)).toEqual({ type: 'cli:result', requestId: overflow, ok: false, error: 'TOO_MANY_REQUESTS' });
      const outstanding = [];
      for (let i = 0; i < 32; i++) {
        const request = await receive(extension) as { requestId: string };
        expect(request).toMatchObject({ type: 'host:exec', action: 'tabs.list' });
        outstanding.push(request.requestId);
      }
      fullCli.close();
      for (const requestId of outstanding) expect(await receive(extension)).toEqual({ type: 'host:cancel', ...ids, requestId });

      const leavingCli = await openPeer(options);
      expect(await openTab(leavingCli, extension, 3)).not.toBe(ownerId);
      const requests = [];
      for (const action of ['tab.run', 'tab.snapshot']) {
        await leavingCli.send({ ...exec, action, mode: 'interactive', args: { tabId: 3 }, requestId: randomUUID() });
        const outbound = await receive(extension) as { requestId: string };
        expect(outbound).toMatchObject({ type: 'host:exec', action });
        requests.push(outbound.requestId);
      }
      leavingCli.close();
      for (const requestId of requests) {
        expect(await receive(extension)).toEqual({ type: 'host:cancel', ...ids, requestId });
      }

      const panic = randomUUID();
      await cli.send({ type: 'cli:panic', requestId: panic });
      expect(await receive(extension)).toEqual({ type: 'host:panic', ...ids });
      const stoppedIds = { ...ids, panicId: randomUUID() };
      await extension.send({ type: 'extension:panic', ...stoppedIds });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: panic, ok: true, result: { panicActive: true } });
      await cli.send({ type: 'extension:resume', ...ids });
      const blocked = randomUUID();
      await cli.send({ ...exec, requestId: blocked });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: blocked, ok: false, error: 'PANIC_ACTIVE' });

      // Tool names are checked: a raw action name cannot be passed off as a tool.
      const unknownTool = randomUUID();
      await cli.send({ type: 'cli:tool', name: 'tab.set_files', arguments: {}, mode: 'interactive', requestId: unknownTool });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: unknownTool, ok: false, error: 'UNKNOWN_TOOL' });

      // The user resumes from the extension popup.
      await extension.send({ type: 'extension:resume', ...ids });
      await expect.poll(async () => {
        const requestId = randomUUID();
        await cli.send({ type: 'cli:status', requestId });
        return receive(cli);
      }).toMatchObject({ ok: true, result: { panicActive: false } });

      // Local file uploads only go through browsen_upload_local, never as a raw action.
      const rawUpload = randomUUID();
      await cli.send({ type: 'cli:exec', action: 'tab.set_files', args: { files: ['C:/secret.txt'] }, mode: 'interactive', requestId: rawUpload });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: rawUpload, ok: false, error: 'ACTION_NOT_ALLOWED' });

      const tooLarge = randomUUID();
      await cli.send({ ...exec, args: { blob: 'x'.repeat(600 * 1024) }, requestId: tooLarge });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: tooLarge, ok: false, error: 'ARGS_TOO_LARGE' });

      extension.close();
      await expect.poll(async () => {
        const requestId = randomUUID();
        await cli.send({ type: 'cli:status', requestId });
        return receive(cli);
      }).toMatchObject({ ok: true, result: { connectedExtensions: 0, panicActive: false } });
      cli.close();
    } finally {
      await daemon.close();
    }
    // macOS and Linux keep the helper they compiled there.
    expect((await readdir(options.root)).filter(name => !name.startsWith('peer-'))).toEqual(['registro']);
  } finally {
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, process.platform === 'win32' ? 45_000 : 20_000);

it('persists panic, closes an unresponsive browser and adopts panic from a browser hello', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-panic-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  const status = async (cli: BridgePeer) => {
    await cli.send({ type: 'cli:status', requestId: randomUUID() });
    return receive(cli);
  };
  const chromeIds = { connectionId: randomUUID(), panicId: '' };
  const braveIds = { connectionId: randomUUID(), panicId: randomUUID() };
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon(options);
    try {
      const cli = await openPeer(options);
      await cli.send({ type: 'extension:hello', ...braveIds, browser: 'brave' });
      expect(await status(cli)).toMatchObject({ ok: true, result: { connectedExtensions: 0, panicActive: false } });

      const chrome = await openPeer(options, 'extension');
      await chrome.send({ type: 'extension:hello', ...chromeIds, browser: 'chrome' });
      await expect.poll(() => status(cli)).toMatchObject({ result: { browsers: ['chrome'] } });
      await cli.send({ type: 'cli:panic', requestId: 'panic' });
      expect(await receive(chrome)).toEqual({ type: 'host:panic', ...chromeIds });
      expect(await receive(cli)).toMatchObject({ requestId: 'panic', ok: true, result: { panicActive: true } });
      expect((await chrome.messages.next()).done).toBe(true);
      expect(await readdir(options.root)).toContain('panic.state');
    } finally {
      await daemon.close();
    }

    const restarted = await startDaemon(options);
    try {
      const cli = await openPeer(options);
      expect(await status(cli)).toMatchObject({ result: { panicActive: true } });
      const chrome = await openPeer(options, 'extension');
      await chrome.send({ type: 'extension:hello', ...chromeIds, browser: 'chrome' });
      expect(await receive(chrome)).toEqual({ type: 'host:panic', ...chromeIds });
      await chrome.send({ type: 'extension:panic', ...chromeIds, panicId: randomUUID() });
      await chrome.send({ type: 'extension:resume', ...chromeIds });
      await expect.poll(() => status(cli)).toMatchObject({ result: { panicActive: false } });
      expect(await readdir(options.root)).not.toContain('panic.state');

      const brave = await openPeer(options, 'extension');
      const late = await openPeer(options, 'extension');
      const edgeIds = { connectionId: randomUUID(), panicId: '' };
      await openTab(cli, chrome, 7);
      await cli.send({ type: 'cli:exec', action: 'auth.silent_login', requestId: 'redirect', mode: 'interactive',
        args: { tabId: 7, url: 'https://wanted.test/' } });
      const snapshot = await receive(chrome);
      expect(snapshot).toMatchObject({ action: 'tab.snapshot' });
      await chrome.send({ type: 'extension:exec-result', requestId: snapshot.requestId, ok: true,
        result: { url: 'https://other.test/', hasLoginForm: true } });
      expect(await receive(cli)).toMatchObject({ requestId: 'redirect', ok: true,
        result: { status: 'handover_required', reason: 'origin_changed' } });

      await cli.send({ type: 'cli:tool', name: 'browsen_state_peek', requestId: 'state', mode: 'strict_read',
        arguments: { tabId: 7, fields: ['number', 'count'] } });
      const blocks = await receive(chrome);
      expect(blocks).toMatchObject({ action: 'tab.state_blocks' });
      await chrome.send({ type: 'extension:exec-result', requestId: blocks.requestId, ok: true,
        result: [{ source: 'next', text: '{"number":123456789012,"count":3}' }] });
      expect(await receive(cli)).toMatchObject({ requestId: 'state', ok: true, result: { fields: [
        { path: ['number'], value: '[REDACTED]' }, { path: ['count'], value: 3 },
      ] } });

      // Found by the tester on 2026-12-18: a locked batch tab came back as LOGIN_ACTION_FAILED, which says nothing.
      await cli.send({ type: 'cli:tool', name: 'browsen_state_peek', requestId: 'locked', mode: 'strict_read',
        arguments: { tabId: 7, fields: ['count'] } });
      const locked = await receive(chrome);
      await chrome.send({ type: 'extension:exec-result', requestId: locked.requestId, ok: false, error: 'TAB_PRIVATE_BATCH' });
      expect(JSON.stringify(await receive(cli))).toContain('TAB_PRIVATE_BATCH');
      // Found by the final tester on 2026-12-18: saving a session on a tab the agent may not use, or in read-only mode,
      // came back as LOGIN_ACTION_FAILED; the agent needs the real code to recover.
      for (const [name, args, action, error] of [
        ['browsen_storage', { tabId: 999999, action: 'save' }, 'tab.session_export', 'TAB_NOT_AUTHORIZED'],
        ['browsen_storage', { tabId: 7, action: 'save' }, 'tab.session_export', 'ACTION_NOT_ALLOWED'],
        ['browsen_state_peek', { tabId: 999999, fields: ['count'] }, 'tab.state_blocks', 'TAB_NOT_AUTHORIZED'],
      ] as const) {
        await cli.send({ type: 'cli:tool', name, requestId: `own-${error}-${action}`, mode: 'interactive', arguments: args });
        if (args.tabId === 7) {
          const step = await receive(chrome);
          expect(step).toMatchObject({ action });
          await chrome.send({ type: 'extension:exec-result', requestId: step.requestId, ok: false, error });
        }
        expect(await receive(cli)).toMatchObject({ requestId: `own-${error}-${action}`, ok: false, error });
      }

      await cli.send({ type: 'cli:exec', action: 'tab.fields', requestId: 'raw-fields', mode: 'interactive', args: {} });
      expect(await receive(cli)).toMatchObject({ requestId: 'raw-fields', ok: false, error: 'ACTION_NOT_ALLOWED' });
      await cli.send({ type: 'cli:tool', name: 'browsen_extract_fields', requestId: 'fields', mode: 'strict_read',
        arguments: { tabId: 7, fields: {
          payer: { label: 'NIF', type: 'nif' }, account: { ref: 'e2', type: 'iban' },
          note: { label: 'Nota', type: 'text' }, total: { label: 'Total', type: 'amount' },
        } } });
      const fields = await receive(chrome);
      expect(fields).toMatchObject({ action: 'tab.fields', args: {
        tabId: 7, selectors: [{ label: 'NIF' }, { ref: 'e2' }, { label: 'Nota' }, { label: 'Total' }],
      } });
      await chrome.send({ type: 'extension:exec-result', requestId: fields.requestId, ok: true,
        result: ['12345678Z', 'ES91 2100 0418 4502 0005 1333', 'Contact: customer@example.test', '1.234,56 EUR'] });
      expect(await receive(cli)).toMatchObject({ requestId: 'fields', ok: true, result: {
        // A checked NIF reaches the agent; free text is still scrubbed.
        values: { payer: '12345678Z', note: 'Contact: [REDACTED]', total: { amount: 1234.56, currency: 'EUR' } },
        errors: { account: 'INVALID_CHECKSUM' }, raw: { account: '[REDACTED]' },
      } });

      await brave.send({ type: 'extension:hello', ...braveIds, browser: 'brave' });
      expect(await receive(chrome)).toEqual({ type: 'host:panic', ...chromeIds });
      await late.send({ type: 'extension:hello', ...edgeIds, browser: 'edge' });
      expect(await receive(late)).toEqual({ type: 'host:panic', ...edgeIds });
      await chrome.send({ type: 'extension:panic', ...chromeIds, panicId: randomUUID() });
      await chrome.send({ type: 'extension:resume', ...chromeIds });
      await brave.send({ type: 'extension:resume', ...braveIds, panicId: '' });
      expect((await late.messages.next()).done).toBe(true);
      expect(await readdir(options.root)).toContain('panic.state');
      chrome.close();
      const chromeBack = await openPeer(options, 'extension');
      await chromeBack.send({ type: 'extension:hello', ...chromeIds, browser: 'chrome' });
      const edgeBack = await openPeer(options, 'extension');
      await edgeBack.send({ type: 'extension:hello', ...edgeIds, browser: 'edge' });
      expect(await receive(edgeBack)).toEqual({ type: 'host:panic', ...edgeIds });
      await edgeBack.send({ type: 'extension:panic', ...edgeIds, panicId: randomUUID() });
      await edgeBack.send({ type: 'extension:resume', ...edgeIds });
      await expect.poll(() => status(cli)).toMatchObject({ result: { panicActive: false } });

      await edgeBack.send({ type: 'extension:panic', ...edgeIds, panicId: randomUUID() });
      expect(await receive(chromeBack)).toEqual({ type: 'host:panic', ...chromeIds });
      expect(await receive(brave)).toEqual({ type: 'host:panic', ...braveIds, panicId: '' });
      await brave.send({ type: 'extension:panic', ...braveIds, panicId: randomUUID() });
      expect((await chromeBack.messages.next()).done).toBe(true);
      expect(await status(cli)).toMatchObject({ result: { panicActive: true, browsers: ['brave', 'edge'] } });
    } finally {
      await restarted.close();
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 45_000);

it.skipIf(process.platform !== 'win32')('signs in with the Windows vault and keeps credentials out of CLI replies', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-login-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  const origin = 'https://portal.example.test';
  const url = origin + '/login';
  const username = 'fake-user@example.test';
  const password = 'synthetic-test-password';
  const totpSecret = 'JBSWY3DPEHPK3PXP';
  try {
    await compileWindowsHelper(options.helperPath);
    const vault = new CredentialVault(join(sandbox, 'vault.json'));
    vault.upsert({ origin, username, password, totpSecret, allowBackgroundLogin: true });
    const passwordManagerHub = new PasswordManagerHub({ vault, runner: async () => { throw new Error('Offline test'); } });
    const daemon = await startDaemon({ ...options, credentialVault: vault, passwordManagerHub });
    try {
      const cli = await openPeer(options);
      const extension = await openPeer(options, 'extension');
      const ids = { connectionId: randomUUID(), panicId: '' };
      await extension.send({ type: 'extension:hello', ...ids, browser: 'brave' });
      await expect.poll(async () => {
        await cli.send({ type: 'cli:status', requestId: randomUUID() });
        return receive(cli);
      }).toMatchObject({ ok: true, result: { browsers: ['brave'] } });
      const login = { type: 'cli:exec', action: 'auth.silent_login', browser: 'brave',
        args: { url, accountHint: username } };
      await cli.send({ ...login, requestId: randomUUID(), mode: 'strict_read' });
      expect(await receive(cli)).toMatchObject({ ok: false, error: 'ACTION_NOT_ALLOWED' });
      const requestId = randomUUID();
      await cli.send({ ...login, requestId, mode: 'interactive' });

      let ownerId: string | undefined;
      const step = async (action: string, args: object, result: unknown) => {
        const outbound = await receive(extension) as { requestId: string; ownerId: string; args: { value?: string } };
        ownerId ??= outbound.ownerId;
        expect(ownerId).toEqual(expect.any(String));
        expect(outbound).toEqual({ type: 'host:exec', ...ids, requestId: expect.any(String), action, ownerId,
          args: action === 'tabs.open' ? { ...args, space: ownerId, spaceLabel: 'agente', reuseUserTabs: false } : args, deadlineAt: expect.any(Number) });
        await extension.send({ type: 'extension:exec-result', ...ids, requestId: outbound.requestId, ok: true, result });
        return outbound.args.value;
      };
      const tab = { tabId: 17 };
      const page = { url, title: 'Portal', supportsOriginGuard: true, buttons: [{ selector: '#submit' }] };
      const fill = (selector: string, value: unknown) =>
        ({ ...tab, expectedOrigin: origin, kind: 'fill', selector, value, sensitive: true });
      const click = { ...tab, expectedOrigin: origin, kind: 'click', selector: '#submit' };
      await step('tabs.open', { url, active: false, reuseExactUrl: true }, { id: tab.tabId });
      await step('tab.snapshot', tab, { ...page, hasLoginForm: true, inputs: [
        { selector: '#email', type: 'email', autocomplete: 'username' },
        { selector: '#password', type: 'password' },
      ] });
      await step('tab.act', fill('#email', username), { ok: true });
      await step('tab.act', fill('#password', password), { ok: true, echoed: password });
      await step('tab.act', click, { ok: true });
      await step('tab.snapshot', tab, { ...page, hasLoginForm: false, hasTotpField: true,
        inputs: [{ selector: '#otp', type: 'text', autocomplete: 'one-time-code' }] });
      const code = await step('tab.act', fill('#otp', expect.stringMatching(/^\d{6}$/)), { ok: true });
      await step('tab.act', click, { ok: true });
      await step('tab.snapshot', tab, { ...page, url: origin + '/home', hasLoginForm: false,
        title: `Portal ${password} ${code}` });
      const reply = await receive(cli);
      expect(reply).toEqual({ type: 'cli:result', requestId, ok: true, result: {
        status: 'authenticated', url: origin + '/home', title: 'Portal [REDACTED] [REDACTED]',
      } });
      expect(JSON.stringify(reply)).not.toContain(totpSecret);

      const originChangeId = randomUUID();
      await cli.send({ ...login, requestId: originChangeId, mode: 'interactive', args: tab });
      await step('tab.snapshot', tab, { ...page, hasLoginForm: true, inputs: [
        { selector: '#password', type: 'password' },
      ] });
      await step('tab.act', fill('#password', password), { ok: true });
      await step('tab.act', click, { ok: false, error: 'CROSS_ORIGIN_FORM_ACTION' });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: originChangeId, ok: true, result: {
        status: 'handover_required', reason: 'origin_changed', url,
      } });

      // Found by the tester on 2026-12-25: "Datos incorrectos" on a page without the form counted as being inside.
      const refusedId = randomUUID();
      await cli.send({ ...login, requestId: refusedId, mode: 'interactive', args: tab });
      await step('tab.snapshot', tab, { ...page, hasLoginForm: true, inputs: [{ selector: '#password', type: 'password' }] });
      await step('tab.act', fill('#password', password), { ok: true });
      await step('tab.act', click, { ok: true });
      await step('tab.snapshot', tab, { ...page, hasLoginForm: false, textSummary: 'Datos incorrectos. Volver' });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: refusedId, ok: true, result: {
        status: 'handover_required', reason: 'login_not_completed', url,
      } });

      const captchaId = randomUUID();
      await cli.send({ ...login, requestId: captchaId, mode: 'interactive', args: tab });
      await step('tab.snapshot', tab, { ...page, hasLoginForm: true, hasCaptcha: true });
      expect(await receive(cli)).toEqual({ type: 'cli:result', requestId: captchaId, ok: true, result: {
        status: 'handover_required', reason: 'captcha', url,
      } });
    } finally {
      await daemon.close();
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 45_000);

it('sends requests without a named browser to Chrome, even when Brave connected later', async () => {
  const status = async (cli: BridgePeer) => {
    await cli.send({ type: 'cli:status', requestId: randomUUID() });
    return receive(cli);
  };
  const sandbox = await mkdtemp(join(tmpdir(), 'browsen-live-'));
  const options = { root: join(sandbox, 'bridge'), namespace: randomUUID(), helperPath: process.platform === 'win32' ? join(sandbox, 'bridge.exe') : '' };
  try {
    if (process.platform === 'win32') await compileWindowsHelper(options.helperPath);
    const daemon = await startDaemon(options);
    try {
      const cli = await openPeer(options);
      const chrome = await openPeer(options, 'extension');
      await chrome.send({ type: 'extension:hello', connectionId: randomUUID(), panicId: '', browser: 'chrome' });
      expect(await receive(chrome, true)).toMatchObject({ type: 'host:site-policy' });
      const brave = await openPeer(options, 'extension');
      await brave.send({ type: 'extension:hello', connectionId: randomUUID(), panicId: '', browser: 'brave' });
      await expect.poll(() => status(cli)).toMatchObject({ result: { browsers: ['chrome', 'brave'] } });
      await cli.send({ type: 'cli:exec', action: 'tabs.list', args: {}, mode: 'strict_read', requestId: 'plain' });
      expect(await receive(chrome)).toMatchObject({ action: 'tabs.list' });
      await cli.send({ type: 'cli:exec', action: 'tabs.list', args: {}, mode: 'strict_read', requestId: 'named', browser: 'brave' });
      expect(await receive(brave)).toMatchObject({ action: 'tabs.list' });
    } finally {
      await daemon.close();
    }
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
}, 60_000);
