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
