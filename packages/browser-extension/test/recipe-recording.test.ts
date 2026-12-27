import { afterEach, expect, it, vi } from 'vitest';
import { recordingName, recordingRole } from '../src/page/recipe.js';
import { liveRecordingSchema, recordedSteps } from '../../relay-bridge/src/recipes/recorder.js';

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
    if (method === 'Runtime.evaluate' && args?.expression?.includes('.title')) {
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

/** The extension writes down what happens and the daemon works out the steps. */
const stepsOf = ({ url, steps }: { url: string; steps: object[] }) => recordedSteps(liveRecordingSchema.shape.steps.parse(JSON.parse(JSON.stringify(steps))), url);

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
  recordingNavigation(3, 'https://a.test/next?q=private#private', 'typedfrom_address_bar');
  emit('Runtime.bindingCalled', { ...binding, payload: 'stop' });
  expect(recordingActive(3)).toBe(false);
  emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify(step) });
  const capture = await stopRecording(3);
  expect(capture).toMatchObject({ recipeId: 'draft', url: 'https://a.test/' });
  expect(JSON.stringify(capture)).not.toContain('private');
  expect(stepsOf(capture)).toEqual([
    step, { do: 'wait', load: true },
    secret, { do: 'goto', url: 'https://a.test/next' },
  ]);
  expect(detach).toHaveBeenCalledExactlyOnceWith({ tabId: 3 });
  await discardRecording(3);
  await expect(stopRecording(3)).rejects.toThrow('RECORDING_NOT_FOUND');
});

it('records the address only when the user did not get there by a press', async () => {
  const { emit, sendCommand } = debuggerMock();
  const { startRecording, stopRecording, recordingNavigation } = await import('../src/mv3/recipe-recording.js');
  await startRecording(3, 'https://a.test/', {}, { attachedTabs: new Set<number>() });
  const binding = sendCommand.mock.calls.find(([, method]) => method === 'Runtime.addBinding')?.[2];
  const fill = { do: 'fill', find: { role: 'textbox', name: 'City' }, secret: false }, click = { do: 'click', find: { role: 'button', name: 'Go' } }, check = { do: 'check', find: { role: 'checkbox', name: 'Offers' }, secret: false, checked: true };
  const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify(fill) });
  recordingNavigation(3, 'https://a.test/typed', 'typedfrom_address_bar');
  // A box that sends its form by itself.
  emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify(check) });
  recordingNavigation(3, 'https://a.test/results?offers=1', 'form_submit');
  emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify(click) });
  recordingNavigation(3, 'https://a.test/results?city=Vigo');
  // The user goes back, or types an address, soon after a press.
  recordingNavigation(3, 'https://a.test/typed', 'linkforward_back');
  recordingNavigation(3, 'https://a.test/by-hand', 'typedfrom_address_bar');
  now.mockReturnValue(106_000);
  recordingNavigation(3, 'https://a.test/later');
  expect(stepsOf(await stopRecording(3))).toEqual([fill, { do: 'goto', url: 'https://a.test/typed' }, check, { do: 'wait', load: true }, click, { do: 'wait', load: true },
    { do: 'goto', url: 'https://a.test/typed' }, { do: 'goto', url: 'https://a.test/by-hand' }, { do: 'goto', url: 'https://a.test/later' }]);
  now.mockRestore();
});

// Found by the tester on 2026-12-25: a recorded download was replayed as a click and left the file loose in Downloads.
it('records a press that downloads a file as a download', async () => {
  const { emit, sendCommand } = debuggerMock();
  const { startRecording, stopRecording, discardRecording } = await import('../src/mv3/recipe-recording.js');
  await startRecording(3, 'https://a.test/', {}, { attachedTabs: new Set<number>() });
  const binding = sendCommand.mock.calls.find(([, method]) => method === 'Runtime.addBinding')?.[2];
  const find = { role: 'link', name: 'CSV' }, press = () => emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify({ do: 'click', find }) });
  const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
  press();
  emit('Page.downloadWillBegin', { url: 'https://a.test/x.csv' }, 4);
  press();
  emit('Page.downloadWillBegin', { url: 'https://a.test/x.csv' });
  press();
  now.mockReturnValue(106_000);
  emit('Page.downloadWillBegin', { url: 'https://a.test/later.csv' });
  expect(stepsOf(await stopRecording(3))).toEqual([{ do: 'click', find }, { do: 'download', find }, { do: 'click', find }]);
  now.mockRestore();
  await discardRecording(3);
});

