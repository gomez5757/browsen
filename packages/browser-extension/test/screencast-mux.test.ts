import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const listeners = new Set<(source: chrome.debugger.DebuggerSession, method: string, params?: object) => void>();
const sendCommand = vi.fn();

beforeEach(() => {
  listeners.clear();
  sendCommand.mockReset();
  sendCommand.mockResolvedValue({});
  vi.stubGlobal('chrome', {
    debugger: {
      sendCommand,
      onEvent: {
        addListener: (fn: (source: chrome.debugger.DebuggerSession, method: string, params?: object) => void) => listeners.add(fn),
        removeListener: (fn: (source: chrome.debugger.DebuggerSession, method: string, params?: object) => void) => listeners.delete(fn),
      },
      onDetach: { addListener: vi.fn(), removeListener: vi.fn() },
    },
    tabs: { get: vi.fn() },
    runtime: { getURL: (p: string) => `chrome-extension://test/${p}` },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('screencast-mux', () => {
  it('shares one CDP screencast across viewer and painter and stops only when last releases', async () => {
    const { acquireScreencast, ackScreencast, hasViewerScreencast } = await import('../src/mv3/screencast-mux.js');
    const frames: number[] = [];
    const relViewer = await acquireScreencast({ tabId: 7 }, {
      id: 'viewer', maxWidth: 800, maxHeight: 1200, quality: 60, autoAck: false,
      onFrame: f => frames.push(f.sessionId),
    });
    expect(hasViewerScreencast(7)).toBe(true);
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 7 }, 'Page.startScreencast', expect.objectContaining({ maxWidth: 800, quality: 60 }));

    // Painter joins: max params stay 800/60, autoAck becomes true so it restarts cleanly
    const relPainter = await acquireScreencast({ tabId: 7 }, {
      id: 'painter', maxWidth: 32, maxHeight: 32, quality: 10, autoAck: true,
    });

    // Emit frame while both active -> auto-acked immediately
    for (const fn of listeners) fn({ tabId: 7 }, 'Page.screencastFrame', { data: 'abc', sessionId: 42 });
    expect(frames).toEqual([42]);
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 7 }, 'Page.screencastFrameAck', { sessionId: 42 });

    // Painter releases: viewer stays alive, no final stop without restart
    sendCommand.mockClear();
    await relPainter();
    expect(hasViewerScreencast(7)).toBe(true);

    // Emit frame with only viewer -> manual ack via ackScreencast
    sendCommand.mockClear();
    for (const fn of listeners) fn({ tabId: 7 }, 'Page.screencastFrame', { data: 'def', sessionId: 43 });
    expect(frames).toEqual([42, 43]);
    expect(sendCommand).not.toHaveBeenCalledWith({ tabId: 7 }, 'Page.screencastFrameAck', { sessionId: 43 });
    ackScreencast(7);
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 7 }, 'Page.screencastFrameAck', { sessionId: 43 });

    // Viewer releases -> final Page.stopScreencast
    sendCommand.mockClear();
    await relViewer();
    expect(hasViewerScreencast(7)).toBe(false);
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 7 }, 'Page.stopScreencast', undefined);
  });

  it('reasserts screencast after an external stop', async () => {
    const { acquireScreencast, reassertScreencast } = await import('../src/mv3/screencast-mux.js');
    const rel = await acquireScreencast({ tabId: 9 }, {
      id: 'viewer', maxWidth: 640, maxHeight: 960, quality: 55, autoAck: false,
    });
    sendCommand.mockClear();
    await reassertScreencast(9);
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 9 }, 'Page.stopScreencast', undefined);
    expect(sendCommand).toHaveBeenCalledWith({ tabId: 9 }, 'Page.startScreencast', expect.objectContaining({ maxWidth: 640, quality: 55 }));
    await rel();
  });
});
