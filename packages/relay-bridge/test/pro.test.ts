import { describe, expect, it, vi } from 'vitest';
import { sessionToApiClient } from '../src/pro/api-compiler.js';
import { canvasClipboard, canvasFallback } from '../src/pro/canvas-fallback.js';
import { ProfileRegistry } from '../src/pro/profiles.js';
import { sessionFork } from '../src/pro/session-fork.js';
import { PageWatchers } from '../src/pro/watchers.js';

describe('sessionToApiClient', () => {
  it.each(['typescript', 'python', 'mcp'] as const)('exports a clean %s template', (format) => {
    const capture = [
      {
        method: 'get',
        url: 'https://url-user-canary:url-pass-canary@example.test/path-canary?odd=query-canary#fragment-canary',
        headers: {
          aUtHoRiZaTiOn: 'Bearer auth-canary', Cookie: 'sid=cookie-canary',
          'Set-Cookie': 'sid=response-cookie-canary', 'X-CSRF-Token': 'csrf-canary',
          'X-API-Key': 'api-key-canary', 'X-Custom': 'custom-header-canary',
        },
        cookies: { sid: 'cookie-jar-canary' },
      },
      { method: 'PATCH', url: 'https://example.test/', body: { nested: { opaque: 'body-canary' } } },
    ];
    const guardian = sessionToApiClient(capture, format);
    const oauth = sessionToApiClient(capture, format, 'oauth');
    for (const template of [guardian, oauth]) {
      expect(template).not.toContain('canary');
      expect(template).not.toContain('example.test');
      expect(template).toMatch(/GET.*PATCH/);
    }
    expect(guardian).toMatch(/guardian_?request/i);
    expect(oauth).toMatch(/oauth_?request/i);
    if (format === 'mcp') {
      expect(JSON.parse(guardian).tool.inputSchema.properties.steps).toMatchObject({ minItems: 2, maxItems: 2 });
    }
  });

  it('rejects unexpected methods without including capture data in the error', () => {
    expect(() => sessionToApiClient([{ method: 'GET; secret', url: 'https://example.test' }], 'typescript'))
      .toThrow(/^Unsupported HTTP method in capture$/);
  });
});

describe('sessionFork', () => {
  it('returns separate, read-only descriptors and copies only approved public fields', () => {
    const source = {
      url: 'https://user:secret@example.test/preview', scroll: { x: 8, y: 32 },
      formState: { theme: 'dark', password: 'secret', unknown: 'unclassified' },
      sessionStorage: { layout: 'grid', csrfToken: 'secret' },
    };
    const defaultFork = sessionFork(source);
    const fork = sessionFork(source, {
      publicFormKeys: ['theme', 'password'], publicStorageKeys: ['layout', 'csrfToken'],
    });
    source.formState.theme = 'light';
    source.scroll.y = 0;
    expect(defaultFork.formState).toEqual({});
    expect(defaultFork).not.toHaveProperty('sessionStorage');
    expect(fork.sandboxId).not.toBe(defaultFork.sandboxId);
    expect(fork).toMatchObject({
      sideEffectsDisabled: true, url: 'https://example.test/preview', scroll: { x: 8, y: 32 },
      formState: { theme: 'dark' }, sessionStorage: { layout: 'grid' },
    });
    expect(fork.warning).toMatch(/shared.*separate browser profile/i);
    expect(JSON.stringify(fork)).not.toMatch(/secret|unclassified/);
    expect(Object.isFrozen(fork)).toBe(true);
  });
});

describe('ProfileRegistry', () => {
  it('keeps tabs, grants and worker sessions in their own profile', () => {
    const registry = new ProfileRegistry();
    const work = registry.create('Work');
    const personal = registry.create('Personal');
    const test = registry.create('Test');
    const workSession = work.openWorkerSession();
    const personalSession = personal.openWorkerSession();
    work.addTab(1);
    personal.addTab(1);
    personal.addTab(2);
    personal.grant(1, 'click');
    personal.grant(2, 'read');
    work.grant(1, 'read');

    expect(work.listTabs()).toEqual([1]);
    expect(work.listGrants(1)).toEqual(['read']);
    expect(work.listGrants(2)).toEqual([]);
    expect(work.listWorkerSessions()).toEqual([workSession]);
    expect(test.listTabs()).toEqual([]);
    expect(work.canAct(workSession, 1, 'read')).toBe(true);
    expect(work.canAct(workSession, 1, 'click')).toBe(false);
    expect(work.canAct(workSession, 2, 'read')).toBe(false);
    expect(work.canAct(personalSession, 1, 'read')).toBe(false);
    expect(work.closeWorkerSession(personalSession)).toBe(false);
    expect(() => work.grant(2, 'read')).toThrow('Tab is unavailable');
    expect(personal.canAct(personalSession, 2, 'read')).toBe(true);
    work.removeTab(1);
    work.addTab(1);
    expect(work.canAct(workSession, 1, 'read')).toBe(false);
    work.grant(1, 'read');
    expect(work.closeWorkerSession(workSession)).toBe(true);
    expect(work.canAct(workSession, 1, 'read')).toBe(false);
  });
});

