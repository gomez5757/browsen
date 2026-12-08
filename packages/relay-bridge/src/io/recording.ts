import { spawn } from 'node:child_process';
import { mkdir, open, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Frames sent by the extension: base64 JPEG and its capture time in seconds. */
export interface RawRecording {
  frames: [string, number][];
  end: number;
  cut?: boolean;
}
export interface SavedRecording {
  file: string;
  seconds: number;
  frames: number;
  truncated?: true;
}

const FPS = 10;
const MAX_OUTPUT_FRAMES = FPS * 60 * 15;

export function parseRecording(value: unknown): RawRecording | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { frames, end, cut } = value as Record<string, unknown>;
  if (!Array.isArray(frames) || typeof end !== 'number' || !Number.isFinite(end)) return undefined;
  const valid = frames.every(frame => Array.isArray(frame) && frame.length === 2 &&
    typeof frame[0] === 'string' && typeof frame[1] === 'number' && Number.isFinite(frame[1]));
  return valid ? { frames: frames as [string, number][], end, ...(cut === true ? { cut } : {}) } : undefined;
}

/** Width and height from the first start-of-frame marker of a JPEG. */
export function jpegSize(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined;
  let at = 2;
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return undefined;
    const marker = bytes[at + 1]!;
    const length = bytes.readUInt16BE(at + 2);
    if (marker >= 0xc0 && marker <= 0xc2) return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    at += 2 + length;
  }
  return undefined;
}

/** Spreads frames taken at irregular times over a fixed rate, repeating a frame until the next one. */
export function toFixedRate(times: number[], end: number, fps = FPS): number[] {
  if (!times.length) return [];
  const start = times[0]!;
  // One extra second keeps the final state on screen.
  const count = Math.min(MAX_OUTPUT_FRAMES, Math.max(1, Math.ceil((Math.max(end, times.at(-1)! + 1) - start) * fps - 1e-9)));
  const order: number[] = [];
  let index = 0;
  for (let i = 0; i < count; i++) {
    const t = start + i / fps;
    while (index + 1 < times.length && times[index + 1]! <= t) index++;
    order.push(index);
  }
  return order;
}

/**
 * Motion JPEG in an AVI file: needs no encoder and plays in common desktop players. Returns the
 * file as parts in order; a repeated frame reuses the same buffers, so memory holds each image once.
 */
export function writeAvi(jpegs: Buffer[], order: number[], width: number, height: number, fps = FPS): Buffer[] {
  const head = (id: string, size: number) => {
    const bytes = Buffer.alloc(8);
    bytes.write(id, 0, 'latin1');
    bytes.writeUInt32LE(size, 4);
    return bytes;
  };
  const chunk = (id: string, data: Buffer) => Buffer.concat([head(id, data.length), data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  const list = (type: string, parts: Buffer[]) => chunk('LIST', Buffer.concat([Buffer.from(type, 'latin1'), ...parts]));
  const maxFrame = Math.max(...order.map(i => jpegs[i]!.length));
  const avih = Buffer.alloc(56);
  avih.writeUInt32LE(Math.round(1e6 / fps), 0);
  avih.writeUInt32LE(maxFrame * fps, 4);
  avih.writeUInt32LE(0x10, 12);
  avih.writeUInt32LE(order.length, 16);
  avih.writeUInt32LE(1, 24);
  avih.writeUInt32LE(maxFrame, 28);
  avih.writeUInt32LE(width, 32);
  avih.writeUInt32LE(height, 36);
  const strh = Buffer.alloc(56);
  strh.write('vids', 0, 'latin1');
  strh.write('MJPG', 4, 'latin1');
  strh.writeUInt32LE(1, 20);
  strh.writeUInt32LE(fps, 24);
  strh.writeUInt32LE(order.length, 32);
  strh.writeUInt32LE(maxFrame, 36);
  strh.writeInt32LE(-1, 40);
  strh.writeUInt16LE(width, 52);
  strh.writeUInt16LE(height, 54);
  const strf = Buffer.alloc(40);
  strf.writeUInt32LE(40, 0);
  strf.writeInt32LE(width, 4);
  strf.writeInt32LE(height, 8);
  strf.writeUInt16LE(1, 12);
  strf.writeUInt16LE(24, 14);
  strf.write('MJPG', 16, 'latin1');
  strf.writeUInt32LE(width * height * 3, 20);
  const framed = jpegs.map(jpeg => [head('00dc', jpeg.length), jpeg, ...(jpeg.length % 2 ? [Buffer.alloc(1)] : [])]);
  const index = Buffer.alloc(16 * order.length);
  let offset = 4;
  order.forEach((frame, i) => {
    const size = jpegs[frame]!.length;
    index.write('00dc', i * 16, 'latin1');
    index.writeUInt32LE(0x10, i * 16 + 4);
    index.writeUInt32LE(offset, i * 16 + 8);
    index.writeUInt32LE(size, i * 16 + 12);
    offset += 8 + size + (size % 2);
  });
  const hdrl = list('hdrl', [chunk('avih', avih), list('strl', [chunk('strh', strh), chunk('strf', strf)])]);
  const movi = offset;
  return [
    head('RIFF', 4 + hdrl.length + 8 + movi + 8 + index.length), Buffer.from('AVI ', 'latin1'), hdrl,
    head('LIST', movi), Buffer.from('movi', 'latin1'), ...order.flatMap(frame => framed[frame]!),
    head('idx1', index.length), index,
  ];
}

function run(command: string, args: string[], signal?: AbortSignal): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: 'ignore', windowsHide: true, ...(signal ? { signal } : {}) });
    child.on('error', () => resolve(false));
    child.on('close', code => resolve(code === 0));
  });
}

