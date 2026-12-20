import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { jpegSize, parseRecording, saveRecording, toFixedRate, writeAvi } from '../src/io/recording.js';

const fakeFfmpeg = vi.hoisted(() => vi.fn<(args: string[]) => Promise<void>>());
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: (command: string, args: string[], options: object) => {
    if (command !== 'ffmpeg-test') return actual.spawn(command, args, options);
    const child = new EventEmitter();
    void fakeFfmpeg(args).then(() => child.emit('close', 0), () => child.emit('close', 1));
    return child;
  } };
});

/** Smallest byte sequence the code treats as a JPEG: SOI, an APP0 segment and SOF0 with the size. */
function jpeg(width: number, height: number, fill = 0): Buffer {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 3,
    1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, fill, fill]), sof, Buffer.from([0xff, 0xd9])]);
}

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

it('reads the JPEG size and rejects other data', () => {
  expect(jpegSize(jpeg(1280, 578))).toEqual({ width: 1280, height: 578 });
  expect(jpegSize(Buffer.from('not a jpeg'))).toBeUndefined();
});

it('accepts only well-formed recordings', () => {
  expect(parseRecording({ frames: [['abc', 1.5]], end: 2 })).toEqual({ frames: [['abc', 1.5]], end: 2 });
  expect(parseRecording({ frames: [['abc', 1.5]], end: 2, cut: true })).toMatchObject({ cut: true });
  for (const bad of [null, [], { frames: [['abc']], end: 2 }, { frames: [[1, 2]], end: 2 }, { frames: [], end: 'x' }]) {
    expect(parseRecording(bad)).toBeUndefined();
  }
});

it('validates chapter count, title length and ordered finite times', () => {
  const recording = { frames: [['abc', 10]], end: 12 };
  const marks = Array.from({ length: 50 }, () => ({ t: 0.25, title: 'x'.repeat(128) }));
  expect(parseRecording({ ...recording, chapters: marks })).toEqual({ ...recording, chapters: marks });
  for (const chapters of [null, {}, [...marks, marks[0]], [{ t: 0, title: 'x'.repeat(129) }],
    [{ t: -1, title: 'negative' }], [{ t: Infinity, title: 'infinite' }], [{ t: 0, title: ' ' }],
    [{ t: 1, title: 'first' }, { t: 0, title: 'out of order' }]]) {
    expect(parseRecording({ ...recording, chapters })).toBeUndefined();
  }
});

it('spreads irregular frames over a fixed rate and keeps the last one a second longer', () => {
  // A frame replaced within the same tick is skipped; the last one stays one more second.
  expect(toFixedRate([10, 10.25, 10.3], 10.3, 10)).toEqual([0, 0, 0, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
  expect(toFixedRate([10, 10.15], 10.2, 10)).toEqual([0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  expect(toFixedRate([], 5)).toEqual([]);
});

it('writes a Motion JPEG AVI with header, frames and index', () => {
  const frames = [jpeg(64, 32, 1), jpeg(64, 32, 2)];
  const parts = writeAvi(frames, [0, 1, 1], 64, 32, 10);
  // A repeated frame reuses the same image buffer instead of copying it.
  expect(parts.filter(part => part === frames[1])).toHaveLength(2);
  const avi = Buffer.concat(parts);
  expect(avi.toString('latin1', 0, 4)).toBe('RIFF');
  expect(avi.readUInt32LE(4)).toBe(avi.length - 8);
  expect(avi.toString('latin1', 8, 12)).toBe('AVI ');
  const text = avi.toString('latin1');
  expect(text).toContain('MJPG');
  expect(text.split('00dc').length - 1).toBe(6);
  const avih = text.indexOf('avih') + 8;
  expect(avi.readUInt32LE(avih)).toBe(100_000);
  expect(avi.readUInt32LE(avih + 16)).toBe(3);
  expect(avi.readUInt32LE(avih + 32)).toBe(64);
  const index = text.indexOf('idx1');
  expect(avi.readUInt32LE(index + 4)).toBe(48);
  const movi = text.indexOf('movi');
  // Index offsets point at each chunk header, counted from the movi tag.
  expect(avi.toString('latin1', movi + avi.readUInt32LE(index + 8 + 16 + 8), movi + avi.readUInt32LE(index + 8 + 16 + 8) + 4)).toBe('00dc');
});

it('saves an AVI when no converter is available and drops data that is not JPEG', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-rec-'));
  dirs.push(dir);
  const frames: [string, number][] = [[jpeg(64, 32).toString('base64'), 100], [Buffer.from('nope').toString('base64'), 100.1],
    [jpeg(64, 32, 3).toString('base64'), 100.5]];
  const saved = await saveRecording({ frames, end: 101, cut: true }, {
    dir, ffmpeg: join(dir, 'missing-ffmpeg.exe'), now: new Date(2026, 11, 7, 9, 5, 3),
  });
  expect(saved).toEqual({ file: expect.stringMatching(/grabacion-20261207-090503-\w{4}\.avi$/), seconds: 1.5, frames: 2,
    truncated: true, chapters: 0, chaptersFile: expect.stringMatching(/\.chapters\.vtt$/) });
  expect(await readdir(dir)).toHaveLength(2);
  expect(await readFile(saved.chaptersFile, 'utf8')).toBe('WEBVTT\n\n');
  expect((await readFile(saved.file)).toString('latin1', 8, 12)).toBe('AVI ');
});

it('escapes WebVTT cues and embeds millisecond chapters in MP4 with ffmpeg', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-rec-'));
  dirs.push(dir);
  let metadata = '';
  fakeFfmpeg.mockImplementationOnce(async args => {
    metadata = await readFile(args[args.indexOf('ffmetadata') + 2]!, 'utf8');
    await writeFile(args.at(-1)!, 'fake MP4');
  });
  const saved = await saveRecording({
    frames: [[jpeg(64, 32).toString('base64'), 100]], end: 101,
    chapters: [{ t: 0.25, title: '1 · <a> & -->\r\n#=;\\' }, { t: 0.25, title: '2 · click «Enviar»' }],
  }, { dir, ffmpeg: 'ffmpeg-test' });
  expect(saved).toMatchObject({ file: expect.stringMatching(/\.mp4$/), chapters: 2 });
  expect(saved.chaptersFile).toBe(saved.file.replace(/\.mp4$/, '.chapters.vtt'));
  expect(await readFile(saved.chaptersFile, 'utf8')).toBe(
    'WEBVTT\n\n00:00:00.250 --> 00:00:00.251\n1 · &lt;a&gt; &amp; --&gt; #=;\\\n\n'
    + '00:00:00.251 --> 00:00:01.000\n2 · click «Enviar»\n\n');
  expect(fakeFfmpeg).toHaveBeenCalledWith(expect.arrayContaining(['-map_chapters', '1']));
  expect(metadata).toBe(';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=250\nEND=251\n'
    + 'title=1 · <a> & --> \\#\\=\\;\\\\\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=251\nEND=1000\ntitle=2 · click «Enviar»\n');
  expect(await readdir(dir)).toHaveLength(2);
});

it('refuses a recording without any usable frame', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'browsen-rec-'));
  dirs.push(dir);
  await expect(saveRecording({ frames: [], end: 1 }, { dir })).rejects.toThrow('RECORDING_EMPTY');
  expect(await readdir(dir)).toEqual([]);
});