describe('PageWatchers', () => {
  it('notifies both sinks only on a content change on the watched tab', async () => {
    const agent = vi.fn();
    const webhook = vi.fn();
    const watchers = new PageWatchers(() => 100);
    const id = watchers.watch(1, 50, { agent, webhook });
    await expect(watchers.observe(1, 'baseline')).resolves.toEqual([]);
    await expect(watchers.observe(1, 'baseline')).resolves.toEqual([]);
    await expect(watchers.observe(2, 'different')).resolves.toEqual([]);
    const [change] = await watchers.observe(1, 'changed content');
    expect(change).toMatchObject({ watcherId: id, tabId: 1, observedAt: 100 });
    expect(change?.previousHash).not.toBe(change?.currentHash);
    expect(JSON.stringify(change)).not.toContain('changed content');
    for (const sink of [agent, webhook]) {
      expect(sink).toHaveBeenCalledExactlyOnceWith(change);
    }
  });

  it('pauses during sleep, preserves the baseline and expires while asleep', async () => {
    let now = 100;
    const watchers = new PageWatchers(() => now);
    const agent = vi.fn();
    const short = watchers.watch(1, 10, { agent });
    const long = watchers.watch(1, 20, { agent });
    await watchers.observe(1, 'before');
    watchers.setSleeping(true);
    expect(watchers.get(short)?.state).toBe('paused_sleep');
    await expect(watchers.observe(1, 'after')).resolves.toEqual([]);
    now = 110;
    expect(watchers.get(short)).toMatchObject({ state: 'expired', expiresAt: 110 });
    expect(agent).not.toHaveBeenCalled();
    watchers.setSleeping(false);
    expect(watchers.get(long)?.state).toBe('active');
    expect((await watchers.observe(1, 'after')).map((change) => change.watcherId)).toEqual([long]);
    expect(agent).toHaveBeenCalledTimes(1);
    expect(watchers.remove(long)).toBe(true);
    expect(watchers.get(long)).toBeUndefined();
  });
});

describe('canvas fallback', () => {
  it('clips and merges canvas rectangles and emits labelled CSS coordinates above 40%', () => {
    const viewport = { width: 100, height: 100 };
    const canvas = { x: -10, y: 0, width: 50, height: 100 };
    expect(canvasFallback(viewport, [canvas, canvas])).toEqual({ coverage: 0.4, dominant: false, marks: [] });
    const fallback = canvasFallback(viewport, [canvas, { x: 30, y: 0, width: 20, height: 100 }]);
    expect(fallback).toMatchObject({ coverage: 0.5, dominant: true });
    expect(fallback.marks).toHaveLength(25);
    expect(fallback.marks[0]).toEqual({ label: 'A1', x: 10, y: 10 });
    expect(fallback.marks[24]).toEqual({ label: 'E5', x: 90, y: 90 });
  });

  it('requires human handover for reads and writes without calling the clipboard in protected mode', async () => {
    const clipboard = { read: vi.fn().mockResolvedValue('text'), write: vi.fn().mockResolvedValue(undefined) };
    const protectedClipboard = canvasClipboard('protected', clipboard);
    await expect(protectedClipboard.read()).rejects.toThrow('explicit human handover');
    await expect(protectedClipboard.write('text')).rejects.toThrow('explicit human handover');
    expect(clipboard.read).not.toHaveBeenCalled();
    expect(clipboard.write).not.toHaveBeenCalled();
    const interactiveClipboard = canvasClipboard('interactive', clipboard);
    await expect(interactiveClipboard.read()).resolves.toBe('text');
    await interactiveClipboard.write('text');
    expect(clipboard.write).toHaveBeenCalledExactlyOnceWith('text');
  });
});
