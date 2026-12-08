import { afterEach, expect, it } from 'vitest';
import { SessionWorkerSupervisor } from '../src/runtime/supervisor.js';

const handler = new URL('./worker-handler.mjs', import.meta.url);
const supervisor = new SessionWorkerSupervisor(handler);
afterEach(() => supervisor.cancelAll());

it('kills a worker hung after await, rejects its queue and keeps the sibling alive', async () => {
  const first = { sessionId: 'one', clientId: 'client-a', profileId: 'p', tabId: 1 };
  const second = { ...first, sessionId: 'two', clientId: 'client-b', tabId: 2 };
  supervisor.open(first);
  supervisor.open(second);
  expect(await supervisor.run(first, 'count', 2000)).toBe(1);
  expect(await supervisor.run(second, 'count', 2000)).toBe(1);
  const hung = expect(supervisor.run(first, 'loop', 250)).rejects.toThrow('timed out');
  const queued = expect(supervisor.run(first, 'count', 2000)).rejects.toThrow('timed out');
  expect(await supervisor.run(second, 'count', 2000)).toBe(2);
  await Promise.all([hung, queued]);
  await expect(supervisor.run(first, 'count', 2000)).rejects.toThrow('unavailable');
  await supervisor.close(first);
  const replacement = { ...first, sessionId: 'fresh', clientId: 'client-c' };
  supervisor.open(replacement);
  expect(await supervisor.run(replacement, 'count', 2000)).toBe(1);
  expect(await supervisor.run(second, 'count', 2000)).toBe(3);
}, 10_000);

it('locks a tab across supervisors and refuses callers from a different client', async () => {
  const first = { sessionId: 'one', clientId: 'client-a', profileId: 'p', tabId: 1 };
  const other = new SessionWorkerSupervisor(handler);
  supervisor.open(first);
  expect(() => other.open({ ...first, sessionId: 'other' })).toThrow('already has a worker');
  await expect(supervisor.run({ ...first, clientId: 'wrong' }, 'count', 1000)).rejects.toThrow('unavailable');
  await supervisor.cancelAll();
  other.open({ ...first, clientId: 'client-b' });
  try {
    expect(await other.run({ ...first, clientId: 'client-b' }, 'count', 2000)).toBe(1);
  } finally {
    await other.cancelAll();
  }
}, 10_000);
