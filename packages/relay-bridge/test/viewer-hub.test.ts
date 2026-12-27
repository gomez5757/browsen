import { describe, expect, it, vi } from 'vitest';
import type { BridgePeer } from '@browsen/native-host';
import { ViewerHub, type ViewerExtensionHandle } from '../src/viewer-hub.js';

function fakePeer(role: BridgePeer['role'] = 'viewer'): { peer: BridgePeer; sent: unknown[]; gate: () => void } {
  const sent: unknown[] = [];
  let release: (() => void) | undefined;
  let blocked = false;
  const peer: BridgePeer = {
    role,
    maxMode: 'interactive',
    messages: (async function* () {})(),
    send: vi.fn(async (msg: unknown) => {
      sent.push(msg);
      if (blocked) {
        await new Promise<void>(r => { release = r; });
      }
    }),
    close: vi.fn(),
  };
  return {
    peer,
    sent,
    gate: () => {
      if (!blocked) { blocked = true; return; }
      blocked = false;
      release?.();
    },
  };
}

function fakeExt(browser: string): { ext: ViewerExtensionHandle; commands: unknown[] } {
  const commands: unknown[] = [];
  const { peer } = fakePeer('extension');
  return {
    commands,
    ext: {
      peer,
      browser,
      connectionId: `conn-${browser}`,
      panicId: '',
      viewerSupported: true,
      sendViewer: vi.fn(async payload => { commands.push(payload); }),
    },
  };
}

describe('ViewerHub', () => {
  it('rejects a second simultaneous viewer connection with VIEWER_BUSY', async () => {
    const hub = new ViewerHub({ isPanicActive: () => false, activatePanic: vi.fn() });
    const first = fakePeer('viewer');
    const second = fakePeer('viewer');
    expect(await hub.attachClient(first.peer)).toBe(true);
    expect(await hub.attachClient(second.peer)).toBe(false);
    expect(second.sent).toContainEqual({ type: 'viewer:error', code: 'VIEWER_BUSY' });
    expect(second.peer.close).toHaveBeenCalled();
  });

  // Found by the tester on 2026-12-25: nothing done from the viewer reached the log, and "localhost:3000" was opened with https.
  it('logs what the person does from the viewer, with its failure, and opens this computer over http', async () => {
    vi.useFakeTimers();
    try {
      const log = vi.fn();
      const hub = new ViewerHub({ isPanicActive: () => false, activatePanic: vi.fn(), log });
      const viewer = fakePeer('viewer'), { ext, commands } = fakeExt('chrome');
      hub.registerExtension(ext);
      await hub.attachClient(viewer.peer);
      hub.handleClientMessage(viewer.peer, { type: 'viewer:tab', browser: 'chrome', op: 'new', url: 'localhost:3000/a' });
      expect(commands.at(-1)).toEqual({ op: 'tab', tabOp: 'new', url: 'http://localhost:3000/a' });
      vi.advanceTimersByTime(2000);
      const press = { type: 'viewer:input', browser: 'chrome', tabId: 4, events: [{ kind: 'text', text: 'secreto' }] };
      hub.handleClientMessage(viewer.peer, press);
      hub.handleClientMessage(viewer.peer, press);
      vi.advanceTimersByTime(2000);
      hub.handleClientMessage(viewer.peer, { type: 'viewer:tab', browser: 'chrome', op: 'close', tabId: 4 });
      hub.handleExtensionPayload(ext.peer, { kind: 'error', code: 'ACCESS_OFF' });
      vi.advanceTimersByTime(2000);
      expect(log.mock.calls.map(call => call.slice(0, 4))).toEqual([
        ['new', 'chrome', 'http://localhost:3000/a', undefined], ['input', 'chrome', undefined, undefined], ['close', 'chrome', undefined, 'ACCESS_OFF'],
      ]);
      expect(JSON.stringify(log.mock.calls)).not.toContain('secreto');
    } finally { vi.useRealTimers(); }
  });

  it('overwrites pending frames in a single slot so slow viewers never queue frames', async () => {
    const hub = new ViewerHub({ isPanicActive: () => false, activatePanic: vi.fn() });
    const { ext } = fakeExt('brave');
    hub.registerExtension(ext);
    const viewer = fakePeer('viewer');
    await hub.attachClient(viewer.peer);
    hub.handleClientMessage(viewer.peer, {
      type: 'viewer:watch', browser: 'brave', tabId: 10, maxWidth: 640, quality: 60,
    });
    // Wait for initial control messages to flush, then gate sends.
    await new Promise(r => setTimeout(r, 10));
    viewer.sent.length = 0;
    viewer.gate();

    for (let seq = 1; seq <= 200; seq++) {
      hub.handleExtensionPayload(ext.peer, {
        kind: 'frame', tabId: 10, seq, data: `f${seq}`, w: 640, h: 400, vw: 1280, vh: 800, ts: seq,
      });
    }
    viewer.gate();
    await new Promise(r => setTimeout(r, 20));
    const frameSeqs = viewer.sent
      .filter((m): m is { type: string; seq: number } => (m as { type?: string }).type === 'viewer:frame')
      .map(m => m.seq);
    // Frame 1 was in flight when gated, and only frame 200 (the latest) should follow.
    expect(frameSeqs).toEqual([1, 200]);
  });

  it('stops all extensions cleanly when viewer detaches', async () => {
    const hub = new ViewerHub({ isPanicActive: () => false, activatePanic: vi.fn() });
    const brave = fakeExt('brave');
    const chrome = fakeExt('chrome');
    hub.registerExtension(brave.ext);
    hub.registerExtension(chrome.ext);
    const viewer = fakePeer('viewer');
    await hub.attachClient(viewer.peer);
    hub.detachClient(viewer.peer);
    expect(brave.commands).toContainEqual({ op: 'stop' });
    expect(chrome.commands).toContainEqual({ op: 'stop' });
  });

  it('discards a pending frame if the watched extension disconnects while a control message is in flight', async () => {
    const hub = new ViewerHub({ isPanicActive: () => false, activatePanic: vi.fn() });
    const { ext } = fakeExt('chrome');
    hub.registerExtension(ext);
    const viewer = fakePeer();
    viewer.gate();
    await hub.attachClient(viewer.peer);
    hub.handleClientMessage(viewer.peer, {
      type: 'viewer:watch', browser: 'chrome', tabId: 10, maxWidth: 640, quality: 60,
    });
    hub.handleExtensionPayload(ext.peer, {
      kind: 'frame', tabId: 10, seq: 1, data: 'old', w: 640, h: 400, vw: 1280, vh: 800, ts: 1,
    });
    hub.unregisterExtension(ext.peer);
    viewer.gate();
    await new Promise(resolve => setImmediate(resolve));
    expect(viewer.sent).toContainEqual({ type: 'viewer:error', code: 'EXTENSION_DISCONNECTED' });
    expect(viewer.sent).not.toContainEqual(expect.objectContaining({ type: 'viewer:frame' }));
  });
});
