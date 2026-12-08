import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { encodeFrame } from '@browsen/core-protocol';
import { readFrames } from '../src/native-stdio.js';
import { connectBridge } from '../src/transport.js';
import { runHost } from '../src/host-main.js';

vi.mock('../src/transport.js', () => ({ connectBridge: vi.fn() }));

afterEach(() => {
  vi.clearAllMocks();
});

function fakeBridge(messages: unknown[]) {
  const sent: unknown[] = [];
  let release!: () => void;
  const closed = new Promise<void>(resolve => { release = resolve; });
  async function* stream() {
    for (const message of messages) yield message;
    await closed;
  }
  return { sent, bridge: { send: vi.fn(async (message: unknown) => { sent.push(message); }), messages: stream(), close: vi.fn(() => release()) } };
}

it('waits for the daemon instead of exiting, and answers an oversized request without dropping the browser', async () => {
  const capabilities = { features: [], security: [] };
  const huge = { type: 'host:exec', connectionId: 'c1', panicId: '', requestId: 'r1', action: 'tab.run', args: { text: 'é'.repeat(600_000) } };
  const small = { type: 'host:exec', connectionId: 'c1', panicId: '', requestId: 'r2', action: 'tabs.list', args: {} };
  const { sent, bridge } = fakeBridge([{ ok: true, version: 2, capabilities }, huge, small]);
  vi.mocked(connectBridge)
    .mockRejectedValueOnce(new Error('No daemon'))
    .mockRejectedValueOnce(new Error('No daemon'))
    .mockResolvedValue(bridge as unknown as Awaited<ReturnType<typeof connectBridge>>);

  const input = new PassThrough();
  const output = new PassThrough();
  const received = readFrames(output);
  input.write(Buffer.from(encodeFrame({ minVersion: 1, maxVersion: 2, capabilities })));
  const host = runHost(input, output);
  await vi.waitFor(() => expect(connectBridge).toHaveBeenCalledTimes(3), { timeout: 5000 });
  expect(connectBridge).toHaveBeenLastCalledWith({ role: 'extension', mode: 'interactive' }, expect.any(AbortSignal));

  expect((await received.next()).value).toEqual({ ok: true, version: 2, capabilities });
  // The 1.2 MB request never reaches the browser; the small one after it still does.
  expect((await received.next()).value).toEqual(small);
  expect(sent).toContainEqual({ type: 'extension:exec-result', connectionId: 'c1', panicId: '', requestId: 'r1', ok: false, error: 'MESSAGE_TOO_LARGE' });

  input.end();
  bridge.close();
  await host;
}, 10_000);

it.each(['EOF', 'error'])('stops reconnecting on stdin %s with a second frame queued', async termination => {
  vi.mocked(connectBridge).mockRejectedValue(new Error('No daemon'));
  const input = new PassThrough();
  const output = new PassThrough();
  const hello = { minVersion: 1, maxVersion: 2, capabilities: { features: [], security: [] } };
  input.write(Buffer.concat([encodeFrame(hello), encodeFrame({ queued: true })]));
  const host = runHost(input, output);
  const failure = new Error('stdin failed');
  const settled = host.then(() => 'closed', error => error);
  await vi.waitFor(() => expect(connectBridge).toHaveBeenCalledTimes(1));
  if (termination === 'EOF') input.end();
  else input.destroy(failure);
  try {
    const result = await Promise.race([settled, new Promise(resolve => setImmediate(() => setImmediate(() => resolve('waiting'))))]);
    expect(result).toBe(termination === 'EOF' ? 'closed' : failure);
    expect(connectBridge).toHaveBeenCalledTimes(1);
  } finally { input.destroy(); }
});
