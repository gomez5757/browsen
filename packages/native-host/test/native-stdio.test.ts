import { Readable, Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { BROWSER_TO_HOST_LIMIT, HOST_TO_BROWSER_LIMIT, readFrames, writeFrame } from '../src/native-stdio.js';

async function collect(chunks: Buffer[]) {
  const messages: unknown[] = [];
  for await (const message of readFrames(Readable.from(chunks))) messages.push(message);
  return messages;
}

describe('native messaging framing', () => {
  it('handles UTF-8 lengths and multiple messages split at arbitrary byte boundaries', async () => {
    const chunks: Buffer[] = [];
    const output = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk); callback(); } });
    const message = { text: 'ñ漢🦊' };
    await writeFrame(output, message);
    await writeFrame(output, null);
    const bytes = Buffer.concat(chunks);
    expect(bytes.readUInt32LE()).toBe(Buffer.byteLength(JSON.stringify(message)));
    for (let split = 1; split < bytes.length; split++) {
      expect(await collect([bytes.subarray(0, split), bytes.subarray(split)])).toEqual([message, null]);
    }
    expect(await collect([...bytes].map(byte => Buffer.from([byte])))).toEqual([message, null]);
  });

  it('rejects oversized headers before buffering the payload and oversized outbound UTF-8', async () => {
    const header = Buffer.alloc(4);
    header.writeUInt32LE(BROWSER_TO_HOST_LIMIT + 1);
    await expect(collect([header])).rejects.toThrow(/size/);
    const output = new Writable({ write() { throw new Error('Unexpected write'); } });
    expect(() => writeFrame(output, 'ñ'.repeat(HOST_TO_BROWSER_LIMIT / 2))).toThrow(/size/);
  });

  it('rejects zero lengths, malformed UTF-8 and EOF within a header or payload', async () => {
    await expect(collect([Buffer.alloc(4)])).rejects.toThrow(/size/);
    await expect(collect([Buffer.from([1, 0, 0, 0, 0xff])])).rejects.toThrow();
    await expect(collect([Buffer.from([1, 0])])).rejects.toThrow(/Truncated/);
    await expect(collect([Buffer.from([2, 0, 0, 0, 0x30])])).rejects.toThrow(/Truncated/);
  });

  it('checks a dynamic limit before each frame, including frames in the same chunk', async () => {
    const bytes = Buffer.from([1, 0, 0, 0, 0x31, 2, 0, 0, 0, 0x31, 0x32]);
    let limit = 2;
    const frames = readFrames(Readable.from([bytes]), () => limit);
    expect(await frames.next()).toEqual({ value: 1, done: false });
    limit = 1;
    await expect(frames.next()).rejects.toThrow(/size/);
  });

  it('rejects text input, BOM-prefixed JSON and invalid UTF-8 in fragmented payloads', async () => {
    const messages = readFrames(Readable.from(['text']));
    await expect(messages.next()).rejects.toThrow(/binary/);
    await expect(collect([Buffer.from([4, 0, 0, 0, 0xef, 0xbb, 0xbf, 0x30])])).rejects.toThrow();
    await expect(collect([
      Buffer.from([3, 0, 0, 0, 0x22]), Buffer.from([0xff, 0x22]),
    ])).rejects.toThrow();
  });

  it('preserves synchronous serialization errors and exact UTF-8 limits', async () => {
    const chunks: Buffer[] = [];
    const output = new Writable({ write(chunk, _encoding, callback) { chunks.push(chunk); callback(); } });
    for (const limit of [0, -1, 1.5]) {
      expect(() => writeFrame(output, 1, limit)).toThrow(/limit/);
    }
    expect(() => writeFrame(output, undefined)).toThrow(/JSON/);
    expect(() => writeFrame(output, 1n)).toThrow();
    expect(() => writeFrame(output, 'ñ', 3)).toThrow(/size/);
    await writeFrame(output, 'ñ', 4);
    const large = 'ñ'.repeat(HOST_TO_BROWSER_LIMIT / 2);
    await writeFrame(output, large, Buffer.byteLength(JSON.stringify(large)));
    expect(await collect(chunks)).toEqual(['ñ', large]);
  });

  it('waits for the write callback even without backpressure', async () => {
    let release!: () => void;
    let complete = false;
    const output = new Writable({ write(_chunk, _encoding, callback) { release = callback; } });
    const pending = writeFrame(output, 1).then(() => { complete = true; });
    await Promise.resolve();
    expect(complete).toBe(false);
    expect(output.listenerCount('drain')).toBe(0);
    expect(output.listenerCount('finish')).toBe(0);
    release();
    await pending;
    expect(complete).toBe(true);
  });

  it('shares listeners across concurrent backpressured writes and preserves frame order', async () => {
    const chunks: Buffer[] = [];
    const releases: Array<() => void> = [];
    const output = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) { chunks.push(chunk); releases.push(callback); },
    });
    const values = Array.from({ length: 32 }, (_, id) => ({ id, text: 'ñ🦊' }));
    const pending = Promise.all(values.map(value => writeFrame(output, value)));
    for (const event of ['close', 'error', 'drain', 'finish']) expect(output.listenerCount(event)).toBe(1);
    while (releases.length) releases.shift()!();
    await pending;
    for (const event of ['close', 'error', 'drain', 'finish']) expect(output.listenerCount(event)).toBe(0);
    expect(await collect(chunks)).toEqual(values);
    const reused = writeFrame(output, null);
    releases.shift()!();
    await reused;
  });

  it('rejects every concurrent write on callback failure and consumes the following stream error', async () => {
    let release!: (error?: Error | null) => void;
    const output = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) { release = callback; } });
    const failure = new Error('write failed');
    const pending = Promise.allSettled(Array.from({ length: 32 }, (_, id) => writeFrame(output, id)));
    release(failure);
    const results = await pending;
    expect(results.every(result => result.status === 'rejected' && result.reason === failure)).toBe(true);
    await new Promise<void>(resolve => setImmediate(resolve));
    for (const event of ['close', 'error', 'drain', 'finish']) expect(output.listenerCount(event)).toBe(0);
  });

  it('removes its listeners after synchronous write exceptions', async () => {
    const failure = new Error('synchronous write failure');
    const output = new Writable({ write() { throw failure; } });
    await expect(writeFrame(output, 1)).rejects.toBe(failure);
    for (const event of ['close', 'error', 'drain', 'finish']) expect(output.listenerCount(event)).toBe(0);
  });

  it('waits for completion of a backpressured write', async () => {
    let release!: () => void;
    let complete = false;
    const output = new Writable({ highWaterMark: 1, write(_chunk, _encoding, callback) { release = callback; } });
    const pending = writeFrame(output, { value: 1 }).then(() => { complete = true; });
    await Promise.resolve();
    expect(complete).toBe(false);
    release();
    await pending;
    expect(complete).toBe(true);
  });

  it('rejects when a backpressured stream closes before drain', async () => {
    const output = new Writable({ highWaterMark: 1, write() {} });
    const pending = writeFrame(output, { value: 1 });
    output.destroy();
    await expect(pending).rejects.toThrow(/closed/);
  });

  it('settles a backpressured write when end finishes without drain or close', async () => {
    let release!: () => void;
    let written = false;
    const output = new Writable({
      autoDestroy: false, highWaterMark: 1, write(_chunk, _encoding, callback) { release = callback; },
    });
    const pending = writeFrame(output, 1).then(() => { written = true; });
    output.end();
    expect(written).toBe(false);
    release();
    await pending;
    expect(output.writableFinished).toBe(true);
    expect(output.destroyed).toBe(false);
    expect(output.listenerCount('finish')).toBe(0);
  });
});
