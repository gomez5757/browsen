import type { Readable, Writable } from 'node:stream';
import { MAX_FRAME_BYTES } from '@browsen/core-protocol/limits';

export function nativeTransport(platform = process.platform) {
  return platform === 'win32' ? 'pipe' : 'unix';
}

export const HOST_TO_BROWSER_LIMIT = MAX_FRAME_BYTES;
export const BROWSER_TO_HOST_LIMIT = 16 * 1024 * 1024;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const NON_ASCII = /[^\x00-\x7f]/;

interface PendingWrite {
  written: boolean;
  drained: boolean;
  resolve: () => void;
  reject: (error: unknown) => void;
}

const writers = new WeakMap<Writable, FrameWriter>();

class FrameWriter {
  private readonly output: Writable;
  private readonly pending = new Set<PendingWrite>();
  private listening = false;
  private waitingForDrain = false;
  private failed = false;

  constructor(output: Writable) { this.output = output; }

  private readonly cleanup = () => {
    this.output.off('close', this.onClose);
    this.output.off('error', this.fail);
    if (this.waitingForDrain) {
      this.output.off('drain', this.onDrain);
      this.output.off('finish', this.onDrain);
      this.waitingForDrain = false;
    }
    this.listening = false;
  };

  private readonly fail = (error: Error) => {
    if (this.failed) return;
    this.failed = true;
    writers.delete(this.output);
    for (const write of this.pending) write.reject(error);
    this.pending.clear();
    // A failed write callback can be followed by the same stream error.
    setImmediate(this.cleanup);
  };

  private readonly onClose = () => this.fail(new Error('Native messaging output closed during write'));

  private complete(write: PendingWrite): void {
    if (write.written && write.drained && this.pending.delete(write)) {
      if (this.pending.size === 0) this.cleanup();
      write.resolve();
    }
  }

  private readonly onDrain = () => {
    this.output.off('drain', this.onDrain);
    this.output.off('finish', this.onDrain);
    this.waitingForDrain = false;
    for (const write of this.pending) {
      write.drained = true;
      this.complete(write);
    }
  };

  write(frame: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.output.destroyed) {
        reject(new Error('Native messaging output closed during write'));
        return;
      }
      const write: PendingWrite = { written: false, drained: false, resolve, reject };
      this.pending.add(write);
      if (!this.listening) {
        this.output.once('close', this.onClose);
        this.output.on('error', this.fail);
        this.listening = true;
      }
      try {
        write.drained = this.output.write(frame, error => {
          if (error) { this.fail(error); return; }
          write.written = true;
          this.complete(write);
        });
        if (!write.drained && !this.waitingForDrain && !this.failed) {
          this.output.once('drain', this.onDrain);
          this.output.once('finish', this.onDrain);
          this.waitingForDrain = true;
        }
        this.complete(write);
      } catch (error) {
        this.pending.delete(write);
        if (this.pending.size === 0) this.cleanup();
        reject(error);
      }
    });
  }
}

export async function* readFrames(
  input: Readable,
  limit: number | (() => number) = BROWSER_TO_HOST_LIMIT,
): AsyncGenerator<unknown> {
  let header: Buffer | undefined;
  let headerOffset = 0;
  let payload: Buffer | undefined;
  let payloadOffset = 0;

  for await (const chunk of input) {
    if (!Buffer.isBuffer(chunk)) throw new TypeError('Native messaging requires binary input');
    let offset = 0;
    while (offset < chunk.length) {
      if (!payload) {
        let size: number;
        if (headerOffset === 0 && chunk.length - offset >= 4) {
          size = chunk.readUInt32LE(offset);
          offset += 4;
          headerOffset = 4;
        } else {
          header ??= Buffer.allocUnsafe(4);
          const copied = chunk.copy(header, headerOffset, offset, offset + 4 - headerOffset);
          offset += copied;
          headerOffset += copied;
          if (headerOffset < 4) continue;
          size = header.readUInt32LE();
        }
        if (size === 0 || size > (typeof limit === 'number' ? limit : limit())) {
          throw new RangeError('Invalid native message size');
        }
        if (chunk.length - offset >= size) {
          const end = offset + size;
          const view = offset === 0 && end === chunk.length ? chunk : chunk.subarray(offset, end);
          const message: unknown = JSON.parse(utf8.decode(view));
          offset = end;
          headerOffset = 0;
          yield message;
          continue;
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
  if (limit <= MAX_FRAME_BYTES && (!Number.isInteger(limit) || limit < 1)) {
    throw new RangeError('Invalid frame size limit');
  }
  const json = JSON.stringify(message);
  if (json === undefined) throw new TypeError('Expected a JSON message');
  if (json.length > limit) throw new RangeError('Frame exceeds size limit');
  // Small messages skip C++ byteLength via a cheap ASCII scan; large frames let Node's SIMD UTF-8 encoder do one pass.
  const ascii = json.length <= 4096 && !NON_ASCII.test(json);
  const size = ascii ? json.length : Buffer.byteLength(json, 'utf8');
  if (size > limit) throw new RangeError('Frame exceeds size limit');
  const frame = Buffer.allocUnsafe(4 + size);
  frame.writeUInt32LE(size, 0);
  frame.write(json, 4, size, ascii ? 'latin1' : 'utf8');
  let writer = writers.get(output);
  if (!writer) {
    writer = new FrameWriter(output);
    writers.set(output, writer);
  }
  return writer.write(frame);
}
