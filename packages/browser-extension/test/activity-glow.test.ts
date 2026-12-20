import { afterEach, expect, it, vi } from 'vitest';

function setUp() {
  const sendCommand = vi.fn(async (_target: chrome.debugger.DebuggerSession, method: string, _params?: object): Promise<unknown> =>
    method === 'Page.getLayoutMetrics' ? { cssLayoutViewport: { clientWidth: 800, clientHeight: 500 } } : {});
  vi.stubGlobal('chrome', { debugger: { sendCommand } });
  const methods = () => sendCommand.mock.calls.map(call => call[1]);
  return { sendCommand, methods };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('draws a thin frame around the viewport, with nothing over the page itself', async () => {
  vi.useFakeTimers();
  const { sendCommand, methods } = setUp();
  const { glowStart } = await import('../src/mv3/activity-glow.js');
  glowStart(7);
  await flush();
  expect(methods()).toEqual(['DOM.enable', 'Overlay.enable', 'Page.getLayoutMetrics', 'Overlay.highlightRect']);
  expect(sendCommand.mock.calls[3]).toEqual([{ tabId: 7 }, 'Overlay.highlightRect', {
    x: 0, y: 0, width: 800, height: 500, color: { r: 0, g: 0, b: 0, a: 0 }, outlineColor: { r: 34, g: 197, b: 94, a: 0.85 },
  }]);
});

it('goes away a moment after the last action, unless another one follows', async () => {
  vi.useFakeTimers();
  const { methods } = setUp();
  const { glowEnd, glowStart } = await import('../src/mv3/activity-glow.js');
  glowStart(7);
  glowEnd(7);
  await vi.advanceTimersByTimeAsync(2000);
  glowStart(7);
  glowEnd(7);
  await vi.advanceTimersByTimeAsync(2000);
  expect(methods()).not.toContain('Overlay.hideHighlight');
  await vi.advanceTimersByTimeAsync(600);
  expect(methods().slice(-2)).toEqual(['Overlay.hideHighlight', 'Overlay.disable']);
  expect(methods().filter(m => m === 'Overlay.enable')).toHaveLength(1);
});

it('hides everything for a screenshot and draws the frame again after it', async () => {
  vi.useFakeTimers();
  const { methods } = setUp();
  const { glowStart, withoutGlow } = await import('../src/mv3/activity-glow.js');
  glowStart(7);
  const seen = await withoutGlow(7, async () => methods().at(-1));
  await flush();
  expect(seen).toBe('Overlay.hideHighlight');
  expect(methods().slice(-2)).toEqual(['Page.getLayoutMetrics', 'Overlay.highlightRect']);
});

it('marks a click point briefly, then the frame comes back', async () => {
  vi.useFakeTimers();
  const { sendCommand, methods } = setUp();
  const { glowMark, glowStart } = await import('../src/mv3/activity-glow.js');
  glowStart(7);
  await flush();
  sendCommand.mockClear();
  glowMark(7, 100, 50);
  await flush();
  expect(sendCommand.mock.calls[0]?.[2]).toMatchObject({ x: 91, y: 41, width: 18, height: 18 });
  await vi.advanceTimersByTimeAsync(500);
  expect(methods()).toEqual(['Overlay.highlightRect', 'Page.getLayoutMetrics', 'Overlay.highlightRect']);
});

it('does nothing in tabs without a frame, or when turned off', async () => {
  vi.useFakeTimers();
  const { methods } = setUp();
  const { glowMark, glowStart, setActivityGlow, withoutGlow } = await import('../src/mv3/activity-glow.js');
  glowMark(7, 1, 1);
  expect(await withoutGlow(7, async () => 'shot')).toBe('shot');
  setActivityGlow(false);
  glowStart(7);
  await flush();
  expect(methods()).toEqual([]);
});

it('forgets the frame when the debugger leaves the tab', async () => {
  vi.useFakeTimers();
  const { methods } = setUp();
  const { glowEnd, glowForget, glowStart } = await import('../src/mv3/activity-glow.js');
  glowStart(7);
  glowEnd(7);
  glowForget(7);
  await vi.advanceTimersByTimeAsync(5000);
  expect(methods()).not.toContain('Overlay.hideHighlight');
});

it('shows the frame only while a write session runs', async () => {
  vi.useFakeTimers();
  const { methods } = setUp();
  const listeners = () => ({ addListener: vi.fn(), removeListener: vi.fn() });
  const { sendCommand } = (globalThis as unknown as { chrome: { debugger: { sendCommand: unknown } } }).chrome.debugger;
  vi.stubGlobal('chrome', {
    debugger: { attach: vi.fn(async () => {}), detach: vi.fn(async () => {}), sendCommand, onEvent: listeners(), onDetach: listeners() },
    tabs: { onRemoved: listeners() },
  });
  const { setDebuggerLinger, withTabSession } = await import('../src/mv3/cdp-session.js');
  setDebuggerLinger(20_000);
  await withTabSession(7, { attachedTabs: new Set() }, async () => undefined);
  expect(methods()).not.toContain('Overlay.enable');
  await withTabSession(7, { attachedTabs: new Set() }, async () => {
    await flush();
    expect(methods()).toContain('Overlay.highlightRect');
  }, { access: 'write' });
});
