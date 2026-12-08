import type { Readable, Writable } from 'node:stream';
import { MAX_FRAME_BYTES, encodeFrame } from '@browsen/core-protocol';

export const HOST_TO_BROWSER_LIMIT = MAX_FRAME_BYTES;
export const BROWSER_TO_HOST_LIMIT = 16 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export async function* readFrames(
  input: Readable,
  limit: number | (() => number) = BROWSER_TO_HOST_LIMIT,
): AsyncGenerator<unknown> {
  const header = Buffer.alloc(4);
  let headerOffset = 0;
  let payload: Buffer | undefined;
  let payloadOffset = 0;

  for await (const chunk of input) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError('Native messaging requires binary input');
    let offset = 0;
    while (offset < chunk.length) {
      if (!payload) {
        const copied = chunk.copy(header, headerOffset, offset, offset + 4 - headerOffset);
        offset += copied;
        headerOffset += copied;
        if (headerOffset < 4) continue;
        const size = header.readUInt32LE();
        if (size === 0 || size > (typeof limit === 'number' ? limit : limit())) {
          throw new RangeError('Invalid native message size');
        }
        payload = Buffer.allocUnsafe(size);
      }
      const copied = chunk.copy(payload, payloadOffset, offset, offset + payload.length - payloadOffset);
      offset += copied;
      payloadOffset += copied;
      if (payloadOffset === payload.length) {
        const message: unknown = JSON.parse(utf8.decode(payload));
        payload = undefined;
        headerOffset = 0;
        payloadOffset = 0;
        yield message;
      }
    }
  }
  if (headerOffset !== 0) throw new Error('Truncated native message');
}

export function writeFrame(output: Writable, message: unknown, limit = HOST_TO_BROWSER_LIMIT): Promise<void> {
  let frame: Uint8Array;
  if (limit <= MAX_FRAME_BYTES) {
    frame = encodeFrame(message, limit);
  } else {
    const json = JSON.stringify(message);
    if (json === undefined) throw new TypeError('Expected a JSON message');
    const size = Buffer.byteLength(json, 'utf8');
    if (size > limit) throw new RangeError('Frame exceeds size limit');
    const bytes = Buffer.allocUnsafe(4 + size);
    bytes.writeUInt32LE(size);
    bytes.write(json, 4, size, 'utf8');
    frame = bytes;
  }
  return new Promise((resolve, reject) => {
    let written = false;
    let drained = false;
    const cleanup = () => {
      output.off('close', onClose);
      output.off('drain', onDrain);
      output.off('finish', onDrain);
      output.off('error', fail);
    };
    const fail = (error: Error) => {
      reject(error);
      // A failed write callback can be followed by the same stream error.
      setImmediate(cleanup);
    };
    const onClose = () => fail(new Error('Native messaging output closed during write'));
    const complete = () => {
      if (written && drained) { cleanup(); resolve(); }
    };
    const onDrain = () => { drained = true; complete(); };
    if (output.destroyed) { onClose(); return; }
    output.once('close', onClose);
    output.once('drain', onDrain);
    output.once('finish', onDrain);
    output.on('error', fail);
    try {
      if (output.write(frame, error => {
        if (error) { fail(error); return; }
        written = true;
        complete();
      })) {
        drained = true;
        complete();
      }
    } catch (error) {
      cleanup();
      reject(error);
    }
  });
}
