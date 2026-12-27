import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Readable, Writable } from 'node:stream';
import { nativeTransport, readFrames, writeFrame } from './native-stdio.js';
import type { TransportOptions } from './transport.js';

const MAX_PENDING_FRAMES = 8;

export async function runHost(input: Readable, output: Writable, options: TransportOptions = {}): Promise<void> {
  const disconnected = new AbortController();
  const pending: unknown[] = [];
  let wake: (() => void) | undefined;
  let resume: (() => void) | undefined;
  let forwarding = false;
  let stopping = false;
  const pump = (async () => {
    try {
      for await (const frame of readFrames(input)) {
        if (stopping) return;
        if (pending.length >= MAX_PENDING_FRAMES) throw new RangeError('Too many pending native messages');
        pending.push(frame);
        wake?.();
        if (forwarding && pending.length === MAX_PENDING_FRAMES) {
          await new Promise<void>(resolve => { resume = resolve; });
        }
      }
    } finally {
      disconnected.abort();
      wake?.();
    }
  })();
  // The consumer may be waiting on the daemon when reading fails.
  void pump.catch(() => {});
  async function* frames() {
    while (true) {
      if (pending.length > 0) {
        const frame = pending.shift();
        resume?.();
        yield frame;
      } else if (disconnected.signal.aborted) { await pump; return; }
      else await new Promise<void>(resolve => { wake = resolve; });
    }
  }
  try {
    await serveHost(frames(), output, options, disconnected.signal, () => { forwarding = true; });
    if (disconnected.signal.aborted) await pump;
  } finally {
    stopping = true;
    resume?.();
    if (!disconnected.signal.aborted) input.destroy();
    await pump.catch(() => {});
  }
}

async function serveHost(
  fromBrowser: AsyncGenerator<unknown>, output: Writable, options: TransportOptions,
  disconnected: AbortSignal, startForwarding: () => void,
): Promise<void> {
  const hello = await fromBrowser.next();
  if (hello.done) return;
  const { HandshakeRequestSchema, HandshakeResponseSchema, MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } =
    await import('@browsen/core-protocol/handshake');
  const request = HandshakeRequestSchema.safeParse(hello.value);
  if (!request.success) {
    await writeFrame(output, { ok: false, code: 'INVALID_HANDSHAKE' });
    return;
  }

  if (options.namespace === undefined) {
    const namespace = process.env.BROWSEN_BRIDGE_NAMESPACE;
    if (namespace && /^[a-z0-9][a-z0-9-]{0,63}$/.test(namespace)) {
      options = { ...options, namespace };
    }
  }

  const { connectBridge } = await import('./transport.js');
  // Wait for the daemon instead of exiting: an exit makes the browser respawn this process every few seconds.
  let bridge: Awaited<ReturnType<typeof connectBridge>> | undefined;
  let delay: (typeof import('node:timers/promises'))['setTimeout'] | undefined;
  while (!bridge && !disconnected.aborted) {
    try {
      bridge = await connectBridge({ ...options, role: options.role ?? 'extension', mode: 'interactive' }, disconnected);
    } catch {
      if (disconnected.aborted) return;
      delay ??= (await import('node:timers/promises')).setTimeout;
      await delay(1000, undefined, { signal: disconnected }).catch(error => {
        if (!disconnected.aborted) throw error;
      });
    }
  }
  if (!bridge) return;
  try {
    if (disconnected.aborted) return;
    const deadline = setTimeout(() => bridge.close(), 5000);
    const reply = await (async () => {
      await bridge.send(request.data);
      const response = await bridge.messages.next();
      if (response.done) throw new Error('Bridge closed during version handshake');
      return HandshakeResponseSchema.parse(response.value);
    })().finally(() => clearTimeout(deadline));
    if (!reply.ok) {
      await writeFrame(output, reply);
      return;
    }

    if (reply.version < Math.max(MIN_PROTOCOL_VERSION, request.data.minVersion) ||
        reply.version > Math.min(PROTOCOL_VERSION, request.data.maxVersion)) {
      await writeFrame(output, { ok: false, code: 'VERSION_INCOMPATIBLE' });
      return;
    }
    const { features, security } = request.data.capabilities;
    if (reply.capabilities.security.length !== security.length ||
        security.some(name => !reply.capabilities.security.includes(name))) {
      await writeFrame(output, { ok: false, code: 'SECURITY_DOWNGRADE' });
      return;
    }
    if (reply.capabilities.features.some(name => !features.includes(name)) ||
        request.data.requiredFeatures?.some(name => !reply.capabilities.features.includes(name))) {
      await writeFrame(output, { ok: false, code: 'CAPABILITY_INCOMPATIBLE' });
      return;
    }
    await writeFrame(output, reply);
    startForwarding();
    await Promise.race([
      (async () => { for await (const message of fromBrowser) await bridge.send(message); })(),
      (async () => {
        for await (const message of bridge.messages) {
          try {
            await writeFrame(output, message);
          } catch (error) {
            // The browser closes the whole connection on a message over 1 MB, so only this request fails.
            const request = message as { requestId?: unknown; connectionId?: unknown; panicId?: unknown } | null;
            if (!(error instanceof RangeError) || typeof request?.requestId !== 'string') throw error;
            await bridge.send({ type: 'extension:exec-result', connectionId: request.connectionId, panicId: request.panicId,
              requestId: request.requestId, ok: false, error: 'MESSAGE_TOO_LARGE' });
          }
        }
      })(),
    ]);
  } finally { bridge.close(); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runHost(process.stdin, process.stdout, { transport: nativeTransport() }).catch(() => {
    process.stderr.write('Browsen native host stopped after a transport or protocol error.\n');
    process.exitCode = 1;
  }).finally(() => process.stdin.destroy());
}
