import { expect, it, vi } from 'vitest';

const own = vi.hoisted(() => ({ agent: true }));
vi.mock('../src/mv3/spaces.js', () => ({ isOwnedAgentTab: async () => own.agent, listSpaces: async () => [] }));

it('stops showing and controlling a tab once the user takes it from the agent', async () => {
  const event = { addListener() {}, removeListener() {} };
  const sendCommand = vi.fn(async (_target: object, _method: string, _params?: object) => ({}));
  const detach = vi.fn(async () => {});
  vi.stubGlobal('chrome', {
    debugger: { attach: async () => {}, detach, sendCommand, onEvent: event, onDetach: event },
    tabs: { get: async () => ({ id: 9, url: 'https://bank.test/' }), query: async () => [], onCreated: event, onUpdated: event, onRemoved: event, onActivated: event, onMoved: event },
    storage: { onChanged: event, local: { get: async () => ({}), set: async () => {} } },
  });
  const { configureViewer, handleHostViewer, loadViewerAccess, recheckViewer, stopViewer } = await import('../src/mv3/viewer.js');
  const posted: unknown[] = [];
  configureViewer({ post: (p: unknown) => { posted.push(p); return true; }, isBlocked: () => false, isTabBusy: () => false, cancelTab() {}, getPermissionLevel: async () => 'ask_sensitive' } as never);
  await loadViewerAccess('agent');
  await handleHostViewer({ op: 'subscribe' });
  await handleHostViewer({ op: 'watch', tabId: 9 });
  await recheckViewer(9);
  expect(JSON.stringify(posted)).not.toContain('ACCESS_OFF');
  own.agent = false;
  await recheckViewer(9);
  expect(JSON.stringify(posted)).toContain('ACCESS_OFF');
  expect(detach).toHaveBeenCalled();
  sendCommand.mockClear();
  await handleHostViewer({ op: 'input', tabId: 9, events: [{ type: 'text', text: 'x' }] });
  expect(sendCommand).not.toHaveBeenCalled();
  // The same while the viewer still waits to open the tab.
  own.agent = true;
  posted.length = 0;
  sendCommand.mockImplementation(async (_target, method) => { if (method === 'Page.setWebLifecycleState') own.agent = false; return {}; });
  await handleHostViewer({ op: 'watch', tabId: 9 });
  expect(JSON.stringify(posted)).toContain('ACCESS_OFF');
  expect(sendCommand.mock.calls.some(([, method]) => method === 'Page.startScreencast')).toBe(false);
  await stopViewer();
  vi.unstubAllGlobals();
});
