import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BidiDriver, openFirefoxBidiSession } from '../src/bidi/bidi-driver.js';
import type { FirefoxDriverOptions } from '../src/bidi/bidi-driver.js';
import { buildFirefoxLaunchCommand, createFirefoxRequestFilter, detectFirefox, isFirefox160OrNewer } from '../src/bidi/launcher.js';
import { BidiConnectionError, BidiMultiplexer, BidiProtocolError } from '../src/bidi/multiplexer.js';

class Socket extends EventTarget {
  readonly frames: { id: number; method: string; params: Record<string, unknown> }[] = [];
  readonly close = vi.fn();
  send(frame: string) { this.frames.push(JSON.parse(frame)); }
  receive(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
  reply(id: number, result: unknown = {}) { this.receive({ id, type: 'success', result }); }
}

const signal = () => new AbortController().signal;
const scope = { origin: 'https://example.com', document: {
  profileId: 'firefox', tabId: 1, frameId: 0, documentId: 'document-1', generation: 0,
} };
const target = { ...scope, mode: 'interactive' as const, selected: true, state: 'active' as const, realm: 'realm-1' };
const request = { ...scope, principal: { clientId: 'client-1', deviceId: 'device-1' }, stepId: 'step-1' };
const command = { requestId: 'request-1', idempotencyKey: 'key-1', timeoutMs: 1_000, grantId: 'grant-1' };
const structure = { role: 'document', children: [{ role: 'table', text: '2' }] };
const authority = {
  liveTarget: () => target,
  authorize: () => 'allow' as const,
  onLifecycle: vi.fn(() => () => {}),
};
const snapshot = { ...request, action: { kind: 'snapshot' as const } };
const scroll = { ...request, action: { kind: 'scroll' as const, deltaX: 0, deltaY: 15 } };

describe('Firefox driver modes', () => {
  it('reports confirmed BiDi errors for reads and actions and keeps the connection usable', async () => {
    const socket = new Socket();
    const session = new BidiMultiplexer(socket);
    const driver = new BidiDriver({ ...authority, mode: 'bidi_dedicated', session, consentGranted: true });
    const reading = driver.execute(command, snapshot, signal());
    const scrolling = driver.execute(command, scroll, signal());
    socket.receive({ id: 1, type: 'error', error: 'invalid argument', message: 'Invalid target' });
    socket.receive({ id: 2, type: 'error', error: 'no such frame', message: 'Frame is gone' });
    await expect(reading).resolves.toMatchObject({
      outcome: 'failed', error: { code: 'INVALID_REQUEST', message: 'BiDi invalid argument: Invalid target' },
    });
    await expect(scrolling).resolves.toMatchObject({
      outcome: 'failed', error: { code: 'STALE_REF', message: 'BiDi no such frame: Frame is gone' },
    });
    const next = driver.execute(command, snapshot, signal());
    socket.reply(3, { type: 'success', result: { type: 'string', value: JSON.stringify(structure) } });
    await expect(next).resolves.toMatchObject({ outcome: 'applied', snapshot: structure });
    const interrupted = driver.execute(command, snapshot, signal());
    socket.dispatchEvent(new Event('close'));
    await expect(interrupted).resolves.toMatchObject({ outcome: 'failed', error: { code: 'DISCONNECTED' } });
  });

  it('reports only selected-tab capture for an ordinary profile and forwards subscriptions', async () => {
    const captureSelected = vi.fn(async () => structure);
    const driver = new BidiDriver({ ...authority, mode: 'webextension_limited', captureSelected });
    expect(driver.kind).toBe('webextension');
    expect(driver.capabilities).toEqual({ security: [], features: ['snapshot'] });
    const listener = vi.fn();
    driver.subscribe(listener)();
    expect(authority.onLifecycle).toHaveBeenCalledWith(listener);
    expect(await driver.execute(command, snapshot, signal())).toEqual({
      stepId: request.stepId, outcome: 'applied', snapshot: structure,
    });
    expect(await driver.execute(command, scroll, signal())).toMatchObject({ error: { code: 'CAPABILITY_INCOMPATIBLE' } });
    expect(captureSelected).toHaveBeenCalledTimes(1);
  });

  it('denies a hidden tab, revoked permission and stale document before extension capture', async () => {
    const captureSelected = vi.fn(async () => structure);
    const options = { ...authority, mode: 'webextension_limited' as const, captureSelected };
    for (const [override, code] of [
      [{ liveTarget: () => ({ ...target, selected: false }) }, 'POLICY_DENIED'],
      [{ liveTarget: () => ({ ...target, document: { ...scope.document, generation: 1 } }) }, 'STALE_REF'],
      [{ authorize: () => 'GRANT_REVOKED' as const }, 'GRANT_REVOKED'],
    ] as const) {
      expect(await new BidiDriver({ ...options, ...override }).execute(command, snapshot, signal()))
        .toMatchObject({ outcome: 'failed', error: { code } });
    }
    expect(captureSelected).not.toHaveBeenCalled();
  });

  it('requires explicit BiDi consent and runs fixed commands against the authorized realm', async () => {
    const socket = new Socket();
    await expect(openFirefoxBidiSession(socket, false, signal())).rejects.toThrow(/consent/);
    expect(socket.frames).toEqual([]);
    const opening = openFirefoxBidiSession(socket, true, signal());
    expect(socket.frames[0]).toMatchObject({ method: 'session.new' });
    socket.reply(1);
    const session = await opening;
    const options: FirefoxDriverOptions = { ...authority, mode: 'bidi_dedicated', session, consentGranted: true };
    const driver = new BidiDriver(options);
    expect(driver.kind).toBe('bidi');
    expect(driver.capabilities.features).toEqual(['snapshot', 'scroll']);
    const reading = driver.execute(command, snapshot, signal());
    expect(socket.frames[1]).toMatchObject({ method: 'script.callFunction', params: {
      target: { realm: 'realm-1' }, arguments: [{ type: 'string', value: scope.origin }],
    } });
    socket.reply(2, { type: 'success', result: { type: 'string', value: JSON.stringify(structure) } });
    expect(await reading).toMatchObject({ outcome: 'applied', snapshot: structure });
    const scrolling = driver.execute(command, scroll, signal());
    expect(socket.frames[2]?.params.arguments).toEqual([
      { type: 'string', value: scope.origin }, { type: 'number', value: 0 }, { type: 'number', value: 15 },
    ]);
    socket.reply(3, { type: 'success', result: { type: 'boolean', value: true } });
    expect(await scrolling).toMatchObject({ outcome: 'applied' });
    const strict = new BidiDriver({ ...options, liveTarget: () => ({ ...target, mode: 'strict_read' }) });
    expect(await strict.execute(command, scroll, signal())).toMatchObject({ error: { code: 'POLICY_DENIED' } });
    expect(socket.frames).toHaveLength(3);
    session.close();
  });

  it('revalidates queued authority and marks a dispatched scroll uncertain on disconnect', async () => {
    const socket = new Socket();
    const session = new BidiMultiplexer(socket);
    let allowed = true;
    const driver = new BidiDriver({
      ...authority, mode: 'bidi_dedicated', session, consentGranted: true,
      authorize: () => allowed ? 'allow' : 'GRANT_REVOKED',
    });
    const reading = driver.execute(command, snapshot, signal());
    const denied = driver.execute(command, scroll, signal());
    allowed = false;
    socket.reply(1, { type: 'success', result: { value: JSON.stringify(structure) } });
    expect(await denied).toMatchObject({ error: { code: 'GRANT_REVOKED' } });
    expect(await reading).toMatchObject({ error: { code: 'GRANT_REVOKED' } });
    expect(socket.frames).toHaveLength(1);
    allowed = true;
    const interrupted = driver.execute(command, scroll, signal());
    socket.dispatchEvent(new Event('close'));
    expect(await interrupted).toMatchObject({ outcome: 'unknown_result', error: { retryable: false } });
  });
});

describe('BiDi single-owner queue', () => {
  it('routes concurrent requests in FIFO order and ignores events and unrelated IDs', async () => {
    const socket = new Socket();
    const owner = new BidiMultiplexer(socket);
    expect(() => new BidiMultiplexer(socket)).toThrow(/owner/);
    const first = owner.send('first', () => ({ context: 'one' }), signal());
    const second = owner.send('second', () => ({ context: 'two' }), signal());
    const third = owner.send('third', () => ({ context: 'one' }), signal());
    socket.receive({ type: 'event', method: 'browsingContext.load', params: {} });
    socket.reply(2, 'premature');
    expect(socket.frames.map(frame => frame.method)).toEqual(['first']);
    socket.reply(1, 'one');
    expect(socket.frames.map(frame => frame.method)).toEqual(['first', 'second']);
    const rejected = second.catch(error => error);
    socket.receive({ id: 2, type: 'error', error: 'invalid argument', message: 'browser detail' });
    expect(await rejected).toBeInstanceOf(BidiProtocolError);
    expect(await rejected).toMatchObject({ code: 'invalid argument', message: 'browser detail' });
    socket.reply(3, 'three');
    expect(await Promise.all([first, third])).toEqual(['one', 'three']);
    expect(socket.frames.map(frame => frame.id)).toEqual([1, 2, 3]);
    owner.close();
  });

  it('removes cancelled queued commands and closes after a dispatched cancellation', async () => {
    const socket = new Socket();
    const owner = new BidiMultiplexer(socket);
    const active = new AbortController();
    const queued = new AbortController();
    const a = owner.send('active', () => ({}), active.signal);
    const b = owner.send('cancelled', () => ({}), queued.signal);
    const c = owner.send('waiting', () => ({}), signal());
    const cancelled = expect(b).rejects.toMatchObject({ name: 'AbortError' });
    queued.abort();
    await cancelled;
    const results = Promise.all([
      expect(a).rejects.toBeInstanceOf(BidiConnectionError),
      expect(c).rejects.toMatchObject({ dispatched: false }),
    ]);
    active.abort();
    await results;
    expect(socket.frames).toHaveLength(1);
    expect(socket.close).toHaveBeenCalledOnce();
  });
});

describe('Firefox launch and request filtering', () => {
  it('detects the Windows installation and refuses a locked or unconsented profile', async () => {
    const profilePath = await mkdtemp(join(tmpdir(), 'browsen-firefox-'));
    try {
      const executable = join(profilePath, 'firefox.exe');
      await writeFile(executable, '');
      await writeFile(join(profilePath, 'application.ini'), '[App]\nName=Firefox\nVersion=160.0.1\n');
      const installation = await detectFirefox(executable);
      expect(installation).toEqual({ executable, version: '160.0.1', firefox160OrNewer: true });
      const options = { installation: installation!, profilePath, port: 5555, consentGranted: true };
      await expect(buildFirefoxLaunchCommand({ ...options, consentGranted: false })).rejects.toThrow(/consent/);
      const lockPath = join(profilePath, 'parent.lock');
      await writeFile(lockPath, '');
      if (process.platform === 'win32') {
        const child = spawn('powershell.exe', ['-NoProfile', '-Command',
          "$lock = [IO.File]::Open($env:BROWSEN_TEST_LOCK, 'Open', 'ReadWrite', 'None'); " +
          "try { [Console]::WriteLine('locked'); [void][Console]::ReadLine() } finally { $lock.Dispose() }",
        ], { windowsHide: true, env: { ...process.env, BROWSEN_TEST_LOCK: lockPath } });
        const closed = once(child, 'close');
        try {
          const ready = await Promise.race([once(child.stdout, 'data'), closed]);
          expect(String(ready[0]).trim()).toBe('locked');
          await expect(buildFirefoxLaunchCommand(options)).rejects.toThrow(/locked/);
        } finally {
          child.stdin.end();
          await closed;
        }
      } else {
        await expect(buildFirefoxLaunchCommand(options)).rejects.toThrow(/locked/);
        await rm(lockPath);
      }
      expect(await buildFirefoxLaunchCommand(options)).toEqual({
        executable, endpoint: 'ws://127.0.0.1:5555/session',
        args: ['--new-instance', '--profile', profilePath, '--remote-debugging-port', '5555'],
      });
      expect(['159.9', '160.0esr', '161.0a1', '160junk'].map(isFirefox160OrNewer)).toEqual([false, true, true, false]);
      await expect(buildFirefoxLaunchCommand({ ...options, installation: { ...installation!, version: '159.9' } }))
        .rejects.toThrow(/160/);
    } finally {
      await rm(profilePath, { recursive: true, force: true });
    }
  }, process.platform === 'win32' ? 20_000 : undefined);

  it('blocks trackers and unsafe methods only within the configured tab when permitted', () => {
    const policy = { tabId: 1, trackerDomains: ['tracker.test'], readOnly: true };
    expect(() => createFirefoxRequestFilter({ ...policy, grantedPermissions: ['webRequest'] })).toThrow(/permissions/);
    const filter = createFirefoxRequestFilter({ ...policy, grantedPermissions: ['webRequest', 'webRequestBlocking'] });
    expect(filter({ tabId: 1, url: 'https://cdn.tracker.test./pixel', method: 'GET' })).toEqual({ cancel: true });
    expect(filter({ tabId: 1, url: 'https://example.test/', method: 'POST' })).toEqual({ cancel: true });
    expect(filter({ tabId: 1, url: 'https://notracker.test/', method: 'GET' })).toBeUndefined();
    expect(filter({ tabId: 2, url: 'https://tracker.test/', method: 'POST' })).toBeUndefined();
  });
});

it('declares AMO consent for the data sent to the local native host', async () => {
  const extension = new URL('../../browser-extension/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.firefox.json', extension), 'utf8'));
  const build = await readFile(new URL('scripts/build-firefox.mjs', extension), 'utf8');
  const gecko = manifest.browser_specific_settings.gecko;
  expect(manifest.manifest_version).toBe(3);
  expect(gecko.id).toBe('browsen@browsen.dev');
  expect(gecko.strict_min_version).toBe('160.0');
  expect(gecko.data_collection_permissions).toEqual({
    required: ['none'], optional: ['websiteContent', 'technicalAndInteraction'],
  });
  const consent = build.match(/data_collection: (\[[^\]]+\])/)?.[1];
  expect(consent).toBeDefined();
  expect(JSON.parse(consent!.replaceAll("'", '"'))).toEqual(gecko.data_collection_permissions.optional);
  expect(manifest.permissions).toContain('nativeMessaging');
  expect(manifest.permissions).not.toContain('debugger');
  expect(manifest.background?.service_worker).toBeUndefined();
});
