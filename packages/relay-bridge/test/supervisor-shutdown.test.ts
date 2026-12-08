import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SessionWorkerSupervisor } from '../src/runtime/supervisor.js';

const { fork, execFile } = vi.hoisted(() => ({ fork: vi.fn(), execFile: vi.fn() }));
vi.mock('node:child_process', () => ({ fork, execFile }));

const identity = { sessionId: 'deadline', clientId: 'client', profileId: 'p', tabId: 99 };
const handler = new URL('./worker-handler.mjs', import.meta.url);

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    pid: 123, exitCode: null, signalCode: null, connected: true,
    send: vi.fn(), kill: vi.fn(), disconnect: vi.fn(), unref: vi.fn(),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});
afterEach(() => vi.useRealTimers());

it('expires queued work before dispatch and gives live work only its remaining time', async () => {
  const child = fakeChild();
  fork.mockReturnValueOnce(child);
  const supervisor = new SessionWorkerSupervisor(handler);
  supervisor.open(identity);
  const expires = expect(supervisor.run(identity, 'expired', 100)).rejects.toThrow('timed out in queue');
  const live = expect(supervisor.run(identity, 'live', 150)).rejects.toThrow('Worker task timed out');

  // The wall clock can pass an absolute deadline before its timer callback runs.
  vi.setSystemTime(Date.now() + 110);
  child.emit('message', { ready: true });
  await expires;
  expect(child.send).toHaveBeenCalledExactlyOnceWith({ id: 2, input: 'live' }, expect.any(Function));
  vi.setSystemTime(Date.now() + 40);
  child.emit('message', { id: 2, ok: true, value: 'late result' });
  await live;
  child.emit('close');
  await supervisor.close(identity);
});

it('keeps the lock during shutdown, releases it at the deadline and ignores a late close', async () => {
  const child = fakeChild();
  fork.mockReturnValueOnce(child);
  const supervisor = new SessionWorkerSupervisor(handler);
  supervisor.open(identity);
  const closing = supervisor.close(identity);
  if (process.platform === 'win32') {
    expect(execFile).toHaveBeenCalledTimes(1);
    execFile.mock.calls[0]![3](new Error('taskkill failed'));
  } else {
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    await vi.advanceTimersByTimeAsync(500);
  }
  expect(child.kill).toHaveBeenCalledWith('SIGKILL');
  expect(() => supervisor.open(identity)).toThrow('already has a worker');
  await vi.advanceTimersByTimeAsync(6000);
  await closing;
  expect(child.disconnect).toHaveBeenCalledTimes(1);
  expect(child.unref).toHaveBeenCalledTimes(1);

  const replacement = fakeChild();
  fork.mockReturnValueOnce(replacement);
  supervisor.open(identity);
  child.emit('close');
  expect(() => new SessionWorkerSupervisor(handler).open(identity)).toThrow('already has a worker');
  replacement.emit('close');
  await supervisor.cancelAll();
});