it('captures the initial and final heading and title', async () => {
  const labels = [['Search', 'Portal'], ['Results', 'Portal']];
  debuggerMock(labels.map(value => [...value]));
  const { startRecording, stopRecording, discardRecording } = await import('../src/mv3/recipe-recording.js');
  await startRecording(3, 'https://a.test/', {}, { attachedTabs: new Set<number>() });
  expect((await stopRecording(3)).labels).toEqual(labels);
  await discardRecording(3);
});

it('never keeps what was typed, and leaves out a heading that repeats it', async () => {
  const { emit, sendCommand } = debuggerMock();
  const { startRecording, stopRecording, discardRecording } = await import('../src/mv3/recipe-recording.js');
  await startRecording(3, 'https://a.test/', {}, { attachedTabs: new Set<number>() });
  const binding = sendCommand.mock.calls.find(([, method]) => method === 'Runtime.addBinding')?.[2];
  const step = { do: 'fill', find: { role: 'textbox', name: 'Busca' }, secret: false };
  emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify({ ...step, typed: 'Mesa Álta' }) });
  expect(stepsOf(await stopRecording(3))).toEqual([step]);
  expect(sendCommand.mock.calls.filter(([, , args]) => args?.expression?.includes('.title')).at(-1)?.[2]?.expression).toContain('Mesa Álta');
  await discardRecording(3);
  const { pageHeading } = await import('../src/page/text.js');
  vi.stubGlobal('document', { title: 'Gracias', querySelector: () => ({ innerText: 'panel.test/busca-mesa-alta' }) });
  expect([pageHeading(), pageHeading(['Mesa Álta', ' ']), pageHeading(['silla'])])
    .toEqual([['panel.test/busca-mesa-alta', 'Gracias'], [null, 'Gracias'], ['panel.test/busca-mesa-alta', 'Gracias']]);
  // A short value, such as the code of a country, counts only as a word.
  vi.stubGlobal('document', { title: 'Clientes', querySelector: () => ({ innerText: 'Pais es' }) });
  expect(pageHeading(['España', 'es'])).toEqual([null, 'Clientes']);
});

it('discards an active recording on tab cleanup and seals before crossing origins', async () => {
  const { detach } = debuggerMock();
  const { startRecording, stopRecording, discardRecording, recordingNavigation } = await import('../src/mv3/recipe-recording.js');
  const ctx = { attachedTabs: new Set<number>(), auth: vi.fn() };
  await startRecording(3, 'https://a.test/', {}, ctx);
  recordingNavigation(3, 'https://b.test/');
  expect((await stopRecording(3)).steps).toEqual([]);
  await startRecording(3, 'https://a.test/', {}, ctx);
  await discardRecording(3);
  await expect(stopRecording(3)).rejects.toThrow('RECORDING_NOT_FOUND');
  expect(detach).toHaveBeenCalledTimes(2);
});

it('records going back as a step, so the search is done again with the new value', async () => {
  const { emit, sendCommand } = debuggerMock();
  const { startRecording, stopRecording, discardRecording, recordingNavigation } = await import('../src/mv3/recipe-recording.js');
  await startRecording(3, 'https://a.test/', {}, { attachedTabs: new Set<number>() });
  const binding = sendCommand.mock.calls.find(([, method]) => method === 'Runtime.addBinding')?.[2];
  const press = (name: string) => { const step = { do: 'click', find: { role: 'button', name } }; emit('Runtime.bindingCalled', { ...binding, payload: JSON.stringify(step) }); return step; };
  const load = { do: 'wait', load: true };
  const search = press('Search'); recordingNavigation(3, 'https://a.test/r?q=one', 'form_submit');
  const first = press('First'); recordingNavigation(3, 'https://a.test/f?id=1', 'link');
  // The browser's own button, then one of the page.
  recordingNavigation(3, 'https://a.test/r?q=one', 'linkforward_back');
  const second = press('Second'); recordingNavigation(3, 'https://a.test/f?id=2', 'link');
  const back = press('Back'); recordingNavigation(3, 'https://a.test/r?q=one', 'linkforward_back');
  // A view of the same document.
  const view = press('View'); recordingNavigation(3, 'https://a.test/r?q=one#view', 'link', true);
  recordingNavigation(3, 'https://a.test/r?q=one', 'linkforward_back', true);
  expect(stepsOf(await stopRecording(3))).toEqual([search, load, first, load, { do: 'back' }, second, load, back, load, view, { do: 'wait', idle: true }, { do: 'back' }]);
  await expect(stopRecording(3)).rejects.toThrow('RECORDING_NOT_FOUND');
});
