import { afterEach, expect, it, vi } from 'vitest';
import { recordingName, recordingRole } from '../src/mv3/recipe-page.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it('derives semantic targets from native controls, ARIA and accessible names', () => {
  expect(recordingRole('input', 'password', null, false, false)).toBe('textbox');
  expect(recordingRole('input', 'checkbox', null, false, false)).toBe('checkbox');
  expect(recordingRole('input', 'text', null, false, true)).toBe('combobox');
  expect(recordingRole('input', 'hidden', 'textbox', false, false)).toBe('');
  expect(recordingRole('select', 'select-one', null, false, false)).toBe('combobox');
  expect(recordingRole('span', '', 'button', false, false)).toBe('button');
  expect(recordingName('  ', null, ' Número\n de expediente ', 'Placeholder')).toBe('Número de expediente');
});

type Listener = (target: chrome.debugger.DebuggerSession, method: string, params?: object) => void;

function debuggerMock(pageLabels: string[][] = []) {
  const listeners = new Set<Listener>();
  const sendCommand = vi.fn(async (_target: object, method: string, args?: { expression?: string }) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'root', url: 'https://a.test/' } } };
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script' };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (method === 'Runtime.evaluate' && args?.expression?.includes('document.title')) {
      return { result: { value: pageLabels.shift() } };
    }
    return {};
  });
  const detach = vi.fn(async () => {});
  vi.stubGlobal('chrome', { debugger: {
    attach: vi.fn(), detach, sendCommand,
    onEvent: { addListener: (l: Listener) => listeners.add(l), removeListener: (l: Listener) => listeners.delete(l) },
    onDetach: { addListener: vi.fn() },
  } });
  return {
    sendCommand, detach,
    emit(method: string, params: object, tabId = 3) {
      for (const listener of listeners) listener({ tabId }, method, params);
    },
  };
}

it('holds one authorised tab, captures main-frame navigation and seals the draft from the badge', async () => {
  const { emit, sendCommand, detach } = debuggerMock();
  const { startRecording, stopRecording, discardRecording, recordingActive, recordingNavigation } = await import('../src/mv3/recipe-recording.js');
  const ctx = { attachedTabs: new Set<number>() };
  await startRecording(3, 'https://a.test/', { recipeId: 'draft' }, ctx);
  await expect(startRecording(3, 'https://a.test/', {}, ctx)).rejects.toThrow('RECORDING_ACTIVE');
  expect(sendCommand).toHaveBeenCalledWith({ tabId: 3 }, 'Page.addScriptToEvaluateOnNewDocument',
    expect.objectContaining({ worldName: 'browsen-recipe', runImmediately: true }));
  const binding = sendCommand.mock.calls.find(([, method]) => method === 'Runtime.addBinding')?.[2];
  const step = { do: 'press', find: { role: 'textbox', name: 'Search' }, key: 'Enter' };
  emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify(step) }, 4);
  emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify(step) });
  recordingNavigation(4, 'https://a.test/unrelated');
  recordingNavigation(3, 'https://a.test/list?token=private');
  recordingNavigation(3, 'https://a.test/list#section');
  const secret = { do: 'fill', find: { role: 'textbox', name: 'Password' }, secret: true };
  emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify(secret) });
  recordingNavigation(3, 'https://a.test/next?q=private#private');
  emit('Runtime.bindingCalled', { ...binding, payload: 'stop' });
  expect(recordingActive(3)).toBe(false);
  emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify(step) });
  expect(await stopRecording(3)).toEqual({ recipeId: 'draft', url: 'https://a.test/', steps: [
    step, { do: 'goto', url: 'https://a.test/list?token=REDACTED' }, { do: 'goto', url: 'https://a.test/list#section' },
    secret, { do: 'goto', url: 'https://a.test/next' },
  ] });
  expect(detach).toHaveBeenCalledExactlyOnceWith({ tabId: 3 });
  await discardRecording(3);
  await expect(stopRecording(3)).rejects.toThrow('RECORDING_NOT_FOUND');
});

it('captures the initial and final heading and title', async () => {
  const labels = [['Search', 'Portal'], ['Results', 'Portal']];
  debuggerMock(labels.map(value => [...value]));
  const { startRecording, stopRecording, discardRecording } = await import('../src/mv3/recipe-recording.js');
  await startRecording(3, 'https://a.test/', {}, { attachedTabs: new Set<number>() });
  expect((await stopRecording(3)).labels).toEqual(labels);
  await discardRecording(3);
});

it('discards an active recording on tab cleanup and seals before crossing origins', async () => {
  const { detach } = debuggerMock();
  const { startRecording, stopRecording, discardRecording, recordingNavigation } = await import('../src/mv3/recipe-recording.js');
  const ctx = { attachedTabs: new Set<number>(), authorizeTab: vi.fn() };
  await startRecording(3, 'https://a.test/', {}, ctx);
  recordingNavigation(3, 'https://b.test/');
  expect((await stopRecording(3)).steps).toEqual([]);
  await startRecording(3, 'https://a.test/', {}, ctx);
  await discardRecording(3);
  await expect(stopRecording(3)).rejects.toThrow('RECORDING_NOT_FOUND');
  expect(detach).toHaveBeenCalledTimes(2);
});