/**
 * Saves the frames as a video in the user's Browsen folder. With ffmpeg on the PATH (or in
 * BROWSEN_FFMPEG) the result is an MP4; otherwise it is a Motion JPEG AVI.
 */
export async function saveRecording(recording: RawRecording, options: {
  dir?: string; ffmpeg?: string; now?: Date; signal?: AbortSignal;
} = {}): Promise<SavedRecording> {
  const kept = recording.frames
    .map(([data, time]) => ({ bytes: Buffer.from(data, 'base64'), time }))
    .filter(frame => frame.bytes[0] === 0xff && frame.bytes[1] === 0xd8 && frame.bytes[2] === 0xff);
  const size = kept.length ? jpegSize(kept[0]!.bytes) : undefined;
  if (!size) throw new Error('RECORDING_EMPTY');
  const order = toFixedRate(kept.map(frame => frame.time), recording.end);
  const dir = options.dir ?? process.env.BROWSEN_RECORDING_DIR ?? join(homedir(), 'Videos', 'Browsen');
  await mkdir(dir, { recursive: true });
  const now = options.now ?? new Date();
  const two = (n: number) => String(n).padStart(2, '0');
  // Local time, as the user reads it on the clock.
  const stamp = `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  const base = join(dir, `grabacion-${stamp}-${Math.random().toString(36).slice(2, 6)}`);
  const avi = `${base}.avi`;
  const parts = writeAvi(kept.map(frame => frame.bytes), order, size.width, size.height);
  const file = await open(avi, 'w');
  try {
    // In batches: each write takes a bounded list of buffers.
    for (let at = 0; at < parts.length; at += 512) await file.writev(parts.slice(at, at + 512));
  } finally {
    await file.close();
  }
  const width = size.width - (size.width % 2);
  const height = size.height - (size.height % 2);
  const ffmpeg = options.ffmpeg ?? process.env.BROWSEN_FFMPEG ?? 'ffmpeg';
  const mp4 = `${base}.mp4`;
  const converted = await run(ffmpeg, ['-y', '-loglevel', 'error', '-i', avi, '-vf', `scale=${width}:${height}`,
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', mp4], options.signal);
  if (converted) await rm(avi, { force: true });
  else await rm(mp4, { force: true });
  return {
    file: converted ? mp4 : avi, seconds: Math.round(order.length / FPS * 10) / 10, frames: kept.length,
    ...(recording.cut ? { truncated: true as const } : {}),
  };
}
